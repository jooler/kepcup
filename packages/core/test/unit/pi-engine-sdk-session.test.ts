import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsSchema, type ProviderInstance, type Settings } from '@kepcup/shared';
import { PiEngine } from '../../src/agent/pi-engine.js';
import type { ModelRateLimitEvent } from '../../src/agent/model-rate-limit-notice.js';
import type { EngineEvent, RunSpec, ToolDefinition } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';

/**
 * D145 A1：SDK 会话管线的行为锁定（todo/pi-ecosystem-alignment.md §4.2 / §12.3）。
 *
 * - 请求 payload 对拍：同一 run 连续请求的系统提示前缀与工具声明逐字节稳定
 *   （§4.3 验收口径 3，缓存命中不回退）。
 * - O6 三个关键行为的管线内复验（§12.3）：额度 fail-fast（Zhipu 1310/1113 守卫）、
 *   节流 429 的 agent 级重试与进度、换模型跟随（route-restart.test.ts 已锁，此处
 *   补 quota 守卫与延迟 abortRetry 的直接断言）。
 * - RunHandle 缓冲时序（§3 关键取舍）：startRun 同步返回、会话创建异步——就绪
 *   前的 steer / abort 被缓冲并以锁定时序生效。
 * - maxTurns 到点 = 正常结束（finishTurn 链，结算 completed）。
 */

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

function secrets(): SecretsService {
  return {
    getValue: () => 'sk-test',
    hasValue: () => true,
    names: () => ['provider:one', 'provider:two'],
    setValue: () => {},
    removeValue: () => {},
    registerRedactValue: () => {},
    redact: (text: string) => text,
    modelSessionKey: () => Buffer.alloc(32, 1),
  } as unknown as SecretsService;
}

function instance(
  id: string,
  baseUrl: string,
  model: string,
  input: Array<'text' | 'image'> = ['text'],
): ProviderInstance {
  return {
    id,
    vendor: null,
    name: id,
    baseUrl,
    enabled: true,
    api: 'openai-completions',
    builtinCatalog: false,
    models: [{ id: model, capabilities: ['chat'], contextWindow: 8_192, input }],
  };
}

function settings(): Settings {
  return settingsSchema.parse({
    modelProviders: [
      instance('one', 'https://one.example/v1', 'alpha'),
      instance('two', 'https://two.example/v1', 'beta', ['text', 'image']),
    ],
    defaultMainModel: 'one/alpha',
  });
}

function sseChunks(model: string, deltas: object[], finish: string): Response {
  const chunk = (delta: object, reason: string | null): string =>
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    });
  const body = [
    ...deltas.map((delta) => `data: ${chunk(delta, null)}`),
    `data: ${chunk({}, finish)}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const sseText = (text: string, model: string): Response =>
  sseChunks(model, [{ role: 'assistant', content: text }], 'stop');

function sseToolCall(model: string, name: string, args: object): Response {
  return sseToolCalls(model, [{ name, args }]);
}

function sseToolCalls(model: string, calls: Array<{ name: string; args: object }>): Response {
  return sseChunks(
    model,
    [
      {
        role: 'assistant',
        tool_calls: calls.map((call, index) => ({
          index,
          id: `call_${index + 1}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      },
    ],
    'tool_calls',
  );
}

/** OpenAI-style JSON error with an optional body the quota guard can match. */
function quotaError(code: 1310 | 1113): Response {
  return new Response(
    JSON.stringify({
      error: { message: 'usage limit reached', type: 'throttled', code: String(code) },
    }),
    { status: 429, headers: { 'content-type': 'application/json' } },
  );
}

const throttleError = (): Response =>
  new Response(JSON.stringify({ error: { message: 'rate limited (429)' } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '0' },
  });

/** 500 with an optional x-should-retry header (P2-2 semantics). */
const serverError = (noRetry: boolean): Response =>
  new Response(JSON.stringify({ error: { message: 'internal server error' } }), {
    status: 500,
    headers: {
      'content-type': 'application/json',
      ...(noRetry ? { 'x-should-retry': 'false' } : {}),
    },
  });

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

interface FetchLog {
  urls: string[];
  bodies: string[];
}

function stubFetch(log: FetchLog, answer: (url: string, call: number) => Response): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    log.urls.push(url);
    log.bodies.push(String(init?.body ?? ''));
    return answer(url, log.urls.length);
  });
}

function engine(
  modelRetry?: {
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
  },
  notifyRateLimit?: (event: ModelRateLimitEvent) => void,
): PiEngine {
  return new PiEngine({
    settings: { get: () => settings() } as unknown as SettingsService,
    secrets: secrets(),
    logger: LOGGER,
    ...(modelRetry !== undefined ? { modelRetry: { ...modelRetry, maxRetryAfterMs: 5_000 } } : {}),
    ...(notifyRateLimit !== undefined ? { notifyRateLimit } : {}),
  });
}

function spec(extra: Partial<RunSpec> = {}): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'turn' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'SYS-SHA-1',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    tools: [],
    limits: { maxTurns: 8 },
    ...extra,
  };
}

function collectEvents(handle: ReturnType<PiEngine['startRun']>): EngineEvent[] {
  const events: EngineEvent[] = [];
  handle.onEvent((event) => events.push(event));
  return events;
}

const payloadsOf = (
  events: EngineEvent[],
  type: EngineEvent['type'],
): Array<Record<string, unknown>> =>
  events
    .filter((event) => event.type === type)
    .map((event) => event.payload as Record<string, unknown>);

const bodies = (log: FetchLog): Array<Record<string, unknown>> =>
  log.bodies.map((body) => JSON.parse(body) as Record<string, unknown>);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PiEngine SDK session (D145 A1)', () => {
  it('keeps the system prompt prefix and tool declarations byte-stable across requests of one run', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) =>
      call === 1 ? sseToolCall('alpha', 'echo', {}) : sseText('done', 'alpha'),
    );
    const echo: ToolDefinition = {
      name: 'echo',
      description: 'echo back',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: 'echo' }),
    };
    const other: ToolDefinition = {
      name: 'other',
      description: 'other tool',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: 'x' }),
    };

    const handle = engine().startRun(spec({ tools: [echo, other] }));
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(log.bodies.length).toBe(2);
    const requests = bodies(log);
    // 系统提示前缀：两次请求逐字节一致（forced prompt 投影，缓存不回退）。
    const first = requests[0] as { messages: Array<{ role: string; content: unknown }> };
    const second = requests[1] as typeof first;
    expect(first.messages[0]).toEqual({ role: 'system', content: 'SYS-SHA-1' });
    expect(second.messages[0]).toEqual(first.messages[0]);
    // 工具声明：逐字节稳定（同一 run 不因请求轮次变化）。
    expect(JSON.stringify(requests[0]?.['tools'])).toEqual(JSON.stringify(requests[1]?.['tools']));
    expect(
      (requests[0]?.['tools'] as Array<{ function: { name: string } }>).map((t) => t.function.name),
    ).toEqual(['echo', 'other']);
    // 后缀变化只发生在消息尾部（tool 结果追加在 user 之后）。
    expect(second.messages.length).toBeGreaterThan(first.messages.length);
  }, 30_000);

  it('fails fast on Zhipu 1310 quota exhaustion: one request, no agent retry', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => quotaError(1310));

    const handle = engine({ maxRetries: 3, baseDelayMs: 10, maxDelayMs: 20 }).startRun(spec());
    const events = collectEvents(handle);
    const outcome = await handle.done;

    // pi 的 non-retryable pattern 不认识 1310（会重试满预算）——kepcup 守卫在
    // auto_retry_start 命中同源正则后延迟 abortRetry：只有 1 个请求。
    expect(log.urls).toHaveLength(1);
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' ? outcome.error.code : '').toBe('PROVIDER_RATE_LIMITED');
    // 重试进度不出现（quota 不重试），终止时也不出现「已重新连接」。
    expect(
      payloadsOf(events, 'progress').filter((payload) => /重试/.test(String(payload['text']))),
    ).toHaveLength(0);
  }, 30_000);

  it('fails fast on Zhipu 1113 balance exhaustion too', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => quotaError(1113));

    const handle = engine({ maxRetries: 3, baseDelayMs: 10, maxDelayMs: 20 }).startRun(spec());
    const outcome = await handle.done;

    expect(log.urls).toHaveLength(1);
    expect(outcome.status).toBe('failed');
  }, 30_000);

  it('notifies notifyRateLimit when a throttled 429 settles the run as failed', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => throttleError());
    const notices: ModelRateLimitEvent[] = [];

    const handle = engine({ maxRetries: 0, baseDelayMs: 10, maxDelayMs: 20 }, (event) =>
      notices.push(event),
    ).startRun(spec());
    const outcome = await handle.done;

    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' ? outcome.error.code : '').toBe('PROVIDER_RATE_LIMITED');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      provider: 'one',
      model: 'alpha',
      code: 'PROVIDER_RATE_LIMITED',
    });
    expect(notices[0]!.message).toMatch(/429|rate limit/i);
  }, 30_000);

  it('does not notify notifyRateLimit for quota-exhausted fail-fast', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => quotaError(1310));
    const notices: ModelRateLimitEvent[] = [];

    const handle = engine({ maxRetries: 3, baseDelayMs: 10, maxDelayMs: 20 }, (event) =>
      notices.push(event),
    ).startRun(spec());
    const outcome = await handle.done;

    expect(outcome.status).toBe('failed');
    expect(notices).toEqual([]);
  }, 30_000);

  it('retries a plain throttled 429 at the agent level with progress, then recovers', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => (call === 1 ? throttleError() : sseText('OK', 'alpha')));

    const handle = engine({ maxRetries: 3, baseDelayMs: 10, maxDelayMs: 20 }).startRun(spec());
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome).toMatchObject({ status: 'completed', finalText: 'OK' });
    expect(log.urls).toHaveLength(2);
    const progress = payloadsOf(events, 'progress').map((payload) => String(payload['text']));
    // 现行 retryProgressText 从 auto_retry_start 事件字段拼回。
    expect(progress.some((text) => /429/.test(text) && /重试/.test(text))).toBe(true);
    expect(progress).toContain('已重新连接模型服务');
  }, 30_000);

  it('delivers a steer buffered before the session was ready into the first run', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseText('done', 'alpha'));

    const handle = engine().startRun(spec());
    // startRun 同步返回后立即 steer：会话仍在异步创建——缓冲，就绪后随首个 run 消费。
    expect(handle.steer('早到的指示')).toBe(true);
    const outcome = await handle.done;

    expect(outcome).toMatchObject({ status: 'completed', finalText: 'done' });
    expect(log.bodies[0]).toContain('早到的指示');
    expect(log.urls).toHaveLength(1);
  }, 30_000);

  it('settles a run cancelled when abort arrives before the session is ready', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseText('should never be requested', 'alpha'));

    const handle = engine().startRun(spec());
    handle.abort('user cancelled');
    const outcome = await handle.done;

    expect(outcome.status).toBe('cancelled');
    expect(log.urls).toHaveLength(0);
  }, 30_000);

  it('ends normally at maxTurns (completed, not cancelled)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseToolCall('alpha', 'echo', {}));

    const echo: ToolDefinition = {
      name: 'echo',
      description: 'echo back',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: 'echo' }),
    };
    const handle = engine().startRun(spec({ tools: [echo], limits: { maxTurns: 2 } }));
    const outcome = await handle.done;

    // maxTurns=2：两轮 assistant 后正常结束（旧 finishTurn {action:'end'} 语义；
    // 换模型跟随 / 延迟 abortRetry 的矩阵由 pi-engine-route-restart.test.ts 锁定）。
    // 最后一条停在 toolUse 但并非 terminate 工具结束：不得误判为 skipReply。
    expect(outcome.status).toBe('completed');
    expect(outcome.skipReply).toBe(false);
    expect(log.urls).toHaveLength(2);
  }, 30_000);

  it('keeps the final reply of a mixed terminate/tool batch (terminate flag resets on the next assistant message)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    // 第 1 轮同一个 assistant 消息并行调用 [terminate 工具, echo]：pi 只在全部
    // 工具都 terminate 时才结束循环，混合批次继续下一轮；下一轮的最终回复必须
    // 正常结算（skipReply=false、finalText 保留），不能被上一批的静默标记丢掉。
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCalls('alpha', [
            { name: 'quiet', args: {} },
            { name: 'echo', args: {} },
          ])
        : sseText('最终回复', 'alpha'),
    );
    const quiet: ToolDefinition = {
      name: 'quiet',
      description: 'terminate the loop',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: '', terminate: true }),
    };
    const echo: ToolDefinition = {
      name: 'echo',
      description: 'echo back',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: 'echo' }),
    };

    const handle = engine().startRun(spec({ tools: [quiet, echo] }));
    const outcome = await handle.done;

    expect(outcome).toMatchObject({
      status: 'completed',
      skipReply: false,
      finalText: '最终回复',
    });
    expect(log.urls).toHaveLength(2);

    // 对照组：只调用 terminate 工具时循环真正结束，保持 skipReply。
    const pureLog: FetchLog = { urls: [], bodies: [] };
    stubFetch(pureLog, () => sseToolCall('alpha', 'quiet', {}));
    const pure = await engine().startRun(spec({ tools: [quiet] })).done;
    expect(pure).toMatchObject({ status: 'completed', skipReply: true, finalText: '' });
    expect(pureLog.urls).toHaveLength(1);
  }, 30_000);

  it('keeps pure-image trigger and steer messages free of empty text blocks (P2-1)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    // 视觉模型：图片会注入（P2-1 的目标场景——text 空 + images 非空）。
    stubFetch(log, () => sseText('看到了', 'beta'));

    const handle = engine().startRun(
      spec({
        model: 'two/beta',
        messages: [
          {
            role: 'user',
            content: '',
            timestamp: 0,
            images: [{ mimeType: 'image/png', base64: 'aGk=' }],
          },
        ],
      }),
    );
    // 会话就绪前缓冲的 steer：纯图片附件 + 空文本（同一占位口径）。
    handle.steer('', { images: [{ mimeType: 'image/png', base64: 'aGk=' }] });
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 缓冲 steer 并入第一个请求（runLoop 起点即取 steering 队列）——单请求锁定。
    expect(log.bodies).toHaveLength(1);
    // pi 在 text+images 上无条件构造 [{type:'text',text}, ...images]——两个调用
    // 点归一后，请求体不得出现空 text block（部分厂商对空 text block 400）。
    for (const body of bodies(log)) {
      const messages = body['messages'] as Array<{ role: string; content: unknown }>;
      for (const message of messages) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue;
        for (const block of message.content as Array<{ type?: string; text?: string }>) {
          if (block.type === 'text') expect(block.text?.length).toBeGreaterThan(0);
        }
      }
    }
    // 两处占位文本各就位（触发批 + steer 都走了 images 注入路径——若未归一，
    // 这里会是 "text": "" 的空 text block）；图片字节原样以 data URL 进请求
    // （引擎关掉 pi 的二次 resize：kepcup 的图片契约按模型能力决定注入）。
    expect(log.bodies[0]).toContain('（见下方图片附件）');
    expect(log.bodies[0]).toContain('aGk=');
  }, 30_000);

  it('fails fast when the provider declared x-should-retry: false (P2-2)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => serverError(true));

    const handle = engine({ maxRetries: 3, baseDelayMs: 10, maxDelayMs: 20 }).startRun(spec());
    const outcome = await handle.done;

    // after_provider_response 记录头语义 → auto_retry_start 守卫延迟 abortRetry：
    // 恰 1 个请求，立即按供应商错误失败。
    expect(log.urls).toHaveLength(1);
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' ? outcome.error.code : '').toBe('PROVIDER_UNAVAILABLE');
  }, 30_000);

  it('still retries a 500 without the x-should-retry header (P2-2 control)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => (call === 1 ? serverError(false) : sseText('OK', 'alpha')));

    const handle = engine({ maxRetries: 3, baseDelayMs: 10, maxDelayMs: 20 }).startRun(spec());
    const outcome = await handle.done;

    expect(outcome).toMatchObject({ status: 'completed', finalText: 'OK' });
    expect(log.urls).toHaveLength(2);
  }, 30_000);
});
