import type { ConversationType } from '@kepcup/shared';
import { EXCHANGE_AVATAR_SPACER_CLASS } from './exchange-message';

/**
 * 状态行头像尺寸：与消息行左侧头像列同宽，状态文字才能和上方气泡左缘对齐。
 * 单聊 / 项目组 / 卡片等用 28px（消息行 assistant 头像 size-7），Bot 间交换
 * 会话两侧头像都是 40px（size-10），状态行跟着用同一档。
 */
export function runStatusAvatarSizeClass(type: ConversationType | null | undefined): string {
  return type === 'bot_direct' ? EXCHANGE_AVATAR_SPACER_CLASS : 'size-7 shrink-0';
}

/** 首字母占位的字号：跟随上面的尺寸档（40px → 20px，28px → text-sm）。 */
export function runStatusAvatarFallbackClass(type: ConversationType | null | undefined): string {
  return type === 'bot_direct' ? 'text-[20px]' : 'text-sm';
}

/** 只需要会话 id 与类型；`ConversationView` 与测试里的字面量都能传。 */
interface RunStatusConversationLike {
  id: string;
  type: ConversationType;
}

/**
 * 状态行所属会话：优先取当前 ChatSession 打开的视图，其次才是侧栏会话列表。
 *
 * 看板卡片 / 委派交换会话用独立的后台 `ChatSession` 渲染 MessageList，
 * `chat.current` 仍是主区会话，`chat.conversations` 又不收 `card` / `bot_direct`
 * （见 chat store 的 `#upsertConversation`）——只看主区会拿不到交换会话的
 * `bot_direct`，状态行头像退回 28px，与同视图 40px 的消息头像错位。
 */
export function resolveRunStatusConversation<T extends RunStatusConversationLike>(
  runConversationId: string | null,
  sessionConversation: T | null | undefined,
  conversations: readonly T[],
): T | null {
  if (
    sessionConversation !== null &&
    sessionConversation !== undefined &&
    sessionConversation.id === runConversationId
  ) {
    return sessionConversation;
  }
  return conversations.find((conversation) => conversation.id === runConversationId) ?? null;
}
