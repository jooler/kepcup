<script lang="ts">
  import {
    AudioLines,
    Loader2,
    Mic,
    Paperclip,
    SendHorizontal,
    Settings2,
    Smile,
    WifiOff,
  } from '@lucide/svelte';
  import { onDestroy, tick } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { core } from '$lib/rpc/client.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { sensors } from '$lib/sensors/sensors.svelte';
  import { SensorDisabledError } from '$lib/sensors/types';
  import { connectIm } from './connect-im.svelte';
  import ConnectGroupPanel from './ConnectGroupPanel.svelte';
  import ConnectMessageItem from './ConnectMessageItem.svelte';
  import { conversationTitle } from './connect-im-format';
  import { BASIC_EMOJIS, MAX_VOICE_BYTES, insertTextAtCursor } from './connect-im-media';
  import {
    MAX_RECORDING_MS,
    MIN_RECORDING_MS,
    formatRecordingDuration,
    startVoiceRecording,
    type ActiveRecording,
    type VoiceRecording,
  } from '../chats/voice-recorder';

  const conversation = $derived(connectIm.activeConversation);
  const members = $derived(
    conversation === null
      ? []
      : (connectIm.membersByConversation[conversation.conversationId] ?? []),
  );
  const title = $derived(
    conversation === null ? '' : conversationTitle(conversation, members, connectIm.selfUserId),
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

  let draft = $state('');
  let listEl = $state<HTMLElement | null>(null);
  let fileInput = $state<HTMLInputElement | null>(null);
  let composerEl = $state<HTMLTextAreaElement | null>(null);
  let lastScrollKey = '';

  let emojiOpen = $state(false);
  let groupPanelOpen = $state(false);

  type RecordingMode = 'input' | 'message';
  let recordingMode = $state<RecordingMode | null>(null);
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

  // 切换会话时取消进行中的录音、关闭群管理面板，避免把操作带到别的会话。
  $effect(() => {
    const id = connectIm.selectedConversationId;
    if (id !== lastConversationId) {
      lastConversationId = id;
      groupPanelOpen = false;
      if (recordingMode !== null) cancelRecording();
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
    recordingMode = null;
    recordingElapsed = 0;
  }

  function cancelRecording(): void {
    recordingSession += 1;
    const active = activeRecording;
    resetRecordingState();
    recordingBusy = false;
    if (active !== null) active.cancel();
  }

  async function startRecording(mode: RecordingMode): Promise<void> {
    if (recordingMode !== null || recordingBusy) return;
    if (connectIm.selectedConversationId === null) return;
    if (mode === 'input' && !settingsStore.isCapabilityReady('asr')) {
      toast.error(t('connectIm.asrNotConfigured'));
      return;
    }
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
    recordingMode = mode;
    recordingStartedAt = Date.now();
    recordingElapsed = 0;
    recordingTimer = setInterval(() => {
      recordingElapsed = Date.now() - recordingStartedAt;
    }, 100);
    recordingAutoStop = setTimeout(() => {
      if (recordingMode === 'message') void finishVoiceMessage();
      else if (recordingMode === 'input') void finishVoiceInput();
    }, MAX_RECORDING_MS);
  }

  function insertIntoDraft(text: string): void {
    const el = composerEl;
    const start = el !== null ? el.selectionStart : draft.length;
    const end = el !== null ? el.selectionEnd : draft.length;
    const result = insertTextAtCursor(draft, start, end, text);
    draft = result.text;
    void tick().then(() => {
      if (composerEl !== null) {
        composerEl.focus();
        composerEl.setSelectionRange(result.caret, result.caret);
      }
    });
  }

  async function sendText(): Promise<void> {
    const text = draft;
    if (text.trim() === '' || connectIm.selectedConversationId === null) return;
    draft = '';
    emojiOpen = false;
    try {
      await connectIm.sendText(text);
    } catch (error) {
      draft = text;
      toast.error(error instanceof Error ? error.message : t('connectIm.sendFailed'));
    }
  }

  function onComposerKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void sendText();
  }

  function pickAttachment(): void {
    fileInput?.click();
  }

  async function onFilePicked(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file === undefined) return;
    const caption = draft;
    try {
      await connectIm.sendAttachment(file, caption);
      if (caption.trim() !== '') draft = '';
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('connectIm.sendFailed'));
    }
  }

  async function finishVoiceInput(): Promise<void> {
    if (recordingMode !== 'input' || recordingBusy) return;
    const active = activeRecording;
    resetRecordingState();
    if (active === null) return;
    recordingBusy = true;
    try {
      const rec: VoiceRecording = await active.stop();
      if (rec.durationMs < MIN_RECORDING_MS) {
        toast.error(t('connectIm.recordingTooShort'));
        return;
      }
      const result = (await core.call('media.transcribeSpeech', {
        audioBase64: rec.base64,
        audioMime: 'audio/wav',
      })) as { text: string };
      const transcript = (result.text ?? '').trim();
      if (transcript === '') {
        toast.error(t('connectIm.voiceNoSpeech'));
        return;
      }
      insertIntoDraft(transcript);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'CAPABILITY_NOT_CONFIGURED' || code === 'PROVIDER_AUTH_FAILED') {
        toast.error(t('connectIm.asrNotConfigured'));
      } else {
        toast.error(
          t('connectIm.voiceInputFailed', {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      recordingBusy = false;
    }
  }

  async function finishVoiceMessage(): Promise<void> {
    if (recordingMode !== 'message' || recordingBusy) return;
    const active = activeRecording;
    resetRecordingState();
    if (active === null) return;
    recordingBusy = true;
    try {
      const rec: VoiceRecording = await active.stop();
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
  {#if conversation === null}
    <div
      class="flex flex-1 items-center justify-center text-sm text-muted-foreground"
      data-testid="connect-im-empty-chat"
    >
      {t('connectIm.conversationsEmpty')}
    </div>
  {:else}
    <header
      class="flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4"
      data-testid="connect-im-chat-header"
    >
      <div class="flex min-w-0 items-center gap-2">
        <h2 class="truncate text-sm font-medium" data-testid="connect-im-chat-title">{title}</h2>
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
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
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
      </div>
    </header>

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

    <footer class="relative shrink-0 border-t p-3">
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
              onclick={() => insertIntoDraft(emoji)}
              data-testid="connect-im-emoji-item"
            >
              {emoji}
            </button>
          {/each}
        </div>
      {/if}

      {#if recordingMode !== null}
        <div
          class="mb-2 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs"
          data-testid="connect-im-recording-bar"
          data-mode={recordingMode}
        >
          <span class="size-2 shrink-0 animate-pulse rounded-full bg-destructive" aria-hidden="true"
          ></span>
          <span class="min-w-0 flex-1 truncate">
            {recordingMode === 'input'
              ? t('connectIm.recordingInputLabel')
              : t('connectIm.recordingVoiceLabel')}
          </span>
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
            onclick={() => {
              if (recordingMode === 'input') void finishVoiceInput();
              else void finishVoiceMessage();
            }}
            data-testid="connect-im-recording-stop"
          >
            {recordingMode === 'input'
              ? t('connectIm.recordingDone')
              : t('connectIm.recordingSend')}
          </Button>
        </div>
      {/if}

      <div class="flex items-end gap-2">
        <input
          type="file"
          class="hidden"
          bind:this={fileInput}
          onchange={(event) => void onFilePicked(event)}
          data-testid="connect-im-attach-input"
          aria-label={t('connectIm.sendAttachment')}
        />
        <Button
          size="icon"
          variant="outline"
          class="size-9 shrink-0"
          disabled={connectIm.sendingAttachment || recordingMode !== null}
          onclick={pickAttachment}
          aria-label={t('connectIm.sendAttachment')}
          title={t('connectIm.sendAttachment')}
          data-testid="connect-im-attach-button"
        >
          {#if connectIm.sendingAttachment}
            <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          {:else}
            <Paperclip class="size-4" aria-hidden="true" />
          {/if}
        </Button>
        <Button
          size="icon"
          variant="outline"
          class="size-9 shrink-0"
          disabled={recordingMode !== null}
          onclick={() => (emojiOpen = !emojiOpen)}
          aria-label={t('connectIm.emoji')}
          title={t('connectIm.emoji')}
          aria-expanded={emojiOpen}
          data-testid="connect-im-emoji-button"
        >
          <Smile class="size-4" aria-hidden="true" />
        </Button>
        <Button
          size="icon"
          variant="outline"
          class={[
            'size-9 shrink-0',
            recordingMode === 'input' ? 'border-destructive text-destructive' : '',
          ]}
          disabled={recordingBusy ||
            connectIm.sendingVoice ||
            (recordingMode !== null && recordingMode !== 'input')}
          onclick={() => {
            if (recordingMode === 'input') void finishVoiceInput();
            else void startRecording('input');
          }}
          aria-label={recordingMode === 'input'
            ? t('connectIm.voiceInputStop')
            : t('connectIm.voiceInput')}
          title={recordingMode === 'input'
            ? t('connectIm.voiceInputStop')
            : t('connectIm.voiceInput')}
          data-testid="connect-im-voice-input-button"
          data-active={recordingMode === 'input' ? 'true' : 'false'}
        >
          {#if connectIm.sendingVoice}
            <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          {:else}
            <Mic class="size-4" aria-hidden="true" />
          {/if}
        </Button>
        <Button
          size="icon"
          variant="outline"
          class={[
            'size-9 shrink-0',
            recordingMode === 'message' ? 'border-destructive text-destructive' : '',
          ]}
          disabled={recordingBusy ||
            connectIm.sendingVoice ||
            (recordingMode !== null && recordingMode !== 'message')}
          onclick={() => {
            if (recordingMode === 'message') void finishVoiceMessage();
            else void startRecording('message');
          }}
          aria-label={recordingMode === 'message'
            ? t('connectIm.sendVoiceStop')
            : t('connectIm.sendVoice')}
          title={recordingMode === 'message'
            ? t('connectIm.sendVoiceStop')
            : t('connectIm.sendVoice')}
          data-testid="connect-im-voice-send-button"
          data-active={recordingMode === 'message' ? 'true' : 'false'}
        >
          {#if connectIm.sendingVoice}
            <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          {:else}
            <AudioLines class="size-4" aria-hidden="true" />
          {/if}
        </Button>
        <textarea
          class="min-h-9 flex-1 resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring"
          rows="1"
          placeholder={t('connectIm.messagePlaceholder')}
          bind:value={draft}
          bind:this={composerEl}
          onkeydown={onComposerKeydown}
          data-testid="connect-im-composer"></textarea>
        <Button
          size="icon"
          class="size-9 shrink-0"
          disabled={draft.trim() === '' || connectIm.sendingVoice}
          onclick={() => void sendText()}
          aria-label={t('connectIm.send')}
          title={t('connectIm.send')}
          data-testid="connect-im-send"
        >
          <SendHorizontal class="size-4" aria-hidden="true" />
        </Button>
      </div>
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
