import { describe, expect, it } from 'vitest';
import {
  commitTextPatch,
  pinActionOutcome,
  pointerDownOutcome,
  pointerMovePatch,
  pointerUpOutcome,
  sameRect,
  toolTogglePatch,
  undoPatch,
  type OverlayInteractionState,
} from './screenshot-interaction';

const VIEWPORT = { width: 800, height: 600 };

function baseState(overrides: Partial<OverlayInteractionState> = {}): OverlayInteractionState {
  return {
    selection: null,
    dragSelectionRect: null,
    hoverCandidate: null,
    activeTool: null,
    shapes: [],
    draft: null,
    textEdit: null,
    gesture: null,
    activeColor: '#ef4444',
    ...overrides,
  };
}

describe('截图交互状态机（纯函数）', () => {
  it('指针按下：右键取消、非左键忽略、文字编辑中先提交再返回', () => {
    expect(pointerDownOutcome(baseState(), { point: { x: 1, y: 1 }, button: 2 })).toEqual({
      kind: 'cancel',
    });
    expect(pointerDownOutcome(baseState(), { point: { x: 1, y: 1 }, button: 1 })).toEqual({
      kind: 'ignored',
    });
    const editing = baseState({
      shapes: [{ kind: 'rect', x: 0, y: 0, width: 5, height: 5, color: '#ef4444' }],
      textEdit: { x: 10, y: 20, value: 'hello' },
    });
    const outcome = pointerDownOutcome(editing, { point: { x: 99, y: 99 }, button: 0 });
    expect(outcome.kind).toBe('handled');
    if (outcome.kind !== 'handled') return;
    expect(outcome.capture).toBe(false);
    expect(outcome.patch.textEdit).toBeNull();
    expect(outcome.patch.shapes).toHaveLength(2);
    expect(outcome.patch.shapes?.[1]).toMatchObject({ kind: 'text', text: 'hello', x: 10, y: 20 });
  });

  it('指针按下：无选区时按在悬停候选内带上候选，拖拽框选后续成立', () => {
    const hover = { x: 10, y: 10, width: 100, height: 80 };
    const state = baseState({ hoverCandidate: hover });
    const down = pointerDownOutcome(state, { point: { x: 20, y: 20 }, button: 0 });
    expect(down.kind).toBe('handled');
    if (down.kind !== 'handled') return;
    expect(down.capture).toBe(true);
    expect(down.patch.gesture).toEqual({
      kind: 'select-drag',
      start: { x: 20, y: 20 },
      candidate: hover,
      moved: false,
    });

    // 未拖动直接抬起 → 采纳悬停候选
    const withGesture = baseState({ hoverCandidate: hover, gesture: down.patch.gesture });
    const up = pointerUpOutcome(withGesture, { point: { x: 20, y: 20 }, viewport: VIEWPORT });
    expect(up?.updateHover).toBe(false);
    expect(up?.patch.selection).toEqual(hover);
    expect(up?.patch.gesture).toBeNull();
  });

  it('指针按下：选中区控制点 → resize；工具 → draw；无工具 → move；选区外 → 清空重选', () => {
    const selection = { x: 100, y: 100, width: 200, height: 150 };
    const state = baseState({ selection });
    // 右下角控制点（命中半径 9）
    const resize = pointerDownOutcome(state, { point: { x: 300, y: 250 }, button: 0 });
    expect(resize).toMatchObject({
      kind: 'handled',
      patch: { gesture: { kind: 'resize', handle: 'se', startRect: selection } },
    });
    // 无工具且点在选区内 → 整体移动
    const move = pointerDownOutcome(state, { point: { x: 150, y: 150 }, button: 0 });
    expect(move).toMatchObject({
      kind: 'handled',
      patch: { gesture: { kind: 'move', startRect: selection, down: { x: 150, y: 150 } } },
    });
    // 画笔工具 → 创建草稿
    const pen = pointerDownOutcome(baseState({ selection, activeTool: 'pen' }), {
      point: { x: 150, y: 150 },
      button: 0,
    });
    expect(pen.kind).toBe('handled');
    if (pen.kind === 'handled') {
      expect(pen.patch.gesture).toMatchObject({ kind: 'draw', tool: 'pen' });
      expect(pen.patch.draft).toMatchObject({ kind: 'pen', points: [{ x: 150, y: 150 }] });
    }
    // 文字工具 → 进入编辑并请求聚焦输入框
    const text = pointerDownOutcome(baseState({ selection, activeTool: 'text' }), {
      point: { x: 150, y: 150 },
      button: 0,
    });
    expect(text).toMatchObject({
      kind: 'handled',
      focusText: true,
      capture: false,
      patch: { textEdit: { x: 150, y: 150, value: '' } },
    });
    // 选区外按下 → 重新框选并清空标注
    const outside = pointerDownOutcome(
      baseState({
        selection,
        shapes: [{ kind: 'rect', x: 110, y: 110, width: 5, height: 5, color: '#f00' }],
      }),
      { point: { x: 500, y: 500 }, button: 0 },
    );
    expect(outside).toMatchObject({
      kind: 'handled',
      patch: {
        selection: null,
        shapes: [],
        draft: null,
        gesture: { kind: 'select-drag', candidate: null },
      },
    });
  });

  it('指针移动：拖拽超过 3px 才生成拖拽框；resize / move / draw 各走对应分支', () => {
    const selectDrag = baseState({
      gesture: { kind: 'select-drag', start: { x: 10, y: 10 }, candidate: null, moved: false },
    });
    expect(pointerMovePatch(selectDrag, { point: { x: 11, y: 11 }, viewport: VIEWPORT })).toEqual(
      {},
    );
    const moved = pointerMovePatch(selectDrag, { point: { x: 40, y: 50 }, viewport: VIEWPORT });
    expect(moved?.dragSelectionRect).toEqual({ x: 10, y: 10, width: 30, height: 40 });
    expect(moved?.gesture).toMatchObject({ kind: 'select-drag', moved: true });

    const resizeState = baseState({
      selection: { x: 10, y: 10, width: 50, height: 50 },
      gesture: { kind: 'resize', handle: 'se', startRect: { x: 10, y: 10, width: 50, height: 50 } },
    });
    expect(
      pointerMovePatch(resizeState, { point: { x: 120, y: 130 }, viewport: VIEWPORT })?.selection,
    ).toEqual({ x: 10, y: 10, width: 110, height: 120 });

    const moveState = baseState({
      selection: { x: 10, y: 10, width: 50, height: 50 },
      gesture: {
        kind: 'move',
        startRect: { x: 10, y: 10, width: 50, height: 50 },
        down: { x: 20, y: 20 },
      },
    });
    expect(
      pointerMovePatch(moveState, { point: { x: 30, y: 35 }, viewport: VIEWPORT })?.selection,
    ).toEqual({ x: 20, y: 25, width: 50, height: 50 });

    // 没有手势时不返回补丁（调用方负责悬停候选）
    expect(pointerMovePatch(baseState(), { point: { x: 1, y: 1 }, viewport: VIEWPORT })).toBeNull();
  });

  it('指针抬起：有效拖拽落成选区并清空标注；过小则回退候选；绘制提交草稿', () => {
    const drag = baseState({
      dragSelectionRect: { x: 20, y: 30, width: 100, height: 80 },
      hoverCandidate: { x: 0, y: 0, width: 50, height: 50 },
      shapes: [{ kind: 'rect', x: 0, y: 0, width: 5, height: 5, color: '#f00' }],
      gesture: { kind: 'select-drag', start: { x: 20, y: 30 }, candidate: null, moved: true },
    });
    const up = pointerUpOutcome(drag, { point: { x: 120, y: 110 }, viewport: VIEWPORT });
    expect(up?.patch).toMatchObject({
      gesture: null,
      dragSelectionRect: null,
      selection: { x: 20, y: 30, width: 100, height: 80 },
      hoverCandidate: null,
      shapes: [],
      draft: null,
    });

    // 拖拽太小（< 4px）→ 回退到悬停候选
    const tiny = baseState({
      dragSelectionRect: { x: 20, y: 30, width: 2, height: 2 },
      gesture: {
        kind: 'select-drag',
        start: { x: 20, y: 30 },
        candidate: { x: 10, y: 10, width: 80, height: 70 },
        moved: true,
      },
    });
    expect(
      pointerUpOutcome(tiny, { point: { x: 22, y: 32 }, viewport: VIEWPORT })?.patch,
    ).toMatchObject({
      selection: { x: 10, y: 10, width: 80, height: 70 },
    });

    // 没拖也没候选 → 请求重新计算悬停
    const click = baseState({
      gesture: { kind: 'select-drag', start: { x: 5, y: 5 }, candidate: null, moved: false },
    });
    expect(pointerUpOutcome(click, { point: { x: 5, y: 5 }, viewport: VIEWPORT })).toEqual({
      patch: { gesture: null },
      updateHover: true,
    });

    // 绘制抬起 → 草稿并入 shapes
    const draw = baseState({
      selection: { x: 0, y: 0, width: 200, height: 200 },
      shapes: [],
      draft: { kind: 'rect', x: 0, y: 0, width: 10, height: 10, color: '#ef4444' },
      gesture: { kind: 'draw', start: { x: 0, y: 0 }, tool: 'rect' },
    });
    const upDraw = pointerUpOutcome(draw, { point: { x: 10, y: 10 }, viewport: VIEWPORT });
    expect(upDraw?.patch.shapes).toHaveLength(1);
    expect(upDraw?.patch.draft).toBeNull();
    expect(upDraw?.patch.gesture).toBeNull();

    expect(pointerUpOutcome(baseState(), { point: { x: 0, y: 0 }, viewport: VIEWPORT })).toBeNull();
  });

  it('文字提交 / 工具栏切换 / 撤销 / 悬停矩形去重', () => {
    const editing = baseState({ textEdit: { x: 5, y: 6, value: '  hi  ' } });
    const committed = commitTextPatch(editing);
    expect(committed?.textEdit).toBeNull();
    expect(committed?.shapes?.[0]).toMatchObject({ kind: 'text', text: 'hi', x: 5, y: 6 });
    // 空文本只关编辑框、不落图形
    expect(commitTextPatch(baseState({ textEdit: { x: 0, y: 0, value: '   ' } }))?.shapes).toEqual(
      [],
    );
    expect(commitTextPatch(baseState())).toBeNull();

    // 切换工具：先提交文字再切换；重复点当前工具取消
    const tool = toolTogglePatch(
      baseState({ activeTool: 'rect', textEdit: { x: 1, y: 1, value: 'a' } }),
      'pen',
    );
    expect(tool.activeTool).toBe('pen');
    expect(tool.textEdit).toBeNull();
    expect(tool.shapes).toHaveLength(1);
    expect(toolTogglePatch(baseState({ activeTool: 'pen' }), 'pen').activeTool).toBeNull();

    // 撤销：文字编辑中不撤销；否则去掉最后一笔并清草稿
    expect(undoPatch(baseState({ textEdit: { x: 0, y: 0, value: 'a' }, shapes: [] }))).toBeNull();
    const undone = undoPatch(
      baseState({
        shapes: [
          { kind: 'rect', x: 0, y: 0, width: 5, height: 5, color: '#ef4444' },
          { kind: 'rect', x: 0, y: 0, width: 6, height: 6, color: '#ef4444' },
        ],
        draft: { kind: 'rect', x: 0, y: 0, width: 7, height: 7, color: '#ef4444' },
      }),
    );
    expect(undone?.shapes).toHaveLength(1);
    expect(undone?.draft).toBeNull();

    expect(sameRect(null, null)).toBe(true);
    expect(sameRect(null, { x: 0, y: 0, width: 1, height: 1 })).toBe(false);
    expect(sameRect({ x: 1, y: 2, width: 3, height: 4 }, { x: 1, y: 2, width: 3, height: 4 })).toBe(
      true,
    );
    expect(sameRect({ x: 1, y: 2, width: 3, height: 4 }, { x: 1, y: 2, width: 3, height: 5 })).toBe(
      false,
    );
  });

  it('钉图结果：成功结束截图会话；失败保留状态并带原因', () => {
    expect(pinActionOutcome({ ok: true })).toEqual({ kind: 'pinned' });
    expect(pinActionOutcome({ ok: false, error: 'too many pinned screenshots (max 16)' })).toEqual({
      kind: 'failed',
      reason: 'too many pinned screenshots (max 16)',
    });
    expect(pinActionOutcome({ ok: false, error: '   ' })).toEqual({ kind: 'failed', reason: null });
    expect(pinActionOutcome(null)).toEqual({ kind: 'failed', reason: null });
    expect(pinActionOutcome(undefined)).toEqual({ kind: 'failed', reason: null });
  });
});
