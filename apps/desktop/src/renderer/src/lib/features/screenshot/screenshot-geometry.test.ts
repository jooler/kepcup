import { describe, expect, it } from 'vitest';
import {
  MIN_SELECTION_CSS_PX,
  isSelectionTooSmall,
  normalizeSelection,
  selectionToImageRect,
} from './screenshot-geometry';

describe('截图框选几何换算', () => {
  it('normalizeSelection 支持任意方向拖拽并夹到视口内', () => {
    expect(
      normalizeSelection({ x: 100, y: 80 }, { x: 300, y: 200 }, { width: 1000, height: 800 }),
    ).toEqual({ x: 100, y: 80, width: 200, height: 120 });
    // 反向拖拽（右下 → 左上）。
    expect(
      normalizeSelection({ x: 300, y: 200 }, { x: 100, y: 80 }, { width: 1000, height: 800 }),
    ).toEqual({ x: 100, y: 80, width: 200, height: 120 });
    // 超出视口边缘被夹回。
    expect(
      normalizeSelection({ x: -50, y: -30 }, { x: 1200, y: 900 }, { width: 1000, height: 800 }),
    ).toEqual({ x: 0, y: 0, width: 1000, height: 800 });
    // 小数坐标取整；零尺寸 / 非有限值不产生负数。
    expect(
      normalizeSelection({ x: 10.4, y: 20.6 }, { x: 50.7, y: 60.2 }, { width: 100, height: 100 }),
    ).toEqual({ x: 10, y: 21, width: 41, height: 39 });
    expect(
      normalizeSelection({ x: Number.NaN, y: 0 }, { x: -5, y: 0 }, { width: 0, height: 0 }),
    ).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  it('isSelectionTooSmall 按最小 CSS 尺寸判定', () => {
    expect(isSelectionTooSmall({ x: 0, y: 0, width: MIN_SELECTION_CSS_PX - 1, height: 100 })).toBe(
      true,
    );
    expect(isSelectionTooSmall({ x: 0, y: 0, width: 100, height: MIN_SELECTION_CSS_PX })).toBe(
      false,
    );
  });

  it('selectionToImageRect：Retina 2x 物理像素换算', () => {
    // 1440×900 DIP 窗口，截图 2880×1800 物理像素。
    expect(
      selectionToImageRect(
        { x: 100, y: 50, width: 200, height: 100 },
        { width: 1440, height: 900 },
        { width: 2880, height: 1800 },
      ),
    ).toEqual({ x: 200, y: 100, width: 400, height: 200 });
  });

  it('selectionToImageRect：非整数缩放比与边界夹取，至少 1×1 像素且不越界', () => {
    const rect = selectionToImageRect(
      { x: 0, y: 0, width: 3, height: 2 },
      { width: 1920, height: 1080 },
      { width: 2400, height: 1350 },
    );
    expect(rect).toEqual({ x: 0, y: 0, width: 4, height: 3 });

    // 选区略超视口：裁剪矩形夹在截图范围内。
    expect(
      selectionToImageRect(
        { x: 900, y: 800, width: 200, height: 200 },
        { width: 1000, height: 800 },
        { width: 2000, height: 1600 },
      ),
    ).toEqual({ x: 1800, y: 1599, width: 200, height: 1 });

    // 负数 / 非有限输入兜底为有效裁剪区域。
    expect(
      selectionToImageRect(
        { x: Number.NaN, y: -10, width: 0, height: 0 },
        { width: 0, height: 0 },
        { width: 800, height: 600 },
      ),
    ).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });
});
