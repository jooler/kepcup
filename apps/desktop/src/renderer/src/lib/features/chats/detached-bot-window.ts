import type { EndpointKind } from '@kepcup/shared';
import type { ConversationView } from '$lib/stores/chat.svelte';

/**
 * 左栏 Bot 条目双击 → 摘出独立对话窗口的准入判定（纯逻辑，便于单测）：
 * - 只桌面端（web / 手机壳没有多窗口）；
 * - 只单 Bot 直聊（project / dm / card / bot_direct 不是「某一个 Bot 的对话」）；
 * - 已删除的 Bot 占位行不开窗（左栏本身已过滤，这里再兜一道）；
 * - 标题取 Bot 名，空名回退 id（与左栏显示口径一致）。
 */
export interface DetachedBotWindowRequest {
  botId: string;
  conversationId: string;
  title: string;
}

export function detachedBotWindowRequest(
  conversation: Pick<ConversationView, 'id' | 'type' | 'directBotId' | 'bot'>,
  endpointKind: EndpointKind,
): DetachedBotWindowRequest | null {
  if (endpointKind !== 'desktop') return null;
  if (conversation.type !== 'direct') return null;
  if (conversation.bot !== undefined && conversation.bot !== null) {
    if (conversation.bot.status === 'deleted') return null;
  }
  const botId = conversation.directBotId ?? conversation.bot?.id ?? '';
  if (botId.length === 0) return null;
  const name = (conversation.bot?.name ?? '').trim();
  return {
    botId,
    conversationId: conversation.id,
    title: name.length > 0 ? name : botId,
  };
}
