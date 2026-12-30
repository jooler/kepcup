import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 团队来源的插件目录 store（`sourcePlugins`）：读**该来源**的 `plugins.list`
 * （服务端成员只读投影），按来源缓存、不复用本机 `plugins` store；事件 /
 * 重连后失效刷新；加载失败保留错误态。
 */

const h = vi.hoisted(() => {
  const teamCalls: Array<{ source: string; method: string }> = [];
  const teamHandlers: Record<string, Array<(payload: unknown) => void>> = {};
  const connectedHandlers: Record<string, Array<() => void>> = {};
  let respond: (source: string) => unknown = () => ({ plugins: [] });
  return {
    teamCalls,
    teamHandlers,
    connectedHandlers,
    setResponder(fn: (source: string) => unknown) {
      respond = fn;
    },
    respond(source: string) {
      return respond(source);
    },
  };
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    call: async () => {
      throw new Error('local core must not be used for team source plugins');
    },
    onEvent: () => () => undefined,
    onConnected: () => () => undefined,
  },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: {
    get: (source: string) => ({
      call: async (method: string) => {
        h.teamCalls.push({ source, method });
        return h.respond(source);
      },
      onEvent: (event: string, handler: (payload: unknown) => void) => {
        (h.teamHandlers[`${source}:${event}`] ??= []).push(handler);
        return () => undefined;
      },
      onConnected: (handler: () => void) => {
        (h.connectedHandlers[source] ??= []).push(handler);
        return () => undefined;
      },
    }),
  },
}));

const { sourcePlugins } = await import('./source-plugins.svelte');

const TEAM = 'team:h1' as const;
const OTHER = 'team:h2' as const;

beforeEach(() => {
  sourcePlugins.slices = {};
  h.teamCalls.length = 0;
});

describe('sourcePlugins（团队来源插件目录）', () => {
  it('按来源调 plugins.list 并按来源缓存，不同来源互不串数据', async () => {
    h.setResponder((source) => ({
      plugins: [{ id: `plugin-${source}`, name: source, enabled: true }],
    }));
    await sourcePlugins.load(TEAM);
    // 已加载：再次 load 不重复发请求（force 才重拉）。
    await sourcePlugins.load(TEAM);
    await sourcePlugins.load(OTHER);

    expect(h.teamCalls).toEqual([
      { source: TEAM, method: 'plugins.list' },
      { source: OTHER, method: 'plugins.list' },
    ]);
    expect(sourcePlugins.pluginsOf(TEAM).map((p) => p.id)).toEqual(['plugin-team:h1']);
    expect(sourcePlugins.pluginsOf(OTHER).map((p) => p.id)).toEqual(['plugin-team:h2']);
    expect(sourcePlugins.slices[TEAM]?.error).toBeNull();
  });

  it('加载失败保留错误态（不回落本机 plugins store）', async () => {
    h.setResponder(() => {
      throw { code: 'FORBIDDEN' };
    });
    await sourcePlugins.load(TEAM);
    const slice = sourcePlugins.sliceOf(TEAM);
    expect(slice.error).toBe('FORBIDDEN');
    expect(slice.plugins).toEqual([]);
    expect(slice.loaded).toBe(false);
  });

  it('plugins.changed / 重连：已加载的来源失效重拉', async () => {
    h.setResponder(() => ({ plugins: [{ id: 'p1', name: 'P1', enabled: true }] }));
    await sourcePlugins.load(TEAM);
    expect(h.teamCalls.length).toBe(1);

    // 连接上的 plugins.changed 事件 → 失效刷新。
    for (const handler of h.teamHandlers[`${TEAM}:plugins.changed`] ?? []) handler({});
    await Promise.resolve();
    await Promise.resolve();
    expect(h.teamCalls.length).toBe(2);

    // 重连（onConnected）同样触发刷新。
    for (const handler of h.connectedHandlers[TEAM] ?? []) handler();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.teamCalls.length).toBe(3);
  });
});
