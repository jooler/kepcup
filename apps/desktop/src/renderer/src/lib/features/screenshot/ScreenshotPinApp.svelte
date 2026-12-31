<script lang="ts">
  import { tick } from 'svelte';
  import { X } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { applyPinClose, applyPinConfig, isPinDismissKey } from './screenshot-pin-state';
  import type { ScreenshotPinConfig } from './screenshot-types';

  /**
   * 钉图窗口（`?kcWindow=screenshot-pin`）：把选区画面钉在桌面最上层，
   * 整窗可拖动（-webkit-app-region: drag，关闭按钮 no-drag），Esc / 关闭按钮销毁。
   * 图像由主进程 `screenshot-pin:init` 回传（不落盘）；图像解码并绘制后再通知
   * 主进程显示窗口（`screenshot-pin:ready`，主进程另有 1.5s 兜底显示）。
   */

  let config = $state<ScreenshotPinConfig | null>(null);
  let closing = false;
  let imgEl = $state<HTMLImageElement | null>(null);
  let readySent = false;

  function closePin(): void {
    const next = applyPinClose(closing);
    if (!next.shouldClose) return;
    closing = true;
    const close = window.kepcup?.screenshotPinClose;
    if (typeof close === 'function') void close();
  }

  async function notifyReadyWhenPainted(): Promise<void> {
    if (readySent) return;
    await tick();
    const img = imgEl;
    if (img !== null) {
      try {
        await img.decode();
      } catch {
        // 解码失败也照常通知 ready，由主进程兜底显示。
      }
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 50);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(finish));
      } else {
        finish();
      }
    });
    if (readySent) return;
    readySent = true;
    window.kepcup?.screenshotPinReady?.();
  }

  $effect(() => {
    let cancelled = false;
    void window.kepcup
      ?.screenshotPinInit?.()
      .then((cfg) => {
        if (cancelled || cfg === null || cfg === undefined) return;
        config = applyPinConfig(config, cfg);
        void notifyReadyWhenPainted();
      })
      .catch(() => undefined);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isPinDismissKey(event.key)) return;
      event.preventDefault();
      closePin();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
    };
  });
</script>

<div
  class="fixed inset-0 overflow-hidden bg-[#111111]"
  data-testid="screenshot-pin"
  style="-webkit-app-region: drag;"
>
  {#if config}
    <img
      bind:this={imgEl}
      src={config.dataUrl}
      alt=""
      draggable="false"
      data-testid="screenshot-pin-image"
      style="width: 100%; height: 100%; object-fit: fill; display: block; user-select: none; pointer-events: none;"
    />
    <button
      type="button"
      aria-label={t('composer.screenshotPinClose')}
      title={t('composer.screenshotPinClose')}
      data-testid="screenshot-pin-close"
      onclick={closePin}
      style="-webkit-app-region: no-drag; position: absolute; top: 6px; right: 6px; width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; border-radius: 9999px; border: none; background: rgba(0, 0, 0, 0.6); color: #fff; cursor: pointer;"
    >
      <X class="size-3.5" />
    </button>
  {/if}
</div>
