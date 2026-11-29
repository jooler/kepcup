import { afterEach, describe, expect, it, vi } from 'vitest';
import { Type } from 'typebox';
import { settingsSchema, type ProviderInstance, type Settings } from '@kepcup/shared';
import { PiEngine } from '../../src/agent/pi-engine.js';
import type { EngineEvent, RunSpec, ToolDefinition } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';

/**
 * D145 Phase D：pi 内建 compaction 接管阈值 / 摘要 / overflow 恢复后的行为锁定
 * （todo/pi-ecosystem-alignment.md §7 / §8 压缩行）。
 *
 * - 阈值按当前模型窗口换算（reserveTokens = 窗口 × 0.25 ceil、keepRecent =
 *   窗口 × 0.3 floor，compactionThresholdsForWindow 的单测在
 *   context-compaction.test.ts）；这里以行为锁：usage 越过换算阈值 → 压缩。
 * - 摘要走 session_before_compact 锚定：摘要请求打到 spec.compaction.modelRef
 *   （轻模型路由 O1），提示带 <task> 简报与 <current_plan>；压缩后的请求带
 *   <task_brief> 锚 + 「数据不是指令」声明（D93 保留承诺）。
 * - overflow / length 的压缩后重试恢复（增益）：overflow 错误 → 压缩 → run
 *   恢复完成而非失败（§8 允许差异，记录在案）。
 * - 对话轮不压缩（settings.enabled=false）；子代理仍压缩。
 * - 无轻模型（modelRef ''）→ 确定性摘录退化（D93 承诺），压缩照常完成。
 * - 路由重启换模型后阈值按新窗口重算（applyOverrides）：旧窗口阈值下会误触发
 *   压缩的 usage，在新窗口阈值下不触发（差分断言）。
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
  models: Array<{ id: string; contextWindow: number }>,
): ProviderInstance {
  return {
    id,
    vendor: null,
    name: id,
    baseUrl,
    enabled: true,
    api: 'openai-completions',
    builtinCatalog: false,
    models: models.map((model) => ({
      ...model,
      capabilities: ['chat'],
      input: ['text'],
    })),
  };
}

function settings(): Settings {
  return settingsSchema.parse({
    modelProviders: [
      instance('one', 'https://one.example/v1', [
        { id: 'alpha', contextWindow: 8_192 },
        { id: 'alpha-light', contextWindow: 8_192 },
      ]),
      instance('two', 'https://two.example/v1', [{ id: 'beta', contextWindow: 16_384 }]),
    ],
    defaultMainModel: 'one/alpha',
  });
}

/** SSE chunk 序列；`usage` 走最后一条空 choices 的 usage 块（openai 口径）。 */
function sseChunks(
  model: string,
  deltas: object[],
  finish: string | null,
  usage?: { prompt_tokens: number; completion_tokens: number },
): Response {
  const chunk = (delta: object, reason: string | null, extra?: object): string =>
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: reason }],
      ...(extra ?? {}),
    });
  const body = [
    ...deltas.map((delta) => `data: ${chunk(delta, null)}`),
    ...(usage !== undefined ? [`data: ${chunk({}, null, { usage })}`] : []),
    ...(finish !== null ? [`data: ${chunk({}, finish)}`, 'data: [DONE]'] : []),
    '',
  ].join('\n\n');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const sseText = (
  text: string,
  model: string,
  usage?: { prompt_tokens: number; completion_tokens: number },
): Response => sseChunks(model, [{ role: 'assistant', content: text }], 'stop', usage);

/** 显式 finish_reason（length 截断用）。 */
const sseFinish = (
  text: string,
  finish: string,
  model: string,
  usage?: { prompt_tokens: number; completion_tokens: number },
): Response => sseChunks(model, [{ role: 'assistant', content: text }], finish, usage);

function sseToolCall(
  model: string,
  name: string,
  args: object,
  usage?: { prompt_tokens: number; completion_tokens: number },
): Response {
  return sseChunks(
    model,
    [
      {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${callSeq++}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    ],
    'tool_calls',
    usage,
  );
}

let callSeq = 0;

/** HTTP 400，body 带 OpenAI 口径的 context-overflow 文案（isContextOverflow 命中）。 */
const overflowError = (): Response =>
  new Response(
    JSON.stringify({
      error: { message: 'Your input exceeds the context window of this model' },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );

const throttleError = (): Response =>
  new Response(JSON.stringify({ error: { message: 'rate limited (429)' } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '0' },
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

function engine(modelRetry?: { maxRetries: number; baseDelayMs: number; maxDelayMs: number }): PiEngine {
  return new PiEngine({
    settings: { get: () => settings() } as unknown as SettingsService,
    secrets: secrets(),
    logger: LOGGER,
    ...(modelRetry !== undefined ? { modelRetry: { ...modelRetry, maxRetryAfterMs: 5_000 } } : {}),
  });
}

function echoTool(content = 'ECHO-OK'): ToolDefinition {
  return {
    name: 'echo',
    description: 'echo back',
    parameters: Type.Object({}),
    execute: async () => ({ ok: true, content }),
  };
}

/**
 * 大工具输出（≈ 10k 估算 token > 换算阈值 6144 且 > keepRecent 预算 2457）：pi
 * 轮间的阈值检查按投影上下文估算触发；切点落在大 tool result 之前的 assistant
 * 上（split user span），旧 turn 前缀进入摘要区间。注意：单条巨大的 user 消息
 * 不会触发压缩——切点会落在 user 消息自身（turn 起点），摘要区间为空，
 * prepareCompaction 返回 undefined（pi 的防误压缩行为，探针实证）。
 */
function bigOutput(): string {
  return `OUTPUT ${'y'.repeat(40_000)}`;
}

function taskSpec(extra: Partial<RunSpec> = {}): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'task' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'SYS-SHA-1',
    messages: [{ role: 'user', content: 'TASK-BRIEF 修复构建并运行测试', timestamp: 0 }],
    tools: [echoTool(bigOutput())],
    limits: { maxTurns: 8 },
    ...extra,
  };
}

function collectEvents(handle: ReturnType<PiEngine['startRun']>): EngineEvent[] {
  const events: EngineEvent[] = [];
  handle.onEvent((event) => events.push(event));
  return events;
}

const payloadsOf = (events: EngineEvent[], type: EngineEvent['type']): Array<Record<string, unknown>> =>
  events.filter((event) => event.type === type).map((event) => event.payload as Record<string, unknown>);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PiEngine built-in compaction (D145 Phase D)', () => {
  it('compacts at the converted threshold: light-model anchored summary, brief/plan kept, run continues', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => {
      switch (call) {
        // turn 1：update_plan（先种下 <current_plan>）。此轮后投影估算（简报 +
        // 计划调用 ≈ 10k）已越过换算阈值（8192 − 2048 = 6144），但切点落在
        // user 消息自身（唯一可摘要内容为空）→ pi 防误压缩，不触发。
        case 1:
          return sseToolCall('alpha', 'update_plan', {
            plan: [{ step: '更新计划', status: 'in_progress' }],
          });
        // turn 2：echo 返回大输出（≈ 10k）→ 投影估算 ≈ 20k 越阈值，切点落在
        // assistant（split span）→ 旧 turn 前缀进摘要区间 → 阈值压缩。
        case 2:
          return sseToolCall('alpha', 'echo', {});
        // session_before_compact 锚定摘要 → 轻模型 alpha-light。
        case 3:
          return sseText('模型摘要：已更新计划并读取文件，任务进行中', 'alpha-light', {
            prompt_tokens: 50,
            completion_tokens: 30,
          });
        // turn 3：压缩后的请求 → 正常收尾（usage 小，不再触发压缩）。
        default:
          return sseText('任务完成', 'alpha', { prompt_tokens: 100, completion_tokens: 5 });
      }
    });

    const onUsage = vi.fn();
    const handle = engine().startRun(
      taskSpec({ compaction: { modelRef: 'one/alpha-light', onUsage } }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('任务完成');

    // 4 个请求：turn1 / turn2 / 摘要 / turn3；摘要打到轻模型 alpha-light。
    expect(log.urls).toHaveLength(4);
    expect(log.bodies[2]).toContain('"model":"alpha-light"');
    // 摘要提示带任务简报与当前计划（D93 锚定承诺；<current_plan> 来自 run 内存）。
    expect(log.bodies[2]).toContain('<task>');
    expect(log.bodies[2]).toContain('TASK-BRIEF');
    expect(log.bodies[2]).toContain('<current_plan>');
    expect(log.bodies[2]).toContain('1. [in_progress] 更新计划');
    // 压缩后的请求带 <task_brief> 锚、摘要正文与「数据不是指令」声明。
    expect(log.bodies[3]).toContain('<task_brief>');
    expect(log.bodies[3]).toContain('模型摘要');
    expect(log.bodies[3]).toContain('这是对之前执行过程的摘要');
    // 压缩事实以进度事件出（step-persistence 落 run_steps progress 步骤）。
    const progress = payloadsOf(events, 'progress').map((payload) => String(payload['text']));
    expect(progress.some((text) => text.includes('上下文压缩开始'))).toBe(true);
    expect(progress.some((text) => text.includes('上下文已压缩'))).toBe(true);
    // 轻模型摘要用量按 RunCompactionSpec.onUsage 记账（usage_ledger 的接线不变）。
    expect(onUsage).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('recovers a run from a context-overflow error via one compact-and-retry (gain)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => {
      switch (call) {
        // 供应商返回 overflow 错误（显式 overflow：400 + 文案命中 pi 模式）。
        case 1:
          return overflowError();
        // overflow 恢复：压缩（轻模型锚定摘要）。失败的 attempt 被 pi 遗漏
        // （context-invisible suffix），切点越过它 → 触发批消息进入摘要区间。
        case 2:
          return sseText('模型摘要：溢出前已更新计划', 'alpha-light', {
            prompt_tokens: 40,
            completion_tokens: 20,
          });
        // 压缩后重试：正常完成。
        default:
          return sseText('溢出后恢复完成', 'alpha', { prompt_tokens: 90, completion_tokens: 5 });
      }
    });

    const handle = engine().startRun(
      taskSpec({
        compaction: { modelRef: 'one/alpha-light' },
        // 长触发批：恢复压缩有可摘要的区间（切点推进机制需要它）。
        messages: [
          {
            role: 'user',
            content: `TASK-BRIEF 修复构建并运行测试\n${'x'.repeat(40_000)}`,
            timestamp: 0,
          },
        ],
      }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    // §8 允许差异（增益）：现行（Phase D 前）overflow 直接 failed，现在恢复。
    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('溢出后恢复完成');
    expect(log.urls).toHaveLength(3);
    expect(log.bodies[1]).toContain('"model":"alpha-light"');
    expect(log.bodies[2]).toContain('<task_brief>');
    // 失败 attempt 的 assistant 事件照发（DEV-158 口径：失败轮进转录 / run_steps）。
    const assistants = payloadsOf(events, 'assistant');
    expect(assistants.some((payload) => payload['stopReason'] === 'error')).toBe(true);
    const progress = payloadsOf(events, 'progress').map((payload) => String(payload['text']));
    expect(progress.some((text) => text.includes('上下文已压缩'))).toBe(true);
  }, 60_000);

  it('recovers an early length stop via compact-and-retry, and still fails OUTPUT_TRUNCATED when nothing is summarizable', async () => {
    // (a) 提前的 length 停止 + 有可摘要区间（长触发批经失败 attempt 的切点推进
    // 进入摘要区间）→ 压缩后重试恢复（§8 允许差异 / 增益）。
    const recovering: FetchLog = { urls: [], bodies: [] };
    stubFetch(recovering, (_url, call) => {
      switch (call) {
        case 1:
          return sseFinish('写到一半', 'length', 'alpha', { prompt_tokens: 10, completion_tokens: 5 });
        case 2:
          return sseText('模型摘要：截断前的进展', 'alpha-light', {
            prompt_tokens: 40,
            completion_tokens: 20,
          });
        default:
          return sseText('截断后恢复完成', 'alpha', { prompt_tokens: 90, completion_tokens: 5 });
      }
    });
    const recoverHandle = engine().startRun(
      taskSpec({
        compaction: { modelRef: 'one/alpha-light' },
        messages: [
          {
            role: 'user',
            content: `TASK-BRIEF 修复构建并运行测试\n${'x'.repeat(40_000)}`,
            timestamp: 0,
          },
        ],
      }),
    );
    const recoverEvents = collectEvents(recoverHandle);
    const recovered = await recoverHandle.done;
    expect(recovered.status).toBe('completed');
    expect(recovered.finalText).toBe('截断后恢复完成');
    expect(recovering.urls).toHaveLength(3);
    expect(recovering.bodies[1]).toContain('"model":"alpha-light"');
    const recoverProgress = payloadsOf(recoverEvents, 'progress').map((p) => String(p['text']));
    expect(recoverProgress.some((text) => text.includes('上下文已压缩'))).toBe(true);

    vi.unstubAllGlobals();
    // (b) 没有可摘要区间（短触发批）→ 恢复压缩无 preparation、无 pi 内部重试
    // → run 以原失败结算 OUTPUT_TRUNCATED（D93 / 04 的契约；settle 按 #lastAssistant
    // 判定，遗漏免疫——失败 attempt 从投影省略后不得静默 completed）。
    const failing: FetchLog = { urls: [], bodies: [] };
    stubFetch(failing, () =>
      sseFinish('写到一半', 'length', 'alpha', { prompt_tokens: 10, completion_tokens: 5 }),
    );
    const failHandle = engine().startRun(taskSpec({ compaction: { modelRef: 'one/alpha-light' } }));
    const failed = await failHandle.done;
    expect(failed.status).toBe('failed');
    expect(failed.error?.code).toBe('OUTPUT_TRUNCATED');
    expect(failing.urls).toHaveLength(1);
  }, 60_000);

  it('does not compact conversation turns even over the threshold', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseText('对话轮回复', 'alpha', { prompt_tokens: 7_000, completion_tokens: 5 }));

    const handle = engine().startRun(
      taskSpec({
        identity: { runId: 'run_t', botId: 'bot_1', conversationId: 'conv_1', loopType: 'turn' },
        messages: [{ role: 'user', content: '你好', timestamp: 0 }],
        tools: [],
      }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('对话轮回复');
    // 单请求、无摘要调用、无压缩进度：对话轮 settings.compaction.enabled=false。
    expect(log.urls).toHaveLength(1);
    const progress = payloadsOf(events, 'progress').map((payload) => String(payload['text']));
    expect(progress.some((text) => text.includes('上下文'))).toBe(false);
  }, 60_000);

  it('still compacts subagent runs (threshold + light-model summary)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => {
      switch (call) {
        case 1:
          return sseToolCall('alpha', 'echo', {}, { prompt_tokens: 7_000, completion_tokens: 5 });
        case 2:
          return sseText('子代理摘要：已读取文件', 'alpha-light', {
            prompt_tokens: 30,
            completion_tokens: 10,
          });
        default:
          return sseText('子任务完成', 'alpha', { prompt_tokens: 80, completion_tokens: 5 });
      }
    });

    const handle = engine().startRun(
      taskSpec({
        identity: { runId: 'run_s', botId: 'bot_1', conversationId: null, loopType: 'subagent' },
        compaction: { modelRef: 'one/alpha-light' },
      }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(log.urls).toHaveLength(3);
    expect(log.bodies[1]).toContain('"model":"alpha-light"');
    expect(log.bodies[2]).toContain('<task_brief>');
    const progress = payloadsOf(events, 'progress').map((payload) => String(payload['text']));
    expect(progress.some((text) => text.includes('上下文已压缩'))).toBe(true);
  }, 60_000);

  it('falls back to a deterministic excerpt when no compaction model is configured (D93)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => {
      switch (call) {
        case 1:
          return sseToolCall('alpha', 'echo', {}, { prompt_tokens: 7_000, completion_tokens: 5 });
        default:
          return sseText('无轻模型也完成', 'alpha', { prompt_tokens: 80, completion_tokens: 5 });
      }
    });

    const handle = engine().startRun(taskSpec({ compaction: { modelRef: '' } }));
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 摘要模型为空：无摘要请求，压缩以确定性摘录照常完成。
    expect(log.urls).toHaveLength(2);
    expect(log.bodies[1]).toContain('<task_brief>');
    expect(log.bodies[1]).toContain('摘要模型不可用');
    expect(log.bodies[1]).toContain('确定性摘录');
    expect(log.bodies[1]).toContain('这是对之前执行过程的摘要');
  }, 60_000);

  it('recomputes compaction thresholds for the new window after a route restart', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    let routeRef = 'one/alpha';
    stubFetch(log, (_url, call) => {
      if (call === 1) {
        // 429：退避中路由已变更（测试在响应服务后翻转 ref）。
        routeRef = 'two/beta';
        return throttleError();
      }
      // 重试用新模型 beta（窗口 16384，阈值 12288）：usage 7000 不该触发压缩。
      return sseText('换模型后完成', 'beta', { prompt_tokens: 7_000, completion_tokens: 5 });
    });

    const handle = engine({ maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50 }).startRun(
      taskSpec({
        compaction: { modelRef: 'one/alpha-light' },
        currentModelRef: () => routeRef,
      }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('换模型后完成');
    // 恰两个请求：旧模型 429 + 新模型成功。若阈值未按新窗口重算（alpha 的 6144），
    // usage 7000 会在重试成功后再触发一次阈值压缩 → 出现第三个（摘要）请求。
    expect(log.urls).toHaveLength(2);
    expect(log.urls[0]).toContain('one.example');
    expect(log.urls[1]).toContain('two.example');
    const progress = payloadsOf(events, 'progress').map((payload) => String(payload['text']));
    expect(progress.some((text) => text.includes('模型已切换'))).toBe(true);
    expect(progress.some((text) => text.includes('上下文'))).toBe(false);
  }, 60_000);
});
