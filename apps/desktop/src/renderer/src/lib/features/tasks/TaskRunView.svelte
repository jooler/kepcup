<script lang="ts">
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { RunStep, TaskRunUsage } from '@kepcup/shared';
  import {
    ArrowLeft,
    Check,
    ChevronDown,
    ChevronRight,
    CircleCheck,
    CircleSlash,
    CircleX,
    Clock,
    Copy,
    CornerDownRight,
    Loader2,
  } from '@lucide/svelte';
  import { t, listSeparator } from '$lib/i18n';
  import { connections } from '$lib/rpc/connections.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { ChatSession } from '$lib/stores/chat-session.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { composerDrafts } from '$lib/features/chats/composer-drafts.svelte';
  import { taskDraftKey } from '$lib/features/chats/composer-inject';
  import { createFileDropZone } from '$lib/features/chats/file-drop.svelte';
  import FileDropOverlay from '$lib/features/chats/FileDropOverlay.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { registerEscapeLayer, ESCAPE_PRIORITY } from '$lib/features/shell/escape-layers';
  import { Button } from '$lib/components/ui/button';
  import Markdown from '$lib/features/chats/Markdown.svelte';
  import MessageAttachments from '$lib/features/chats/MessageAttachments.svelte';
  import ApprovalDock from '$lib/features/approvals/ApprovalDock.svelte';
  import TaskInjectDock from './TaskInjectDock.svelte';
  import { getChatSession } from '$lib/features/chats/chat-session-context';
  import TaskRunToolGroup from './TaskRunToolGroup.svelte';
  import FilePathButton from '$lib/features/files/FilePathButton.svelte';
  import TaskPlanPanel from './TaskPlanPanel.svelte';
  import TaskQuestionCard from './TaskQuestionCard.svelte';
  import {
    approvalConversationIdOf,
    buildTaskRunTimeline,
    filterTaskRunEntries,
    formatElapsed,
    groupTaskRunEntries,
    injectionAwaitingAnswer,
    latestPlan,
    pendingTaskQuestionOf,
    steerAttachmentViewOf,
    cwdKindLabelKey,
    taskChangeFilePath,
    taskElapsedMs,
    taskMetaChips,
    taskRunUsageParts,
  } from './task-run-view';
  import { isActiveTask, isBackgroundTask } from './task-view';

  /**
   * 任务详情页（docs/design/42-task-run-view.md）：对话里的任务卡打开它，
   * 原对话以 display:none 留在 DOM 里，本页只占中间对话区（D116 修订：右栏
   * Bot 详情保持可见）。顶部是返回、
   * 任务名、状态与 metadata；正文是**执行报告**（终态条目原文，用户在这里读
   * 报告——对话里不再转发原文，design 30 §6.1 2026-11 修订）与折叠的
   * **执行过程**（run_steps 渲染成 Agent 消息时间线：助手说明、工具调用 +
   * 结果、进度与追加指令）。运行中的任务默认展开执行过程（实时进度就是主
   * 内容），已结算的任务默认折叠——页面一打开先看到报告。
   *
   * 运行中经 `run.progress` / `run.status` / `task.updated` 事件触发增量重读
   * `runs.steps`，另以 1.2s 轮询兜底；任务终态后停止轮询。
   *
   * 本会话的待审批卡（权限请求）在时间线下方固定渲染：详情页打开期间原对话
   * （含输入坞上方的 ApprovalDock）是 display:none，任务停在 waiting_approval
   * 时用户在页内毫无感知——这里给出同源的卡片，批准 / 拒绝可直接在页内完成。
   * 任务提问卡（ask_user，D75 §2.4.6）同理：它是会话消息而非 run step，对话
   * 被隐藏时用户在页内看不到提问——从会话消息里取该任务未答的卡固定在时间线
   * 下方，点选回答直接注入任务（与对话里的卡同源，答完即收起）。
   */
  let {
    taskId,
    onBack,
    approvalConversationId: approvalConversationIdProp = undefined,
  }: {
    taskId: string;
    /** Dialog sessions pass this so Back does not close the main task page. */
    onBack?: () => void;
    /**
     * Conversation whose approval cards belong on this page. Omitted on the
     * main task page, which falls back to the open chat.
     */
    approvalConversationId?: string | null;
  } = $props();

  let steps = $state<RunStep[]>([]);
  /** 任务用量（tasks.usage）：上下文 token / 窗口 / 平均缓存命中率，缺数据整块隐藏。 */
  let usage = $state<TaskRunUsage | null>(null);
  let loading = $state(true);
  let loadFailed = $state(false);
  let taskChecked = $state(false);
  let now = $state(Date.now());
  let scrollContainer = $state<HTMLElement>();
  let backButton = $state<HTMLElement | null>(null);
  let follow = $state(true);
  /** 执行过程是否展开：首次看到任务时按状态定格（运行中展开、已结算折叠）。 */
  let processOpen = $state(true);
  let processInitialized = false;

  /**
   * 任务所属来源（openDetail / 卡片 ensure 记录；缺省本机）。团队任务的详情
   * 取数、事件与后台会话都走这条连接，不能落到本机 core。
   */
  const taskSource = $derived(tasks.sourceOf(taskId));
  const task = $derived(tasks.viewOf(taskId, taskSource));
  const cwdLabelKey = $derived(cwdKindLabelKey(task?.cwdKind ?? null));
  /**
   * 改动文件行的绝对路径基准：worktree 隔离任务以隔离目录为根；其余是 core 给的
   * 绑定工作目录根（`changes.workdirPath`，旧数据行可能缺省）。
   */
  const changesBasePath = $derived(
    task === null || task.changes?.kind !== 'workdir'
      ? null
      : (task.worktreePath ?? task.changes.workdirPath ?? null),
  );
  const metaChips = $derived(task === null ? null : taskMetaChips(task, listSeparator()));
  const usageParts = $derived(taskRunUsageParts(usage));
  const entries = $derived(buildTaskRunTimeline(steps));
  /**
   * 执行过程的视图模式（设置 → 通用 → 任务视图模式）：默认只留第一条消息
   * 的文字、工具调用与最终回复，啰嗦模式保留完整时间线。设置快照未到时按
   * 默认模式渲染。
   */
  const viewMode = $derived(settingsStore.settings?.taskViewMode ?? 'default');
  const renderEntries = $derived(groupTaskRunEntries(filterTaskRunEntries(entries, viewMode)));
  const plan = $derived(latestPlan(steps));
  // 结算视图若没落到缓存，时间线已有终态原文、会话也已出现唤醒回复时，
  // 用这份原文出报告卡并收起注入坞。
  let transcriptReport = $state('');
  const reportText = $derived((task?.result?.text ?? transcriptReport).trim());
  const active = $derived(task !== null && isActiveTask(task) && reportText.length === 0);
  /**
   * D153：后台事务不产生任务卡 / 状态行，只能从 Bot 任务 tab 或历史任务页
   * 打开。详情页顶部标注「后台」并解释它为什么不影响对话。
   */
  const background = $derived(task !== null && isBackgroundTask(task));

  /** 报告标题旁的复制按钮（与 TaskRunToolCard 同款反馈）：复制报告 markdown 原文。 */
  let reportCopied = $state(false);
  let reportCopyTimer: ReturnType<typeof setTimeout> | null = null;
  async function copyReport(): Promise<void> {
    try {
      await navigator.clipboard.writeText(reportText);
      reportCopied = true;
      if (reportCopyTimer !== null) clearTimeout(reportCopyTimer);
      reportCopyTimer = setTimeout(() => (reportCopied = false), 1500);
    } catch {
      // Clipboard unavailable (permissions / non-secure context): leave the label.
    }
  }

  $effect(() => () => {
    if (reportCopyTimer !== null) clearTimeout(reportCopyTimer);
  });

  /**
   * 父视图级文件拖拽附加（file-drop.svelte.ts）：任务详情页整片区域拖入文件即
   * 附加。门禁与注入坞（D115，页面底部 {#if task !== null && active}）同闸——
   * 只有正在执行、注入坞在渲染时才收：没有输入组件就没有可落的附件（终态
   * 任务拖文件不提示也不上传）。上传与注入坞的 pill drop / 粘贴同源，走
   * `task:<id>` 草稿键，附件随下一次 tasks.inject 直发。
   */
  const fileDropZone = createFileDropZone({
    enabled: () => active,
    onFiles: (files) => {
      const current = task;
      if (current === null || current.conversationId === null) return;
      composerDrafts.uploadFiles(taskDraftKey(taskId), files, current.conversationId);
    },
  });
  // 会话消息随打开详情页的对话而来（主页对话回退 chat.main，卡片弹层是自己的
  // session）：提问卡最终取自 questionSession（归属会话直连或下面的后台
  // session），message.created / updated 事件保持同源实时。
  const chatSession = getChatSession();
  // §3.7 执行归属映射：任务的提问卡 / 审批卡落 userConversationId（委派任务 =
  // 发起方 A 的私聊，core 在 TaskView 上给出；普通任务 = conversationId）。
  // D113：详情页从别处打开（如委派详情视图）时上下文会话不是卡片归属会话，
  // 为归属会话开一个后台 session 供提问卡取数（审批条同源，见下方
  // approvalConversationId）。
  const cardConversationId = $derived(task?.userConversationId ?? task?.conversationId ?? null);
  let homeSession = $state<ChatSession | null>(null);
  $effect(() => {
    const convId = cardConversationId;
    if (convId === null || chatSession.conversation?.id === convId) return;
    const bg = new ChatSession(undefined, { foreground: false });
    homeSession = bg;
    // 纯取数 session：markOnOpen:false——归属会话可能是用户正在看的私聊，
    // 打开详情页不能静默清它的未读（多端已读回执）。来源必须跟着任务走：
    // 团队任务的归属会话在团队服务器上（字符串 id 会被当成本机会话）。
    void bg.open({ source: taskSource, id: convId }, { markOnOpen: false });
    return () => bg.dispose();
  });
  const questionSession = $derived(
    chatSession.conversation?.id !== undefined &&
      chatSession.conversation?.id === cardConversationId
      ? chatSession
      : homeSession,
  );
  $effect(() => {
    const convId = task?.conversationId;
    if (convId === null || convId === undefined) return;
    // bg session 开的是卡片归属会话，不再 retain 任务自己的会话——详情页挂载
    // 期间自行 retain，避免归属会话 session 的 tasks.loadActive prune 把已
    // 结算委派任务的视图清掉（丢标题 / metadata / 执行报告）。
    tasks.retain(convId);
    return () => tasks.release(convId);
  });
  const pendingQuestion = $derived(pendingTaskQuestionOf(questionSession?.messages ?? [], taskId));
  /**
   * 注入坞的等问提示行：标志与未答提问卡必须同时成立（见
   * `injectionAwaitingAnswer`）。两者来源不同，任一陈旧都会让提示行与卡片
   * 自相矛盾；以卡为准，卡收起时提示行一起消失。
   */
  const injectAwaiting = $derived(injectionAwaitingAnswer(task, pendingQuestion));

  // 打开详情页时记下已有消息 / 侧栏预览；之后同一会话里新出现的 Bot 文本
  // 或预览变化视为唤醒回复（此时任务已在核心侧结算）。唤醒与时间线终态
  // 原文可能不同步到达：先记下 sawWake，时间线原文稍后补上再出报告卡。
  // 必须先读 entries，否则 $effect 在「只有唤醒、还没有原文」那一轮不会
  // 订阅时间线，原文到了也不会再跑。
  let primedTranscript = false;
  let primedMessagesReady = false;
  let sawWake = false;
  let primedPreview = '';
  const knownMessageIds = new SvelteSet<string>();
  $effect(() => {
    const session = questionSession ?? chatSession;
    const msgs = session?.messages ?? [];
    const timelineEntries = entries;
    const convId = task?.conversationId ?? task?.userConversationId ?? null;
    const preview = convId !== null ? (chat.lastMessageText[convId] ?? '') : '';
    if (!primedTranscript) {
      if (task === null) return;
      for (const message of msgs) knownMessageIds.add(message.id);
      primedPreview = preview;
      primedTranscript = true;
      primedMessagesReady = msgs.length > 0;
      return;
    }
    // 首屏消息可能比详情页更晚到位：这一批是打开时已有的，不算唤醒。
    if (!primedMessagesReady) {
      if (msgs.length === 0) return;
      for (const message of msgs) knownMessageIds.add(message.id);
      primedPreview = preview;
      primedMessagesReady = true;
      return;
    }
    const newcomers = msgs.filter((message) => !knownMessageIds.has(message.id));
    for (const message of newcomers) knownMessageIds.add(message.id);
    if (
      newcomers.some((message) => message.senderType === 'bot' && message.kind === 'text') ||
      (preview.length > 0 && preview !== primedPreview)
    ) {
      sawWake = true;
    }
    if (task === null || !isActiveTask(task) || reportText.length > 0 || !sawWake) return;
    const lastAssistant = [...timelineEntries]
      .reverse()
      .find((entry) => entry.kind === 'assistant' && entry.text.trim().length > 0);
    const textFromSteps = lastAssistant?.kind === 'assistant' ? lastAssistant.text.trim() : '';
    if (textFromSteps.length === 0) return;
    transcriptReport = textFromSteps;
    tasks.noteTerminalFromTranscript(taskId, textFromSteps, taskSource);
  });
  const title = $derived(
    task?.title ?? (taskChecked ? t('task.run.taskId', { id: taskId }) : t('task.run.loading')),
  );
  const ownerName = $derived(task?.botId != null ? chat.botName(task.botId) : '');
  const elapsed = $derived(task !== null ? formatElapsed(taskElapsedMs(task, now)) : '');
  const narrow = $derived(narrowLayout.narrow);
  const isMac = IS_MAC_DESKTOP;
  // 审批条归属的会话（approvalConversationIdOf）：任务的卡片归属会话
  // （userConversationId——委派任务落发起方 A 的私聊，§3.7）；任务视图还没读
  // 到时回退当前会话——详情页只在本会话内打开，切会话即关闭。
  const approvalConversationId = $derived(
    approvalConversationIdOf(
      task,
      approvalConversationIdProp !== undefined
        ? approvalConversationIdProp
        : chat.current?.conversation.id,
    ),
  );

  function goBack(): void {
    if (onBack !== undefined) onBack();
    else tasks.closeDetail({ restoreFocus: true });
  }
  const pendingApprovals = $derived(permissions.pendingOf(approvalConversationId));

  $effect(() => {
    const id = taskId;
    const source = taskSource;
    taskChecked = false;
    void tasks.ensure(id, source).finally(() => {
      if (id === taskId) taskChecked = true;
    });
  });

  $effect(() => {
    // 打开详情页时补拉一次会话审批：连接中断期间的 approval.created 事件
    // 会丢，只靠事件会让审批条漏卡。只并入审批记录，不动右栏数据。
    const id = approvalConversationId;
    const source = taskSource;
    if (id !== null) void permissions.reloadApprovals(id, source);
  });

  $effect(() => {
    // 首次拿到任务视图时定格执行过程的展开状态，之后不随终态翻转——正在看
    // 运行中任务的人不会被结算打断。
    const current = task;
    if (processInitialized || current === null) return;
    processInitialized = true;
    processOpen = isActiveTask(current);
  });

  $effect(() => {
    const id = taskId;
    const source = taskSource;
    const rpc = connections.get(source);
    let cancelled = false;
    let debounce: ReturnType<typeof setTimeout> | null = null;
    // Latest-wins: a slow response must not overwrite a newer transcript
    // (notably the final steps after the terminal event stopped the poll).
    let latest = 0;
    loading = true;
    loadFailed = false;
    steps = [];
    usage = null;

    // 用量是附加信息：读取失败静默（保留上一次读数），不让详情页报错刷屏。
    let latestUsage = 0;
    const refreshUsage = async (): Promise<void> => {
      const seq = (latestUsage += 1);
      try {
        const result = (await rpc.call('tasks.usage', { taskId: id })) as {
          usage: TaskRunUsage | null;
        };
        if (cancelled || id !== taskId || seq !== latestUsage) return;
        usage = result.usage;
      } catch {
        // 静默：没有任务用量（旧库 / 未结算）就不显示这块。
      }
    };

    const refresh = async (silent: boolean): Promise<void> => {
      const seq = (latest += 1);
      void refreshUsage();
      try {
        const result = (await rpc.call('runs.steps', {
          runId: id,
          includeRequest: false,
        })) as { steps: RunStep[] };
        if (cancelled || id !== taskId || seq !== latest) return;
        steps = result.steps;
        loadFailed = false;
      } catch {
        if (cancelled || id !== taskId || seq !== latest) return;
        if (!silent) loadFailed = true;
      } finally {
        if (!cancelled && id === taskId && seq === latest) loading = false;
      }
    };

    const schedule = (): void => {
      if (debounce !== null) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        void refresh(true);
      }, 180);
    };

    void refresh(false);
    const offProgress = rpc.onEvent('run.progress', (payload) => {
      if ((payload as { runId?: string }).runId === id) schedule();
    });
    const offStatus = rpc.onEvent('run.status', (payload) => {
      const run = (payload as { run?: { id?: string; status?: string } }).run;
      if (run?.id !== id) return;
      schedule();
      if (
        run.status === 'completed' ||
        run.status === 'failed' ||
        run.status === 'cancelled' ||
        run.status === 'interrupted'
      ) {
        // ensure() 对已缓存视图是空操作；必须 reload 才能接到结算报告。
        tasks.reload(id, source);
      }
    });
    const offTask = rpc.onEvent('task.updated', (payload) => {
      if ((payload as { task?: { taskId?: string } }).task?.taskId === id) schedule();
    });
    const poll = setInterval(() => {
      const view = tasks.viewOf(id, source);
      if (view !== null && isActiveTask(view)) {
        void refresh(true);
        // 步骤轮询能看到终态原文，但 ensure() 不会刷新已缓存的运行中视图；
        // 事件若丢失或被在途 push 盖掉，这里补拉一次才能出报告、收起注入坞。
        tasks.reload(id, source);
      }
    }, 1200);

    return () => {
      cancelled = true;
      if (debounce !== null) clearTimeout(debounce);
      clearInterval(poll);
      offProgress();
      offStatus();
      offTask();
    };
  });

  $effect(() => {
    // Only a running task's elapsed time changes; freeze it after the end.
    if (!active) return;
    const ticker = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(ticker);
  });

  $effect(() => {
    // 进入执行过程页时焦点落在返回键：原任务卡仍在 DOM 里但已 display:none。
    // 挂载那一刻已有待审批卡则不抢焦点，让审批条按「逐张聚焦」把焦点交给
    // 队首卡片（untrack：只看打开那一刻，不随待审批集合变化重触发）。
    const pendingOnEnter = untrack(() => pendingApprovals.length > 0);
    if (pendingOnEnter) return;
    queueMicrotask(() => backButton?.focus({ preventScroll: true }));
  });

  $effect(() => {
    const back = onBack;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: () => {
        if (back !== undefined) back();
        else tasks.closeDetail({ restoreFocus: true });
      },
    });
  });

  $effect(() => {
    void steps;
    // 只有运行中的任务跟随新步骤滚到底部：已结算任务的正文是执行报告，打开的
    // 落点应当是报告开头，滚到末尾会让人只看到最后一屏。
    if (!follow || !active) return;
    queueMicrotask(() => {
      const element = scrollContainer;
      if (element !== undefined) element.scrollTop = element.scrollHeight;
    });
  });

  function onScroll(): void {
    const element = scrollContainer;
    if (element === undefined) return;
    follow = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
  }

  function timeOf(timestamp: number): string {
    return new Date(timestamp).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions --><!-- 整片 drop 区无指针交互语义；键盘路径走注入坞的 + 键 -->
<div
  class="relative flex min-h-0 flex-1 flex-col bg-background"
  data-testid="task-run-view"
  data-task-id={taskId}
  data-task-state={task?.state ?? 'unknown'}
  ondragover={fileDropZone.onDragOver}
  ondragleave={fileDropZone.onDragLeave}
  ondrop={fileDropZone.onDrop}
>
  <header
    class="app-drag flex shrink-0 items-start gap-2 border-b px-3 py-2.5 {narrow && isMac
      ? 'pl-20'
      : ''}"
  >
    <Button
      bind:ref={backButton}
      variant="ghost"
      size="icon"
      class="app-no-drag mt-0.5 size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
      onclick={goBack}
      aria-label={t('task.run.back')}
      title={t('task.run.back')}
      data-testid="task-run-back"
    >
      <ArrowLeft class="size-4" aria-hidden="true" />
    </Button>

    <div class="min-w-0 flex-1">
      <div class="flex min-w-0 items-center gap-2">
        <h2 class="min-w-0 truncate text-sm font-medium" data-testid="task-run-title">
          {title}
        </h2>
        {#if background}
          <!-- D153：后台事务标记（没有任务卡 / 状态行，过程不进对话）。 -->
          <span
            class="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
            data-testid="task-run-background-badge">{t('task.backgroundBadge')}</span
          >
        {/if}
        {#if task !== null}
          <span
            class="flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] {task.state ===
            'completed'
              ? 'border-emerald-600/30 text-emerald-700 dark:text-emerald-400'
              : task.state === 'failed' || task.state === 'interrupted'
                ? 'border-destructive/30 text-destructive'
                : 'text-muted-foreground'}"
            data-testid="task-run-state"
          >
            {#if task.state === 'running'}
              <Loader2 class="size-3 animate-spin" aria-hidden="true" />
            {:else if task.state === 'submitted'}
              <Clock class="size-3" aria-hidden="true" />
            {:else if task.state === 'completed'}
              <CircleCheck class="size-3" aria-hidden="true" />
            {:else if task.state === 'cancelled'}
              <CircleSlash class="size-3" aria-hidden="true" />
            {:else}
              <CircleX class="size-3" aria-hidden="true" />
            {/if}
            {t(`task.state.${task.state}`)}
          </span>
        {/if}
      </div>
      {#if task !== null}
        <div
          class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground"
          data-testid="task-run-meta"
        >
          {#if ownerName.length > 0}<span>{ownerName}</span>{/if}
          <span>{t('task.run.startedAt', { time: timeOf(task.startedAt ?? task.createdAt) })}</span>
          <span aria-hidden="true">·</span>
          <span class:font-medium={active} data-testid="task-run-duration"
            >{t('task.run.duration', { time: elapsed })}</span
          >
          {#if cwdLabelKey !== null}
            <span aria-hidden="true">·</span>
            <span data-testid="task-run-cwd">{t(cwdLabelKey)}</span>
          {/if}
          {#if task.worktreePath != null}
            <!-- D140-4：隔离目录路径 + 应用到工作目录的状态 -->
            <span aria-hidden="true">·</span>
            <span class="min-w-0 truncate font-mono" data-testid="task-run-worktree"
              ><FilePathButton path={task.worktreePath} kind="directory" /></span
            >
            {#if task.applyState !== undefined && task.applyState !== 'none'}
              <span aria-hidden="true">·</span>
              <span data-testid="task-run-apply-state"
                >{t(`task.applyState.${task.applyState}`)}</span
              >
            {/if}
          {/if}
          <span aria-hidden="true">·</span>
          <span>{task.writes ? t('task.run.writes') : t('task.run.readOnly')}</span>
          {#if metaChips?.writeDomains != null}
            <span aria-hidden="true">·</span>
            <span data-testid="task-run-write-domains"
              >{t('task.run.writeDomains', { list: metaChips.writeDomains })}</span
            >
          {/if}
          {#if metaChips?.claims != null}
            <span aria-hidden="true">·</span>
            <!-- D140-1：首次写入的路径会被自动认领（先到先得），列表只显示开头一部分。 -->
            <span data-testid="task-run-claims" title={t('task.run.claimsAuto')}
              >{t('task.run.claims', { list: metaChips.claims })}</span
            >
          {/if}
          {#if usageParts !== null}
            <span aria-hidden="true">·</span>
            <span class="font-mono" data-testid="task-run-context-usage">
              {#if usageParts.window !== null && usageParts.percent !== null}
                {t('task.run.contextUsage', {
                  used: usageParts.tokens,
                  window: usageParts.window,
                  percent: usageParts.percent,
                })}
              {:else}
                {t('task.run.contextUsageTokens', { used: usageParts.tokens })}
              {/if}
            </span>
            {#if usageParts.cacheHitPercent !== null}
              <span aria-hidden="true">·</span>
              <span data-testid="task-run-cache-hit"
                >{t('task.run.cacheHit', { percent: usageParts.cacheHitPercent })}</span
              >
            {/if}
          {/if}
          <span aria-hidden="true">·</span>
          <span class="font-mono">{t('task.run.taskId', { id: task.taskId })}</span>
          {#if (task.capabilities ?? []).length > 0}
            <span aria-hidden="true">·</span>
            <span class="truncate"
              >{t('task.capabilities', {
                list: (task.capabilities ?? []).join(listSeparator()),
              })}</span
            >
          {/if}
        </div>
      {/if}
    </div>

    {#if plan !== null}
      <!-- 右上角「任务清单」入口：清单内容在浮层里，不再占正文顶部。 -->
      <TaskPlanPanel {plan} {narrow} />
    {/if}
  </header>

  {#if background}
    <!-- D153：后台任务说明行——它的过程与产物不进对话，只有提问 / 审批升级。 -->
    <div
      class="shrink-0 border-b bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground"
      data-testid="task-run-background-hint"
    >
      {t('task.backgroundHint')}
    </div>
  {/if}

  {#if task !== null}
    {@const hint =
      task.queueReason !== null
        ? task.queueReason.length > 0
          ? t('task.queued', { reason: task.queueReason })
          : t('task.waitingStart')
        : task.awaitingInput
          ? t('task.awaitingInput')
          : task.state === 'failed' || task.state === 'interrupted'
            ? (task.error ?? '')
            : task.state === 'cancelled'
              ? (task.cancelReason ?? '')
              : (task.lastProgress ?? '')}
    {#if hint.length > 0}
      <div
        class="shrink-0 border-b px-4 py-1.5 text-xs {task.state === 'failed' ||
        task.state === 'interrupted'
          ? 'text-destructive'
          : 'text-muted-foreground'}"
        data-testid="task-run-hint"
      >
        {hint}
      </div>
    {/if}
  {/if}

  <div
    bind:this={scrollContainer}
    onscroll={onScroll}
    class="min-h-0 flex-1 overflow-y-auto px-4 py-4"
    data-testid="task-run-scroll"
  >
    <div class="mx-auto flex w-full max-w-3xl flex-col gap-3">
      {#if loading || (!taskChecked && task === null && !loadFailed)}
        <div class="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          {t('task.run.loading')}
        </div>
      {:else if loadFailed}
        <p
          class="py-10 text-center text-sm text-muted-foreground"
          data-testid="task-run-load-failed"
        >
          {t('task.run.loadFailed')}
        </p>
      {:else if task === null && entries.length === 0}
        <p class="py-10 text-center text-sm text-muted-foreground" data-testid="task-run-missing">
          {t('task.run.missing')}
        </p>
      {:else}
        <!--
          执行过程（折叠）：运行中的任务默认展开——实时进度就是主内容；已结算
          的任务默认折叠，页面一打开先看到下方的执行报告。用户点标题栏可随时
          展开 / 收起。
        -->
        <section
          data-testid="task-run-process"
          data-open={processOpen ? 'true' : 'false'}
          data-view-mode={viewMode}
        >
          <button
            type="button"
            class="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            aria-expanded={processOpen}
            onclick={() => (processOpen = !processOpen)}
            data-testid="task-run-process-toggle"
          >
            {#if processOpen}
              <ChevronDown class="size-3.5" aria-hidden="true" />
            {:else}
              <ChevronRight class="size-3.5" aria-hidden="true" />
            {/if}
            {t('task.run.process')}
          </button>
          {#if processOpen}
            <div class="mt-1 flex flex-col gap-3" data-testid="task-run-process-body">
              {#if renderEntries.length === 0}
                <p
                  class="py-6 text-center text-sm text-muted-foreground"
                  data-testid="task-run-empty"
                >
                  {entries.length === 0 ? t('task.run.empty') : t('task.run.emptyFiltered')}
                </p>
              {/if}
              {#each renderEntries as entry (entry.id)}
                {#if entry.kind === 'assistant'}
                  <div class="text-sm" data-testid="task-run-assistant">
                    {#if entry.thinking.length > 0}
                      <!--
                        思考内容：与正文分层——折叠成一行「思考」，点开看原始推理；
                        只有思考的模型轮次也能在时间线上看见。
                      -->
                      <details class="group/thinking mb-1.5" data-testid="task-run-thinking">
                        <summary
                          class="flex w-fit cursor-pointer items-center gap-1 rounded text-[11px] text-muted-foreground/70 transition-colors hover:text-muted-foreground"
                        >
                          <ChevronRight
                            class="size-3 transition-transform group-open/thinking:rotate-90"
                            aria-hidden="true"
                          />
                          {t('task.run.thinking')}
                        </summary>
                        <div
                          class="mt-1 border-l-2 border-border pl-2.5 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground"
                        >
                          {entry.thinking}
                        </div>
                      </details>
                    {/if}
                    {#if entry.text.length > 0}
                      <Markdown content={entry.text} tableFullscreen="pane" session={chatSession} />
                    {/if}
                    {#if entry.error !== null}
                      <p class="mt-1 text-xs text-destructive">{entry.error}</p>
                    {/if}
                  </div>
                {:else if entry.kind === 'toolGroup'}
                  <TaskRunToolGroup tools={entry.tools} {active} {taskId} source={taskSource} />
                {:else if entry.kind === 'steer'}
                  <div class="flex justify-end" data-testid="task-run-steer">
                    <div class="max-w-[85%] rounded-2xl bg-muted px-3 py-2 text-sm">
                      <p
                        class="mb-0.5 flex items-center justify-end gap-1 text-[11px] text-muted-foreground"
                      >
                        <CornerDownRight class="size-3" aria-hidden="true" />
                        {t('task.run.steer')}
                      </p>
                      {#if entry.text.length > 0}
                        <p class="whitespace-pre-wrap" data-testid="task-run-steer-text">
                          {entry.text}
                        </p>
                      {/if}
                      {#if entry.attachments.length > 0}
                        <!-- D115 附件直注：注入直带的附件 chip（字节按 id 经 attachments.get 取回）。 -->
                        <div
                          class="mt-1.5 flex flex-wrap justify-end gap-1.5"
                          data-testid="task-run-steer-attachments"
                        >
                          <MessageAttachments
                            attachments={steerAttachmentViewOf(entry.attachments)}
                          />
                        </div>
                      {/if}
                    </div>
                  </div>
                {:else if entry.kind === 'peer'}
                  <div class="flex justify-end" data-testid="task-run-peer">
                    <div class="max-w-[85%] rounded-2xl bg-muted px-3 py-2 text-sm">
                      <p
                        class="mb-0.5 flex items-center justify-end gap-1 text-[11px] text-muted-foreground"
                      >
                        <CornerDownRight class="size-3" aria-hidden="true" />
                        {t('task.run.peerMessage', {
                          id: entry.fromTaskId,
                          title: entry.fromTitle !== null ? ` · ${entry.fromTitle}` : '',
                        })}
                      </p>
                      <p class="whitespace-pre-wrap" data-testid="task-run-peer-text">
                        {entry.text}
                      </p>
                    </div>
                  </div>
                {:else if entry.kind === 'progress'}
                  <div
                    class="flex items-start gap-1.5 px-1 text-xs text-muted-foreground"
                    data-testid="task-run-progress"
                  >
                    <span class="mt-1.5 size-1.5 shrink-0 rounded-full bg-current opacity-50"
                    ></span>
                    <span class="min-w-0 whitespace-pre-wrap">{entry.text}</span>
                  </div>
                {:else}
                  <p class="px-1 text-xs text-muted-foreground" data-testid="task-run-system">
                    {entry.text}
                  </p>
                {/if}
              {/each}
              {#if active}
                <div
                  class="flex items-center gap-2 px-1 py-1 text-xs text-muted-foreground"
                  data-testid="task-run-live"
                >
                  <Loader2 class="size-3 animate-spin" aria-hidden="true" />
                  {t('task.run.live')}
                </div>
              {/if}
            </div>
          {/if}
        </section>

        {#if reportText.length > 0}
          <!-- 执行报告：终态条目原文，用户在这里读；对话里不再出现原文。 -->
          <section
            class="rounded-lg border bg-muted/20 px-4 py-3"
            data-testid="task-run-report"
            data-report-status={task?.result?.status ?? ''}
          >
            <div class="mb-2 flex items-center justify-between">
              <h3 class="text-xs font-medium text-muted-foreground">
                {t('task.run.reportTitle')}
              </h3>
              <button
                type="button"
                class="flex items-center rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground"
                onclick={() => void copyReport()}
                aria-label={t('task.run.copy')}
                title={reportCopied ? t('task.run.copied') : t('task.run.copy')}
                data-testid="task-run-report-copy"
              >
                {#if reportCopied}
                  <Check class="size-3 text-emerald-600" aria-hidden="true" />
                {:else}
                  <Copy class="size-3" aria-hidden="true" />
                {/if}
              </button>
            </div>
            <div class="text-sm">
              <Markdown content={reportText} tableFullscreen="pane" session={chatSession} />
            </div>
          </section>
        {/if}

        {#if task !== null && task.changes?.kind === 'workdir' && (task.changes.files ?? []).length > 0}
          {@const changes = task.changes}
          <!-- D140-1：结算后的改动文件（影子快照恢复）；interleaved = 并行任务也改过。 -->
          <section
            class="rounded-lg border bg-muted/20 px-4 py-3"
            data-testid="task-run-changes"
            data-changes-reverted={changes.reverted ? 'true' : 'false'}
          >
            <h3 class="mb-2 text-xs font-medium text-muted-foreground">
              {t('task.run.changesTitle', {
                added: changes.added,
                modified: changes.modified,
                deleted: changes.deleted,
              })}
              {#if changes.reverted}
                <span class="ml-1 text-emerald-600">{t('task.run.changesReverted')}</span>
              {/if}
            </h3>
            <ul class="space-y-0.5 font-mono text-xs">
              {#each changes.files ?? [] as file (file.path)}
                {@const changePath = taskChangeFilePath(file.path, changesBasePath)}
                <li class="flex items-baseline gap-2" data-testid="task-run-changes-file">
                  <span class="shrink-0 text-muted-foreground"
                    >{file.change === 'added' ? '+' : file.change === 'deleted' ? '-' : '~'}</span
                  >
                  {#if changePath !== null}
                    <FilePathButton path={changePath} class="min-w-0 break-all">
                      {file.path}
                    </FilePathButton>
                  {:else}
                    <span class="min-w-0 break-all">{file.path}</span>
                  {/if}
                  {#if file.interleaved === true}
                    <span
                      class="ml-auto shrink-0 rounded-full border border-amber-600/40 px-1.5 py-0.5 font-sans text-[10px] text-amber-700 dark:text-amber-400"
                      title={t('task.run.changesInterleaved')}
                      >{t('task.run.changesInterleaved')}</span
                    >
                  {/if}
                </li>
              {/each}
            </ul>
            {#if (changes.more ?? 0) > 0}
              <p class="mt-1 text-[11px] text-muted-foreground">
                {t('task.run.changesMore', { count: changes.more ?? 0 })}
              </p>
            {/if}
          </section>
        {/if}
      {/if}
    </div>
  </div>

  {#if active && pendingQuestion !== null}
    <!--
      任务提问条：任务等用户拍板时（awaiting_input），把该任务未答的提问卡
      固定在时间线下方（与审批条同思路）。卡片与对话完全同源（session.messages
      随 message.created / updated 实时增改），点选 / 表单回答直接注入任务，
      答完卡带上 answer，这里随之收起；任务已终态时不再渲染（提问已作废，
      时间线里有终态说明）。
    -->
    <div
      class="shrink-0 border-t px-4 py-2"
      data-testid="task-run-question"
      data-question-message-id={pendingQuestion.id}
    >
      <div class="mx-auto flex w-full max-w-3xl justify-center">
        <TaskQuestionCard message={pendingQuestion} source={taskSource} />
      </div>
    </div>
  {/if}

  {#if approvalConversationId !== null && pendingApprovals.length > 0}
    <!--
      权限请求条：对话被 display:none 隐藏期间任务触发的审批卡改在这里出现
      （与对话输入坞上方同一份 permissions 数据）。固定在时间线之下、始终
      可见；卡片获得焦点后 Enter 批准 / Esc 拒绝，Esc 先被卡片消费，不会
      误退详情页。
    -->
    <div class="shrink-0 border-t" data-testid="task-run-approvals">
      <ApprovalDock conversationId={approvalConversationId} />
    </div>
  {/if}

  {#if task !== null && active}
    <!--
      D115 注入坞（docs/design/56 §1）：非终态任务的最底部自由文本入口，经
      tasks.inject 直达 TaskHost（复用 inject_task 语义：等问即回答 / 运行中
      steer / 未启动入简报 / 外部 Agent queued）。在提问卡与审批条之后、页面
      最后一位。conversationId / model 供附件直注（上传归属与图像输入预检）。
    -->
    <TaskInjectDock
      {taskId}
      conversationId={task.conversationId}
      modelRef={task.model ?? null}
      awaitingInput={injectAwaiting}
      source={taskSource}
    />
  {/if}

  <!-- 拖拽提示浮层：文件拖到视图上方时整片加罩（pointer-events-none，仅运行中任务显示）。 -->
  <FileDropOverlay active={fileDropZone.dragActive} />
</div>
