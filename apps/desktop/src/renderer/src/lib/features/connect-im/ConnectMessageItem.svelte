<script lang="ts">
  import type { ConversationRecord, MemberRecord, MessageRecord } from '@kepcup/chat-store';
  import { CircleAlert, RotateCw } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { NATIVE_SHELL } from '$lib/features/web-shell/shell';
  import MemberAvatar from '../team/MemberAvatar.svelte';
  import MessageTextBubble from '../chats/MessageTextBubble.svelte';
  import { composerTextToMarkdown } from '../chats/user-markdown';
  import { connectContacts } from '../contacts/connect-contacts.svelte';
  import { contactAvatarUrl, contactDisplayNameForUser } from '../contacts/contact-edit';
  import { connectIm } from './connect-im.svelte';
  import ConnectAttachment from './ConnectAttachment.svelte';
  import ConnectVoiceMessage from './ConnectVoiceMessage.svelte';
  import {
    canRecallMessage,
    canRetryMessage,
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
    merge = { above: false, below: false },
  }: {
    message: MessageRecord;
    selfUserId: string | null;
    members: readonly MemberRecord[];
    conversation: ConversationRecord | null;
    showSender?: boolean;
    /** 连排信息：相邻同发送者文本消息在对齐侧收圆角（与数字员工对话气泡一致）。 */
    merge?: { above: boolean; below: boolean };
  } = $props();

  const own = $derived(isOwnMessage(message, selfUserId));
  const compact = $derived(narrowLayout.narrow || NATIVE_SHELL);
  const knownTypes = new Set(['text', 'image', 'video', 'voice', 'file', 'system']);
  const isUnknownType = $derived(!knownTypes.has(message.messageType));
  const system = $derived(
    message.messageType === 'system' ? systemMessageInfo(message.payloadJson) : null,
  );
  const canRecall = $derived(canRecallMessage(message, selfUserId, Date.now()));
  // 官方会话只读：失败消息也不提供重试入口（状态层 retryMessage 同样拒绝）。
  const retryable = $derived(canRetryMessage(message, conversation));
  const peerRead = $derived(
    own && message.status === 'sent'
      ? isDirectPeerRead(message, conversation, members, selfUserId)
      : false,
  );
  // 发送者显示名：通讯录备注名优先（整个应用统一），其次成员快照显示名；消息头像首字母
  // 占位也取这个显示名，保证改备注名后头像占位同步更新。
  const senderName = $derived(
    own
      ? t('connectIm.selfLabel')
      : contactDisplayNameForUser(
          connectContacts.contacts,
          message.senderUserId,
          memberDisplayName(members, message.senderUserId, selfUserId),
          selfUserId,
        ),
  );
  const senderMember = $derived(
    own ? null : (members.find((member) => member.userId === message.senderUserId) ?? null),
  );
  const selfMember = $derived(
    own ? (members.find((member) => member.userId === selfUserId) ?? null) : null,
  );
  /**
   * 消息行头像（双方都显示）：
   * - 己方：当前账号资料优先（随个人资料更新实时生效），回落成员快照，再回落「我」；
   * - 对方：联系人资料优先（备注页同步的资料头像最新），回落会话成员快照；无头像时
   *   MemberAvatar 用显示名首字母兜底。
   */
  const peerContact = $derived(
    own || message.senderUserId === null ? null : connectContacts.contactOf(message.senderUserId),
  );
  const avatarName = $derived(
    own
      ? connectIm.account?.displayName || selfMember?.displayName || t('connectIm.selfLabel')
      : senderName,
  );
  const avatarUrl = $derived(
    own
      ? (connectIm.account?.avatarUrl ?? selfMember?.avatarUrl ?? null)
      : // 对方：备注头像（仅当前用户可见）优先，其次公开头像 / 会话成员快照（统一回落口径）。
        contactAvatarUrl(peerContact, senderMember?.avatarUrl ?? null),
  );
  /** 元数据行（已移除时间）：发送中 / 失败重试 / 已读 / 撤回都只属于己方消息。 */
  const hasMeta = $derived(
    (own &&
      (message.status === 'pending' ||
        message.status === 'sending' ||
        message.status === 'failed')) ||
      peerRead ||
      canRecall,
  );
  /**
   * 正文 Markdown 源码：与数字员工对话的用户消息同一口径（段内单换行补硬换行，
   * 保留用户输入的 Markdown 语法）。`@提及` 不解析（真人对话没有 Bot 提及注册表）。
   */
  const markdownText = $derived(composerTextToMarkdown(message.body, []));
  /** 文本气泡 / 附件说明走与数字员工对话共用的 MessageTextBubble（同一气泡外壳 + Markdown）。 */
  const bubbleTone = $derived(own ? 'user' : 'bot');
  const hasCaption = $derived(message.body.trim() !== '');

  let recalling = $state(false);
  /** 搜索命中跳转后的短暂高亮（亮暗主题共用主题 token）。 */
  const highlighted = $derived(
    message.messageId !== null && connectIm.highlightMessageId === message.messageId,
  );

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
    class="flex w-full items-start gap-2 py-1"
    data-testid="connect-im-system-message"
    data-known={system?.known === true ? 'true' : 'false'}
  >
    <span class="chat-flow-width rounded-full bg-muted px-3 py-0.5 text-xs text-muted-foreground">
      {system?.text ?? t('connectIm.systemLabel')}
    </span>
  </div>
{:else}
  <!-- 消息行与数字员工对话（ChatMessageRow）同构：自己右侧 / 对方左侧，气泡列
       chat-flow-width（手机形态 100%-48px），气泡外壳与 Markdown 正文走共用
       MessageTextBubble；附件在气泡上方（与 MessageAttachments 同位）。 -->
  <div
    class={[
      'flex w-full gap-2 py-0.5',
      own ? 'flex-row-reverse' : 'flex-row',
      highlighted ? 'rounded-md bg-accent/60 ring-1 ring-accent transition-colors' : '',
    ]}
    data-testid="connect-im-message"
    data-own={own ? 'true' : 'false'}
    data-type={message.messageType}
    data-status={message.status}
    data-message-id={message.messageId ?? ''}
    data-highlighted={highlighted ? 'true' : 'false'}
  >
    <!-- 双方头像：己方在右侧（flex-row-reverse）、对方在左侧；无头像 MemberAvatar 首字母兜底。
         连排（merge.above）不重复渲染头像，给等宽占位与首条对齐（与 ChatMessageRow 一致）。 -->
    {#if merge.above}
      <div class="mt-0.5 size-7 shrink-0" aria-hidden="true"></div>
    {:else}
      <MemberAvatar
        name={avatarName}
        avatar={avatarUrl}
        class="mt-0.5 size-7"
        testId={own ? 'connect-im-self-avatar' : 'connect-im-sender-avatar'}
      />
    {/if}
    <div
      class="flex min-w-0 flex-col {compact ? 'max-w-[calc(100%-48px)]' : 'chat-flow-width'} {own
        ? 'items-end'
        : 'items-start'}"
    >
      {#if showSender && !own && !merge.above}
        <span class="mb-0.5 text-[11px] text-muted-foreground" data-testid="connect-im-sender-name"
          >{senderName}</span
        >
      {/if}

      {#if message.recalledAt !== null}
        <!-- 已撤回：灰色斜体小字（与数字员工对话 MessageBody 同款，不再套气泡）。 -->
        <span class="mt-0.5 text-xs text-muted-foreground italic" data-testid="connect-im-recalled">
          {t('connectIm.recalled')}
        </span>
      {:else if isUnknownType}
        <span
          class="mt-0.5 text-xs text-muted-foreground italic"
          data-testid="connect-im-unknown-message"
        >
          {t('connectIm.unknownMessageType', { type: message.messageType })}
        </span>
      {:else if message.messageType === 'voice'}
        {#if message.attachment}
          <ConnectVoiceMessage {message} {own} />
        {:else}
          <span class="mt-0.5 text-xs text-muted-foreground italic">
            {t('connectIm.attachmentFailed')}
          </span>
        {/if}
      {:else if message.messageType === 'image' || message.messageType === 'video' || message.messageType === 'file'}
        {#if message.attachment}
          <div class="max-w-full" data-testid="connect-im-attachments">
            <ConnectAttachment
              attachment={message.attachment}
              messageType={message.messageType === 'video'
                ? 'video'
                : message.messageType === 'image'
                  ? 'image'
                  : 'file'}
            />
          </div>
        {:else}
          <span class="mt-0.5 text-xs text-muted-foreground italic">
            {t('connectIm.attachmentFailed')}
          </span>
        {/if}
        {#if hasCaption}
          <div class="mt-0.5 max-w-full min-w-0">
            <MessageTextBubble
              content={markdownText}
              fallback={message.body}
              tone={bubbleTone}
              {merge}
              testId="connect-im-message-text"
              tableFullscreen="app"
            />
          </div>
        {/if}
      {:else if hasCaption}
        <div class="max-w-full min-w-0">
          <MessageTextBubble
            content={markdownText}
            fallback={message.body}
            tone={bubbleTone}
            {merge}
            testId="connect-im-message-text"
            tableFullscreen="app"
          />
        </div>
      {/if}

      <!-- 元数据行（不显示时间）：只保留 Connect 特有的发送中 / 失败重试 / 已读 / 撤回
           （数字员工对话没有这些状态，按同一套小号弱化文字适配）；无内容不渲染空行。 -->
      {#if hasMeta}
        <div class="flex items-center gap-1.5 px-1 text-[10px] text-muted-foreground">
          {#if own && (message.status === 'pending' || message.status === 'sending')}
            <span data-testid="connect-im-message-status">{t('connectIm.sending')}</span>
          {:else if own && message.status === 'failed'}
            <span
              class="inline-flex items-center gap-0.5 text-destructive"
              data-testid="connect-im-message-failed"
            >
              <CircleAlert class="size-3" aria-hidden="true" />
              {t('connectIm.sendFailed')}{#if message.errorCode}（{message.errorCode}）{/if}
            </span>
            {#if retryable}
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-0.5 text-primary hover:underline"
                onclick={() => void retry()}
                data-testid="connect-im-retry"
              >
                <RotateCw class="size-2.5" aria-hidden="true" />
                {t('connectIm.retrySend')}
              </button>
            {/if}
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
      {/if}
    </div>
  </div>
{/if}
