import { describe, expect, it } from 'vitest';
import { avatarCompressionAttempts, isSvgImage } from './upload-image';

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

describe('avatarCompressionAttempts（备注头像 128 KiB 压缩序列）', () => {
  it('先无损 PNG，再按尺寸降序逐级降质 WebP / JPEG，最小 64px', () => {
    const attempts = avatarCompressionAttempts(256);
    expect(attempts[0]).toEqual({ mime: 'image/png', quality: 1, side: 256 });
    expect(attempts.at(-1)).toMatchObject({ mime: 'image/jpeg', side: 64 });
    // 同一尺寸内先 WebP（带透明）再 JPEG（铺白底）。
    const sides = [...new Set(attempts.map((item) => item.side))];
    expect(sides[0]).toBe(256);
    expect(sides.at(-1)).toBe(64);
    for (let index = 1; index < sides.length; index += 1) {
      expect(sides[index]!).toBeLessThan(sides[index - 1]!);
    }
    for (const side of sides) {
      const group = attempts.filter((item) => item.side === side);
      const webpLast = group.map((item) => item.mime).lastIndexOf('image/webp');
      const jpegFirst = group.findIndex((item) => item.mime === 'image/jpeg');
      expect(webpLast).toBeGreaterThan(-1);
      expect(jpegFirst).toBeGreaterThan(webpLast);
      // 同一编码格式内质量递减。
      for (const mime of ['image/webp', 'image/jpeg'] as const) {
        const qualities = group.filter((item) => item.mime === mime).map((item) => item.quality);
        for (let i = 1; i < qualities.length; i += 1) {
          expect(qualities[i]!).toBeLessThanOrEqual(qualities[i - 1]!);
        }
      }
    }
    // 仅在最大尺寸先试一次 PNG。
    expect(attempts.filter((item) => item.mime === 'image/png')).toHaveLength(1);
    // 入参夹在 [64, 256]。
    expect(avatarCompressionAttempts(32)[0]?.side).toBe(64);
    expect(avatarCompressionAttempts(1024)[0]?.side).toBe(256);
  });
});
