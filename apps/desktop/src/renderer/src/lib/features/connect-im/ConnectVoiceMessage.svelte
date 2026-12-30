<script lang="ts">
  import type { MessageRecord } from '@kepcup/chat-store';
  import { onDestroy } from 'svelte';
  import { Loader2, Pause, Play } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { voiceWaveformProfile } from '../chats/voice-message';
  import { connectIm } from './connect-im.svelte';
  import { formatVoiceDuration, resolvePlaybackKind, voiceDurationMs } from './connect-im-media';

  /**
   * Connect 语音消息气泡：外观与数字员工对话的 VoiceMessageBubble 一致（药丸形
   * 气泡 + 左侧播放 / 暂停圆钮 + 波形 + 时长，转写正文作为 caption 放在气泡下方），
   * 数据侧仍走 Connect 的媒体变体管线（本地 Blob / 主进程媒体代理 URL）。
   */
  let { message, own = false }: { message: MessageRecord; own?: boolean } = $props();

  const durationText = $derived(formatVoiceDuration(voiceDurationMs(message)));
  const transcript = $derived(message.body.trim());
  const attachmentId = $derived(message.attachment?.attachmentId ?? message.attachmentId ?? null);
  /** 波形轮廓：与 VoiceMessageBubble 同一生成器（同一条消息稳定一致）。 */
  const waveform = $derived(voiceWaveformProfile(message.localId));

  let playing = $state(false);
  let loading = $state(false);
  let error = $state<string | null>(null);
  /** 播放进度 0..1（波形已播柱着色，与数字员工语音气泡一致）。 */
  let progress = $state(0);
  const playedBars = $derived(Math.round(progress * waveform.length));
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
      audio.ontimeupdate = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio = null;
    }
    playing = false;
    progress = 0;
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
      el.ontimeupdate = () => {
        if (Number.isFinite(el.duration) && el.duration > 0) {
          progress = Math.min(1, el.currentTime / el.duration);
        }
      };
      el.onended = () => {
        playing = false;
        progress = 0;
        if (audio === el) audio = null;
        revokeLocalBlobUrl();
      };
      el.onerror = () => {
        playing = false;
        progress = 0;
        error = t('connectIm.voiceUnavailable');
        if (audio === el) audio = null;
        revokeLocalBlobUrl();
      };
      playing = true;
      await el.play().catch(() => {
        playing = false;
        progress = 0;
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
  class="flex max-w-full min-w-0 flex-col {own ? 'items-end' : 'items-start'}"
  data-testid="connect-im-voice-message"
  data-sender={own ? 'user' : 'bot'}
  data-duration-ms={voiceDurationMs(message) ?? ''}
>
  <button
    type="button"
    class="flex h-11 w-64 max-w-full cursor-pointer items-center gap-2.5 rounded-full px-2.5 text-left transition-opacity hover:opacity-90 {own
      ? 'bg-primary text-primary-foreground'
      : 'bg-muted text-foreground'} {loading ? 'cursor-default opacity-50' : ''}"
    aria-label={playing ? t('connectIm.voicePause') : t('connectIm.voicePlay')}
    title={playing ? t('connectIm.voicePause') : t('connectIm.voicePlay')}
    disabled={loading}
    onclick={() => void toggle()}
    data-testid="connect-im-voice-play"
  >
    <span
      class="flex size-7 shrink-0 items-center justify-center rounded-full {own
        ? 'bg-current/15'
        : 'bg-foreground/10'}"
      aria-hidden="true"
    >
      {#if loading}
        <Loader2 class="size-3.5 animate-spin" />
      {:else if playing}
        <Pause class="size-3.5" />
      {:else}
        <Play class="size-3.5" />
      {/if}
    </span>
    <span class="flex h-6 min-w-0 flex-1 items-center gap-[3px]" aria-hidden="true">
      {#each waveform as factor, index (index)}
        <span
          class="w-[3px] shrink-0 rounded-full bg-current transition-opacity duration-150"
          style="height:{Math.round(4 + factor * 16)}px; opacity:{index < playedBars ? 1 : 0.28}"
        ></span>
      {/each}
    </span>
    <span
      class="w-9 shrink-0 text-right text-[10px] tabular-nums opacity-70"
      data-testid="connect-im-voice-duration"
    >
      {durationText}
    </span>
  </button>
  {#if transcript !== ''}
    <!-- 转写原文（caption）：与数字员工语音气泡同款，放在气泡下方。 -->
    <p
      class="mt-1 max-w-full overflow-x-auto px-1 text-[13px] leading-relaxed whitespace-pre-wrap text-muted-foreground select-text"
      data-testid="connect-im-voice-transcript"
    >
      {transcript}
    </p>
  {/if}
  {#if error !== null}
    <p class="mt-1 px-1 text-[11px] text-destructive" data-testid="connect-im-voice-error">
      {error}
    </p>
  {/if}
</div>
