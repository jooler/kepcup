import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsSchema, type ProviderInstance, type Settings } from '@kepcup/shared';
import { PiEngine } from '../../src/agent/pi-engine.js';
import type { EngineEvent, RunSpec, ToolDefinition } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';
import { MCP_DEFERRED_TOOLS_SERVER_THRESHOLD, wrapMcpToolEntries } from '../../src/mcp/tools.js';
import { classifyRiskDetailed } from '../../src/mcp/risk.js';
import { decideMcpTool } from '../../src/mcp/policy.js';
import type { McpServer } from '@kepcup/shared';
import type { McpToolEntry } from '../../src/mcp/tools.js';
import { ToolOutputSpill } from '../../src/agent/tool-output-spill.js';

/**
 * D145 M3（Phase C，todo §6）：MCP 工具经 kepcup-mcp 扩展注册后的 exposure 三档
 * 行为（O4 拍板）与 tool_search 激活接线（mock LLM 驱动）。
 *
 * - codemode 缺省：脚本可达（structuredContent 完整到达）、不占声明预算（请求
 *   tools 列表不含它）；
 * - direct（用户逐工具显式策略 = 勾选面）：声明给模型直调；
 * - deferred（大型 server）：不声明，model 经 tool_search 查找并加载后才声明、
 *   直调；无 deferred 工具时 tool_search 不在工具面；
 * - P3-5 加固：fire-and-forget 嵌套后的父收尾整组清理——伪造同 id 的顶层调用
 *   拿不到嵌套豁免（照常截断 / spill / <untrusted>）。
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

function instance(id: string, baseUrl: string, model: string): ProviderInstance {
  return {
    id,
    vendor: null,
    name: id,
    baseUrl,
    enabled: true,
    api: 'openai-completions',
    builtinCatalog: false,
    models: [{ id: model, capabilities: ['chat'], contextWindow: 65_536, input: ['text'] }],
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

interface FetchLog {
  urls: string[];
  bodies: string[];
}

function stubFetch(log: FetchLog, respond: (url: string, call: number) => Response): void {
  let call = 0;
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    log.urls.push(url);
    log.bodies.push(String(init?.body ?? ''));
    call += 1;
    return respond(url, call);
  });
}

let workspaceDir: string | null = null;

function workspace(): string {
  workspaceDir ??= mkdtempSync(path.join(tmpdir(), 'kepcup-mcp-exposure-'));
  return workspaceDir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  if (workspaceDir !== null) {
    rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = null;
  }
});

function engine(): PiEngine {
  return new PiEngine({
    settings: { get: () => settings() } as unknown as SettingsService,
    secrets: secrets(),
    logger: LOGGER,
  });
}

function spec(extra: Partial<RunSpec> = {}): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'task' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'SYS-MCP-EXPOSURE',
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

const toolResults = (events: EngineEvent[]): Array<Record<string, unknown>> =>
  events
    .filter((event) => event.type === 'tool_result')
    .map((event) => event.payload as Record<string, unknown>);

const codemodeResult = (events: EngineEvent[]): string => {
  const result = toolResults(events).find((payload) => payload['toolName'] === 'codemode');
  expect(result).toBeDefined();
  return String(result?.['content'] ?? '');
};

const declaredTools = (body: string): string[] =>
  ((JSON.parse(body) as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []).map(
    (entry) => entry.function?.name ?? '',
  );

// --- MCP 包装工具构造（与 orchestrator 同一条包装管道） -----------------------

const SERVER: McpServer = {
  id: 'demo',
  name: 'demo',
  transport: 'http',
  url: 'http://127.0.0.1/demo',
  enabled: true,
  autoApprove: false,
};

function mcpEntries(
  toolNames: string[],
  serverOverride: Partial<McpServer> = {},
): McpToolEntry[] {
  const server = { ...SERVER, ...serverOverride };
  return toolNames.map((name) => ({
    server,
    tool: { name, inputSchema: { type: 'object', properties: {} } },
    name: `mcp_demo_${name}`,
    decision: decideMcpTool(server, name, classifyRiskDetailed({ name })),
  }));
}

function wrapEntries(entries: McpToolEntry[]): ToolDefinition[] {
  return wrapMcpToolEntries({
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'task' },
    entries,
    mcp: {
      callTool: async (_server: unknown, tool: string) => ({
        content: [{ type: 'text', text: `pong from ${tool}` }],
        structuredContent: { answer: 42, tool },
      }),
    } as never,
    gateway: { mcpToolCall: async () => ({}) } as never,
    secrets: { redact: (text: string) => text } as never,
    exposure: { codemodeActive: true },
  });
}

describe('MCP exposure: codemode default (O4)', () => {
  it('a default MCP tool is script-reachable with full structuredContent but not declared', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    const script =
      'const r = await tools.mcp_demo_ping({});\n' +
      'return "answer=" + r.structuredContent.answer + " text=" + r.content[0].text;';
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCall('alpha', 'codemode', { code: script })
        : sseText('done', 'alpha'),
    );
    const tools = wrapEntries(mcpEntries(['ping']));
    const handle = engine().startRun(spec({ codemode: true, tools }));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 第一条请求的声明面没有该工具（exposure=codemode 不占声明预算）。
    const first = declaredTools(log.bodies[0] ?? '');
    expect(first).toContain('codemode');
    expect(first).not.toContain('mcp_demo_ping');
    // 脚本经 ctx.executeTool 调到它，拿到完整 structuredContent（CallToolResult
    // 整包：content 块 + structuredContent）。
    expect(codemodeResult(events)).toContain('answer=42 text=pong from ping');
    // 嵌套调用的 toolCallId 出现在 codemode 调用记录（run_steps 配对不回退）。
  }, 30_000);

  it('a server isError result with structuredContent still resolves in the script and carries the isError flag (M2 P2-3 intentional exception; P3-1 lock)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    const script =
      'const r = await tools.mcp_demo_ping({});\n' +
      'return "isError=" + r.isError + " partial=" + r.structuredContent.partial;';
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCall('alpha', 'codemode', { code: script })
        : sseText('done', 'alpha'),
    );
    const tools = wrapMcpToolEntries({
      identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'task' },
      entries: mcpEntries(['ping']),
      mcp: {
        // 服务器把业务失败封装成 isError 结果 + 部分结构化数据（MCP 官方语义）。
        callTool: async (_server: unknown, tool: string) => ({
          content: [{ type: 'text', text: `boom from ${tool}` }],
          structuredContent: { partial: true },
          isError: true,
        }),
      } as never,
      gateway: { mcpToolCall: async () => ({}) } as never,
      secrets: { redact: (text: string) => text } as never,
      exposure: { codemodeActive: true },
    });
    const handle = engine().startRun(spec({ codemode: true, tools }));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 脚本 **resolve**（不 reject）：声明了 outputSchema 的工具，toScriptValue 优先
    // 取 structuredContent——pi MCP 官方语义是「isError 是错误结果给模型，脚本
    // 拿到带 isError 标记的结果自己判断」。M2 P2-3 的 reject 口径只覆盖无
    // structuredContent 的失败；registerKepcupTool 同时带 isError 与
    // structuredContent 的返回形态由本用例锁定。
    expect(codemodeResult(events)).toContain('isError=true partial=true');
  }, 30_000);
});

describe('MCP exposure: direct (user per-tool policy opt-in)', () => {
  it('an explicitly opted-in tool is declared to the model and directly callable', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) =>
      call === 1 ? sseToolCall('alpha', 'mcp_demo_hot', {}, 'call_1') : sseText('done', 'alpha'),
    );
    const tools = wrapEntries(
      mcpEntries(['hot'], { toolPolicies: { hot: { approval: 'ask' } } }),
    );
    expect(tools[0]?.pi?.exposure).toBe('direct');
    const handle = engine().startRun(spec({ codemode: true, tools }));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 声明面有它（direct），模型直调成功。
    expect(declaredTools(log.bodies[0] ?? '')).toContain('mcp_demo_hot');
    const result = toolResults(events).find((payload) => payload['toolName'] === 'mcp_demo_hot');
    expect(result).toBeDefined();
    expect(String(result?.['content'] ?? '')).toContain('pong from hot');
  }, 30_000);
});

describe('MCP exposure: deferred (large server) + tool_search', () => {
  it('a large server tool is undeclared until tool_search loads it, then directly callable', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => {
      if (call === 1) return sseToolCall('alpha', 'tool_search', { query: 'issue_0' }, 'call_1');
      if (call === 2) return sseToolCall('alpha', 'mcp_demo_issue_0', {}, 'call_2');
      return sseText('done', 'alpha');
    });
    const names = Array.from({ length: MCP_DEFERRED_TOOLS_SERVER_THRESHOLD + 1 }, (_, i) => `issue_${i}`);
    const tools = wrapEntries(mcpEntries(names));
    expect(tools[0]?.pi?.exposure).toBe('deferred');
    const handle = engine().startRun(spec({ codemode: true, tools }));
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // tool_search 在工具面（deferred 存在 → 激活），deferred 工具本体不在声明面。
    const first = declaredTools(log.bodies[0] ?? '');
    expect(first).toContain('tool_search');
    expect(first).not.toContain('mcp_demo_issue_0');
    // tool_search 加载命中（BM25 按 namespace + 描述排序），第二条请求声明它。
    const searchResult = toolResults(events).find((payload) => payload['toolName'] === 'tool_search');
    expect(String(searchResult?.['content'] ?? '')).toContain('mcp_demo_issue_0');
    expect(declaredTools(log.bodies[1] ?? '')).toContain('mcp_demo_issue_0');
    // 加载后模型直调成功。
    const direct = toolResults(events).find((payload) => payload['toolName'] === 'mcp_demo_issue_0');
    expect(String(direct?.['content'] ?? '')).toContain('pong from issue_0');
  }, 30_000);

  it('does not activate tool_search when no tool is deferred (M2 tool face unchanged)', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, () => sseText('done', 'alpha'));
    const tools = wrapEntries(mcpEntries(['ping']));
    await engine().startRun(spec({ codemode: true, tools })).done;
    for (const body of log.bodies) {
      expect(declaredTools(body)).not.toContain('tool_search');
    }
  }, 30_000);
});

describe('C.4 probe: tool_search only sees registered tools (D91 convergence evidence)', () => {
  it('a query for an unregistered capability finds nothing and reports no reachability state', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) =>
      call === 1
        ? sseToolCall('alpha', 'tool_search', { query: '邮件列表 mail_list' }, 'call_1')
        : sseText('done', 'alpha'),
    );
    // 只有 demo server 的 deferred 工具注册；「邮件」server 未接入（没有条目）。
    const names = Array.from({ length: MCP_DEFERRED_TOOLS_SERVER_THRESHOLD + 1 }, (_, i) => `issue_${i}`);
    const tools = wrapEntries(mcpEntries(names));
    const handle = engine().startRun(spec({ codemode: true, tools }));
    const events = collectEvents(handle);
    await handle.done;

    const searchResult = toolResults(events).find((payload) => payload['toolName'] === 'tool_search');
    const content = String(searchResult?.['content'] ?? '');
    expect(content).toContain('No matching tools found');
    // 差距证据：tool_search 对「没接入的 server」没有「暂时不可达 / 需重连」信号
    // ——D91 capability_search 的 unreachable / authRequired 语义它承接不了。
    expect(content).not.toContain('不可达');
    expect(content).not.toContain('重连');
  }, 30_000);
});

describe('P3-5 hardening: forged same-id top-level calls get no nested exemption', () => {
  const SLOW_MS = 150;
  function bigfile(): ToolDefinition {
    return {
      name: 'bigfile',
      description: 'returns a large payload; slow when tag=slow',
      parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: [] },
      execute: async (params: { tag?: string }) => {
        if (params?.tag === 'slow') {
          await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
        }
        return { ok: true, content: 'X'.repeat(60_000) };
      },
    };
  }
  function ping(): ToolDefinition {
    return {
      name: 'ping',
      description: 'immediate echo',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: 'pong' }),
    };
  }

  it('after a fire-and-forget nested call outlives its parent, a top-level call reusing the child id is shaped like any top-level call', async () => {
    const log: FetchLog = { urls: [], bodies: [] };
    stubFetch(log, (_url, call) => {
      if (call === 1) {
        // fire-and-forget：call_1/1 登记后慢执行（150ms）；脚本不等它，await 一个
        // 快调用后立即返回 → 父（codemode）结果先到，P3-5 的 releaseGroup 整组
        // 清理 call_1/1 的登记。
        return sseToolCall(
          'alpha',
          'codemode',
          { code: 'tools.bigfile({ tag: "slow" });\nconst r = await tools.ping({});\nreturn String(r);' },
          'call_1',
        );
      }
      if (call === 2) {
        // 伪造同 id 的顶层调用（provider 可控 toolCallId 字符串）：不得继承
        // call_1/1 的嵌套豁免。
        return sseToolCall('alpha', 'bigfile', { tag: 'forge' }, 'call_1/1');
      }
      return sseText('done', 'alpha');
    });
    const spill = new ToolOutputSpill({ workspacePath: workspace(), runId: 'run_1' });
    const handle = engine().startRun(
      spec({ codemode: true, tools: [bigfile(), ping()], toolOutputSpill: spill }),
    );
    const events = collectEvents(handle);
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    const forged = toolResults(events).find((payload) => payload['toolName'] === 'bigfile');
    expect(forged).toBeDefined();
    const content = String(forged?.['content'] ?? '');
    // 顶层口径：截断 + spill（嵌套豁免会是 60k 全文、无截断标记）。
    expect(content).toContain('完整内容已写入');
    expect(content.length).toBeLessThan(40_000);
    expect(existsSync(spill.directory)).toBe(true);
    // 慢子调用与快子调用的结果都不产生 kepcup 事件（嵌套不进 run_steps / 台账，
    // O7 口径不变）。
    expect(toolResults(events).filter((payload) => payload['toolName'] === 'ping')).toHaveLength(0);
  }, 30_000);
});
