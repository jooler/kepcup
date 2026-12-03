import {
  TASKS_LIST_BY_BOT_PAGE_SIZE,
  type TaskView,
  type TasksListByBotCursor,
} from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import { appendPage, mergeFirstPage, newestFirst } from './bot-tasks-pagination';

/** `tasks.listByBot` 的一页响应（keyset 分页）。 */
interface TaskPage {
  tasks: TaskView[];
  hasMore: boolean;
  nextCursor: TasksListByBotCursor | null;
}

/**
 * D116 每 Bot 任务列表（docs/design/56 §2）：Bot 详情「任务」tab 的数据源，
 * `tasks.listByBot`（跨对话全集，created_at 倒序，keyset 分页）+ `task.updated`
 * 按 botId 过滤续期。面板滚动到底部追加下一页；RightPanel 的任务 tab 徽标不再
 * 依赖已加载页，改用 `botActiveTasks`（`tasks.activeByBot` + 增量）。
 *
 * 一致性约定：`items` 只可能为空或属于当前 `botId`——换 Bot 的 load 一开始就
 * 清空列表与游标（拉取失败也不把上一个 Bot 的任务算到新 Bot 头上）；每页落地
 * 时与在途推送做 upsert 合并（快照不会覆盖掉期间到达的新任务），按 createdAt
 * 倒序。latest-wins：换 Bot / 刷新会让在途的 loadMore 响应作废（用 seq 判定）。
 *
 * 刷新语义：手动刷新回到第一页并重置游标（可预测；继续滚动会把深页重新拉
 * 回来，同 taskId 去重不会重复）。
 */
class BotTasksState {
  /** 当前列表归属的 Bot；null = 尚未加载。 */
  botId = $state<string | null>(null);
  items = $state<TaskView[]>([]);
  loading = $state(false);
  loadingMore = $state(false);
  hasMore = $state(false);
  /** 追加失败：面板停止自动重试，等用户滚动离开底部后再试（避免断网时死循环）。 */
  loadMoreFailed = $state(false);
  /** 下一页的 keyset 游标；hasMore 为 false 时为 null。 */
  #cursor: TasksListByBotCursor | null = null;
  #started = false;
  /** Latest-wins：慢响应不得覆盖新一次 load（仿 tasks store 的 seq 规则）。 */
  #seq = 0;

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('task.updated', (payload) => {
      const view = (payload as { task?: TaskView }).task;
      if (view === undefined || view.botId !== this.botId) return;
      const index = this.items.findIndex((entry) => entry.taskId === view.taskId);
      if (index >= 0) {
        // 已有行原位替换：终态更新不打破顺序。
        const next = [...this.items];
        next[index] = view;
        this.items = next;
      } else {
        // 新派的任务按创建时间归位（排队中较老的任务开跑时不会伪装成最新）。
        this.items = [...this.items, view].sort(newestFirst);
      }
    });
  }

  /** 第一页（换 Bot / 手动刷新 / 打开任务 tab 都走这里）。 */
  async load(botId: string): Promise<void> {
    this.start();
    const seq = (this.#seq += 1);
    // 换 Bot 先清空：items 永远只属于当前 botId（失败也保持空，不错配徽标）。
    const switched = this.botId !== botId;
    if (switched) {
      this.items = [];
      this.hasMore = false;
      this.#cursor = null;
    }
    // 同 Bot 刷新：保留旧的 hasMore / 游标，刷新失败时能继续往下翻。
    const previousCursor = this.#cursor;
    const previousHasMore = this.hasMore;
    this.botId = botId;
    this.loading = true;
    // 在途 loadMore 被本次刷新作废：立即复位（它的 finally 因 seq 不一致不再改状态）。
    this.loadingMore = false;
    this.loadMoreFailed = false;
    this.#cursor = null;
    const requestStartedAt = Date.now();
    try {
      const result = (await core.call('tasks.listByBot', {
        botId,
        limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
      })) as TaskPage;
      if (seq !== this.#seq || this.botId !== botId) return;
      this.#cursor = result.nextCursor;
      this.hasMore = result.hasMore;
      this.items = mergeFirstPage(this.items, result.tasks, requestStartedAt);
    } catch {
      // 拉不到就保留当前列表（换 Bot 场景已是空列表）；游标与 hasMore 复原，
      // 失败后可继续滚动翻页（tab 里也有手动刷新）。
      if (seq === this.#seq) {
        this.#cursor = previousCursor;
        this.hasMore = previousHasMore;
      }
    } finally {
      if (seq === this.#seq) this.loading = false;
    }
  }

  /** 追加下一页；游标 / hasMore / 在途请求任一不满足就忽略（滚动会重复触发）。 */
  async loadMore(): Promise<void> {
    const botId = this.botId;
    const cursor = this.#cursor;
    if (botId === null || cursor === null) return;
    if (!this.hasMore || this.loading || this.loadingMore) return;
    const seq = this.#seq;
    this.start();
    this.loadingMore = true;
    try {
      const result = (await core.call('tasks.listByBot', {
        botId,
        limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
        cursor,
      })) as TaskPage;
      // 期间换过 Bot / 刷新过：丢弃这页（不能把旧游标续到新列表上）。
      if (seq !== this.#seq || this.botId !== botId) return;
      this.#cursor = result.nextCursor;
      this.hasMore = result.hasMore;
      this.loadMoreFailed = false;
      this.items = appendPage(this.items, result.tasks);
    } catch {
      // 失败保留当前页与游标，但暂停自动重试（否则 effect 会立刻重发同一页）。
      if (seq === this.#seq) this.loadMoreFailed = true;
    } finally {
      if (seq === this.#seq) this.loadingMore = false;
    }
  }

  /** 用户把哨兵滚出视野（或刷新）后清掉失败标记，下次触底重试同一页。 */
  clearLoadMoreFailure(): void {
    if (this.loadMoreFailed) this.loadMoreFailed = false;
  }
}

export const botTasks = new BotTasksState();
