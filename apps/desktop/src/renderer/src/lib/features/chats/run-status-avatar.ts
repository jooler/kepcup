import type { ConversationType } from '@kepcup/shared';

/**
 * 状态行头像尺寸：与消息行左侧头像列同宽，状态文字才能和上方气泡左缘对齐。
 * 单聊 / 项目组 / 卡片等用 28px（消息行 assistant 头像 size-7），Bot 间交换
 * 会话两侧头像都是 40px（size-10），状态行跟着用同一档。
 */
export function runStatusAvatarSizeClass(type: ConversationType | null | undefined): string {
  return type === 'bot_direct' ? 'size-10 shrink-0' : 'size-7 shrink-0';
}

/** 首字母占位的字号：跟随上面的尺寸档（40px → 20px，28px → text-sm）。 */
export function runStatusAvatarFallbackClass(type: ConversationType | null | undefined): string {
  return type === 'bot_direct' ? 'text-[20px]' : 'text-sm';
}
