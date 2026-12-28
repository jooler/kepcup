import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  settingsSchema,
  type ProviderInstance,
  type Settings,
  type TaskLoopSettings,
} from '@kepcup/shared';
import { PiEngine } from '../../src/agent/pi-engine.js';
import { SCREENSHOT_OMITTED_NOTE } from '../../src/agent/tool-execution.js';
import type { EffectRecorder } from '../../src/agent/effects/recorder.js';
import type { EngineEvent, RunSpec, ToolDefinition } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';

/**
 * D145 A0：工具管线迁到 pi 原生钩子后的行为等价锁定（todo/pi-ecosystem-alignment.md §4.1 / §8）。
 *
 * - 空转检测：`beforeToolCall` block（工具本体不执行 → 不触发 executeToolSafely，
 *   台账 begin 不发生）；record / warn 后缀 / `tool_result` 事件在 `afterToolCall`。
 * - 文案与事件口径不变：warn 后缀、非 fatal progress、`LOOP_DETECTED` 错误码与结算。
 * - steer 时 LoopGuard reset 的既有接线不变。
 * - 工具集校验由 pi 承担：未知工具在钩子之前就被 `Tool <name> not found` 拒绝。
 */

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

/** 现行文案（pi-engine.ts beforeToolCall），与引擎逐字一致。 */
const NONFATAL_BLOCK_TEXT =
  '检测到重复操作（LOOP_DETECTED）：本次调用没有执行。请停止重复，改用其他做法或直接给出结果。';
const FATAL_BLOCK_TEXT =
  '检测到被阻止的重复操作仍在继续：任务中止（LOOP_DETECTED）。请换一种方法，或把当前进展写进结果。';
const LOOP_PROGRESS_TEXT = '检测到重复操作，请换一种方法';

function secrets(): SecretsService {
  return {
    getValue: () => 'sk-test',
    hasValue: () => true,
    names: () => ['provider:one'],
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

function settings(input: Array<'text' | 'image'> = ['text']): Settings {
  return settingsSchema.parse({
    modelProviders: [instance('one', 'https://one.example/v1', 'alpha', input)],
    defaultMainModel: 'one/alpha',
  });
}

/** Minimal OpenAI-compatible SSE stream (deltas, then `finish`). */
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
  return sseChunks(
    model,
    [
      {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    ],
    'tool_calls',
  );
}

/** One assistant message with several tool calls (pi parallel batch). */
function sseTwoToolCalls(
  model: string,
  calls: Array<{ id: string; name: string; args: object }>,
): Response {
  return sseChunks(
    model,
    [
      {
        role: 'assistant',
        tool_calls: calls.map((call, index) => ({
          index,
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      },
    ],
    'tool_calls',
  );
}

/** Logger that records warn messages (degradation-path assertions). */
function recordingLogger(): { logger: never; warns: string[] } {
  const warns: string[] = [];
  const logger = {
    debug: () => {},
    info: () => {},
    warn: (_obj: object, msg: string) => warns.push(msg),
    error: () => {},
  } as never;
  return { logger, warns };
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

interface FetchLog {
  urls: string[];
  bodies: string[];
}

/**
 * Stubbed fetch that answers with `answer(callNumber)` and honors an already
 * aborted signal like real fetch does (rejects instead of returning 200), so
 * an aborted run stops at the provider boundary.
 */
function stubFetch(log: FetchLog, answer: (call: number) => Response): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal | undefined;
    if (signal?.aborted) {
      throw new DOMException('This operation was aborted', 'AbortError');
    }
    log.urls.push(urlOf(input));
    log.bodies.push(String(init?.body ?? ''));
    return answer(log.urls.length);
  });
}

/** Effects recorder that only counts `begin` (ledger rows start before execution). */
function effectSpy(beginCalls: Array<{ tool: string }>): EffectRecorder {
  return {
    begin: async ({ tool }) => {
      beginCalls.push({ tool: tool.name });
      return null;
    },
  };
}

const SMALL_LOOP: TaskLoopSettings = {
  idleGuardEnabled: true,
  idleWarnAfter: 2,
  idleStopAfter: 3,
  idleWindowCalls: 10,
  tokenSoftBudget: 0,
  stallTimeoutMinutes: 0,
  maxWallMinutes: 0,
};

function taskSpec(tools: ToolDefinition[], loop: TaskLoopSettings = SMALL_LOOP): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'task' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'S',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    tools,
    taskLoop: loop,
    limits: { maxTurns: 12 },
  };
}

/** 对话轮 spec（loopGuard 为 null 的路径）。 */
function turnSpec(tools: ToolDefinition[]): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'turn' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'S',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    tools,
    limits: { maxTurns: 8 },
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PiEngine native tool hooks (D145 A0)', () => {
  it('warns twice, then blocks without executing the tool body; a second blocked repeat fails the run', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseToolCall('alpha', 'collect', { q: 'same' }));

    const executions: Array<unknown> = [];
    const tool: ToolDefinition = {
      name: 'collect',
      description: 'collect',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      execute: async (params) => {
        executions.push(params);
        return { ok: true, content: 'same output' };
      },
    };
    const beginCalls: Array<{ tool: string }> = [];
    const engine = new PiEngine({
      settings: { get: () => settings() } as unknown as SettingsService,
      secrets: secrets(),
      logger: LOGGER,
      effects: effectSpy(beginCalls),
    });

    const handle = engine.startRun(taskSpec([tool]));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    // warnAfter 2 / stopAfter 3：调用 1-3 执行；第 4 次被前置 block（不执行）；
    // 第 5 次 fatal → 任务结算 failed。
    expect(executions).toHaveLength(3);
    // 被前置 block 的调用不进 executeToolSafely → 台账 begin 不发生。
    expect(beginCalls).toEqual([{ tool: 'collect' }, { tool: 'collect' }, { tool: 'collect' }]);
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' ? outcome.error : null).toEqual({
      code: 'LOOP_DETECTED',
      message: FATAL_BLOCK_TEXT,
    });

    // tool_call 步骤照发（pi 对 block 的调用也发 tool_execution_start）。
    expect(payloadsOf(events, 'tool_call')).toHaveLength(5);

    const results = payloadsOf(events, 'tool_result');
    const blocked = results.filter((payload) => payload['errorCode'] === 'LOOP_DETECTED');
    expect(blocked).toHaveLength(2);
    // 非 fatal block：文案、ok/errorCode 口径与现行一致。
    expect(blocked[0]).toEqual({
      toolCallId: 'call_1',
      toolName: 'collect',
      ok: false,
      content: NONFATAL_BLOCK_TEXT,
      errorCode: 'LOOP_DETECTED',
    });
    // fatal block：文案不变。
    expect(blocked[1]).toMatchObject({ ok: false, content: FATAL_BLOCK_TEXT });

    // warn 后缀（第 2 次执行后）：事件口径不变。
    const warned = results.filter((payload) => String(payload['content']).includes('[空转提醒]'));
    expect(warned).toEqual([
      {
        toolCallId: 'call_1',
        toolName: 'collect',
        ok: true,
        content:
          'same output\n\n[空转提醒] 相同的调用与结果已重复 2 次：请换一种做法，或把当前进展写进结果，不要继续重复。',
      },
    ]);
    // 非 fatal 的 progress 提醒照发（fatal 不发）。同文案出现两次：一次来自
    // warn（第 2 次执行后）、一次来自非 fatal block——与现行实现一致。
    expect(
      payloadsOf(events, 'progress').filter((payload) => payload['text'] === LOOP_PROGRESS_TEXT),
    ).toHaveLength(2);

    // 模型可见性：warn 后缀进入下一次请求（R3），被 block 的 reason 进入
    // 再下一次请求（R5）——pi 把 block reason 作为工具结果交给模型。
    expect(log.bodies[2]).toContain('[空转提醒]');
    expect(log.bodies[4]).toContain('检测到重复操作（LOOP_DETECTED）');
  }, 30_000);

  it('steering resets the guard: the repeated call warns again instead of blocking', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (call) =>
      call < 5 ? sseToolCall('alpha', 'collect', { q: 'same' }) : sseText('done', 'alpha'),
    );

    const tool: ToolDefinition = {
      name: 'collect',
      description: 'collect',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      execute: async () => ({ ok: true, content: 'same output' }),
    };
    const engine = new PiEngine({
      settings: { get: () => settings() } as unknown as SettingsService,
      secrets: secrets(),
      logger: LOGGER,
    });

    const handle = engine.startRun(taskSpec([tool]));
    const events = collectEvents(handle);
    // 第 2 次执行的 tool_result（warn 后缀）到达时注入新指令。监听器只记录
    // 返回值：监听器内的同步 expect 抛出的 AssertionError 会被 afterToolCall
    // 的兜底 catch 吞掉（pi-engine.ts），断言必须在 run 结束后做。
    let steerAccepted: boolean | null = null;
    handle.onEvent((event) => {
      if (
        event.type === 'tool_result' &&
        steerAccepted === null &&
        String((event.payload as { content?: string }).content ?? '').includes('[空转提醒]')
      ) {
        steerAccepted = handle.steer('中途新指示，请按新指令执行');
      }
    });
    const outcome = await handle.done;
    expect(steerAccepted).toBe(true);

    // reset 后计数清零：第 3、4 次照常执行并再次 warn，而不是 block。
    expect(outcome).toMatchObject({ status: 'completed', finalText: 'done' });
    const warned = payloadsOf(events, 'tool_result').filter((payload) =>
      String(payload['content']).includes('[空转提醒]'),
    );
    expect(warned).toHaveLength(2);
    expect(
      payloadsOf(events, 'tool_result').filter(
        (payload) => payload['errorCode'] === 'LOOP_DETECTED',
      ),
    ).toHaveLength(0);
    // steer 消息进入了下一次请求（reset 的同一接线）。
    expect(log.bodies[2]).toContain('中途新指示');
  }, 30_000);

  it('keeps the tool_result event field parity (errorCode / outcome / sensitiveParams / imageCount)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (call) =>
      call === 1 ? sseToolCall('alpha', 'shoot', {}) : sseText('done', 'alpha'),
    );

    const tool: ToolDefinition = {
      name: 'shoot',
      description: 'shoot',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({
        ok: false,
        content: 'snapshot failed',
        errorCode: 'BROWSER_OUTCOME_UNKNOWN',
        outcome: 'uncertain',
        sensitiveParams: ['password'],
        images: [{ mimeType: 'image/png', base64: 'aGk=' }],
      }),
    };
    const engine = new PiEngine({
      settings: { get: () => settings(['text', 'image']) } as unknown as SettingsService,
      secrets: secrets(),
      logger: LOGGER,
    });

    const handle = engine.startRun(taskSpec([tool], { ...SMALL_LOOP, idleGuardEnabled: false }));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 字段口径与现行 execute 包装逐字段一致（含按模型能力计的 imageCount）。
    expect(payloadsOf(events, 'tool_result')).toEqual([
      {
        toolCallId: 'call_1',
        toolName: 'shoot',
        ok: false,
        content: 'snapshot failed',
        errorCode: 'BROWSER_OUTCOME_UNKNOWN',
        outcome: 'uncertain',
        sensitiveParams: ['password'],
        imageCount: 1,
      },
    ]);
    // 模型侧：图片按模型能力注入（toolResultBlocks 仍在 execute 路径）。
    expect(log.bodies[1]).toContain('aGk=');
  }, 30_000);

  it('lets pi reject a call for a tool outside the loop tool set before any hook runs', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (call) =>
      call === 1 ? sseToolCall('alpha', 'ghost', {}) : sseText('done', 'alpha'),
    );

    const executions: Array<unknown> = [];
    const tool: ToolDefinition = {
      name: 'collect',
      description: 'collect',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => {
        executions.push('called');
        return { ok: true, content: 'x' };
      },
    };
    const beginCalls: Array<{ tool: string }> = [];
    const engine = new PiEngine({
      settings: { get: () => settings() } as unknown as SettingsService,
      secrets: secrets(),
      logger: LOGGER,
      effects: effectSpy(beginCalls),
    });

    const handle = engine.startRun(taskSpec([tool], { ...SMALL_LOOP, idleGuardEnabled: false }));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    // pi 在 prepareToolCall 里找不到工具 → 错误工具结果，工具本体与钩子都不碰。
    expect(outcome.status).toBe('completed');
    expect(executions).toHaveLength(0);
    expect(beginCalls).toHaveLength(0);
    expect(payloadsOf(events, 'tool_result')).toHaveLength(0);
    expect(log.bodies[1]).toContain('Tool ghost not found');
  }, 30_000);

  it('blocks only the repeated call in a mixed batch; the sibling still runs and the run continues', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    let request = 0;
    stubFetch(log, () => {
      request += 1;
      if (request <= 3) return sseToolCall('alpha', 'repeat', { q: 'same' });
      if (request === 4) {
        // pi parallel 批：preflight 串行（repeat 先被 block）+ thunk 并发（sibling 照常执行）。
        return sseTwoToolCalls('alpha', [
          { id: 'call_a', name: 'repeat', args: { q: 'same' } },
          { id: 'call_b', name: 'sibling', args: { q: 'other' } },
        ]);
      }
      return sseText('done', 'alpha');
    });

    const executions: string[] = [];
    const repeat: ToolDefinition = {
      name: 'repeat',
      description: 'repeat',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      execute: async () => {
        executions.push('repeat');
        return { ok: true, content: 'same output' };
      },
    };
    const sibling: ToolDefinition = {
      name: 'sibling',
      description: 'sibling',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      execute: async () => {
        executions.push('sibling');
        return { ok: true, content: 'sibling done' };
      },
    };
    const beginCalls: Array<{ tool: string }> = [];
    const engine = new PiEngine({
      settings: { get: () => settings() } as unknown as SettingsService,
      secrets: secrets(),
      logger: LOGGER,
      effects: effectSpy(beginCalls),
    });

    const handle = engine.startRun(taskSpec([repeat, sibling]));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    // 3 次单发到阈值后：第 4 轮 repeat 被前置 block（本体不再执行），sibling 照常执行。
    expect(executions).toEqual(['repeat', 'repeat', 'repeat', 'sibling']);
    expect(beginCalls).toEqual([
      { tool: 'repeat' },
      { tool: 'repeat' },
      { tool: 'repeat' },
      { tool: 'sibling' },
    ]);
    // 非 fatal block 不打断 run。
    expect(outcome.status).toBe('completed');

    // 批内顺序：blocked 的 tool_result 步骤先于兄弟的 tool_result
    // （preflight 阶段发 blocked 事件，兄弟在执行完成后的 afterToolCall 发）。
    const results = payloadsOf(events, 'tool_result');
    const blockedIdx = results.findIndex((payload) => payload['errorCode'] === 'LOOP_DETECTED');
    const siblingIdx = results.findIndex((payload) => payload['toolName'] === 'sibling');
    expect(blockedIdx).toBeGreaterThanOrEqual(0);
    expect(siblingIdx).toBeGreaterThan(blockedIdx);
    expect(results[blockedIdx]).toEqual({
      toolCallId: 'call_a',
      toolName: 'repeat',
      ok: false,
      content: NONFATAL_BLOCK_TEXT,
      errorCode: 'LOOP_DETECTED',
    });

    // 模型同时拿到 block 文案与兄弟结果，下一轮继续。
    expect(log.bodies[4]).toContain('检测到重复操作（LOOP_DETECTED）');
    expect(log.bodies[4]).toContain('sibling done');
  }, 30_000);

  it('rebuilds a warned result with the image-degradation note when the model has no image input', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (call) =>
      call <= 2 ? sseToolCall('alpha', 'shoot', {}) : sseText('done', 'alpha'),
    );

    const tool: ToolDefinition = {
      name: 'shoot',
      description: 'shoot',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({
        ok: true,
        content: 'shot',
        images: [{ mimeType: 'image/png', base64: 'aGk=' }],
      }),
    };
    const engine = new PiEngine({
      settings: { get: () => settings(['text']) } as unknown as SettingsService,
      secrets: secrets(),
      logger: LOGGER,
    });

    const handle = engine.startRun(taskSpec([tool]));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // warn 事件的重建口径：无 imageCount（模型不收图），content 带后缀。
    const warned = payloadsOf(events, 'tool_result').filter((payload) =>
      String(payload['content']).includes('[空转提醒]'),
    );
    expect(warned).toEqual([
      {
        toolCallId: 'call_1',
        toolName: 'shoot',
        ok: true,
        content:
          'shot\n\n[空转提醒] 相同的调用与结果已重复 2 次：请换一种做法，或把当前进展写进结果，不要继续重复。',
      },
    ]);
    // 模型侧：warn 后缀与图像降级说明都在重建后的结果里，字节不进请求。
    expect(log.bodies[2]).toContain('[空转提醒]');
    expect(log.bodies[2]).toContain(SCREENSHOT_OMITTED_NOTE);
    expect(log.bodies[2]).not.toContain('aGk=');
  }, 30_000);

  it('keeps terminate on the warned override so the batch still ends early', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseToolCall('alpha', 'stop', {}));

    let toolCalls = 0;
    const tool: ToolDefinition = {
      name: 'stop',
      description: 'stop',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => {
        // 第 1 次不终止（否则批次在 warn 之前就结束）；第 2 次与 warn 同发。
        toolCalls += 1;
        return toolCalls === 1
          ? { ok: true, content: 'same output' }
          : { ok: true, content: 'same output', terminate: true };
      },
    };
    const engine = new PiEngine({
      settings: { get: () => settings() } as unknown as SettingsService,
      secrets: secrets(),
      logger: LOGGER,
    });

    const handle = engine.startRun(taskSpec([tool]));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    // 第 2 次调用 warn 与 terminate 同发：override 必须保留 terminate
    // （afterResult.terminate ?? result.terminate），批次照常提前结束——
    // 若 override 把 terminate 写成 false，会有第三次请求。
    expect(log.urls).toHaveLength(2);
    // terminate 工具批次结束：最后一条 assistant 停在 toolUse，按静默结束（skipReply）结算。
    expect(outcome).toMatchObject({ status: 'completed', finalText: '', skipReply: true });
    const warned = payloadsOf(events, 'tool_result').filter((payload) =>
      String(payload['content']).includes('[空转提醒]'),
    );
    expect(warned).toHaveLength(1);
    expect(
      payloadsOf(events, 'progress').filter((payload) => payload['text'] === LOOP_PROGRESS_TEXT),
    ).toHaveLength(1);
  }, 30_000);

  it('degrades to the executed result when tool_result post-processing throws', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (call) =>
      call === 1 ? sseToolCall('alpha', 'grab', {}) : sseText('done', 'alpha'),
    );

    const tool: ToolDefinition = {
      name: 'grab',
      description: 'grab',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: 'real result text' }),
    };
    const { logger, warns } = recordingLogger();
    const engine = new PiEngine({
      settings: { get: () => settings() } as unknown as SettingsService,
      secrets: secrets(),
      logger,
    });

    const handle = engine.startRun(turnSpec([tool]));
    // 先注册的记录器在抛错监听器之前收到事件；抛错发生在 afterToolCall 的
    // 事件发射内，必须被兜底 catch 降级（真实结果照常给模型），不得替换成
    // 错误结果、不得打断 loop。
    const seen: EngineEvent[] = [];
    handle.onEvent((event) => seen.push(event));
    handle.onEvent((event) => {
      if (event.type === 'tool_result') throw new Error('boom');
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(seen.some((event) => event.type === 'tool_result')).toBe(true);
    expect(warns.some((msg) => msg.includes('tool result post-processing failed'))).toBe(true);
    expect(log.bodies[1]).toContain('real result text');
    expect(log.bodies[1]).not.toContain('boom');
  }, 30_000);
});
