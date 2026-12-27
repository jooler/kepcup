<script lang="ts">
  import { ModeWatcher, userPrefersMode } from 'mode-watcher';
  import { Toaster } from 'svelte-sonner';
  import * as Tooltip from '$lib/components/ui/tooltip/index.js';
  import { t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { chat, type ConversationView } from '$lib/stores/chat.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { episodes } from '$lib/stores/episodes.svelte';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import { environmentStore } from '$lib/stores/environment.svelte';
  import { messageVisibility } from '$lib/stores/message-visibility.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { gitDiff } from '$lib/stores/git-diff.svelte';
  import { composerDrafts } from '$lib/features/chats/composer-drafts.svelte';
  import { presence } from '$lib/features/collab/presence.svelte';
  import { stickies } from '$lib/features/chats/stickies.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { mountWindowDragBand } from '$lib/features/shell/window-drag-band';
  import ChatView from '$lib/features/chats/ChatView.svelte';
  import { setMessageViewerHost } from '$lib/features/chats/message-viewer-scope';
  import { parseBotChatWindowParams } from '$lib/features/chats/bot-chat-window-mode';
  import MessageViewer from '$lib/features/chats/MessageViewer.svelte';
  import { messageViewer } from '$lib/features/chats/message-viewer.svelte';
  import TableViewer from '$lib/features/chats/TableViewer.svelte';
  import { tableViewer } from '$lib/features/chats/table-viewer.svelte';
  import ReportViewer from '$lib/features/present/ReportViewer.svelte';
  import { reportViewer } from '$lib/features/present/report-viewer.svelte';
  import DelegationDetailView from '$lib/features/delegations/DelegationDetailView.svelte';
  import TaskRunView from '$lib/features/tasks/TaskRunView.svelte';
  import GitDiffView from '$lib/features/git/GitDiffView.svelte';
  import FileViewer from '$lib/features/files/FileViewer.svelte';
  import WidgetViewer from '$lib/features/widgets/WidgetViewer.svelte';

  /**
   * 左栏 Bot 双击摘出的独立对话窗口（`?kcWindow=bot&botId=…[&conversationId=…]`）：
   * 只渲染该 Bot 的对话组件（ChatView detached + 会话内二级浮层），无左栏 / 右栏 /
   * 设置页 / 引导向导。主进程用与主窗口同款的 preload + 端口 A 握手加载本入口，
   * 本窗口自带一份 core 连接与 store（与主窗口各自独立，事件经 core 多客户端
   * 广播同步）。
   *
   * - 会话直接用本窗口的 `chat.main`（foreground）打开：`chat.current` 与消息列表
   *   / 任务卡 / 文件卡等读 `chat.current` 的既有组件全部照常工作；不走
   *   `chat.select`（不写主窗口共享的 last-conversation 记忆、不动 shell 主视图）。
   * - 设置深链（「去设置」等）不在对话窗口渲染设置页：shell.openSettings 置起后
   *   转交主进程让主窗口打开并定位对应分区。
   * - 窗口自绘标题栏的拖拽由 ChatView 的 detached 头部承担；加载 / 错误态补一条
   *   顶部拖拽区，避免窗口拖不动。
   * - Tooltip.Provider：主窗口里由 Sidebar.Provider / NarrowShell 提供，本窗口两者都
   *   不挂——消息行（ChatMessageRow）的复制 / 撤回 Tooltip.Root 需要这里的 provider，
   *   否则取上下文直接抛错（Context "Tooltip.Provider" not found）。
   */
  setMessageViewerHost('chats');
  // 本窗口没有左栏：文件 / 组件查看器的 left 偏移归零（sidebarLayout 每窗口一份实例）。
  sidebarLayout.setWithoutSidebar();

  const params = parseBotChatWindowParams();
  let phase = $state<'loading' | 'ready' | 'error'>('loading');
  let errorMessage = $state('');

  // 全局弹层拖拽带（同 App）：会话内全屏浮层打开时窗口仍可从顶部拖动。
  $effect(() => mountWindowDragBand());

  // macOS 材质/主题：本窗口没有 vibrancy，但主题源仍需与主窗口同步（WCO 字形色跟随）。
  $effect(() => {
    void window.kepcup.setNativeThemeSource(userPrefersMode.current);
  });

  let started = false;
  $effect(() => {
    if (started) return;
    started = true;
    void core.start();
  });

  // 窗口标题跟随 Bot 名（任务栏 / 窗口菜单显示「只和这个 Bot 对话」的标题）。
  $effect(() => {
    const name = chat.current?.conversation.bot?.name?.trim() ?? '';
    document.title = name.length > 0 ? name : 'KepCup';
  });

  // 设置深链交给主窗口：对话窗口不渲染设置页；读到分区 / 锚点后复位本地状态并转交。
  $effect(() => {
    if (!shell.settingsOpen) return;
    const section = shell.settingsSection;
    const anchor = shell.settingsAnchor;
    shell.closeSettings();
    void window.kepcup.openMainSettings({ section, anchor }).catch(() => undefined);
  });

  const coreReady = $derived(core.coreStatus?.status === 'ready');
  let booted = false;
  $effect(() => {
    if (booted) return;
    if (core.connection !== 'connected' || !coreReady) return;
    booted = true;
    void boot();
  });

  async function boot(): Promise<void> {
    if (params === null) {
      phase = 'error';
      errorMessage = '';
      return;
    }
    // store 启动与主窗口 bootstrap 的对话相关子集一致（右栏 / 侧栏 / 工作台 / 更新
    // 等与对话无关的启动项不在本窗口做）。
    chat.start();
    composerDrafts.start();
    presence.start();
    stickies.start();
    contacts.start();
    settingsStore.start();
    permissions.start();
    episodes.start();
    workdirs.start();
    environmentStore.start();
    await Promise.allSettled([
      chat.refresh(),
      contacts.refresh(),
      settingsStore.refresh(),
      permissions.refreshUnattended(),
      permissions.refreshSandbox(),
      workdirs.refresh(),
      stickies.load(),
      messageVisibility.ready(),
      composerDrafts.ready(),
    ]);
    try {
      let opened = false;
      if (params.conversationId !== null) {
        opened = await chat.main.open(params.conversationId);
        // 查询参数只作提示：打开的会话必须确实属于这个 Bot，否则回退按 botId 解析。
        const currentBotId =
          chat.main.conversation?.directBotId ?? chat.main.conversation?.bot?.id ?? null;
        if (opened && currentBotId !== params.botId) {
          chat.main.clear();
          opened = false;
        }
      }
      if (!opened) {
        const result = (await core.call('conversations.openDirect', {
          botId: params.botId,
        })) as { conversation: ConversationView };
        opened = await chat.main.open(result.conversation.id);
      }
      if (!opened) throw new Error(t('botChatWindow.loadFailed'));
      phase = 'ready';
    } catch (error) {
      phase = 'error';
      errorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  // 会话内二级浮层（与 ChatsArea 的对话 pane 覆盖层同构）：消息全屏 / 报告阅读 /
  // 委派详情 / 任务详情 / Git diff / 表格全屏——只覆盖对话区，且不依赖右栏。
  const delegationId = $derived(delegations.openDetailId);
  const taskId = $derived(tasks.openTaskId);
  const gitDiffTarget = $derived(gitDiff.target);
  const messageViewerOpen = $derived(messageViewer.open && messageViewer.current?.host === 'chats');
  const reportViewerOpen = $derived(reportViewer.open && reportViewer.current?.host === 'chats');
  const tableViewerOpen = $derived(tableViewer.open && tableViewer.current?.host === 'chats');
  const anyOverlayOpen = $derived(
    delegationId !== null ||
      taskId !== null ||
      gitDiffTarget !== null ||
      messageViewerOpen ||
      reportViewerOpen ||
      tableViewerOpen,
  );
</script>

<Tooltip.Provider delayDuration={0}>
  <div
    class="flex h-screen min-h-0 flex-col overflow-hidden bg-background"
    data-testid="bot-chat-window"
  >
    <ModeWatcher />
    {#if phase === 'ready'}
      <div class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <!-- 下层对话内容：有二级浮层时隔离为独立叠放上下文并 inert（同 ChatsArea）。 -->
        <div
          class="relative flex min-h-0 min-w-0 flex-1 {anyOverlayOpen ? 'isolate' : ''}"
          inert={anyOverlayOpen}
          aria-hidden={anyOverlayOpen ? 'true' : undefined}
        >
          <ChatView detached />
        </div>
        {#if delegationId !== null}
          <div
            class="absolute inset-0 z-10 flex min-h-0 min-w-0"
            inert={taskId !== null ||
              gitDiffTarget !== null ||
              messageViewerOpen ||
              reportViewerOpen ||
              tableViewerOpen}
            aria-hidden={taskId !== null ||
            gitDiffTarget !== null ||
            messageViewerOpen ||
            reportViewerOpen ||
            tableViewerOpen
              ? 'true'
              : undefined}
          >
            {#key delegationId}
              <DelegationDetailView {delegationId} />
            {/key}
          </div>
        {/if}
        {#if messageViewerOpen}
          <div
            class="absolute inset-0 z-[15] flex min-h-0 min-w-0"
            inert={taskId !== null || gitDiffTarget !== null || tableViewerOpen}
            aria-hidden={taskId !== null || gitDiffTarget !== null || tableViewerOpen
              ? 'true'
              : undefined}
          >
            <MessageViewer />
          </div>
        {/if}
        {#if reportViewerOpen}
          <div
            class="absolute inset-0 z-[15] flex min-h-0 min-w-0"
            inert={taskId !== null || gitDiffTarget !== null || tableViewerOpen}
            aria-hidden={taskId !== null || gitDiffTarget !== null || tableViewerOpen
              ? 'true'
              : undefined}
          >
            <ReportViewer />
          </div>
        {/if}
        {#if taskId !== null}
          <div
            class="absolute inset-0 z-20 flex min-h-0 min-w-0"
            inert={gitDiffTarget !== null || tableViewerOpen}
            aria-hidden={gitDiffTarget !== null || tableViewerOpen ? 'true' : undefined}
          >
            {#key taskId}
              <TaskRunView {taskId} />
            {/key}
          </div>
        {/if}
        {#if gitDiffTarget !== null}
          {#key gitDiffTarget.kind === 'commit' ? `${gitDiffTarget.source}:${gitDiffTarget.conversationId}:commit:${gitDiffTarget.commit}:${gitDiffTarget.path}` : `${gitDiffTarget.source}:${gitDiffTarget.conversationId}:status:${gitDiffTarget.path}:${gitDiffTarget.staged ? 'staged' : 'unstaged'}`}
            <div
              class="absolute inset-0 z-30 flex min-h-0 min-w-0"
              inert={tableViewerOpen}
              aria-hidden={tableViewerOpen ? 'true' : undefined}
            >
              <GitDiffView target={gitDiffTarget} />
            </div>
          {/key}
        {/if}
        {#if tableViewerOpen}
          <div class="absolute inset-0 z-[35] flex min-h-0 min-w-0">
            <TableViewer />
          </div>
        {/if}
      </div>
      <!-- 文件预览 / 组件运行覆盖层（同 App 根）：本窗口 sidebarLayout 宽度为 0，铺满整窗。 -->
      <FileViewer />
      <WidgetViewer />
    {:else}
      <!-- 加载 / 错误态：顶部留一条拖拽区（自绘标题栏缺位时窗口仍可拖动）。 -->
      <div class="app-drag h-16 shrink-0" aria-hidden="true"></div>
      <div
        class="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
        data-testid="bot-chat-window-state"
        data-phase={phase}
      >
        {#if phase === 'error'}
          <p class="text-sm text-foreground">{t('botChatWindow.loadFailed')}</p>
          {#if errorMessage.length > 0}
            <p class="max-w-md text-xs break-all text-muted-foreground">{errorMessage}</p>
          {/if}
        {:else}
          <p class="text-sm text-muted-foreground">{t('botChatWindow.loading')}</p>
        {/if}
      </div>
    {/if}
    <Toaster position="bottom-right" />
  </div>
</Tooltip.Provider>
