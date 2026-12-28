import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarLayout } from '@kepcup/shared';

/**
 * 左栏分组 store 与 core 的联动：`sidebar.changed` 广播刷新（含内部清理导致的
 * 负责人变化）、`sidebar.setBotLeader` 写入后就地更新 layout，以及本地写入在途时
 * 不被旧广播回退。
 */
const mocks = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const responses: Array<unknown | Promise<unknown>> = [];
  const core = {
    onEvent(event: string, handler: (payload: unknown) => void) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    async call(...args: unknown[]) {
      calls.push(args);
      const next = responses.shift();
      if (next instanceof Promise) return await next;
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { core, calls, handlers, responses };
});

vi.mock('$lib/rpc/client.svelte', () => ({ core: mocks.core }));

const { SidebarSectionsStore } = await import('./sidebar-sections.svelte');

function layout(overrides: Partial<SidebarLayout> = {}): SidebarLayout {
  return {
    sections: [{ id: 'sec_a', name: '研发' }],
    order: ['sec_a', 'unassigned'],
    assignments: { conv_a: 'sec_a' },
    collapsed: {},
    pinned: {},
    leaders: { sec_a: 'bot_a' },
    ...overrides,
  };
}

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.handlers.clear();
  mocks.responses.length = 0;
});

describe('SidebarSectionsStore', () => {
  it('start 订阅 sidebar.changed，广播的完整 layout 直接替换本地状态', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();
    expect(mocks.handlers.has('sidebar.changed')).toBe(true);
    expect(store.state.leaders).toEqual({ sec_a: 'bot_a' });

    mocks.handlers.get('sidebar.changed')!({
      layout: layout({ leaders: {}, assignments: {} }),
    });
    expect(store.state.leaders).toEqual({});
    expect(store.state.assignments).toEqual({});
  });

  it('setBotLeader 走 sidebar.setBotLeader RPC，返回 replacedBotId 并更新 layout', async () => {
    mocks.responses.push({ layout: layout({ leaders: {} }) });
    const store = new SidebarSectionsStore();
    await store.start();

    mocks.responses.push({
      layout: layout({ leaders: { sec_a: 'bot_b' } }),
      replacedBotId: 'bot_a',
    });
    const result = await store.setBotLeader('bot_b', true);
    expect(mocks.calls.at(-1)).toEqual(['sidebar.setBotLeader', { botId: 'bot_b', enabled: true }]);
    expect(result).toEqual({ replacedBotId: 'bot_a' });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_b' });
  });

  it('本地写入在途时忽略广播；写入完成后的广播恢复生效', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    let resolveWrite!: (value: unknown) => void;
    mocks.responses.push(
      new Promise((resolve) => {
        resolveWrite = resolve;
      }),
    );
    store.assign('conv_a', 'sec_a');
    // 写入尚未返回：广播的旧投影不得把状态回退。
    mocks.handlers.get('sidebar.changed')!({
      layout: layout({ leaders: { sec_a: 'bot_stale' } }),
    });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_a' });

    resolveWrite({ layout: layout({ leaders: { sec_a: 'bot_written' } }) });
    await flush();
    expect(store.state.leaders).toEqual({ sec_a: 'bot_written' });

    mocks.handlers.get('sidebar.changed')!({
      layout: layout({ leaders: { sec_a: 'bot_event' } }),
    });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_event' });
  });
});
