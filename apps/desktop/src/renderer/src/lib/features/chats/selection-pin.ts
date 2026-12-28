/**
 * 选中文本浮动工具栏的尺寸与定位计算（纯函数）。
 *
 * 尺寸按工具栏外框（border-box，含 1px 边框）计：基础两个按钮（pin + copy）
 * 为 size-6 按钮各 24px + gap-0.5 2px + p-1 左右各 4px + 左右边框 2px = 60px，
 * 高度为按钮 24px + p-1 上下各 4px + 上下边框 2px = 34px；「追加到便签」
 * 「插入到输入框」每多渲染一个按钮加一个按钮宽 + 间距 26px。
 *
 * 定位：水平居中于选区、默认出现在选区上方，贴顶时翻到下方，整体夹在
 * 视口内（四周留 8px）。
 */
export const SELECTION_TOOLBAR_WIDTH = 60;
export const SELECTION_TOOLBAR_BUTTON_STEP = 26;
export const SELECTION_TOOLBAR_HEIGHT = 34;

export function selectionToolbarWidth(options: { notes: boolean; insert: boolean }): number {
  return (
    SELECTION_TOOLBAR_WIDTH +
    (options.notes ? SELECTION_TOOLBAR_BUTTON_STEP : 0) +
    (options.insert ? SELECTION_TOOLBAR_BUTTON_STEP : 0)
  );
}

export interface SelectionRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function placeSelectionToolbar(
  selection: SelectionRectLike,
  viewportWidth: number,
  viewportHeight: number,
  toolbarWidth: number,
  toolbarHeight: number,
): { x: number; y: number } {
  const x = Math.min(
    Math.max((selection.left + selection.right) / 2 - toolbarWidth / 2, 8),
    Math.max(8, viewportWidth - toolbarWidth - 8),
  );
  const maxY = Math.max(8, viewportHeight - toolbarHeight - 8);
  const above = selection.top - toolbarHeight - 6;
  const y = above >= 8 ? above : selection.bottom + 6;
  return { x, y: Math.min(Math.max(y, 8), maxY) };
}
