import { avatarOnFillForeground, resolveAccentColor } from '../../avatars/presets';

export interface ActiveTaskBadgePaint {
  /** 背景：该 Bot 当前解析后的强调色（mono 是随主题翻转的 var()）。 */
  background: string;
  /** 前景：mono 用对比变量随主题取反；其余固定色一律白色。 */
  foreground: string;
}

/**
 * 左栏条目右上角「进行中任务」chip 的配色。
 *
 * 强调色回退链与头像一致（显式 accentColor → 预置头像内嵌色 → mono）；前景复用
 * avatarOnFillForeground 的既有规则：mono（自动黑白）按实际主题色取反，其余色一律白。
 */
export function activeTaskBadgePaint(
  accentColor: string | null | undefined,
  avatar: string | null | undefined,
): ActiveTaskBadgePaint {
  const accent = resolveAccentColor(accentColor, avatar);
  return {
    background: accent.hex,
    foreground: avatarOnFillForeground(accent),
  };
}

/** 进行中任务按 Bot 归属、跨对话聚合的最小输入面。 */
export interface ActiveTaskConversation {
  type: string;
  bot?: { id: string } | null;
  directBotId?: string | null;
}

/**
 * 左栏条目对应的「进行中任务」Bot id；`null` 表示该行不显示任务徽标。
 *
 * 只挂单聊 Bot 行：dm / 项目组行没有「一个 Bot 的任务」语义。展开态与图标态
 * （只剩头像）共用，避免两处判定漂移。
 */
export function activeTaskBotIdOf(conversation: ActiveTaskConversation): string | null {
  if (conversation.type === 'dm' || conversation.type === 'project') return null;
  return conversation.bot?.id ?? conversation.directBotId ?? null;
}
