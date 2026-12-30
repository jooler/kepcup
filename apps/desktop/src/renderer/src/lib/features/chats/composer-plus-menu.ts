/**
 * Composer「+」下拉菜单的纯状态机（打开 / 关闭、emoji 下级容器、Esc 分层、
 * 选择本地文件后收起）。DOM 与事件接线在 Composer.svelte，逻辑在这里单测。
 */

export interface PlusMenuState {
  menuOpen: boolean;
  emojiPickerOpen: boolean;
}

export const CLOSED_PLUS_MENU: PlusMenuState = {
  menuOpen: false,
  emojiPickerOpen: false,
};

/** 点「+」：已开则整体收起（含下级 emoji 容器），未开则打开菜单。 */
export function togglePlusMenu(state: PlusMenuState): PlusMenuState {
  if (state.menuOpen) return CLOSED_PLUS_MENU;
  return { menuOpen: true, emojiPickerOpen: false };
}

export function closePlusMenu(): PlusMenuState {
  return CLOSED_PLUS_MENU;
}

/** 点 emoji 条目右侧「>」：切换完整 emoji 选择器（菜单未开时一并打开菜单）。 */
export function toggleEmojiPicker(state: PlusMenuState): PlusMenuState {
  if (!state.menuOpen) return { menuOpen: true, emojiPickerOpen: true };
  return { ...state, emojiPickerOpen: !state.emojiPickerOpen };
}

/** 点「选择本地文件」：菜单与下级容器一起收起（随后由调用方弹文件选择框）。 */
export function pickFileFromPlusMenu(): PlusMenuState {
  return CLOSED_PLUS_MENU;
}

/** 点「截图」：菜单与下级容器一起收起（随后由调用方拉起截屏框选）。 */
export function pickScreenshotFromPlusMenu(): PlusMenuState {
  return CLOSED_PLUS_MENU;
}

/** 点击 emoji 时可能携带的修饰键（PointerEvent / MouseEvent 均具备）。 */
export interface ModifierClickEvent {
  metaKey?: boolean;
  ctrlKey?: boolean;
}

/** 按住 Command（macOS）/ Ctrl（Windows·Linux）点 emoji：只插入不关闭菜单，便于连续选多个。 */
export function shouldKeepPlusMenuOpen(event: ModifierClickEvent | null | undefined): boolean {
  return Boolean(event?.metaKey || event?.ctrlKey);
}

export interface PickEmojiOptions {
  /** 为 true 时保持菜单（含下级 emoji 容器）打开，供连续插入。 */
  keepOpen?: boolean;
}

/**
 * 选中任一 emoji：默认插入光标位置后菜单与下级容器一起收起；
 * `keepOpen` 时保持当前菜单状态不变（按住 Cmd/Ctrl 连续插入）。
 */
export function pickEmojiFromPlusMenu(
  state: PlusMenuState = CLOSED_PLUS_MENU,
  options: PickEmojiOptions = {},
): PlusMenuState {
  if (options.keepOpen && state.menuOpen) return state;
  return CLOSED_PLUS_MENU;
}

export type PlusMenuEscapeFocus = 'emoji-more' | 'trigger' | null;

/**
 * Esc 分层：先关下级 emoji 容器（焦点回到「>」），再关菜单（焦点回到「+」触发键）。
 * 两层都没开时返回 null，由上层 Esc 仲裁继续处理。
 */
export function escapePlusMenu(state: PlusMenuState): {
  state: PlusMenuState;
  focus: PlusMenuEscapeFocus;
} {
  if (state.emojiPickerOpen) {
    return { state: { ...state, emojiPickerOpen: false }, focus: 'emoji-more' };
  }
  if (state.menuOpen) {
    return { state: CLOSED_PLUS_MENU, focus: 'trigger' };
  }
  return { state, focus: null };
}
