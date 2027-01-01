import type { ChecklistItem } from '@kepcup/shared';

/**
 * 工作台「待办」清单的纯数据逻辑（与 core `checklist-store` 同口径）：排序与本地筛选判定。
 * 不碰 store / RPC，渲染层只负责呈现，单测覆盖这里。
 */

/** `checklist.list` 的 status 过滤（与 shared `checklistListInputSchema` 同值）。 */
export type ChecklistStatus = 'all' | 'open' | 'done';

/** 待办筛选条的三档（界面顺序）：全部 → 未完成 → 已完成。 */
export const CHECKLIST_STATUSES: readonly ChecklistStatus[] = ['all', 'open', 'done'];

/**
 * 列表顺序（与 core 的 `order by done asc, created_at desc, id desc` 一致）：
 * 未完成在前；同状态新建在前；id 倒序兜底保证稳定。
 */
export function sortChecklist(items: readonly ChecklistItem[]): ChecklistItem[] {
  return [...items].sort(
    (a, b) =>
      Number(a.done) - Number(b.done) ||
      b.createdAt - a.createdAt ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
}

/**
 * 条目是否落在当前筛选（`status` + 关键词）：
 * 关键词匹配标题或说明的子串、忽略大小写与首尾空白——与 core `list` 的 LIKE 口径一致，
 * 本地就地更新（写操作返回后）时用来决定该条还留在当前列表里还是被移出。
 */
export function matchesChecklistFilter(
  item: Pick<ChecklistItem, 'title' | 'notes' | 'done'>,
  filter: { status: ChecklistStatus; query: string },
): boolean {
  if (filter.status === 'open' && item.done) return false;
  if (filter.status === 'done' && !item.done) return false;
  const needle = filter.query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return item.title.toLowerCase().includes(needle) || item.notes.toLowerCase().includes(needle);
}
