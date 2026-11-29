import { describe, expect, it } from 'vitest';

import { isEdgeSwipeBack } from './edge-swipe';

describe('isEdgeSwipeBack', () => {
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
