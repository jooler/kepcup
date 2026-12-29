import type { MentionChipSurface } from './mention-chip-pill';

/**
 * Markdown 代码块（streamdown-svelte）的 shiki 主题对选择：`[页面亮色, 页面暗色]`。
 *
 * streamdown 运行时按页面 html.dark 取 `shikiTheme[dark ? 1 : 0]`；不传时为默认对
 * `['github-light', 'github-dark']`（token 跟随页面明暗）。用户气泡 / Bot↔Bot 交换
 * 会话发起方气泡的底色不是页面表面：
 *
 * - 自动「黑白」（--avatar-mono）与项目组 `bg-primary` 气泡的底色随主题取反
 *   （亮色主题深底浅字、暗色主题浅底深字）→ 反转主题对：页面亮用 github-dark，
 *   页面暗用 github-light，代码 token 与气泡前景一致。
 * - 固定强调色气泡（白字）在亮 / 暗主题下都是深底 → 两档都用 github-dark。
 *
 * 提问卡正文 `invertTheme`（卡片明暗取反）沿用同一「反转对」。
 */
export type MarkdownShikiThemePair = [string, string];

/** 页面主题对反转：页面亮（气泡 / 卡片深底）用 github-dark token。 */
export const INVERTED_SHIKI_THEME: MarkdownShikiThemePair = ['github-dark', 'github-light'];
/** 固定强调色气泡（白字）：亮 / 暗页面都配浅色 token 的深色主题。 */
export const DARK_SURFACE_SHIKI_THEME: MarkdownShikiThemePair = ['github-dark', 'github-dark'];

export interface MarkdownShikiThemeInput {
  invertTheme?: boolean;
  surface?: MentionChipSurface | null;
}

/**
 * 返回 Markdown 的 shikiTheme 双主题对；返回 undefined 表示走 streamdown 默认
 * 页面主题对（Bot 气泡、Wiki / 文件预览 / 消息全屏查看等页面表面宿主）。
 */
export function resolveMarkdownShikiTheme(
  input: MarkdownShikiThemeInput,
): MarkdownShikiThemePair | undefined {
  if (input.invertTheme) return INVERTED_SHIKI_THEME;
  const surface = input.surface;
  if (surface === null || surface === undefined || !surface.isUserBubble) return undefined;
  const accent = surface.accent;
  if (accent === null || accent.id === 'mono') return INVERTED_SHIKI_THEME;
  return DARK_SURFACE_SHIKI_THEME;
}
