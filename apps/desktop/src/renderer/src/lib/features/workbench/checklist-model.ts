import type { ChecklistFeedback, ChecklistItem } from '@kepcup/shared';
import { CHECKLIST_FEEDBACK_MAX_CHARS } from '@kepcup/shared';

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
 * 作者权限（谁创建谁处置，docs/design/39-workbench.md §2.5）：桌面端的「本人」就是当前用户，
 * 只有用户自己创建的条目可以勾选 / 编辑 / 删除；数字员工创建的条目对用户只读，只能写反馈。
 * 真正的权限校验在 core（非创建者调用会 FORBIDDEN），这里只决定入口是否可用。
 */
export function canEditChecklistItem(item: Pick<ChecklistItem, 'source'>): boolean {
  return item.source === 'user';
}

/** 反馈条数（旧夹具没有 feedbackCount 字段时按 0）。 */
export function checklistFeedbackCount(item: Pick<ChecklistItem, 'feedbackCount'>): number {
  return item.feedbackCount ?? 0;
}

/** 反馈展示顺序：与 core 一致（created_at asc, id asc）。 */
export function sortChecklistFeedback(feedback: readonly ChecklistFeedback[]): ChecklistFeedback[] {
  return [...feedback].sort(
    (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** 写反馈校验：去首尾空白后非空、不超过 shared 上限（与 core 的 schema 同口径）。 */
export function validateChecklistFeedback(
  content: string,
): { ok: true; value: string } | { ok: false; reason: 'empty' | 'too-long' } {
  const value = content.trim();
  if (value.length === 0) return { ok: false, reason: 'empty' };
  if (value.length > CHECKLIST_FEEDBACK_MAX_CHARS) return { ok: false, reason: 'too-long' };
  return { ok: true, value };
}

/** 本地就地插入一条反馈：按 id 去重后保持 core 同序（写反馈返回后立即上屏，事件随后校正）。 */
export function insertChecklistFeedback(
  current: readonly ChecklistFeedback[],
  entry: ChecklistFeedback,
): ChecklistFeedback[] {
  if (current.some((existing) => existing.id === entry.id)) return [...current];
  return sortChecklistFeedback([...current, entry]);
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
