/**
 * 左栏「团队服务端」分组折叠的纯逻辑（可在 node 环境单测）。
 *
 * 形态对齐「Bot 对话」分组（BotPairsSection）：每个服务端一个可点标题，点击整组
 * 收起 / 展开；折叠只记住本次会话的界面状态（默认展开，不跨重启），
 * 「按服务端折叠」= 每个 serverHash 独立记录，互不影响。
 *
 * 与 `sidebar/sidebar-fold.ts` 的「分组按条折叠」口径不同，不要合并：
 * - 这里（团队服务端）：整组收起 / 展开；标题数字 = 该服务端的条目总数（会话行 +
 *   名册），折叠期间新来的条目不会自动把服务端展开；
 * - sidebar-fold：按条隐藏；标题数字 = 当前隐藏的条目数，且有未读 / 执行中任务 /
 *   当前打开条目的行始终显示，新消息与新任务会立刻把它们从隐藏中移出。
 */

export type TeamServerFoldMap = Readonly<Record<string, boolean>>;

/** 指定服务端是否折叠（空 hash / 未知服务端视为展开）。 */
export function isTeamServerFolded(fold: TeamServerFoldMap, serverHash: string): boolean {
  return serverHash.length > 0 && fold[serverHash] === true;
}

/** 切换指定服务端的折叠态；返回新对象（未命中时为原值拷贝）。 */
export function toggleTeamServerFold(
  fold: TeamServerFoldMap,
  serverHash: string,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...fold };
  if (serverHash.length === 0) return next;
  if (next[serverHash] === true) delete next[serverHash];
  else next[serverHash] = true;
  return next;
}

/**
 * 清理已不在分组里的服务端折叠记录（服务端被移除 / 登出后不残留）。
 * 没有变化时返回原对象（调用方据此判断是否写回，避免无谓更新）。
 */
export function pruneTeamServerFold(
  fold: TeamServerFoldMap,
  presentHashes: readonly string[],
): TeamServerFoldMap {
  const keys = Object.keys(fold);
  if (keys.length === 0) return fold;
  const present = new Set(presentHashes);
  let changed = false;
  const next: Record<string, boolean> = {};
  for (const key of keys) {
    if (present.has(key)) next[key] = fold[key] === true;
    else changed = true;
  }
  return changed ? next : fold;
}

/**
 * 服务端是否已连接。展开分支只在 `connected` 时渲染会话行与名册；其余状态只显示
 * 「未连接」占位——折叠标题的计数 / 未读也以它为同一口径。
 */
export function isTeamServerConnected(status: string): boolean {
  return status === 'connected';
}

export interface TeamServerRosterCounts {
  bots: number;
  members: number;
  projects: number;
}

/** 服务端分组下的条目总数（会话行 + 名册行）：折叠时显示在标题右侧。 */
export function teamServerEntryCount(rowCount: number, roster: TeamServerRosterCounts): number {
  return rowCount + roster.bots + roster.members + roster.projects;
}

export interface TeamUnreadRowLike {
  unreadCount?: number | null;
  mentionCount?: number | null;
}

function nonNegativeInt(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/**
 * 折叠后标题上的未读聚合，与行内角标同口径：
 * - @ 提及：所有条目都计入（行内 @ 角标不因正在查看而隐藏）；
 * - 未读数：跳过正在查看的条目（行内未读角标在查看中不显示）。
 */
export function teamServerUnreadSummary<T extends TeamUnreadRowLike>(
  rows: readonly T[],
  isViewing: (row: T) => boolean = () => false,
): { mentions: number; unread: number } {
  let mentions = 0;
  let unread = 0;
  for (const row of rows) {
    mentions += nonNegativeInt(row.mentionCount);
    if (!isViewing(row)) unread += nonNegativeInt(row.unreadCount);
  }
  return { mentions, unread };
}

export interface TeamServerFoldSummaryInput<R extends TeamUnreadRowLike = TeamUnreadRowLike> {
  /** 服务端连接状态（见 isTeamServerConnected）。 */
  status: string;
  /** 该服务端当前是否折叠（图标态时调用方传 false）。 */
  folded: boolean;
  rows: readonly R[];
  roster: TeamServerRosterCounts;
  isViewing?: (row: R) => boolean;
}

export interface TeamServerFoldHeader {
  /** 折叠时标题右侧的条目数；null = 不显示。 */
  entryCount: number | null;
  /** 折叠时标题上的未读汇总；null = 不显示。 */
  unread: { mentions: number; unread: number } | null;
}

/**
 * 折叠标题上的计数与未读汇总（空态 / 断线态均不显示）。
 *
 * 断线与展开分支同一口径：非 connected 时离线缓存里的行（含 unreadCount）并未
 * 渲染在界面上，只显示「未连接」占位，折叠标题也不能统计它们。
 */
export function teamServerFoldHeader<R extends TeamUnreadRowLike>(
  input: TeamServerFoldSummaryInput<R>,
): TeamServerFoldHeader {
  const { status, folded, rows, roster, isViewing } = input;
  if (!folded || !isTeamServerConnected(status)) {
    return { entryCount: null, unread: null };
  }
  const total = teamServerEntryCount(rows.length, roster);
  return {
    entryCount: total > 0 ? total : null,
    unread: teamServerUnreadSummary(rows, isViewing),
  };
}
