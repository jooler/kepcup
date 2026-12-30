<script lang="ts">
  import type { ImUserSummary, MessageRecord } from '@kepcup/chat-store';
  import { Loader2, Plus, Settings2, Speech, WifiOff } from '@lucide/svelte';
  import { onDestroy, untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { shell } from '$lib/stores/shell.svelte';
  import { sensors } from '$lib/sensors/sensors.svelte';
  import { SensorDisabledError } from '$lib/sensors/types';
  import MemberAvatar from '../team/MemberAvatar.svelte';
  import { connectContacts } from '../contacts/connect-contacts.svelte';
  import { contactAvatarUrl, contactDisplayNameForUser } from '../contacts/contact-edit';
  import { connectIm } from './connect-im.svelte';
  import ConnectAddMembersDialog from './ConnectAddMembersDialog.svelte';
  import ConnectGroupPanel from './ConnectGroupPanel.svelte';
  import ConnectMessageItem from './ConnectMessageItem.svelte';
  import {
    conversationTitle,
    defaultGroupTitle,
    directPeerOf,
    isOwnMessage,
  } from './connect-im-format';
  import { connectChatBottomKey } from './connect-im-scroll';
  import { addMembersExcludeIds, addMembersModeFor } from './connect-im-users';
  import { MAX_VOICE_BYTES } from './connect-im-media';
  import {
    MAX_RECORDING_MS,
    MIN_RECORDING_MS,
    formatRecordingDuration,
    startVoiceRecording,
    type ActiveRecording,
  } from '../chats/voice-recorder';
  // 输入区直接复用数字员工对话的 Composer（connect 模式：与对话同一套标准两态
  // 布局——单行＝附件键｜输入｜发语音 + 语音输入 + 发送同行，内容换行后沉底；
  // 右侧组最前是本组件经 leadingTools 传入的发语音键，其后是语音输入 + 发送）。
  // 不再另写一套输入框。
  import Composer from '../chats/Composer.svelte';
  import {
    canStartVoiceMessage,
    connectVoiceMessageButtonDisabled,
    type ConnectComposerAdapter,
  } from '../chats/composer-connect';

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
          connectContacts.contacts,
        ),
  );
  const showSender = $derived(
    conversation !== null && (conversation.type === 'group' || conversation.type === 'official'),
  );
  /** 官方会话只读（未来官方服务消息通道）：不渲染消息输入组件，也不留空占位。 */
  const officialReadOnly = $derived(conversation !== null && conversation.type === 'official');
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
  /** 1:1 对端（建 3 人群时一并拉入，成为新群初始成员）。 */
  const directPeer = $derived(directPeerOf(conversation, members, connectIm.selfUserId));

  /**
   * 顶栏「真人名称药丸」（与数字员工对话 dm-header 同款）：1:1 与自我会话显示，
   * 点击开合右栏（1:1 → 联系人资料与备注；自我会话 → 个人资料编辑）。
   */
  const showContactPill = $derived(
    conversation !== null && (conversation.type === 'direct' || conversation.type === 'self'),
  );
  const pillPeerId = $derived(
    conversation === null
      ? null
      : conversation.type === 'direct'
        ? (directPeer?.userId ?? null)
        : conversation.type === 'self'
          ? connectIm.selfUserId
          : null,
  );
  const pillContact = $derived(pillPeerId === null ? null : connectContacts.contactOf(pillPeerId));
  const selfMember = $derived(
    members.find((member) => member.userId === connectIm.selfUserId) ?? null,
  );
  /** 药丸显示名：1:1 优先当前用户给对端设置的备注名，否则会话标题（与左栏同源）。 */
  const pillName = $derived(
    (conversation?.type === 'direct' ? (pillContact?.remark ?? '').trim() : '') || title,
  );
  const pillAvatar = $derived(
    conversation?.type === 'self'
      ? (selfMember?.avatarUrl ?? connectIm.account?.avatarUrl ?? null)
      : // 1:1 对端：备注头像（仅自己可见）优先，其次公开头像 / 会话成员快照（统一回落口径）。
        contactAvatarUrl(pillContact, directPeer?.avatarUrl ?? null),
  );
  const panelCollapsed = $derived(shell.rightPanelCollapsed);

  // 通讯录（备注 / 标签 / 头像）按需拉取：药丸显示备注名也依赖它；同步后静默刷新。
  let lastContactsRevision = -1;
  $effect(() => {
    const current = conversation;
    if (current === null) return;
    const revision = connectIm.syncRevision;
    untrack(() => {
      if (connectContacts.status === 'idle') {
        void connectContacts.load();
        return;
      }
      if (connectContacts.status === 'ready' && revision !== lastContactsRevision) {
        lastContactsRevision = revision;
        void connectContacts.load({ silent: true });
      }
    });
  });
  /**
   * 右上角「+」：1:1 会话点开选择真人建新群（原 1:1 保留）；群聊仅群主 / 管理员可拉人；
   * 自我会话 / 官方会话 / 已解散会话不显示。
   */
  const addMembersMode = $derived(
    addMembersModeFor(
      conversation,
      members,
      connectIm.selfUserId,
      connectIm.groupManagementAvailable,
    ),
  );
  const canAddMembers = $derived(addMembersMode !== null);
  /** 候选排除：自己 + 当前会话全部成员（含 1:1 对端，避免重复选择）。 */
  const excludeMemberIds = $derived(addMembersExcludeIds(members, connectIm.selfUserId));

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
  let lastScrollKey = '';

  let groupPanelOpen = $state(false);
  let addMembersOpen = $state(false);

  // 发语音（语音消息）：录音 → connectIm.sendVoice(WAV 附件 + durationMs)。
  // 语音输入（转文字填输入框）由 Composer 的语音键承担，不在这里重复；
  // 两路录音互斥：本组件录音 / 启动中 / 发送在途 → Composer 语音输入键（AudioLines）禁用；Composer 语音输入占用（含启动中）→ 本组件发语音禁用。
  let voiceInputBusy = $state(false);
  function setVoiceInputBusy(busy: boolean): void {
    voiceInputBusy = busy;
  }
  let recording = $state(false);
  let voiceStarting = $state(false);
  let recordingElapsed = $state(0);
  let recordingBusy = $state(false);
  let activeRecording: ActiveRecording | null = null;
  let recordingTimer: ReturnType<typeof setInterval> | null = null;
  let recordingAutoStop: ReturnType<typeof setTimeout> | null = null;
  let recordingStartedAt = 0;
  let recordingSession = 0;
  let lastConversationId = connectIm.selectedConversationId;

  const chainKeys = $derived(connectIm.messages.map(chainKey));

  /** 连排键：相邻同发送者的文本消息合并圆角（与数字员工对话 MessageList 口径一致，已撤回断开连排）。 */
  function chainKey(message: MessageRecord): string | null {
    if (message.messageType !== 'text' || message.recalledAt !== null) return null;
    return isOwnMessage(message, connectIm.selfUserId)
      ? 'self'
      : `peer:${message.senderUserId ?? ''}`;
  }

  $effect(() => {
    // 加载中（搜索跳转 / 回到最新 / 切换会话）不滚底：等新窗口到达后再按最终键与高亮决定，
    // 避免进入或退出游离态时在目标消息到达前多滚一次底。
    if (connectIm.loadingMessages) return;
    const messages = connectIm.messages;
    const lastId = messages.length > 0 ? messages[messages.length - 1]!.localId : '';
    // 键含游离态：跳转窗口末条就是最新消息时，点「回到最新」后末条 localId 不变，
    // 也要换键重新滚到底部。
    const key = connectChatBottomKey(
      connectIm.selectedConversationId,
      lastId,
      connectIm.messagesDetached,
    );
    const highlightId = connectIm.highlightMessageId;
    const hasHighlighted =
      highlightId !== null && messages.some((message) => message.messageId === highlightId);
    if (key === lastScrollKey) return;
    lastScrollKey = key;
    // 搜索命中跳转后的窗口不滚到底：由下方高亮 effect 居中滚动到目标消息。
    if (hasHighlighted) return;
    const el = listEl;
    if (el !== null) {
      queueMicrotask(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
  });

  // 搜索命中跳转：目标消息渲染后滚动到居中，短暂高亮由状态层定时淡出。
  $effect(() => {
    const id = connectIm.highlightMessageId;
    if (id === null) return;
    if (!connectIm.messages.some((message) => message.messageId === id)) return;
    const el = listEl;
    if (el === null) return;
    queueMicrotask(() => {
      el.querySelector(`[data-message-id="${CSS.escape(id)}"]`)?.scrollIntoView({
        block: 'center',
      });
    });
  });

  // 切换会话时取消进行中的录音、关闭弹层 / 群管理面板与表情面板，避免把操作带到别的会话。
  $effect(() => {
    const id = connectIm.selectedConversationId;
    if (id !== lastConversationId) {
      lastConversationId = id;
      groupPanelOpen = false;
      addMembersOpen = false;
      if (recording) cancelRecording();
    }
  });

  // 群聊解散 / 失去能力后自动关闭面板，不再停留在失效的群管理界面。
  $effect(() => {
    if (groupPanelOpen && !canManageGroup) groupPanelOpen = false;
  });

  // 会话不再允许加人（失去管理员权限 / 群解散 / 会话切换）时关闭加人对话框。
  $effect(() => {
    if (addMembersOpen && (addMembersMode === null || !canAddMembers)) addMembersOpen = false;
  });

  function toggleGroupPanel(): void {
    if (!canManageGroup || conversation === null) return;
    const next = !groupPanelOpen;
    groupPanelOpen = next;
    if (next) void connectIm.refreshConversationDetail(conversation.conversationId);
  }

  /**
   * 「+」确认：1:1 → 以「对端 + 所选真人（+ 自己由服务端补）」创建新群聊（原 1:1 保留不变，
   * 新群无历史消息）；群聊 → 把所选真人拉入当前群（新成员仅见入群后新消息）。
   */
  async function confirmAddMembers(users: ImUserSummary[]): Promise<void> {
    if (conversation === null || addMembersMode === null) return;
    if (addMembersMode === 'create-group') {
      if (directPeer === null) throw new Error(t('connectIm.actionFailed'));
      const peer = directPeer;
      const memberIds = [
        peer.userId,
        ...users.map((user) => user.userId).filter((id) => id !== peer.userId),
      ];
      const names = [
        contactDisplayNameForUser(
          connectContacts.contacts,
          peer.userId,
          peer.displayName?.trim() || peer.userId.slice(0, 8),
          connectIm.selfUserId,
        ),
        ...users.map((user) =>
          contactDisplayNameForUser(
            connectContacts.contacts,
            user.userId,
            user.displayName,
            connectIm.selfUserId,
          ),
        ),
      ];
      await connectIm.createGroup(defaultGroupTitle(names), memberIds);
    } else {
      await connectIm.addGroupMembers(
        conversation.conversationId,
        users.map((user) => user.userId),
      );
    }
    addMembersOpen = false;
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
    if (
      !canStartVoiceMessage({
        recording,
        recordingBusy,
        voiceInputBusy,
        starting: voiceStarting,
      })
    )
      return;
    const conversationId = connectIm.selectedConversationId;
    if (conversationId === null) return;
    if (!sensors.state.microphone.enabled) {
      toast.error(t('connectIm.micDisabled'));
      return;
    }
    const session = ++recordingSession;
    // 进入 await（权限弹窗 + 开流）前先占「启动中」互斥位：Composer 语音输入据此禁用 / 拒绝。
    voiceStarting = true;
    let opened: Awaited<ReturnType<typeof sensors.open>> | null = null;
    let acquired: ActiveRecording;
    try {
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
      if (session !== recordingSession || connectIm.selectedConversationId !== conversationId) {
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
    } finally {
      voiceStarting = false;
    }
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

  onDestroy(() => {
    recordingSession += 1;
    const active = activeRecording;
    resetRecordingState();
    if (active !== null) active.cancel();
  });
</script>

<section
  class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
  data-testid="connect-im-chat"
>
  <!-- 顶部工具栏整条是窗口拖拽区（app-drag，与 ChatView 顶部药丸 / 其它页面同源）；
       其中的按钮 / 药丸自动或显式 app-no-drag，不吞点击。
       wco-inset-end：Windows / Linux 原生 caption 三键让位（与 ProjectHeader 同款，mac 无感）。 -->
  <header
    class="app-drag wco-inset-end flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4"
    data-testid="connect-im-chat-header"
  >
    <div class="flex min-w-0 items-center gap-2">
      {#if conversation === null}
        <h2 class="truncate text-sm font-medium" data-testid="connect-im-chat-title">
          {t('connectIm.title')}
        </h2>
      {:else if showContactPill}
        <!-- 真人名称药丸（与数字员工对话 dm-header 同款样式）：点开 / 收起右栏。 -->
        <Button
          variant="outline"
          class="app-no-drag h-8 min-w-0 cursor-pointer gap-1.5 rounded-full border-border/25 bg-background/75 py-0 pr-2.5 pl-1.5 text-sm font-medium shadow-sm transition-colors duration-200 hover:bg-background dark:border-input/25 dark:bg-background/75 dark:hover:bg-background"
          onclick={() => shell.toggleRightPanel()}
          title={panelCollapsed ? t('memberProfile.panelExpand') : t('memberProfile.panelCollapse')}
          aria-expanded={!panelCollapsed}
          data-testid="connect-im-contact-pill"
        >
          <MemberAvatar
            name={pillName}
            avatar={pillAvatar}
            class="size-6"
            testId="connect-im-contact-pill-avatar"
          />
          <span class="max-w-48 truncate pr-1.5" data-testid="connect-im-chat-title">
            {pillName}
          </span>
        </Button>
      {:else}
        <h2 class="truncate text-sm font-medium" data-testid="connect-im-chat-title">
          {title}
        </h2>
        {#if conversation.type === 'group' && activeMemberCount > 0}
          <span class="shrink-0 text-xs text-muted-foreground">
            {t('connectIm.membersCount', { count: activeMemberCount })}
          </span>
        {/if}
      {/if}
      {#if conversation !== null && conversation.status === 'dissolved'}
        <span class="shrink-0 text-xs text-destructive"
          >{t('connectIm.system.conversationDissolved')}</span
        >
      {/if}
    </div>
    <div class="app-no-drag flex shrink-0 items-center gap-1">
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
      {#if canAddMembers}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('connectIm.addMembers')}
          title={t('connectIm.addMembers')}
          aria-haspopup="dialog"
          aria-expanded={addMembersOpen}
          onclick={() => (addMembersOpen = true)}
          data-testid="connect-im-add-members-button"
        >
          <Plus class="size-4" aria-hidden="true" />
        </Button>
      {/if}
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

    <!-- 消息列表与数字员工对话（MessageList）同构：滚动容器同内缩 / 滚动条槽，
         内容列 chat-column-width 居中限宽，气泡列 chat-flow-width（手机形态 100%-48px）。 -->
    <div
      class="flex min-h-0 flex-1 flex-col gap-1 overflow-x-hidden overflow-y-auto px-4 py-3"
      style="scrollbar-gutter: stable; overflow-anchor: none; padding-inline-end: calc(1rem - var(--chat-scrollbar-width));"
      bind:this={listEl}
      data-testid="connect-im-messages"
    >
      {#if connectIm.messagesHasMore}
        <div class="mx-auto flex h-8 shrink-0 items-center justify-center">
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
      <div class="chat-column-width mx-auto flex w-full min-w-0 flex-col">
        {#each connectIm.messages as message, index (message.localId)}
          {@const key = chainKeys[index]}
          {@const merge = {
            above: key !== null && chainKeys[index - 1] === key,
            below: key !== null && chainKeys[index + 1] === key,
          }}
          <ConnectMessageItem
            {message}
            selfUserId={connectIm.selfUserId}
            {members}
            {conversation}
            {showSender}
            {merge}
          />
        {/each}
      </div>
      {#if connectIm.loadingMessages && connectIm.messages.length === 0}
        <p class="py-6 text-center text-xs text-muted-foreground">{t('connectIm.loading')}</p>
      {/if}
    </div>

    {#if connectIm.messagesDetached}
      <div class="flex shrink-0 justify-center px-4 pb-1">
        <Button
          size="xs"
          variant="outline"
          onclick={() => void connectIm.returnToLatest()}
          data-testid="connect-im-return-latest"
        >
          {t('connectIm.returnToLatest')}
        </Button>
      </div>
    {/if}

    {#if !officialReadOnly}
      <footer class="relative shrink-0 px-4 pt-2 pb-3" data-testid="connect-im-composer">
        {#if recording}
          <div
            class="mb-2 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs"
            data-testid="connect-im-recording-bar"
            data-mode="message"
          >
            <span
              class="size-2 shrink-0 animate-pulse rounded-full bg-destructive"
              aria-hidden="true"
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
          scene="connect"
          connect={composerAdapter}
          connectHostVoiceBusy={recording || voiceStarting || recordingBusy}
          onConnectVoiceInputBusyChange={setVoiceInputBusy}
          placeholderText={t('connectIm.messagePlaceholder')}
        >
          {#snippet leadingTools()}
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
                starting: voiceStarting,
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
                <!-- 与 Composer 语音对话入口同款（Speech 幽灵描边圆）：右侧组最前。 -->
                <Speech class="size-4" aria-hidden="true" />
              {/if}
            </Button>
          {/snippet}
        </Composer>
      </footer>
    {/if}

    {#if addMembersOpen && canAddMembers && addMembersMode !== null}
      <ConnectAddMembersDialog
        mode={addMembersMode}
        excludeUserIds={excludeMemberIds}
        onclose={() => (addMembersOpen = false)}
        onconfirm={confirmAddMembers}
      />
    {/if}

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
