import { describe, expect, it } from 'vitest';

import {
  classifySwipeAxis,
  isEdgeSwipeBack,
  pushSwipeSample,
  shouldCompleteSwipeBack,
  SWIPE_FLICK_MIN_PX,
  SWIPE_FLICK_VELOCITY,
  SWIPE_SETTLE_MS,
  SWIPE_UNDERLAY_PARALLAX,
  swipeLayerTranslatePx,
  swipeProgress,
  swipeUnderlayTranslatePx,
  swipeVelocity,
} from './edge-swipe';

describe('isEdgeSwipeBack（旧一次性判定兼容）', () => {
  it('左缘起手、水平右滑超过阈值 → 返回', () => {
    expect(isEdgeSwipeBack({ x: 0, y: 300 }, { x: 90, y: 310 })).toBe(true);
    expect(isEdgeSwipeBack({ x: 20, y: 300 }, { x: 100, y: 300 })).toBe(true);
  });

  it('非左缘起手 / 距离不足 / 反向 / 竖向为主 → 不返回', () => {
    expect(isEdgeSwipeBack({ x: 40, y: 300 }, { x: 140, y: 300 })).toBe(false);
    expect(isEdgeSwipeBack({ x: 10, y: 300 }, { x: 50, y: 300 })).toBe(false);
    expect(isEdgeSwipeBack({ x: 10, y: 300 }, { x: -30, y: 300 })).toBe(false);
    expect(isEdgeSwipeBack({ x: 10, y: 100 }, { x: 90, y: 220 })).toBe(false);
  });

  it('阈值可注入（测试与未来调参）', () => {
    expect(isEdgeSwipeBack({ x: 0, y: 0 }, { x: 40, y: 0 }, 24, 30)).toBe(true);
    expect(isEdgeSwipeBack({ x: 30, y: 0 }, { x: 90, y: 0 }, 24, 30)).toBe(false);
  });
});

describe('classifySwipeAxis', () => {
  it('小幅位移先保持 pending，不抢事件', () => {
    expect(classifySwipeAxis(0, 0)).toBe('pending');
    expect(classifySwipeAxis(4, 2)).toBe('pending');
    expect(classifySwipeAxis(6, 6)).toBe('pending');
  });

  it('明显向右横滑 → horizontal（接管跟手拖拽）', () => {
    expect(classifySwipeAxis(8, 0)).toBe('horizontal');
    expect(classifySwipeAxis(20, 10)).toBe('horizontal');
    expect(classifySwipeAxis(30, -12)).toBe('horizontal');
  });

  it('竖向滚动 / 向左滑 / 斜向竖向为主 → reject（交给浏览器原生滚动）', () => {
    expect(classifySwipeAxis(0, 10)).toBe('reject');
    expect(classifySwipeAxis(2, -12)).toBe('reject');
    expect(classifySwipeAxis(-10, 2)).toBe('reject');
    // 8px 斜下（dx ≈ dy，不够「明显横向」）：竖向占先即让给滚动。
    expect(classifySwipeAxis(9, 12)).toBe('reject');
    // 横向超过 1.2 倍才接管：dx=13, dy=10 满足横向；dx=dy 相等归竖向。
    expect(classifySwipeAxis(13, 10)).toBe('horizontal');
    expect(classifySwipeAxis(10, 10)).toBe('reject');
  });

  it('锁定阈值可注入', () => {
    expect(classifySwipeAxis(5, 0, 4)).toBe('horizontal');
    expect(classifySwipeAxis(5, 0, 10)).toBe('pending');
  });
});

describe('进度与平移映射', () => {
  it('进度按屏宽归一化并夹在 [0, 1]', () => {
    expect(swipeProgress(195, 390)).toBe(0.5);
    expect(swipeProgress(-20, 390)).toBe(0);
    expect(swipeProgress(500, 390)).toBe(1);
    expect(swipeProgress(100, 0)).toBe(0);
    expect(swipeProgress(Number.NaN, 390)).toBe(0);
  });

  it('当前层 1:1 跟手，最大一屏宽', () => {
    expect(swipeLayerTranslatePx(0, 390)).toBe(0);
    expect(swipeLayerTranslatePx(0.5, 390)).toBe(195);
    expect(swipeLayerTranslatePx(1, 390)).toBe(390);
    expect(swipeLayerTranslatePx(1.5, 390)).toBe(390);
  });

  it('底层视差从 -30% 屏宽回到 0', () => {
    expect(swipeUnderlayTranslatePx(0, 390)).toBeCloseTo(-390 * SWIPE_UNDERLAY_PARALLAX);
    expect(swipeUnderlayTranslatePx(0.5, 390)).toBeCloseTo(-195 * SWIPE_UNDERLAY_PARALLAX);
    expect(swipeUnderlayTranslatePx(1, 390)).toBe(0);
    expect(swipeUnderlayTranslatePx(0, 390, 0.2)).toBeCloseTo(-78);
  });
});

describe('shouldCompleteSwipeBack（松手判定）', () => {
  const width = 390;

  it('位移过半即完成（静止松手）', () => {
    expect(shouldCompleteSwipeBack({ dx: width * 0.5, width, velocityX: 0 })).toBe(true);
    expect(shouldCompleteSwipeBack({ dx: width * 0.5 - 1, width, velocityX: 0 })).toBe(false);
  });

  it('未过半但快速向右轻扫 → 完成', () => {
    expect(
      shouldCompleteSwipeBack({
        dx: SWIPE_FLICK_MIN_PX,
        width,
        velocityX: SWIPE_FLICK_VELOCITY,
      }),
    ).toBe(true);
  });

  it('轻扫位移不足最小距离不触发（防原地抖动）', () => {
    expect(
      shouldCompleteSwipeBack({
        dx: SWIPE_FLICK_MIN_PX - 1,
        width,
        velocityX: 2,
      }),
    ).toBe(false);
  });

  it('中途朝左急收：按速度外推落点回弹', () => {
    // 已过半但向左急收，预测落点掉到一半以下。
    expect(shouldCompleteSwipeBack({ dx: 200, width, velocityX: -0.8 })).toBe(false);
  });

  it('慢速拖到接近一半但不到：回弹', () => {
    expect(shouldCompleteSwipeBack({ dx: 180, width, velocityX: 0.1 })).toBe(false);
  });

  it('无效输入 / 反向位移不完成', () => {
    expect(shouldCompleteSwipeBack({ dx: -50, width, velocityX: 1 })).toBe(false);
    expect(shouldCompleteSwipeBack({ dx: 100, width: 0, velocityX: 1 })).toBe(false);
    expect(shouldCompleteSwipeBack({ dx: 100, width, velocityX: Number.NaN })).toBe(false);
  });

  it('收尾动画参数为有限正值', () => {
    expect(SWIPE_SETTLE_MS).toBeGreaterThan(0);
    expect(Number.isFinite(SWIPE_SETTLE_MS)).toBe(true);
  });
});

describe('swipeVelocity / pushSwipeSample', () => {
  it('首尾差分估算速度（px/ms）', () => {
    expect(
      swipeVelocity([
        { x: 0, t: 0 },
        { x: 40, t: 50 },
      ]),
    ).toBeCloseTo(0.8);
    expect(
      swipeVelocity([
        { x: 0, t: 0 },
        { x: -20, t: 50 },
      ]),
    ).toBeCloseTo(-0.4);
  });

  it('少于两个点或时间未前进返回 0', () => {
    expect(swipeVelocity([])).toBe(0);
    expect(swipeVelocity([{ x: 0, t: 0 }])).toBe(0);
    expect(
      swipeVelocity([
        { x: 0, t: 100 },
        { x: 50, t: 100 },
      ]),
    ).toBe(0);
  });

  it('只看最近 100ms 窗口：腾空停顿后旧速度不残留', () => {
    const samples = [
      { x: 0, t: 0 },
      { x: 100, t: 100 },
      { x: 105, t: 400 },
      { x: 110, t: 450 },
    ];
    // 最近窗口（350~450）只含 (105,400) -> (110,450)：0.1 px/ms。
    expect(swipeVelocity(samples)).toBeCloseTo(0.1);
  });

  it('pushSwipeSample 保留窗口外基线、修剪更旧点', () => {
    const samples: { x: number; t: number }[] = [];
    pushSwipeSample(samples, { x: 0, t: 0 });
    pushSwipeSample(samples, { x: 10, t: 50 });
    pushSwipeSample(samples, { x: 20, t: 100 });
    pushSwipeSample(samples, { x: 30, t: 150 });
    expect(samples.length).toBeLessThanOrEqual(4);
    pushSwipeSample(samples, { x: 40, t: 260 });
    // 260 - 150 = 110 > 100 窗口：只保留 150 作为基线及其后的 260。
    expect(samples).toEqual([
      { x: 30, t: 150 },
      { x: 40, t: 260 },
    ]);
    expect(swipeVelocity(samples)).toBeCloseTo(10 / 110);
  });
});
