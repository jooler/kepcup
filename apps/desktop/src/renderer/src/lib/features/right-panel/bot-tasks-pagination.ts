import type { TaskView, TasksListByBotCursor } from '@kepcup/shared';

/**
 * D116「右栏 - Bot 详情 - 任务」分页的纯逻辑（可单测，不依赖 Svelte 与 DOM）：
 * 页合并、去重，以及滚动触底时是否该请求下一页的判定。
 */

/** 服务端序列的一致性：created_at 倒序，同毫秒按 taskId 倒序（与 keyset 游标同序）。 */
export function newestFirst(a: TaskView, b: TaskView): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  if (a.taskId === b.taskId) return 0;
  return a.taskId < b.taskId ? 1 : -1;
}

/**
 * 首页落地：页内行以服务端为准（刷新能纠正状态），拉取期间推送进来的、比页内
 * 最新一行还新的任务保留在最前；更旧的行属于上一轮的深页，刷新回到第一页时
 * 丢弃（游标同时重置，继续滚动会重新拉它们，去重不会丢行）。
 *
 * `since` 是本次请求开始的时刻：页为空时也保留比它新的行（首次打开一个还没有
 * 任务的 Bot、拉取途中刚派出的任务不会因为空页被抹掉）。
 */
export function mergeFirstPage(
  current: readonly TaskView[],
  page: readonly TaskView[],
  since: number | null = null,
): TaskView[] {
  const newest = page[0]?.createdAt ?? null;
  const pageIds = new Set(page.map((entry) => entry.taskId));
  const merged = new Map<string, TaskView>();
  for (const entry of current) {
    if (pageIds.has(entry.taskId)) continue;
    if (newest === null) {
      // 空页：只保留请求开始后推送进来的行（没有请求时刻则清空）。
      if (since === null || entry.createdAt < since) continue;
    } else if (entry.createdAt < newest || (since !== null && entry.createdAt < since)) {
      // 比页内最新还旧 = 上一轮深页；早于请求时刻 = 与本次快照无关。
      continue;
    }
    merged.set(entry.taskId, entry);
  }
  for (const entry of page) merged.set(entry.taskId, entry);
  return [...merged.values()].sort(newestFirst);
}

/**
 * 追加一页：同 taskId 不重复插入——已存在的行（可能刚被 `task.updated` 更新过）
 * 保持现状，页内旧快照不覆盖它。
 */
export function appendPage(current: readonly TaskView[], page: readonly TaskView[]): TaskView[] {
  const seen = new Set(current.map((entry) => entry.taskId));
  const next = [...current];
  for (const entry of page) {
    if (seen.has(entry.taskId)) continue;
    seen.add(entry.taskId);
    next.push(entry);
  }
  return next.sort(newestFirst);
}

/**
 * 两个 keyset 游标是否相同：服务端若返回 `hasMore=true` 但游标原地不动，继续
 * 无条件翻页会无限循环——由调用方视为异常并停止续拉。
 */
export function sameCursor(
  a: TasksListByBotCursor | null,
  b: TasksListByBotCursor | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.createdAt === b.createdAt && a.taskId === b.taskId;
}

/** 滚动触底时的放行条件：同一个 Bot、还有下一页、没有在途请求、上次追加没失败。 */
export interface LoadMoreGate {
  /** store 里的列表属于当前面板的 Bot（切 Bot 后旧面板不得续旧游标）。 */
  botLoaded: boolean;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  /** 上次追加失败：等用户滚动后可重试，不自动死循环。 */
  failed?: boolean;
}

export function shouldLoadMore(gate: LoadMoreGate): boolean {
  return (
    gate.botLoaded && gate.hasMore && !gate.loading && !gate.loadingMore && gate.failed !== true
  );
}
