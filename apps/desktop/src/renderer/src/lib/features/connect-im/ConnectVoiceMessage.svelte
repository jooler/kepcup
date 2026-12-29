<script lang="ts">
  import type { MessageRecord } from '@kepcup/chat-store';
  import { onDestroy } from 'svelte';
  import { AudioLines, Loader2, Pause, Play } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { connectIm } from './connect-im.svelte';
  import { formatVoiceDuration, resolvePlaybackKind, voiceDurationMs } from './connect-im-media';

  let { message }: { message: MessageRecord } = $props();

  const durationText = $derived(formatVoiceDuration(voiceDurationMs(message)));
  const transcript = $derived(message.body.trim());
  const attachmentId = $derived(message.attachment?.attachmentId ?? message.attachmentId ?? null);

  let playing = $state(false);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let audio: HTMLAudioElement | null = null;
  let localBlobUrl: string | null = null;

  function revokeLocalBlobUrl(): void {
    if (localBlobUrl !== null) {
      URL.revokeObjectURL(localBlobUrl);
      localBlobUrl = null;
    }
  }

  function stopAudio(): void {
    if (audio !== null) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio = null;
    }
    playing = false;
    revokeLocalBlobUrl();
  }

  async function toggle(): Promise<void> {
    if (playing) {
      stopAudio();
      return;
    }
    if (loading) return;
    if (attachmentId === null) {
      error = t('connectIm.voiceUnavailable');
      return;
    }
    loading = true;
    error = null;
    try {
      // 本地已有原文件（自己刚发 / 已缓存）：读成 Blob URL 离线播放；否则用主进程
      // 媒体代理协议 URL（kepcup-chat:）播放，不直接接触预签名远程 URL。
      let local: { url: string; mime: string } | null = null;
      if (message.attachment?.localStatus === 'ready') {
        local = await connectIm.readLocalMediaBlobUrl(attachmentId, 'original');
      }
      let url: string;
      let mime = message.attachment?.mime ?? '';
      if (local !== null) {
        url = local.url;
        mime = local.mime || mime;
      } else {
        const resolved = await connectIm.resolveAttachmentUrl(attachmentId, 'original');
        const kind = resolvePlaybackKind(resolved);
        if (kind === 'expired') {
          error = t('connectIm.voiceExpired');
          return;
        }
        if (kind !== 'audio') {
          error = t('connectIm.voiceUnavailable');
          return;
        }
        url = resolved.url;
        mime = resolved.mime;
      }
      if (!mime.toLowerCase().startsWith('audio/')) {
        if (local !== null) URL.revokeObjectURL(local.url);
        error = t('connectIm.voiceUnavailable');
        return;
      }
      stopAudio();
      if (local !== null) localBlobUrl = local.url;
      const el = new Audio(url);
      audio = el;
      el.onended = () => {
        playing = false;
        if (audio === el) audio = null;
        revokeLocalBlobUrl();
      };
      el.onerror = () => {
        playing = false;
        error = t('connectIm.voiceUnavailable');
        if (audio === el) audio = null;
        revokeLocalBlobUrl();
      };
      playing = true;
      await el.play().catch(() => {
        playing = false;
        error = t('connectIm.voiceUnavailable');
        revokeLocalBlobUrl();
      });
    } catch (errorCaught) {
      revokeLocalBlobUrl();
      error =
        errorCaught instanceof Error && errorCaught.message !== ''
          ? errorCaught.message
          : t('connectIm.voiceUnavailable');
    } finally {
      loading = false;
    }
  }

  onDestroy(stopAudio);
</script>

<div
  class="flex min-w-44 flex-col gap-1.5"
  data-testid="connect-im-voice-message"
  data-duration-ms={voiceDurationMs(message) ?? ''}
>
  <div class="flex items-center gap-2">
    <button
      type="button"
      class="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-background/70 text-foreground transition-colors hover:bg-muted disabled:opacity-50"
      aria-label={playing ? t('connectIm.voicePause') : t('connectIm.voicePlay')}
      title={playing ? t('connectIm.voicePause') : t('connectIm.voicePlay')}
      disabled={loading}
      onclick={() => void toggle()}
      data-testid="connect-im-voice-play"
    >
      {#if loading}
        <Loader2 class="size-4 animate-spin" aria-hidden="true" />
      {:else if playing}
        <Pause class="size-4" aria-hidden="true" />
      {:else}
        <Play class="size-4" aria-hidden="true" />
      {/if}
    </button>
    <span class="text-xs text-muted-foreground" data-testid="connect-im-voice-duration">
      {durationText}
    </span>
    <AudioLines class="ml-auto size-4 text-muted-foreground" aria-hidden="true" />
  </div>
  {#if transcript !== ''}
    <p class="text-sm break-words whitespace-pre-wrap" data-testid="connect-im-voice-transcript">
      {transcript}
    </p>
  {/if}
  {#if error !== null}
    <p class="text-[11px] text-destructive" data-testid="connect-im-voice-error">{error}</p>
  {/if}
</div>
