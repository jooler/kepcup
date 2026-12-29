<script lang="ts">
  import type { Component } from 'svelte';
  import type { Attachment } from '@kepcup/shared';
  import {
    AudioLines,
    Expand,
    Film,
    Image as ImageIcon,
    Paperclip,
    Play,
    type LucideIcon,
  } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { attachmentUrl } from './attachments.svelte';
  import { getChatSession } from './chat-session-context';
  import { mediaViewer } from './media-viewer.svelte';
  import { fileViewer } from '$lib/features/files/file-viewer.svelte';
  import AudioPlayer from './AudioPlayer.svelte';
  import ArtVideoPlayer from './ArtVideoPlayer.svelte';

  /**
   * 消息附件行（docs/design/20-conversation-media.md）：按 mime 大类内联
   * 渲染——图片缩略图（点击灯箱）、音视频点击加载后内联播放（可再点放大进
   * 灯箱）、文件 chip 点击进统一文件预览层（FileViewer，能预览的直接看，不能
   * 预览的给说明 + 打开位置 / 打开方式 + 下载）。字节经 attachments.svelte.ts 的
   * 共享缓存（灯箱复用）。svg 等浏览器不可解码的图片格式由 <img> onerror 回退文件 chip。
   */
  let { attachments }: { attachments: Attachment[] } = $props();

  // Svelte 5 的 getContext 只能在组件初始化阶段调用：会话在初始化时取一次缓存，
  // 事件回调（openAttachment / ensureLoaded）里不得再调 getChatSession()，否则抛
  // lifecycle_outside_component。
  const session = getChatSession();

  type AttachmentKind = 'image' | 'video' | 'audio' | 'file';

  function kindOf(mime: string): AttachmentKind {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    return 'file';
  }

  const KIND_ICONS: Record<AttachmentKind, LucideIcon> = {
    image: ImageIcon,
    video: Film,
    audio: AudioLines,
    file: Paperclip,
  };

  /** 同一条消息里可进灯箱的媒体（图片 / 视频 / 音频；文件不进——灯箱只按
   * 媒体渲染，文件条目会被当作图片渲染出破图）。 */
  const mediaItems = $derived(
    attachments.filter((a) => {
      const kind = kindOf(a.mime);
      return kind === 'image' || kind === 'video' || kind === 'audio';
    }),
  );

  function sizeLabel(bytes: number): string {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}KB`;
    return `${Math.round((bytes / (1024 * 1024)) * 10) / 10}MB`;
  }

  // --- 逐附件的加载态（字节按需拉取） ---------------------------------------

  type LoadState = { url: string | null; failed: boolean };
  const loaded = $state<Record<string, LoadState>>({});

  function stateOf(attachment: Attachment): LoadState {
    return loaded[attachment.id] ?? { url: null, failed: false };
  }

  /** 本消息所属会话的来源（T7：团队会话的附件字节经团队连接拉取）。 */
  function sourceOf(): SourceId {
    return session.source;
  }

  function ensureLoaded(attachment: Attachment): void {
    if (loaded[attachment.id] !== undefined) return;
    loaded[attachment.id] = { url: null, failed: false };
    attachmentUrl(attachment, sourceOf())
      .then((url) => {
        loaded[attachment.id] = { url, failed: false };
      })
      .catch(() => {
        loaded[attachment.id] = { url: null, failed: true };
      });
  }

  function openLightbox(attachment: Attachment): void {
    const index = mediaItems.findIndex((item) => item.id === attachment.id);
    mediaViewer.show(mediaItems, Math.max(0, index));
  }

  /** 文件 chip → 统一文件预览层（图片/文本/PDF/Office 等可预览格式直接看；
   * 其余给说明 + 打开文件位置 / 打开方式 / 下载）。 */
  function openAttachment(attachment: Attachment): void {
    fileViewer.showAttachment(
      {
        id: attachment.id,
        fileName: attachment.fileName,
        mime: attachment.mime,
        size: attachment.size,
        source: sourceOf(),
        conversationId: attachment.conversationId,
        relPath: attachment.relPath,
      },
      session,
    );
  }

  /** 图片加载失败（svg/HEIC 等浏览器不可解码）→ 回退文件 chip。 */
  function markImageFailed(attachment: Attachment): void {
    loaded[attachment.id] = { url: null, failed: true };
  }

  // 图片缩略图挂载即加载（音视频保持点击加载，避免大文件自动下载）。
  $effect(() => {
    for (const attachment of attachments) {
      if (kindOf(attachment.mime) === 'image') ensureLoaded(attachment);
    }
  });
</script>

<div class="mb-1 flex flex-wrap gap-1">
  {#each attachments as attachment (attachment.id)}
    {@const kind = kindOf(attachment.mime)}
    {@const state = stateOf(attachment)}
    {#if kind === 'image' && !state.failed}
      <!-- 图片缩略图：固定 86×86 正方形，图片 object-cover 按比例填满裁切（无内边距 / 空隙）；
           多图由外层 flex-wrap 横向排列、超出一行自动换行。 -->
      <button
        type="button"
        class="group relative size-[86px] shrink-0 overflow-hidden rounded-xl border border-border/50 p-0"
        onclick={() => openLightbox(attachment)}
        data-testid="attachment-image"
        aria-label={t('attachments.openPreview', { name: attachment.fileName })}
      >
        {#if state.url !== null}
          <img
            src={state.url}
            alt={attachment.fileName}
            class="block size-full object-cover"
            loading="lazy"
            onerror={() => markImageFailed(attachment)}
          />
        {:else}
          <div
            class="flex size-full items-center justify-center bg-muted/40"
            data-testid="attachment-image-loading"
          >
            <ImageIcon class="size-5 animate-pulse text-muted-foreground" />
          </div>
        {/if}
      </button>
    {:else if kind === 'video'}
      {#if state.url !== null}
        <!-- 对话内联视频：ArtPlayer 播放，容器宽度 = min(原始宽度, 消息容器宽度)，
             高度按原始宽高比等比计算（ArtVideoPlayer / art-video-size.ts）。 -->
        <div class="relative max-w-full min-w-0" data-testid="attachment-video">
          <ArtVideoPlayer src={state.url} />
          <button
            type="button"
            class="absolute top-1.5 right-1.5 z-10 flex size-6 items-center justify-center rounded-full bg-black/50 text-white transition-colors hover:bg-black/70"
            onclick={() => openLightbox(attachment)}
            aria-label={t('attachments.openPreview', { name: attachment.fileName })}
            title={t('attachments.openPreview', { name: attachment.fileName })}
            data-testid="attachment-video-expand"
          >
            <Expand class="size-3.5" aria-hidden="true" />
          </button>
        </div>
      {:else if state.failed}
        {@render fileChip({
          kind: 'video',
          fileName: attachment.fileName,
          onOpen: () => openAttachment(attachment),
        })}
      {:else}
        <button
          type="button"
          class="relative flex h-24 w-44 items-center justify-center overflow-hidden rounded-xl border border-border/50 bg-black/80 text-white"
          onclick={() => ensureLoaded(attachment)}
          data-testid="attachment-video-placeholder"
          aria-label={t('attachments.playVideo', { name: attachment.fileName })}
        >
          <Play class="size-8" />
          <span class="absolute bottom-1 left-2 text-[10px] text-white/80">
            {attachment.fileName} · {sizeLabel(attachment.size)}
          </span>
        </button>
      {/if}
    {:else if kind === 'audio'}
      {#if state.url !== null}
        <!-- 统一 H5 播放器（53 号修订 v2 V2-2）：替代裸 <audio controls>。 -->
        <div
          class="flex w-72 items-center gap-1.5 rounded-xl border bg-background/60 px-3 py-2"
          data-testid="attachment-audio"
        >
          <div class="min-w-0 flex-1">
            <AudioPlayer
              src={state.url}
              name={attachment.fileName}
              testId="attachment-audio-player"
            />
          </div>
          <button
            type="button"
            class="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onclick={() => openLightbox(attachment)}
            aria-label={t('attachments.openPreview', { name: attachment.fileName })}
            title={t('attachments.openPreview', { name: attachment.fileName })}
            data-testid="attachment-audio-expand"
          >
            <Expand class="size-3.5" aria-hidden="true" />
          </button>
        </div>
      {:else if state.failed}
        {@render fileChip({
          kind: 'audio',
          fileName: attachment.fileName,
          onOpen: () => openAttachment(attachment),
        })}
      {:else}
        <!-- 文件名可能是无断行长 token：chip 收在容器内并截断，与 fileChip 同规 -->
        <button
          type="button"
          class="flex max-w-full min-w-0 items-center gap-2 rounded-full border bg-background px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
          onclick={() => ensureLoaded(attachment)}
          data-testid="attachment-audio-placeholder"
        >
          <AudioLines class="size-3.5 shrink-0" />
          <span class="min-w-0 truncate">{attachment.fileName} · {sizeLabel(attachment.size)}</span>
        </button>
      {/if}
    {:else}
      {@render fileChip({
        kind: 'file',
        fileName: attachment.fileName,
        size: attachment.size,
        onOpen: () => openAttachment(attachment),
      })}
    {/if}
  {/each}
</div>

{#snippet fileChip(props: {
  kind: AttachmentKind;
  fileName: string;
  size?: number;
  onOpen: () => void;
})}
  {@const Icon = KIND_ICONS[props.kind] as unknown as Component<{ class?: string }>}
  <button
    type="button"
    class="group flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
    onclick={props.onOpen}
    aria-label={t('attachments.openPreview', { name: props.fileName })}
    title={t('attachments.openPreview', { name: props.fileName })}
    data-testid="attachment-chip"
  >
    <Icon class="size-3" />
    <span class="max-w-48 truncate">{props.fileName}</span>
    {#if props.size !== undefined}
      <span class="text-[10px] opacity-70">{sizeLabel(props.size)}</span>
    {/if}
    <Expand class="size-3 opacity-0 transition-opacity group-hover:opacity-100" />
  </button>
{/snippet}
