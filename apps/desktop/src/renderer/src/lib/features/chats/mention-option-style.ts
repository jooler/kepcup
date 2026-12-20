/**
 * @ 提及候选行（主对话 Composer 弹层与项目组 ProjectComposeBar 列表）共用的
 * 高亮样式与选中态切换。
 *
 * 为什么不用 `bg-accent`：亮色主题下 `--accent`（L 0.97）与弹层底色
 * `--background`（L 0.975）几乎同值，键盘选中行完全看不出来。这里改用列表
 * 专用的 `--list-hover` / `--list-selected`：hover 用贴近弹层的浅/深灰，键盘
 * 选中行按主题亮度反差取反——亮色纯黑底 + 浅色前景、暗色纯白底 + 深色前景
 * （无左侧指示条/border）并与字重叠加；hover 只在未选中行生效，避免 hover
 * 盖掉选中态。
 */
export const MENTION_OPTION_BASE_CLASS =
  'flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-sm transition-colors';
export const MENTION_OPTION_HOVER_CLASS = 'hover:bg-list-hover';
/** 选中行：选中底色（亮色黑底浅字 / 暗色白底深字）+ 字重（无左侧指示条，也不改变行内对齐）。 */
export const MENTION_OPTION_SELECTED_CLASS = 'mention-option-selected bg-list-selected font-medium';
export const MENTION_OPTION_SELECTED_TOKENS = MENTION_OPTION_SELECTED_CLASS.split(' ');
export const MENTION_OPTION_NAME_CLASS = 'mention-option-name';
export const MENTION_OPTION_BADGE_CLASS = 'shrink-0 text-xs text-muted-foreground';
/** 选中行徽标同步改用选中前景 token（亮色浅字 / 暗色深字）以保住文字对比度。 */
export const MENTION_OPTION_BADGE_SELECTED_CLASS = 'text-list-selected-foreground/80';

export interface MentionOptionClassList {
  toggle(token: string, force?: boolean): void;
}

export interface MentionOptionElement {
  classList: MentionOptionClassList;
}

/** 行 class：选中态不挂 hover 底色，避免鼠标悬停时把选中底色盖成 hover 底色。 */
export function mentionOptionClass(selected: boolean): string {
  return selected
    ? `${MENTION_OPTION_BASE_CLASS} ${MENTION_OPTION_SELECTED_CLASS}`
    : `${MENTION_OPTION_BASE_CLASS} ${MENTION_OPTION_HOVER_CLASS}`;
}

/** 纯 DOM 弹层（Composer）逐行切换选中态，与 Svelte 侧共用同一组 token。 */
export function applyMentionOptionSelection(
  option: MentionOptionElement | null,
  badge: MentionOptionElement | null,
  selected: boolean,
): void {
  if (option !== null) {
    option.classList.toggle(MENTION_OPTION_HOVER_CLASS, !selected);
    for (const token of MENTION_OPTION_SELECTED_TOKENS) {
      option.classList.toggle(token, selected);
    }
  }
  if (badge !== null) {
    badge.classList.toggle(MENTION_OPTION_BADGE_SELECTED_CLASS, selected);
    badge.classList.toggle('text-muted-foreground', !selected);
  }
}

export function mentionOptionBadgeClass(selected: boolean): string {
  return selected
    ? `shrink-0 text-xs ${MENTION_OPTION_BADGE_SELECTED_CLASS}`
    : MENTION_OPTION_BADGE_CLASS;
}
