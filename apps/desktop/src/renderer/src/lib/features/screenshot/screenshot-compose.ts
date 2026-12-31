import {
  computeCompositeTransform,
  drawAnnotations,
  type AnnotationDrawContext,
  type AnnotationShape,
} from './screenshot-annotations';
import type { ScreenshotRect, ScreenshotSize } from './screenshot-geometry';
import { SCREENSHOT_PNG_DATA_URL_PREFIX } from './screenshot-attach';

/**
 * 选区 + 标注 → PNG 合成（overlay 渲染层，确认 / 保存 / 钉图共用）：
 * 导出画布尺寸 = 选区在屏幕截图里的物理像素尺寸；先按物理像素裁剪原图，
 * 再把标注按「CSS 视口坐标 → 截图像素」变换绘制，保证合成后像素尺寸与选区一致。
 */

export interface ComposeScreenshotInput {
  image: HTMLImageElement;
  imageWidth: number;
  imageHeight: number;
  viewport: ScreenshotSize;
  selection: ScreenshotRect;
  shapes: readonly AnnotationShape[];
}

export interface ComposedScreenshot {
  dataUrl: string;
  width: number;
  height: number;
  imageRect: ScreenshotRect;
}

export function composeSelectionPng(input: ComposeScreenshotInput): ComposedScreenshot | null {
  const transform = computeCompositeTransform({
    selection: input.selection,
    viewport: input.viewport,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
  });
  const { imageRect, scaleX, scaleY, offsetX, offsetY } = transform;
  if (imageRect.width < 1 || imageRect.height < 1) return null;
  const canvas = document.createElement('canvas');
  canvas.width = imageRect.width;
  canvas.height = imageRect.height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  try {
    // 原图按裁剪矩形画到导出画布（源坐标 = 截图像素坐标，natural 尺寸 = imageWidth × imageHeight）。
    ctx.drawImage(
      input.image,
      imageRect.x,
      imageRect.y,
      imageRect.width,
      imageRect.height,
      0,
      0,
      imageRect.width,
      imageRect.height,
    );
    if (input.shapes.length > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, imageRect.width, imageRect.height);
      ctx.clip();
      ctx.setTransform(scaleX, 0, 0, scaleY, offsetX, offsetY);
      drawAnnotations(ctx as unknown as AnnotationDrawContext, input.shapes);
      ctx.restore();
    }
    const dataUrl = canvas.toDataURL('image/png');
    if (!dataUrl.startsWith(SCREENSHOT_PNG_DATA_URL_PREFIX)) return null;
    return { dataUrl, width: imageRect.width, height: imageRect.height, imageRect };
  } catch {
    return null;
  }
}
