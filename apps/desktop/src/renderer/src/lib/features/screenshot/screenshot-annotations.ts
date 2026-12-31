import {
  selectionToImageRect,
  type ScreenshotPoint,
  type ScreenshotRect,
  type ScreenshotSize,
} from './screenshot-geometry';

/**
 * 截图标注的纯逻辑（不依赖 DOM / Canvas 实现，便于 node 单测）：
 * - 标注工具与图形数据模型（矩形、椭圆、箭头、自由画笔、文字、纯色遮挡）；
 * - 拖拽创建 / 追加画笔点 / 文字图形 / 撤销；
 * - 在任意 2D 上下文上绘制（实时预览与导出合成共用同一套绘制代码，坐标都是 CSS px，
 *   导出时由外层 setTransform 映射到物理像素）；
 * - 导出合成的坐标变换（选区 CSS 坐标 → 物理像素裁剪坐标）。
 */

export type ScreenshotTool = 'rect' | 'ellipse' | 'arrow' | 'pen' | 'text' | 'block';

/** 标注颜色盘（工具栏颜色按钮循环切换；也用于纯色遮挡）。 */
export const ANNOTATION_COLOR_PALETTE = [
  '#ef4444',
  '#f59e0b',
  '#22c55e',
  '#3b82f6',
  '#ffffff',
  '#111111',
] as const;

export const DEFAULT_ANNOTATION_COLOR = ANNOTATION_COLOR_PALETTE[0];
export const ANNOTATION_STROKE_WIDTH = 3;
export const ANNOTATION_FONT_SIZE = 18;
export const ANNOTATION_ARROW_HEAD = 12;
export const ANNOTATION_TEXT_LINE_HEIGHT = 1.35;
/** 拖拽图形最小尺寸（CSS px，低于视为误触不落笔）。 */
export const MIN_SHAPE_SIZE = 3;
/** 画笔相邻采样点最小间距（CSS px，过滤抖动）。 */
export const PEN_MIN_POINT_DISTANCE = 1.5;

export interface AnnotationShapeBase {
  color: string;
}

export type AnnotationShape =
  | (AnnotationShapeBase & {
      kind: 'rect';
      x: number;
      y: number;
      width: number;
      height: number;
    })
  | (AnnotationShapeBase & {
      kind: 'ellipse';
      x: number;
      y: number;
      width: number;
      height: number;
    })
  | (AnnotationShapeBase & {
      kind: 'block';
      x: number;
      y: number;
      width: number;
      height: number;
    })
  | (AnnotationShapeBase & { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number })
  | (AnnotationShapeBase & { kind: 'pen'; points: ScreenshotPoint[] })
  | (AnnotationShapeBase & {
      kind: 'text';
      x: number;
      y: number;
      text: string;
      fontSize: number;
    });

/** 绘制所需的最小 2D 上下文子集（真实 CanvasRenderingContext2D 满足它）。 */
export interface AnnotationDrawContext {
  strokeStyle: string;
  fillStyle: string;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textBaseline: CanvasTextBaseline;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath?(): void;
  stroke(): void;
  fill?(): void;
  strokeRect(x: number, y: number, width: number, height: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
  ): void;
  fillText(text: string, x: number, y: number): void;
}

export function nextAnnotationColor(current: string): string {
  const index = ANNOTATION_COLOR_PALETTE.indexOf(
    current as (typeof ANNOTATION_COLOR_PALETTE)[number],
  );
  return ANNOTATION_COLOR_PALETTE[(index + 1) % ANNOTATION_COLOR_PALETTE.length]!;
}

function clampPoint(point: ScreenshotPoint, bounds: ScreenshotRect): ScreenshotPoint {
  const x = Math.min(Math.max(point.x, bounds.x), bounds.x + bounds.width);
  const y = Math.min(Math.max(point.y, bounds.y), bounds.y + bounds.height);
  return { x, y };
}

/** 把点夹到选区矩形内（标注只允许落在选区内部）。 */
export function clampPointToSelection(
  point: ScreenshotPoint,
  selection: ScreenshotRect,
): ScreenshotPoint {
  return clampPoint(point, selection);
}

/** 由拖拽起止点创建图形（矩形 / 椭圆 / 纯色遮挡 / 箭头）；过小返回 null。 */
export function createDragShape(
  tool: Exclude<ScreenshotTool, 'pen' | 'text'>,
  start: ScreenshotPoint,
  end: ScreenshotPoint,
  color: string,
): AnnotationShape | null {
  if (tool === 'arrow') {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (Math.hypot(dx, dy) < MIN_SHAPE_SIZE) return null;
    return { kind: 'arrow', x1: start.x, y1: start.y, x2: end.x, y2: end.y, color };
  }
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  const width = Math.abs(end.x - start.x);
  const height = Math.abs(end.y - start.y);
  if (width < MIN_SHAPE_SIZE || height < MIN_SHAPE_SIZE) return null;
  return { kind: tool, x, y, width, height, color };
}

export function createPenShape(point: ScreenshotPoint, color: string): AnnotationShape {
  return { kind: 'pen', points: [{ x: point.x, y: point.y }], color };
}

/** 追加画笔采样点：距离小于阈值时原样返回（不产生新对象）。 */
export function appendPenPoint(
  shape: Extract<AnnotationShape, { kind: 'pen' }>,
  point: ScreenshotPoint,
  minDistance: number = PEN_MIN_POINT_DISTANCE,
): AnnotationShape {
  const last = shape.points[shape.points.length - 1];
  if (last !== undefined && Math.hypot(point.x - last.x, point.y - last.y) < minDistance) {
    return shape;
  }
  return { ...shape, points: [...shape.points, { x: point.x, y: point.y }] };
}

export function createTextShape(
  x: number,
  y: number,
  text: string,
  color: string,
  fontSize: number = ANNOTATION_FONT_SIZE,
): AnnotationShape | null {
  const trimmed = text.replace(/\r\n?/g, '\n').trim();
  if (trimmed.length === 0) return null;
  return { kind: 'text', x, y, text: trimmed, color, fontSize };
}

export function undoLastShape(shapes: readonly AnnotationShape[]): AnnotationShape[] {
  return shapes.length === 0 ? [] : shapes.slice(0, -1);
}

/** 把图形绘制到给定上下文（坐标单位与上下文当前变换一致）。不改变调用方的变换。 */
export function drawAnnotations(
  ctx: AnnotationDrawContext,
  shapes: readonly AnnotationShape[],
): void {
  for (const shape of shapes) {
    ctx.strokeStyle = shape.color;
    ctx.fillStyle = shape.color;
    ctx.lineWidth = ANNOTATION_STROKE_WIDTH;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    switch (shape.kind) {
      case 'rect':
        ctx.strokeRect(shape.x, shape.y, shape.width, shape.height);
        break;
      case 'block':
        ctx.fillRect(shape.x, shape.y, shape.width, shape.height);
        break;
      case 'ellipse': {
        const rx = shape.width / 2;
        const ry = shape.height / 2;
        ctx.beginPath();
        ctx.ellipse(shape.x + rx, shape.y + ry, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();
        break;
      }
      case 'arrow': {
        ctx.beginPath();
        ctx.moveTo(shape.x1, shape.y1);
        ctx.lineTo(shape.x2, shape.y2);
        const angle = Math.atan2(shape.y2 - shape.y1, shape.x2 - shape.x1);
        const spread = Math.PI / 6;
        const leftX = shape.x2 - ANNOTATION_ARROW_HEAD * Math.cos(angle - spread);
        const leftY = shape.y2 - ANNOTATION_ARROW_HEAD * Math.sin(angle - spread);
        const rightX = shape.x2 - ANNOTATION_ARROW_HEAD * Math.cos(angle + spread);
        const rightY = shape.y2 - ANNOTATION_ARROW_HEAD * Math.sin(angle + spread);
        ctx.moveTo(leftX, leftY);
        ctx.lineTo(shape.x2, shape.y2);
        ctx.lineTo(rightX, rightY);
        ctx.stroke();
        break;
      }
      case 'pen': {
        if (shape.points.length === 0) break;
        ctx.beginPath();
        const first = shape.points[0]!;
        ctx.moveTo(first.x, first.y);
        for (let index = 1; index < shape.points.length; index++) {
          const point = shape.points[index]!;
          ctx.lineTo(point.x, point.y);
        }
        // 单点（点击落笔）绘制一个圆点。
        if (shape.points.length === 1) {
          ctx.lineTo(first.x + 0.01, first.y + 0.01);
        }
        ctx.stroke();
        break;
      }
      case 'text': {
        const size =
          Number.isFinite(shape.fontSize) && shape.fontSize > 0
            ? shape.fontSize
            : ANNOTATION_FONT_SIZE;
        ctx.font = `600 ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
        ctx.textBaseline = 'top';
        const lines = shape.text.split('\n');
        const lineHeight = Math.round(size * ANNOTATION_TEXT_LINE_HEIGHT);
        for (let index = 0; index < lines.length; index++) {
          ctx.fillText(lines[index]!, shape.x, shape.y + index * lineHeight);
        }
        break;
      }
    }
  }
}

export interface CompositeTransform {
  /** 选区在截图物理像素坐标里的裁剪矩形。 */
  imageRect: ScreenshotRect;
  /** CSS 像素 → 截图像素的比例（与 selectionToImageRect 同口径）。 */
  scaleX: number;
  scaleY: number;
  /** 导出画布上把 CSS 坐标映射到选区裁剪坐标的平移量（物理像素）。 */
  offsetX: number;
  offsetY: number;
}

/**
 * 计算导出合成变换：物理坐标 = css * scale + offset。
 * （scale 取截图尺寸 / 视口尺寸；offset = -选区物理原点。）
 */
export function computeCompositeTransform(input: {
  selection: ScreenshotRect;
  viewport: ScreenshotSize;
  imageWidth: number;
  imageHeight: number;
}): CompositeTransform {
  const imageWidth = Math.max(1, Math.round(input.imageWidth));
  const imageHeight = Math.max(1, Math.round(input.imageHeight));
  const viewportWidth =
    Number.isFinite(input.viewport.width) && input.viewport.width > 0
      ? input.viewport.width
      : imageWidth;
  const viewportHeight =
    Number.isFinite(input.viewport.height) && input.viewport.height > 0
      ? input.viewport.height
      : imageHeight;
  const scaleX = imageWidth / viewportWidth;
  const scaleY = imageHeight / viewportHeight;
  const imageRect = selectionToImageRect(input.selection, input.viewport, {
    width: imageWidth,
    height: imageHeight,
  });
  return {
    imageRect,
    scaleX,
    scaleY,
    offsetX: -imageRect.x,
    offsetY: -imageRect.y,
  };
}
