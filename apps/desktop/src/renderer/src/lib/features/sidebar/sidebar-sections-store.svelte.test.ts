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
    hiddenEntries: {},
    pinned: {},
    leaders: { sec_a: 'bot_a' },
    connectItems: [],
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

  it('setBotLeader 走 sidebar.setBotLeader RPC，返回 replacedBotId 与 layout 并更新 layout', async () => {
    mocks.responses.push({ layout: layout({ leaders: {} }) });
    const store = new SidebarSectionsStore();
    await store.start();

    const nextLayout = layout({ leaders: { sec_a: 'bot_b' } });
    mocks.responses.push({
      layout: nextLayout,
      replacedBotId: 'bot_a',
    });
    const result = await store.setBotLeader('bot_b', true);
    expect(mocks.calls.at(-1)).toEqual(['sidebar.setBotLeader', { botId: 'bot_b', enabled: true }]);
    expect(result).toEqual({ replacedBotId: 'bot_a', layout: nextLayout });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_b' });
  });

  it('setBotLeader 与本地写入共用串行队列，在途期间忽略广播', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    let resolveAssign!: (value: unknown) => void;
    mocks.responses.push(
      new Promise((resolve) => {
        resolveAssign = resolve;
      }),
    );
    const nextLayout = layout({ leaders: { sec_a: 'bot_b' } });
    mocks.responses.push({ layout: nextLayout });
    store.assign('conv_a', 'sec_a');
    const pendingLeader = store.setBotLeader('bot_b', true);
    await flush();
    // 前一个写入还没返回，setBotLeader 不得提前发出。
    expect(mocks.calls.map((call) => call[0])).toEqual(['sidebar.get', 'sidebar.assign']);
    mocks.handlers.get('sidebar.changed')!({
      layout: layout({ leaders: { sec_a: 'bot_stale' } }),
    });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_a' });

    resolveAssign({ layout: layout({ leaders: { sec_a: 'bot_a' } }) });
    const result = await pendingLeader;
    expect(mocks.calls.map((call) => call[0])).toEqual([
      'sidebar.get',
      'sidebar.assign',
      'sidebar.setBotLeader',
    ]);
    expect(result.layout).toEqual(nextLayout);
    expect(store.state.leaders).toEqual({ sec_a: 'bot_b' });

    // 队列清空后广播恢复生效。
    mocks.handlers.get('sidebar.changed')!({
      layout: layout({ leaders: { sec_a: 'bot_event' } }),
    });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_event' });
  });

  it('只有 setBotLeader 在途时也计入 #pending，并忽略 sidebar.changed 广播', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    let resolveLeader!: (value: unknown) => void;
    mocks.responses.push(
      new Promise((resolve) => {
        resolveLeader = resolve;
      }),
    );
    const pending = store.setBotLeader('bot_b', true);
    await flush();
    mocks.handlers.get('sidebar.changed')!({
      layout: layout({ leaders: { sec_a: 'bot_stale' } }),
    });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_a' });

    resolveLeader({ layout: layout({ leaders: { sec_a: 'bot_b' } }) });
    await pending;
    expect(store.state.leaders).toEqual({ sec_a: 'bot_b' });
  });

  it('连续两次 setBotLeader 排队时，第二次的 layout 也应用到状态', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    mocks.responses.push(
      { layout: layout({ leaders: { sec_a: 'bot_b' } }) },
      { layout: layout({ leaders: { sec_a: 'bot_c' } }) },
    );
    const first = store.setBotLeader('bot_b', true);
    const second = store.setBotLeader('bot_c', true);
    await Promise.all([first, second]);
    expect(store.state.leaders).toEqual({ sec_a: 'bot_c' });
  });

  it('setBotLeader 失败时重读 layout、递减在途计数并向上抛错', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    mocks.responses.push(Object.assign(new Error('group drift'), { code: 'INVALID_INPUT' }));
    mocks.responses.push({ layout: layout({ leaders: { sec_a: 'bot_b' } }) });
    await expect(store.setBotLeader('bot_b', true)).rejects.toThrow('group drift');
    expect(mocks.calls.map((call) => call[0])).toEqual([
      'sidebar.get',
      'sidebar.setBotLeader',
      'sidebar.get',
    ]);
    expect(store.state.leaders).toEqual({ sec_a: 'bot_b' });

    mocks.handlers.get('sidebar.changed')!({
      layout: layout({ leaders: { sec_a: 'bot_event' } }),
    });
    expect(store.state.leaders).toEqual({ sec_a: 'bot_event' });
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

  it('sidebar.get 返回缺 leaders 的旧 layout 时归一为 leaders: {}，不崩', async () => {
    const legacyLayout = {
      sections: [{ id: 'sec_a', name: '研发' }],
      order: ['sec_a', 'unassigned'],
      assignments: { conv_a: 'sec_a' },
      collapsed: {},
      pinned: {},
    };
    mocks.responses.push({ layout: legacyLayout });
    const store = new SidebarSectionsStore();
    await store.start();
    expect(store.state.leaders).toEqual({});
    expect(store.state.sections).toEqual([{ id: 'sec_a', name: '研发' }]);
    expect(store.state.assignments).toEqual({ conv_a: 'sec_a' });
  });

  it('sidebar.changed / 写入响应 / setBotLeader 缺 leaders 时都归一，不崩', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    const legacyLayout = {
      sections: [{ id: 'sec_a', name: '研发' }],
      order: ['sec_a', 'unassigned'],
      assignments: {},
      collapsed: {},
      pinned: {},
    };
    // 广播缺 leaders
    mocks.handlers.get('sidebar.changed')!({ layout: legacyLayout });
    expect(store.state.leaders).toEqual({});

    // 写入响应缺 leaders（sidebar.assign）
    mocks.responses.push({ layout: legacyLayout });
    store.assign('conv_a', 'sec_a');
    await flush();
    expect(store.state.leaders).toEqual({});

    // setBotLeader 响应缺 leaders
    mocks.responses.push({ layout: legacyLayout });
    const result = await store.setBotLeader('bot_a', false);
    expect(result.layout.leaders).toEqual({});
    expect(store.state.leaders).toEqual({});
  });

  it('assignConnect 走 sidebar.connect.assign 并乐观更新映射 / 展开目标', async () => {
    mocks.responses.push({
      layout: layout({
        collapsed: { sec_a: true },
        hiddenEntries: { sec_a: ['c_im'] },
        connectItems: [
          {
            conversationId: 'c_im',
            sectionId: 'unassigned',
            itemKind: 'human',
            title: '张三',
            lastPreview: null,
            unreadCount: 0,
            lastActiveAt: null,
          },
        ],
      }),
    });
    const store = new SidebarSectionsStore();
    await store.start();

    const nextLayout = layout({
      collapsed: {},
      connectItems: [
        {
          conversationId: 'c_im',
          sectionId: 'sec_a',
          itemKind: 'human',
          title: '张三',
          lastPreview: null,
          unreadCount: 0,
          lastActiveAt: null,
        },
      ],
    });
    mocks.responses.push({ layout: nextLayout });
    store.assignConnect('c_im', 'sec_a');
    // 乐观：立即换组并展开目标分组（折叠标记 + 隐藏集合一起清）
    expect(store.state.connectItems[0]?.sectionId).toBe('sec_a');
    expect(store.state.collapsed.sec_a).toBeUndefined();
    expect(store.state.hiddenEntries.sec_a).toBeUndefined();
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.connect.assign',
      { conversationId: 'c_im', sectionId: 'sec_a' },
    ]);
    expect(store.state.connectItems[0]?.sectionId).toBe('sec_a');

    // null = 移回未指定
    mocks.responses.push({
      layout: layout({
        connectItems: [{ ...nextLayout.connectItems[0]!, sectionId: 'unassigned' }],
      }),
    });
    store.assignConnect('c_im', null);
    expect(store.state.connectItems[0]?.sectionId).toBe('unassigned');
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.connect.assign',
      { conversationId: 'c_im', sectionId: null },
    ]);
  });

  it('createAndAssignConnect 串行创建分组再写入映射，同签名同步去重且失败可重试', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    mocks.responses.push(
      { layout: layout({ sections: [{ id: 'ssc_im', name: '朋友' }] }) },
      {
        layout: layout({
          sections: [{ id: 'ssc_im', name: '朋友' }],
          connectItems: [
            {
              conversationId: 'c_im',
              sectionId: 'ssc_im',
              itemKind: 'human',
              title: null,
              lastPreview: null,
              unreadCount: 0,
              lastActiveAt: null,
            },
          ],
        }),
      },
    );
    const id = store.createAndAssignConnect('朋友', 'c_im');
    expect(id).not.toBeNull();
    await flush();
    expect(mocks.calls.slice(-2)).toEqual([
      ['sidebar.sections.create', { id, name: '朋友' }],
      ['sidebar.connect.assign', { conversationId: 'c_im', sectionId: id }],
    ]);

    const items = [{ conversationId: 'c_im', itemKind: 'human', title: 't' }];
    mocks.responses.push({
      layout: layout({
        connectItems: [
          {
            conversationId: 'c_im',
            sectionId: 'unassigned',
            itemKind: 'human',
            title: 't',
            lastPreview: null,
            unreadCount: 0,
            lastActiveAt: null,
          },
        ],
      }),
    });
    store.syncConnect(items);
    await flush();
    expect(mocks.calls.at(-1)).toEqual(['sidebar.connect.sync', { items }]);
    const before = mocks.calls.length;
    store.syncConnect(items);
    await flush();
    expect(mocks.calls.length).toBe(before);

    // 失败后同一份载荷可再发
    mocks.responses.push(new Error('offline'));
    store.syncConnect([{ conversationId: 'c_im2', itemKind: 'official' }]);
    await flush();
    mocks.responses.push({ layout: layout() });
    store.syncConnect([{ conversationId: 'c_im2', itemKind: 'official' }]);
    await flush();
    expect(mocks.calls.at(-1)?.[0]).toBe('sidebar.connect.sync');
  });

  it('syncConnect 与 assignConnect 交错：写入串行，迟到的 sync 响应不回退乐观分组', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    const connectItem = (sectionId: string) => ({
      conversationId: 'c_im',
      sectionId,
      itemKind: 'human' as const,
      title: '张三',
      lastPreview: null,
      unreadCount: 0,
      lastActiveAt: null,
    });
    const items = [{ conversationId: 'c_im', itemKind: 'human', title: '张三' }];
    let resolveSync!: (value: unknown) => void;
    mocks.responses.push(
      new Promise((resolve) => {
        resolveSync = resolve;
      }),
    );
    store.syncConnect(items);
    // sync 在途时移动 Connect 会话到分组：立即乐观更新，写入排在 sync 之后。
    mocks.responses.push({ layout: layout({ connectItems: [connectItem('sec_a')] }) });
    store.assignConnect('c_im', 'sec_a');
    expect(store.state.connectItems[0]?.sectionId).toBe('sec_a');
    await flush();
    // sync 在途时 assign 排队等待，不被并发穿插。
    expect(mocks.calls.map((call) => call[0])).toEqual(['sidebar.get', 'sidebar.connect.sync']);

    // sync 的旧响应（仍在未指定）不得把乐观归属回退；随后才轮到 assign。
    resolveSync({ layout: layout({ connectItems: [connectItem('unassigned')] }) });
    await flush();
    await flush();
    expect(mocks.calls.map((call) => call[0])).toEqual([
      'sidebar.get',
      'sidebar.connect.sync',
      'sidebar.connect.assign',
    ]);
    expect(store.state.connectItems[0]?.sectionId).toBe('sec_a');
  });

  it('toggle 按条折叠：提交 hidden 列表；再点展开提交空 hidden；无隐藏条目时不写', async () => {
    mocks.responses.push({ layout: layout() });
    const store = new SidebarSectionsStore();
    await store.start();

    // 没有可隐藏条目（hideIds 为空）→ 不进入折叠，不发写入
    const before = mocks.calls.length;
    store.toggle('sec_a', []);
    await flush();
    expect(mocks.calls.length).toBe(before);
    expect(store.state.collapsed.sec_a).toBeUndefined();

    mocks.responses.push({
      layout: layout({ collapsed: { sec_a: true }, hiddenEntries: { sec_a: ['conv_b'] } }),
    });
    store.toggle('sec_a', ['conv_b']);
    expect(store.state.collapsed.sec_a).toBe(true);
    expect(store.state.hiddenEntries.sec_a).toEqual(['conv_b']);
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.sections.collapse',
      { id: 'sec_a', collapsed: true, hidden: ['conv_b'] },
    ]);

    mocks.responses.push({ layout: layout() });
    store.toggle('sec_a', ['conv_b']);
    expect(store.state.collapsed.sec_a).toBeUndefined();
    expect(store.state.hiddenEntries.sec_a).toBeUndefined();
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.sections.collapse',
      { id: 'sec_a', collapsed: false, hidden: [] },
    ]);
  });

  it('reveal 从隐藏集合移除条目；集合清空后同时结束折叠；无变化不发写入', async () => {
    mocks.responses.push({
      layout: layout({
        collapsed: { sec_a: true },
        hiddenEntries: { sec_a: ['conv_b', 'conv_c'] },
      }),
    });
    const store = new SidebarSectionsStore();
    await store.start();

    // 不在隐藏集合里的 id：乐观状态不变、不发写入
    const before = mocks.calls.length;
    store.reveal('sec_a', ['conv_x']);
    await flush();
    expect(mocks.calls.length).toBe(before);

    mocks.responses.push({
      layout: layout({ collapsed: { sec_a: true }, hiddenEntries: { sec_a: ['conv_c'] } }),
    });
    store.reveal('sec_a', ['conv_b']);
    expect(store.state.hiddenEntries.sec_a).toEqual(['conv_c']);
    expect(store.state.collapsed.sec_a).toBe(true);
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.sections.collapse',
      { id: 'sec_a', collapsed: true, hidden: ['conv_c'] },
    ]);

    mocks.responses.push({ layout: layout() });
    store.reveal('sec_a', ['conv_c']);
    expect(store.state.hiddenEntries.sec_a).toBeUndefined();
    expect(store.state.collapsed.sec_a).toBeUndefined();
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.sections.collapse',
      { id: 'sec_a', collapsed: false, hidden: [] },
    ]);
  });

  it('toggle 按 presentIds 交集判折叠：陈旧隐藏 id 不算折叠，点击直接折叠并清掉陈旧 id', async () => {
    mocks.responses.push({
      layout: layout({ collapsed: { sec_a: true }, hiddenEntries: { sec_a: ['ghost'] } }),
    });
    const store = new SidebarSectionsStore();
    await store.start();
    // ghost 不在组内（presentIds 只有 conv_a）：界面是展开态 → 点击应按折叠处理（一次点击生效）
    mocks.responses.push({
      layout: layout({ collapsed: { sec_a: true }, hiddenEntries: { sec_a: ['conv_a'] } }),
    });
    store.toggle('sec_a', ['conv_a'], ['conv_a']);
    expect(store.state.hiddenEntries.sec_a).toEqual(['conv_a']);
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.sections.collapse',
      { id: 'sec_a', collapsed: true, hidden: ['conv_a'] },
    ]);
  });

  it('toggle：只有陈旧隐藏 id 且没有可隐藏条目时，点击顺手把陈旧 id 清掉', async () => {
    mocks.responses.push({
      layout: layout({ collapsed: { sec_a: true }, hiddenEntries: { sec_a: ['ghost'] } }),
    });
    const store = new SidebarSectionsStore();
    await store.start();
    mocks.responses.push({ layout: layout() });
    store.toggle('sec_a', [], ['conv_a']);
    expect(store.state.hiddenEntries.sec_a).toBeUndefined();
    expect(store.state.collapsed.sec_a).toBeUndefined();
    await flush();
    expect(mocks.calls.at(-1)).toEqual([
      'sidebar.sections.collapse',
      { id: 'sec_a', collapsed: false, hidden: [] },
    ]);
  });
});
