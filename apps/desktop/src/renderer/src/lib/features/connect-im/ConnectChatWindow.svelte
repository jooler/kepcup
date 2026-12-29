<script lang="ts">
  import { Paperclip, SendHorizontal, WifiOff } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { connectIm } from './connect-im.svelte';
  import ConnectMessageItem from './ConnectMessageItem.svelte';
  import { conversationTitle } from './connect-im-format';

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

  let draft = $state('');
  let listEl = $state<HTMLElement | null>(null);
  let fileInput = $state<HTMLInputElement | null>(null);
  let lastScrollKey = '';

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

  async function sendText(): Promise<void> {
    const text = draft;
    if (text.trim() === '' || connectIm.selectedConversationId === null) return;
    draft = '';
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

  const realtimeLabel = $derived(
    connectIm.realtimeStatus === 'connected'
      ? t('connectIm.realtimeConnected')
      : t('connectIm.realtimePolling'),
  );
</script>

<section
  class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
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

    <footer class="shrink-0 border-t p-3">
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
          disabled={connectIm.sendingAttachment}
          onclick={pickAttachment}
          aria-label={t('connectIm.sendAttachment')}
          title={t('connectIm.sendAttachment')}
          data-testid="connect-im-attach-button"
        >
          <Paperclip class="size-4" aria-hidden="true" />
        </Button>
        <textarea
          class="min-h-9 flex-1 resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring"
          rows="1"
          placeholder={t('connectIm.messagePlaceholder')}
          bind:value={draft}
          onkeydown={onComposerKeydown}
          data-testid="connect-im-composer"></textarea>
        <Button
          size="icon"
          class="size-9 shrink-0"
          disabled={draft.trim() === ''}
          onclick={() => void sendText()}
          aria-label={t('connectIm.send')}
          title={t('connectIm.send')}
          data-testid="connect-im-send"
        >
          <SendHorizontal class="size-4" aria-hidden="true" />
        </Button>
      </div>
    </footer>
  {/if}
</section>
