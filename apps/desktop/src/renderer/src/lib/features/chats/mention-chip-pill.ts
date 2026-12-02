/**
 * 用户气泡里 @提及胶囊的外观（底色 + 前景覆盖）。
 *
 * 胶囊的名称色取被 @ 目标的强调色（MentionChip 的 `--mention-accent`），用户气泡
 * 的底色取当前会话 Bot 的强调色。是否要补底、要不要改前景，完全由「当前气泡的
 * 强调色」与「目标强调色」的关系决定（用户 2026-12-02 的口径）：
 *
 * | 气泡强调色 S | 目标强调色 T | 底色 | 前景覆盖 |
 * | --- | --- | --- | --- |
 * | 非自动固定色 | 同色固定色 | #fff | 无（原色在白底上可见） |
 * | 自动（mono） | 自动（mono） | 无 | var(--avatar-mono-contrast)（取反） |
 * | 非自动固定色 | 自动（mono） | 无 | #fff（不随主题变黑） |
 * | 非自动固定色 | 不同固定色 | 无 | 无（两种饱和色可区分） |
 * | 自动（mono） | 固定色 | 无 | 无（固定色在 mono 底上可见） |
 * | 项目组 primary 气泡 | 自动（mono） | var(--primary-foreground) | 无 |
 *
 * 两个倾向：① 尽量不补底——只有「同色固定」会撞成同色、以及项目组 primary 上
 * 的 mono 几乎不可见，这两种才给底色；② 当前 Bot 强调色非自动时，胶囊里尽量
 * 不出现黑色——目标自动（mono）时前景固定白色，而不是让 mono 随主题翻成黑。
 *
 * 与 df006714 不冲突：输入框胶囊、Bot 消息气泡里的胶囊至今无底色无边框；这里
 * 只作用于用户气泡。前景覆盖由 MentionChip 同时下发给名称（`--mention-accent`）
 * 与头像（fillOverride），头像眼睛取气泡底色（eyeOverride），视觉上是镂空。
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

/** 胶囊外观：背景色与前景覆盖（都是 CSS color / var()），null = 不处理。 */
export interface MentionChipAppearance {
  background: string | null;
  foreground: string | null;
}

/** 同色固定色胶囊的浅底（名称原色压回白底上可见）。 */
const SAME_COLOR_PILL = '#ffffff';
/** 自动「黑白」目标在自动「黑白」气泡上取反色：亮色浅字 / 暗色深字。 */
const MONO_ON_MONO_FOREGROUND = 'var(--avatar-mono-contrast)';
/** 无强调色的用户气泡（project 组）：取气泡前景色，即 primary 的反色。 */
const PRIMARY_BUBBLE_MONO_PILL = 'var(--primary-foreground)';
/** 当前 Bot 强调色非自动时，自动色目标一律用白色名称，不随主题变黑。 */
const WHITE_FOREGROUND = '#ffffff';

const DEFAULT_APPEARANCE: MentionChipAppearance = { background: null, foreground: null };

/**
 * 用户气泡里 @提及胶囊的外观；非用户气泡 / 非 Bot 胶囊返回全 null（DOM 与不再
 * 补底时逐像素一致）。
 */
export function mentionChipAppearance(
  accent: AccentColor | null,
  surface: MentionChipSurface | null,
): MentionChipAppearance {
  // 只有用户气泡里的 Bot 胶囊存在「名称色 = 被 @ 目标的强调色」这件事。
  if (surface === null || !surface.isUserBubble || accent === null) return DEFAULT_APPEARANCE;

  const bubble = surface.accent;
  // 项目组气泡（bg-primary）：只有 mono 会与 primary 撞到看不见，补 primary 反色底。
  if (bubble === null) {
    return accent.id === 'mono'
      ? { background: PRIMARY_BUBBLE_MONO_PILL, foreground: null }
      : DEFAULT_APPEARANCE;
  }

  const targetIsMono = accent.id === 'mono';
  const bubbleIsMono = bubble.id === 'mono';

  // 两者都是自动「黑白」：不补底，把目标头像 + 名称取反，两种主题下都可见。
  if (bubbleIsMono && targetIsMono) {
    return { background: null, foreground: MONO_ON_MONO_FOREGROUND };
  }
  // 当前 Bot 非自动、目标自动：目标一律白色（气泡自带底色，且不出现黑色）。
  if (!bubbleIsMono && targetIsMono) {
    return { background: null, foreground: WHITE_FOREGROUND };
  }
  // 两个固定色相同：名称与气泡同色，补白底让原色重新可读。
  if (!bubbleIsMono && !targetIsMono && bubble.id === accent.id) {
    return { background: SAME_COLOR_PILL, foreground: null };
  }
  // 其余（两个固定色不同 / mono 气泡上的固定色目标）：直接显示。
  return DEFAULT_APPEARANCE;
}
