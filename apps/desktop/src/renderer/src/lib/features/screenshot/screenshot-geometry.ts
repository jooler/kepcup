/**
 * 截图框选的纯几何换算（overlay 渲染层用，node 单测）：
 * - 拖拽起止点（任意方向）→ 归一化、夹到窗口内的 CSS 像素矩形；
 * - CSS 像素选区 → 截图像素坐标（多屏 / Retina 下截图物理像素 ≠ 窗口 DIP/CSS 像素）。
 */

export interface ScreenshotPoint {
  x: number;
  y: number;
}

export interface ScreenshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotSize {
  width: number;
  height: number;
}

/** 小于该尺寸的选区视为误触（什么都不插入、不报错）。 */
export const MIN_SELECTION_CSS_PX = 4;

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function clampInt(value: number, min: number, max: number): number {
  return clamp(Math.round(finiteOrZero(value)), min, max);
}

/**
 * 归一化拖拽选区：支持反向拖拽（右→左 / 下→上），夹到视口内并取整；结果保证
 * `x/y >= 0`、`width/height >= 0`。
 */
export function normalizeSelection(
  start: ScreenshotPoint,
  end: ScreenshotPoint,
  bounds: ScreenshotSize,
): ScreenshotRect {
  const maxWidth = Math.max(0, finiteOrZero(bounds.width));
  const maxHeight = Math.max(0, finiteOrZero(bounds.height));
  const x1 = clamp(finiteOrZero(start.x), 0, maxWidth);
  const y1 = clamp(finiteOrZero(start.y), 0, maxHeight);
  const x2 = clamp(finiteOrZero(end.x), 0, maxWidth);
  const y2 = clamp(finiteOrZero(end.y), 0, maxHeight);
  const left = Math.round(Math.min(x1, x2));
  const top = Math.round(Math.min(y1, y2));
  const right = Math.round(Math.max(x1, x2));
  const bottom = Math.round(Math.max(y1, y2));
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export function isSelectionTooSmall(selection: ScreenshotRect): boolean {
  return selection.width < MIN_SELECTION_CSS_PX || selection.height < MIN_SELECTION_CSS_PX;
}

/**
 * 把窗口 CSS 像素选区换算成截图的物理像素裁剪矩形（用于 canvas drawImage）：
 * 比例 = 截图尺寸 / 窗口视口尺寸（HiDPI 下为 scaleFactor，多屏混合缩放各窗口单独
 * 计算）；夹在截图范围内并保证至少 1×1 像素。
 */
export function selectionToImageRect(
  selection: ScreenshotRect,
  viewport: ScreenshotSize,
  image: ScreenshotSize,
): ScreenshotRect {
  const imageWidth = Math.max(1, Math.round(finiteOrZero(image.width)));
  const imageHeight = Math.max(1, Math.round(finiteOrZero(image.height)));
  const viewportWidth = finiteOrZero(viewport.width) > 0 ? viewport.width : imageWidth;
  const viewportHeight = finiteOrZero(viewport.height) > 0 ? viewport.height : imageHeight;
  const scaleX = imageWidth / viewportWidth;
  const scaleY = imageHeight / viewportHeight;

  const selX = finiteOrZero(selection.x);
  const selY = finiteOrZero(selection.y);
  const selW = Math.max(0, finiteOrZero(selection.width));
  const selH = Math.max(0, finiteOrZero(selection.height));

  const left = clampInt(selX * scaleX, 0, imageWidth);
  const top = clampInt(selY * scaleY, 0, imageHeight);
  const right = clampInt((selX + selW) * scaleX, 0, imageWidth);
  const bottom = clampInt((selY + selH) * scaleY, 0, imageHeight);

  let width = right - left;
  let height = bottom - top;
  if (width < 1) width = 1;
  if (height < 1) height = 1;
  const x = Math.min(Math.max(0, left), Math.max(0, imageWidth - width));
  const y = Math.min(Math.max(0, top), Math.max(0, imageHeight - height));
  return {
    x,
    y,
    width: Math.min(width, imageWidth - x),
    height: Math.min(height, imageHeight - y),
  };
}
