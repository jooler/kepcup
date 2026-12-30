import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 来源分区 store（62.08 桌面融合）：memory / skills / wiki 按 source 分区并
 * 路由到对应连接（`local` → 本机 core，`team:<hash>` → 该来源连接），事件
 * 订阅也按来源挂在各自连接上。用 fake connections 验证不串源、不回落。
 */

const h = vi.hoisted(() => {
  const coreCalls: Array<{ method: string; input: unknown }> = [];
  const teamCalls: Array<{ source: string; method: string; input: unknown }> = [];
  const coreHandlers: Record<string, Array<(payload: unknown) => void>> = {};
  const teamHandlers: Record<string, Array<(payload: unknown) => void>> = {};
  let responder: (method: string, input: unknown, source: string) => unknown = () => ({});

  return {
    coreCalls,
    teamCalls,
    coreHandlers,
    teamHandlers,
    setResponder(fn: (method: string, input: unknown, source: string) => unknown) {
      responder = fn;
    },
    respond(method: string, input: unknown, source: string) {
      return responder(method, input, source);
    },
  };
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    call: async (method: string, input?: unknown) => {
      h.coreCalls.push({ method, input });
      return h.respond(method, input, 'local');
    },
    callTeam: async (method: string, input?: unknown) => {
      h.coreCalls.push({ method, input });
      return h.respond(method, input, 'local');
    },
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      (h.coreHandlers[event] ??= []).push(handler);
      return () => undefined;
    },
    onConnected: () => () => undefined,
  },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: {
    get: (source: string) => ({
      call: async (method: string, input?: unknown) => {
        h.teamCalls.push({ source, method, input });
        return h.respond(method, input, source);
      },
      callTeam: async (method: string, input?: unknown) => {
        h.teamCalls.push({ source, method, input });
        return h.respond(method, input, source);
      },
      onEvent: (event: string, handler: (payload: unknown) => void) => {
        (h.teamHandlers[`${source}:${event}`] ??= []).push(handler);
        return () => undefined;
      },
      onConnected: () => () => undefined,
    }),
  },
}));

const { memoryStore } = await import('./memory.svelte');
const { skillsStore } = await import('./skills.svelte');
const { wikiStore, wikiCrumbs } = await import('./wiki.svelte');

const TEAM = 'team:h1' as const;

function resetAll(): void {
  memoryStore.slices = {};
  skillsStore.slices = {};
  wikiStore.pages = {};
  wikiStore.loading = {};
  wikiStore.nav = {};
  wikiStore.history = {};
  wikiStore.historyLoading = {};
  h.coreCalls.length = 0;
  h.teamCalls.length = 0;
}

beforeEach(() => {
  resetAll();
});

describe('memory store 按来源分区与路由', () => {
  it('local 与团队来源同 botId 各存一份，RPC 走各自连接', async () => {
    h.setResponder((method, input, source) => {
      if (method === 'memory.list') {
        const botId = (input as { botId: string }).botId;
        return { items: [{ id: `${source}:${botId}:1`, content: source }] };
      }
      if (method === 'memory.update') {
        const { botId } = input as { botId: string };
        return { items: [{ id: `${botId}:updated`, content: source }] };
      }
      if (method === 'memory.retract') {
        const { botId } = input as { botId: string };
        return { items: [{ id: `${botId}:retracted`, content: source }] };
      }
      throw new Error(`unexpected ${method}`);
    });

    await memoryStore.load('bot_1');
    await memoryStore.load('bot_1', false, TEAM);

    expect(h.coreCalls.map((c) => c.method)).toEqual(['memory.list']);
    expect(h.teamCalls).toEqual([
      { source: TEAM, method: 'memory.list', input: { botId: 'bot_1' } },
    ]);
    expect(memoryStore.itemsOf('local', 'bot_1').map((i) => i.id)).toEqual(['local:bot_1:1']);
    expect(memoryStore.itemsOf(TEAM, 'bot_1').map((i) => i.id)).toEqual(['team:h1:bot_1:1']);
    expect(memoryStore.loadingOf(TEAM, 'bot_1')).toBe(false);

    // 写回走团队连接，且只改团队分区。
    await memoryStore.update('bot_1', 'x', { content: 'new' }, TEAM);
    await memoryStore.retract('bot_1', 'x', TEAM);
    expect(h.teamCalls.map((c) => c.method)).toEqual([
      'memory.list',
      'memory.update',
      'memory.retract',
    ]);
    expect(memoryStore.itemsOf(TEAM, 'bot_1').map((i) => i.id)).toEqual(['bot_1:retracted']);
    expect(memoryStore.itemsOf('local', 'bot_1').map((i) => i.id)).toEqual(['local:bot_1:1']);
  });

  it('load 失败保留原属性（loaded=false），不抛错', async () => {
    h.setResponder((method) => {
      if (method === 'memory.list') throw { code: 'FORBIDDEN' };
      return {};
    });
    await memoryStore.load('bot_1', false, TEAM);
    const slice = memoryStore.sliceOf(TEAM, 'bot_1');
    expect(slice.loaded).toBe(false);
    expect(slice.loading).toBe(false);
    expect(slice.error).toBe('FORBIDDEN');
  });
});

describe('skills store 按来源分区与事件订阅', () => {
  it('同一 botId 在 local / 团队各一份；skills.changed 只刷新对应来源', async () => {
    h.setResponder((method, input, source) => {
      if (method === 'skills.list') {
        return { skills: [{ name: `${source}-skill`, status: 'active' }] };
      }
      return {};
    });

    await skillsStore.load('bot_1', false, 'local');
    await skillsStore.load('bot_1', false, TEAM);
    expect(skillsStore.skillsOf('local', 'bot_1').map((s) => s.name)).toEqual(['local-skill']);
    expect(skillsStore.skillsOf(TEAM, 'bot_1').map((s) => s.name)).toEqual(['team:h1-skill']);

    skillsStore.start('local');
    skillsStore.start(TEAM);
    // 团队连接的 skills.changed 到达：只重拉团队来源。
    expect(h.teamHandlers[`${TEAM}:skills.changed`]).toBeDefined();
    const before = h.coreCalls.filter((c) => c.method === 'skills.list').length;
    for (const handler of h.teamHandlers[`${TEAM}:skills.changed`] ?? []) {
      handler({ botId: 'bot_1' });
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(h.coreCalls.filter((c) => c.method === 'skills.list').length).toBe(before);
    expect(h.teamCalls.filter((c) => c.method === 'skills.list').length).toBe(2);

    // 本机事件不刷团队（只刷本机已加载切片）。
    for (const handler of h.coreHandlers['skills.changed'] ?? []) handler({ botId: 'bot_1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.coreCalls.filter((c) => c.method === 'skills.list').length).toBe(before + 1);
    expect(h.teamCalls.filter((c) => c.method === 'skills.list').length).toBe(2);
  });
});

describe('wiki store 按来源分区（local 保持旧键）与路由', () => {
  const owner = { kind: 'bot', id: 'bot_1' } as const;

  it('页树 / 导航按来源隔离，读取走对应连接', async () => {
    h.setResponder((method, _input, source) => {
      if (method === 'wiki.tree') {
        return { pages: [{ path: `${source}.md`, title: source }] };
      }
      if (method === 'wiki.page') {
        return { path: 'p.md', title: 't', content: source };
      }
      if (method === 'wiki.search') return { hits: [] };
      if (method === 'wiki.history') return { history: [] };
      return {};
    });

    await wikiStore.load(owner, false, 'local');
    await wikiStore.load(owner, false, TEAM);
    expect(wikiStore.pagesOf(owner, 'local').map((p) => p.path)).toEqual(['local.md']);
    expect(wikiStore.pagesOf(owner, TEAM).map((p) => p.path)).toEqual(['team:h1.md']);
    // 分区键：local 沿用旧键（wikiOwnerKey(owner)），团队来源带来源前缀。
    expect(Object.keys(wikiStore.pages).sort()).toEqual(['bot:bot_1', 'team:h1::bot:bot_1']);

    const localPage = await wikiStore.page(owner, 'p.md', 'local');
    const teamPage = await wikiStore.page(owner, 'p.md', TEAM);
    expect(localPage.content).toBe('local');
    expect(teamPage.content).toBe(TEAM);
    expect(h.teamCalls).toContainEqual({
      source: TEAM,
      method: 'wiki.page',
      input: { owner, path: 'p.md' },
    });

    // 导航位置按来源互不影响；面包屑同源。
    wikiStore.openPage(owner, 'pages/a.md', TEAM);
    expect(wikiStore.navOf(owner, TEAM).pagePath).toBe('pages/a.md');
    expect(wikiStore.navOf(owner, 'local').pagePath).toBeNull();
    expect(wikiCrumbs(owner, TEAM).length).toBeGreaterThan(1);
    expect(wikiCrumbs(owner, 'local').length).toBe(1);
  });

  it('wiki_changed 事件按来源刷新各自已加载分区', async () => {
    h.setResponder((method) => {
      if (method === 'wiki.tree') return { pages: [] };
      return {};
    });
    await wikiStore.load(owner, true, 'local');
    await wikiStore.load(owner, true, TEAM);
    wikiStore.start('local');
    wikiStore.start(TEAM);

    for (const handler of h.teamHandlers[`${TEAM}:wiki_changed`] ?? []) {
      handler({ owner });
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(h.teamCalls.filter((c) => c.method === 'wiki.tree').length).toBe(2);
    expect(h.coreCalls.filter((c) => c.method === 'wiki.tree').length).toBe(1);

    for (const handler of h.coreHandlers['wiki_changed'] ?? []) handler({ owner });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.coreCalls.filter((c) => c.method === 'wiki.tree').length).toBe(2);
  });
});
