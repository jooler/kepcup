<script lang="ts">
  import type { AttachmentRecord } from '@kepcup/chat-store';
  import { Download, FileText, FolderOpen, Image as ImageIcon, RotateCw, X } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { connectIm } from './connect-im.svelte';
  import { formatBytes } from './platform-chat';

  let { attachment }: { attachment: AttachmentRecord } = $props();

  const isImage = $derived(attachment.mime.startsWith('image/'));
  const preview = $derived(connectIm.attachmentPreviews[attachment.attachmentId] ?? null);
  const busy = $derived(connectIm.attachmentBusy[attachment.attachmentId] ?? null);
  const error = $derived(connectIm.attachmentErrors[attachment.attachmentId] ?? null);
  const progress = $derived.by(() => {
    if (attachment.sizeBytes <= 0) return 0;
    const bytes = Math.max(0, Math.min(attachment.sizeBytes, attachment.downloadedBytes));
    return Math.round((bytes / attachment.sizeBytes) * 100);
  });

  let previewOpen = $state(false);

  $effect(() => {
    const id = attachment.attachmentId;
    if (isImage) {
      if (attachment.localStatus === 'ready') {
        if (preview === null && busy !== 'reading') void connectIm.loadAttachmentPreview(id);
      } else if (attachment.localStatus === 'none' && busy === null && error === null) {
        void connectIm.ensureImage(id);
      }
    }
  });

  async function startDownload(): Promise<void> {
    await connectIm.downloadAttachment(attachment.attachmentId);
  }

  async function openFile(): Promise<void> {
    await connectIm.openAttachment(attachment.attachmentId);
  }

  async function revealFile(): Promise<void> {
    await connectIm.revealAttachment(attachment.attachmentId);
  }
</script>

{#if isImage}
  <div class="relative" data-testid="connect-im-image-attachment">
    {#if preview !== null}
      <button
        type="button"
        class="group relative block max-w-64 overflow-hidden rounded-xl border border-border/60 bg-muted/30 p-0"
        onclick={() => (previewOpen = true)}
        aria-label={t('connectIm.imagePreview')}
        data-testid="connect-im-image-preview"
      >
        <img
          src={preview}
          alt={attachment.fileName}
          class="block max-h-64 max-w-64 object-contain"
          draggable="false"
        />
        {#if attachment.fileName}
          <span
            class="absolute inset-x-0 bottom-0 truncate bg-black/55 px-2 py-1 text-left text-[11px] text-white opacity-0 transition-opacity group-hover:opacity-100"
          >
            {attachment.fileName}
          </span>
        {/if}
      </button>
    {:else if attachment.localStatus === 'ready' || busy === 'reading'}
      <div
        class="flex h-24 w-36 items-center justify-center rounded-xl border border-border/60 bg-muted/40 text-muted-foreground"
        data-testid="connect-im-image-loading"
      >
        <ImageIcon class="size-5 animate-pulse" aria-hidden="true" />
      </div>
    {:else if error !== null}
      <div
        class="flex w-56 flex-col gap-1 rounded-xl border border-destructive/30 bg-destructive/5 p-2.5 text-xs"
        data-testid="connect-im-attachment-error"
      >
        <span class="flex items-center gap-1.5 text-destructive">
          <ImageIcon class="size-3.5" aria-hidden="true" />
          {error}
        </span>
        <Button
          size="xs"
          variant="outline"
          class="self-start"
          onclick={() => void startDownload()}
          data-testid="connect-im-attachment-retry"
        >
          <RotateCw class="size-3" aria-hidden="true" />
          {t('connectIm.retryDownload')}
        </Button>
      </div>
    {:else}
      <button
        type="button"
        class="flex h-24 w-36 flex-col items-center justify-center gap-1.5 rounded-xl border border-border/60 bg-muted/40 text-xs text-muted-foreground transition-colors hover:bg-muted/60"
        onclick={() => void startDownload()}
        data-testid="connect-im-image-placeholder"
      >
        <ImageIcon class="size-5" aria-hidden="true" />
        {#if busy === 'downloading'}
          <span>
            {progress > 0
              ? t('connectIm.downloading', { percent: progress })
              : t('connectIm.downloadingIndeterminate')}
          </span>
          <span class="h-1 w-20 overflow-hidden rounded-full bg-border">
            <span class="block h-full bg-primary transition-[width]" style="width: {progress}%"
            ></span>
          </span>
        {:else}
          <span class="max-w-28 truncate">{attachment.fileName}</span>
        {/if}
      </button>
    {/if}
    {#if previewOpen && preview !== null}
      <!-- 图片预览浮层：Esc / 点击背板关闭。 -->
      <div
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
        role="dialog"
        tabindex="-1"
        aria-label={t('connectIm.imagePreview')}
        data-testid="connect-im-image-lightbox"
        onclick={() => (previewOpen = false)}
        onkeydown={(event) => {
          if (event.key === 'Escape') previewOpen = false;
        }}
      >
        <button
          type="button"
          class="absolute top-4 right-4 flex size-8 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70"
          aria-label={t('connectIm.closePreview')}
          onclick={(event) => {
            event.stopPropagation();
            previewOpen = false;
          }}
          data-testid="connect-im-image-lightbox-close"
        >
          <X class="size-4" aria-hidden="true" />
        </button>
        <img
          src={preview}
          alt={attachment.fileName}
          class="max-h-full max-w-full rounded-lg bg-black object-contain"
          onclick={(event) => event.stopPropagation()}
          role="presentation"
        />
      </div>
    {/if}
  </div>
{:else}
  <div
    class="flex max-w-72 items-center gap-2.5 rounded-xl border border-border/70 bg-background/70 p-2.5"
    data-testid="connect-im-file-attachment"
  >
    <span class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
      <FileText class="size-4 text-muted-foreground" aria-hidden="true" />
    </span>
    <div class="min-w-0 flex-1">
      <p class="truncate text-[13px] font-medium" title={attachment.fileName}>
        {attachment.fileName}
      </p>
      <p class="text-[11px] text-muted-foreground">
        {formatBytes(attachment.sizeBytes)}
        {#if busy === 'downloading'}
          · {progress > 0
            ? t('connectIm.downloading', { percent: progress })
            : t('connectIm.downloadingIndeterminate')}
        {/if}
      </p>
      {#if busy === 'downloading'}
        <div class="mt-1 h-1 w-full overflow-hidden rounded-full bg-border">
          <div class="h-full bg-primary transition-[width]" style="width: {progress}%"></div>
        </div>
      {/if}
      {#if error !== null}
        <p class="mt-0.5 text-[11px] text-destructive" data-testid="connect-im-attachment-error">
          {error}
        </p>
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-1">
      {#if attachment.localStatus === 'ready'}
        <Button
          size="xs"
          variant="outline"
          onclick={() => void openFile()}
          data-testid="connect-im-file-open"
        >
          {t('connectIm.open')}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t('connectIm.reveal')}
          title={t('connectIm.reveal')}
          onclick={() => void revealFile()}
          data-testid="connect-im-file-reveal"
        >
          <FolderOpen class="size-3.5" aria-hidden="true" />
        </Button>
      {:else if busy === 'downloading'}
        <span class="text-[11px] text-muted-foreground">{progress}%</span>
      {:else if error !== null}
        <Button
          size="xs"
          variant="outline"
          onclick={() => void startDownload()}
          data-testid="connect-im-attachment-retry"
        >
          <RotateCw class="size-3" aria-hidden="true" />
          {t('connectIm.retryDownload')}
        </Button>
      {:else}
        <Button
          size="xs"
          variant="outline"
          onclick={() => void startDownload()}
          data-testid="connect-im-file-download"
        >
          <Download class="size-3" aria-hidden="true" />
          {t('connectIm.download')}
        </Button>
      {/if}
    </div>
  </div>
{/if}
