<script lang="ts">
  import type { ConversationRecord, MemberRecord, MessageRecord } from '@kepcup/chat-store';
  import { RotateCw } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { connectIm } from './connect-im.svelte';
  import ConnectAttachment from './ConnectAttachment.svelte';
  import ConnectVoiceMessage from './ConnectVoiceMessage.svelte';
  import {
    canRecallMessage,
    formatClock,
    isDirectPeerRead,
    isOwnMessage,
    memberDisplayName,
    systemMessageInfo,
  } from './connect-im-format';

  let {
    message,
    selfUserId,
    members,
    conversation,
    showSender = false,
  }: {
    message: MessageRecord;
    selfUserId: string | null;
    members: readonly MemberRecord[];
    conversation: ConversationRecord | null;
    showSender?: boolean;
  } = $props();

  const own = $derived(isOwnMessage(message, selfUserId));
  const knownTypes = new Set(['text', 'image', 'video', 'voice', 'file', 'system']);
  const isUnknownType = $derived(!knownTypes.has(message.messageType));
  const system = $derived(
    message.messageType === 'system' ? systemMessageInfo(message.payloadJson) : null,
  );
  const visibleAt = $derived(message.createdAtServer ?? message.createdAtClient);
  const canRecall = $derived(canRecallMessage(message, selfUserId, Date.now()));
  const peerRead = $derived(
    own && message.status === 'sent'
      ? isDirectPeerRead(message, conversation, members, selfUserId)
      : false,
  );
  const senderName = $derived(
    own ? t('connectIm.selfLabel') : memberDisplayName(members, message.senderUserId, selfUserId),
  );
  const avatarInitial = $derived((senderName.trim()[0] ?? '?').toUpperCase());

  let recalling = $state(false);

  async function retry(): Promise<void> {
    try {
      await connectIm.retryMessage(message.localId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('common.actionFailed'));
    }
  }

  async function recall(): Promise<void> {
    if (recalling) return;
    recalling = true;
    try {
      const result = await connectIm.recallMessage(message);
      if (result.dropped > 0) {
        toast.error(t('connectIm.recallFailed'));
      } else if (result.retried > 0) {
        toast.info(t('connectIm.recallQueued'));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('connectIm.recallFailed'));
    } finally {
      recalling = false;
    }
  }
</script>

{#if message.messageType === 'system'}
  <div
    class="flex justify-center py-1"
    data-testid="connect-im-system-message"
    data-known={system?.known === true ? 'true' : 'false'}
  >
    <span
      class="max-w-[80%] rounded-full bg-muted/70 px-3 py-0.5 text-center text-xs text-muted-foreground"
    >
      {system?.text ?? t('connectIm.systemLabel')}
    </span>
  </div>
{:else}
  <div
    class="flex w-full gap-2"
    class:justify-end={own}
    data-testid="connect-im-message"
    data-own={own ? 'true' : 'false'}
    data-type={message.messageType}
    data-status={message.status}
    data-message-id={message.messageId ?? ''}
  >
    {#if !own}
      <span
        class="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium text-muted-foreground"
        aria-hidden="true"
      >
        {avatarInitial}
      </span>
    {/if}
    <div class="flex max-w-[76%] min-w-0 flex-col gap-1" class:items-end={own}>
      {#if showSender && !own}
        <span class="px-1 text-[11px] text-muted-foreground">{senderName}</span>
      {/if}
      <div
        class={[
          'min-w-0 rounded-2xl border px-3 py-2 text-sm',
          own
            ? 'border-primary/20 bg-primary/10 text-foreground'
            : 'border-border bg-background text-foreground',
          message.messageType === 'image' ||
          message.messageType === 'video' ||
          message.messageType === 'file' ||
          message.messageType === 'voice'
            ? 'p-1.5'
            : '',
        ]}
      >
        {#if message.recalledAt !== null}
          <span class="text-xs text-muted-foreground italic" data-testid="connect-im-recalled">
            {t('connectIm.recalled')}
          </span>
        {:else if isUnknownType}
          <span class="text-xs text-muted-foreground" data-testid="connect-im-unknown-message">
            {t('connectIm.unknownMessageType', { type: message.messageType })}
          </span>
        {:else if message.messageType === 'voice'}
          {#if message.attachment}
            <ConnectVoiceMessage {message} />
          {:else}
            <span class="px-1.5 py-1 text-xs text-muted-foreground">
              {t('connectIm.attachmentFailed')}
            </span>
          {/if}
        {:else if message.messageType === 'image' || message.messageType === 'video' || message.messageType === 'file'}
          <div class="flex flex-col gap-1.5">
            {#if message.attachment}
              <ConnectAttachment
                attachment={message.attachment}
                messageType={message.messageType === 'video'
                  ? 'video'
                  : message.messageType === 'image'
                    ? 'image'
                    : 'file'}
              />
            {:else}
              <span class="px-1.5 py-1 text-xs text-muted-foreground">
                {t('connectIm.attachmentFailed')}
              </span>
            {/if}
            {#if message.body.trim() !== ''}
              <p
                class="px-1.5 pb-0.5 text-sm break-words whitespace-pre-wrap"
                data-testid="connect-im-message-text"
              >
                {message.body}
              </p>
            {/if}
          </div>
        {:else}
          <p
            class="[overflow-wrap:anywhere] break-words whitespace-pre-wrap"
            data-testid="connect-im-message-text"
          >
            {message.body}
          </p>
        {/if}
      </div>
      <div class="flex items-center gap-1.5 px-1 text-[10px] text-muted-foreground">
        <span>{formatClock(visibleAt)}</span>
        {#if own && message.status === 'pending'}
          <span data-testid="connect-im-message-status">{t('connectIm.sending')}</span>
        {:else if own && message.status === 'sending'}
          <span data-testid="connect-im-message-status">{t('connectIm.sending')}</span>
        {:else if own && message.status === 'failed'}
          <span class="text-destructive" data-testid="connect-im-message-failed">
            {t('connectIm.sendFailed')}{#if message.errorCode}（{message.errorCode}）{/if}
          </span>
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-0.5 text-primary hover:underline"
            onclick={() => void retry()}
            data-testid="connect-im-retry"
          >
            <RotateCw class="size-2.5" aria-hidden="true" />
            {t('connectIm.retrySend')}
          </button>
        {:else if peerRead}
          <span data-testid="connect-im-message-read">{t('connectIm.read')}</span>
        {/if}
        {#if canRecall}
          <button
            type="button"
            class="cursor-pointer hover:text-foreground hover:underline disabled:opacity-50"
            disabled={recalling}
            onclick={() => void recall()}
            data-testid="connect-im-recall"
          >
            {t('connectIm.recall')}
          </button>
        {/if}
      </div>
    </div>
  </div>
{/if}
