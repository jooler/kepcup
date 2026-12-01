import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 本机连接（设计 29 §17）在 `appsStore` 里的状态与事件：真实的 Svelte 响应式运行时
 * （`desktop-svelte` 项目），用与组件相同的 effect 写法。要点（沿用连接详情页修复的教训）：
 * 组件 effect 不追踪 store 内部的簿记状态 → 不会自己重跑；`apps.catalog_changed(removed)`
 * 立刻丢掉对条目的引用（本机列表行、目录条目、流程提示）；NOT_FOUND 的删除静默成功；
 * 并发点击删除只发一次。
 */

const calls: Array<{ method: string; params: unknown }> = [];
const handlers = new Map<string, (payload: unknown) => void>();
let localList: Array<Record<string, unknown>> = [];
let catalogList: Array<Record<string, unknown>> = [];
let removeError: unknown = null;
let removeGate: Promise<void> | null = null;
let connectError: unknown = null;
let connectGate: Promise<void> | null = null;
let connectFlowId = 'flow_conn';
let listImpl: () => Promise<{ connections: Array<Record<string, unknown>> }> = async () => ({
  connections: [],
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      switch (method) {
        case 'apps.connections.list':
          return listImpl();
        case 'apps.catalog.list':
          return { entries: catalogList };
        case 'apps.localConnectors.list':
          return { connectors: localList };
        case 'apps.localConnectors.confirm':
          return { connectorId: 'labc', title: 'Lab' };
        case 'apps.localConnectors.remove':
          if (removeGate !== null) await removeGate;
          if (removeError !== null) throw removeError;
          return { ok: true };
        case 'apps.connect':
          if (connectGate !== null) await connectGate;
          if (connectError !== null) throw connectError;
          return { flowId: connectFlowId };
        default:
          return {};
      }
    },
  },
}));

const { appsStore } = await import('./apps.svelte');

const count = (method: string): number => calls.filter((entry) => entry.method === method).length;
const settle = async (ms = 60): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end && calls.length < 300) {
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const view = (connectorId: string) => ({
  connectorId,
  title: connectorId,
  description: '',
  category: 'other',
  mcpUrl: `https://${connectorId}.example.com/mcp`,
  mcpHost: `${connectorId}.example.com`,
  addedAt: 1,
  connectedAccounts: 0,
  connectionIds: [],
});

beforeEach(() => {
  calls.length = 0;
  removeError = null;
  removeGate = null;
  connectError = null;
  connectGate = null;
  listImpl = async () => ({ connections: [] });
  localList = [view('labc')];
  catalogList = [{ connectorId: 'labc', origin: 'local' }];
});

describe('appsStore 本机连接', () => {
  it('start() 拉本机列表；组件式 effect 读取列表不会触发额外请求', async () => {
    const stop = $effect.root(() => {
      $effect(() => {
        appsStore.start();
        void appsStore.localConnectors.length;
      });
    });
    await settle();
    stop();
    expect(appsStore.localConnectors.map((item) => item.connectorId)).toEqual(['labc']);
    expect(count('apps.localConnectors.list')).toBe(1);
  });

  it('apps.catalog_changed(added)：重拉本机列表与目录', async () => {
    appsStore.start();
    await settle();
    calls.length = 0;
    localList = [view('labc'), view('lxyz')];
    handlers.get('apps.catalog_changed')!({ connectorId: 'lxyz', change: 'added' });
    await settle();
    expect(appsStore.localConnectors.map((item) => item.connectorId)).toEqual(['labc', 'lxyz']);
    expect(count('apps.localConnectors.list')).toBe(1);
    expect(count('apps.catalog.list')).toBeGreaterThanOrEqual(1);
  });

  it('apps.catalog_changed(removed)：立刻丢本机行 / 目录条目 / 流程提示，再对齐服务端', async () => {
    appsStore.start();
    await settle();
    // 单例 store 跨用例保留状态：显式摆好本用例的起点。
    appsStore.localConnectors = [view('labc')];
    appsStore.catalog = [{ connectorId: 'labc', origin: 'local' } as never];
    appsStore.flowIdByTarget = { 'catalog:labc': 'flow_1' };
    appsStore.flows = { flow_1: { flowId: 'flow_1', phase: 'failed' } as never };
    localList = [];
    catalogList = [];
    handlers.get('apps.catalog_changed')!({ connectorId: 'labc', change: 'removed' });
    // 同步段内就已丢弃（不等网络）
    expect(appsStore.localConnectors).toEqual([]);
    expect(appsStore.catalog.some((entry) => entry.connectorId === 'labc')).toBe(false);
    expect(appsStore.flowFor({ kind: 'catalog', connectorId: 'labc' })).toBeNull();
    await settle();
    expect(count('apps.connections.list')).toBeGreaterThanOrEqual(1);
  });

  it('confirmLocal：等目录与本机列表刷新后才返回', async () => {
    appsStore.start();
    await settle();
    calls.length = 0;
    const result = await appsStore.confirmLocal('lcp_1');
    expect(result).toEqual({ connectorId: 'labc', title: 'Lab' });
    expect(calls[0]).toEqual({
      method: 'apps.localConnectors.confirm',
      params: { proposalId: 'lcp_1' },
    });
    expect(count('apps.catalog.list')).toBe(1);
    expect(count('apps.localConnectors.list')).toBe(1);
  });

  it('removeLocal：NOT_FOUND 静默当作成功；并发点击只发一次；失败抛出且可重试', async () => {
    appsStore.start();
    await settle();
    calls.length = 0;
    removeError = Object.assign(new Error('gone'), { code: 'NOT_FOUND' });
    await expect(appsStore.removeLocal('labc')).resolves.toBeUndefined();

    let release!: () => void;
    removeGate = new Promise<void>((resolve) => (release = resolve));
    removeError = null;
    calls.length = 0;
    const first = appsStore.removeLocal('lxyz');
    const second = appsStore.removeLocal('lxyz');
    expect(appsStore.removingLocal['lxyz']).toBe(true);
    release();
    await Promise.all([first, second]);
    expect(count('apps.localConnectors.remove')).toBe(1);
    expect(appsStore.removingLocal['lxyz']).toBeUndefined();

    removeGate = null;
    removeError = Object.assign(new Error('boom'), { code: 'INTERNAL' });
    await expect(appsStore.removeLocal('lxyz')).rejects.toThrow('boom');
    expect(appsStore.removingLocal['lxyz']).toBeUndefined(); // 失败后可再点
  });
});

describe('appsStore 连接进行中标记（首连期间视图豁免「连接被删」判断）', () => {
  const target = { kind: 'catalog', connectorId: 'producthunt' } as const;
  // 单例 store 跨用例保留 flows / 标记：每条用例用独立的 flowId（终态事件按 flowId 查回目标）。
  const emitFlow = (flowId: string, phase: string, extra: Record<string, unknown> = {}): void => {
    handlers.get('apps.connect_flow')!({ flowId, phase, ...extra });
  };

  it('connect() 同步打标；进行中阶段保留；终态事件撒标', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_mark';
    let release!: () => void;
    connectGate = new Promise<void>((resolve) => (release = resolve));
    const pending = appsStore.connect(target);
    // RPC 还没返回就已经打标：core 发 `apps.connection_status` 可能早于 `apps.connect` 的返回。
    expect(appsStore.connectInProgress(target)).toBe(true);
    release();
    expect(await pending).toBe('flow_mark');
    expect(appsStore.connectInProgress(target)).toBe(true);
    emitFlow('flow_mark', 'awaiting_consent');
    expect(appsStore.connectInProgress(target)).toBe(true);
    emitFlow('flow_mark', 'reviewing_tools');
    expect(appsStore.connectInProgress(target)).toBe(true);
    emitFlow('flow_mark', 'done');
    expect(appsStore.connectInProgress(target)).toBe(false);
  });

  it('连接失败 / 取消同样撒标，不会永久压着视图判断', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_boom';
    connectError = Object.assign(new Error('boom'), { code: 'OAUTH_FLOW_FAILED' });
    await expect(appsStore.connect(target)).rejects.toThrow('boom');
    expect(appsStore.connectInProgress(target)).toBe(false);

    connectError = null;
    connectFlowId = 'flow_failed';
    await appsStore.connect(target);
    expect(appsStore.connectInProgress(target)).toBe(true);
    emitFlow('flow_failed', 'failed');
    expect(appsStore.connectInProgress(target)).toBe(false);
  });

  it('clearFlow（滑下终态提示）与 core 重启都清理标记', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_clear';
    await appsStore.connect(target);
    appsStore.clearFlow(target);
    expect(appsStore.connectInProgress(target)).toBe(false);

    connectFlowId = 'flow_restart';
    await appsStore.connect(target);
    expect(appsStore.connectInProgress(target)).toBe(true);
    const onCoreStatus = handlers.get('core.status')!;
    onCoreStatus({ status: 'ready' }); // 首次 ready 只记基线
    onCoreStatus({ status: 'ready' });
    expect(appsStore.connectInProgress(target)).toBe(false);
  });

  it('去重拿到已结束的流程：不留下永久标记', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_replay';
    emitFlow('flow_replay', 'cancelled'); // 事件先于 RPC 返回到达
    await appsStore.connect(target);
    expect(appsStore.connectInProgress(target)).toBe(false);
  });

  it('只对目录目标生效：别的连接器不受影响', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_scope';
    await appsStore.connect(target);
    expect(appsStore.connectInProgress({ kind: 'catalog', connectorId: 'linear' })).toBe(false);
    appsStore.clearFlow(target);
  });

  it('OAUTH_CLIENT_REQUIRED 只是停等手填客户端，不撤标记', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_byo';
    await appsStore.connect(target);
    emitFlow('flow_byo', 'failed', {
      error: { code: 'OAUTH_CLIENT_REQUIRED', message: 'need client' },
    });
    expect(appsStore.connectInProgress(target)).toBe(true);
    emitFlow('flow_byo', 'discovering');
    expect(appsStore.connectInProgress(target)).toBe(true);
    emitFlow('flow_byo', 'done');
    expect(appsStore.connectInProgress(target)).toBe(false);
  });

  it('上一次流程的终态，不会撤掉这一次还在飞的连接标记', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_old';
    await appsStore.connect(target);
    expect(appsStore.connectInProgress(target)).toBe(true);

    connectFlowId = 'flow_new';
    let release!: () => void;
    connectGate = new Promise<void>((resolve) => (release = resolve));
    const pending = appsStore.connect(target);
    emitFlow('flow_old', 'failed');
    expect(appsStore.connectInProgress(target)).toBe(true);
    release();
    expect(await pending).toBe('flow_new');
    expect(appsStore.connectInProgress(target)).toBe(true);
    emitFlow('flow_new', 'done');
    expect(appsStore.connectInProgress(target)).toBe(false);
  });

  it('core 重启作废还在飞的 connect()：返回后不把死流程挂回来', async () => {
    appsStore.start();
    await settle();
    appsStore.clearFlow(target);
    connectFlowId = 'flow_zombie';
    let release!: () => void;
    connectGate = new Promise<void>((resolve) => (release = resolve));
    const pending = appsStore.connect(target);
    expect(appsStore.connectInProgress(target)).toBe(true);
    const onCoreStatus = handlers.get('core.status')!;
    onCoreStatus({ status: 'ready' });
    onCoreStatus({ status: 'ready' });
    expect(appsStore.connectInProgress(target)).toBe(false);
    release();
    await pending;
    expect(appsStore.connectInProgress(target)).toBe(false);
    expect(appsStore.flowFor(target)?.flowId).not.toBe('flow_zombie');
  });

  it('clearFlow 发生在 RPC 返回之前：返回后不会把标记补回来', async () => {
    appsStore.start();
    await settle();
    connectFlowId = 'flow_dismissed';
    let release!: () => void;
    connectGate = new Promise<void>((resolve) => (release = resolve));
    const pending = appsStore.connect(target);
    expect(appsStore.connectInProgress(target)).toBe(true);
    appsStore.clearFlow(target);
    expect(appsStore.connectInProgress(target)).toBe(false);
    release();
    await pending;
    expect(appsStore.connectInProgress(target)).toBe(false);
  });
});

describe('appsStore.refresh 连接列表以最后一次请求为准', () => {
  it('先返回的新列表不会被后返回的旧列表盖住', async () => {
    appsStore.start();
    await settle();
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => (releaseOld = resolve));
    let calls = 0;
    listImpl = () => {
      calls += 1;
      if (calls === 1) {
        return oldGate.then(() => ({ connections: [{ id: 'stale', connectorId: 'stale' }] }));
      }
      return Promise.resolve({ connections: [{ id: 'fresh', connectorId: 'producthunt' }] });
    };
    const first = appsStore.refresh();
    const second = appsStore.refresh();
    await second;
    expect(appsStore.connections.map((connection) => connection.id)).toEqual(['fresh']);
    releaseOld();
    await first;
    expect(appsStore.connections.map((connection) => connection.id)).toEqual(['fresh']);
  });
});
