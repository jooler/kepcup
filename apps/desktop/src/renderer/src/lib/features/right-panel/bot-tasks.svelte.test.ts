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
  doneCount?: number,
) {
  return {
    tasks,
    hasMore,
    nextCursor,
    ...(doneCount === undefined ? {} : { doneCount }),
  };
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
        payload: { botId: 'bot_1', limit: TASKS_LIST_BY_BOT_PAGE_SIZE, scope: 'active' },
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
    // 已加载行先被推送更新（仍是进行中），随后到达的旧页快照不覆盖它。
    handlers['task.updated']?.({
      task: taskView('task_2', { title: '推送的新标题', createdAt: 2 }),
    });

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
      scope: 'active',
    });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);
    expect(slice().items[1]!.title).toBe('推送的新标题');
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
      scope: 'active',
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
        payload: { botId: 'bot_1', limit: TASKS_LIST_BY_BOT_PAGE_SIZE, scope: 'active' },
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

    handlers['task.updated']?.({ task: taskView('task_1', { title: '更新了进度', createdAt: 1 }) });
    expect(ids()).toEqual(['task_3', 'task_1']);
    expect(slice().items[1]!.title).toBe('更新了进度');

    // 排队较久的任务开跑（createdAt 在中间）：按时间归位，不伪装成最新。
    handlers['task.updated']?.({ task: taskView('task_2', { createdAt: 2 }) });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);

    handlers['task.updated']?.({ task: taskView('task_other', { botId: 'bot_9', createdAt: 9 }) });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);
  });

  it('轻量总数：主列表只请求 scope=active，doneCount 来自响应，不预取已完成条目', async () => {
    pages.push(page([], false, null, 7));
    await botTasks.load('bot_1');

    expect(calls).toEqual([
      {
        method: 'tasks.listByBot',
        payload: { botId: 'bot_1', limit: TASKS_LIST_BY_BOT_PAGE_SIZE, scope: 'active' },
      },
    ]);
    expect(ids()).toEqual([]);
    expect(slice().doneCount).toBe(7);
    expect(slice().doneLoaded).toBe(false);
    expect(slice().doneItems).toEqual([]);
    // 根层挂载只发这一次请求，不会预取已完成列表。
    expect(calls).toHaveLength(1);
  });

  it('已完成二级页：loadDone 才以 scope=done 拉第一页，loadMoreDone 触底分页，总数保持服务端值', async () => {
    pages.push(page([], false, null, 3));
    await botTasks.load('bot_1');
    expect(slice().doneLoaded).toBe(false);

    const cursor = { createdAt: 2, taskId: 'done_2' };
    pages.push(
      page(
        [
          taskView('done_3', { state: 'completed', createdAt: 3 }),
          taskView('done_2', { state: 'completed', createdAt: 2 }),
        ],
        true,
        cursor,
        3,
      ),
    );
    await botTasks.loadDone();
    expect(calls[1]!.payload).toEqual({
      botId: 'bot_1',
      limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
      scope: 'done',
    });
    expect(slice().doneLoaded).toBe(true);
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual(['done_3', 'done_2']);
    expect(slice().doneHasMore).toBe(true);
    expect(slice().doneCount).toBe(3);

    // 已加载后重复 loadDone 不重复请求。
    await botTasks.loadDone();
    expect(calls).toHaveLength(2);

    pages.push(page([taskView('done_1', { state: 'failed', createdAt: 1 })], false, null, 3));
    await botTasks.loadMoreDone();
    expect(calls[2]!.payload).toEqual({
      botId: 'bot_1',
      limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
      cursor,
      scope: 'done',
    });
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual(['done_3', 'done_2', 'done_1']);
    expect(slice().doneHasMore).toBe(false);
    expect(slice().doneCount).toBe(3);

    // 没有更多：再触底不发请求。
    await botTasks.loadMoreDone();
    expect(calls).toHaveLength(3);
  });

  it('状态变化刷新总数：进行中→终态总数 +1 并移出主列表；重试回进行中扣减；已加载二级列表同步', async () => {
    pages.push(page([taskView('active_1', { createdAt: 5 })], false, null, 2));
    await botTasks.load('bot_1');
    pages.push(
      page(
        [
          taskView('done_2', { state: 'completed', createdAt: 2 }),
          taskView('done_1', { state: 'cancelled', createdAt: 1 }),
        ],
        false,
        null,
        2,
      ),
    );
    await botTasks.loadDone();
    expect(slice().doneCount).toBe(2);

    // 进行中 → 完成：主列表移除、总数 +1、已加载的已完成列表插入。
    handlers['task.updated']?.({
      task: taskView('active_1', { state: 'completed', createdAt: 5 }),
    });
    expect(ids()).toEqual([]);
    expect(slice().doneCount).toBe(3);
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual([
      'active_1',
      'done_2',
      'done_1',
    ]);

    // 新建任务（进行中）不改总数；随后失败（终态）同样计入。
    handlers['task.updated']?.({ task: taskView('active_2', { state: 'running', createdAt: 6 }) });
    expect(ids()).toEqual(['active_2']);
    expect(slice().doneCount).toBe(3);
    handlers['task.updated']?.({ task: taskView('active_2', { state: 'failed', createdAt: 6 }) });
    expect(ids()).toEqual([]);
    expect(slice().doneCount).toBe(4);

    // 终态任务重新进入进行中（重试）：从已完成列表移出、总数 -1、回到主列表。
    handlers['task.updated']?.({ task: taskView('done_1', { state: 'running', createdAt: 1 }) });
    expect(ids()).toEqual(['done_1']);
    expect(slice().doneCount).toBe(3);
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual([
      'active_2',
      'active_1',
      'done_2',
    ]);

    // 未见过终态事件不改总数（快照已含该条）。
    handlers['task.updated']?.({
      task: taskView('unseen_done', { state: 'completed', createdAt: 0 }),
    });
    expect(slice().doneCount).toBe(3);
  });

  it('刷新 / 换 Bot 重置已完成二级列表与总数，在途 loadDone 响应作废', async () => {
    pages.push(page([], false, null, 4));
    await botTasks.load('bot_1');
    pages.push(page([taskView('done_1', { state: 'completed', createdAt: 1 })], false, null, 4));
    await botTasks.loadDone();
    expect(slice().doneLoaded).toBe(true);

    // 刷新：新总数覆盖，二级列表回到未加载（需重新按需拉取）。
    pages.push(page([taskView('active_1', { createdAt: 2 })], false, null, 5));
    await botTasks.load('bot_1');
    expect(slice().doneCount).toBe(5);
    expect(slice().doneLoaded).toBe(false);
    expect(slice().doneItems).toEqual([]);

    // 在途 loadDone 在换 Bot 后落地：丢弃，不污染新 Bot。
    const stale = deferred<unknown>();
    pages.push(() => stale.promise);
    const loadingDone = botTasks.loadDone();
    pages.push(page([taskView('task_b', { botId: 'bot_2', createdAt: 1 })], false, null, 1));
    await botTasks.load('bot_2');
    stale.resolve(
      page(
        [taskView('old_done', { botId: 'bot_1', state: 'completed', createdAt: 1 })],
        false,
        null,
        5,
      ),
    );
    await loadingDone;
    expect(slice().botId).toBe('bot_2');
    expect(slice().doneLoaded).toBe(false);
    expect(slice().doneItems).toEqual([]);
    expect(slice().doneCount).toBe(1);
  });

  it('老 core 降级：响应无 doneCount 时本地分组（终态不混进主列表、进已完成列表并计数）', async () => {
    // 老 core / 未升级的 team-server 忽略 scope（一页混着全部状态）且不返回 doneCount。
    pages.push({
      tasks: [
        taskView('a1', { createdAt: 3 }),
        taskView('d1', { state: 'completed', createdAt: 2 }),
        taskView('a2', { createdAt: 1, state: 'submitted' }),
      ],
      hasMore: true,
      nextCursor: { createdAt: 1, taskId: 'a2' },
    });
    await botTasks.load('bot_1');
    expect(slice().legacy).toBe(true);
    // 主列表只含进行中；终态进本地「已完成」列表并派生总数（不再混进主列表）。
    expect(ids()).toEqual(['a1', 'a2']);
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual(['d1']);
    expect(slice().doneCount).toBe(1);
    expect(slice().doneLoaded).toBe(true);
    expect(slice().doneHasMore).toBe(true);

    // 翻页沿用同一条流（仍按新口径带 scope=active，老 core 会忽略）：终态累积。
    pages.push({
      tasks: [taskView('d2', { state: 'failed', createdAt: 0 })],
      hasMore: false,
      nextCursor: null,
    });
    await botTasks.loadMore();
    expect(ids()).toEqual(['a1', 'a2']);
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual(['d1', 'd2']);
    expect(slice().doneCount).toBe(2);
    expect(slice().hasMore).toBe(false);
    expect(slice().doneHasMore).toBe(false);

    // 降级态下终态事件照常维护：进行中 → 终态移出主列表、进已完成列表、总数 +1。
    handlers['task.updated']?.({ task: taskView('a1', { state: 'completed', createdAt: 3 }) });
    expect(ids()).toEqual(['a2']);
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual(['a1', 'd1', 'd2']);
    expect(slice().doneCount).toBe(3);
  });

  it('老 core 降级：loadDone 不发请求（列表随主流累积），loadMoreDone 沿用主流游标', async () => {
    pages.push({
      tasks: [
        taskView('a1', { createdAt: 3 }),
        taskView('d1', { state: 'completed', createdAt: 2 }),
      ],
      hasMore: true,
      nextCursor: CURSOR_2,
    });
    await botTasks.load('bot_1');
    await botTasks.loadDone();
    expect(calls).toHaveLength(1); // 降级态没有独立的 scope=done 请求

    pages.push({
      tasks: [taskView('d2', { state: 'completed', createdAt: 1 })],
      hasMore: false,
      nextCursor: null,
    });
    await botTasks.loadMoreDone();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.payload).toEqual({
      botId: 'bot_1',
      limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
      cursor: CURSOR_2,
      scope: 'active',
    });
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual(['d1', 'd2']);
    expect(slice().doneCount).toBe(2);
    expect(slice().doneHasMore).toBe(false);
  });

  it('服务端游标没有前进：视为服务端异常，停止自动续拉（不无限翻页）', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');
    expect(slice().hasMore).toBe(true);

    // 返回 hasMore=true 但游标原地不动：这一页不落地，置失败标记停自动续拉。
    pages.push(page([taskView('task_1', { createdAt: 1 })], true, CURSOR_2));
    await botTasks.loadMore();
    expect(slice().loadMoreFailed).toBe(true);
    expect(slice().loadingMore).toBe(false);
    expect(ids()).toEqual(['task_2']);
  });

  it('已完成二级列表：游标没有前进同样停止续拉', async () => {
    pages.push(page([], false, null, 2));
    await botTasks.load('bot_1');
    const cursor = { createdAt: 2, taskId: 'done_2' };
    pages.push(page([taskView('done_2', { state: 'completed', createdAt: 2 })], true, cursor, 2));
    await botTasks.loadDone();
    pages.push(page([taskView('done_1', { state: 'completed', createdAt: 1 })], true, cursor, 2));
    await botTasks.loadMoreDone();
    expect(slice().doneLoadMoreFailed).toBe(true);
    expect(slice().doneItems.map((entry) => entry.taskId)).toEqual(['done_2']);
  });

  it('loadDone 在途期间有终态事件：响应里的旧总数不覆盖本地已修正的值', async () => {
    pages.push(page([taskView('active_1', { createdAt: 5 })], false, null, 2));
    await botTasks.load('bot_1');
    const pending = deferred<unknown>();
    pages.push(() => pending.promise);
    const loadingDone = botTasks.loadDone();

    // 在途期间任务完成：本地总数 2 → 3（epoch 变化）。
    handlers['task.updated']?.({
      task: taskView('active_1', { state: 'completed', createdAt: 5 }),
    });
    expect(slice().doneCount).toBe(3);

    // 响应快照是事件之前的：doneCount 仍是 2 —— 不覆盖本地修正值。
    pending.resolve(
      page([taskView('done_2', { state: 'completed', createdAt: 2 })], false, null, 2),
    );
    await loadingDone;
    expect(slice().doneCount).toBe(3);
    expect(slice().doneItems.map((entry) => entry.taskId)).toContain('done_2');
  });

  it('翻页响应省略 doneCount（只在第一页统计）：沿用首屏总数', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2, 5));
    await botTasks.load('bot_1');
    expect(slice().doneCount).toBe(5);
    // loadMore 响应不带 doneCount（新 core 翻页省略字段）→ 保持首屏总数。
    pages.push(page([taskView('task_1', { createdAt: 1 })], false, null));
    await botTasks.loadMore();
    expect(slice().doneCount).toBe(5);
    expect(slice().legacy).toBe(false);
  });

  it('终态事件后到达的旧进行中页快照不再把该任务加回主列表', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2, 0));
    await botTasks.load('bot_1');
    handlers['task.updated']?.({ task: taskView('task_2', { state: 'completed', createdAt: 2 }) });
    expect(ids()).toEqual([]);
    expect(slice().doneCount).toBe(1);

    // 旧查询在完成前发出：响应仍把 task_2 当作进行中。
    pages.push(
      page(
        [taskView('task_2', { createdAt: 2 }), taskView('task_1', { createdAt: 1 })],
        false,
        null,
        1,
      ),
    );
    await botTasks.loadMore();
    expect(ids()).toEqual(['task_1']);
    expect(slice().doneCount).toBe(1);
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
