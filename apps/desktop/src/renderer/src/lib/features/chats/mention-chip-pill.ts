/**
 * 用户气泡里 @提及胶囊的兜底浅底。
 *
 * 胶囊的名称色取被 @ 目标的强调色（MentionChip 的 `--mention-accent`），而用户
 * 气泡的底色取当前会话 Bot 的强调色。两者相同时（在 A 的私聊里 @A）名称与底色
 * 完全一致；即便不同色，两个饱和色叠在一起也常对比不足（用户实测：红气泡上的
 * 橙色名称几乎看不见）。所以用户气泡内的 Bot 胶囊**一律**给「头像 + 名称」补
 * 最小圆角与浅底，不再逐个比色。
 *
 * 与 df006714 不冲突：那一笔按用户要求去掉了胶囊**无条件**的底色与边框，输入框
 * 胶囊与 Bot 消息气泡里的胶囊至今保持无底色无边框；这里只作用于用户气泡。
 *
 * 取色规则（对应用户原话「给@对象那部分添加白色背景，自动强调色的添加反色背景」）：
 * - 固定色（red / orange / amber …）：背景纯白——固定色气泡上的文字一律白色，
 *   白底让名称重新可读。
 * - 自动色（`mono`）：黑白色的 hex 是随主题翻转的 `var(--avatar-mono)`，白底在
 *   暗色主题下会让白字压白底，所以取它的反色 `--avatar-mono-contrast`（亮色下
 *   浅、暗色下深），保证胶囊文字始终可见。
 * - 项目组用户气泡没有单一 Bot 强调色（走 `bg-primary` + `text-primary-foreground`），
 *   此时 `mono` 胶囊（亮色下 0.35 深灰）压在 primary（亮色下 0.205 近黑）上同样
 *   几乎不可见：用气泡前景色 `--primary-foreground`（primary 的反色）兜底。
 *   其它强调色在 primary 上对比足够，保持 null（用户没要求扩到这里）。
 * - 其余情况（Bot 气泡、非 Bot 胶囊）一律 null，胶囊保持无底色无边框。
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

/** 固定色胶囊的浅底（固定色填充上的文字一律白色，白底让名称可见）。 */
const FIXED_COLOR_PILL = '#ffffff';
/** 自动「黑白」胶囊取反色：亮色主题浅底 + 深字，暗色主题深底 + 浅字。 */
const MONO_PILL = 'var(--avatar-mono-contrast)';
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
    // 单聊 / 交换会话：不比较 hex，一律补底（不同饱和色也可能对比不足）。
    // mono 的 hex 是 var(--avatar-mono)：亮/暗主题下黑白互换，必须用对比色而不是白。
    return accent.id === 'mono' ? MONO_PILL : FIXED_COLOR_PILL;
  }

  // 项目组气泡（bg-primary）：只有 mono 会与 primary 撞到看不见。
  return accent.id === 'mono' ? PRIMARY_BUBBLE_MONO_PILL : null;
}
