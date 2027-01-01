import {
  TASKS_LIST_BY_BOT_PAGE_SIZE,
  type TaskView,
  type TasksListByBotCursor,
} from '@kepcup/shared';
import { untrack } from 'svelte';
import { callSource, onSourceEvent } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';
import { isActiveTask } from '$lib/features/tasks/task-view';
import { appendPage, mergeFirstPage, newestFirst, sameCursor } from './bot-tasks-pagination';

/** `tasks.listByBot` 的一页响应（keyset 分页 + 轻量已完成总数）。 */
interface TaskPage {
  tasks: TaskView[];
  hasMore: boolean;
  nextCursor: TasksListByBotCursor | null;
  /**
   * 该 Bot 已完成任务总数（轻量 COUNT）：只在第一页（无游标）返回，翻页响应
   * 省略；老版本 core 从不返回（缺省 → 单流本地分组降级）。
   */
  doneCount?: number;
}

export interface BotTasksSlice {
  /** 当前列表归属的 Bot；null = 尚未加载。 */
  botId: string | null;
  /** 进行中任务（主列表：无条件全部加载，只含 scope=active 的条目）。 */
  items: TaskView[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  /** 追加失败：面板停止自动重试，等用户滚动离开底部后再试（避免断网时死循环）。 */
  loadMoreFailed: boolean;
  /** 已完成任务总数（轻量计数）：null = 尚未加载（或旧版 core / 未升级的团队端）。 */
  doneCount: number | null;
  /**
   * 降级标记（2027-01-02 审查 M1）：响应没有 `doneCount` = 老 core / 未升级的
   * team-server 忽略了 `scope`、一页里混着进行中与终态任务 —— 退回旧语义在
   * 本地按 `isActiveTask` 分组：进行中进 `items`、终态进 `doneItems`，`doneCount`
   * 由已加载的终态列表派生，两个列表共用同一条分页流。
   */
  legacy: boolean;
  /** 已完成二级列表（懒加载：进入「已完成」才请求第一页，触底分页）。 */
  doneItems: TaskView[];
  doneLoaded: boolean;
  doneLoading: boolean;
  doneLoadingMore: boolean;
  doneHasMore: boolean;
  doneLoadMoreFailed: boolean;
}

function emptySlice(): BotTasksSlice {
  return {
    botId: null,
    items: [],
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMoreFailed: false,
    doneCount: null,
    legacy: false,
    doneItems: [],
    doneLoaded: false,
    doneLoading: false,
    doneLoadingMore: false,
    doneHasMore: false,
    doneLoadMoreFailed: false,
  };
}

/** 把一条任务视图 upsert 进列表（已有原位替换，新行按 createdAt 倒序归位）。 */
function upsertTask(list: readonly TaskView[], view: TaskView): TaskView[] {
  const index = list.findIndex((entry) => entry.taskId === view.taskId);
  if (index >= 0) {
    const next = [...list];
    next[index] = view;
    return next;
  }
  return [...list, view].sort(newestFirst);
}

/**
 * D116 每 Bot 任务列表（docs/design/56 §2）：Bot 详情「任务」tab 的数据源，
 * `tasks.listByBot`（跨对话全集，created_at 倒序，keyset 分页）+ `task.updated`
 * 按 botId 过滤续期。RightPanel 的任务 tab 徽标读同一份 slice 的进行中条目
 * （团队来源 `tasks.activeByBot` 被服务端 deny）。
 *
 * 2027-01-02 起按状态拆分两份数据（避免把全部已完成任务都拉进内存）：
 * - 主列表：`scope='active'`，只取进行中任务（面板无条件顺序续拉全部页），
 *   响应里的轻量 `doneCount` 直接作为「已完成」条目右侧总数；不预取已完成列表；
 * - 二级列表（已完成）：进入「已完成」才调用 `loadDone` 拉第一页（`scope='done'`），
 *   之后滚动触底 `loadMoreDone` 分页；`doneCount` 是**首屏一次**统计的服务端总数
 *   （core 只在无游标的第一页 COUNT，翻页响应省略，客户端沿用已拿到的值）。
 * - `task.updated` 增量：进行中 → 终态从主列表移除、总数 +1，并同步进已加载的
 *   二级列表；终态 → 进行中（重试）反向修正（防御性分支，当前 retry 新建 run）。
 * - 降级（`legacy`）：老 core / 未升级的 team-server 忽略 `scope` 且不返回
 *   `doneCount` → 单流本地分组（见 `BotTasksSlice.legacy`）；新 core 的翻页响应
 *   省略 `doneCount` 不算降级，由首屏响应的字段是否存在判定。
 *
 * 多来源（62.08 桌面融合）：按来源分区（每个来源一份当前 Bot 的列表与游标），
 * 调用与事件订阅走 `callSource` / `onSourceEvent`；`source` 缺省恒为 `'local'`。
 *
 * 一致性约定：`items` / `doneItems` 只可能为空或属于当前 `botId`——换 Bot 的
 * load 一开始就清空列表与游标（拉取失败也不把上一个 Bot 的任务算到新 Bot 头上）；
 * 每页落地时与在途推送做 upsert 合并（快照不会覆盖掉期间到达的新任务），按
 * createdAt 倒序。latest-wins：换 Bot / 刷新会让在途的 loadMore / loadDone 响应
 * 作废（用 seq 判定）。
 *
 * 刷新语义：手动刷新回到第一页并重置游标与已完成二级列表（可预测；继续滚动会
 * 把深页重新拉回来，同 taskId 去重不会重复）。
 */
class BotTasksState {
  slices = $state<Record<string, BotTasksSlice>>({});
  readonly #cursors = new Map<SourceId, TasksListByBotCursor | null>();
  readonly #doneCursors = new Map<SourceId, TasksListByBotCursor | null>();
  readonly #started = new Set<SourceId>();
  /** Latest-wins：慢响应不得覆盖新一次 load（仿 tasks store 的 seq 规则）。 */
  readonly #seqs = new Map<SourceId, number>();
  /** 已完成二级列表的独立序号：load 重置时递增，作废在途的 done 请求。 */
  readonly #doneSeqs = new Map<SourceId, number>();
  /**
   * 本来源已观察到终态的 taskId 墓碑：进行中分页快照若在终态事件之后才落地
   *（查询发生于状态变化之前），不能把已移出主列表的任务又加回来。刷新 / 换
   * Bot 时清空（新快照权威）；任务重新进入进行中（重试）时删除。
   */
  readonly #terminalSeen = new Map<SourceId, Record<string, true>>();
  /**
   * 总数变化代次：`task.updated` 改了本地 `doneCount`（终态 +1 / 重试 -1）就 +1。
   * 分页 / 二级列表首屏响应在途期间若有代次变化，落地时不拿响应里的旧快照
   * 覆盖本地已修正的值（快照是查询时刻的，可能早于事件）。
   */
  readonly #doneEpochs = new Map<SourceId, number>();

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

  #nextDoneSeq(source: SourceId): number {
    const seq = (this.#doneSeqs.get(source) ?? 0) + 1;
    this.#doneSeqs.set(source, seq);
    return seq;
  }

  #applyTaskUpdate(source: SourceId, view: TaskView | undefined): void {
    const slice = this.slices[source];
    if (view === undefined || slice === undefined || view.botId !== slice.botId) return;
    if (isActiveTask(view)) {
      const seen = this.#terminalSeen.get(source);
      if (seen !== undefined) delete seen[view.taskId];
    } else {
      let seen = this.#terminalSeen.get(source);
      if (seen === undefined) {
        seen = {};
        this.#terminalSeen.set(source, seen);
      }
      seen[view.taskId] = true;
    }
    let items = slice.items;
    let doneItems = slice.doneItems;
    let doneCount = slice.doneCount;
    let changed = false;
    const activeIndex = items.findIndex((entry) => entry.taskId === view.taskId);
    const doneIndex = slice.doneLoaded
      ? doneItems.findIndex((entry) => entry.taskId === view.taskId)
      : -1;
    if (isActiveTask(view)) {
      if (activeIndex >= 0) {
        // 已有行原位替换：同一状态内的进度更新不打破顺序。
        items = [...items];
        items[activeIndex] = view;
        changed = true;
      } else {
        // 新派的任务按创建时间归位（排队中较老的任务开跑时不会伪装成最新）。
        items = upsertTask(items, view);
        changed = true;
        if (doneIndex >= 0) {
          // 防御性分支（当前 retry 会新建一条 run、原终态行不动，正常不会触发）：
          // 终态任务重新进入进行中时从已加载的已完成列表移除并扣减总数。
          doneItems = doneItems.filter((entry) => entry.taskId !== view.taskId);
          if (doneCount !== null) doneCount = Math.max(0, doneCount - 1);
        }
      }
    } else if (activeIndex >= 0) {
      // 进行中 → 终态：从主列表移除，总数 +1；已加载的二级列表同步插入。
      items = items.filter((entry) => entry.taskId !== view.taskId);
      if (doneCount !== null) doneCount += 1;
      if (slice.doneLoaded) doneItems = upsertTask(doneItems, view);
      changed = true;
    } else if (slice.doneLoaded) {
      // 未见过终态事件（例如加载快照与事件交错）：同步已加载的二级列表，不改总数。
      doneItems = upsertTask(doneItems, view);
      changed = true;
    }
    if (slice.legacy) {
      // 老 core 没有轻量总数：总数由本地已加载的终态列表派生。
      doneCount = doneItems.length;
    }
    if (changed) {
      if (doneCount !== slice.doneCount) {
        this.#doneEpochs.set(source, (this.#doneEpochs.get(source) ?? 0) + 1);
      }
      this.#write(source, { ...slice, items, doneItems, doneCount });
    }
  }

  start(source: SourceId = 'local'): void {
    if (this.#started.has(source)) return;
    this.#started.add(source);
    onSourceEvent(source, 'task.updated', (payload) => {
      const view = (payload as { task?: TaskView }).task;
      this.#applyTaskUpdate(source, view);
    });
  }

  /** 第一页（换 Bot / 手动刷新 / 打开任务 tab 都走这里）：只取进行中任务。 */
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
      // 刷新 / 换 Bot 一并作废在途的已完成请求并重置二级列表（懒加载，不预取）。
      this.#nextDoneSeq(source);
      this.#terminalSeen.set(source, {});
      this.#doneCursors.set(source, null);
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
          doneItems: [],
          doneLoaded: false,
          doneLoading: false,
          doneLoadingMore: false,
          doneHasMore: false,
          doneLoadMoreFailed: false,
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
          scope: 'active',
        }),
      );
      if (seq !== this.#seqs.get(source) || this.#read(source).botId !== botId) return;
      const latest = this.#read(source);
      this.#cursors.set(source, result.nextCursor);
      const seen = this.#terminalSeen.get(source);
      const pageTasks =
        seen === undefined
          ? result.tasks
          : result.tasks.filter((task) => seen[task.taskId] !== true);
      if (result.doneCount === undefined) {
        // 老 core / 未升级的 team-server：忽略 scope（一页混着全部状态）且不返回
        // doneCount → 单流本地分组（进行中进主列表，终态进「已完成」列表）。
        const activeTasks = pageTasks.filter(isActiveTask);
        const terminalTasks = pageTasks.filter((task) => !isActiveTask(task));
        const doneItems = mergeFirstPage(latest.doneItems, terminalTasks, requestStartedAt);
        this.#write(source, {
          ...latest,
          legacy: true,
          hasMore: result.hasMore,
          items: mergeFirstPage(latest.items, activeTasks, requestStartedAt),
          doneItems,
          doneLoaded: true,
          doneHasMore: result.hasMore,
          doneLoading: false,
          doneLoadingMore: false,
          doneLoadMoreFailed: false,
          doneCount: doneItems.length,
        });
      } else {
        this.#write(source, {
          ...latest,
          legacy: false,
          hasMore: result.hasMore,
          items: mergeFirstPage(latest.items, pageTasks, requestStartedAt),
          doneCount: result.doneCount,
        });
      }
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

  /** 追加下一页进行中任务；游标 / hasMore / 在途请求任一不满足就忽略。 */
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
      // legacy（老 core 单流）时已完成列表与本列表共用这一条流：loadingMore 同步镜像。
      this.#write(source, {
        ...slice,
        loadingMore: true,
        ...(slice.legacy ? { doneLoadingMore: true } : {}),
      });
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
          scope: 'active',
        }),
      );
      // 期间换过 Bot / 刷新过：丢弃这页（不能把旧游标续到新列表上）。
      if (seq !== this.#seqs.get(source) || this.#read(source).botId !== botId) return;
      if (result.hasMore && sameCursor(result.nextCursor, cursor)) {
        // 服务端游标没有前进：按异常处理停止续拉（主列表无条件翻页，否则会无限循环）。
        const current = this.#read(source);
        this.#write(source, {
          ...current,
          loadMoreFailed: true,
          ...(current.legacy ? { doneLoadMoreFailed: true } : {}),
        });
        return;
      }
      const latest = this.#read(source);
      this.#cursors.set(source, result.nextCursor);
      const seen = this.#terminalSeen.get(source);
      const pageTasks =
        seen === undefined
          ? result.tasks
          : result.tasks.filter((task) => seen[task.taskId] !== true);
      if (latest.legacy) {
        // 老 core 单流：本页进行中 → 主列表，终态 → 本地「已完成」列表（共用游标）。
        const activeTasks = pageTasks.filter(isActiveTask);
        const terminalTasks = pageTasks.filter((task) => !isActiveTask(task));
        const doneItems = appendPage(latest.doneItems, terminalTasks);
        this.#write(source, {
          ...latest,
          hasMore: result.hasMore,
          loadMoreFailed: false,
          items: appendPage(latest.items, activeTasks),
          doneItems,
          doneHasMore: result.hasMore,
          doneLoadMoreFailed: false,
          doneLoadingMore: false,
          doneCount: doneItems.length,
        });
      } else {
        this.#write(source, {
          ...latest,
          hasMore: result.hasMore,
          loadMoreFailed: false,
          items: appendPage(latest.items, pageTasks),
          // 新 core 只在第一页统计总数：翻页响应省略时沿用已有值。
          doneCount: result.doneCount ?? latest.doneCount,
        });
      }
    } catch {
      // 失败保留当前页与游标，但暂停自动重试（否则 effect 会立刻重发同一页）。
      if (seq === this.#seqs.get(source)) {
        const current = this.#read(source);
        this.#write(source, {
          ...current,
          loadMoreFailed: true,
          ...(current.legacy ? { doneLoadMoreFailed: true } : {}),
        });
      }
    } finally {
      if (seq === this.#seqs.get(source)) {
        const current = this.#read(source);
        this.#write(source, {
          ...current,
          loadingMore: false,
          ...(current.legacy ? { doneLoadingMore: false } : {}),
        });
      }
    }
  }

  /**
   * 已完成二级列表第一页：只在进入「已完成」二级页时调用（懒加载，主列表不
   * 预取）；已在加载中 / 已加载则不重复请求，上次失败时可重试。
   */
  async loadDone(source: SourceId = 'local'): Promise<void> {
    const prep = untrack(() => {
      const slice = this.sliceOf(source);
      // legacy 的 doneItems 随主列表的分页流累积，doneLoaded 已为 true → 无需单独请求。
      if (slice.botId === null || slice.doneLoaded || slice.doneLoading) return null;
      const seq = this.#doneSeqs.get(source) ?? 0;
      const epoch = this.#doneEpochs.get(source) ?? 0;
      this.start(source);
      this.#write(source, { ...slice, doneLoading: true, doneLoadMoreFailed: false });
      return { botId: slice.botId, seq, epoch };
    });
    if (prep === null) return;
    const { botId, seq, epoch } = prep;
    const requestStartedAt = Date.now();
    try {
      const result = await untrack(() =>
        callSource<TaskPage>(source, 'tasks.listByBot', {
          botId,
          limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
          scope: 'done',
        }),
      );
      if (seq !== (this.#doneSeqs.get(source) ?? 0) || this.#read(source).botId !== botId) return;
      const latest = this.#read(source);
      this.#doneCursors.set(source, result.nextCursor);
      this.#write(source, {
        ...latest,
        doneLoaded: true,
        doneLoadMoreFailed: false,
        doneHasMore: result.hasMore,
        doneItems: mergeFirstPage(latest.doneItems, result.tasks, requestStartedAt),
        // 在途期间若有终态事件改了本地总数，保留本地修正值（响应快照可能早于事件）。
        doneCount:
          (this.#doneEpochs.get(source) ?? 0) === epoch
            ? (result.doneCount ?? latest.doneCount)
            : latest.doneCount,
      });
    } catch {
      if (seq === (this.#doneSeqs.get(source) ?? 0) && this.#read(source).botId === botId) {
        this.#write(source, { ...this.#read(source), doneLoadMoreFailed: true });
      }
    } finally {
      if (seq === (this.#doneSeqs.get(source) ?? 0) && this.#read(source).botId === botId) {
        this.#write(source, { ...this.#read(source), doneLoading: false });
      }
    }
  }

  /** 已完成二级列表追加下一页（滚动触底触发）。 */
  async loadMoreDone(source: SourceId = 'local'): Promise<void> {
    // legacy（老 core 单流）：已完成列表没有独立游标，沿用主列表的分页流。
    if (this.#read(source).legacy) {
      await this.loadMore(source);
      return;
    }
    const prep = untrack(() => {
      const slice = this.sliceOf(source);
      const cursor = this.#doneCursors.get(source) ?? null;
      if (slice.botId === null || !slice.doneLoaded || cursor === null) return null;
      if (
        slice.doneLoading ||
        slice.doneLoadingMore ||
        !slice.doneHasMore ||
        slice.doneLoadMoreFailed
      ) {
        return null;
      }
      const seq = this.#doneSeqs.get(source) ?? 0;
      this.start(source);
      this.#write(source, { ...slice, doneLoadingMore: true });
      return { botId: slice.botId, cursor, seq };
    });
    if (prep === null) return;
    const { botId, cursor, seq } = prep;
    try {
      const result = await untrack(() =>
        callSource<TaskPage>(source, 'tasks.listByBot', {
          botId,
          limit: TASKS_LIST_BY_BOT_PAGE_SIZE,
          cursor,
          scope: 'done',
        }),
      );
      if (seq !== (this.#doneSeqs.get(source) ?? 0) || this.#read(source).botId !== botId) return;
      if (result.hasMore && sameCursor(result.nextCursor, cursor)) {
        // 服务端游标没有前进：按异常处理停止续拉（否则触底会无限翻页）。
        this.#write(source, { ...this.#read(source), doneLoadMoreFailed: true });
        return;
      }
      const latest = this.#read(source);
      this.#doneCursors.set(source, result.nextCursor);
      this.#write(source, {
        ...latest,
        doneHasMore: result.hasMore,
        doneLoadMoreFailed: false,
        doneItems: appendPage(latest.doneItems, result.tasks),
        doneCount: result.doneCount ?? latest.doneCount,
      });
    } catch {
      if (seq === (this.#doneSeqs.get(source) ?? 0) && this.#read(source).botId === botId) {
        this.#write(source, { ...this.#read(source), doneLoadMoreFailed: true });
      }
    } finally {
      if (seq === (this.#doneSeqs.get(source) ?? 0) && this.#read(source).botId === botId) {
        this.#write(source, { ...this.#read(source), doneLoadingMore: false });
      }
    }
  }

  /** 用户把哨兵滚出视野（或刷新）后清掉失败标记，下次触底重试同一页。 */
  clearLoadMoreFailure(source: SourceId = 'local'): void {
    untrack(() => {
      const slice = this.slices[source];
      if (slice === undefined) return;
      // legacy 单流：两个视图共用同一失败标记，清任一即清两者。
      if (slice.legacy) {
        if (slice.loadMoreFailed || slice.doneLoadMoreFailed) {
          this.#write(source, { ...slice, loadMoreFailed: false, doneLoadMoreFailed: false });
        }
        return;
      }
      if (slice.loadMoreFailed === true) this.#write(source, { ...slice, loadMoreFailed: false });
    });
  }

  /** 已完成二级列表：哨兵滚出底部后清掉追加失败标记（首屏失败由重试按钮触发 loadDone）。 */
  clearDoneLoadMoreFailure(source: SourceId = 'local'): void {
    untrack(() => {
      const slice = this.slices[source];
      if (slice === undefined) return;
      if (slice.legacy) {
        if (slice.loadMoreFailed || slice.doneLoadMoreFailed) {
          this.#write(source, { ...slice, loadMoreFailed: false, doneLoadMoreFailed: false });
        }
        return;
      }
      if (slice.doneLoadMoreFailed === true && slice.doneLoaded) {
        this.#write(source, { ...slice, doneLoadMoreFailed: false });
      }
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
    this.#doneCursors.delete(source);
    this.#seqs.delete(source);
    this.#doneSeqs.delete(source);
    this.#terminalSeen.delete(source);
    this.#doneEpochs.delete(source);
  }
}

export const botTasks = new BotTasksState();
