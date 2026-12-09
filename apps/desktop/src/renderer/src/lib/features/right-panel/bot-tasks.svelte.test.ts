import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TASKS_LIST_BY_BOT_PAGE_SIZE, type TaskView } from '@kepcup/shared';

/**
 * D116 每 Bot 任务列表 store（docs/design/56 §2）的 keyset 分页：
 * 首页 / 追加 / 去重 / 换 Bot 重置 / 在途响应丢弃 / 刷新回到第一页，以及
 * `task.updated` 推送与分页的合并——RightPanel 的 tab 徽标（另走 activeByBot）
 * 与 BotTasksPanel 共用这一份状态。
 */

const { calls, pages, handlers } = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: Record<string, unknown> }>,
  /** 每次 `tasks.listByBot` 消费一项：响应对象或返回响应的函数（可返回 Promise）。 */
  pages: [] as Array<unknown>,
  handlers: {} as Record<string, (payload: unknown) => void>,
}));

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

function ids(): string[] {
  return botTasks.items.map((entry) => entry.taskId);
}

describe('botTasks 分页（D116 每 Bot 任务列表）', () => {
  beforeEach(() => {
    calls.length = 0;
    pages.length = 0;
    botTasks.botId = null;
    botTasks.items = [];
    botTasks.loading = false;
    botTasks.loadingMore = false;
    botTasks.hasMore = false;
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
    expect(botTasks.hasMore).toBe(true);
    expect(botTasks.loading).toBe(false);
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
    expect(botTasks.items[1]!.state).toBe('completed');
    expect(botTasks.hasMore).toBe(false);
    expect(botTasks.loadingMore).toBe(false);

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

    expect(botTasks.botId).toBe('bot_2');
    expect(ids()).toEqual(['task_x']);
    expect(botTasks.hasMore).toBe(false);
    expect(botTasks.loadingMore).toBe(false);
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
    expect(botTasks.hasMore).toBe(true);
  });

  it('刷新与在途 loadMore 交错：旧追加作废，loadingMore 不会卡住', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    const stale = deferred<unknown>();
    pages.push(() => stale.promise);
    const appending = botTasks.loadMore();
    expect(botTasks.loadingMore).toBe(true);

    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');
    // 旧追加晚到：丢弃，而且 loadingMore 必须在刷新时复位（否则面板永久卡在加载中）。
    stale.resolve(page([taskView('task_1', { createdAt: 1 })], false, null));
    await appending;

    expect(botTasks.loadingMore).toBe(false);
    expect(botTasks.loadMoreFailed).toBe(false);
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
    expect(botTasks.hasMore).toBe(false);
  });

  it('刷新失败：保留旧的 hasMore / 游标，后续滚动仍能翻页', async () => {
    pages.push(page([taskView('task_2', { createdAt: 2 })], true, CURSOR_2));
    await botTasks.load('bot_1');

    pages.push(new Error('offline'));
    await botTasks.load('bot_1');
    expect(botTasks.hasMore).toBe(true);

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
    expect(botTasks.loadMoreFailed).toBe(true);
    expect(botTasks.loadingMore).toBe(false);
    expect(ids()).toEqual(['task_2']);

    botTasks.clearLoadMoreFailure();
    expect(botTasks.loadMoreFailed).toBe(false);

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
    expect(botTasks.hasMore).toBe(true);

    pages.push(page([taskView('task_0', { createdAt: 0 })], false, null));
    await botTasks.loadMore();
    expect(ids()).toEqual(['task_2', 'task_0']);
    expect(botTasks.hasMore).toBe(false);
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
    expect(botTasks.items[1]!.state).toBe('completed');

    // 排队较久的任务开跑（createdAt 在中间）：按时间归位，不伪装成最新。
    handlers['task.updated']?.({ task: taskView('task_2', { createdAt: 2 }) });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);

    handlers['task.updated']?.({ task: taskView('task_other', { botId: 'bot_9', createdAt: 9 }) });
    expect(ids()).toEqual(['task_3', 'task_2', 'task_1']);
  });
});
