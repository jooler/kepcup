import { describe, expect, it } from 'vitest';
import {
  SELECTION_HANDLES,
  clampRectToViewport,
  handleCursor,
  handlePoint,
  hitTestHandle,
  moveSelection,
  pickHoverCandidate,
  placeSizeLabel,
  placeToolbar,
  pointInRect,
  rectIntersect,
  resizeSelection,
} from './screenshot-selection';
import type { ScreenshotWindowCandidate } from './screenshot-types';

const rect = { x: 100, y: 80, width: 200, height: 120 };
const viewport = { width: 1000, height: 800 };

describe('截图选区交互（控制点 / 拖拽 / 工具区位）', () => {
  it('8 个控制点坐标：四角 + 四边中点', () => {
    expect(handlePoint(rect, 'nw')).toEqual({ x: 100, y: 80 });
    expect(handlePoint(rect, 'n')).toEqual({ x: 200, y: 80 });
    expect(handlePoint(rect, 'ne')).toEqual({ x: 300, y: 80 });
    expect(handlePoint(rect, 'e')).toEqual({ x: 300, y: 140 });
    expect(handlePoint(rect, 'se')).toEqual({ x: 300, y: 200 });
    expect(handlePoint(rect, 's')).toEqual({ x: 200, y: 200 });
    expect(handlePoint(rect, 'sw')).toEqual({ x: 100, y: 200 });
    expect(handlePoint(rect, 'w')).toEqual({ x: 100, y: 140 });
    expect(SELECTION_HANDLES).toHaveLength(8);
  });

  it('hitTestHandle：角点优先，超出命中半径返回 null', () => {
    expect(hitTestHandle(rect, { x: 300, y: 80 })).toBe('ne');
    expect(hitTestHandle(rect, { x: 200, y: 80 })).toBe('n');
    expect(hitTestHandle(rect, { x: 100, y: 140 })).toBe('w');
    expect(hitTestHandle(rect, { x: 300, y: 200 }, 4)).toBe('se');
    // 距角点 8px 内命中（半径 9），半径 4 不命中。
    expect(hitTestHandle(rect, { x: 308, y: 198 })).toBe('se');
    expect(hitTestHandle(rect, { x: 308, y: 198 }, 4)).toBeNull();
    expect(hitTestHandle(rect, { x: 200, y: 140 })).toBeNull();
  });

  it('handleCursor 按控制点方向返回对应光标', () => {
    expect(handleCursor('nw')).toBe('nwse-resize');
    expect(handleCursor('se')).toBe('nwse-resize');
    expect(handleCursor('ne')).toBe('nesw-resize');
    expect(handleCursor('sw')).toBe('nesw-resize');
    expect(handleCursor('n')).toBe('ns-resize');
    expect(handleCursor('s')).toBe('ns-resize');
    expect(handleCursor('e')).toBe('ew-resize');
    expect(handleCursor('w')).toBe('ew-resize');
  });

  it('resizeSelection：拖拽对应边 / 角，夹在视口内并保持最小尺寸', () => {
    expect(resizeSelection(rect, 'se', { x: 400, y: 260 }, viewport)).toEqual({
      x: 100,
      y: 80,
      width: 300,
      height: 180,
    });
    expect(resizeSelection(rect, 'nw', { x: 60, y: 50 }, viewport)).toEqual({
      x: 60,
      y: 50,
      width: 240,
      height: 150,
    });
    expect(resizeSelection(rect, 'e', { x: 350, y: 999 }, viewport)).toEqual({
      x: 100,
      y: 80,
      width: 250,
      height: 120,
    });
    expect(resizeSelection(rect, 'n', { x: 0, y: 20 }, viewport)).toEqual({
      x: 100,
      y: 20,
      width: 200,
      height: 180,
    });
    // 拖过对边：停在最小尺寸，不翻转。
    expect(resizeSelection(rect, 'w', { x: 500, y: 100 }, viewport)).toEqual({
      x: 296,
      y: 80,
      width: 4,
      height: 120,
    });
    // 越出视口边界夹回。
    expect(resizeSelection(rect, 'se', { x: 5000, y: 5000 }, viewport)).toEqual({
      x: 100,
      y: 80,
      width: 900,
      height: 720,
    });
    expect(resizeSelection(rect, 'nw', { x: -100, y: -100 }, viewport)).toEqual({
      x: 0,
      y: 0,
      width: 300,
      height: 200,
    });
  });

  it('moveSelection：保持尺寸并夹在视口内', () => {
    expect(moveSelection(rect, 50, -30, viewport)).toEqual({
      x: 150,
      y: 50,
      width: 200,
      height: 120,
    });
    expect(moveSelection(rect, 5000, 5000, viewport)).toEqual({
      x: 800,
      y: 680,
      width: 200,
      height: 120,
    });
    expect(moveSelection(rect, -5000, -5000, viewport)).toEqual({
      x: 0,
      y: 0,
      width: 200,
      height: 120,
    });
  });

  it('placeToolbar：默认在选区下方居中，放不下翻到上方，水平夹在视口内', () => {
    const toolbar = { width: 400, height: 44 };
    expect(placeToolbar({ x: 100, y: 80, width: 200, height: 120 }, toolbar, viewport)).toEqual({
      x: 8,
      y: 210,
    });
    expect(placeToolbar({ x: 300, y: 80, width: 400, height: 120 }, toolbar, viewport)).toEqual({
      x: 300,
      y: 210,
    });
    // 贴底：翻到选区上方。
    expect(placeToolbar({ x: 100, y: 700, width: 300, height: 90 }, toolbar, viewport)).toEqual({
      x: 50,
      y: 646,
    });
    // 选区从底部到顶都放不下：压在选区底部内侧并夹在视口内。
    const full = { x: 0, y: 0, width: 1000, height: 800 };
    expect(placeToolbar(full, toolbar, viewport)).toEqual({ x: 300, y: 746 });
    // 视口比工具栏窄：夹到 margin。
    expect(
      placeToolbar({ x: 0, y: 0, width: 100, height: 100 }, toolbar, { width: 200, height: 200 }),
    ).toEqual({
      x: 8,
      y: 110,
    });
  });

  it('placeSizeLabel：默认在选区左上外侧，顶部放不下时落到选区内部', () => {
    const label = { width: 90, height: 22 };
    expect(placeSizeLabel(rect, label, viewport)).toEqual({ x: 100, y: 52 });
    expect(placeSizeLabel({ x: 100, y: 10, width: 200, height: 120 }, label, viewport)).toEqual({
      x: 100,
      y: 16,
    });
    // 靠右夹到视口内。
    expect(placeSizeLabel({ x: 950, y: 100, width: 50, height: 50 }, label, viewport)).toEqual({
      x: 906,
      y: 72,
    });
  });

  it('pointInRect / rectIntersect', () => {
    expect(pointInRect({ x: 100, y: 80 }, rect)).toBe(true);
    expect(pointInRect({ x: 300, y: 200 }, rect)).toBe(true);
    expect(pointInRect({ x: 301, y: 200 }, rect)).toBe(false);
    expect(rectIntersect(rect, { x: 0, y: 0, width: 150, height: 150 })).toEqual({
      x: 100,
      y: 80,
      width: 50,
      height: 70,
    });
    expect(rectIntersect(rect, { x: 400, y: 300, width: 10, height: 10 })).toBeNull();
  });

  it('pickHoverCandidate：最上层覆盖鼠标的窗口胜出，按显示器裁剪并换算到视口坐标', () => {
    const displayBounds = { x: 0, y: 0, width: 1000, height: 800 };
    const windows: ScreenshotWindowCandidate[] = [
      { ownerName: 'First', title: '', bounds: { x: 100, y: 100, width: 400, height: 300 } },
      { ownerName: 'Second', title: '', bounds: { x: 200, y: 150, width: 400, height: 300 } },
    ];
    expect(pickHoverCandidate(windows, { x: 250, y: 200 }, displayBounds)).toEqual({
      x: 100,
      y: 100,
      width: 400,
      height: 300,
    });
    expect(pickHoverCandidate(windows, { x: 610, y: 500 }, displayBounds)).toBeNull();
    expect(
      pickHoverCandidate(windows, { x: 250, y: 200 }, displayBounds, { minSize: 500 }),
    ).toBeNull();

    // 显示器带偏移（第二屏）：窗口矩形跨屏被裁剪。
    const secondDisplay = { x: 1000, y: 0, width: 800, height: 600 };
    expect(
      pickHoverCandidate(
        [{ ownerName: 'W', title: '', bounds: { x: 900, y: 10, width: 300, height: 200 } }],
        { x: 1100, y: 100 },
        secondDisplay,
      ),
    ).toEqual({ x: 0, y: 10, width: 200, height: 200 });
    // 鼠标在显示器外：null。
    expect(pickHoverCandidate(windows, { x: -5, y: -5 }, displayBounds)).toBeNull();
    // 过小的窗口被忽略。
    expect(
      pickHoverCandidate(
        [{ ownerName: 'Tiny', title: '', bounds: { x: 10, y: 10, width: 10, height: 10 } }],
        { x: 15, y: 15 },
        displayBounds,
      ),
    ).toBeNull();
  });

  it('clampRectToViewport 处理越界 / 全空', () => {
    expect(clampRectToViewport({ x: -50, y: -50, width: 200, height: 200 }, viewport)).toEqual({
      x: 0,
      y: 0,
      width: 150,
      height: 150,
    });
    expect(clampRectToViewport({ x: 2000, y: 2000, width: 100, height: 100 }, viewport)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    });
  });
});
