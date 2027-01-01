import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { PluginInspectOutput } from '@kepcup/shared';

/**
 * `plugins` store（D104 P0a-3）在真实 Svelte 响应式运行时下的行为：`start()` 幂等且
 * `plugins.changed` 触发重拉；启停 / 卸载后刷新受影响的 store；失败上抛且 `busy` 清理。
 */

const calls: Array<{ method: string; params: unknown }> = [];
const handlers = new Map<string, (payload: unknown) => void>();
let list: Array<Record<string, unknown>> = [];
let callError: unknown = null;
const marketStatus: Record<string, unknown> = {
  state: 'ok',
  disabledReason: null,
  lastSync: null,
  generatedAt: null,
  error: null,
  endpoint: 'official',
};
let marketEntries: Array<Record<string, unknown>> = [];
let searchEntries: Array<Record<string, unknown>> = [];
/** 按关键词定制的搜索结果 / 返回前闸门（测并发竞态：旧查询的慢响应晚到）。 */
let searchEntriesByQuery = new Map<string, Array<Record<string, unknown>>>();
let searchGates = new Map<string, Promise<void>>();
let searchError: unknown = null;
let inspections: Record<string, Record<string, unknown>> = {};
/** `plugins.inspect` 返回前的闸门（测试在途下载 / 后台准备）。 */
let inspectGate: Promise<void> | null = null;
/** 多条准备并发时逐个放行的闸门队列（每个 inspect 取一个）。 */
let inspectGates: Promise<void>[] = [];
let inspectError: unknown = null;
const PLAIN_SHA256 = 'a'.repeat(64);
/**
 * `plugins.marketplace.refresh` 返回前的钩子（模拟 core 在采纳新索引时同步广播事件）。
 * `refreshGate` 用来让刷新请求停在返回前（模拟在途网络请求）。
 */
let onRefresh: (() => void) | null = null;
let refreshGate: Promise<void> | null = null;

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (callError !== null) throw callError;
      switch (method) {
        case 'plugins.list':
          return { plugins: list };
        case 'plugins.setEnabled':
        case 'plugins.uninstall':
        case 'plugins.update':
          return { ok: true };
        case 'plugins.marketplace.list':
          return { status: marketStatus, entries: marketEntries };
        case 'plugins.marketplace.search': {
          const query = (params as { query: string }).query;
          const gate = searchGates.get(query);
          if (gate !== undefined) await gate;
          if (searchError !== null) throw searchError;
          return { entries: searchEntriesByQuery.get(query) ?? searchEntries };
        }
        case 'plugins.marketplace.refresh': {
          if (refreshGate !== null) await refreshGate;
          onRefresh?.();
          return { status: marketStatus };
        }
        case 'plugins.inspect': {
          const gate = inspectGate ?? inspectGates.shift() ?? null;
          if (gate !== null) await gate;
          if (inspectError !== null) throw inspectError;
          return inspections[(params as { source: { id: string } }).source.id] ?? {};
        }
        default:
          return {};
      }
    },
  },
}));

const refreshCalls: Array<string> = [];
vi.mock('$lib/stores/settings.svelte', () => ({
  settingsStore: {
    refresh: async () => {
      refreshCalls.push('settings');
    },
  },
}));
vi.mock('$lib/stores/apps.svelte', () => ({
  appsStore: {
    refresh: async () => {
      refreshCalls.push('apps');
    },
  },
}));

const { plugins } = await import('./plugins.svelte');

const summary = (id: string, name: string) => ({
  id,
  name,
  version: '1.0.0',
  description: '',
  author: null,
  origin: 'local',
  tier: 'developer',
  state: 'installed',
  enabled: true,
  dirPath: null,
  marketplace: null,
  installedAt: 1,
  updatedAt: 1,
  counts: { skills: 0, connectors: 0, mcp: 0, mail: 0, im: 0 },
  items: [],
  updateAvailable: null,
});

const count = (method: string): number => calls.filter((entry) => entry.method === method).length;

/** 检视结果的最小形状（待安装只读 id / version / name / sizeBytes / existing / installable）。 */
function inspectInfo(
  id: string,
  version: string,
  overrides: Record<string, unknown> = {},
): PluginInspectOutput {
  return {
    id,
    version,
    name: `Plugin ${id}`,
    sizeBytes: 1024,
    existing: null,
    installable: true,
    mcp: [],
    ...overrides,
  } as unknown as PluginInspectOutput;
}

/** 手动放行的闸门：并发准备的测试可以按调用顺序逐个完成。 */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

beforeEach(() => {
  calls.length = 0;
  refreshCalls.length = 0;
  // handlers 不清空：store 是单例，`start()` 只注册一次（reset() 只清数据）。
  list = [summary('io.github.alice/doc-tools', 'Doc Tools')];
  callError = null;
  marketEntries = [];
  searchEntries = [];
  searchEntriesByQuery = new Map();
  searchGates = new Map();
  searchError = null;
  inspections = {};
  inspectGate = null;
  inspectGates = [];
  inspectError = null;
  onRefresh = null;
  refreshGate = null;
  plugins.reset();
});

describe('plugins store', () => {
  it('start() 订阅一次；plugins.changed 触发重拉', async () => {
    plugins.start();
    plugins.start();
    await plugins.load();
    expect(count('plugins.list')).toBe(1);
    expect(plugins.plugins).toHaveLength(1);

    const changed = handlers.get('plugins.changed');
    expect(changed).toBeDefined();
    list = [summary('io.github.alice/doc-tools', 'Doc Tools'), summary('local.kepcup/x', 'X')];
    changed!({ ids: ['io.github.alice/doc-tools'] });
    await vi.waitFor(() => {
      expect(count('plugins.list')).toBe(2);
    });
    expect(plugins.plugins).toHaveLength(2);
  });

  it('load(false) 只拉一次，load(true) 强制刷新；失败记录 loadError 且不抛', async () => {
    await plugins.load();
    await plugins.load();
    expect(count('plugins.list')).toBe(1);
    await plugins.load(true);
    expect(count('plugins.list')).toBe(2);

    callError = new Error('boom');
    await plugins.load(true);
    expect(plugins.loadError).toBe('boom');
    // 失败不清空已加载的列表（与 market 一致），只透出错误。
    expect(plugins.plugins).toHaveLength(1);
  });

  it('setEnabled 成功后刷新 settings 与 apps 目录，并清理 busy', async () => {
    await plugins.setEnabled('io.github.alice/doc-tools', false);
    expect(calls).toContainEqual({
      method: 'plugins.setEnabled',
      params: { id: 'io.github.alice/doc-tools', enabled: false },
    });
    // afterMutation：列表重拉 + settings / apps 目录刷新。
    expect(refreshCalls).toContain('settings');
    expect(refreshCalls).toContain('apps');
    expect(plugins.busy.has('io.github.alice/doc-tools')).toBe(false);
  });

  it('setEnabled / uninstall 失败时上抛且 busy 被清理', async () => {
    callError = Object.assign(new Error('PLUGIN_MANAGED'), { code: 'PLUGIN_MANAGED' });
    await expect(plugins.setEnabled('io.github.alice/doc-tools', true)).rejects.toThrow(
      'PLUGIN_MANAGED',
    );
    expect(plugins.busy.has('io.github.alice/doc-tools')).toBe(false);
    await expect(plugins.uninstall('io.github.alice/doc-tools')).rejects.toThrow('PLUGIN_MANAGED');
    expect(plugins.busy.has('io.github.alice/doc-tools')).toBe(false);
  });

  it('nameOf 找不到时回退 id', async () => {
    await plugins.load();
    expect(plugins.nameOf('io.github.alice/doc-tools')).toBe('Doc Tools');
    expect(plugins.nameOf('missing/plugin')).toBe('missing/plugin');
  });

  it('loaded / has：拉到清单前 loaded 为 false；拉到后按 id 判断是否在清单里', async () => {
    expect(plugins.loaded).toBe(false);
    expect(plugins.has('io.github.alice/doc-tools')).toBe(false);
    await plugins.load();
    expect(plugins.loaded).toBe(true);
    expect(plugins.has('io.github.alice/doc-tools')).toBe(true);
    // 插件系统上线前装的预置来源：内置 id 不在清单里
    expect(plugins.has('com.kepcup/starter-skills')).toBe(false);
    plugins.reset();
    expect(plugins.loaded).toBe(false);
  });

  it('marketplace.updated 事件刷新市场与已安装列表', async () => {
    // 单例的 #started 跨用例保持为 true（reset() 只清数据）；直接调用已注册的处理器。
    plugins.start();
    await plugins.loadMarket();
    expect(count('plugins.marketplace.list')).toBe(1);
    const changed = handlers.get('plugins.marketplace.updated');
    expect(changed).toBeDefined();
    marketEntries = [{ id: 'io.github.a/one', version: '1.0.0' }];
    changed!({ generatedAt: 1 });
    await vi.waitFor(() => {
      expect(count('plugins.marketplace.list')).toBe(2);
    });
    expect(plugins.market).toHaveLength(1);
  });

  it('refreshMarket 进行中收到 marketplace.updated 不重复拉取；之后的事件照常刷新', async () => {
    plugins.start();
    await plugins.loadMarket();
    await plugins.load();
    calls.length = 0;
    onRefresh = () => handlers.get('plugins.marketplace.updated')!({ generatedAt: 2 });
    await plugins.refreshMarket();
    // 刷新 RPC 一次 + 刷新尾部的显式重载各一次；事件被吞掉，没有第二轮。
    expect(count('plugins.marketplace.refresh')).toBe(1);
    expect(count('plugins.marketplace.list')).toBe(1);
    expect(count('plugins.list')).toBe(1);

    handlers.get('plugins.marketplace.updated')!({ generatedAt: 3 });
    await vi.waitFor(() => {
      expect(count('plugins.marketplace.list')).toBe(2);
      expect(count('plugins.list')).toBe(2);
    });
  });

  it('refreshMarket 并发调用共享在途 Promise，只发一次刷新请求；完成后可再次刷新', async () => {
    const gate = deferred();
    refreshGate = gate.promise;
    const first = plugins.refreshMarket();
    const second = plugins.refreshMarket();
    expect(second).toBe(first);
    await vi.waitFor(() => {
      expect(count('plugins.marketplace.refresh')).toBe(1);
    });
    expect(plugins.marketLoading).toBe(true);
    gate.release();
    await Promise.all([first, second]);
    expect(count('plugins.marketplace.refresh')).toBe(1);
    expect(count('plugins.marketplace.list')).toBe(1);
    expect(count('plugins.list')).toBe(1);
    expect(plugins.marketLoading).toBe(false);

    // 在途 Promise 已清理：后续刷新重新发请求。
    refreshGate = null;
    await plugins.refreshMarket();
    expect(count('plugins.marketplace.refresh')).toBe(2);
  });

  it('refreshMarket 失败后清理在途 Promise：并发调用方都收到同一拒绝，之后可重试', async () => {
    callError = new Error('offline');
    const first = plugins.refreshMarket();
    const second = plugins.refreshMarket();
    expect(second).toBe(first);
    await expect(first).rejects.toThrow('offline');
    await expect(second).rejects.toThrow('offline');
    expect(count('plugins.marketplace.refresh')).toBe(1);
    expect(plugins.marketLoading).toBe(false);

    callError = null;
    await plugins.refreshMarket();
    expect(count('plugins.marketplace.refresh')).toBe(2);
  });

  it('updateAll 只直接更新无需确认的插件，其余计入 skipped', async () => {
    list = [
      {
        ...summary('io.github.a/plain', 'Plain'),
        origin: 'marketplace',
        tier: 'verified',
        updateAvailable: { version: '1.1.0' },
      },
      {
        ...summary('io.github.a/permdiff', 'Perm'),
        origin: 'marketplace',
        tier: 'verified',
        updateAvailable: { version: '1.1.0' },
      },
      {
        ...summary('io.github.a/needsconfig', 'Cfg'),
        origin: 'marketplace',
        tier: 'verified',
        updateAvailable: { version: '1.1.0' },
      },
      {
        ...summary('io.github.a/optionalconfig', 'Opt'),
        origin: 'marketplace',
        tier: 'verified',
        updateAvailable: { version: '1.1.0' },
      },
    ];
    inspections = {
      'io.github.a/plain': {
        id: 'io.github.a/plain',
        installable: true,
        packageSha256: PLAIN_SHA256,
        update: { from: '1.0.0', permissionsExpanded: false, added: [] },
        mcp: [],
      },
      'io.github.a/permdiff': {
        id: 'io.github.a/permdiff',
        installable: true,
        update: { from: '1.0.0', permissionsExpanded: true, added: ['新增主机 api.x.com'] },
        mcp: [],
      },
      'io.github.a/needsconfig': {
        id: 'io.github.a/needsconfig',
        installable: true,
        update: { from: '1.0.0', permissionsExpanded: false, added: [] },
        mcp: [
          {
            kind: 'mcpb',
            id: 'db',
            userConfigFields: [{ key: 'token', required: true, sensitive: true }],
          },
        ],
      },
      // 只有可选字段也跳过：非敏感值不保留，全部更新会把用户改过的值换回默认。
      'io.github.a/optionalconfig': {
        id: 'io.github.a/optionalconfig',
        installable: true,
        update: { from: '1.0.0', permissionsExpanded: false, added: [] },
        mcp: [
          {
            kind: 'mcpb',
            id: 'proxy',
            userConfigFields: [{ key: 'base_url', required: false, sensitive: false }],
          },
        ],
      },
    };
    await plugins.load(true);
    const result = await plugins.updateAll();
    expect(result).toEqual({ done: 1, skipped: 3 });
    // sha256 必须是检视结果里的那一个（core 据此拒绝「检视后包被替换」）。
    expect(calls.filter((entry) => entry.method === 'plugins.update')).toEqual([
      {
        method: 'plugins.update',
        params: {
          id: 'io.github.a/plain',
          sha256: PLAIN_SHA256,
          userConfig: {},
          acknowledgeDiff: false,
        },
      },
    ]);
  });

  it('prepareMarketplace 复用同一在途 Promise；转后台后完成自动进待安装并清掉在途', async () => {
    let release!: () => void;
    inspectGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    inspections['io.github.a/big'] = inspectInfo('io.github.a/big', '2.0.0', {
      name: 'Big Plugin',
      sizeBytes: 5000,
    });
    const source = { kind: 'marketplace' as const, id: 'io.github.a/big', version: '2.0.0' };
    const first = plugins.prepareMarketplace(source);
    const second = plugins.prepareMarketplace(source);
    expect(second).toBe(first);
    expect(count('plugins.inspect')).toBe(1);
    expect(plugins.preparing).toHaveLength(1);
    expect(plugins.preparationOf('io.github.a/big', '2.0.0')).toMatchObject({
      name: 'io.github.a/big',
      version: '2.0.0',
      received: 0,
    });

    // 坏载荷 / 其它版本的进度事件丢弃，只有当前目标的事件生效。
    const onProgress = handlers.get('plugins.package.progress')!;
    onProgress({ id: 'io.github.a/big', version: '2.0.0', received: 1 });
    onProgress({
      id: 'io.github.a/big',
      version: '9.9.9',
      sha256: PLAIN_SHA256,
      received: 400,
      total: 5000,
    });
    expect(plugins.preparationOf('io.github.a/big', '2.0.0')?.received).toBe(0);

    // 进度事件 → 在途准备记录（弹框 / 待安装页都读它）。
    onProgress({
      id: 'io.github.a/big',
      version: '2.0.0',
      sha256: PLAIN_SHA256,
      received: 500,
      total: 5000,
    });
    expect(plugins.preparationOf('io.github.a/big', '2.0.0')?.received).toBe(500);

    // 关闭弹框 → 转后台；下载完成后落待安装。
    plugins.keepPreparing(source);
    release();
    await first;
    expect(plugins.preparing).toHaveLength(0);
    expect(plugins.pendingCount).toBe(1);
    expect(plugins.pending[0]).toMatchObject({
      id: 'io.github.a/big',
      version: '2.0.0',
      name: 'Big Plugin',
      sizeBytes: 5000,
      updating: false,
    });

    // 重复记住同一条不累积；移除后归零。
    plugins.rememberPending(inspectInfo('io.github.a/big', '2.0.0', { name: 'Big Plugin' }));
    expect(plugins.pendingCount).toBe(1);
    plugins.removePending('io.github.a/big', '2.0.0');
    expect(plugins.pendingCount).toBe(0);
  });

  it('重新打开弹框接管在途准备：完成时不落待安装；失败也不留下半成品', async () => {
    let release!: () => void;
    inspectGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    inspections['io.github.a/takeover'] = inspectInfo('io.github.a/takeover', '1.0.0');
    const source = { kind: 'marketplace' as const, id: 'io.github.a/takeover', version: '1.0.0' };
    const first = plugins.prepareMarketplace(source);
    plugins.keepPreparing(source);
    // 用户又打开了同一个插件的弹框：重新接管，完成时不再自动转后台。
    expect(plugins.prepareMarketplace(source)).toBe(first);
    release();
    await first;
    expect(plugins.pendingCount).toBe(0);

    inspectError = new Error('HTTP 500');
    await expect(plugins.prepareMarketplace(source)).rejects.toThrow('HTTP 500');
    expect(plugins.preparing).toHaveLength(0);
    expect(plugins.pendingCount).toBe(0);
  });

  it('待安装记录与已安装清单对账：同版本 / 更高版本移除，更低版本保留', async () => {
    const id = 'io.github.alice/doc-tools';
    const info = inspectInfo(id, '1.2.0', { name: 'Doc Tools', sizeBytes: 2048 });
    plugins.rememberPending(info);
    expect(plugins.pendingCount).toBe(1);

    // 已装同版本 → 移除。
    list = [{ ...summary(id, 'Doc Tools'), version: '1.2.0' }];
    await plugins.load(true);
    expect(plugins.pendingCount).toBe(0);

    // 已装更低版本 → 作为更新保留；再装到更高版本 → 移除。
    list = [{ ...summary(id, 'Doc Tools'), version: '1.1.0' }];
    plugins.rememberPending(info);
    await plugins.load(true);
    expect(plugins.pendingCount).toBe(1);
    list = [{ ...summary(id, 'Doc Tools'), version: '1.3.0' }];
    await plugins.load(true);
    expect(plugins.pendingCount).toBe(0);
  });

  it('不可安装的检视结果不落待安装；removePending 不带版本清除该插件全部版本', () => {
    const id = 'io.github.a/blocked';
    plugins.rememberPending(inspectInfo(id, '1.0.0', { installable: false }));
    expect(plugins.pendingCount).toBe(0);

    plugins.rememberPending(inspectInfo(id, '1.0.0'));
    plugins.rememberPending(inspectInfo(id, '1.1.0'));
    expect(plugins.pending.map((item) => item.version)).toEqual(['1.1.0']);

    plugins.removePending('io.github.a/other');
    expect(plugins.pendingCount).toBe(1);
    plugins.removePending(id);
    expect(plugins.pendingCount).toBe(0);
  });

  it('preparationOf 优先返回精确版本的准备，而不是同 id 的「跟随最新」那条', async () => {
    const gate = deferred();
    inspectGate = gate.promise;
    inspections['io.github.a/multi'] = inspectInfo('io.github.a/multi', '1.0.0');
    const latest = plugins.prepareMarketplace({ kind: 'marketplace', id: 'io.github.a/multi' });
    const pinned = plugins.prepareMarketplace({
      kind: 'marketplace',
      id: 'io.github.a/multi',
      version: '1.0.0',
    });
    expect(plugins.preparing).toHaveLength(2);
    expect(plugins.preparationOf('io.github.a/multi', '1.0.0')?.version).toBe('1.0.0');
    expect(plugins.preparationOf('io.github.a/multi')?.version).toBeNull();

    gate.release();
    await Promise.all([latest, pinned]);
    expect(plugins.preparing).toHaveLength(0);
  });

  it('reset() 后旧准备完成不污染同 key 的新准备（不得误清标记 / 误记待安装）', async () => {
    const oldGate = deferred();
    const newGate = deferred();
    inspectGates = [oldGate.promise, newGate.promise];
    inspections['io.github.a/restart'] = inspectInfo('io.github.a/restart', '1.0.0');
    const source = { kind: 'marketplace' as const, id: 'io.github.a/restart', version: '1.0.0' };

    const oldPrep = plugins.prepareMarketplace(source);
    plugins.keepPreparing(source); // 旧会话里已转后台
    plugins.reset(); // 登出 / 端点切换
    const newPrep = plugins.prepareMarketplace(source);
    plugins.keepPreparing(source); // 新会话里再次关闭弹框
    expect(plugins.preparing).toHaveLength(1);

    oldGate.release();
    await oldPrep;
    // 旧准备既不落待安装，也不能把新准备的记录 / 标记清掉。
    expect(plugins.pendingCount).toBe(0);
    expect(plugins.preparing).toHaveLength(1);

    newGate.release();
    await newPrep;
    expect(plugins.pendingCount).toBe(1);
    expect(plugins.preparing).toHaveLength(0);
  });

  it('reset() 从 localStorage 重新读回待安装记录（同一会话内保留本机记录）', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    });
    try {
      plugins.rememberPending(inspectInfo('io.github.a/keep', '1.0.0'));
      expect(plugins.pendingCount).toBe(1);
      plugins.reset();
      expect(plugins.pending.map((item) => item.id)).toEqual(['io.github.a/keep']);
    } finally {
      vi.unstubAllGlobals();
      plugins.reset();
    }
    expect(plugins.pendingCount).toBe(0);
  });
});

function marketEntry(
  id: string,
  version: string,
  updatedAt: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    version,
    tier: 'verified',
    name: id,
    description: '',
    author: null,
    categories: ['skill'],
    capabilitySummary: '',
    iconDataUri: null,
    size: 1024,
    updatedAt,
    compatible: true,
    incompatibleReason: null,
    installed: null,
    revoked: null,
    encrypted: false,
    ...overrides,
  };
}

describe('plugins store · market search', () => {
  it('searchMarket 请求服务端并把本地没有的命中并入 market；已有条目按版本更新', async () => {
    marketEntries = [marketEntry('io.a/local', '1.0.0', 1)];
    await plugins.loadMarket();
    expect(plugins.market.map((entry) => entry.id)).toEqual(['io.a/local']);

    searchEntries = [
      marketEntry('io.kepcup/mcp-github', '0.1.0', 2, { tier: 'community', name: 'GitHub 连接' }),
      marketEntry('io.a/local', '1.0.0', 1),
    ];
    await plugins.searchMarket('  github  ');
    expect(calls).toContainEqual({
      method: 'plugins.marketplace.search',
      params: { query: 'github' },
    });
    expect(plugins.market.map((entry) => entry.id).sort()).toEqual([
      'io.a/local',
      'io.kepcup/mcp-github',
    ]);

    // 本地已有同 id 条目：版本 / 更新时间变化时替换，不变时保持原引用。
    const before = plugins.market.find((entry) => entry.id === 'io.a/local');
    searchEntries = [marketEntry('io.a/local', '1.0.0', 1)];
    await plugins.searchMarket('local');
    expect(plugins.market.find((entry) => entry.id === 'io.a/local')).toBe(before);
    searchEntries = [marketEntry('io.a/local', '1.1.0', 5)];
    await plugins.searchMarket('local');
    expect(plugins.market.find((entry) => entry.id === 'io.a/local')?.version).toBe('1.1.0');
  });

  it('空白查询不发请求；服务端搜索失败只记日志、不影响本地列表', async () => {
    marketEntries = [marketEntry('io.a/local', '1.0.0', 1)];
    await plugins.loadMarket();
    const before = count('plugins.marketplace.search');
    await plugins.searchMarket('   ');
    expect(count('plugins.marketplace.search')).toBe(before);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    searchError = new Error('network down');
    await expect(plugins.searchMarket('github')).resolves.toBeUndefined();
    expect(plugins.market.map((entry) => entry.id)).toEqual(['io.a/local']);
    expect(plugins.marketError).toBeNull();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('只采纳最新一次搜索的响应：旧查询的慢响应晚到时不并入 market', async () => {
    marketEntries = [marketEntry('io.a/local', '1.0.0', 1)];
    await plugins.loadMarket();

    const slow = deferred();
    searchGates.set('git', slow.promise);
    searchEntriesByQuery.set('git', [marketEntry('io.a/stale-github', '1.0.0', 2)]);
    searchEntriesByQuery.set('doc', [marketEntry('io.a/fresh-doc', '1.0.0', 3)]);

    const older = plugins.searchMarket('git');
    await plugins.searchMarket('doc');
    expect(plugins.market.map((entry) => entry.id)).toEqual(['io.a/local', 'io.a/fresh-doc']);

    // 先发出的 "git" 响应后到：已过时，丢弃。
    slow.release();
    await older;
    expect(plugins.market.map((entry) => entry.id)).toEqual(['io.a/local', 'io.a/fresh-doc']);
  });

  it('loadMarket 替换列表后在途搜索的旧响应被丢弃', async () => {
    marketEntries = [marketEntry('io.a/local', '1.0.0', 1)];
    await plugins.loadMarket();

    const slow = deferred();
    searchGates.set('git', slow.promise);
    searchEntriesByQuery.set('git', [marketEntry('io.a/stale-github', '1.0.0', 2)]);

    const inflight = plugins.searchMarket('git');
    marketEntries = [marketEntry('io.a/local', '1.0.0', 1), marketEntry('io.a/other', '1.0.0', 4)];
    await plugins.loadMarket(true);

    slow.release();
    await inflight;
    expect(plugins.market.map((entry) => entry.id)).toEqual(['io.a/local', 'io.a/other']);
  });
});
