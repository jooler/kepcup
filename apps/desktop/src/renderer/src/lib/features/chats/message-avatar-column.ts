import type { Conversation } from '@kepcup/shared';
import { EXCHANGE_AVATAR_SPACER_CLASS, isExchangeConversation } from './exchange-message';

/**
 * 消息流左侧头像列（非消息行元素对齐）：
 * - Bot↔Bot 交换会话（bot_direct）：双侧头像 40px（size-10），见 exchange-message.ts；
 * - 项目组（project）：Bot / 团队对端成员的消息左侧带 28px 头像（size-7）。
 *
 * 消息流里的非气泡元素（卡片、提问卡、委派药丸、系统提示、状态行等）用同尺寸
 * 占位 + 同一个行内 gap（gap-2）让出头像列，左缘才能与气泡列对齐。单聊 / 卡片
 * 等无左侧头像列的场景返回 null，保持现状。
 */
export const COMPACT_AVATAR_SIZE_CLASS = 'size-7';
export const COMPACT_AVATAR_SPACER_CLASS = 'size-7 shrink-0';

/** 非消息行元素左侧要用的头像占位类；无左侧头像列时返回 null。 */
export function leftAvatarSpacerClass(
  conversation: Pick<Conversation, 'type'> | null | undefined,
): string | null {
  if (isExchangeConversation(conversation)) return EXCHANGE_AVATAR_SPACER_CLASS;
  if (conversation?.type === 'project') return COMPACT_AVATAR_SPACER_CLASS;
  return null;
}
