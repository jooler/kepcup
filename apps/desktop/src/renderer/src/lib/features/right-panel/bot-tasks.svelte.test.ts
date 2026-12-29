import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TASKS_LIST_BY_BOT_PAGE_SIZE, type TaskView } from '@kepcup/shared';

/**
 * D116 每 Bot 任务列表 store（docs/design/56 §2）的 keyset 分页：
 * 首页 / 追加 / 去重 / 换 Bot 重置 / 在途响应丢弃 / 刷新回到第一页，以及
 * `task.updated` 推送与分页的合并——RightPanel 的 tab 徽标（另走 activeByBot）
 * 与 BotTasksPanel 共用这一份状态。
 */

const { calls, pages, handlers, teamCalls, teamHandlers, teamPages } = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: Record<string, unknown> }>,
  /** 每次 `tasks.listByBot` 消费一项：响应对象或返回响应的函数（可返回 Promise）。 */
  pages: [] as Array<unknown>,
  handlers: {} as Record<string, (payload: unknown) => void>,
  teamCalls: [] as Array<{ source: string; method: string; payload: Record<string, unknown> }>,
  teamHandlers: {} as Record<string, (payload: unknown) => void>,
  teamPages: [] as Array<unknown>,
}));

vi.mock('$lib/rpc/connections.svelte', () => {
  // 与真实连接一致：get() 读取 servers（$state）并在必要时写 #teamsRevision。
  const servers = $state<Array<{ serverHash: string }>>([]);
  return {
    __servers: servers,
    connections: {
      get: (source: string) => {
        // 读取 servers，令调用方 effect 若未隔离该读取就会订阅到 servers 变化。
        void servers.length;
        return {
          call: async (method: string, payload: Record<string, unknown> = {}) => {
            teamCalls.push({ source, method, payload });
            if (method !== 'tasks.listByBot') return {};
            const next = teamPages.shift();
            if (next === undefined) throw new Error(`unexpected ${method}`);
            if (next instanceof Error) throw next;
            return typeof next === 'function' ? (next as () => unknown)() : next;
          },
          callTeam: async () => ({}),
          onEvent: (event: string, handler: (payload: unknown) => void) => {
            teamHandlers[`${source}:${event}`] = handler;
            return () => undefined;
          },
          onConnected: () => () => undefined,
        };
      },
    },
  };
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers[event] = handler;
      return () => undefined;
    },
    call: async (method: string, payload: Record<string, unknown> = {}) => {
      calls.push({ method, payload });
      if (method !== 'tasks.listByBot') return {};
      const next = pages.shift();
      if (next === undefined) throw new Error(`unexpected ${method}`);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? (next as () => unknown)() : next;
    },
  },
}));

const { botTasks } = await import('./bot-tasks.svelte');
const { __servers: connectionServers } =
  (await import('$lib/rpc/connections.svelte')) as unknown as {
    __servers: Array<{ serverHash: string }>;
  };

const CURSOR_2 = { createdAt: 2, taskId: 'task_2' };

function taskView(taskId: string, overrides: Partial<TaskView> = {}): TaskView {
  return {
    taskId,
    botId: 'bot_1',
    conversationId: 'conv_1',
    title: `任务 ${taskId}`,
    state: 'running',
    status: 'running',
    background: false,
    writes: false,
    writeDomains: null,
    claims: [],
    cwdKind: 'workspace',
    queueReason: null,
    awaitingInput: false,
    questionMessageId: null,
    createdAt: 1,
    startedAt: 2,
    endedAt: null,
    error: null,
    cancelReason: null,
    injects: [],
    lastProgress: null,
    changes: null,
    setup: null,
    continuesTaskId: null,
    continuedByTaskId: null,
    capabilities: [],
    ...overrides,
  };
}

/** 一页响应（`tasks.listByBot`）。 */
function page(
  tasks: TaskView[],
  hasMore = false,
  nextCursor: { createdAt: number; taskId: string } | null = null,
) {
  return { tasks, hasMore, nextCursor };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function slice() {
  return botTasks.sliceOf('local');
}

function ids(): string[] {
  return slice().items.map((entry) => entry.taskId);
}

describe('botTasks 分页（D116 每 Bot 任务列表）', () => {
  beforeEach(() => {
    calls.length = 0;
    pages.length = 0;
    teamCalls.length = 0;
    teamPages.length = 0;
    botTasks.reset('local');
    botTasks.reset('team:h1');
  });

  it('first page：共享页大小、无游标，落地 hasMore / nextCursor', async () => {
    pages.push(
      page(
        [taskView('task_3', { createdAt: 3 }), taskView('task_2', { createdAt: 2 })],
        true,
        CURSOR_2,
      ),
    );
    await botTasks.load('bot_1');

    expect(calls).toEqual([
      {
        method: 'tasks.listByBot',
        payload: { botId: 'bot_1', limit: TASKS_LIST_BY_BOT_PAGE_SIZE },
      },
    ]);
    expect(ids()).toEqual(['task_3', 'task_2']);
    expect(slice().hasMore).toBe(true);
    expect(slice().loading).toBe(false);
  });

  it('loadMore：带游标追加下一页，同 taskId 不重复、已更新的行不被旧快照覆盖', async () => {
    pages.push(
      page(
        [taskView('task_3', { createdAt: 3 }), taskView('task_2', { createdAt: 2 })],
        true,
        CURSOR_2,
      ),
    );
    await botTasks.load('bot_1');
    // 已加载行先被推送更新成终态，随后到达的旧页快照里它仍是 running。
    handlers['task.updated']?.({ task: taskView('task_2', { state: 'completed', createdAt: 2 }) });

    pages.push(
      page(
        [taskView('task_2', { createdAt: 2 }), taskView('task_1', { createdAt: 1 })],
        false,
        null,
      ),
    );
    await botTasks.loadMore();

    expect(calls[1]!.payload).toEqual({
      botId: 'bot_1',
      limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
      cursor: CURSOR_2,
    });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);
    expect(slice().items[1]!.state).toBe('completed');
    expect(slice().hasMore).toBe(false);
    expect(slice().loadingMore).toBe(false);

    // 没有更多：再触底不发请求。
    await botTasks.loadMore();
    expect(calls).toHaveLength(2);
  });

  it('loadMore：首页在途 / 无游标 / loadingMore 时都不重复发请求', async () => {
    const first = deferred<unknown>();
    pages.push(() => first.promise);
    const loading = botTasks.load('bot_1');
    await botTasks.loadMore(); // 首页还在途：直接忽略
    expect(calls).toHaveLength(1);

    first.resolve(
      page([taskView('task_1', { createdAt: 1 })], true, { createdAt: 1, taskId: 'task_1' }),
    );
    await loading;

    const more = deferred<unknown>();
    pages.push(() => more.promise);
    const appending = botTasks.loadMore();
    await botTasks.loadMore(); // 已有在途的追加：忽略
    expect(calls).toHaveLength(2);
    more.resolve(page([], false, null));
    await appending;
  });

  it('换 Bot：列表与游标重置，在途的 loadMore 响应丢弃', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    const stale = deferred<unknown>();
    pages.push(() => stale.promise);
    const appending = botTasks.loadMore();

    pages.push(page([taskView('task_x', { botId: 'bot_2', createdAt: 9 })], false, null));
    await botTasks.load('bot_2');

    // 旧 Bot 的第二页晚到：不能续进新列表。
    stale.resolve(
      page([taskView('task_1', { botId: 'bot_1', createdAt: 1 })], true, {
        createdAt: 1,
        taskId: 'task_1',
      }),
    );
    await appending;

    expect(slice().botId).toBe('bot_2');
    expect(ids()).toEqual(['task_x']);
    expect(slice().hasMore).toBe(false);
    expect(slice().loadingMore).toBe(false);
  });

  it('刷新回到第一页：深页丢弃，拉取期间推送的新任务保留', async () => {
    pages.push(
      page(
        [taskView('task_3', { createdAt: 3 }), taskView('task_2', { createdAt: 2 })],
        true,
        CURSOR_2,
      ),
    );
    await botTasks.load('bot_1');
    pages.push(page([taskView('task_1', { createdAt: 1 })], false, null));
    await botTasks.loadMore();
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);

    const refresh = deferred<unknown>();
    pages.push(() => refresh.promise);
    const reloading = botTasks.load('bot_1');
    // 推送行用真实时钟（与 store 的请求开始时刻同一时间轴）：应保留。
    handlers['task.updated']?.({ task: taskView('task_4', { createdAt: Date.now() }) });
    refresh.resolve(
      page(
        [taskView('task_3', { createdAt: 3 }), taskView('task_2', { createdAt: 2 })],
        true,
        CURSOR_2,
      ),
    );
    await reloading;

    // task_1 属于旧深页：刷新后回到第一页即不再显示（继续滚动会重新拉取并去重）。
    expect(ids()).toEqual(['task_4', 'task_3', 'task_2']);
    expect(slice().hasMore).toBe(true);
  });

  it('刷新与在途 loadMore 交错：旧追加作废，loadingMore 不会卡住', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    const stale = deferred<unknown>();
    pages.push(() => stale.promise);
    const appending = botTasks.loadMore();
    expect(slice().loadingMore).toBe(true);

    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');
    // 旧追加晚到：丢弃，而且 loadingMore 必须在刷新时复位（否则面板永久卡在加载中）。
    stale.resolve(page([taskView('task_1', { createdAt: 1 })], false, null));
    await appending;

    expect(slice().loadingMore).toBe(false);
    expect(slice().loadMoreFailed).toBe(false);
    expect(ids()).toEqual(['task_2']);
  });

  it('首页返回空页时，拉取期间推送的新任务保留', async () => {
    const loading = deferred<unknown>();
    pages.push(() => loading.promise);
    const reloading = botTasks.load('bot_1');
    handlers['task.updated']?.({ task: taskView('task_new', { createdAt: Date.now() }) });
    loading.resolve(page([], false, null));
    await reloading;

    expect(ids()).toEqual(['task_new']);
    expect(slice().hasMore).toBe(false);
  });

  it('刷新失败：保留旧的 hasMore / 游标，后续滚动仍能翻页', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    pages.push(new Error('offline'));
    await botTasks.load('bot_1');
    expect(slice().hasMore).toBe(true);

    pages.push(page([taskView('task_1', { createdAt: 1 })], false, null));
    await botTasks.loadMore();
    expect(calls[2]!.payload).toEqual({
      botId: 'bot_1',
      limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
      cursor: CURSOR_2,
    });
    expect(ids()).toEqual(['task_2', 'task_1']);
  });

  it('追加失败：置 loadMoreFailed 暂停自动重试，清标记后重试同一页', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    pages.push(new Error('offline'));
    await botTasks.loadMore();
    expect(slice().loadMoreFailed).toBe(true);
    expect(slice().loadingMore).toBe(false);
    expect(ids()).toEqual(['task_2']);

    botTasks.clearLoadMoreFailure();
    expect(slice().loadMoreFailed).toBe(false);

    pages.push(page([taskView('task_1', { createdAt: 1 })], false, null));
    await botTasks.loadMore();
    expect(calls[2]!.payload['cursor']).toEqual(CURSOR_2);
    expect(ids()).toEqual(['task_2', 'task_1']);
  });

  it('整页被过滤成空页（团队端成员可见性）时仍按 hasMore 继续翻页', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    // 团队端输出过滤后本页为空但 hasMore=true：客户端不能停，要接着拿下一页。
    pages.push(page([], true, { createdAt: 1, taskId: 'task_1' }));
    await botTasks.loadMore();
    expect(ids()).toEqual(['task_2']);
    expect(slice().hasMore).toBe(true);

    pages.push(page([taskView('task_0', { createdAt: 0 })], false, null));
    await botTasks.loadMore();
    expect(ids()).toEqual(['task_2', 'task_0']);
    expect(slice().hasMore).toBe(false);
  });

  it('团队来源：按 source 分区路由（调用与 task.updated 都走该来源连接，不污染本机）', async () => {
    pages.push(page([taskView('task_l', { createdAt: 1 })], false, null));
    await botTasks.load('bot_1');
    expect(ids()).toEqual(['task_l']);

    teamPages.push(page([taskView('task_t', { botId: 'bot_1', createdAt: 5 })], false, null));
    await botTasks.load('bot_1', 'team:h1');
    expect(teamCalls).toEqual([
      {
        source: 'team:h1',
        method: 'tasks.listByBot',
        payload: { botId: 'bot_1', limit: TASKS_LIST_BY_BOT_PAGE_SIZE },
      },
    ]);
    // 同一个 botId 在团队来源有自己的切片，本机切片不被覆盖。
    expect(botTasks.sliceOf('team:h1').items.map((entry) => entry.taskId)).toEqual(['task_t']);
    expect(ids()).toEqual(['task_l']);

    // 团队来源的 task.updated 只投到团队切片。
    teamHandlers['team:h1:task.updated']?.({ task: taskView('task_t2', { createdAt: 6 }) });
    expect(botTasks.sliceOf('team:h1').items.map((entry) => entry.taskId)).toEqual([
      'task_t2',
      'task_t',
    ]);
    expect(ids()).toEqual(['task_l']);
  });

  it('task.updated：当前 Bot 的已有行原位替换、新行按 createdAt 归位，其它 Bot 忽略', async () => {
    pages.push(
      page(
        [taskView('task_3', { createdAt: 3 }), taskView('task_1', { createdAt: 1 })],
        false,
        null,
      ),
    );
    await botTasks.load('bot_1');

    handlers['task.updated']?.({ task: taskView('task_1', { state: 'completed', createdAt: 1 }) });
    expect(ids()).toEqual(['task_3', 'task_1']);
    expect(slice().items[1]!.state).toBe('completed');

    // 排队较久的任务开跑（createdAt 在中间）：按时间归位，不伪装成最新。
    handlers['task.updated']?.({ task: taskView('task_2', { createdAt: 2 }) });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);

    handlers['task.updated']?.({ task: taskView('task_other', { botId: 'bot_9', createdAt: 9 }) });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);
  });
});

describe('botTasks 在 $effect 内直接调用：store 级 untrack 防止读写 slices 成环', () => {
  async function settle(ms = 80): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      flushSync();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  beforeEach(() => {
    calls.length = 0;
    pages.length = 0;
    teamCalls.length = 0;
    teamPages.length = 0;
    botTasks.reset('local');
    botTasks.reset('team:h1');
  });

  it('load：effect 内直接调用只发一次请求，effect 不因 slices 读写重跑', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], false, null));
    let runs = 0;
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          runs += 1;
          void botTasks.load('bot_1', 'local');
        });
      });
      await settle();
    } finally {
      stop?.();
    }
    expect(calls).toHaveLength(1);
    expect(runs).toBe(1);
    expect(ids()).toEqual(['task_2']);
    expect(slice().loading).toBe(false);
  });

  it('loadMore：effect 内直接调用追加一页，effect 不因 slices 读写重跑', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    pages.push(page([taskView('task_1', { createdAt: 1 })], false, null));
    let runs = 0;
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          runs += 1;
          void botTasks.loadMore('local');
        });
      });
      await settle();
    } finally {
      stop?.();
    }
    expect(calls).toHaveLength(2);
    expect(runs).toBe(1);
    expect(ids()).toEqual(['task_2', 'task_1']);
  });

  it('load：团队来源首次加载不把 connections.servers 注册为 effect 依赖', async () => {
    // 用全新来源（start() 还未订阅过），确保 start → onSourceEvent → connections.get 真的执行。
    teamPages.push(page([taskView('task_t', { botId: 'bot_1', createdAt: 1 })], false, null));
    const before = connectionServers.length;
    let runs = 0;
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          runs += 1;
          void botTasks.load('bot_1', 'team:h2');
        });
      });
      await settle();
      expect(runs).toBe(1);
      expect(teamCalls).toHaveLength(1);
      expect(botTasks.sliceOf('team:h2').items.map((entry) => entry.taskId)).toEqual(['task_t']);

      // 服务器清单变化不应让调用方 effect 重跑（P3-1 回归：start 必须在 untrack 内）。
      connectionServers.push({ serverHash: 'h2' });
      flushSync();
      await settle();
      expect(runs).toBe(1);
      expect(teamCalls).toHaveLength(1);
    } finally {
      connectionServers.splice(before);
      stop?.();
      botTasks.reset('team:h2');
    }
  });
});
