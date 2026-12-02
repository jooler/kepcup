/**
 * 用户气泡里 @提及胶囊的「同色兜底」浅底。
 *
 * 胶囊的名称色取被 @ 目标的强调色（MentionChip 的 `--mention-accent`），而用户
 * 气泡的底色取当前会话 Bot 的强调色——两者相同时（最常见：在 A 的私聊里 @A）
 * 名称与底色完全一致，视觉上不可见。这里只在**同色**时给「头像 + 名称」补一个
 * 最小圆角与浅底，让名称重新可见。
 *
 * 与 df006714 不冲突：那一笔按用户要求去掉了胶囊**无条件**的底色与边框（输入框
 * 胶囊、不同强调色的气泡至今保持无底色无边框）；这里只在用户气泡内、且名称色
 * 与气泡底色撞色时才出现，属例外而不是恢复旧样式。
 *
 * 取色规则（对应用户原话「如果两者强调色都是自动，背景色就取强调色的反色」）：
 * - 两边都是「黑白」（`mono`）：黑白色的 hex 是随主题翻转的 `var(--avatar-mono)`，
 *   反色即 `--avatar-mono-contrast`（亮色下浅、暗色下深），保证胶囊文字始终可见。
 * - 两边是同一个固定色：背景纯白——固定色填充上的文字一律白色，换成白底即可
 *   让同色的名称重新可读。
 * - 项目组用户气泡没有单一 Bot 强调色（走 `bg-primary` + `text-primary-foreground`），
 *   此时 `mono` 胶囊（亮色下 0.35 深灰）压在 primary（亮色下 0.205 近黑）上同样
 *   几乎不可见：用气泡前景色 `--primary-foreground`（primary 的反色）兜底。
 *   其它强调色在 primary 上对比足够，不动。
 * - 其余情况（不同色、Bot 气泡、非 Bot 胶囊）一律 null，胶囊保持无底色无边框。
 */
import type { AccentColor } from '$lib/avatars/presets';

/** 胶囊所在的气泡表面：气泡底色对应的强调色与它是不是用户气泡。 */
export interface MentionChipSurface {
  /**
   * 气泡底色对应的强调色；null = 没有单一强调色的用户气泡（项目组，走
   * `bg-primary` + `text-primary-foreground`）。
   */
  accent: AccentColor | null;
  isUserBubble: boolean;
}

/** 固定色同色时的浅底（固定色填充上的文字一律白色，白底让同色名称可见）。 */
const FIXED_SAME_COLOR_PILL = '#ffffff';
/** 双「黑白」时取反色：亮色主题浅底 + 深字，暗色主题深底 + 浅字。 */
const MONO_SAME_COLOR_PILL = 'var(--avatar-mono-contrast)';
/** 无强调色的用户气泡（project 组）：取气泡前景色，即 primary 的反色。 */
const PRIMARY_BUBBLE_MONO_PILL = 'var(--primary-foreground)';

/**
 * 胶囊需要的浅底（CSS color / var()）；null = 不加底色，DOM 与现在完全一致。
 */
export function mentionChipPillBackground(
  accent: AccentColor | null,
  surface: MentionChipSurface | null,
): string | null {
  // 只有用户气泡里的 Bot 胶囊存在「名称色 = 被 @ 目标的强调色」这件事。
  if (surface === null || !surface.isUserBubble || accent === null) return null;

  if (surface.accent !== null) {
    // 不同色时名称本身就能与气泡底色区分，按 df006714 保持无底色无边框。
    if (surface.accent.hex !== accent.hex) return null;
    // mono 的 hex 是 var(--avatar-mono)：亮/暗主题下黑白互换，必须用对比色而不是白。
    return accent.id === 'mono' ? MONO_SAME_COLOR_PILL : FIXED_SAME_COLOR_PILL;
  }

  // 项目组气泡（bg-primary）：只有 mono 会与 primary 撞到看不见。
  return accent.id === 'mono' ? PRIMARY_BUBBLE_MONO_PILL : null;
}
