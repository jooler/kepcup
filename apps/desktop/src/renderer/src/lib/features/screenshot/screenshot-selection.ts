import {
  MIN_SELECTION_CSS_PX,
  type ScreenshotPoint,
  type ScreenshotRect,
  type ScreenshotSize,
} from './screenshot-geometry';
import type { ScreenshotWindowCandidate } from './screenshot-types';

/**
 * 截图 overlay 选区交互的纯逻辑（不依赖 DOM，便于 node 单测）：
 * - 8 个拖拽控制点（四角 + 四边中点）的坐标、命中测试与拖拽缩放；
 * - 选区整体拖动与边界夹取；
 * - 工具栏 / 尺寸标签的避让定位；
 * - 悬停应用窗口候选选区（把全局 DIP 窗口矩形换算到当前显示器 overlay 视口坐标）。
 */

export type SelectionHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const SELECTION_HANDLES: readonly SelectionHandle[] = [
  'nw',
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
];

/** 控制点命中半径（CSS px，略大于可视尺寸，便于拖拽）。 */
export const HANDLE_HIT_RADIUS = 9;
/** 控制点可视边长（CSS px）。 */
export const HANDLE_SIZE = 7;
/** 工具栏与选区 / 视口边缘的间距（CSS px）。 */
export const TOOLBAR_GAP = 10;
export const VIEWPORT_MARGIN = 8;

const HANDLE_CURSORS: Record<SelectionHandle, string> = {
  nw: 'nwse-resize',
  n: 'ns-resize',
  ne: 'nesw-resize',
  e: 'ew-resize',
  se: 'nwse-resize',
  s: 'ns-resize',
  sw: 'nesw-resize',
  w: 'ew-resize',
};

export function handleCursor(handle: SelectionHandle): string {
  return HANDLE_CURSORS[handle];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** 某个控制点在选区矩形里的 CSS 坐标（左上角为原点）。 */
export function handlePoint(rect: ScreenshotRect, handle: SelectionHandle): ScreenshotPoint {
  const left = rect.x;
  const top = rect.y;
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const midX = rect.x + rect.width / 2;
  const midY = rect.y + rect.height / 2;
  switch (handle) {
    case 'nw':
      return { x: left, y: top };
    case 'n':
      return { x: midX, y: top };
    case 'ne':
      return { x: right, y: top };
    case 'e':
      return { x: right, y: midY };
    case 'se':
      return { x: right, y: bottom };
    case 's':
      return { x: midX, y: bottom };
    case 'sw':
      return { x: left, y: bottom };
    case 'w':
      return { x: left, y: midY };
  }
}

/** 命中测试：角点优先于边中点（角点处两个方向重叠，取对角方向）。 */
export function hitTestHandle(
  rect: ScreenshotRect,
  point: ScreenshotPoint,
  radius: number = HANDLE_HIT_RADIUS,
): SelectionHandle | null {
  const corners: SelectionHandle[] = ['nw', 'ne', 'se', 'sw'];
  const edges: SelectionHandle[] = ['n', 'e', 's', 'w'];
  for (const handle of [...corners, ...edges]) {
    const p = handlePoint(rect, handle);
    if (Math.abs(point.x - p.x) <= radius && Math.abs(point.y - p.y) <= radius) {
      return handle;
    }
  }
  return null;
}

/**
 * 拖拽控制点调整选区：按 handle 方向改写对应边，夹到视口边界并保证最小尺寸
 * （拖过对边时停在最小尺寸处，不会翻转）。
 */
export function resizeSelection(
  rect: ScreenshotRect,
  handle: SelectionHandle,
  point: ScreenshotPoint,
  bounds: ScreenshotSize,
  minSize: number = MIN_SELECTION_CSS_PX,
): ScreenshotRect {
  const min = Math.max(1, minSize);
  const maxX = Math.max(0, bounds.width);
  const maxY = Math.max(0, bounds.height);
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  const px = Number.isFinite(point.x) ? point.x : 0;
  const py = Number.isFinite(point.y) ? point.y : 0;
  if (handle.includes('w')) {
    left = clamp(px, 0, Math.max(0, right - min));
  }
  if (handle.includes('e')) {
    right = clamp(px, Math.min(maxX, left + min), maxX);
  }
  if (handle.includes('n')) {
    top = clamp(py, 0, Math.max(0, bottom - min));
  }
  if (handle.includes('s')) {
    bottom = clamp(py, Math.min(maxY, top + min), maxY);
  }
  // 极端情况（视口比最小尺寸还小）：夹回视口内并保证非负。
  left = clamp(left, 0, maxX);
  top = clamp(top, 0, maxY);
  right = clamp(right, left, maxX);
  bottom = clamp(bottom, top, maxY);
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  };
}

/** 整体拖动选区：保持尺寸不变，夹在视口内。 */
export function moveSelection(
  rect: ScreenshotRect,
  dx: number,
  dy: number,
  bounds: ScreenshotSize,
): ScreenshotRect {
  const maxX = Math.max(0, bounds.width - rect.width);
  const maxY = Math.max(0, bounds.height - rect.height);
  const x = clamp(rect.x + (Number.isFinite(dx) ? dx : 0), 0, maxX);
  const y = clamp(rect.y + (Number.isFinite(dy) ? dy : 0), 0, maxY);
  return { x: Math.round(x), y: Math.round(y), width: rect.width, height: rect.height };
}

export function pointInRect(point: ScreenshotPoint, rect: ScreenshotRect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

export function rectIntersect(a: ScreenshotRect, b: ScreenshotRect): ScreenshotRect | null {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** 工具栏定位：默认在选区正下方居中；下方放不下放上方；仍放不下贴视口内并夹取。 */
export function placeToolbar(
  selection: ScreenshotRect,
  toolbar: ScreenshotSize,
  viewport: ScreenshotSize,
  gap: number = TOOLBAR_GAP,
  margin: number = VIEWPORT_MARGIN,
): ScreenshotPoint {
  const maxX = Math.max(margin, viewport.width - toolbar.width - margin);
  const maxY = Math.max(margin, viewport.height - toolbar.height - margin);
  const x = clamp(selection.x + selection.width / 2 - toolbar.width / 2, margin, maxX);
  let y = selection.y + selection.height + gap;
  if (y + toolbar.height > viewport.height - margin) {
    const above = selection.y - gap - toolbar.height;
    if (above >= margin) {
      y = above;
    } else {
      // 选区贴满上下：压在选区底部内侧（仍在视口内）。
      y = selection.y + selection.height - toolbar.height - gap;
    }
  }
  return { x: Math.round(x), y: Math.round(clamp(y, margin, maxY)) };
}

/** 尺寸标签定位：选区左上角外侧；顶部放不下时放到选区内部左上。 */
export function placeSizeLabel(
  selection: ScreenshotRect,
  label: ScreenshotSize,
  viewport: ScreenshotSize,
  gap: number = 6,
): ScreenshotPoint {
  const margin = 4;
  const x = clamp(selection.x, margin, Math.max(margin, viewport.width - label.width - margin));
  let y = selection.y - label.height - gap;
  if (y < margin) y = selection.y + gap;
  return {
    x: Math.round(x),
    y: Math.round(clamp(y, margin, viewport.height - label.height - margin)),
  };
}

/**
 * 悬停吸附：在鼠标全局 DIP 坐标处找最上层（列表顺序由前到后）覆盖该点的应用窗口，
 * 换算成当前 overlay 视口的局部 CSS 矩形。没有命中 / 太小返回 null。
 */
export function pickHoverCandidate(
  windows: readonly ScreenshotWindowCandidate[],
  globalPoint: ScreenshotPoint,
  displayBounds: ScreenshotRect,
  options: { minSize?: number } = {},
): ScreenshotRect | null {
  const minSize = options.minSize ?? 24;
  const displayRect: ScreenshotRect = {
    x: displayBounds.x,
    y: displayBounds.y,
    width: displayBounds.width,
    height: displayBounds.height,
  };
  if (
    globalPoint.x < displayRect.x ||
    globalPoint.y < displayRect.y ||
    globalPoint.x > displayRect.x + displayRect.width ||
    globalPoint.y > displayRect.y + displayRect.height
  ) {
    return null;
  }
  for (const win of windows) {
    const bounds = win.bounds;
    if (
      globalPoint.x < bounds.x ||
      globalPoint.y < bounds.y ||
      globalPoint.x > bounds.x + bounds.width ||
      globalPoint.y > bounds.y + bounds.height
    ) {
      continue;
    }
    const clipped = rectIntersect(bounds, displayRect);
    if (clipped === null) continue;
    if (clipped.width < minSize || clipped.height < minSize) continue;
    return {
      x: Math.round(clipped.x - displayRect.x),
      y: Math.round(clipped.y - displayRect.y),
      width: Math.round(clipped.width),
      height: Math.round(clipped.height),
    };
  }
  return null;
}

/** 把候选窗口矩形夹到视口内（手动设定的选区 / 窗口矩形越界兜底）。 */
export function clampRectToViewport(
  rect: ScreenshotRect,
  viewport: ScreenshotSize,
): ScreenshotRect {
  const clipped = rectIntersect(rect, {
    x: 0,
    y: 0,
    width: viewport.width,
    height: viewport.height,
  });
  if (clipped === null) return { x: 0, y: 0, width: 0, height: 0 };
  return {
    x: Math.round(clipped.x),
    y: Math.round(clipped.y),
    width: Math.round(clipped.width),
    height: Math.round(clipped.height),
  };
}
