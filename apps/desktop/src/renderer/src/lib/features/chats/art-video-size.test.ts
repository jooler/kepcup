import { describe, expect, it } from 'vitest';
import {
  FALLBACK_VIDEO_ASPECT_RATIO,
  FALLBACK_VIDEO_WIDTH,
  fitVideoBox,
  isPositiveVideoSize,
  videoAspectRatio,
} from './art-video-size';

/**
 * 对话内联视频（ArtPlayer）容器尺寸规则：宽度 = min(原始宽度, 消息容器宽度)，
 * 高度按原始宽高比等比计算；小视频不放大，超出容器宽度时等比缩小。
 */
describe('fitVideoBox', () => {
  it('原始视频比消息容器窄时保持原始尺寸（不放大）', () => {
    expect(fitVideoBox(320, 240, 800)).toEqual({ width: 320, height: 240 });
  });

  it('横屏视频超过消息容器宽度时按容器宽度等比缩小', () => {
    const box = fitVideoBox(1920, 1080, 600);
    expect(box).toEqual({ width: 600, height: 338 });
    expect(box!.width / box!.height).toBeCloseTo(1920 / 1080, 2);
  });

  it('竖屏视频按容器宽度等比缩小，高度保持原始比例', () => {
    const box = fitVideoBox(1080, 1920, 400);
    expect(box).toEqual({ width: 400, height: 711 });
    expect(box!.width / box!.height).toBeCloseTo(1080 / 1920, 3);
  });

  it('消息容器很窄（如 200px）时仍正确等比', () => {
    const box = fitVideoBox(1280, 720, 200);
    expect(box).toEqual({ width: 200, height: 113 });
  });

  it('宽度变化后重新计算：收窄等比缩小，放大且原始宽度允许时回到原始宽度', () => {
    const narrow = fitVideoBox(1920, 1080, 500)!;
    const wide = fitVideoBox(1920, 1080, 2000)!;
    expect(narrow).toEqual({ width: 500, height: 281 });
    expect(wide).toEqual({ width: 1920, height: 1080 });
  });

  it('元数据未就绪（尺寸为 0 / 非法）或容器尚未布局时返回 null', () => {
    expect(fitVideoBox(0, 0, 600)).toBeNull();
    expect(fitVideoBox(Number.NaN, 1080, 600)).toBeNull();
    expect(fitVideoBox(1920, 1080, 0)).toBeNull();
    expect(fitVideoBox(1920, 1080, Number.NaN)).toBeNull();
  });

  it('至少输出 1px，不产生 0 高度', () => {
    expect(fitVideoBox(10, 1, 600)).toEqual({ width: 10, height: 1 });
    expect(fitVideoBox(10000, 1, 100)).toEqual({ width: 100, height: 1 });
  });
});

describe('videoAspectRatio / 占位常量', () => {
  it('有效尺寸返回原始宽高比', () => {
    expect(videoAspectRatio(1920, 1080)).toBeCloseTo(16 / 9, 5);
    expect(videoAspectRatio(1080, 1920)).toBeCloseTo(9 / 16, 5);
  });

  it('无效尺寸回退到 16:9 占位比例', () => {
    expect(videoAspectRatio(0, 0)).toBe(FALLBACK_VIDEO_ASPECT_RATIO);
    expect(videoAspectRatio(Number.NaN, 100)).toBe(FALLBACK_VIDEO_ASPECT_RATIO);
  });

  it('占位宽度与大小校验', () => {
    expect(FALLBACK_VIDEO_WIDTH).toBeGreaterThan(0);
    expect(isPositiveVideoSize(1, 1)).toBe(true);
    expect(isPositiveVideoSize(0, 1)).toBe(false);
    expect(isPositiveVideoSize(Infinity, 1)).toBe(false);
  });
});
