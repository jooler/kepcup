import {
  TASKS_LIST_BY_BOT_PAGE_SIZE,
  type TaskView,
  type TasksListByBotCursor,
} from '@kepcup/shared';
import { untrack } from 'svelte';
import { callSource, onSourceEvent } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';
import { appendPage, mergeFirstPage, newestFirst } from './bot-tasks-pagination';

/** `tasks.listByBot` 的一页响应（keyset 分页）。 */
interface TaskPage {
  tasks: TaskView[];
  hasMore: boolean;
  nextCursor: TasksListByBotCursor | null;
}

export interface BotTasksSlice {
  /** 当前列表归属的 Bot；null = 尚未加载。 */
  botId: string | null;
  items: TaskView[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  /** 追加失败：面板停止自动重试，等用户滚动离开底部后再试（避免断网时死循环）。 */
  loadMoreFailed: boolean;
}

function emptySlice(): BotTasksSlice {
  return {
    botId: null,
    items: [],
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMoreFailed: false,
  };
}

/**
 * D116 每 Bot 任务列表（docs/design/56 §2）：Bot 详情「任务」tab 的数据源，
 * `tasks.listByBot`（跨对话全集，created_at 倒序，keyset 分页）+ `task.updated`
 * 按 botId 过滤续期。面板滚动到底部追加下一页；RightPanel 的任务 tab 徽标
 * 改为读同一份 slice 的进行中条目（团队来源 `tasks.activeByBot` 被服务端 deny）。
 *
 * 多来源（62.08 桌面融合）：按来源分区（每个来源一份当前 Bot 的列表与游标），
 * 调用与事件订阅走 `callSource` / `onSourceEvent`；`source` 缺省恒为 `'local'`。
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
  slices = $state<Record<string, BotTasksSlice>>({});
  readonly #cursors = new Map<SourceId, TasksListByBotCursor | null>();
  readonly #started = new Set<SourceId>();
  /** Latest-wins：慢响应不得覆盖新一次 load（仿 tasks store 的 seq 规则）。 */
  readonly #seqs = new Map<SourceId, number>();

  sliceOf(source: SourceId = 'local'): BotTasksSlice {
    return this.slices[source] ?? emptySlice();
  }

  #write(source: SourceId, slice: BotTasksSlice): void {
    untrack(() => {
      this.slices = { ...this.slices, [source]: slice };
    });
  }

  /** load / loadMore 内部读取切片：不向调用方 effect 注册 `slices` 依赖。 */
  #read(source: SourceId): BotTasksSlice {
    return untrack(() => this.sliceOf(source));
  }

  #nextSeq(source: SourceId): number {
    const seq = (this.#seqs.get(source) ?? 0) + 1;
    this.#seqs.set(source, seq);
    return seq;
  }

  start(source: SourceId = 'local'): void {
    if (this.#started.has(source)) return;
    this.#started.add(source);
    onSourceEvent(source, 'task.updated', (payload) => {
      const view = (payload as { task?: TaskView }).task;
      const slice = this.slices[source];
      if (view === undefined || slice === undefined || view.botId !== slice.botId) return;
      const index = slice.items.findIndex((entry) => entry.taskId === view.taskId);
      if (index >= 0) {
        // 已有行原位替换：终态更新不打破顺序。
        const next = [...slice.items];
        next[index] = view;
        this.#write(source, { ...slice, items: next });
      } else {
        // 新派的任务按创建时间归位（排队中较老的任务开跑时不会伪装成最新）。
        this.#write(source, { ...slice, items: [...slice.items, view].sort(newestFirst) });
      }
    });
  }

  /** 第一页（换 Bot / 手动刷新 / 打开任务 tab 都走这里）。 */
  async load(botId: string, source: SourceId = 'local'): Promise<void> {
    const seq = this.#nextSeq(source);
    // 自身簿记状态（slices / 游标）不进入调用方 effect 依赖：load 常在 `$effect`
    // 里直接调用，同步读 `slices` 又整体写回会让该 effect 重跑甚至成环。
    // start() 同样在 untrack 内：团队来源的 onSourceEvent → connections.get
    // 会读 connections.servers / 写 #teamsRevision，不能登记进调用方 effect 依赖。
    const { switched, previousCursor, previousHasMore } = untrack(() => {
      this.start(source);
      const current = this.sliceOf(source);
      // 换 Bot 先清空：items 永远只属于当前 botId（失败也保持空，不错配徽标）。
      const switched = current.botId !== botId;
      const previousCursor = this.#cursors.get(source) ?? null;
      const previousHasMore = current.hasMore;
      if (switched) {
        this.#write(source, {
          ...emptySlice(),
          botId,
          loading: true,
        });
      } else {
        // 同 Bot 刷新：保留旧的 hasMore / 游标，刷新失败时能继续往下翻。
        this.#write(source, {
          ...current,
          botId,
          loading: true,
          loadingMore: false,
          loadMoreFailed: false,
        });
      }
      this.#cursors.set(source, null);
      return { switched, previousCursor, previousHasMore };
    });
    const requestStartedAt = Date.now();
    try {
      // callSource → connections.get 会读 connections.servers（$state）：同样隔离在
      // untrack 内，否则 effect 仍会捕获服务器清单依赖（首次同步段就发起请求）。
      const result = await untrack(() =>
        callSource<TaskPage>(source, 'tasks.listByBot', {
          botId,
          limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
        }),
      );
      if (seq !== this.#seqs.get(source) || this.#read(source).botId !== botId) return;
      const latest = this.#read(source);
      this.#cursors.set(source, result.nextCursor);
      this.#write(source, {
        ...latest,
        hasMore: result.hasMore,
        items: mergeFirstPage(latest.items, result.tasks, requestStartedAt),
      });
    } catch {
      // 拉不到就保留当前列表（换 Bot 场景已是空列表）；游标与 hasMore 复原，
      // 失败后可继续滚动翻页（tab 里也有手动刷新）。
      if (seq === this.#seqs.get(source)) {
        const latest = this.#read(source);
        if (latest.botId === botId && switched) this.#cursors.set(source, previousCursor);
        if (!switched) this.#cursors.set(source, previousCursor);
        this.#write(source, { ...latest, hasMore: switched ? latest.hasMore : previousHasMore });
      }
    } finally {
      if (seq === this.#seqs.get(source)) {
        this.#write(source, { ...this.#read(source), loading: false });
      }
    }
  }

  /** 追加下一页；游标 / hasMore / 在途请求任一不满足就忽略（滚动会重复触发）。 */
  async loadMore(source: SourceId = 'local'): Promise<void> {
    // 同 load：同步段读写 slices / 游标不进入调用方 effect 的依赖追踪。
    const prep = untrack(() => {
      const slice = this.sliceOf(source);
      const botId = slice.botId;
      const cursor = this.#cursors.get(source) ?? null;
      if (botId === null || cursor === null) return null;
      if (!slice.hasMore || slice.loading || slice.loadingMore) return null;
      const seq = this.#seqs.get(source) ?? 0;
      this.start(source);
      this.#write(source, { ...slice, loadingMore: true });
      return { botId, cursor, seq };
    });
    if (prep === null) return;
    const { botId, cursor, seq } = prep;
    try {
      const result = await untrack(() =>
        callSource<TaskPage>(source, 'tasks.listByBot', {
          botId,
          limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
          cursor,
        }),
      );
      // 期间换过 Bot / 刷新过：丢弃这页（不能把旧游标续到新列表上）。
      if (seq !== this.#seqs.get(source) || this.#read(source).botId !== botId) return;
      const latest = this.#read(source);
      this.#cursors.set(source, result.nextCursor);
      this.#write(source, {
        ...latest,
        hasMore: result.hasMore,
        loadMoreFailed: false,
        items: appendPage(latest.items, result.tasks),
      });
    } catch {
      // 失败保留当前页与游标，但暂停自动重试（否则 effect 会立刻重发同一页）。
      if (seq === this.#seqs.get(source)) {
        this.#write(source, { ...this.#read(source), loadMoreFailed: true });
      }
    } finally {
      if (seq === this.#seqs.get(source)) {
        this.#write(source, { ...this.#read(source), loadingMore: false });
      }
    }
  }

  /** 用户把哨兵滚出视野（或刷新）后清掉失败标记，下次触底重试同一页。 */
  clearLoadMoreFailure(source: SourceId = 'local'): void {
    untrack(() => {
      const slice = this.slices[source];
      if (slice?.loadMoreFailed === true) this.#write(source, { ...slice, loadMoreFailed: false });
    });
  }

  /** 丢弃某来源的缓存列表与游标（测试 / 登出清理用）。 */
  reset(source: SourceId = 'local'): void {
    untrack(() => {
      const next = { ...this.slices };
      delete next[source];
      this.slices = next;
    });
    this.#cursors.delete(source);
    this.#seqs.delete(source);
  }
}

export const botTasks = new BotTasksState();
