/**
 * 聊天消息列表「滚到底部」触发键：会话 id + 末条消息 localId + 是否游离窗口。
 *
 * 搜索跳转命中后窗口处于游离态（`connectIm.messagesDetached`）：仅替换窗口中段时末条
 * localId 可能不变；「回到最新消息」清位加载最新后，若跳转目标距最新 ≤ 一页、末条
 * localId 仍相同，也必须换键才能重新滚到底部。因此把游离态纳入键。
 */
export function connectChatBottomKey(
  conversationId: string | null,
  lastLocalId: string,
  detached: boolean,
): string {
  return `${conversationId ?? ''}:${lastLocalId}:${detached ? 'detached' : 'latest'}`;
}
