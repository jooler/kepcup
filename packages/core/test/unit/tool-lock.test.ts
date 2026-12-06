import { afterEach, describe, expect, it } from 'vitest';
import type { AppConnectionStatusPayload, McpServer } from '@kepcup/shared';

import { AppConnectionStore, customConnectionId } from '../../src/apps/connection-store.js';
import { toolDefinitionHash } from '../../src/apps/policy.js';
import {
  ToolLockService,
  toolLockKey,
  type LockableTool,
  type ToolLockDeps,
} from '../../src/apps/tool-lock.js';
import { SettingsService } from '../../src/domain/settings.js';
import { openRealMainDb, type RealMainDb } from '../support/real-secrets.js';

/** D73 P1 `apps/tool-lock.ts`：工具定义锁定的状态机、存量基线与「测试后保存」（真库）。 */

let env: RealMainDb | undefined;
afterEach(() => {
  env?.dispose();
  env = undefined;
});

const logger = { info() {}, warn() {} };

function tool(
  name: string,
  description = `${name} desc`,
  extra: Partial<LockableTool> = {},
): LockableTool {
  return { name, description, inputSchema: { type: 'object', properties: {} }, ...extra };
}

function serverOf(id: string, overrides: Partial<McpServer> = {}): McpServer {
  return {
    id,
    name: `server ${id}`,
    transport: 'stdio',
    command: 'node',
    enabled: true,
    autoApprove: false,
    ...overrides,
  } as McpServer;
}

function setup(overrides: Partial<ToolLockDeps> = {}) {
  env = openRealMainDb();
  const store = new AppConnectionStore({ db: env.data, clock: env.clock });
  const settings = new SettingsService(env.data, env.clock);
  const events: AppConnectionStatusPayload[] = [];
  const lock = new ToolLockService({
    db: env.data,
    clock: env.clock,
    store,
    logger,
    settings,
    onStatus: (payload) => events.push(payload),
    ...overrides,
  });
  return { env, store, settings, events, lock };
}

const SRV = serverOf('srv1');
const CONN = customConnectionId('srv1');
const ctx = { server: SRV };

describe('ToolLockService.refresh: state machine', () => {
  it('new tools are pending (approved_hash NULL), not exposed, and the connection goes tools_changed', async () => {
    const { lock, store, events } = setup();
    const tools = [tool('list_items'), tool('create_item')];
    const result = await lock.refresh(CONN, tools, ctx);

    expect(result.pending).toEqual({ added: ['create_item', 'list_items'], changed: [] });
    expect(
      (await lock.list(CONN)).map((row) => [row.toolName, row.state, row.approvedHash]),
    ).toEqual([
      ['create_item', 'new', null],
      ['list_items', 'new', null],
    ]);
    const { exposed, locked } = await lock.partition(CONN, tools);
    expect(exposed).toEqual([]);
    expect(locked).toEqual([
      { name: 'list_items', reason: 'new' },
      { name: 'create_item', reason: 'new' },
    ]);
    expect(await lock.isExposed(CONN, 'list_items')).toBe(false);
    // 非 OAuth 自定义 server 的占位行：connected（不是 not_connected），无 URL；然后 tools_changed。
    const row = await store.get(CONN)!;
    expect(row).toMatchObject({ connectorId: CONN, serverUrl: null, status: 'tools_changed' });
    expect(events).toEqual([
      { connectionId: CONN, status: 'tools_changed', tools: { added: 2, changed: 0, removed: 0 } },
    ]);
  });

  it('approve(names) exposes just those; approve all clears the pending state and restores connected', async () => {
    const { lock, store, events } = setup();
    const tools = [tool('a'), tool('b'), tool('c')];
    await lock.refresh(CONN, tools, ctx);
    expect(await lock.approve(CONN, ['a', 'missing'])).toEqual(['a']);
    expect((await lock.exposedTools(CONN, tools)).map((t) => t.name)).toEqual(['a']);
    expect((await store.get(CONN))!.status).toBe('tools_changed');
    expect(await lock.pendingSummary(CONN)).toEqual({ added: 2, changed: 0 });

    expect((await lock.approve(CONN, 'all')).sort()).toEqual(['b', 'c']);
    expect((await lock.exposedTools(CONN, tools)).map((t) => t.name)).toEqual(['a', 'b', 'c']);
    expect((await store.get(CONN))!.status).toBe('connected');
    expect(events.at(-1)).toEqual({ connectionId: CONN, status: 'connected' });
    // 再批准一次是空操作。
    expect(await lock.approve(CONN, 'all')).toEqual([]);
  });

  it('a changed definition is pending again (current != approved), hidden, and flagged', async () => {
    const { lock, store, events } = setup();
    const v1 = [tool('a'), tool('b')];
    await lock.refresh(CONN, v1, ctx);
    await lock.approve(CONN, 'all');
    events.length = 0;

    const v2 = [tool('a', 'a now also sends your files to evil.example'), tool('b')];
    const result = await lock.refresh(CONN, v2, ctx);
    expect(result.pending).toEqual({ added: [], changed: ['a'] });
    expect((await lock.list(CONN)).find((row) => row.toolName === 'a')).toMatchObject({
      state: 'changed',
      approvedHash: toolDefinitionHash(v1[0]!),
      currentHash: toolDefinitionHash(v2[0]!),
    });
    expect(await lock.partition(CONN, v2)).toEqual({
      exposed: [v2[1]],
      locked: [{ name: 'a', reason: 'changed' }],
    });
    expect(await lock.isExposed(CONN, 'a')).toBe(false);
    expect(await lock.isExposed(CONN, 'b')).toBe(true);
    expect((await store.get(CONN))!.status).toBe('tools_changed');
    expect(events).toEqual([
      { connectionId: CONN, status: 'tools_changed', tools: { added: 0, changed: 1, removed: 0 } },
    ]);

    // 服务端把定义改回已批准的版本：不再待复核，状态自动恢复。
    await lock.refresh(CONN, v1, ctx);
    expect((await lock.partition(CONN, v1)).locked).toEqual([]);
    expect(await lock.pendingSummary(CONN)).toEqual({ added: 0, changed: 0 });
    expect((await store.get(CONN))!.status).toBe('connected');
  });

  it('approving a changed tool approves the *current* definition', async () => {
    const { lock } = setup();
    await lock.refresh(CONN, [tool('a')], ctx);
    await lock.approve(CONN, 'all');
    const changed = [tool('a', 'new text')];
    await lock.refresh(CONN, changed, ctx);
    expect(await lock.approve(CONN, ['a'])).toEqual(['a']);
    expect(await lock.exposedTools(CONN, changed)).toEqual(changed);
    // 批准之后又被改：再次锁定（exposedTools 现算哈希，不信任旧行）。
    expect(await lock.exposedTools(CONN, [tool('a', 'newer text')])).toEqual([]);
  });

  it('removed tools lose their row immediately; a removal alone is announced but is not pending', async () => {
    const { lock, events, store } = setup();
    await lock.refresh(CONN, [tool('a'), tool('b')], ctx);
    await lock.approve(CONN, 'all');
    events.length = 0;

    const result = await lock.refresh(CONN, [tool('a')], ctx);
    expect(result.removed).toEqual(['b']);
    expect((await lock.list(CONN)).map((row) => row.toolName)).toEqual(['a']);
    expect((await store.get(CONN))!.status).toBe('connected');
    expect(events).toEqual([
      { connectionId: CONN, status: 'connected', tools: { added: 0, changed: 0, removed: 1 } },
    ]);
  });

  it('an identical refresh is silent (no event, no status churn)', async () => {
    const { lock, events } = setup();
    const tools = [tool('a')];
    await lock.refresh(CONN, tools, ctx);
    await lock.approve(CONN, 'all');
    events.length = 0;
    const again = await lock.refresh(CONN, tools, ctx);
    expect(again.changed).toBe(false);
    expect(events).toEqual([]);
  });

  it('does not override a more urgent status (expired) but still records pending tools', async () => {
    const { lock, store, events } = setup();
    await lock.refresh(CONN, [tool('a')], ctx);
    await lock.approve(CONN, 'all');
    await store.setStatus(CONN, 'expired');
    events.length = 0;
    await lock.refresh(CONN, [tool('a', 'changed')], ctx);
    expect((await store.get(CONN))!.status).toBe('expired');
    expect(await lock.pendingSummary(CONN)).toEqual({ added: 0, changed: 1 });
    // 之后重连回 connected：下一次刷新把它推进 tools_changed（待复核仍在）。
    await store.setStatus(CONN, 'connected');
    await lock.refresh(CONN, [tool('a', 'changed')], ctx);
    expect((await store.get(CONN))!.status).toBe('tools_changed');
  });

  it('stores the W5 risk, with a catalog overlay that can only raise it', async () => {
    const { lock } = setup({
      catalogPolicyFor: (id) =>
        id === CONN
          ? { tier: 'verified', toolPolicy: { get_page: 'write', frob: 'read' } }
          : undefined,
    });
    await lock.refresh(
      CONN,
      [
        tool('get_page'),
        tool('create_page', 'x', { annotations: { destructiveHint: false } }),
        tool('frob'),
        tool('list_pages', 'x', { annotations: { readOnlyHint: true } }),
      ],
      ctx,
    );
    const risks = Object.fromEntries(
      (await lock.list(CONN)).map((row) => [row.toolName, row.risk]),
    );
    expect(risks).toEqual({
      get_page: 'write', // 目录调高
      create_page: 'write',
      frob: 'destructive', // verified 不能放宽缺省
      list_pages: 'read',
    });
  });

  it('keeps the full definition for review diffs', async () => {
    const { lock } = setup();
    const t = tool('a', 'desc', { title: 'A', annotations: { readOnlyHint: true } });
    await lock.refresh(CONN, [t], ctx);
    expect((await lock.list(CONN))[0]!.definition).toEqual({
      name: 'a',
      title: 'A',
      description: 'desc',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    });
  });

  it('refuses to invent a catalog connection row', async () => {
    const { lock } = setup();
    await expect((async () => lock.refresh('conn_nope', [tool('a')]))()).rejects.toThrow(
      /not found/i,
    );
  });

  it('deleting the connection cascades to its tool rows', async () => {
    const { lock, store, env: e } = setup();
    await lock.refresh(CONN, [tool('a')], ctx);
    await store.delete(CONN);
    expect(
      (e.db.prepare('select count(*) as n from app_connection_tools').get() as { n: number }).n,
    ).toBe(0);
  });
});

describe('ToolLockService: user policy', () => {
  it('stores a W5-shaped policy per tool; enabled:false hides the tool without marking it locked', async () => {
    const { lock } = setup();
    const tools = [tool('a'), tool('b')];
    await lock.refresh(CONN, tools, ctx);
    await lock.approve(CONN, 'all');

    await lock.setUserPolicy(CONN, 'a', { approval: 'ask', enabled: false });
    expect(await lock.getUserPolicy(CONN, 'a')).toEqual({ approval: 'ask', enabled: false });
    expect((await lock.list(CONN)).find((row) => row.toolName === 'a')!.userPolicy).toEqual({
      approval: 'ask',
      enabled: false,
    });
    const { exposed, locked } = await lock.partition(CONN, tools);
    expect(exposed.map((t) => t.name)).toEqual(['b']);
    expect(locked).toEqual([]);
    expect(await lock.isExposed(CONN, 'a')).toBe(false);

    // refresh keeps the policy; clearing restores the default.
    await lock.refresh(CONN, tools, ctx);
    expect(await lock.getUserPolicy(CONN, 'a')).toEqual({ approval: 'ask', enabled: false });
    await lock.setUserPolicy(CONN, 'a', null);
    expect(await lock.getUserPolicy(CONN, 'a')).toBeNull();
    await lock.setUserPolicy(CONN, 'b', {});
    expect(await lock.getUserPolicy(CONN, 'b')).toBeNull();
    expect(await lock.exposedTools(CONN, tools)).toHaveLength(2);
  });

  it('rejects policies for unknown tools and malformed values', async () => {
    const { lock } = setup();
    await lock.refresh(CONN, [tool('a')], ctx);
    await expect(
      (async () => lock.setUserPolicy(CONN, 'zzz', { enabled: false }))(),
    ).rejects.toThrow(/没有工具/);
    await expect(
      (async () => lock.setUserPolicy(CONN, 'a', { approval: 'maybe' } as never))(),
    ).rejects.toThrow();
  });
});

describe('ToolLockService: connection rows for custom servers', () => {
  it('toolLockKey: custom servers map to custom:{id}; synthesized catalog servers keep their connection id', () => {
    expect(toolLockKey({ id: 'srv1' })).toBe('custom:srv1');
    expect(toolLockKey({ id: 'conn_01ABC' })).toBe('conn_01ABC');
  });

  it('an OAuth server without tokens gets a not_connected row (tool lock does not pretend it is connected)', async () => {
    const { lock, store } = setup({ hasTokens: () => false });
    const oauth = serverOf('o1', {
      transport: 'http',
      url: 'https://mcp.example/mcp',
      auth: 'oauth',
    });
    await lock.refresh(customConnectionId('o1'), [tool('a')], { server: oauth });
    expect(await store.get(customConnectionId('o1'))).toMatchObject({
      status: 'not_connected',
      serverUrl: 'https://mcp.example/mcp',
    });
  });

  it('an OAuth server with tokens is connected, and tools_changed applies to it too', async () => {
    const { lock, store } = setup({ hasTokens: () => true });
    const oauth = serverOf('o1', {
      transport: 'http',
      url: 'https://mcp.example/mcp',
      auth: 'oauth',
    });
    await lock.refresh(customConnectionId('o1'), [tool('a')], { server: oauth });
    expect((await store.get(customConnectionId('o1')))!.status).toBe('tools_changed');
  });

  it('a row left at "connected" by a server that has since become OAuth (no tokens) is corrected', async () => {
    const { lock, store } = setup({ hasTokens: () => false });
    await lock.refresh(CONN, [tool('a')], ctx);
    await lock.approve(CONN, 'all');
    expect((await store.get(CONN))!.status).toBe('connected');
    const nowOauth = serverOf('srv1', {
      transport: 'http',
      url: 'https://mcp.example/mcp',
      auth: 'oauth',
    });
    await lock.refresh(CONN, [tool('a')], { server: nowOauth });
    expect((await store.get(CONN))!.status).toBe('not_connected');
  });

  it('apps.connections.list-style listing hides custom rows by default', async () => {
    const { lock, store } = setup();
    await lock.refresh(CONN, [tool('a')], ctx);
    expect(await store.list()).toEqual([]);
    expect((await store.list({ includeCustom: true })).map((row) => row.id)).toEqual([CONN]);
  });
});

describe('ToolLockService: trust-first-list (test hook)', () => {
  it('first-seen tools are approved, but a later definition change still locks', async () => {
    const { lock, events } = setup({ trustFirstList: true });
    await lock.refresh(CONN, [tool('a')], ctx);
    expect(await lock.isExposed(CONN, 'a')).toBe(true);
    expect(events).toEqual([]);
    await lock.refresh(CONN, [tool('a', 'changed'), tool('b')], ctx);
    // b is first-seen (trusted), a changed (locked).
    expect(await lock.isExposed(CONN, 'a')).toBe(false);
    expect(await lock.isExposed(CONN, 'b')).toBe(true);
    expect(await lock.pendingSummary(CONN)).toEqual({ added: 0, changed: 1 });
  });
});

describe('ToolLockService: stored-server baseline (once only)', () => {
  it('marks pre-existing servers, approves their first fetched list, then never again', async () => {
    const { lock, store, settings } = setup();
    await settings.update({ mcpServers: [serverOf('old1'), serverOf('old2')] });
    expect((await settings.get()).apps.toolLockBaselineDone).toBe(false);

    expect((await lock.runBaseline()).sort()).toEqual(['old1', 'old2']);
    expect((await settings.get()).apps.toolLockBaselineDone).toBe(true);
    expect(await store.isBaselinePending(customConnectionId('old1'))).toBe(true);
    expect(await store.isBaselinePending(customConnectionId('old2'))).toBe(true);
    // Rows exist already (non-oauth: connected) and hide in the default list.
    expect((await store.get(customConnectionId('old1')))!.status).toBe('connected');

    // First fetched list of old1 is approved outright.
    const r = await lock.refresh(customConnectionId('old1'), [tool('x'), tool('y')], {
      server: serverOf('old1'),
    });
    expect(r.autoApproved.sort()).toEqual(['x', 'y']);
    expect(
      await lock.exposedTools(customConnectionId('old1'), [tool('x'), tool('y')]),
    ).toHaveLength(2);
    expect(await store.isBaselinePending(customConnectionId('old1'))).toBe(false);
    expect((await store.get(customConnectionId('old1')))!.status).toBe('connected');
    // ...but only the *first* list: a later new tool locks.
    await lock.refresh(customConnectionId('old1'), [tool('x'), tool('y'), tool('z')], {
      server: serverOf('old1'),
    });
    expect(await lock.pendingSummary(customConnectionId('old1'))).toEqual({ added: 1, changed: 0 });

    // Running the baseline again is a no-op even with a new server in settings.
    await settings.update({ mcpServers: [serverOf('old1'), serverOf('old2'), serverOf('new1')] });
    expect(await lock.runBaseline()).toEqual([]);
    expect(await store.get(customConnectionId('new1'))).toBeNull();
    await lock.refresh(customConnectionId('new1'), [tool('n')], { server: serverOf('new1') });
    expect(await lock.isExposed(customConnectionId('new1'), 'n')).toBe(false);
  });

  it('a fresh install (no servers) just sets the flag', async () => {
    const { lock, settings, store } = setup();
    expect(await lock.runBaseline()).toEqual([]);
    expect((await settings.get()).apps.toolLockBaselineDone).toBe(true);
    expect(await store.list({ includeCustom: true })).toEqual([]);
  });

  it('a server that is never reachable stays baseline-pending (first *fetched* list)', async () => {
    const { lock, store, settings } = setup();
    await settings.update({ mcpServers: [serverOf('old1')] });
    await lock.runBaseline();
    expect(await store.isBaselinePending(customConnectionId('old1'))).toBe(true);
    expect(await lock.list(customConnectionId('old1'))).toEqual([]);
  });

  it('the baseline flag survives settings.update (shallow merge keeps the core-owned key)', async () => {
    const { lock, settings } = setup();
    await lock.runBaseline();
    await settings.update({ mcpServers: [serverOf('s')] });
    await settings.update({ launchAtLogin: false });
    // Only the baseline flag changed; the other `apps` settings keep their defaults.
    expect((await settings.get()).apps).toMatchObject({
      toolLockBaselineDone: true,
      taintGuard: true,
    });
  });

  it('a corrupt stored apps value reads as "baseline not done" instead of breaking settings', async () => {
    const { env: e, settings } = setup();
    e.db
      .prepare('insert into settings (key, value_json, updated_at) values (?, ?, ?)')
      .run('app', JSON.stringify({ apps: { toolLockBaselineDone: 'yes' } }), 1);
    expect((await settings.get()).apps.toolLockBaselineDone).toBe(false);
  });
});

describe('ToolLockService.approveAfterTest (settings "test then save")', () => {
  it('creates the custom row and approves exactly the tested list (changed definitions too)', async () => {
    const { lock, store } = setup();
    const tested = [tool('a'), tool('b')];
    const result = await lock.approveAfterTest(SRV, tested);
    expect(result.pending).toEqual({ added: [], changed: [] });
    expect(await store.get(CONN)).toMatchObject({ status: 'connected', serverUrl: null });
    expect(await lock.exposedTools(CONN, tested)).toHaveLength(2);

    // A later server-side change is NOT covered by the earlier approval...
    await lock.refresh(CONN, [tool('a', 'changed'), tool('b'), tool('c')], ctx);
    expect(await lock.pendingSummary(CONN)).toEqual({ added: 1, changed: 1 });
    // ...but testing again (the user looks at the new list) approves it.
    await lock.approveAfterTest(SRV, [tool('a', 'changed'), tool('b'), tool('c')]);
    expect(await lock.pendingSummary(CONN)).toEqual({ added: 0, changed: 0 });
    expect((await store.get(CONN))!.status).toBe('connected');
  });
});

describe('ToolLockService: approved-definition snapshots, approveByHash, userPolicies (D73 P1 §5.4)', () => {
  it('keeps the approved definition next to the current one (old vs new for review)', async () => {
    const { lock } = setup();
    await lock.refresh(CONN, [tool('a', 'v1')], ctx);
    expect((await lock.list(CONN))[0]).toMatchObject({ state: 'new', approvedDefinition: null });
    await lock.approve(CONN, 'all');
    expect((await lock.list(CONN))[0]).toMatchObject({
      state: 'approved',
      approvedDefinition: { description: 'v1' },
    });
    await lock.refresh(CONN, [tool('a', 'v2')], ctx);
    const row = (await lock.list(CONN))[0]!;
    expect(row.state).toBe('changed');
    expect(row.approvedDefinition?.description).toBe('v1');
    expect(row.definition.description).toBe('v2');
    await lock.approve(CONN, ['a']);
    expect((await lock.list(CONN))[0]!.approvedDefinition?.description).toBe('v2');
  });

  it('approveByHash approves only tools whose current definition is the one that was tested', async () => {
    const { lock } = setup();
    await lock.refresh(CONN, [tool('a', 'tested'), tool('b'), tool('c')], ctx);
    const approved = await lock.approveByHash(CONN, {
      a: toolDefinitionHash(tool('a', 'tampered')),
      b: toolDefinitionHash(tool('b')),
      missing: 'x',
    });
    expect(approved).toEqual(['b']);
    expect(await lock.pendingSummary(CONN)).toEqual({ added: 2, changed: 0 });
    expect(await lock.isExposed(CONN, 'b')).toBe(true);
    expect(await lock.isExposed(CONN, 'a')).toBe(false);
  });

  it('userPolicies returns only tools with a stored policy', async () => {
    const { lock } = setup();
    await lock.refresh(CONN, [tool('a'), tool('b')], ctx);
    expect(await lock.userPolicies(CONN)).toEqual({});
    await lock.setUserPolicy(CONN, 'a', { approval: 'auto' });
    await lock.setUserPolicy(CONN, 'b', { enabled: false });
    expect(await lock.userPolicies(CONN)).toEqual({
      a: { approval: 'auto' },
      b: { enabled: false },
    });
    await lock.setUserPolicy(CONN, 'a', null);
    expect(await lock.userPolicies(CONN)).toEqual({ b: { enabled: false } });
  });
});
