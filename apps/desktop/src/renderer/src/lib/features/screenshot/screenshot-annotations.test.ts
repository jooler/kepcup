import { describe, expect, it } from 'vitest';
import {
  ANNOTATION_COLOR_PALETTE,
  DEFAULT_ANNOTATION_COLOR,
  appendPenPoint,
  clampPointToSelection,
  computeCompositeTransform,
  createDragShape,
  createPenShape,
  createTextShape,
  drawAnnotations,
  nextAnnotationColor,
  undoLastShape,
  type AnnotationDrawContext,
  type AnnotationShape,
} from './screenshot-annotations';

interface Call {
  method: string;
  args: unknown[];
}

function fakeCtx(): { ctx: AnnotationDrawContext; calls: Call[] } {
  const calls: Call[] = [];
  const record =
    (method: string) =>
    (...args: unknown[]): void => {
      calls.push({ method, args });
    };
  const ctx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 0,
    lineCap: 'butt' as CanvasLineCap,
    lineJoin: 'miter' as CanvasLineJoin,
    font: '',
    textBaseline: 'alphabetic' as CanvasTextBaseline,
    beginPath: record('beginPath'),
    moveTo: record('moveTo'),
    lineTo: record('lineTo'),
    stroke: record('stroke'),
    fill: record('fill'),
    strokeRect: record('strokeRect'),
    fillRect: record('fillRect'),
    ellipse: record('ellipse'),
    fillText: record('fillText'),
  } as unknown as AnnotationDrawContext;
  return { ctx, calls };
}

describe('截图标注纯逻辑', () => {
  it('createDragShape：矩形 / 椭圆 / 纯色遮挡归一化，过小或箭头太短返回 null', () => {
    expect(createDragShape('rect', { x: 30, y: 40 }, { x: 10, y: 10 }, '#fff')).toEqual({
      kind: 'rect',
      x: 10,
      y: 10,
      width: 20,
      height: 30,
      color: '#fff',
    });
    expect(createDragShape('ellipse', { x: 10, y: 10 }, { x: 50, y: 30 }, '#f00')).toEqual({
      kind: 'ellipse',
      x: 10,
      y: 10,
      width: 40,
      height: 20,
      color: '#f00',
    });
    expect(createDragShape('block', { x: 50, y: 50 }, { x: 10, y: 20 }, '#000')).toEqual({
      kind: 'block',
      x: 10,
      y: 20,
      width: 40,
      height: 30,
      color: '#000',
    });
    expect(createDragShape('arrow', { x: 0, y: 0 }, { x: 30, y: 40 }, '#0f0')).toEqual({
      kind: 'arrow',
      x1: 0,
      y1: 0,
      x2: 30,
      y2: 40,
      color: '#0f0',
    });
    // 小于最小尺寸（3px）。
    expect(createDragShape('rect', { x: 0, y: 0 }, { x: 2, y: 100 }, '#fff')).toBeNull();
    expect(createDragShape('ellipse', { x: 0, y: 0 }, { x: 100, y: 2 }, '#fff')).toBeNull();
    expect(createDragShape('block', { x: 0, y: 0 }, { x: 2, y: 2 }, '#fff')).toBeNull();
    expect(createDragShape('arrow', { x: 0, y: 0 }, { x: 1, y: 1 }, '#fff')).toBeNull();
  });

  it('画笔：创建 / 按最小间距追加（不可变）/ 文本图形与撤销', () => {
    const pen = createPenShape({ x: 1, y: 2 }, '#f00');
    expect(pen).toEqual({ kind: 'pen', points: [{ x: 1, y: 2 }], color: '#f00' });
    if (pen.kind !== 'pen') throw new Error('expected pen');
    const same = appendPenPoint(pen, { x: 1.2, y: 2.1 });
    expect(same).toBe(pen);
    const extended = appendPenPoint(pen, { x: 5, y: 6 });
    expect(extended).not.toBe(pen);
    expect(pen.points).toHaveLength(1);
    if (extended.kind !== 'pen') throw new Error('expected pen');
    expect(extended.points).toEqual([
      { x: 1, y: 2 },
      { x: 5, y: 6 },
    ]);

    expect(createTextShape(10, 20, '  hello\nworld  ', '#fff')).toEqual({
      kind: 'text',
      x: 10,
      y: 20,
      text: 'hello\nworld',
      color: '#fff',
      fontSize: 18,
    });
    expect(createTextShape(0, 0, '   ', '#fff')).toBeNull();

    const shapes: AnnotationShape[] = [
      createDragShape('rect', { x: 0, y: 0 }, { x: 10, y: 10 }, '#fff')!,
      createTextShape(1, 2, 'a', '#fff')!,
    ];
    expect(undoLastShape(shapes)).toHaveLength(1);
    expect(undoLastShape([])).toEqual([]);
  });

  it('clampPointToSelection 把点夹到选区矩形', () => {
    const sel = { x: 10, y: 20, width: 100, height: 50 };
    expect(clampPointToSelection({ x: -5, y: 30 }, sel)).toEqual({ x: 10, y: 30 });
    expect(clampPointToSelection({ x: 500, y: 500 }, sel)).toEqual({ x: 110, y: 70 });
    expect(clampPointToSelection({ x: 50, y: 40 }, sel)).toEqual({ x: 50, y: 40 });
  });

  it('颜色盘循环切换，默认红色', () => {
    expect(DEFAULT_ANNOTATION_COLOR).toBe(ANNOTATION_COLOR_PALETTE[0]);
    let color: string = DEFAULT_ANNOTATION_COLOR;
    const seen = new Set<string>([color]);
    for (let i = 0; i < ANNOTATION_COLOR_PALETTE.length - 1; i++) {
      color = nextAnnotationColor(color);
      seen.add(color);
    }
    expect(seen.size).toBe(ANNOTATION_COLOR_PALETTE.length);
    expect(nextAnnotationColor(color)).toBe(DEFAULT_ANNOTATION_COLOR);
    // 未知颜色回落到第一个。
    expect(nextAnnotationColor('#123456')).toBe(ANNOTATION_COLOR_PALETTE[0]);
  });

  it('drawAnnotations：按图形类型调用对应绘制 API', () => {
    const { ctx, calls } = fakeCtx();
    const shapes: AnnotationShape[] = [
      { kind: 'rect', x: 1, y: 2, width: 30, height: 40, color: '#f00' },
      { kind: 'block', x: 5, y: 6, width: 20, height: 10, color: '#000' },
      { kind: 'ellipse', x: 10, y: 20, width: 40, height: 20, color: '#0f0' },
      { kind: 'arrow', x1: 0, y1: 0, x2: 10, y2: 0, color: '#00f' },
    ];
    drawAnnotations(ctx, shapes);
    expect(calls).toContainEqual({ method: 'strokeRect', args: [1, 2, 30, 40] });
    expect(calls).toContainEqual({ method: 'fillRect', args: [5, 6, 20, 10] });
    expect(calls).toContainEqual({ method: 'ellipse', args: [30, 30, 20, 10, 0, 0, Math.PI * 2] });
    const moves = calls.filter((c) => c.method === 'moveTo').map((c) => c.args);
    expect(moves[0]).toEqual([0, 0]);
    // 箭头三条线段：主干 + 两条箭头翼。
    const lines = calls.filter((c) => c.method === 'lineTo').map((c) => c.args);
    expect(lines[0]).toEqual([10, 0]);
    expect(lines).toHaveLength(3);
    expect(calls.filter((c) => c.method === 'stroke').length).toBeGreaterThanOrEqual(2);
  });

  it('drawAnnotations：画笔路径与文字多行（font / baseline / 行高）', () => {
    const { ctx, calls } = fakeCtx();
    drawAnnotations(ctx, [
      {
        kind: 'pen',
        color: '#fff',
        points: [
          { x: 1, y: 1 },
          { x: 5, y: 3 },
          { x: 9, y: 7 },
        ],
      },
      { kind: 'text', x: 20, y: 30, text: 'a\nb', color: '#f00', fontSize: 20 },
    ]);
    const moves = calls.filter((c) => c.method === 'moveTo').map((c) => c.args);
    expect(moves).toEqual([[1, 1]]);
    const lines = calls.filter((c) => c.method === 'lineTo').map((c) => c.args);
    expect(lines).toEqual([
      [5, 3],
      [9, 7],
    ]);
    const texts = calls.filter((c) => c.method === 'fillText').map((c) => c.args);
    expect(texts).toEqual([
      ['a', 20, 30],
      ['b', 20, 57],
    ]);
    expect(ctx.font).toContain('600 20px');
    expect(ctx.textBaseline).toBe('top');
    expect(ctx.fillStyle).toBe('#f00');
  });

  it('drawAnnotations：单点画笔补一段微小线段以画点；空列表不调用', () => {
    const { ctx, calls } = fakeCtx();
    drawAnnotations(ctx, []);
    expect(calls).toEqual([]);
    drawAnnotations(ctx, [{ kind: 'pen', color: '#fff', points: [{ x: 3, y: 4 }] }]);
    expect(calls.filter((c) => c.method === 'moveTo').map((c) => c.args)).toEqual([[3, 4]]);
    expect(calls.filter((c) => c.method === 'lineTo').map((c) => c.args)).toEqual([[3.01, 4.01]]);
  });

  it('computeCompositeTransform：子区域裁剪与 Retina 缩放', () => {
    const transform = computeCompositeTransform({
      selection: { x: 100, y: 50, width: 200, height: 100 },
      viewport: { width: 1440, height: 900 },
      imageWidth: 2880,
      imageHeight: 1800,
    });
    expect(transform).toEqual({
      imageRect: { x: 200, y: 100, width: 400, height: 200 },
      scaleX: 2,
      scaleY: 2,
      offsetX: -200,
      offsetY: -100,
    });
  });
});
