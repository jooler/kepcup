<script lang="ts">
  import { tick } from 'svelte';
  import {
    ArrowUpRight,
    Check,
    Circle,
    Download,
    Pencil,
    Pin,
    Square,
    Type,
    Undo2,
    X,
  } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import {
    DEFAULT_ANNOTATION_COLOR,
    drawAnnotations,
    nextAnnotationColor,
    type AnnotationDrawContext,
    type AnnotationShape,
    type ScreenshotTool,
  } from './screenshot-annotations';
  import { composeSelectionPng } from './screenshot-compose';
  import {
    selectionToImageRect,
    type ScreenshotRect,
    type ScreenshotSize,
  } from './screenshot-geometry';
  import {
    commitTextPatch,
    pinActionOutcome,
    pointerDownOutcome,
    pointerMovePatch,
    pointerUpOutcome,
    sameRect,
    toolTogglePatch,
    undoPatch,
    type OverlayGesture,
    type OverlayInteractionState,
    type OverlayPatch,
  } from './screenshot-interaction';
  import {
    HANDLE_HIT_RADIUS,
    HANDLE_SIZE,
    SELECTION_HANDLES,
    handleCursor,
    handlePoint,
    hitTestHandle,
    pickHoverCandidate,
    placeSizeLabel,
    placeToolbar,
    pointInRect,
  } from './screenshot-selection';
  import type {
    ScreenshotOverlayDone,
    ScreenshotOverlaySessionConfig,
    ScreenshotWindowCandidate,
  } from './screenshot-types';

  /**
   * 截图框选 overlay（主进程 `?kcWindow=screenshot`，预创建隐藏常驻并复用）：
   * - 会话开始由主进程推送 `begin`（屏幕截图 + 显示器信息），overlay 渲染首帧后
   *   发 `ready`，主进程再显示窗口；结束时主进程发 `end` 复位隐藏；
   * - 悬停应用窗口 → 按窗口列表高亮候选选区（全局 DIP → 本屏视口坐标），
   *   单击候选区确认；或直接拖拽手动框选；选中后 8 个控制点可拖拽调整；
   * - 工具栏：矩形 / 椭圆 / 箭头 / 画笔 / 文字 / 纯色遮挡 / 颜色 / 撤销 /
   *   保存 / 钉图 / 确认 / 取消；标注只落在选区内，确认 / 保存 / 钉图时按
   *   物理像素合成输出；
   * - Esc / 右键取消（文字编辑中先退出编辑），Cmd/Ctrl+Z 撤销上一笔。
   */

  let session = $state<ScreenshotOverlaySessionConfig | null>(null);
  let active = $state(false);
  let finished = false;
  let submitting = $state(false);
  let imgEl = $state<HTMLImageElement | null>(null);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let textInputEl = $state<HTMLInputElement | null>(null);
  let sessionToken = 0;

  let viewport = $state<ScreenshotSize>({ width: 0, height: 0 });
  let selection = $state<ScreenshotRect | null>(null);
  let dragSelectionRect = $state<ScreenshotRect | null>(null);
  let hoverCandidate = $state<ScreenshotRect | null>(null);
  let windows = $state<ScreenshotWindowCandidate[]>([]);
  let windowsInFlightToken: number | null = null;
  let activeTool = $state<ScreenshotTool | null>(null);
  let activeColor = $state<string>(DEFAULT_ANNOTATION_COLOR);
  let shapes = $state<AnnotationShape[]>([]);
  let draft = $state<AnnotationShape | null>(null);
  let textEdit = $state<{ x: number; y: number; value: string } | null>(null);
  let statusMessage = $state<string | null>(null);
  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  let actionBusy = $state(false);
  let cursorCss = $state('crosshair');
  let toolbarW = $state(460);
  let toolbarH = $state(44);

  let gesture = $state<OverlayGesture | null>(null);
  const isMac = IS_MAC_DESKTOP;
  const undoLabel = $derived(t('composer.screenshotUndo', { shortcut: isMac ? '⌘Z' : 'Ctrl+Z' }));

  function readViewport(): ScreenshotSize {
    return { width: window.innerWidth, height: window.innerHeight };
  }

  const selectionImageRect = $derived(
    selection !== null && session !== null
      ? selectionToImageRect(selection, viewport, {
          width: session.imageWidth,
          height: session.imageHeight,
        })
      : null,
  );
  const sizeLabel = $derived(
    selectionImageRect !== null ? `${selectionImageRect.width} × ${selectionImageRect.height}` : '',
  );
  const sizeLabelBox = $derived({
    width: Math.max(72, sizeLabel.length * 7 + 14),
    height: 22,
  });
  const sizeLabelPos = $derived(
    selection !== null ? placeSizeLabel(selection, sizeLabelBox, viewport) : { x: 0, y: 0 },
  );
  const toolbarPos = $derived(
    selection !== null
      ? placeToolbar(selection, { width: toolbarW, height: toolbarH }, viewport)
      : { x: 0, y: 0 },
  );
  const candidateLabel = $derived.by(() => {
    if (hoverCandidate === null || session === null) return '';
    const imageRect = selectionToImageRect(hoverCandidate, viewport, {
      width: session.imageWidth,
      height: session.imageHeight,
    });
    return `${imageRect.width} × ${imageRect.height}`;
  });
  const candidateLabelPos = $derived(
    hoverCandidate !== null
      ? placeSizeLabel(
          hoverCandidate,
          { width: Math.max(72, candidateLabel.length * 7 + 14), height: 22 },
          viewport,
        )
      : { x: 0, y: 0 },
  );

  function localPoint(event: PointerEvent): { x: number; y: number } {
    return { x: event.clientX, y: event.clientY };
  }

  /**
   * 等下一帧绘制（用于 ready 后再 show）；隐藏窗口的 rAF 可能被暂停，
   * 与短定时器竞速，最多等 timeoutMs，保证 ready 不会被 rAF 卡住。
   */
  function waitForPaintOrTimeout(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(finish));
      } else {
        finish();
      }
    });
  }

  /** 当前交互快照（交给纯状态机计算补丁）。 */
  function interactionState(): OverlayInteractionState {
    return {
      selection,
      dragSelectionRect,
      hoverCandidate,
      activeTool,
      shapes,
      draft,
      textEdit,
      gesture,
      activeColor,
    };
  }

  function applyPatch(patch: OverlayPatch): void {
    if (patch.selection !== undefined) selection = patch.selection;
    if (patch.dragSelectionRect !== undefined) dragSelectionRect = patch.dragSelectionRect;
    if (patch.hoverCandidate !== undefined) hoverCandidate = patch.hoverCandidate;
    if (patch.activeTool !== undefined) activeTool = patch.activeTool;
    if (patch.shapes !== undefined) shapes = patch.shapes;
    if (patch.draft !== undefined) draft = patch.draft;
    if (patch.textEdit !== undefined) textEdit = patch.textEdit;
    if (patch.gesture !== undefined) gesture = patch.gesture;
    if (patch.activeColor !== undefined) activeColor = patch.activeColor;
  }

  function resetSessionState(): void {
    selection = null;
    dragSelectionRect = null;
    hoverCandidate = null;
    windows = [];
    windowsInFlightToken = null;
    activeTool = null;
    shapes = [];
    draft = null;
    textEdit = null;
    gesture = null;
    statusMessage = null;
    actionBusy = false;
    submitting = false;
    cursorCss = 'crosshair';
  }

  async function refreshWindows(token: number): Promise<void> {
    // 在途请求按会话 token 区分：旧会话的在途请求不阻塞新会话首次刷新。
    if (windowsInFlightToken === token) return;
    const list = window.kepcup?.screenshotOverlayWindows;
    if (typeof list !== 'function') return;
    windowsInFlightToken = token;
    try {
      const result = await list();
      if (token === sessionToken && Array.isArray(result)) windows = result;
    } catch {
      // 获取失败降级为手动框选。
    } finally {
      if (windowsInFlightToken === token) windowsInFlightToken = null;
    }
  }

  async function applySession(config: ScreenshotOverlaySessionConfig): Promise<void> {
    resetSessionState();
    finished = false;
    sessionToken += 1;
    const token = sessionToken;
    viewport = readViewport();
    session = config;
    active = true;
    void refreshWindows(token);
    await tick();
    const img = imgEl;
    if (img !== null) {
      try {
        await img.decode();
      } catch {
        // 解码失败仍按 imageWidth/Height 渲染，ready 兜底由主进程超时处理。
      }
    }
    if (token !== sessionToken) return;
    // 不再以两帧 rAF 为硬前提：decode 后最多再等一帧绘制（50ms 兜底）就通知主进程 show。
    await waitForPaintOrTimeout(50);
    if (token !== sessionToken) return;
    window.kepcup?.screenshotOverlayReady?.();
  }

  function endSession(): void {
    sessionToken += 1;
    active = false;
    finished = true;
    session = null;
    resetSessionState();
  }

  function showStatus(message: string): void {
    statusMessage = message;
    if (statusTimer !== null) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusMessage = null;
      statusTimer = null;
    }, 2600);
  }

  function finishWith(result: ScreenshotOverlayDone): void {
    if (finished) return;
    finished = true;
    window.kepcup?.screenshotOverlayDone?.(result);
  }

  function cancelSession(): void {
    // 不要求 active：主进程兜底 show 后渲染层还没进入 active 时，Esc / 右键 / 取消也必须能关掉会话。
    if (finished) return;
    gesture = null;
    textEdit = null;
    draft = null;
    finishWith({ kind: 'cancel' });
  }

  function updateHover(point: { x: number; y: number }): void {
    if (session === null) {
      hoverCandidate = null;
      return;
    }
    const globalPoint = {
      x: session.displayBounds.x + point.x,
      y: session.displayBounds.y + point.y,
    };
    const candidate = pickHoverCandidate(windows, globalPoint, session.displayBounds);
    if (!sameRect(hoverCandidate, candidate)) hoverCandidate = candidate;
    if (candidate === null && windows.length === 0) void refreshWindows(sessionToken);
  }

  function updateCursor(point: { x: number; y: number }): void {
    if (selection === null) {
      cursorCss = 'crosshair';
      return;
    }
    const handle = hitTestHandle(selection, point, HANDLE_HIT_RADIUS);
    if (handle !== null) {
      cursorCss = handleCursor(handle);
      return;
    }
    if (pointInRect(point, selection)) {
      cursorCss = activeTool !== null && activeTool !== 'text' ? 'crosshair' : 'move';
      return;
    }
    cursorCss = 'crosshair';
  }

  function commitTextEdit(): void {
    const patch = commitTextPatch(interactionState());
    if (patch !== null) applyPatch(patch);
  }

  function cancelTextEdit(): void {
    textEdit = null;
  }

  function setTool(tool: ScreenshotTool): void {
    applyPatch(toolTogglePatch(interactionState(), tool));
  }

  function cycleColor(): void {
    activeColor = nextAnnotationColor(activeColor);
  }

  function undoLast(): void {
    const patch = undoPatch(interactionState());
    if (patch !== null) applyPatch(patch);
  }

  function onPointerDown(event: PointerEvent): void {
    if (!active || session === null || finished || submitting) return;
    const outcome = pointerDownOutcome(interactionState(), {
      point: localPoint(event),
      button: event.button,
    });
    if (outcome.kind === 'cancel') {
      event.preventDefault();
      cancelSession();
      return;
    }
    if (outcome.kind === 'ignored') return;
    event.preventDefault();
    applyPatch(outcome.patch);
    if (outcome.focusText === true) {
      void tick().then(() => textInputEl?.focus());
      return;
    }
    if (!outcome.capture) return;
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获不可用时窗口级事件仍可完成框选。
    }
  }

  function onPointerMove(event: PointerEvent): void {
    if (!active || finished) return;
    const point = localPoint(event);
    if (gesture === null) {
      if (selection === null) updateHover(point);
      updateCursor(point);
      return;
    }
    const patch = pointerMovePatch(interactionState(), { point, viewport });
    if (patch !== null) applyPatch(patch);
  }

  function onPointerUp(event: PointerEvent): void {
    if (!active || finished) return;
    const point = localPoint(event);
    const outcome = pointerUpOutcome(interactionState(), { point, viewport });
    if (outcome === null) return;
    applyPatch(outcome.patch);
    if (outcome.updateHover) updateHover(point);
    updateCursor(point);
  }

  function onPointerCancel(): void {
    gesture = null;
    dragSelectionRect = null;
    draft = null;
  }

  function buildComposite() {
    if (selection === null || session === null || imgEl === null) return null;
    if (textEdit !== null) commitTextEdit();
    return composeSelectionPng({
      image: imgEl,
      imageWidth: session.imageWidth,
      imageHeight: session.imageHeight,
      viewport,
      selection,
      shapes,
    });
  }

  function confirmSelection(): void {
    if (!active || finished || submitting || actionBusy) return;
    const composed = buildComposite();
    if (composed === null) {
      cancelSession();
      return;
    }
    submitting = true;
    finishWith({
      kind: 'selection',
      rect: composed.imageRect,
      pngDataUrl: composed.dataUrl,
      width: composed.width,
      height: composed.height,
    });
  }

  async function saveSelection(): Promise<void> {
    if (!active || finished || actionBusy) return;
    const composed = buildComposite();
    if (composed === null) return;
    actionBusy = true;
    try {
      const save = window.kepcup?.screenshotOverlaySave;
      const result =
        typeof save === 'function'
          ? await save({
              pngDataUrl: composed.dataUrl,
              width: composed.width,
              height: composed.height,
            })
          : null;
      if (result === null) {
        showStatus(t('composer.screenshotSaveFailed', { reason: t('common.actionFailed') }));
      } else if (result.ok) {
        showStatus(t('composer.screenshotSaved'));
      } else if (!result.canceled) {
        showStatus(t('composer.screenshotSaveFailed', { reason: result.error }));
      }
    } catch (error) {
      showStatus(
        t('composer.screenshotSaveFailed', {
          reason:
            error instanceof Error && error.message ? error.message : t('common.actionFailed'),
        }),
      );
    } finally {
      actionBusy = false;
    }
  }

  async function pinSelection(): Promise<void> {
    if (!active || finished || actionBusy) return;
    const composed = buildComposite();
    if (composed === null) return;
    actionBusy = true;
    try {
      const pin = window.kepcup?.screenshotOverlayPin;
      const result =
        typeof pin === 'function'
          ? await pin({
              pngDataUrl: composed.dataUrl,
              width: composed.width,
              height: composed.height,
            })
          : null;
      const outcome = pinActionOutcome(result);
      if (outcome.kind === 'pinned') {
        // 钉图成功：钉图窗已由主进程保留，立刻放弃本次截图会话（不等确认 / 保存）。
        finishWith({ kind: 'cancel' });
      } else {
        showStatus(
          t('composer.screenshotPinFailed', {
            reason: outcome.reason ?? t('common.actionFailed'),
          }),
        );
      }
    } catch (error) {
      showStatus(
        t('composer.screenshotPinFailed', {
          reason:
            error instanceof Error && error.message ? error.message : t('common.actionFailed'),
        }),
      );
    } finally {
      actionBusy = false;
    }
  }

  function onTextKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelTextEdit();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      commitTextEdit();
    }
  }

  function onGlobalKeyDown(event: KeyboardEvent): void {
    if (finished) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (active && textEdit !== null) {
        cancelTextEdit();
      } else {
        cancelSession();
      }
      return;
    }
    if (!active) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'z') {
      if (textEdit !== null) return;
      event.preventDefault();
      undoLast();
    }
  }

  $effect(() => {
    const handleResize = (): void => {
      if (active) viewport = readViewport();
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('keydown', onGlobalKeyDown);
    const unsubscribeBegin = window.kepcup?.onScreenshotOverlayBegin?.((config) => {
      // 同一会话可能同时经 begin 推送与 init 拉取到达：避免重复应用重置交互状态。
      if (active && session !== null && session.dataUrl === config.dataUrl) return;
      void applySession(config);
    });
    const unsubscribeEnd = window.kepcup?.onScreenshotOverlayEnd?.(() => {
      endSession();
    });
    // 按需创建 / 重载的 overlay 在会话已开始后挂载：主动拉一次当前配置补齐。
    if (!active) {
      void window.kepcup?.screenshotOverlayInit?.().then((config) => {
        if (config !== null && !active) void applySession(config);
      });
    }
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('keydown', onGlobalKeyDown);
      unsubscribeBegin?.();
      unsubscribeEnd?.();
      if (statusTimer !== null) clearTimeout(statusTimer);
    };
  });

  // 选区未确定时周期刷新窗口列表（悬停到刚切换的应用也能及时吸附）。
  $effect(() => {
    if (!active || selection !== null) return;
    const timer = setInterval(() => {
      if (gesture === null) void refreshWindows(sessionToken);
    }, 1000);
    return () => clearInterval(timer);
  });

  // 标注画布：实时预览（CSS 像素坐标，按 devicePixelRatio 缩放）。
  $effect(() => {
    const canvas = canvasEl;
    if (!active || canvas === null) return;
    const vp = viewport;
    const sel = selection;
    const list = shapes;
    const pending = draft;
    const dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    canvas.width = Math.max(1, Math.round(vp.width * dpr));
    canvas.height = Math.max(1, Math.round(vp.height * dpr));
    const ctx = canvas.getContext('2d');
    if (ctx === null) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vp.width, vp.height);
    if (sel === null) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(sel.x, sel.y, sel.width, sel.height);
    ctx.clip();
    const all = pending !== null ? [...list, pending] : list;
    drawAnnotations(ctx as unknown as AnnotationDrawContext, all);
    ctx.restore();
  });

  const blockClass =
    'inline-flex size-8 items-center justify-center rounded-md text-white/90 transition-colors hover:bg-white/15 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';
  const activeClass = 'bg-white/20 text-white';
</script>

<div
  class="fixed inset-0 overflow-hidden bg-black"
  style="cursor: {cursorCss}; user-select: none; touch-action: none;"
  role="application"
  aria-label={t('composer.screenshotOverlayHint')}
  data-testid="screenshot-overlay"
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerup={onPointerUp}
  onpointercancel={onPointerCancel}
  oncontextmenu={(event) => {
    event.preventDefault();
    cancelSession();
  }}
>
  {#if active && session}
    <img
      bind:this={imgEl}
      src={session.dataUrl}
      alt=""
      draggable="false"
      data-testid="screenshot-overlay-image"
      style="position: absolute; inset: 0; width: 100%; height: 100%; object-fit: fill; pointer-events: none; user-select: none;"
    />
    <canvas
      bind:this={canvasEl}
      data-testid="screenshot-overlay-canvas"
      style="position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none;"
    ></canvas>

    {#if selection}
      <div
        data-testid="screenshot-overlay-selection"
        style="position: absolute; left: {selection.x}px; top: {selection.y}px; width: {selection.width}px; height: {selection.height}px; box-sizing: border-box; border: 2px solid #22c55e; box-shadow: 0 0 0 10000px rgba(0, 0, 0, 0.45); pointer-events: none;"
      ></div>
      {#each SELECTION_HANDLES as handle (handle)}
        {@const point = handlePoint(selection, handle)}
        <div
          data-testid={`screenshot-handle-${handle}`}
          style="position: absolute; left: {point.x}px; top: {point.y}px; width: {HANDLE_SIZE}px; height: {HANDLE_SIZE}px; transform: translate(-50%, -50%); box-sizing: border-box; background: #ffffff; border: 1.5px solid #22c55e; border-radius: 1px; pointer-events: none;"
        ></div>
      {/each}
      <div
        data-testid="screenshot-size-label"
        style="position: absolute; left: {sizeLabelPos.x}px; top: {sizeLabelPos.y}px; padding: 1px 6px; border-radius: 4px; background: rgba(0, 0, 0, 0.6); color: #fff; font-size: 12px; line-height: 18px; white-space: nowrap; pointer-events: none; font-variant-numeric: tabular-nums;"
      >
        {sizeLabel}
      </div>

      {#if textEdit}
        <input
          bind:this={textInputEl}
          bind:value={textEdit.value}
          data-testid="screenshot-text-input"
          placeholder={t('composer.screenshotTextPlaceholder')}
          style="position: absolute; left: {textEdit.x}px; top: {textEdit.y}px; min-width: 96px; width: {Math.max(
            96,
            textEdit.value.length * 18 + 24,
          )}px; padding: 2px 4px; border: 1px dashed {activeColor}; border-radius: 3px; background: rgba(0,0,0,0.25); color: {activeColor}; font-size: 18px; line-height: 1.35; outline: none;"
          onkeydown={onTextKeyDown}
          onblur={() => commitTextEdit()}
          onpointerdown={(event) => event.stopPropagation()}
          onpointerup={(event) => event.stopPropagation()}
          oncontextmenu={(event) => event.stopPropagation()}
        />
      {/if}

      <div
        bind:clientWidth={toolbarW}
        bind:clientHeight={toolbarH}
        data-testid="screenshot-toolbar"
        role="toolbar"
        tabindex="-1"
        aria-label={t('composer.screenshotToolbar')}
        style="position: absolute; left: {toolbarPos.x}px; top: {toolbarPos.y}px; display: flex; align-items: center; gap: 2px; padding: 4px 6px; border-radius: 10px; background: rgba(24, 24, 27, 0.94); box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35); white-space: nowrap; width: max-content;"
        onpointerdown={(event) => event.stopPropagation()}
        onpointerup={(event) => event.stopPropagation()}
        oncontextmenu={(event) => {
          event.stopPropagation();
          event.preventDefault();
        }}
      >
        <button
          type="button"
          class="{blockClass} {activeTool === 'rect' ? activeClass : ''}"
          title={t('composer.screenshotToolRect')}
          aria-label={t('composer.screenshotToolRect')}
          aria-pressed={activeTool === 'rect'}
          data-testid="screenshot-tool-rect"
          onclick={() => setTool('rect')}
        >
          <Square class="size-4" />
        </button>
        <button
          type="button"
          class="{blockClass} {activeTool === 'ellipse' ? activeClass : ''}"
          title={t('composer.screenshotToolEllipse')}
          aria-label={t('composer.screenshotToolEllipse')}
          aria-pressed={activeTool === 'ellipse'}
          data-testid="screenshot-tool-ellipse"
          onclick={() => setTool('ellipse')}
        >
          <Circle class="size-4" />
        </button>
        <button
          type="button"
          class="{blockClass} {activeTool === 'arrow' ? activeClass : ''}"
          title={t('composer.screenshotToolArrow')}
          aria-label={t('composer.screenshotToolArrow')}
          aria-pressed={activeTool === 'arrow'}
          data-testid="screenshot-tool-arrow"
          onclick={() => setTool('arrow')}
        >
          <ArrowUpRight class="size-4" />
        </button>
        <button
          type="button"
          class="{blockClass} {activeTool === 'pen' ? activeClass : ''}"
          title={t('composer.screenshotToolPen')}
          aria-label={t('composer.screenshotToolPen')}
          aria-pressed={activeTool === 'pen'}
          data-testid="screenshot-tool-pen"
          onclick={() => setTool('pen')}
        >
          <Pencil class="size-4" />
        </button>
        <button
          type="button"
          class="{blockClass} {activeTool === 'text' ? activeClass : ''}"
          title={t('composer.screenshotToolText')}
          aria-label={t('composer.screenshotToolText')}
          aria-pressed={activeTool === 'text'}
          data-testid="screenshot-tool-text"
          onclick={() => setTool('text')}
        >
          <Type class="size-4" />
        </button>
        <button
          type="button"
          class="{blockClass} {activeTool === 'block' ? activeClass : ''}"
          title={t('composer.screenshotToolBlock')}
          aria-label={t('composer.screenshotToolBlock')}
          aria-pressed={activeTool === 'block'}
          data-testid="screenshot-tool-block"
          onclick={() => setTool('block')}
        >
          <span
            class="block size-3.5 rounded-[2px] border border-white/60"
            style="background: {activeColor};"
          ></span>
        </button>
        <button
          type="button"
          class={blockClass}
          title={t('composer.screenshotToolColor')}
          aria-label={t('composer.screenshotToolColor')}
          data-testid="screenshot-tool-color"
          onclick={cycleColor}
        >
          <span
            class="block size-3.5 rounded-full border border-white/70"
            style="background: {activeColor};"
          ></span>
        </button>
        <span
          style="display: inline-block; width: 1px; height: 18px; margin: 0 3px; background: rgba(255,255,255,0.18);"
        ></span>
        <button
          type="button"
          class={blockClass}
          title={undoLabel}
          aria-label={undoLabel}
          data-testid="screenshot-undo"
          disabled={shapes.length === 0}
          onclick={undoLast}
        >
          <Undo2 class="size-4" />
        </button>
        <button
          type="button"
          class={blockClass}
          title={t('composer.screenshotSave')}
          aria-label={t('composer.screenshotSave')}
          data-testid="screenshot-save"
          disabled={actionBusy}
          onclick={() => void saveSelection()}
        >
          <Download class="size-4" />
        </button>
        <button
          type="button"
          class={blockClass}
          title={t('composer.screenshotPin')}
          aria-label={t('composer.screenshotPin')}
          data-testid="screenshot-pin"
          disabled={actionBusy}
          onclick={() => void pinSelection()}
        >
          <Pin class="size-4" />
        </button>
        <span
          style="display: inline-block; width: 1px; height: 18px; margin: 0 3px; background: rgba(255,255,255,0.18);"
        ></span>
        <button
          type="button"
          class="{blockClass} text-red-400 hover:text-red-300"
          title={t('composer.screenshotCancel')}
          aria-label={t('composer.screenshotCancel')}
          data-testid="screenshot-cancel"
          onclick={cancelSession}
        >
          <X class="size-4" />
        </button>
        <button
          type="button"
          class="{blockClass} text-emerald-400 hover:text-emerald-300"
          title={t('composer.screenshotConfirm')}
          aria-label={t('composer.screenshotConfirm')}
          data-testid="screenshot-confirm"
          disabled={submitting || actionBusy}
          onclick={confirmSelection}
        >
          <Check class="size-4" />
        </button>
      </div>
    {:else if dragSelectionRect}
      <div
        data-testid="screenshot-overlay-draft-selection"
        style="position: absolute; left: {dragSelectionRect.x}px; top: {dragSelectionRect.y}px; width: {dragSelectionRect.width}px; height: {dragSelectionRect.height}px; box-sizing: border-box; border: 2px solid #22c55e; box-shadow: 0 0 0 10000px rgba(0, 0, 0, 0.45); pointer-events: none;"
      ></div>
    {:else if hoverCandidate}
      <div
        data-testid="screenshot-overlay-candidate"
        style="position: absolute; left: {hoverCandidate.x}px; top: {hoverCandidate.y}px; width: {hoverCandidate.width}px; height: {hoverCandidate.height}px; box-sizing: border-box; border: 2px solid #22c55e; background: rgba(34, 197, 94, 0.06); pointer-events: none;"
      ></div>
      <div
        data-testid="screenshot-candidate-label"
        style="position: absolute; left: {candidateLabelPos.x}px; top: {candidateLabelPos.y}px; padding: 1px 6px; border-radius: 4px; background: rgba(0, 0, 0, 0.6); color: #fff; font-size: 12px; line-height: 18px; white-space: nowrap; pointer-events: none; font-variant-numeric: tabular-nums;"
      >
        {candidateLabel}
      </div>
    {:else}
      <div
        data-testid="screenshot-overlay-mask"
        style="position: absolute; inset: 0; background: rgba(0, 0, 0, 0.35); pointer-events: none;"
      ></div>
    {/if}

    {#if !selection}
      <div
        data-testid="screenshot-overlay-hint"
        style="position: absolute; top: 16px; left: 50%; transform: translateX(-50%); padding: 4px 12px; border-radius: 9999px; background: rgba(0, 0, 0, 0.65); color: #fff; font-size: 12px; line-height: 1.5; white-space: nowrap; pointer-events: none;"
      >
        {t('composer.screenshotOverlayHint')}
      </div>
    {/if}

    {#if statusMessage}
      <div
        data-testid="screenshot-status"
        style="position: absolute; bottom: 24px; left: 50%; transform: translateX(-50%); padding: 6px 14px; border-radius: 9999px; background: rgba(0, 0, 0, 0.78); color: #fff; font-size: 13px; line-height: 1.4; white-space: nowrap; pointer-events: none;"
      >
        {statusMessage}
      </div>
    {/if}
  {/if}
</div>
