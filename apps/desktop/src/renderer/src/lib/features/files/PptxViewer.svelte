<script lang="ts">
  import { t } from '$lib/i18n';
  import { mountPptxPreview } from './pptx-preview';

  let {
    bytes,
    onfallback,
  }: {
    bytes: Uint8Array;
    onfallback: () => void;
  } = $props();

  let host = $state<HTMLDivElement | null>(null);
  let ready = $state(false);

  $effect(() => {
    const container = host;
    const data = bytes;
    if (container === null) return;
    // 每次挂载用独立子容器：旧请求若在新文件挂载后才结束，handle.destroy()
    // 只会清掉它自己的子容器，不会把新预览擦掉。
    const mountTarget = document.createElement('div');
    container.appendChild(mountTarget);
    let cancelled = false;
    let destroy: (() => void) | null = null;
    ready = false;
    void (async () => {
      try {
        const handle = await mountPptxPreview(mountTarget, data);
        if (cancelled) {
          handle.destroy();
          return;
        }
        destroy = handle.destroy;
        ready = true;
      } catch {
        if (!cancelled) onfallback();
      }
    })();
    return () => {
      cancelled = true;
      destroy?.();
      mountTarget.remove();
    };
  });
</script>

<div class="relative h-full overflow-auto bg-muted/30 p-4">
  {#if !ready}
    <div class="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
      {t('files.loading')}
    </div>
  {/if}
  <div
    bind:this={host}
    class="pptx-preview-host mx-auto w-full"
    data-testid="file-viewer-pptx"
  ></div>
</div>
