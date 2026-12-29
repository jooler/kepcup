<script lang="ts">
  import { AudioLines, Loader2, Settings2, Smile, WifiOff } from '@lucide/svelte';
  import { onDestroy, type Snippet } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { sensors } from '$lib/sensors/sensors.svelte';
  import { SensorDisabledError } from '$lib/sensors/types';
  import { connectIm } from './connect-im.svelte';
  import ConnectGroupPanel from './ConnectGroupPanel.svelte';
  import ConnectMessageItem from './ConnectMessageItem.svelte';
  import { conversationTitle } from './connect-im-format';
  import { BASIC_EMOJIS, MAX_VOICE_BYTES } from './connect-im-media';
  import {
    MAX_RECORDING_MS,
    MIN_RECORDING_MS,
    formatRecordingDuration,
    startVoiceRecording,
    type ActiveRecording,
  } from '../chats/voice-recorder';
  // 输入区直接复用数字员工对话的 Composer（connect 模式：默认两行布局，上输入、
  // 下按钮行；右侧语音输入 + 发送，左侧附件键 + 本组件经 leadingTools 传入的表情 /
  // 发语音键）。不再另写一套输入框。
  import Composer from '../chats/Composer.svelte';
  import {
    canStartVoiceMessage,
    connectVoiceMessageButtonDisabled,
    type ConnectComposerAdapter,
  } from '../chats/composer-connect';

  let { headerActions }: { headerActions?: Snippet } = $props();

  const conversation = $derived(connectIm.activeConversation);
  const members = $derived(
    conversation === null
      ? []
      : (connectIm.membersByConversation[conversation.conversationId] ?? []),
  );
  const title = $derived(
    conversation === null
      ? ''
      : conversationTitle(
          conversation,
          members,
          connectIm.selfUserId,
          connectIm.account?.displayName ?? null,
        ),
  );
  const showSender = $derived(
    conversation !== null && (conversation.type === 'group' || conversation.type === 'official'),
  );
  const activeMemberCount = $derived(members.filter((member) => member.status === 'active').length);
  const canManageGroup = $derived(
    conversation !== null &&
      conversation.type === 'group' &&
      conversation.status === 'active' &&
      connectIm.groupManagementAvailable,
  );
  // 旧 preload / 主进程未重启时缺阶段 C 方法：隐藏入口但给出重启提示（与新建表单一致）。
  const groupManagementUnavailable = $derived(
    conversation !== null &&
      conversation.type === 'group' &&
      conversation.status === 'active' &&
      !connectIm.groupManagementAvailable,
  );

  /** Connect 输入坞适配器：发文本 / 附件固定到发起时的会话 id，目标已不是当前会话就报错（切会话后不发到新会话）；ASR 未配置时按 Connect 口径 toast。 */
  const composerAdapter = $derived.by<ConnectComposerAdapter | null>(() => {
    if (conversation === null) return null;
    const conversationId = conversation.conversationId;
    const assertCurrent = (): void => {
      if (connectIm.selectedConversationId !== conversationId) {
        throw new Error(t('connectIm.sendFailed'));
      }
    };
    return {
      conversationId,
      isCurrent: () => connectIm.selectedConversationId === conversationId,
      sendText: async (text) => {
        assertCurrent();
        await connectIm.sendText(text);
      },
      sendAttachment: async (file, caption) => {
        assertCurrent();
        await connectIm.sendAttachment(file, caption);
      },
      onAsrUnavailable: () => {
        toast.error(t('connectIm.asrNotConfigured'));
      },
    };
  });

  let listEl = $state<HTMLElement | null>(null);
  let composer = $state<Composer | null>(null);
  let lastScrollKey = '';

  let emojiOpen = $state(false);
  let groupPanelOpen = $state(false);

  // 发语音（语音消息）：录音 → connectIm.sendVoice(WAV 附件 + durationMs)。
  // 语音输入（转文字填输入框）由 Composer 的语音键承担，不在这里重复；
  // 两路录音互斥：本组件录音 / 发送在途 → Composer Mic 禁用；Composer 语音输入占用 → 本组件发语音禁用。
  let voiceInputBusy = $state(false);
  function setVoiceInputBusy(busy: boolean): void {
    voiceInputBusy = busy;
  }
  let recording = $state(false);
  let recordingElapsed = $state(0);
  let recordingBusy = $state(false);
  let activeRecording: ActiveRecording | null = null;
  let recordingTimer: ReturnType<typeof setInterval> | null = null;
  let recordingAutoStop: ReturnType<typeof setTimeout> | null = null;
  let recordingStartedAt = 0;
  let recordingSession = 0;
  let lastConversationId = connectIm.selectedConversationId;

  $effect(() => {
    const messages = connectIm.messages;
    const lastId = messages.length > 0 ? messages[messages.length - 1]!.localId : '';
    const key = `${connectIm.selectedConversationId ?? ''}:${lastId}`;
    if (key === lastScrollKey) return;
    lastScrollKey = key;
    const el = listEl;
    if (el !== null) {
      queueMicrotask(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
  });

  // 切换会话时取消进行中的录音、关闭群管理面板与表情面板，避免把操作带到别的会话。
  $effect(() => {
    const id = connectIm.selectedConversationId;
    if (id !== lastConversationId) {
      lastConversationId = id;
      groupPanelOpen = false;
      emojiOpen = false;
      if (recording) cancelRecording();
    }
  });

  // 群聊解散 / 失去能力后自动关闭面板，不再停留在失效的群管理界面。
  $effect(() => {
    if (groupPanelOpen && !canManageGroup) groupPanelOpen = false;
  });

  function toggleGroupPanel(): void {
    if (!canManageGroup || conversation === null) return;
    const next = !groupPanelOpen;
    groupPanelOpen = next;
    if (next) void connectIm.refreshConversationDetail(conversation.conversationId);
  }

  function clearRecordingTimers(): void {
    if (recordingTimer !== null) clearInterval(recordingTimer);
    if (recordingAutoStop !== null) clearTimeout(recordingAutoStop);
    recordingTimer = null;
    recordingAutoStop = null;
  }

  function resetRecordingState(): void {
    clearRecordingTimers();
    activeRecording = null;
    recording = false;
    recordingElapsed = 0;
  }

  function cancelRecording(): void {
    recordingSession += 1;
    const active = activeRecording;
    resetRecordingState();
    recordingBusy = false;
    if (active !== null) active.cancel();
  }

  async function startVoiceMessage(): Promise<void> {
    if (!canStartVoiceMessage({ recording, recordingBusy, voiceInputBusy })) return;
    if (connectIm.selectedConversationId === null) return;
    if (!sensors.state.microphone.enabled) {
      toast.error(t('connectIm.micDisabled'));
      return;
    }
    let access: Awaited<ReturnType<typeof sensors.ensureAccess>>;
    try {
      access = await sensors.ensureAccess('microphone');
    } catch {
      toast.error(t('connectIm.micUnavailable'));
      return;
    }
    if (access !== 'granted') {
      toast.error(access === 'denied' ? t('connectIm.micDenied') : t('connectIm.micUnavailable'));
      return;
    }
    const session = ++recordingSession;
    let opened: Awaited<ReturnType<typeof sensors.open>> | null = null;
    let acquired: ActiveRecording;
    try {
      opened = await sensors.open('microphone');
      acquired = await startVoiceRecording(opened.stream, () => undefined);
    } catch (error) {
      if (opened !== null) {
        for (const track of opened.stream.getTracks()) track.stop();
      }
      if (error instanceof SensorDisabledError) {
        toast.error(t('connectIm.micDisabled'));
      } else {
        toast.error(
          t('connectIm.micFailed', {
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      return;
    }
    if (session !== recordingSession) {
      for (const track of opened.stream.getTracks()) track.stop();
      acquired.cancel();
      return;
    }
    activeRecording = acquired;
    recording = true;
    recordingStartedAt = Date.now();
    recordingElapsed = 0;
    recordingTimer = setInterval(() => {
      recordingElapsed = Date.now() - recordingStartedAt;
    }, 100);
    recordingAutoStop = setTimeout(() => {
      if (recording) void finishVoiceMessage();
    }, MAX_RECORDING_MS);
  }

  async function finishVoiceMessage(): Promise<void> {
    if (!recording || recordingBusy) return;
    const active = activeRecording;
    resetRecordingState();
    if (active === null) return;
    recordingBusy = true;
    try {
      const rec = await active.stop();
      if (rec.durationMs < MIN_RECORDING_MS) {
        toast.error(t('connectIm.recordingTooShort'));
        return;
      }
      if (rec.blob.size > MAX_VOICE_BYTES) {
        toast.error(t('connectIm.voiceTooLarge'));
        return;
      }
      if (rec.durationMs > MAX_RECORDING_MS + 500) {
        toast.error(t('connectIm.voiceTooLong'));
        return;
      }
      const durationMs = Math.min(Math.round(rec.durationMs), MAX_RECORDING_MS);
      try {
        await connectIm.sendVoice(rec.blob, durationMs);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('connectIm.sendFailed'));
      }
    } catch (error) {
      toast.error(
        t('connectIm.micFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      recordingBusy = false;
    }
  }

  function insertEmoji(emoji: string): void {
    composer?.insertText(emoji);
  }

  onDestroy(() => {
    recordingSession += 1;
    const active = activeRecording;
    resetRecordingState();
    if (active !== null) active.cancel();
  });

  const realtimeLabel = $derived(
    connectIm.realtimeStatus === 'connected'
      ? t('connectIm.realtimeConnected')
      : t('connectIm.realtimePolling'),
  );
</script>

<section
  class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
  data-testid="connect-im-chat"
>
  <header
    class="flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4"
    data-testid="connect-im-chat-header"
  >
    <div class="flex min-w-0 items-center gap-2">
      <h2 class="truncate text-sm font-medium" data-testid="connect-im-chat-title">
        {conversation === null ? t('connectIm.title') : title}
      </h2>
      {#if conversation !== null}
        {#if conversation.type === 'group' && activeMemberCount > 0}
          <span class="shrink-0 text-xs text-muted-foreground">
            {t('connectIm.membersCount', { count: activeMemberCount })}
          </span>
        {/if}
        {#if conversation.status === 'dissolved'}
          <span class="shrink-0 text-xs text-destructive"
            >{t('connectIm.system.conversationDissolved')}</span
          >
        {/if}
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-1">
      {#if canManageGroup}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('connectIm.groupManage')}
          title={t('connectIm.groupManage')}
          aria-expanded={groupPanelOpen}
          onclick={toggleGroupPanel}
          data-testid="connect-im-group-manage-button"
        >
          <Settings2 class="size-4" aria-hidden="true" />
        </Button>
      {:else if groupManagementUnavailable}
        <span
          class="max-w-56 truncate text-[11px] text-muted-foreground"
          title={t('connectIm.groupManageUnavailableRestart')}
          data-testid="connect-im-group-manage-unavailable"
        >
          {t('connectIm.groupManageUnavailableRestart')}
        </span>
      {/if}
      {#if conversation !== null}
        <span
          class={[
            'shrink-0 rounded-full border px-2 py-0.5 text-[11px]',
            connectIm.realtimeStatus === 'connected'
              ? 'border-primary/30 text-primary'
              : 'text-muted-foreground',
          ]}
          data-testid="connect-im-realtime-status"
          data-status={connectIm.realtimeStatus}
        >
          {realtimeLabel}
        </span>
      {/if}
      {@render headerActions?.()}
    </div>
  </header>

  {#if conversation === null}
    <div
      class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
      data-testid="connect-im-empty-chat"
    >
      <p class="text-sm text-muted-foreground">{t('connectIm.emptyChatHint')}</p>
    </div>
  {:else}
    {#if !connectIm.online}
      <div
        class="flex shrink-0 items-center gap-1.5 border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-300"
        data-testid="connect-im-offline-banner"
      >
        <WifiOff class="size-3.5" aria-hidden="true" />
        {t('connectIm.offlineBanner')}
      </div>
    {:else if connectIm.realtimeStatus === 'disconnected'}
      <div
        class="shrink-0 border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-300"
        data-testid="connect-im-reconnecting-banner"
      >
        {t('connectIm.reconnectingBanner')}
      </div>
    {/if}
    {#if connectIm.lastSyncError !== null}
      <div
        class="shrink-0 border-b border-destructive/20 bg-destructive/5 px-4 py-1.5 text-xs text-destructive"
        data-testid="connect-im-sync-error"
      >
        {t('connectIm.syncErrorBanner', { message: connectIm.lastSyncError })}
      </div>
    {/if}
    {#if connectIm.usage.pendingOutboxCount > 0}
      <div
        class="shrink-0 border-b border-border bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground"
        data-testid="connect-im-pending-banner"
      >
        {t('connectIm.pendingBanner', { count: connectIm.usage.pendingOutboxCount })}
      </div>
    {/if}

    <div
      class="min-h-0 flex-1 overflow-y-auto px-4 py-3"
      bind:this={listEl}
      data-testid="connect-im-messages"
    >
      {#if connectIm.messagesHasMore}
        <div class="mb-3 flex justify-center">
          <Button
            size="xs"
            variant="ghost"
            onclick={() => void connectIm.loadOlderMessages()}
            data-testid="connect-im-load-older"
          >
            {t('connectIm.loadOlder')}
          </Button>
        </div>
      {/if}
      <div class="flex flex-col gap-2.5">
        {#each connectIm.messages as message (message.localId)}
          <ConnectMessageItem
            {message}
            selfUserId={connectIm.selfUserId}
            {members}
            {conversation}
            {showSender}
          />
        {/each}
      </div>
      {#if connectIm.loadingMessages && connectIm.messages.length === 0}
        <p class="py-6 text-center text-xs text-muted-foreground">{t('connectIm.loading')}</p>
      {/if}
    </div>

    <footer class="relative shrink-0 border-t px-3 py-2" data-testid="connect-im-composer">
      {#if emojiOpen}
        <div
          class="absolute bottom-full left-3 z-30 mb-2 grid w-64 grid-cols-6 gap-1 rounded-lg border bg-popover p-2 shadow-lg"
          role="dialog"
          aria-label={t('connectIm.emojiPanel')}
          data-testid="connect-im-emoji-panel"
        >
          {#each BASIC_EMOJIS as emoji (emoji)}
            <button
              type="button"
              class="flex size-8 cursor-pointer items-center justify-center rounded text-lg hover:bg-muted"
              onclick={() => insertEmoji(emoji)}
              data-testid="connect-im-emoji-item"
            >
              {emoji}
            </button>
          {/each}
        </div>
      {/if}

      {#if recording}
        <div
          class="mb-2 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs"
          data-testid="connect-im-recording-bar"
          data-mode="message"
        >
          <span class="size-2 shrink-0 animate-pulse rounded-full bg-destructive" aria-hidden="true"
          ></span>
          <span class="min-w-0 flex-1 truncate">{t('connectIm.recordingVoiceLabel')}</span>
          <span
            class="shrink-0 text-muted-foreground tabular-nums"
            data-testid="connect-im-recording-elapsed"
          >
            {formatRecordingDuration(recordingElapsed)}
          </span>
          <Button
            size="xs"
            variant="ghost"
            disabled={recordingBusy}
            onclick={() => cancelRecording()}
            data-testid="connect-im-recording-cancel"
          >
            {t('connectIm.recordingCancel')}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={recordingBusy}
            onclick={() => void finishVoiceMessage()}
            data-testid="connect-im-recording-stop"
          >
            {t('connectIm.recordingSend')}
          </Button>
        </div>
      {/if}

      <Composer
        bind:this={composer}
        connect={composerAdapter}
        connectHostVoiceBusy={recording || recordingBusy}
        onConnectVoiceInputBusyChange={setVoiceInputBusy}
        placeholderText={t('connectIm.messagePlaceholder')}
      >
        {#snippet leadingTools()}
          <Button
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 rounded-full border-border text-muted-foreground hover:text-foreground"
            disabled={recording}
            onclick={() => (emojiOpen = !emojiOpen)}
            aria-label={t('connectIm.emoji')}
            title={t('connectIm.emoji')}
            aria-expanded={emojiOpen}
            data-testid="connect-im-emoji-button"
          >
            <Smile class="size-4" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            class={[
              'size-8 shrink-0 rounded-full border-border text-muted-foreground hover:text-foreground',
              recording ? 'border-destructive text-destructive' : '',
            ]}
            disabled={connectVoiceMessageButtonDisabled({
              recordingBusy,
              sendingVoice: connectIm.sendingVoice,
              voiceInputBusy,
            })}
            onclick={() => {
              if (recording) void finishVoiceMessage();
              else void startVoiceMessage();
            }}
            aria-label={recording ? t('connectIm.sendVoiceStop') : t('connectIm.sendVoice')}
            title={recording ? t('connectIm.sendVoiceStop') : t('connectIm.sendVoice')}
            data-testid="connect-im-voice-send-button"
            data-active={recording ? 'true' : 'false'}
          >
            {#if connectIm.sendingVoice}
              <Loader2 class="size-4 animate-spin" aria-hidden="true" />
            {:else}
              <AudioLines class="size-4" aria-hidden="true" />
            {/if}
          </Button>
        {/snippet}
      </Composer>
    </footer>

    {#if groupPanelOpen && canManageGroup}
      <ConnectGroupPanel
        {conversation}
        {members}
        selfUserId={connectIm.selfUserId}
        onclose={() => (groupPanelOpen = false)}
      />
    {/if}
  {/if}
</section>
