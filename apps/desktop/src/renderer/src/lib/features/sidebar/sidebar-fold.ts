/**
 * 左栏分组「按条折叠」的判定（纯函数，可在 node 环境单测）。
 *
 * 规则（2027-01 改版）：
 * - 点击分组折叠：只隐藏「没有正在执行的任务、没有未读、不是当前打开的会话」的条目；
 * - 被隐藏的条目收到了新消息 / 拉起了新任务 / 被打开（出现任一显示信号）：立刻从
 *   隐藏集合移除、在分组中显示；
 * - 已显示的条目后来变成符合隐藏条件也不自动折叠——隐藏集合只在用户点折叠时重算；
 * - 分组标题右侧数字统计隐藏数（由隐藏集合与当前条目取交集得到）。
 *
 * 这里只做纯判定；隐藏集合本身存在 `sidebar-sections.ts`（`hiddenEntries`）。
 */

export interface FoldSignal {
  /** 条目 id：本地会话 / Connect 会话的 conversationId。 */
  id: string;
  /** 有未读 / @提及 / 待确认卡（正在查看的会话按无未读处理）。 */
  unread: boolean;
  /** 有正在执行的任务（任务数徽标 / 运行中）。 */
  runningTask: boolean;
  /** 是当前打开的会话。 */
  active: boolean;
}

/** 可以归入折叠（隐藏）的条目：没有未读、没有执行中任务、不是当前打开的会话。 */
export function isFoldEligible(signal: FoldSignal): boolean {
  return !signal.unread && !signal.runningTask && !signal.active;
}

/** 点击「折叠」时要隐藏的条目 id。没有符合条件的条目时为空（不进入折叠状态）。 */
export function foldHideIds(signals: readonly FoldSignal[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const signal of signals) {
    if (!isFoldEligible(signal)) continue;
    if (signal.id.length === 0 || seen.has(signal.id)) continue;
    seen.add(signal.id);
    ids.push(signal.id);
  }
  return ids;
}

/**
 * 已隐藏但出现了显示信号（新消息 / 新任务 / 被打开）的条目 id：应立刻从隐藏集合移除。
 * 隐藏集合里已不存在的条目（被删除 / 已移出分组）不在信号表里，原样忽略。
 */
export function foldRevealIds(
  hiddenIds: readonly string[],
  signals: readonly FoldSignal[],
): string[] {
  if (hiddenIds.length === 0) return [];
  const hidden = new Set(hiddenIds);
  const ids: string[] = [];
  for (const signal of signals) {
    if (!hidden.has(signal.id)) continue;
    if (isFoldEligible(signal)) continue;
    ids.push(signal.id);
  }
  return ids;
}

/** 本地会话的折叠判定输入（由组件从聊天 / 任务 / 待确认 / 选中状态汇总）。 */
export interface LocalFoldSignalInput {
  id: string;
  pendingCount: number;
  viewing: boolean;
  mentionCount: number;
  unreadCount: number;
  activeTaskCount: number;
  running: boolean;
  active: boolean;
}

/** 本地会话 → 折叠信号（与行徽标同源：待确认 / @提及 / 未读（查看中不算）/ 任务 / 当前打开）。 */
export function localFoldSignal(input: LocalFoldSignalInput): FoldSignal {
  return {
    id: input.id,
    unread:
      input.pendingCount > 0 ||
      (!input.viewing && (input.mentionCount > 0 || input.unreadCount > 0)),
    runningTask: input.activeTaskCount > 0 || input.running,
    active: input.active,
  };
}

/** Connect 会话 → 折叠信号（未读 / 当前打开）。 */
export function connectFoldSignal(input: {
  id: string;
  unreadCount: number;
  active: boolean;
}): FoldSignal {
  return {
    id: input.id,
    unread: input.unreadCount > 0,
    runningTask: false,
    active: input.active,
  };
}

/**
 * 分组内实际渲染的条目：隐藏集合里的条目一旦出现显示信号立刻显示（不等自动 reveal
 * 落库回来）；已显示的条目不在隐藏集合里，信号消失也不自动折回。
 */
export function filterFoldedRows<T extends { id: string }>(
  rows: readonly T[],
  hiddenIds: readonly string[],
  signalOf: (row: T) => FoldSignal,
): T[] {
  if (hiddenIds.length === 0) return [...rows];
  const hidden = new Set(hiddenIds);
  return rows.filter((row) => !hidden.has(row.id) || !isFoldEligible(signalOf(row)));
}

/**
 * 分组标题的折叠态与右侧数字：数字统计当前被隐藏的条目数（混排投影取交集后的
 * `hiddenIds`，不是组内总数）；没有混排投影时退回本地布局的折叠态。
 */
export function sectionFoldSummary(
  mixed: { readonly hiddenIds: readonly string[] } | undefined,
  fallbackFolded: boolean,
): { folded: boolean; hiddenCount: number } {
  if (mixed === undefined) return { folded: fallbackFolded, hiddenCount: 0 };
  return { folded: mixed.hiddenIds.length > 0, hiddenCount: mixed.hiddenIds.length };
}
