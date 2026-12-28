<script lang="ts">
  import { ChevronDown } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { getChatSession } from './chat-session-context';
  import ProjectTurnStatusLine from './ProjectTurnStatusLine.svelte';
  import MessageBubble from './MessageBubble.svelte';
  import RunStatusLine from './RunStatusLine.svelte';
  import SelectionPinToolbar from './SelectionPinToolbar.svelte';
  import { isVisibleInTranscript } from './transcript-visibility';
  import { chatDisplay } from './chat-display.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import TaskStatusLine from '$lib/features/tasks/TaskStatusLine.svelte';
  import {
    collectTaskArtifactCoverage,
    isTaskAttachmentOnlyMessage,
    taskProgressIdOf,
  } from './task-attachments';
  import { messageVisibility, type DisplayMessage } from '$lib/stores/message-visibility.svelte';

  /**
   * topInset：顶部浮层（单聊药丸 56px / 项目组顶栏下的留白 12px）让出的空间，
   * 与 bottomInset 同样以行内 style 写入（WP6 步骤 3）。
   */
  let {
    topInset = 56,
    bottomInset = 0,
    /** 只读详情（BotPairView）：不套用「对话信息展示设置」的未勾选类目过滤，
     *  系统事件（含 bot_chat_paused）等完整历史都展示。 */
    showAllNotices = false,
    /** 本视图是否挂了可写入的输入框：只读 / 无输入框的详情视图传 false，
     *  浮动工具栏据此隐藏「插入到输入框」按钮。 */
    composerInsertable = true,
  }: {
    topInset?: number;
    bottomInset?: number;
    showAllNotices?: boolean;
    composerInsertable?: boolean;
  } = $props();

  const session = getChatSession();

  /**
   * 任务 → 已进入文件卡的产物（只有同一任务、更晚且可见的回答才参与）。
   * 只用于隐藏「纯附件、无正文」的任务进度消息；附件行本身在
   * ChatMessageRow 里按同一份覆盖关系过滤，两处口径一致。
   */
  const taskArtifactCoverage = $derived.by(() =>
    collectTaskArtifactCoverage(
      session.view?.messages ?? [],
      (candidate) =>
        candidate.status !== 'recalled' &&
        !(
          candidate.senderType === 'bot' &&
          messageVisibility.isHidden(session.source, candidate.conversationId, candidate.id)
        ),
    ),
  );

  let scrollContainer: HTMLElement | undefined = $state();
  let pinnedToBottom = $state(true);
  let showNewMessages = $state(false);
  let suppressScrollHandler = false;

  // 会话记录可见性：与沟通 tab 徽标共用 isVisibleInTranscript（WP6 步骤 2）。
  // 第三参是对话信息展示设置（设置 → 通用）的过滤上下文：勾选类目常驻；
  // 未勾选类目未读且未超 30 天窗口的条目照常显示（seq 越过通知已读游标），
  // 本次查看已显示的条目经视图 keep 集合保持可见，切换主体内容后（游标已
  // 推进、keep 随旧视图丢弃）才不再显示。
  const display = $derived.by(() => {
    const view = session.view;
    if (view === null || showAllNotices) return null;
    return {
      prefs: chatDisplay.prefs,
      readThrough: chatDisplay.noticeReadThrough(session.source, view.conversation.id),
      keepIds: view.noticeKeepIds,
      now: Date.now(),
    };
  });
  const messages = $derived(
    (session.view?.messages ?? [])
      // 任务只发附件、没有正文的进度消息：同一任务的文件卡已经落在更晚的
      // 回答里时整条隐藏（ChatMessageRow 用同一份覆盖关系过滤附件行）。
      // 媒体消息、旧会话里没有来源标记的附件、被用户藏掉的回答都不隐藏。
      .filter((m) => {
        const taskId = taskProgressIdOf(m);
        return taskId === null || !isTaskAttachmentOnlyMessage(m, taskArtifactCoverage.get(taskId));
      })
      .filter((m) => isVisibleInTranscript(m, permissions.approvals, display)),
  );
  // 状态行签名：出现/让位/工具名切换都会改变列表末尾的排版。只用前台 run
  // （D153）：后台事务不渲染状态行，它的进度变化也不该触发贴底滚动。
  const statusSignature = $derived(
    session.visibleActiveRuns
      .map((e) => `${e.run.id}:${e.run.status}:${e.muted ? 1 : 0}:${e.toolName}:${e.progress}`)
      .join('|'),
  );

  /**
   * 连排键：同一发送者相邻的消息条目在视觉上拼成一组（对齐侧圆角缩小，
   * docs/design/12-ui-layout.md）。键相同且相邻才连排；居中的卡片/系统
   * pill/已撤回小字都断开连排。初始化访谈问题卡按 bot 侧气泡形态渲染，
   * 视作当前对话 bot 的发言参与连排。
   */
  function chainKey(message: DisplayMessage): string | null {
    if (
      message.status === 'recalled' ||
      (message.senderType === 'bot' &&
        messageVisibility.isHidden(session.source, message.conversationId, message.id))
    ) {
      return null;
    }
    if (message.kind === 'text') {
      if (message.senderType === 'user') {
        // 团队上下文（T5）：用户消息按发送主体分组——同一成员的相邻消息连排，
        // 不同成员（dm / 项目组）断开。单用户消息 senderPrincipalId 为空，键
        // 保持 'user'，连排行为不变（休眠铁律）。
        const principal = message.senderPrincipalId;
        if (principal !== null && principal !== undefined && principal.length > 0) {
          return `principal:${principal}`;
        }
        return 'user';
      }
      if (message.senderType === 'bot') return `bot:${message.senderBotId ?? ''}`;
      return null;
    }
    if (
      message.kind === 'system_event' &&
      'event' in message.content &&
      (message.content.event === 'bot_setup_question' ||
        message.content.event === 'bot_setup_path_question')
    ) {
      return `bot:${session.view?.conversation.directBotId ?? ''}`;
    }
    // 普通对话提问卡（ask_user 对话轮形态）也是 Bot 侧的消息条目，按发问
    // Bot 参与连排（项目组里不同 Bot 的提问不合并）。
    if (
      message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === 'conversation_question'
    ) {
      return `bot:${message.senderBotId ?? ''}`;
    }
    return null;
  }
  const chainKeys = $derived(messages.map(chainKey));

  // D75 §6.3: turns keep their own (short) status line; tasks share one line.
  // Only real turns — reflection / summary / subagent must not show as「请稍等」.
  // D153 §4.10: only foreground runs reach the transcript; background
  // transactions run silently behind the conversation.
  const turnEntries = $derived(
    session.visibleActiveRuns.filter((entry) => entry.run.loopType === 'turn'),
  );
  const taskEntries = $derived(
    session.visibleActiveRuns.filter((entry) => entry.run.loopType === 'task'),
  );

  // New message handling: follow when pinned, otherwise surface a hint.
  $effect(() => {
    void messages.length;
    if (suppressScrollHandler) {
      suppressScrollHandler = false;
      return;
    }
    if (pinnedToBottom) {
      queueMicrotask(() => scrollToBottom());
    } else {
      showNewMessages = true;
    }
    void session.markRead();
  });

  // 输入坞高度变化（多行输入）时，若已贴底则保持贴底。
  $effect(() => {
    void bottomInset;
    if (pinnedToBottom) queueMicrotask(() => scrollToBottom());
  });

  // 状态行出现/让位/换文案改变列表末尾高度，贴底时保持贴底（下一条消息的
  // 位置就是状态行所在——docs/design/12-ui-layout.md 焦点二）。
  $effect(() => {
    void statusSignature;
    if (pinnedToBottom) queueMicrotask(() => scrollToBottom());
  });

  function scrollToBottom(): void {
    const el = scrollContainer;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }

  function onScroll(): void {
    const el = scrollContainer;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const wasPinned = pinnedToBottom;
    pinnedToBottom = distance < 40;
    if (pinnedToBottom) {
      showNewMessages = false;
      void session.markRead();
    } else if (wasPinned && distance > 40) {
      showNewMessages = true;
    }
  }

  function jumpToBottom(): void {
    pinnedToBottom = true;
    showNewMessages = false;
    scrollToBottom();
  }

  // Memory evidence jump: scroll to the highlighted message once it is
  // rendered, then clear the highlight after a short flash.
  $effect(() => {
    const id = session.highlightMessageId;
    if (!id || !messages.some((message) => message.id === id)) return;
    queueMicrotask(() => {
      scrollContainer
        ?.querySelector(`[data-testid="message-${id}"]`)
        ?.scrollIntoView({ block: 'center' });
    });
    const timer = setTimeout(() => {
      if (session.highlightMessageId === id) session.highlightMessageId = null;
    }, 4000);
    return () => clearTimeout(timer);
  });
</script>

<!-- 全高滚动：顶部浮层（单聊药丸 / 项目组顶栏）与底部输入坞都浮在本层之上，padding 让出其空间 -->
<div class="absolute inset-0 z-10" data-message-layer>
  <!--
    scrollbar-gutter: stable 始终在右侧预留滚动条槽位（槽位在 padding 之外），
    再把行末 padding 扣掉一个槽宽，内容列的可视内缩就恒为 1rem——与下方
    输入坞（不滚动、px-4）同宽同中心；滚动条出现/消失都不再让消息列横向移动。
    槽宽用 --chat-scrollbar-width，与 app.css 里的 ::-webkit-scrollbar 共用。
  -->
  <div
    bind:this={scrollContainer}
    onscroll={onScroll}
    class="flex h-full flex-col gap-1 overflow-x-hidden overflow-y-auto px-4"
    style="scrollbar-gutter: stable; padding-inline-end: calc(1rem - var(--chat-scrollbar-width)); padding-top: {topInset}px; padding-bottom: {bottomInset +
      12}px;"
    data-testid="message-list"
  >
    {#if session.view?.hasEarlier}
      <button
        type="button"
        class="mx-auto mb-2 rounded-md border px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent"
        onclick={() => void session.loadEarlier()}
        data-testid="load-earlier"
      >
        {session.view?.loadingEarlier ? '…' : t('chats.loadEarlier')}
      </button>
    {/if}
    <!-- 内容区限宽居中：与底部输入组件同宽（原 3xl + 200px）；消息 / 卡片等
         仍按 chat-flow-width 保持原来的最大宽度，多出来的宽度只成为横向留白 -->
    <div class="chat-column-width mx-auto flex w-full min-w-0 flex-col">
      {#each messages as message, index (message.id)}
        {@const isLastVisible = index === messages.length - 1}
        {@const key = chainKeys[index]}
        {@const merge = {
          above: key !== null && chainKeys[index - 1] === key,
          below: key !== null && chainKeys[index + 1] === key,
        }}
        <MessageBubble {message} isLast={isLastVisible} {merge} />
      {/each}
      <!--
        执行状态行（12-ui-layout 焦点二）：排在消息流末尾——它的位置就是下
        一条消息会出现的位置；本 run 的消息落库时让位隐藏，下一个工具活动
        再出现（todo/loop-interim-updates.md）。
      -->
      {#if session.view}
        {#if session.view.conversation.type === 'project'}
          <ProjectTurnStatusLine conversationId={session.view.conversation.id} />
        {/if}
        {#each turnEntries as entry (entry.run.id)}
          <RunStatusLine {entry} />
        {/each}
        <TaskStatusLine entries={taskEntries} source={session.viewSource} />
      {/if}
      {#if session.view?.hasLater}
        <button
          type="button"
          class="mx-auto my-2 rounded-md border px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent"
          onclick={() => void session.loadLater()}
          data-testid="load-later"
        >
          {session.view.loadingLater ? '…' : t('chats.loadLater')}
        </button>
      {/if}
    </div>
  </div>

  {#if showNewMessages}
    <button
      type="button"
      class="absolute left-1/2 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border bg-background shadow-sm transition-colors hover:bg-accent"
      style="bottom: {bottomInset + 12}px;"
      onclick={jumpToBottom}
      data-testid="new-messages-pill"
    >
      <ChevronDown class="size-4" />
    </button>
  {/if}

  <!-- 选中文本的浮动工具栏（浮层自身 portal 到 body）：container 限定只在消息列表内触发 -->
  <SelectionPinToolbar container={scrollContainer ?? null} {composerInsertable} />
</div>
