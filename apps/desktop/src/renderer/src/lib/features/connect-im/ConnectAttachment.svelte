<script lang="ts">
  import type { AttachmentRecord } from '@kepcup/chat-store';
  import { onDestroy, tick } from 'svelte';
  import {
    Download,
    FileText,
    FolderOpen,
    Image as ImageIcon,
    Loader2,
    RotateCw,
    Video,
    X,
  } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { connectIm } from './connect-im.svelte';
  import { resolveConnectVideoStage, resolvePlaybackKind, variantKey } from './connect-im-media';
  import { formatBytes } from './platform-chat';
  import ArtVideoPlayer from '$lib/features/chats/ArtVideoPlayer.svelte';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';

  let {
    attachment,
    messageType = 'image',
  }: { attachment: AttachmentRecord; messageType?: 'image' | 'video' | 'file' } = $props();

  const isVideo = $derived(messageType === 'video' || attachment.mediaType === 'video');
  const isImage = $derived(
    !isVideo &&
      (messageType === 'image' ||
        attachment.mediaType === 'image' ||
        attachment.mime.startsWith('image/')),
  );
  const originalDeleted = $derived(attachment.originalDeletedAt !== null);
  const useVariantFlow = $derived(
    isImage &&
      (attachment.thumb !== null ||
        attachment.preview !== null ||
        attachment.originalDeletedAt !== null ||
        attachment.variantStatus === 'ready'),
  );
  const hasThumbVariant = $derived(
    attachment.thumb !== null || attachment.variantStatus === 'ready',
  );

  const previewKey = $derived(variantKey(attachment.attachmentId, 'preview'));
  const thumbKey = $derived(variantKey(attachment.attachmentId, 'thumb'));
  const variantPreviewSrc = $derived(connectIm.variantPreviews[previewKey] ?? null);
  const variantThumbSrc = $derived(connectIm.variantPreviews[thumbKey] ?? null);
  const previewError = $derived(connectIm.variantErrors[previewKey] ?? null);
  const previewBusy = $derived(connectIm.variantBusy[previewKey] ?? null);

  const legacyPreview = $derived(connectIm.attachmentPreviews[attachment.attachmentId] ?? null);
  const busy = $derived(connectIm.attachmentBusy[attachment.attachmentId] ?? null);
  const legacyError = $derived(connectIm.attachmentErrors[attachment.attachmentId] ?? null);
  const progress = $derived.by(() => {
    if (attachment.sizeBytes <= 0) return 0;
    const bytes = Math.max(0, Math.min(attachment.sizeBytes, attachment.downloadedBytes));
    return Math.round((bytes / attachment.sizeBytes) * 100);
  });

  let previewOpen = $state(false);
  let lightboxEl: HTMLDivElement | null = $state<HTMLDivElement | null>(null);
  let originalUrl = $state<string | null>(null);
  let originalLoading = $state(false);
  let originalError = $state<string | null>(null);

  // 视频播放（签发短时效 URL 后交给 ArtVideoPlayer / ArtPlayer 播放）。
  let playbackUrl = $state<string | null>(null);
  let playbackLoading = $state(false);
  let playbackError = $state<string | null>(null);
  let videoExpiredHint = $state<string | null>(null);
  const videoStage = $derived(
    resolveConnectVideoStage({
      hasPlaybackUrl: playbackUrl !== null,
      playbackError,
      expiredHint: videoExpiredHint,
      originalDeleted,
    }),
  );
  const videoSrc = $derived(videoStage === 'player' ? (playbackUrl ?? '') : '');

  let disposed = false;
  onDestroy(() => {
    disposed = true;
  });

  // 灯箱是最上层（z-50，压过群管理面板等）：Esc 只关灯箱，交给全局 Esc 仲裁。
  $effect(() => {
    if (!previewOpen) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.lightbox,
      onEscape: () => {
        previewOpen = false;
      },
    });
  });

  // 视频默认展示 ArtPlayer：挂载即换取短时效签名 URL（默认暂停态，点击播放，
  // 不自动起播），不再先显示占位按钮要求用户再点一次。每个附件只自动发起一次，
  // 失败由错误区的重试按钮再次触发；原文件已清理直接进入过期态。
  let autoStartedId: string | null = null;
  $effect(() => {
    if (!isVideo) return;
    const id = attachment.attachmentId;
    if (autoStartedId === id) return;
    autoStartedId = id;
    playbackLoading = false;
    playbackUrl = null;
    playbackError = null;
    videoExpiredHint = null;
    if (attachment.originalDeletedAt !== null) {
      videoExpiredHint = t('connectIm.videoExpired');
      return;
    }
    void startPlayback();
  });

  // 图片（阶段 A 变体链路）：先下载极小缩略图作占位，再加载预览图。
  $effect(() => {
    if (!useVariantFlow) return;
    const id = attachment.attachmentId;
    if (hasThumbVariant) {
      const k = variantKey(id, 'thumb');
      const thumbReady =
        connectIm.variantPreviews[k] !== undefined || connectIm.variantErrors[k] != null;
      if (!thumbReady) {
        if ((connectIm.variantBusy[k] ?? null) === null && connectIm.variantErrors[k] == null) {
          void connectIm.ensureVariantPreview(id, 'thumb');
        }
        return;
      }
    }
    const kPreview = variantKey(id, 'preview');
    if (
      connectIm.variantPreviews[kPreview] === undefined &&
      (connectIm.variantBusy[kPreview] ?? null) === null &&
      connectIm.variantErrors[kPreview] == null
    ) {
      void connectIm.ensureVariantPreview(id, 'preview');
    }
  });

  // 图片（旧服务端 / 未生成变体）：沿用原图本地缓存预览。
  $effect(() => {
    if (!isImage || useVariantFlow) return;
    const id = attachment.attachmentId;
    if (attachment.localStatus === 'ready') {
      if (legacyPreview === null && busy !== 'reading') void connectIm.loadAttachmentPreview(id);
    } else if (attachment.localStatus === 'none' && busy === null && legacyError === null) {
      void connectIm.ensureImage(id);
    }
  });

  // 视频封面缩略图。
  $effect(() => {
    if (!isVideo || !hasThumbVariant) return;
    const id = attachment.attachmentId;
    const k = variantKey(id, 'thumb');
    if (
      connectIm.variantPreviews[k] === undefined &&
      (connectIm.variantBusy[k] ?? null) === null &&
      connectIm.variantErrors[k] == null
    ) {
      void connectIm.ensureVariantPreview(id, 'thumb');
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

  async function openLightbox(): Promise<void> {
    originalUrl = null;
    originalError = null;
    previewOpen = true;
    await tick();
    lightboxEl?.focus();
  }

  async function loadOriginal(): Promise<void> {
    if (originalLoading || originalDeleted) return;
    originalLoading = true;
    originalError = null;
    try {
      const resolved = await connectIm.resolveAttachmentUrl(attachment.attachmentId, 'original');
      if (resolved.resolvedVariant === 'original' && resolved.state === 'full') {
        originalUrl = resolved.url;
      } else {
        originalError = t('connectIm.imageExpired');
      }
    } catch (error) {
      originalError =
        error instanceof Error && error.message !== ''
          ? error.message
          : t('connectIm.imageOriginalFailed');
    } finally {
      originalLoading = false;
    }
  }

  async function startPlayback(): Promise<void> {
    if (playbackLoading) return;
    const id = attachment.attachmentId;
    playbackLoading = true;
    playbackError = null;
    videoExpiredHint = null;
    try {
      const resolved = await connectIm.resolveAttachmentUrl(id, 'original');
      if (disposed || attachment.attachmentId !== id) return;
      const kind = resolvePlaybackKind(resolved);
      if (kind === 'video') {
        playbackUrl = resolved.url;
      } else if (kind === 'expired') {
        videoExpiredHint = t('connectIm.videoExpired');
      } else {
        playbackError = t('connectIm.videoPlayFailed');
      }
    } catch (error) {
      if (disposed || attachment.attachmentId !== id) return;
      playbackError =
        error instanceof Error && error.message !== ''
          ? error.message
          : t('connectIm.videoPlayFailed');
    } finally {
      if (!disposed && attachment.attachmentId === id) playbackLoading = false;
    }
  }

  async function retryPreview(): Promise<void> {
    await connectIm.retryVariantPreview(attachment.attachmentId, 'preview');
    if (hasThumbVariant) {
      await connectIm.retryVariantPreview(attachment.attachmentId, 'thumb');
    }
  }
</script>

{#if isVideo}
  <div class="flex min-w-0 flex-col gap-1.5" data-testid="connect-im-video-attachment">
    {#if videoStage === 'player'}
      <!-- 对话内联视频：默认即 ArtPlayer 播放器（暂停态，点击播放），容器宽度取
           min(原始宽度, 消息容器宽度) 并保持原始宽高比；不使用自动起播。 -->
      <div class="max-w-full min-w-0" data-testid="connect-im-video-player">
        <ArtVideoPlayer
          src={videoSrc}
          onError={() => {
            playbackUrl = null;
            playbackError = t('connectIm.videoPlayFailed');
          }}
        />
      </div>
    {:else if videoStage === 'error'}
      <div
        class="flex flex-col gap-1 rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs"
        data-testid="connect-im-attachment-error"
      >
        <span class="text-destructive">{playbackError}</span>
        <Button
          size="xs"
          variant="outline"
          class="self-start"
          onclick={() => void startPlayback()}
          data-testid="connect-im-attachment-retry"
        >
          <RotateCw class="size-3" aria-hidden="true" />
          {t('connectIm.videoRetry')}
        </Button>
      </div>
    {:else if videoStage === 'expired'}
      <div
        class="relative flex h-40 w-60 max-w-full items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-muted/40"
      >
        {#if variantThumbSrc !== null}
          <img
            src={variantThumbSrc}
            alt={attachment.fileName}
            class="absolute inset-0 size-full object-cover"
            draggable="false"
            data-testid="connect-im-video-thumb"
          />
        {:else}
          <Video class="size-7 text-muted-foreground" aria-hidden="true" />
        {/if}
        <span
          class="absolute right-1.5 bottom-1.5 z-10 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white"
          data-testid="connect-im-video-expired"
        >
          {t('connectIm.imageExpiredShort')}
        </span>
      </div>
    {:else}
      <div
        class="relative flex h-40 w-60 max-w-full items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-muted/40"
        data-testid="connect-im-video-loading"
      >
        {#if variantThumbSrc !== null}
          <img
            src={variantThumbSrc}
            alt={attachment.fileName}
            class="absolute inset-0 size-full object-cover"
            draggable="false"
            data-testid="connect-im-video-thumb"
          />
        {/if}
        <span
          class="relative z-10 flex size-11 items-center justify-center rounded-full bg-black/55 text-white"
        >
          <Loader2 class="size-5 animate-spin" aria-hidden="true" />
        </span>
      </div>
    {/if}
    {#if videoExpiredHint !== null}
      <p class="text-xs text-muted-foreground" data-testid="connect-im-video-expired-hint">
        {videoExpiredHint}
      </p>
    {/if}
  </div>
{:else if isImage}
  <div class="relative" data-testid="connect-im-image-attachment">
    {#if useVariantFlow}
      {#if variantPreviewSrc !== null || variantThumbSrc !== null}
        <button
          type="button"
          class="group relative block max-w-64 overflow-hidden rounded-xl border border-border/60 bg-muted/30 p-0"
          onclick={() => void openLightbox()}
          aria-label={t('connectIm.imagePreview')}
          data-testid="connect-im-image-preview"
        >
          {#if variantPreviewSrc !== null}
            <img
              src={variantPreviewSrc}
              alt={attachment.fileName}
              class="block max-h-64 max-w-64 object-contain"
              draggable="false"
            />
          {:else if variantThumbSrc !== null}
            <img
              src={variantThumbSrc}
              alt={attachment.fileName}
              class="block h-40 w-40 scale-105 object-cover blur-sm"
              draggable="false"
              data-testid="connect-im-image-thumb"
            />
          {/if}
          {#if originalDeleted}
            <span
              class="absolute right-1.5 bottom-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white"
              data-testid="connect-im-image-expired"
            >
              {t('connectIm.imageExpiredShort')}
            </span>
          {/if}
          {#if previewBusy === 'downloading' || previewBusy === 'reading'}
            <span
              class="absolute inset-x-0 bottom-0 flex items-center justify-center bg-black/35 py-1 text-[11px] text-white"
              data-testid="connect-im-image-loading"
            >
              {t('connectIm.downloadingIndeterminate')}
            </span>
          {/if}
        </button>
        {#if variantPreviewSrc === null && previewError !== null}
          <div
            class="mt-1 flex max-w-64 items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2 py-1 text-xs"
            data-testid="connect-im-image-preview-error"
          >
            <span class="min-w-0 flex-1 truncate text-destructive">{previewError}</span>
            <Button
              size="xs"
              variant="outline"
              onclick={() => void retryPreview()}
              data-testid="connect-im-image-preview-retry"
            >
              <RotateCw class="size-3" aria-hidden="true" />
              {t('connectIm.retryDownload')}
            </Button>
          </div>
        {/if}
      {:else if previewError !== null}
        <div
          class="flex w-56 flex-col gap-1 rounded-xl border border-destructive/30 bg-destructive/5 p-2.5 text-xs"
          data-testid="connect-im-attachment-error"
        >
          <span class="flex items-center gap-1.5 text-destructive">
            <ImageIcon class="size-3.5" aria-hidden="true" />
            {previewError}
          </span>
          <Button
            size="xs"
            variant="outline"
            class="self-start"
            onclick={() => void retryPreview()}
            data-testid="connect-im-attachment-retry"
          >
            <RotateCw class="size-3" aria-hidden="true" />
            {t('connectIm.retryDownload')}
          </Button>
        </div>
      {:else}
        <div
          class="flex h-24 w-36 items-center justify-center rounded-xl border border-border/60 bg-muted/40 text-muted-foreground"
          data-testid="connect-im-image-loading"
        >
          <ImageIcon class="size-5 animate-pulse" aria-hidden="true" />
        </div>
      {/if}
    {:else if legacyPreview !== null}
      <button
        type="button"
        class="group relative block max-w-64 overflow-hidden rounded-xl border border-border/60 bg-muted/30 p-0"
        onclick={openLightbox}
        aria-label={t('connectIm.imagePreview')}
        data-testid="connect-im-image-preview"
      >
        <img
          src={legacyPreview}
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
        {#if originalDeleted}
          <span
            class="absolute top-1.5 right-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white"
            data-testid="connect-im-image-expired"
          >
            {t('connectIm.imageExpiredShort')}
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
    {:else if legacyError !== null}
      <div
        class="flex w-56 flex-col gap-1 rounded-xl border border-destructive/30 bg-destructive/5 p-2.5 text-xs"
        data-testid="connect-im-attachment-error"
      >
        <span class="flex items-center gap-1.5 text-destructive">
          <ImageIcon class="size-3.5" aria-hidden="true" />
          {legacyError}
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

    {#if previewOpen && (variantPreviewSrc !== null || variantThumbSrc !== null || legacyPreview !== null)}
      <!-- 图片预览浮层：Esc / 点击背板关闭；可再按需查看原图（签发短时效 URL）。 -->
      <div
        bind:this={lightboxEl}
        class="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/80 p-6"
        role="dialog"
        tabindex="-1"
        aria-label={t('connectIm.imagePreview')}
        data-testid="connect-im-image-lightbox"
      >
        <button
          type="button"
          class="absolute inset-0 cursor-default"
          tabindex="-1"
          aria-label={t('connectIm.closePreview')}
          onclick={() => (previewOpen = false)}
          data-testid="connect-im-image-lightbox-backdrop"
        ></button>
        <button
          type="button"
          class="absolute top-4 right-4 z-10 flex size-8 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70"
          aria-label={t('connectIm.closePreview')}
          onclick={() => (previewOpen = false)}
          data-testid="connect-im-image-lightbox-close"
        >
          <X class="size-4" aria-hidden="true" />
        </button>
        <img
          src={originalUrl ?? variantPreviewSrc ?? variantThumbSrc ?? legacyPreview ?? ''}
          alt={attachment.fileName}
          class="relative z-10 max-h-[80vh] max-w-full rounded-lg bg-black object-contain"
          data-testid="connect-im-lightbox-image"
        />
        <div class="relative z-10 flex flex-col items-center gap-1.5 text-xs text-white/90">
          {#if originalDeleted}
            <span data-testid="connect-im-image-expired-hint">{t('connectIm.imageExpired')}</span>
          {:else if originalUrl === null}
            <Button
              size="xs"
              variant="outline"
              disabled={originalLoading}
              onclick={() => void loadOriginal()}
              data-testid="connect-im-image-view-original"
            >
              {originalLoading
                ? t('connectIm.imageOriginalLoading')
                : t('connectIm.imageViewOriginal')}
            </Button>
          {/if}
          {#if originalError !== null}
            <span class="text-destructive-foreground" data-testid="connect-im-image-original-error">
              {originalError}
            </span>
          {/if}
        </div>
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
      {#if legacyError !== null}
        <p class="mt-0.5 text-[11px] text-destructive" data-testid="connect-im-attachment-error">
          {legacyError}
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
      {:else if legacyError !== null}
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
