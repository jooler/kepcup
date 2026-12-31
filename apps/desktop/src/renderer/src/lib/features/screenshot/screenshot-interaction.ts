import {
  appendPenPoint,
  clampPointToSelection,
  createDragShape,
  createPenShape,
  createTextShape,
  undoLastShape,
  type AnnotationShape,
  type ScreenshotTool,
} from './screenshot-annotations';
import {
  isSelectionTooSmall,
  normalizeSelection,
  type ScreenshotPoint,
  type ScreenshotRect,
  type ScreenshotSize,
} from './screenshot-geometry';
import {
  HANDLE_HIT_RADIUS,
  clampRectToViewport,
  hitTestHandle,
  moveSelection,
  pointInRect,
  resizeSelection,
  type SelectionHandle,
} from './screenshot-selection';
import type { ScreenshotPinResult } from './screenshot-types';

/**
 * 截图 overlay 的交互状态机（纯逻辑，不依赖 DOM / Svelte，便于 node 单测）：
 * - 指针按下 / 移动 / 抬起的分支判定（悬停候选入选、8 控点缩放、整体拖动、绘制工具、
 *   文字编辑、选区外重新框选）；
 * - 文字提交、工具栏选择切换、撤销；
 * - 悬停候选按矩形值去重。
 * `ScreenshotOverlayApp.svelte` 只负责把事件与 Svelte 响应式状态接进这些函数。
 */

export type OverlayGesture =
  | {
      kind: 'select-drag';
      start: ScreenshotPoint;
      candidate: ScreenshotRect | null;
      moved: boolean;
    }
  | { kind: 'resize'; handle: SelectionHandle; startRect: ScreenshotRect }
  | { kind: 'move'; startRect: ScreenshotRect; down: ScreenshotPoint }
  | { kind: 'draw'; start: ScreenshotPoint; tool: Exclude<ScreenshotTool, 'text'> };

export interface TextEditState {
  x: number;
  y: number;
  value: string;
}

export interface OverlayInteractionState {
  selection: ScreenshotRect | null;
  dragSelectionRect: ScreenshotRect | null;
  hoverCandidate: ScreenshotRect | null;
  activeTool: ScreenshotTool | null;
  shapes: AnnotationShape[];
  draft: AnnotationShape | null;
  textEdit: TextEditState | null;
  gesture: OverlayGesture | null;
  activeColor: string;
}

export type OverlayPatch = Partial<OverlayInteractionState>;

export type PointerDownOutcome =
  | { kind: 'cancel' }
  | { kind: 'ignored' }
  | { kind: 'handled'; patch: OverlayPatch; capture: boolean; focusText?: boolean };

export interface PointerUpOutcome {
  patch: OverlayPatch;
  updateHover: boolean;
}

/** 提交当前文字编辑（空文本不落图形）；没有正在编辑返回 null。 */
export function commitTextPatch(
  state: Pick<OverlayInteractionState, 'textEdit' | 'shapes' | 'activeColor'>,
): OverlayPatch | null {
  const edit = state.textEdit;
  if (edit === null) return null;
  const shape = createTextShape(edit.x, edit.y, edit.value, state.activeColor);
  return {
    textEdit: null,
    shapes: shape === null ? state.shapes : [...state.shapes, shape],
  };
}

function adoptCandidatePatch(rect: ScreenshotRect, viewport: ScreenshotSize): OverlayPatch {
  const clamped = clampRectToViewport(rect, viewport);
  if (isSelectionTooSmall(clamped)) return {};
  return { selection: clamped, dragSelectionRect: null, hoverCandidate: null, draft: null };
}

export function pointerDownOutcome(
  state: OverlayInteractionState,
  input: { point: ScreenshotPoint; button: number },
): PointerDownOutcome {
  if (input.button === 2) return { kind: 'cancel' };
  if (input.button !== 0) return { kind: 'ignored' };
  if (state.textEdit !== null) {
    return {
      kind: 'handled',
      patch: commitTextPatch(state) ?? { textEdit: null },
      capture: false,
    };
  }
  const point = input.point;
  const selection = state.selection;
  if (selection === null) {
    const candidate =
      state.hoverCandidate !== null && pointInRect(point, state.hoverCandidate)
        ? state.hoverCandidate
        : null;
    return {
      kind: 'handled',
      patch: { gesture: { kind: 'select-drag', start: point, candidate, moved: false } },
      capture: true,
    };
  }
  const handle = hitTestHandle(selection, point, HANDLE_HIT_RADIUS);
  if (handle !== null) {
    return {
      kind: 'handled',
      patch: { gesture: { kind: 'resize', handle, startRect: selection } },
      capture: true,
    };
  }
  if (pointInRect(point, selection)) {
    const tool = state.activeTool;
    if (tool === 'text') {
      const clamped = clampPointToSelection(point, selection);
      return {
        kind: 'handled',
        patch: { textEdit: { x: clamped.x, y: clamped.y, value: '' } },
        capture: false,
        focusText: true,
      };
    }
    if (tool !== null) {
      const clamped = clampPointToSelection(point, selection);
      const draft = tool === 'pen' ? createPenShape(clamped, state.activeColor) : null;
      return {
        kind: 'handled',
        patch: { draft, gesture: { kind: 'draw', start: clamped, tool } },
        capture: true,
      };
    }
    return {
      kind: 'handled',
      patch: { gesture: { kind: 'move', startRect: selection, down: point } },
      capture: true,
    };
  }
  return {
    kind: 'handled',
    patch: {
      selection: null,
      shapes: [],
      draft: null,
      gesture: { kind: 'select-drag', start: point, candidate: null, moved: false },
    },
    capture: true,
  };
}

/** 指针移动：没有手势返回 null（调用方负责悬停候选与光标更新）。 */
export function pointerMovePatch(
  state: OverlayInteractionState,
  input: { point: ScreenshotPoint; viewport: ScreenshotSize },
): OverlayPatch | null {
  const current = state.gesture;
  if (current === null) return null;
  const point = input.point;
  switch (current.kind) {
    case 'select-drag': {
      const moved =
        current.moved || Math.hypot(point.x - current.start.x, point.y - current.start.y) >= 3;
      if (!moved) return {};
      return {
        gesture: { ...current, moved: true },
        dragSelectionRect: normalizeSelection(current.start, point, input.viewport),
      };
    }
    case 'resize':
      return {
        selection: resizeSelection(current.startRect, current.handle, point, input.viewport),
      };
    case 'move':
      return {
        selection: moveSelection(
          current.startRect,
          point.x - current.down.x,
          point.y - current.down.y,
          input.viewport,
        ),
      };
    case 'draw': {
      const selection = state.selection;
      if (selection === null) return {};
      const clamped = clampPointToSelection(point, selection);
      if (current.tool === 'pen') {
        if (state.draft !== null && state.draft.kind === 'pen') {
          return { draft: appendPenPoint(state.draft, clamped) };
        }
        return { draft: createPenShape(clamped, state.activeColor) };
      }
      return { draft: createDragShape(current.tool, current.start, clamped, state.activeColor) };
    }
  }
}

/** 指针抬起：落定选区 / 提交绘制；没有手势返回 null。 */
export function pointerUpOutcome(
  state: OverlayInteractionState,
  input: { point: ScreenshotPoint; viewport: ScreenshotSize },
): PointerUpOutcome | null {
  const current = state.gesture;
  if (current === null) return null;
  const patch: OverlayPatch = { gesture: null };
  let updateHover = false;
  switch (current.kind) {
    case 'select-drag': {
      if (state.dragSelectionRect !== null) {
        const rect = state.dragSelectionRect;
        patch.dragSelectionRect = null;
        if (!isSelectionTooSmall(rect)) {
          patch.selection = rect;
          patch.hoverCandidate = null;
          patch.shapes = [];
          patch.draft = null;
        } else if (current.candidate !== null) {
          Object.assign(patch, adoptCandidatePatch(current.candidate, input.viewport));
        }
      } else if (current.candidate !== null) {
        Object.assign(patch, adoptCandidatePatch(current.candidate, input.viewport));
      } else {
        updateHover = true;
      }
      break;
    }
    case 'resize':
    case 'move':
      break;
    case 'draw': {
      if (state.draft !== null) {
        patch.shapes = [...state.shapes, state.draft];
        patch.draft = null;
      }
      break;
    }
  }
  return { patch, updateHover };
}

/** 工具栏点选：先提交进行中的文字编辑，再切换工具（重复点当前工具取消）。 */
export function toolTogglePatch(
  state: Pick<OverlayInteractionState, 'activeTool' | 'textEdit' | 'shapes' | 'activeColor'>,
  tool: ScreenshotTool,
): OverlayPatch {
  const patch: OverlayPatch = {};
  if (state.textEdit !== null) {
    const committed = commitTextPatch(state);
    if (committed !== null) Object.assign(patch, committed);
  }
  patch.activeTool = state.activeTool === tool ? null : tool;
  return patch;
}

/** 撤销上一笔标注（文字编辑进行中时不撤销）；无编辑返回 null。 */
export function undoPatch(
  state: Pick<OverlayInteractionState, 'textEdit' | 'shapes'>,
): OverlayPatch | null {
  if (state.textEdit !== null) return null;
  return { shapes: undoLastShape(state.shapes), draft: null };
}

export type ScreenshotPinActionOutcome =
  { kind: 'pinned' } | { kind: 'failed'; reason: string | null };

/**
 * 钉图 IPC 结果 → 界面动作：成功立刻结束本次截图会话（等同放弃本次截图，
 * 钉图窗已由主进程保留；钉图窗创建后的异步加载失败由主进程弹用户提示）；
 * 同步失败保留选区让用户重试或取消，并给出失败原因。
 */
export function pinActionOutcome(
  result: ScreenshotPinResult | null | undefined,
): ScreenshotPinActionOutcome {
  if (result === null || result === undefined) return { kind: 'failed', reason: null };
  if (result.ok) return { kind: 'pinned' };
  const reason =
    typeof result.error === 'string' && result.error.trim().length > 0 ? result.error : null;
  return { kind: 'failed', reason };
}

/** 悬停候选按矩形值比较（同一窗口内不重复赋值触发重绘）。 */
export function sameRect(a: ScreenshotRect | null, b: ScreenshotRect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
