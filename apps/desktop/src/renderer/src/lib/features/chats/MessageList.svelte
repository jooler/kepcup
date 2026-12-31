<script lang="ts">
  import { tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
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
  import type { ChatSessionView } from '$lib/stores/chat-session.svelte';
  import {
    beginEarlierSlotHold,
    contentTopFromViewport,
    createEarlierSlotHoldState,
    earlierViewKey,
    firstVisibleRowIndex,
    isAtBottomForEarlierAutoLoad,
    isEarlierPrepend,
    isEarlierSlotHeld,
    nextEmptyEarlierPageStreak,
    runEarlierPage,
    shouldAutoLoadEarlier,
    settleEarlierSlotHold,
    shouldContinueEarlierAutoLoad,
    shouldRenderEarlierSlot,
    trackEarlierLoad,
    type AnchorCapture,
    type EarlierLoadTracker,
    type EarlierPageHost,
  } from './earlier-autoload';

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
  let messageColumn: HTMLElement | undefined = $state();
  let pinnedToBottom = $state(true);
  let showNewMessages = $state(false);
  let suppressScrollHandler = false;
  /** 最近一次加载更早消息失败的视图：只在该视图显示重试入口，切走会话自动失效。 */
  let failedEarlierView: ChatSessionView | null = $state(null);
  /** 正在加载更早消息的会话稳定键（含锚点补偿阶段）：防止滚动事件重复触发，
   *  并在 tick 期间让 transcript $effect 识别前插（同会话视图对象重建也不丢）。 */
  const earlierLoadTracker: EarlierLoadTracker = { key: null };
  /** 保留顶部槽位的会话稳定键（按会话 id 记录）：发起加载时先按会话键计数持有
   *  （flush 期间不卸载槽位），该页 applied 后永久保留，之后即使 hasEarlier
   *  变假也不卸载，避免槽位卸载让可见内容突然上移 36px；非 applied 且无其它
   *  在飞持有、此前未 applied 则撤销。有意保留 applied 过的会话顶部槽位；
   *  切到其它会话不受影响，切回仍保持。 */
  const earlierSlotHold = createEarlierSlotHoldState(new SvelteSet<string>());
  /** 连续「无可见新增」的隐藏页计数（有可见新增 / 失败 / 切换视图时重置）。 */
  let emptyEarlierPages = 0;
  // 消息列表首尾签名使用的稳定会话键：不随视图对象重建变化。
  const transcriptKey = $derived(
    session.view ? earlierViewKey(session.source, session.view.conversation.id) : '',
  );
  const earlierLoadFailed = $derived(
    failedEarlierView !== null && failedEarlierView === session.view,
  );
  const earlierSlotVisible = $derived(
    shouldRenderEarlierSlot({
      hasView: session.view !== null,
      hasEarlier: session.view?.hasEarlier ?? false,
      loadingEarlier: session.view?.loadingEarlier ?? false,
      failed: earlierLoadFailed,
      held: isEarlierSlotHeld(earlierSlotHold.held, transcriptKey),
    }),
  );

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
  const persistedMessages = $derived(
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
  /**
   * 乐观发送的待发消息（尚未落库）尾随在已落库消息之后渲染：独立于
   * `view.messages`，不参与已读 / 预览 / seq 逻辑；落库成功后同一 messageId 的
   * 真实消息事件会把待发条目移除并无缝替换。
   */
  const messages = $derived([...persistedMessages, ...session.pendingMessages]);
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

  // 消息列表首尾签名：基本类型派生，只在首尾/数量变化时驱动下方 effect。
  const transcriptCount = $derived(messages.length);
  const transcriptHeadId = $derived(messages.at(0)?.id ?? null);
  const transcriptTailId = $derived(messages.at(-1)?.id ?? null);
  let previousTranscript: {
    key: string;
    headId: string | null;
    tailId: string | null;
    count: number;
  } = { key: '', headId: null, tailId: null, count: 0 };

  // New message handling: follow when pinned, otherwise surface a hint.
  $effect(() => {
    const key = transcriptKey;
    const headId = transcriptHeadId;
    const tailId = transcriptTailId;
    const count = transcriptCount;
    const previous = previousTranscript;
    const current = { key, headId, tailId, count };
    previousTranscript = current;
    if (previous.key !== key) {
      emptyEarlierPages = 0;
    }
    if (suppressScrollHandler) {
      suppressScrollHandler = false;
      return;
    }
    // 前插更早消息（loadEarlier）只改头部：不是新消息，不贴底、不弹新消息提示、
    // 不重复 markRead；滚动位置由 loadEarlierPage 的锚点补偿保持。之前没有
    // 可见消息（tailId 为 null）时，前插出第一条可见消息也按加载在途标记识别。
    if (
      isEarlierPrepend(previous, current, {
        earlierLoadInFlight: earlierLoadTracker.key === key,
      })
    ) {
      return;
    }
    if (pinnedToBottom) {
      queueMicrotask(() => {
        scrollToBottom();
        // 消息不足一屏（无法滚动）时停在顶部，也应当自动拉更早一页填满。
        maybeAutoLoadEarlier();
      });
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
    maybeAutoLoadEarlier();
  }

  /** 前插前取列内第一条与视口相交的消息行作为锚点（keyed each 复用同一 DOM 节点）。
   *  位置记滚动内容坐标（视口 top + scrollTop），加载在途期间用户滚动不会
   *  被误算成锚点位移。 */
  function captureScrollAnchor(el: HTMLElement): AnchorCapture | null {
    const column = messageColumn;
    if (!column) return null;
    const children = Array.from(column.children);
    if (children.length === 0) return null;
    const rows = children.map((child) => {
      const rect = child.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    const index = firstVisibleRowIndex(rows, el.getBoundingClientRect().top);
    if (index === null) return null;
    const node = children[index];
    const row = rows[index];
    if (node === undefined || row === undefined) return null;
    return { node, contentTop: contentTopFromViewport(row.top, el.scrollTop) };
  }

  function earlierAutoLoadInput(el: HTMLElement, view: ChatSessionView) {
    return {
      scrollTop: el.scrollTop,
      hasEarlier: view.hasEarlier,
      loadingEarlier: view.loadingEarlier,
      failed: failedEarlierView === view,
      loadingThisView:
        earlierLoadTracker.key === earlierViewKey(session.source, view.conversation.id),
      atBottom: isAtBottomForEarlierAutoLoad({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }),
    };
  }

  function maybeAutoLoadEarlier(): void {
    const view = session.view;
    const el = scrollContainer;
    if (view === null || el === undefined || view.messages.length === 0) return;
    if (!shouldAutoLoadEarlier(earlierAutoLoadInput(el, view))) return;
    void loadEarlierPage();
  }

  /**
   * 加载更早消息并保持视口锚点不动：前插前记录列内第一条可见消息及其滚动内容
   * 位置，RPC 返回、Svelte 把新消息刷进 DOM 之后（同一任务内的微任务，浏览器
   * 尚未绘制）按该内容坐标的位移补偿 scrollTop。容器显式关闭 overflow-anchor，
   * 补偿基数用当前 scrollTop，加载在途期间用户的滚动量得以保留、不会拉回。
   * 加载中 / 空闲 / 失败重试共用固定高度的顶部槽位，发起加载时先按会话键
   * 保留槽位（flush 期间不卸载），该页 applied 后继续保留，末页隐藏或加载
   * 完成都不会因槽位卸载造成二次跳动。
   */
  async function loadEarlierPage(): Promise<void> {
    const view = session.view;
    const el = scrollContainer;
    if (view === null || el === undefined || view.messages.length === 0) return;
    const viewKey = earlierViewKey(session.source, view.conversation.id);
    if (!view.hasEarlier || view.loadingEarlier || earlierLoadTracker.key === viewKey) return;
    failedEarlierView = null;
    const generationBefore = view.windowGeneration;
    const host: EarlierPageHost = {
      isSameView: () => session.view === view && scrollContainer === el,
      windowGeneration: () => view.windowGeneration,
      visibleSnapshot: () => ({
        key: transcriptKey,
        headId: transcriptHeadId,
        tailId: transcriptTailId,
        count: transcriptCount,
      }),
      captureAnchor: () => captureScrollAnchor(el),
      measureAnchor: (node) => {
        const anchorNode = node as Element | null;
        if (anchorNode === null || typeof anchorNode.getBoundingClientRect !== 'function') {
          return null;
        }
        if (anchorNode.isConnected === false) {
          return { connected: false, contentTop: 0, scrollTop: el.scrollTop };
        }
        return {
          connected: true,
          contentTop: contentTopFromViewport(anchorNode.getBoundingClientRect().top, el.scrollTop),
          scrollTop: el.scrollTop,
        };
      },
      loadEarlier: () => session.loadEarlier(),
      afterDomUpdate: () => tick(),
      scrollTo: (next) => {
        el.scrollTop = next;
      },
      scrollMetrics: () => ({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }),
    };
    // 发起加载时先保留顶部槽位：loadEarlier 返回末页时 hasEarlier / loadingEarlier
    // 在同一批次变化并触发 flush，若等到 applied 才置位槽位会先卸载再重挂（36px 跳动）。
    beginEarlierSlotHold(earlierSlotHold, viewKey);
    const outcome = await trackEarlierLoad(earlierLoadTracker, viewKey, () =>
      runEarlierPage(host, generationBefore),
    );
    // applied 永久保留；stale / 失败 / anchor-lost 且无其它在飞持有、此前未
    // applied 时撤销，不留空槽位。
    settleEarlierSlotHold(earlierSlotHold, viewKey, outcome);
    if (outcome.status === 'stale') return;
    if (outcome.status === 'anchor-lost') {
      emptyEarlierPages = 0;
      return;
    }
    emptyEarlierPages = nextEmptyEarlierPageStreak(emptyEarlierPages, outcome);
    if (outcome.status === 'failed') {
      failedEarlierView = view;
      return;
    }
    // 正常完成：仍在顶部附近（短列表 / 内容不足一屏）且还有更早消息、
    // 该页有可见新增（或连续隐藏页未达上限）时继续加载；hasEarlier 变假、
    // 贴底、连续隐藏页达到上限或失败后停下，不会无限循环。
    if (shouldContinueEarlierAutoLoad(outcome, earlierAutoLoadInput(el, view), emptyEarlierPages)) {
      void loadEarlierPage();
    }
  }

  function retryLoadEarlier(): void {
    failedEarlierView = null;
    void loadEarlierPage();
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

<!--
  全高滚动：顶部浮层（单聊药丸 / 项目组顶栏）与底部输入坞都浮在本层之上，padding 让出其空间。

  overflow-anchor: none 的取舍：关闭浏览器原生滚动锚定作用于整个消息列表容器，
  列表内其它高度变化（状态行出现/让位、输入坞高度变化等）不再有原生锚定兜底；
  滚动位置改由两条显式路径维持——贴底时 scrollToBottom()，前插更早消息时由
  runEarlierPage 的锚点补偿（短列表跳过补偿、保持贴底）处理，不依赖浏览器锚定。
-->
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
    style="scrollbar-gutter: stable; overflow-anchor: none; padding-inline-end: calc(1rem - var(--chat-scrollbar-width)); padding-top: {topInset}px; padding-bottom: {bottomInset +
      12}px;"
    data-testid="message-list"
  >
    {#if earlierSlotVisible}
      <!-- 固定高度槽位：空闲 / 加载中 / 失败重试共用同一高度；发起加载时先按
           稳定会话键保留槽位，该页 applied 后持续保留（有意取舍：末页 hasEarlier
           变假时若卸载槽位，可见内容会上移约 36px 而 scrollTop=0 无法锚点补偿），
           前插时占位行不会出现又消失造成二次跳动。正常态不渲染按钮，滚到顶自动加载上一页。 -->
      <div
        class="mx-auto flex h-8 shrink-0 items-center justify-center"
        data-testid="earlier-load-slot"
      >
        {#if earlierLoadFailed}
          <button
            type="button"
            class="rounded-md border px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent"
            onclick={retryLoadEarlier}
            data-testid="load-earlier"
          >
            {t('chats.loadEarlier')}
          </button>
        {:else if session.view?.loadingEarlier}
          <span
            class="text-xs text-muted-foreground"
            role="status"
            aria-label={t('chats.loadingEarlier')}>…</span
          >
        {/if}
      </div>
    {/if}
    <!-- 内容区限宽居中：与底部输入组件同宽（原 3xl + 200px）；消息 / 卡片等
         仍按 chat-flow-width 保持原来的最大宽度，多出来的宽度只成为横向留白 -->
    <div class="chat-column-width mx-auto flex w-full min-w-0 flex-col" bind:this={messageColumn}>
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
