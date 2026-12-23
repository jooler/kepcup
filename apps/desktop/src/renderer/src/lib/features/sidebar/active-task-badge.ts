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
