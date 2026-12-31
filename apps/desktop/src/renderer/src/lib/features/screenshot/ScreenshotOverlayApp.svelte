<script lang="ts">
  import { t } from '$lib/i18n';
  import {
    isSelectionTooSmall,
    normalizeSelection,
    selectionToImageRect,
    type ScreenshotPoint,
    type ScreenshotRect,
    type ScreenshotSize,
  } from './screenshot-geometry';
  import type { ScreenshotOverlayConfig, ScreenshotOverlayDone } from './screenshot-types';

  /**
   * 截图框选 overlay（主进程以 `?kcWindow=screenshot` 加载，每块屏幕一个全屏
   * 无边框置顶窗口）：
   * - 主进程先把屏幕截图（物理像素 PNG）备好，overlay `screenshotOverlayInit()`
   *   取回配置后铺满窗口显示（截图先于 overlay，不会把框选界面截进去）；
   * - 拖拽框选（左键任意方向）→ 松开即把选区委映射到截图像素坐标，用离屏 canvas
   *   裁出 PNG 并回传 `screenshotOverlayDone`；Esc / 右键 / 未拖出有效选区 → 取消；
   * - 结果由主进程关掉全部屏幕的 overlay 并解析 `captureScreenshot()` 的 Promise。
   */

  let config = $state<ScreenshotOverlayConfig | null>(null);
  let imgEl = $state<HTMLImageElement | null>(null);
  let dragStart = $state<ScreenshotPoint | null>(null);
  let selection = $state<ScreenshotRect | null>(null);
  let submitting = $state(false);
  let finished = false;

  function viewportSize(): ScreenshotSize {
    return { width: window.innerWidth, height: window.innerHeight };
  }

  function finish(result: ScreenshotOverlayDone): void {
    if (finished) return;
    finished = true;
    window.kepcup?.screenshotOverlayDone?.(result);
  }

  function cancel(): void {
    if (finished) return;
    dragStart = null;
    selection = null;
    finish({ kind: 'cancel' });
  }

  async function completeSelection(rect: ScreenshotRect): Promise<void> {
    const cfg = config;
    const img = imgEl;
    if (cfg === null || img === null) {
      cancel();
      return;
    }
    if (!img.complete) {
      await img.decode().catch(() => undefined);
    }
    if (finished) return;
    const imageWidth = img.naturalWidth > 0 ? img.naturalWidth : cfg.imageWidth;
    const imageHeight = img.naturalHeight > 0 ? img.naturalHeight : cfg.imageHeight;
    if (imageWidth < 1 || imageHeight < 1) {
      cancel();
      return;
    }
    const imageRect = selectionToImageRect(rect, viewportSize(), {
      width: imageWidth,
      height: imageHeight,
    });
    const canvas = document.createElement('canvas');
    canvas.width = imageRect.width;
    canvas.height = imageRect.height;
    const ctx = canvas.getContext('2d');
    if (ctx === null) {
      cancel();
      return;
    }
    try {
      ctx.drawImage(
        img,
        imageRect.x,
        imageRect.y,
        imageRect.width,
        imageRect.height,
        0,
        0,
        imageRect.width,
        imageRect.height,
      );
      const pngDataUrl = canvas.toDataURL('image/png');
      finish({
        kind: 'selection',
        rect: imageRect,
        pngDataUrl,
        width: imageRect.width,
        height: imageRect.height,
      });
    } catch {
      cancel();
    }
  }

  function localPoint(event: PointerEvent): ScreenshotPoint {
    return { x: event.clientX, y: event.clientY };
  }

  function onPointerDown(event: PointerEvent): void {
    if (finished || submitting) return;
    if (event.button === 2) {
      event.preventDefault();
      cancel();
      return;
    }
    if (event.button !== 0) return;
    if (config === null) return;
    event.preventDefault();
    const point = localPoint(event);
    dragStart = point;
    selection = normalizeSelection(point, point, viewportSize());
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获不可用时窗口级事件仍可完成框选。
    }
  }

  function onPointerMove(event: PointerEvent): void {
    if (dragStart === null || finished || submitting) return;
    selection = normalizeSelection(dragStart, localPoint(event), viewportSize());
  }

  function onPointerUp(event: PointerEvent): void {
    if (dragStart === null || finished || submitting) return;
    const start = dragStart;
    const end = localPoint(event);
    dragStart = null;
    const rect = normalizeSelection(start, end, viewportSize());
    selection = rect;
    if (isSelectionTooSmall(rect)) {
      cancel();
      return;
    }
    submitting = true;
    void completeSelection(rect).finally(() => {
      submitting = false;
    });
  }

  function onPointerCancel(): void {
    if (dragStart === null) return;
    dragStart = null;
    selection = null;
  }

  $effect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const init = window.kepcup?.screenshotOverlayInit;
        const cfg = typeof init === 'function' ? await init() : null;
        if (cancelled) return;
        if (cfg === null) {
          cancel();
          return;
        }
        config = cfg;
      } catch {
        if (!cancelled) cancel();
      }
    })();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
    };
  });
</script>

<div
  class="fixed inset-0 overflow-hidden bg-black"
  style="cursor: crosshair; user-select: none; touch-action: none;"
  role="application"
  aria-label={t('composer.screenshotOverlayHint')}
  data-testid="screenshot-overlay"
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerup={onPointerUp}
  onpointercancel={onPointerCancel}
  oncontextmenu={(event) => {
    event.preventDefault();
    cancel();
  }}
>
  {#if config}
    <img
      bind:this={imgEl}
      src={config.dataUrl}
      alt=""
      draggable="false"
      data-testid="screenshot-overlay-image"
      style="position: absolute; inset: 0; width: 100%; height: 100%; object-fit: fill; pointer-events: none; user-select: none;"
    />
    {#if selection && selection.width > 0 && selection.height > 0}
      <div
        data-testid="screenshot-overlay-selection"
        style="position: absolute; left: {selection.x}px; top: {selection.y}px; width: {selection.width}px; height: {selection.height}px; box-sizing: border-box; border: 2px solid #3b82f6; box-shadow: 0 0 0 10000px rgba(0, 0, 0, 0.35); pointer-events: none;"
      ></div>
    {:else}
      <div
        data-testid="screenshot-overlay-mask"
        style="position: absolute; inset: 0; background: rgba(0, 0, 0, 0.35); pointer-events: none;"
      ></div>
    {/if}
    <div
      data-testid="screenshot-overlay-hint"
      style="position: absolute; top: 16px; left: 50%; transform: translateX(-50%); padding: 4px 12px; border-radius: 9999px; background: rgba(0, 0, 0, 0.65); color: #fff; font-size: 12px; line-height: 1.5; white-space: nowrap; pointer-events: none;"
    >
      {t('composer.screenshotOverlayHint')}
    </div>
  {/if}
</div>
