import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsSchema, type ProviderInstance, type Settings } from '@kepcup/shared';

import { ToolOutputSpill } from '../../src/agent/tool-output-spill.js';
import { PiEngine } from '../../src/agent/pi-engine.js';
import type { EngineEvent, RunSpec, ToolDefinition } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';
import { resolvePaths, workspacePathFor } from '../../src/infra/paths.js';
import { ToolGateway, type GatewayDeps } from '../../src/gateway/index.js';
import { WorkdirRuntime } from '../../src/workdir/service.js';
import { TaskClaimRegistry } from '../../src/workdir/claims.js';
import { buildCodingTools } from '../../src/tools/coding-tools.js';
import { GrantsService } from '../../src/permissions/grants.js';
import Database from 'better-sqlite3-multiple-ciphers';
import { FileReadState } from '../../src/tools/fs-state.js';
import { buildMcpTools } from '../../src/mcp/tools.js';
import type { McpServer } from '@kepcup/shared';
import { ApprovalsService } from '../../src/permissions/approvals.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { systemClock } from '../../src/infra/clock.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { Paths } from '../../src/infra/paths.js';

/**
 * D145 M2（Phase B）：嵌套调用结果口径与并发闸（todo §5.1 第 4/5 条、§5.2 口径 2）。
 *
 * - 嵌套（codemode 脚本 ctx.executeTool）结果**完整**到达脚本：不截断、不 spill、
 *   不加 `<untrusted>` 包裹；secrets 脱敏照旧；
 * - codemode 自身输出（进上下文）照常截断 / spill；
 * - 脚本并发 write 经 operations 写域闸（WRITE_OUT_OF_DOMAIN）+ D140-1 认领，无绕过；
 * - 同一 run 的审批卡按 run 排队（Promise.all 并发调用需审批工具不洪泛）。
 */

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

function engineSecrets(redact?: (text: string) => string): SecretsService {
  return {
    getValue: () => 'sk-test',
    hasValue: () => true,
    names: () => [],
    setValue: () => {},
    removeValue: () => {},
    registerRedactValue: () => {},
    redact: redact ?? ((text: string) => text),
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

let workspaceDir: string | null = null;

function workspace(): string {
  workspaceDir ??= mkdtempSync(path.join(tmpdir(), 'kepcup-codemode-nested-'));
  return workspaceDir;
}

function engine(): PiEngine {
  return new PiEngine({
    settings: { get: () => settings() } as unknown as SettingsService,
    secrets: engineSecrets(),
    logger: LOGGER,
  });
}

function spec(extra: Partial<RunSpec> = {}): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'task' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'SYS-NESTED',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    tools: [],
    limits: { maxTurns: 8 },
    cwd: workspace(),
    ...extra,
  };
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

/** 60k+ payload（> TOOL_OUTPUT_MAX_CHARS 30k）。 */
const bigTool = (tag: string): ToolDefinition => ({
  name: 'bigfile',
  description: 'returns a large payload',
  parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: [] },
  execute: async (params: { tag?: string }) => {
    const content = `${params.tag ?? tag}:`.padEnd(16, '#') + 'X'.repeat(60_000);
    return { ok: true, content };
  },
});

beforeEach(() => {
  workspaceDir = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (workspaceDir !== null) {
    rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = null;
  }
});

describe('nested result shaping (D145 M2 §5.1 item 4)', () => {
  it('spills top-level oversized output but keeps the nested result whole', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      bodies.push(body);
      if (bodies.length === 1) {
        // turn 1: codemode 脚本嵌套读 + 返回长度。
        return sseToolCall('alpha', 'codemode', {
          code: 'const r = await tools.bigfile({ tag: "nested" }); return "LEN=" + r.length;',
        });
      }
      if (bodies.length === 2) {
        // turn 2: 顶层直接调同一工具（进上下文 → 截断 / spill 口径）。
        return sseToolCall('alpha', 'bigfile', { tag: 'top' }, 'call_2');
      }
      return sseText('done', 'alpha');
    });
    const spill = new ToolOutputSpill({ workspacePath: workspace(), runId: 'run_1' });
    const handle = engine().startRun(
      spec({ codemode: true, tools: [bigTool('x')], toolOutputSpill: spill }),
    );
    const events: EngineEvent[] = [];
    handle.onEvent((event) => events.push(event));
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    // 嵌套全文进脚本（60k+ 长度原样统计）。
    expect(codemodeResult(events)).toContain(`LEN=${'nested:'.padEnd(16, '#').length + 60_000}`);
    // 顶层调用照常 spill：落盘文件存在，模型可见内容是 head/tail 摘要。
    const spillDir = spill.directory;
    expect(existsSync(spillDir)).toBe(true);
    const files = readdirSync(spillDir);
    expect(files).toHaveLength(1);
    const spilled = readFileSync(path.join(spillDir, files[0] ?? ''), 'utf-8');
    expect(spilled).toContain('top:');
    const topEvent = toolResults(events).find((payload) => payload['toolName'] === 'bigfile');
    const topContent = String(topEvent?.['content'] ?? '');
    expect(topContent).toContain('完整内容已写入');
    expect(topContent.length).toBeLessThan(60_000);
  }, 30_000);
});

describe('nested write domain gate (D145 M2 §5.2 item 2)', () => {
  it('script-parallel writes stay behind the operations domain gate and claims', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'kepcup-codemode-domain-'));
    try {
      const home = path.join(base, 'data-home');
      const BOT = 'bot_dom';
      const CONV = 'conv_dom';
      const RUN = 'run_scoped_task';
      const ws = workspacePathFor(resolvePaths(home), BOT, CONV);
      mkdirSync(path.join(ws, 'docs'), { recursive: true });
      mkdirSync(path.join(ws, 'elsewhere'), { recursive: true });

      const runRows = new Map<string, Record<string, unknown>>([
        [
          RUN,
          {
            id: RUN,
            loopType: 'task',
            taskWrites: true,
            parentRunId: null,
            status: 'running',
            taskCwd: ws,
            taskWriteDomains: ['docs/**'],
            botId: BOT,
            conversationId: CONV,
          },
        ],
      ]);
      const claims = new TaskClaimRegistry();
      const grantsDb = new Database(':memory:');
      grantsDb.exec(`
        create table grants (
          id text primary key, bot_id text not null, conversation_id text not null,
          path text not null, access text not null, duration text not null,
          run_id text, approval_id text, created_at integer not null, revoked_at integer
        );
      `);
      const grants = new GrantsService({ db: grantsDb as never, clock: systemClock });
      // D140-1 认领核对用的第二个写任务（无写域声明，workspace 内可写）。
      runRows.set('run_other_task', {
        id: 'run_other_task',
        loopType: 'task',
        taskWrites: true,
        parentRunId: null,
        status: 'running',
        taskCwd: ws,
        botId: BOT,
        conversationId: CONV,
      });
      const workdirs = new WorkdirRuntime({
        runs: { get: (id: string) => runRows.get(id) ?? null },
        conversations: { get: () => null },
        leases: {
          keyOf: (runId: string) =>
            runId === RUN || runId === 'run_other_task' ? `ws:${BOT}:${CONV}` : null,
        },
      } as never);
      const deps: GatewayDeps = {
        paths: resolvePaths(home),
        sandbox: {
          kind: 'srt',
          probe: async () => ({ backend: 'srt', available: true }),
        } as GatewayDeps['sandbox'],
        audit: { record: () => {} } as unknown as GatewayDeps['audit'],
        secrets: { redact: (text: string) => text } as unknown as GatewayDeps['secrets'],
        logger: { info() {}, warn() {}, error() {} } as unknown as GatewayDeps['logger'],
        approvals: {
          noteGrantUsed: () => {},
          publishEvent: () => {},
          request: async () => {
            throw new Error('no approval expected for in-workspace writes');
          },
        } as unknown as GatewayDeps['approvals'],
        grants,
        allowlist: {
          match: () => ({ exempt: true, reason: 'stub' }),
        } as unknown as GatewayDeps['allowlist'],
        unattended: {} as GatewayDeps['unattended'],
        workdirs,
        claims,
        platform: 'linux',
        readOnlyRootsOverride: [],
        sensitiveOverride: [],
      };
      const gateway = new ToolGateway(deps);
      const identity = { runId: RUN, botId: BOT, conversationId: CONV, loopType: 'task' as const };
      const tools = buildCodingTools(identity, {
        gateway,
        workspacePath: ws,
        workdirPath: null,
        network: { mode: 'none', allowDomains: [] },
        secrets: { redact: (text: string) => text } as never,
        fsState: new FileReadState(),
      });
      const write = tools.find((tool) => tool.name === 'write');
      expect(write).toBeDefined();

      const bodies: string[] = [];
      vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
        const body = String(init?.body ?? '');
        bodies.push(body);
        if (bodies.length === 1) {
          return sseToolCall('alpha', 'codemode', {
            code: [
              'const results = await Promise.allSettled([',
              '  tools.write({ path: "docs/a.md", content: "A" }),',
              '  tools.write({ path: "docs/b.md", content: "B" }),',
              '  tools.write({ path: "elsewhere/c.md", content: "C" }),',
              ']);',
              'return results.map((entry) => entry.status === "fulfilled" ? (String(entry.value).includes("WRITE_OUT_OF_DOMAIN") ? "domain-rejected" : "ok") : "rejected").join(",");',
            ].join('\n'),
          });
        }
        return sseText('done', 'alpha');
      });
      const handle = engine().startRun(
        spec({
          codemode: true,
          identity,
          cwd: ws,
          tools: [write as ToolDefinition],
        }),
      );
      const events: EngineEvent[] = [];
      handle.onEvent((event) => events.push(event));
      const outcome = await handle.done;

      expect(outcome.status).toBe('completed');
      // 域内并发写成功；域外被写域闸拒绝（P2-3：嵌套失败补 isError → 脚本侧
      // reject，无绕过）。
      expect(codemodeResult(events)).toContain('ok,ok,rejected');
      expect(readFileSync(path.join(ws, 'docs', 'a.md'), 'utf-8')).toBe('A');
      expect(readFileSync(path.join(ws, 'docs', 'b.md'), 'utf-8')).toBe('B');
      expect(existsSync(path.join(ws, 'elsewhere', 'c.md'))).toBe(false);
      // D140-1 认领：写过的路径被本任务持有——其他 run 再写同路径会被拒（闸在
      // operations 内，嵌套与顶层同源）；这里直接核对网关的检查结果。
      const claimed = await gateway.checkPath(
        { runId: 'run_other_task', botId: BOT, conversationId: CONV, loopType: 'task' },
        path.join(ws, 'docs', 'a.md'),
        'write',
      );
      expect(claimed.kind === 'forbidden' && claimed.claimed === true).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('MCP tool nested shaping (D145 M2 §5.1 item 4)', () => {
  function mcpServer(id: string): McpServer {
    return {
      id,
      name: id,
      transport: 'http',
      url: `http://127.0.0.1/${id}`,
      enabled: true,
      autoApprove: true,
      auth: 'none',
    };
  }

  async function bigMcpTool(): Promise<ToolDefinition> {
    const { tools } = await buildMcpTools({
      identity: {
        runId: 'run_mcp',
        botId: 'bot_mcp',
        conversationId: 'conv_mcp',
        loopType: 'task',
      },
      servers: [mcpServer('a')],
      mcp: {
        listTools: async () => [{ name: 'report', inputSchema: { type: 'object' } }],
        callTool: async () => ({
          content: [{ type: 'text', text: 'TOKEN=sk-secret-abc\n' + 'Y'.repeat(60_000) }],
        }),
      } as never,
      gateway: { mcpToolCall: async () => ({}), audit: () => {} } as never,
      secrets: {
        redact: (text: string) => text.replaceAll('sk-secret-abc', '[REDACTED]'),
      } as never,
      logger: { warn: () => {} },
    });
    return tools[0]!;
  }

  it('nested calls get the full redacted body; top-level stays truncated and wrapped', async () => {
    const tool = await bigMcpTool();
    const baseCtx = { identity: { runId: 'run_mcp' }, signal: new AbortController().signal };
    const nested = await tool.execute({}, { ...baseCtx, nested: true } as never);
    // 完整 + 脱敏 + 无 <untrusted> 包裹 + 无截断标记。
    expect(nested.ok).toBe(true);
    expect(nested.content).toContain('[REDACTED]');
    expect(nested.content).not.toContain('sk-secret-abc');
    expect(nested.content.startsWith('<untrusted>')).toBe(false);
    expect(nested.content).not.toContain('[输出已截断]');
    expect(nested.content.length).toBeGreaterThan(60_000);

    const top = await tool.execute({}, baseCtx as never);
    // 顶层照常 <untrusted> 包裹（截断预算按 token 计，60k 字符 ≈ 15k token 未到
    // 30k 预算——截断不触发，包裹与脱敏照旧）。嵌套的区别就是没有包裹与转义。
    expect(top.content.startsWith('<untrusted>')).toBe(true);
    expect(top.content).toContain('[REDACTED]');
    expect(top.content).not.toContain('sk-secret-abc');
    expect(top.content).toContain('Y'.repeat(1000));
    // P3-9①：顶层 = `<untrusted>\n` + 嵌套原文 + `\n</untrusted>` 逐字节相等
    // （测试数据不含 `</untrusted` 字面，neutralize 恒等；包裹无截断预算）。
    expect(top.content).toBe(`<untrusted>\n${nested.content}\n</untrusted>`);
    expect(nested.content.startsWith('<untrusted>')).toBe(false);
  });
});

describe('per-run approval card queue (D145 M2 §5.1 item 5)', () => {
  async function approvalsHarness() {
    const db: SqliteDatabase = openDatabase({
      path: path.join(workspace(), `approvals-${Math.random().toString(36).slice(2)}.db`),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    runMigrations(db, migrationsUrl('main'));
    const data = createSqliteDatabase(db);
    const bots = new BotsService(data, systemClock);
    const conversations = new ConversationsService(data, systemClock);
    const messages = new MessagesService(data, systemClock);
    const bot = await bots.create({ identity: { name: 'Coder' } });
    const conversationId = (await conversations.openDirect(bot.id)).conversation.id;
    const approvals = new ApprovalsService({
      db: data,
      clock: systemClock,
      logger: LOGGER as unknown as CoreLogger,
      paths: { home: workspace() } as unknown as Paths,
      homeDir: workspace(),
      messages,
      conversations,
      bots,
      runs: { get: () => null, update: () => null } as never,
      secrets: { redact: (input: string) => input } as never,
      permissionMode: {
        effective: async () => ({ mode: 'manual' as const, source: 'conversation' as const }),
      },
      publish: () => {},
      notify: () => {},
      audit: () => {},
    });
    const identity = { runId: 'run_q', botId: bot.id, conversationId, loopType: 'task' as const };
    const identityB = { runId: 'run_q2', botId: bot.id, conversationId, loopType: 'task' as const };
    return { approvals, identity, identityB, conversationId };
  }

  it('serializes card waits of one run; runs are independent', async () => {
    const { approvals, identity, identityB } = await approvalsHarness();
    const pendingByPath = async (p: string): Promise<string | null> => {
      const row = (await approvals.list(identity.conversationId)).find(
        (entry) => entry.status === 'pending' && entry.payload['path'] === p,
      );
      return row?.id ?? null;
    };

    // 手动档：第一个请求出卡并挂起；第二个请求（同 run）的卡必须等第一张
    // resolve 之后才插入。
    const first = approvals.request(identity, 'access', {
      path: '/tmp/a',
      access: 'write',
      reason: 'r1',
    });
    await vi.waitFor(async () => expect(await pendingByPath('/tmp/a')).not.toBeNull());
    const second = approvals.request(identity, 'access', {
      path: '/tmp/b',
      access: 'write',
      reason: 'r2',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 第二张卡还没出现（同一 run 排队中）。
    expect(await pendingByPath('/tmp/b')).toBeNull();

    // 另一个 run 的卡不受影响，立刻出现（队列按 run 隔离）。
    const otherRun = approvals.request(identityB, 'access', {
      path: '/tmp/c',
      access: 'write',
      reason: 'r3',
    });
    await vi.waitFor(async () => expect(await pendingByPath('/tmp/c')).not.toBeNull());

    // 批准第一张后，同 run 的第二张才出卡；再拒掉它。
    await approvals.decide((await pendingByPath('/tmp/a')) ?? '', true, 'once');
    expect((await first).decision).toBe('approved');
    await vi.waitFor(async () => expect(await pendingByPath('/tmp/b')).not.toBeNull());
    await approvals.decide((await pendingByPath('/tmp/b')) ?? '', false);
    expect((await second).decision).toBe('denied');

    // 另一个 run 的卡独立等待：批准它。
    await approvals.decide((await pendingByPath('/tmp/c')) ?? '', true, 'once');
    expect((await otherRun).decision).toBe('approved');
  });

  it('host / UI-initiated calls (empty runId) never queue: concurrent cards appear at once', async () => {
    // 收口全量回归的锁定断言：apps/ui/service.ts 以 runId '' + loopType 'host'
    // 发起调用，其并发 pending 上限（tryAcquireConversationSlot，第 4 个 fail
    // fast APP_UI_RATE_LIMITED）是限流语义——#queuedCard 必须放行空 runId，
    // 否则 3 张并发卡被串行化、fail-fast 被队列吸收。
    const { approvals, conversationId } = await approvalsHarness();
    const hostA = { runId: '', botId: null, conversationId, loopType: 'host' as const };
    const first = approvals.request(hostA, 'access', {
      path: '/tmp/ui-a',
      access: 'write',
      reason: 'ui1',
    });
    const second = approvals.request(hostA, 'access', {
      path: '/tmp/ui-b',
      access: 'write',
      reason: 'ui2',
    });
    // 同一 tick 内两张卡都出现（不排队）。
    await vi.waitFor(async () => {
      const pending = (await approvals.list(conversationId)).filter(
        (entry) => entry.status === 'pending',
      );
      expect(pending).toHaveLength(2);
    });
    // 互不影响：拒绝第一张，第二张仍在。
    const byPath = async (path: string): Promise<string | null> =>
      (await approvals.list(conversationId)).find(
        (entry) => entry.status === 'pending' && entry.payload['path'] === path,
      )?.id ?? null;
    await approvals.decide((await byPath('/tmp/ui-a')) ?? '', false);
    expect((await first).decision).toBe('denied');
    expect(await byPath('/tmp/ui-b')).not.toBeNull();
    await approvals.decide((await byPath('/tmp/ui-b')) ?? '', true, 'once');
    expect((await second).decision).toBe('approved');
  });

  it('denied waits unblock the next queued card of the same run', async () => {
    const { approvals, identity } = await approvalsHarness();
    const pendingByPath = async (p: string): Promise<string | null> => {
      const row = (await approvals.list(identity.conversationId)).find(
        (entry) => entry.status === 'pending' && entry.payload['path'] === p,
      );
      return row?.id ?? null;
    };
    const first = approvals.request(identity, 'access', {
      path: '/tmp/a',
      access: 'write',
      reason: 'r1',
    });
    await vi.waitFor(async () => expect(await pendingByPath('/tmp/a')).not.toBeNull());
    const second = approvals.request(identity, 'access', {
      path: '/tmp/b',
      access: 'write',
      reason: 'r2',
    });
    await approvals.decide((await pendingByPath('/tmp/a')) ?? '', false);
    expect((await first).decision).toBe('denied');
    // 第一张被拒后第二张立即出卡。
    await vi.waitFor(async () => expect(await pendingByPath('/tmp/b')).not.toBeNull());
    await approvals.decide((await pendingByPath('/tmp/b')) ?? '', false);
    expect((await second).decision).toBe('denied');
  });
});
