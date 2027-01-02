/**
 * 左栏「从对话列表移除」的隐藏键纯逻辑（本地会话用 `conversations.archived_at`，
 * 这里覆盖不进 core `conversations` 表的条目）：
 * - Connect 真人会话（本地 chat-store，键 `connect:<conversationId>`）；
 * - team-server 会话与名册行（远端来源，键 `team:<serverHash>:conversation:<id>`
 *   / `team:<serverHash>:bot:<botId>` / `team:<serverHash>:member:<memberId>`）。
 *
 * 移除 = 纯隐藏：不删任何数据（消息、会话记录、未读、联系人 / 好友关系、附件等
 * 全部保留），只是不进左栏列表；从通讯录 / 搜索打开该会话、或该会话收到别人
 * 的新可见消息时清掉隐藏键即回到列表。持久化在 sidebar-hidden.svelte.ts
 * （IndexedDB，按设备）。
 */

export const CONNECT_ENTRY_PREFIX = 'connect:';
export const TEAM_ENTRY_PREFIX = 'team:';

/** 隐藏状态查询（sidebar-hidden store 的 isHidden）。 */
export type HiddenEntryLookup = (entryKey: string) => boolean;

/** Connect 会话的隐藏键。 */
export function connectEntryKey(conversationId: string): string {
  return `${CONNECT_ENTRY_PREFIX}${conversationId}`;
}

/** team-server 会话行的隐藏键。 */
export function teamConversationEntryKey(serverHash: string, conversationId: string): string {
  return `${TEAM_ENTRY_PREFIX}${serverHash}:conversation:${conversationId}`;
}

/** team-server 名册行（尚无会话的 Bot / 真人）的隐藏键。 */
export function teamRosterEntryKey(serverHash: string, kind: 'bot' | 'member', id: string): string {
  return `${TEAM_ENTRY_PREFIX}${serverHash}:${kind}:${id}`;
}

/** team-server 右栏 / 右键菜单目标的种类（会话行 / 名册 Bot / 名册真人）。 */
export type TeamSidebarMenuTarget =
  | { kind: 'conversation'; serverHash: string; conversationId: string }
  | { kind: 'bot'; serverHash: string; botId: string }
  | { kind: 'member'; serverHash: string; memberId: string };

/** 右键菜单目标对应的隐藏键。 */
export function teamSidebarMenuEntryKey(target: TeamSidebarMenuTarget): string {
  switch (target.kind) {
    case 'conversation':
      return teamConversationEntryKey(target.serverHash, target.conversationId);
    case 'bot':
      return teamRosterEntryKey(target.serverHash, 'bot', target.botId);
    default:
      return teamRosterEntryKey(target.serverHash, 'member', target.memberId);
  }
}

/** 打开团队会话时要清掉的隐藏键：会话行本身 + 它对应的 Bot / 真人名册键。 */
export function teamEntryKeysToRestore(
  serverHash: string,
  conversation: {
    id: string;
    type: string;
    directBotId?: string | null;
    peerPrincipalIds?: readonly string[] | null;
  },
): string[] {
  const keys = [teamConversationEntryKey(serverHash, conversation.id)];
  if (conversation.type === 'direct' && typeof conversation.directBotId === 'string') {
    keys.push(teamRosterEntryKey(serverHash, 'bot', conversation.directBotId));
  }
  if (conversation.type === 'dm') {
    for (const peer of conversation.peerPrincipalIds ?? []) {
      keys.push(teamRosterEntryKey(serverHash, 'member', peer));
    }
  }
  return keys;
}

/** team-server 会话行过滤：去掉已从对话列表移除（隐藏）的行。 */
export function visibleTeamConversations<T extends { id: string }>(
  serverHash: string,
  conversations: readonly T[],
  isHidden: HiddenEntryLookup,
): T[] {
  return conversations.filter(
    (conversation) => !isHidden(teamConversationEntryKey(serverHash, conversation.id)),
  );
}

/** team-server 名册行过滤（bot / member）：去掉已隐藏的名册条目。 */
export function visibleTeamRosterEntries<T extends { id: string }>(
  serverHash: string,
  kind: 'bot' | 'member',
  entries: readonly T[],
  isHidden: HiddenEntryLookup,
): T[] {
  return entries.filter((entry) => !isHidden(teamRosterEntryKey(serverHash, kind, entry.id)));
}
