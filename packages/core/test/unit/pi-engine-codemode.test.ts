import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsSchema, type ProviderInstance, type Settings } from '@kepcup/shared';
import { ToolUsageTracker } from '../../src/agent/tool-usage.js';
import { PiEngine } from '../../src/agent/pi-engine.js';
import type { EngineEvent, RunSpec, ToolDefinition, ToolResult } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';

/**
 * D145 M2（Phase B）：codemode 接入 pi SDK 会话的行为锁定
 * （todo/pi-ecosystem-alignment.md §5 / §8 / §10 O7）。
 *
 * - 三类脚本任务（mock LLM 驱动）：批量读取汇总 / grep 过滤汇总 / MCP 工具批量
 *   调用——脚本内嵌套调用（ctx.executeTool）拿完整数据（无截断 / 无 spill），
 *   codemode 自身输出照常进上下文；
 * - `tool_usage_ledger` 只记 codemode 调用本身（嵌套不产生 kepcup 事件，天然不入账）；
 * - Bot 开关（RunSpec.codemode）关闭或对话轮时 codemode 不在工具面（§5.2 口径 4）；
 * - O7 实测：脚本内大量同参同果嵌套调用不计入 LoopGuard（任务照常完成）；
 * - worker 资源：PI_CODEMODE_MAX_WORKERS 提高 + 多个并行任务同时跑脚本（等审批
 *   场景的占位由 await 门模拟）不因 worker 池上限排队失败。
 */

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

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
    models: [{ id: model, capabilities: ['chat'], contextWindow: 65_536, input }],
  };
}

function settings(): Settings {
  return settingsSchema.parse({
    modelProviders: [instance('one', 'https://one.example/v1', 'alpha')],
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
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const sseText = (text: string, model: string): Response =>
  sseChunks(model, [{ role: 'assistant', content: text }], 'stop');

function sseToolCall(model: string, name: string, args: object, id = 'call_1'): Response {
  return sseChunks(
    model,
    [
      {
        role: 'assistant',
        tool_calls: [
          { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      },
    ],
    'tool_calls',
  );
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

interface FetchLog {
  urls: string[];
  bodies: string[];
}

function stubFetch(
  log: FetchLog,
  answer: (url: string, call: number, body: string) => Response,
): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    log.urls.push(url);
    const body = String(init?.body ?? '');
    log.bodies.push(body);
    return answer(url, log.urls.length, body);
  });
}

function engine(): PiEngine {
  return new PiEngine({
    settings: { get: () => settings() } as unknown as SettingsService,
    secrets: secrets(),
    logger: LOGGER,
  });
}

let workspaceDir: string | null = null;

function workspace(): string {
  workspaceDir ??= mkdtempSync(path.join(tmpdir(), 'kepcup-codemode-test-'));
  return workspaceDir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  if (workspaceDir !== null) {
    rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = null;
  }
  delete process.env.PI_CODEMODE_MAX_WORKERS;
});

function spec(extra: Partial<RunSpec> = {}): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'task' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'SYS-CODEMODE',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    tools: [],
    limits: { maxTurns: 8 },
    cwd: workspace(),
    ...extra,
  };
}

function collectEvents(handle: ReturnType<PiEngine['startRun']>): EngineEvent[] {
  const events: EngineEvent[] = [];
  handle.onEvent((event) => events.push(event));
  return events;
}

/** Feed the kepcup tool events through the ledger exactly like the orchestrator does. */
function ledgerFrom(events: EngineEvent[]): Array<{ toolName: string; callTokens: number; resultTokens: number }> {
  const entries: Array<{ toolName: string; callTokens: number; resultTokens: number }> = [];
  const tracker = new ToolUsageTracker({ record: (entry) => entries.push(entry) });
  for (const event of events) {
    if (event.type === 'tool_call') {
      tracker.call(event.payload);
    } else if (event.type === 'tool_result') {
      tracker.result(event.payload);
    }
  }
  return entries;
}

const toolResults = (events: EngineEvent[]): Array<Record<string, unknown>> =>
  events
    .filter((event) => event.type === 'tool_result')
    .map((event) => event.payload as Record<string, unknown>);

const codemodeResult = (events: EngineEvent[]): string => {
  const result = toolResults(events).find((payload) => payload['toolName'] === 'codemode');
  expect(result).toBeDefined();
  return String(result?.['content'] ?? '');
};

/** A kepcup tool returning huge content (> TOOL_OUTPUT_MAX_CHARS = 30k). */
function bigOutputTool(name: string, tag: string): ToolDefinition {
  return {
    name,
    description: 'returns a large tagged payload',
    parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: [] },
    execute: async (params: { tag?: string }) => {
      const content = `${params.tag ?? tag}:`.padEnd(16, '#') + 'X'.repeat(60_000);
      return { ok: true, content };
    },
  };
}

describe('PiEngine codemode (D145 M2 Phase B)', () => {
  it('runs a batch-read script: nested results reach the script untruncated', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    const script =
      'const r = await Promise.all([tools.bigfile({ tag: "a" }), tools.bigfile({ tag: "b" })]);\n' +
      'return r.map((item) => item.length).join(",");';
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCall('alpha', 'codemode', { code: script })
        : sseText('done', 'alpha'),
    );
    const handle = engine().startRun(
      spec({
        codemode: true,
        tools: [bigOutputTool('bigfile', 'unused')],
      }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    const content = codemodeResult(events);
    // 脚本拿到了两个 60k 全文（长度原样统计）——若嵌套结果被 TOOL_OUTPUT_MAX_CHARS
    // 截断或 spill，这里会变成截断标记的长度。
    expect(content).toContain('60016,60016');
    expect(content).toContain('Script completed');
    // P1-2：codemode 自身输出进上下文，补 kepcup 统一口径——`<untrusted>` 包裹
    // （截断按 TOOL_OUTPUT_MAX_CHARS，本次未触发）。
    expect(content.startsWith('<untrusted>')).toBe(true);
    const secondRequest = JSON.parse(log.bodies[1] ?? '{}') as {
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const toolMessage = secondRequest.messages?.find((message) => message.role === 'tool');
    expect(String(toolMessage?.['content'] ?? '')).toContain('<untrusted>');
    // codemode 自身输出照常进上下文（tool_result 事件就是模型看到的），且只有
    // codemode 本身出现在台账里（嵌套不产生 kepcup 事件）。
    const ledger = ledgerFrom(events);
    expect(ledger.map((entry) => entry.toolName)).toEqual(['codemode']);
  }, 30_000);

  it('runs a grep-filter script: the filter sees the full raw output', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    const script =
      'const r = await tools.grep_mock({});\n' +
      'const lines = r.split("\\n").filter((line) => line.startsWith("ERROR"));\n' +
      'return lines.length + "/" + r.split("\\n").length;';
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCall('alpha', 'codemode', { code: script })
        : sseText('done', 'alpha'),
    );
    const lines = Array.from({ length: 1500 }, (_, index) =>
      index % 3 === 0 ? `ERROR line ${index}` : `info line ${index}`,
    );
    const handle = engine().startRun(
      spec({
        codemode: true,
        tools: [
          {
            name: 'grep_mock',
            description: 'returns grep-like lines',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => ({ ok: true, content: lines.join('\n') }),
          },
        ],
      }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 1500 行全文（约 17k 字符，未截断口径）里过滤出 500 个 ERROR。
    expect(codemodeResult(events)).toContain('500/1500');
  }, 30_000);

  it('batches MCP tool calls with allSettled and keeps partial failures', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    const script =
      'const r = await Promise.allSettled([tools.mcp_demo_ping({ n: 1 }), tools.mcp_demo_ping({ n: 2 }), tools.mcp_demo_fail({})]);\n' +
      'return r.map((entry) => entry.status === "fulfilled" ? String(entry.value) : "rejected").join("|");';
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCall('alpha', 'codemode', { code: script })
        : sseText('done', 'alpha'),
    );
    const mcpPing: ToolDefinition = {
      name: 'mcp_demo_ping',
      description: 'demo MCP tool',
      parameters: { type: 'object', properties: { n: { type: 'number' } }, required: [] },
      mcp: { serverId: 'demo', serverName: 'demo', tool: 'ping' },
      execute: async (params: { n?: number }) => ({ ok: true, content: `pong:${params.n ?? 0}` }),
    };
    const mcpFail: ToolDefinition = {
      name: 'mcp_demo_fail',
      description: 'demo MCP tool that fails',
      parameters: { type: 'object', properties: {}, required: [] },
      mcp: { serverId: 'demo', serverName: 'demo', tool: 'fail' },
      execute: async () => ({ ok: false, content: 'boom', errorCode: 'MCP_CALL_FAILED' }),
    };
    const handle = engine().startRun(
      spec({ codemode: true, tools: [mcpPing, mcpFail] }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // P2-3：嵌套失败补 isError → toScriptValue 对失败调用 reject——allSettled
    // 的失败分支是 'rejected'，成功结果不丢、脚本继续。
    expect(codemodeResult(events)).toContain('pong:1|pong:2|rejected');
    // 失败调用的错误文本出现在 codemode 的调用记录（details）而不进脚本取值。
    const ledger = ledgerFrom(events);
    expect(ledger.map((entry) => entry.toolName)).toEqual(['codemode']);
  }, 30_000);

  it('keeps codemode out of the tool face when the bot switch is off or the loop is a turn', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseText('done', 'alpha'));
    const tool: ToolDefinition = {
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: '' }),
    };

    // 任务面 + 开关关闭：RunSpec.codemode 缺省（undefined）= 不注册。
    await engine().startRun(spec({ tools: [tool] })).done;
    // 对话轮：O2——即使误传 codemode: true 也不注册（引擎按 loopType 防御）。
    await engine()
      .startRun(
        spec({
          codemode: true,
          identity: { runId: 'run_2', botId: 'bot_1', conversationId: 'conv_1', loopType: 'turn' },
          tools: [tool],
        }),
      )
      .done;

    const requestedTools = log.bodies.map(
      (body) =>
        (JSON.parse(body) as { tools?: Array<{ function?: { name?: string } }> }).tools?.map(
          (entry) => entry.function?.name ?? '',
        ) ?? [],
    );
    for (const names of requestedTools) {
      // 任务面注册 update_plan（kepcup-tools 的任务面计划工具）；codemode 不出现。
      expect(names).toContain('echo');
      expect(names).not.toContain('codemode');
    }
  }, 30_000);

  it('activates codemode in the request tool face when enabled for a task run', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseText('done', 'alpha'));
    await engine().startRun(spec({ codemode: true, tools: [] })).done;
    const request = JSON.parse(log.bodies[0] ?? '{}') as {
      tools?: Array<{ function?: { name?: string } }>;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    expect(request.tools?.map((entry) => entry.function?.name)).toContain('codemode');
  }, 30_000);

  it('does not trip LoopGuard on repeated identical nested calls (O7 evidence)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    // 任务空转阈值（D93 缺省）：warn 3 / stop 6 / window 12。脚本内 8 次同参同果
    // 调用超过 stop 阈值——顶层重复会被阻止（LOOP_DETECTED，pi-engine-tool-hooks
    // 已锁），嵌套重复合法且不计入（O7：只看顶层）。
    const script =
      'const out = [];\n' +
      'for (let i = 0; i < 8; i++) { out.push(await tools.steady({})); }\n' +
      'return out.join("");';
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCall('alpha', 'codemode', { code: script })
        : sseText('done', 'alpha'),
    );
    const handle = engine().startRun(
      spec({
        codemode: true,
        tools: [
          {
            name: 'steady',
            description: 'always the same answer',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => ({ ok: true, content: 'same' }),
          },
        ],
      }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(codemodeResult(events)).toContain('same'.repeat(8));
    const blocked = toolResults(events).filter(
      (payload) => payload['errorCode'] === 'LOOP_DETECTED',
    );
    expect(blocked).toHaveLength(0);
  }, 30_000);

  it('runs three concurrent scripts across parallel runs with a raised worker cap', async () => {
    // pi 全进程 worker 上限由 PI_CODEMODE_MAX_WORKERS 决定（缺省 2，每次调用读
    // env）。设为 4 后三个并行任务同时各跑一个脚本（模拟「多个并行任务同时等
    // 审批」的占位：await 门），互不排队 60 秒失败。
    process.env.PI_CODEMODE_MAX_WORKERS = '4';
    const log: FetchLog = { urls: [], bodies: [] };
    const gateResolvers: Array<() => void> = [];
    // 三个并行 run 共用一个 fetch 桩：带工具结果的续跑请求（role:"tool"）答
    // done，其余（各自的首轮）答 codemode 调用。
    stubFetch(log, (_url, _call, body) =>
      body.includes('"role":"tool"')
        ? sseText('done', 'alpha')
        : sseToolCall('alpha', 'codemode', { code: 'return await tools.gated({});' }),
    );
    const gated: ToolDefinition = {
      name: 'gated',
      description: 'blocks until the test releases it (approval-wait stand-in)',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () =>
        await new Promise<ToolResult>((resolve) => {
          gateResolvers.push(() => resolve({ ok: true, content: 'released' }));
        }),
    };
    const engineRef = engine();
    const runs = [1, 2, 3].map((index) =>
      engineRef.startRun(
        spec({
          codemode: true,
          identity: {
            runId: `run_${index}`,
            botId: 'bot_1',
            conversationId: 'conv_1',
            loopType: 'task',
          },
          tools: [gated],
        }),
      ),
    );
    const events = runs.map((handle) => collectEvents(handle));
    // 三个脚本都在等门（各占一个 worker）；全部放行后都应完成。
    await vi.waitFor(() => expect(gateResolvers.length).toBe(3), { timeout: 20_000 });
    for (const release of gateResolvers) release();
    const outcomes = await Promise.all(runs.map((handle) => handle.done));
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('completed');
    }
    for (const runEvents of events) {
      expect(codemodeResult(runEvents)).toContain('released');
    }
  }, 40_000);
});
