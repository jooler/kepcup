import type { ConversationRecord, ImUserSummary, MemberRecord } from '@kepcup/chat-store';

/** 服务端限制：q trim 后 2–32 字符（按 Unicode 码点计，与 Go rune 数一致）。 */
export const MIN_USER_SEARCH_LENGTH = 2;
export const MAX_USER_SEARCH_LENGTH = 32;
export const USER_SEARCH_DEBOUNCE_MS = 300;

/** 搜索框里按 Enter 不应提交外层新建会话表单（取消防表单默认提交）。 */
export function preventSearchSubmitOnEnter(event: {
  key: string;
  isComposing?: boolean;
  preventDefault: () => void;
  stopPropagation?: () => void;
}): boolean {
  if (event.key !== 'Enter' || event.isComposing === true) return false;
  event.preventDefault();
  event.stopPropagation?.();
  return true;
}

export function normalizeSearchQuery(raw: string): string {
  return raw.trim();
}

export function searchQueryLength(raw: string): number {
  return Array.from(normalizeSearchQuery(raw)).length;
}

export type SearchQueryState = 'empty' | 'too-short' | 'too-long' | 'valid';

export function searchQueryState(raw: string): SearchQueryState {
  const length = searchQueryLength(raw);
  if (length === 0) return 'empty';
  if (length < MIN_USER_SEARCH_LENGTH) return 'too-short';
  if (length > MAX_USER_SEARCH_LENGTH) return 'too-long';
  return 'valid';
}

/** 多选模式下切换一个用户（已选则移除，未选则追加）。 */
export function toggleSelectedUser(
  selected: readonly ImUserSummary[],
  user: ImUserSummary,
): ImUserSummary[] {
  if (selected.some((item) => item.userId === user.userId)) {
    return selected.filter((item) => item.userId !== user.userId);
  }
  return [...selected, user];
}

export function removeSelectedUser(
  selected: readonly ImUserSummary[],
  userId: string,
): ImUserSummary[] {
  return selected.filter((item) => item.userId !== userId);
}

export type AddMembersMode = 'create-group' | 'add-members';

/**
 * 头栏右上角「+」的状态：
 * - 1:1（active，能解析到对端）→ create-group：选真人 + 对端建新群（原 1:1 保留）；
 * - 群聊（active，当前用户是群主 / 管理员且群管理能力可用）→ add-members：拉人进群；
 * - 自我会话 / 官方会话 / 已解散 / 普通群成员 → null（不显示「+」）。
 */
export function addMembersModeFor(
  conversation: ConversationRecord | null,
  members: readonly MemberRecord[],
  selfUserId: string | null,
  groupManagementAvailable = true,
): AddMembersMode | null {
  if (conversation === null || conversation.status !== 'active') return null;
  if (conversation.type === 'direct') {
    if (selfUserId === null) return null;
    const hasPeer = members.some(
      (member) => member.status === 'active' && member.userId !== selfUserId,
    );
    return hasPeer ? 'create-group' : null;
  }
  if (conversation.type === 'group') {
    if (!groupManagementAvailable) return null;
    return groupPermissions(conversation, members, selfUserId).canInvite ? 'add-members' : null;
  }
  return null;
}

/**
 * 「+」候选成员排除：自己 + 当前会话 active 成员（含 1:1 对端）；被移出 / 退群的成员
 * 不再排除，可从「+」重新邀请（服务端重新加入时重新记录 joined_seq 隔离之前历史）。
 */
export function addMembersExcludeIds(
  members: readonly MemberRecord[],
  selfUserId: string | null,
): string[] {
  const ids = new Set<string>();
  if (selfUserId !== null) ids.add(selfUserId);
  for (const member of members) {
    if (member.status === 'active') ids.add(member.userId);
  }
  return [...ids];
}

export interface GroupPermissions {
  isGroup: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  canEditInfo: boolean;
  canInvite: boolean;
  canLeave: boolean;
  canManageRoles: boolean;
  canChangeRole(target: MemberRecord): boolean;
  canTransferOwner(target: MemberRecord): boolean;
  canRemove(target: MemberRecord): boolean;
}

export interface GroupMemberActions {
  canChangeRole: boolean;
  canTransferOwner: boolean;
  canRemove: boolean;
  showSelfLabel: boolean;
}

/** 单个成员行展示哪些操作按钮（与 GroupPermissions 同口径，便于单独测试按钮可见性）。 */
export function memberActionsFor(
  perms: GroupPermissions,
  member: MemberRecord,
  selfUserId: string | null,
): GroupMemberActions {
  const isSelf = selfUserId !== null && member.userId === selfUserId;
  const canChangeRole = perms.canChangeRole(member);
  const canTransferOwner = perms.canTransferOwner(member);
  const canRemove = perms.canRemove(member);
  return {
    canChangeRole,
    canTransferOwner,
    canRemove,
    showSelfLabel: isSelf && !canChangeRole && !canRemove,
  };
}

/**
 * 群管理权限（与设计 §11.2 一致）：
 * - owner：改群信息、邀请、移除 admin/member、任命/撤销管理员、转让群主；
 * - admin：改群信息、邀请、移除普通成员（不能动 owner / 其它 admin）；
 * - 任何 active 成员（含 owner，owner 退群自动转让）：退出群聊；
 * - 不能操作自己（自退走「退出群聊」）。
 */
export function groupPermissions(
  conversation: ConversationRecord | null,
  members: readonly MemberRecord[],
  selfUserId: string | null,
): GroupPermissions {
  const isGroup =
    conversation !== null && conversation.type === 'group' && conversation.status === 'active';
  const selfMember =
    selfUserId === null
      ? null
      : (members.find((member) => member.userId === selfUserId && member.status === 'active') ??
        null);
  const isOwner =
    isGroup &&
    selfUserId !== null &&
    (conversation?.ownerUserId === selfUserId || selfMember?.role === 'owner');
  const isAdmin = isGroup && !isOwner && selfMember?.role === 'admin';
  const active = (target: MemberRecord): boolean => target.status === 'active';
  const canEditInfo = isOwner || isAdmin;
  const canInvite = isOwner || isAdmin;
  return {
    isGroup,
    isOwner,
    isAdmin,
    canEditInfo,
    canInvite,
    canLeave: isGroup && (selfMember !== null || isOwner),
    canManageRoles: isOwner,
    canChangeRole: (target) =>
      isOwner && active(target) && target.userId !== selfUserId && target.role !== 'owner',
    canTransferOwner: (target) =>
      isOwner && active(target) && target.userId !== selfUserId && target.role !== 'owner',
    canRemove: (target) =>
      (isOwner || isAdmin) &&
      active(target) &&
      target.userId !== selfUserId &&
      target.role !== 'owner' &&
      (isOwner || target.role === 'member'),
  };
}
