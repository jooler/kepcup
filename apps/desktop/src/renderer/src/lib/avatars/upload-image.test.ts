import { describe, expect, it } from 'vitest';
import { isSvgImage } from './upload-image';

/**
 * SVG 走单独的光栅化路径（Chromium 对 SVG 图片带源矩形 drawImage 会错位放大，
 * 见 upload-image.ts rasterizeSvgImage）。这里只覆盖文件类型判定：带 type 的
 * 标准 MIME 与 type 为空 / 通用二进制、按扩展名兜底的两种来源。
 */
describe('isSvgImage', () => {
  it('detects SVG by mime type', () => {
    expect(isSvgImage(new File(['<svg/>'], 'logo', { type: 'image/svg+xml' }))).toBe(true);
  });

  it('falls back to the .svg extension when the type is missing or generic', () => {
    expect(isSvgImage(new File(['<svg/>'], 'logo.svg', { type: '' }))).toBe(true);
    expect(isSvgImage(new File(['<svg/>'], 'LOGO.SVG', { type: 'application/octet-stream' }))).toBe(
      true,
    );
  });

  it('leaves raster images on the direct path', () => {
    expect(isSvgImage(new File(['x'], 'logo.png', { type: 'image/png' }))).toBe(false);
    expect(isSvgImage(new File(['x'], 'logo.webp', { type: 'image/webp' }))).toBe(false);
    expect(isSvgImage(new File(['x'], 'svg-logo.png', { type: 'image/png' }))).toBe(false);
  });
});
