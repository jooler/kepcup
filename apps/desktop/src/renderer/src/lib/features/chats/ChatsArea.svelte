<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import type { PaneAPI } from 'paneforge';
  import * as Resizable from '$lib/components/ui/resizable';
  import ChatView from './ChatView.svelte';
  import MessageViewer from './MessageViewer.svelte';
  import { messageViewer } from './message-viewer.svelte';
  import TableViewer from './TableViewer.svelte';
  import { tableViewer } from './table-viewer.svelte';
  import ReportViewer from '$lib/features/present/ReportViewer.svelte';
  import { reportViewer } from '$lib/features/present/report-viewer.svelte';
  import { setMessageViewerHost } from './message-viewer-scope';
  import { parkChatPaneViewState, restoreChatPaneViewState } from './conversation-view-state';
  import RightPanel from '$lib/features/right-panel/RightPanel.svelte';
  import TaskRunView from '$lib/features/tasks/TaskRunView.svelte';
  import DelegationDetailView from '$lib/features/delegations/DelegationDetailView.svelte';
  import BotPairView from '$lib/features/bot-pairs/BotPairView.svelte';
  import GitDiffView from '$lib/features/git/GitDiffView.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { botPairs } from '$lib/stores/bot-pairs.svelte';
  import { gitDiff } from '$lib/stores/git-diff.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import {
    loadRightPanelSize,
    PANEL_DRAWER_WIDTH,
    resolveWidthStorage,
    saveRightPanelSize,
    WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT,
    wideRightPanelDefaultResizePercent,
  } from '$lib/features/sidebar/sidebar-layout';
  import {
    blurEditableTarget,
    ESCAPE_PRIORITY,
    registerEscapeLayer,
  } from '$lib/features/shell/escape-layers';
  import { motionMs, MOTION } from '$lib/motion';
  import { t } from '$lib/i18n';

  /**
   * 右栏（Bot 详情）在宽屏下的两种形态 + 窄屏第三种（33-narrow-layout）：
   * - 窗口够宽（对话可用宽 ≥ 舒适线，带滞回见 nextPanelDrawer）：PaneGroup 并排
   *   ——pane 常驻、宽度在 0 与默认占比之间过渡（paneforge 折叠时会等元素上
   *   flex-grow 的 transitionend）；内容只在展开时挂载，收起后等动画结束再卸载。
   * - 宽屏中窄：并排会把对话区挤到舒适宽以下，右栏 pane 收起、对话占满剩余宽度，
   *   右栏内容以固定宽覆盖抽屉浮在右侧（遮罩点击 / Esc 关闭）。抽屉与并排共用
   *   同一个宿主 div（只换 class，不换 {#if} 分支）：跨阈值拖窗口时 RightPanel
   *   不重挂载，未提交的草稿 / 下钻状态不丢；开合仍归 shell.rightPanelCollapsed，
   *   药丸 / 深链（openBotPanel / openSchedules）在两种形态下行为一致。
   * - 窄屏：单栏，右栏不常驻——Bot 详情经顶部药丸以全屏覆盖层呈现
   *   （NarrowShell 渲染，不走这里的 Resizable 分栏）。
   * 右栏的开合由聊天区顶部的 Bot 药丸接管（收起时药丸内出现「>」提示）。
   * While the project compose or the team-server picker is open the main area
   * is not any conversation: do not mount the previous conversation's right
   * panel (collapse pref unchanged).
   * 项目组不渲染右栏（WP6 §4 步骤 5）：详情与成员都在项目外壳里，右栏只服务单聊。
   */
  const rightCollapsed = $derived(
    shell.rightPanelCollapsed ||
      chat.mainAreaOccupied ||
      chat.current?.conversation.type === 'project',
  );
  const narrow = $derived(narrowLayout.narrow);
  /** 宽屏中窄：右栏改覆盖抽屉（见 sidebarLayout.panelAsDrawer）。 */
  const drawerMode = $derived(sidebarLayout.panelAsDrawer);
  /** 抽屉形态下右栏是否可见（开着）。 */
  const drawerOpen = $derived(drawerMode && !rightCollapsed);

  /**
   * 用户上次拖拽记下的右栏宽度（paneforge 的百分比）；null = 无记录。挂载时读取，
   * 重挂载（切页回来 / 宽窄切换）会重新读：有记录优先恢复记录值，无记录才回落
   * 默认宽度 min(41%, 430px)（见 sidebar-layout 的 wideRightPanelDefaultResizePercent）。
   */
  const storedRightPanelSize = loadRightPanelSize(resolveWidthStorage());

  /** 把当前右栏宽度落 localStorage；收起态（size = 0）不记。 */
  function persistRightPanelSize(): void {
    const pane = rightPane;
    if (pane === null || pane.isCollapsed()) return;
    saveRightPanelSize(resolveWidthStorage(), pane.getSize());
  }

  let rightPane = $state<PaneAPI | null>(null);
  /**
   * 内容是否挂载：展开即挂载；收起时保留到折叠动画结束再卸载，抽屉才有东西可滑出。
   * 卸载而不是常驻——收起后不再运行 RightPanel 的订阅与数据加载。
   */
  let panelPresent = $state(false);
  /** 当前 pane 实例是否已经按默认宽度摆过一次（重新挂载时 expand() 只会给 minSize）。 */
  let sizedPane: PaneAPI | null = null;
  /** 拖拽手柄时关掉过渡，宽度逐帧跟手。 */
  let resizing = $state(false);
  /** 分组在挂载后一帧才归一化初始布局，那一帧不能过渡，否则启动时两栏会滑一下。 */
  let motionReady = $state(false);

  /** 抽屉滑入 / 滑出参数；并排形态时长 0（显隐由 pane 的 flex-grow 过渡承担）。 */
  const panelFlyIn = $derived(
    drawerMode ? { x: 48, duration: motionMs(MOTION.enter) } : { x: 0, duration: 0 },
  );
  const panelFlyOut = $derived(
    drawerMode ? { x: 48, duration: motionMs(MOTION.exit) } : { x: 0, duration: 0 },
  );

  $effect(() => {
    if (!rightCollapsed) {
      panelPresent = true;
      return;
    }
    if (!panelPresent) return;
    // 折叠动作在下一帧才下发，卸载比过渡多留一帧（抽屉滑出 140ms，足够）。
    const timer = setTimeout(() => (panelPresent = false), motionMs(MOTION.enter) + 40);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const pane = rightPane;
    const collapsed = rightCollapsed;
    const drawer = drawerMode;
    if (pane === null || !motionReady) return;
    // 再等一帧：registerPane 在子组件 onMount 里登记，分组要到本批次 effect
    // 结算后才算出 layout，这里直接 resize 会拿到空布局。
    const frame = requestAnimationFrame(() => {
      // 抽屉形态：pane 恒收起（对话占满，右栏由宿主 div 浮层定位渲染）。
      if (drawer || collapsed) {
        if (!pane.isCollapsed()) pane.collapse();
        return;
      }
      if (sizedPane !== pane) {
        sizedPane = pane;
        // 群组宽 = 窗口宽 − 有效侧栏宽（与 sidebar-layout 的群组宽定义一致）。
        // untrack：只在首次摆位取一次当前值，之后窗口 / 侧栏变化不重摆（占比本身随群组缩放）。
        const groupWidth = untrack(() => narrowLayout.windowWidth - sidebarLayout.effectiveWidth);
        // 默认占比夹到右栏 pane 的 minSize 下界：超宽屏下 430px 封顶算出的占比会低于
        // 20%，不夹住 paneforge 会钳回 minSize 甚至吸附成收起（实际默认宽 = 20% 群组宽）。
        pane.resize(storedRightPanelSize ?? wideRightPanelDefaultResizePercent(groupWidth));
        return;
      }
      pane.expand();
    });
    return () => cancelAnimationFrame(frame);
  });

  /**
   * 右栏拖拽手柄：拖拽中只切过渡类（逐帧跟手），松手（dragging=false）才把当前
   * 右栏宽度落 localStorage——记录的是 paneforge 的百分比（随群组宽等比缩放，
   * 窗口尺寸变化后仍合理）。收起的 pane（size = 0）不记，抽屉形态没有手柄。
   */
  function onHandleDraggingChange(dragging: boolean): void {
    resizing = dragging;
    if (dragging) return;
    persistRightPanelSize();
  }

  /** paneforge 响应键盘调宽的键（方向键 / Home / End）；Enter 是折叠展开，不记宽度。 */
  const KEYBOARD_RESIZE_KEYS = new Set([
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'End',
    'Home',
  ]);

  /**
   * 键盘调宽（handle 聚焦后按方向键 / Home / End）不触发 onDraggingChange：
   * paneforge 在自己的 onkeydown 里同步 resize 并更新 layout；透传的 onkeydown 与
   * 内部 handler 组合执行，排一个微任务等本次键盘处理完再读新尺寸——尺寸真的变了
   * 才落存储（已在边界上按了无效方向键不把当前默认值固化成用户偏好）。
   *
   * 从收起态（collapsed 0）按方向键展开时跳过落存储：paneforge 只是把 0 吸附回
   * minSize 20%，不是用户调宽，写进去会覆盖用户原先保存的宽度。paneforge 虽提供
   * onCollapse / onExpand，但初始布局结算就会触发 onCollapse（会把默认展开的右栏
   * 误标成收起），且 Enter 折叠路径不经过 callPaneCallbacks，故不改用它同步 shell
   * 状态（键盘折叠后 shell 不同步是 paneforge 既有行为），只在持久化路径加此守卫。
   */
  function onHandleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || !KEYBOARD_RESIZE_KEYS.has(event.key)) return;
    const pane = rightPane;
    if (pane === null) return;
    const before = pane.getSize();
    const wasCollapsed = pane.isCollapsed();
    queueMicrotask(() => {
      if (wasCollapsed && !pane.isCollapsed()) return;
      if (pane.getSize() !== before) persistRightPanelSize();
    });
  }

  // 抽屉开着时 Esc 收抽屉（escape-layers 仲裁：行内编辑 / bits-ui 弹层已处理的
  // Esc 不再关抽屉；优先级对齐 BotDetailOverlay 的全屏覆盖层）。
  $effect(() => {
    if (!drawerOpen) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: (event) => {
        if (blurEditableTarget(event)) return;
        // 右栏「产物 → 报告」的报告浮层视觉上压在本层之上：并排形态下先开报告、
        // 之后窗口缩到抽屉形态时，抽屉层反而比报告层后注册——返回 false 让位给
        // 下一层的 ReportViewer，一次 Esc 只关报告，不依赖注册顺序。
        if (reportViewer.current?.host === 'panel') return false;
        shell.rightPanelCollapsed = true;
      },
    });
  });

  onMount(() => {
    // 主区重新挂载（从工作台 / 设置页回来、宽窄切换）时恢复当前会话的会话内二级视图。
    const conversationId = chat.main.conversationId;
    if (conversationId !== null) restoreChatPaneViewState(conversationId, chat.main.viewSource);
    const frame = requestAnimationFrame(() => {
      requestAnimationFrame(() => (motionReady = true));
    });
    return () => cancelAnimationFrame(frame);
  });

  const paneTransition = $derived(
    motionReady && !resizing ? 'transition-[flex-grow] duration-200 ease-out' : '',
  );

  /**
   * 会话内二级视图（委派详情 / 任务详情 / Git diff，docs/design/42、27 §3.2）：
   * 作为覆盖层压在对话内容之上。对话组件常驻底层（不再 display:none）——
   * 跟手返回手势拖动二级页时直接露出下层对话 / 委派详情，松手关闭后落点
   * 与左上角返回按钮一致（任务详情不再被当成整层会话详情直接退回列表）。
   */
  const delegationId = $derived(delegations.openDetailId);
  const pairConversationId = $derived(botPairs.openConversationId);
  const taskId = $derived(tasks.openTaskId);
  const gitDiffTarget = $derived(gitDiff.target);
  /** 全屏消息浮层只属于本主会话区域（看板卡片对话由 CardChat 渲染自己的）。 */
  const messageViewerOpen = $derived(messageViewer.open && messageViewer.current?.host === 'chats');
  /** 报告阅读浮层与消息全屏查看同为 pane 内覆盖层（只盖对话，右栏可见）。 */
  const reportViewerOpen = $derived(reportViewer.open && reportViewer.current?.host === 'chats');
  /**
   * 右栏「产物 → 报告」打开的报告文档（host 'panel'，session null）：同样只盖对话组件、
   * 不盖右栏，对话（ChatView）常驻底层，关闭浮层即恢复（不卸载重建）。
   * - 宽屏并排：进本对话 pane 的覆盖层栈（z-40，压过任务 / Git diff / 表格等二级页）；
   * - 宽屏中窄抽屉：右栏是压在对话右侧的抽屉（z-40），本区在 wide 容器挂右侧让出抽屉
   *   （`PANEL_DRAWER_WIDTH`）的覆盖层（z-[35]，压过遮罩 z-30、在抽屉之下）；
   * - 窄屏：右栏本身是全屏覆盖层（BotDetailOverlay z-40），由 BotReportsTab 在其上挂浮层。
   */
  const panelReportOpen = $derived(reportViewer.open && reportViewer.current?.host === 'panel');
  const paneReportOpen = $derived(reportViewerOpen || (panelReportOpen && !narrow && !drawerMode));
  /** 任一报告浮层开着：对话内容 inert + aria-hidden（不论是会话内还是右栏打开）。 */
  const reportOpen = $derived(reportViewerOpen || panelReportOpen);
  /** 表格全屏查看浮层（对话消息里的表格）同为 pane 内覆盖层，层级最高（可叠在任务详情 / Git diff 上）。 */
  const tableViewerOpen = $derived(tableViewer.open && tableViewer.current?.host === 'chats');
  const anyOverlayOpen = $derived(
    delegationId !== null ||
      pairConversationId !== null ||
      taskId !== null ||
      gitDiffTarget !== null ||
      messageViewerOpen ||
      reportOpen ||
      tableViewerOpen,
  );
  setMessageViewerHost('chats');

  // 离开本主区（切工作台 / 设置页 / 窄屏换 tab / 宽窄切换重挂载）：会话内二级视图（任务
  // 执行过程页 / 委派详情 / 配对会话详情 / 各类会话内浮层）按会话收进缓存、不丢弃，本组件
  // 挂载回来时恢复（docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）。切会话由
  // ChatSession 装上新视图时 park / restore；会话消失（chat.close）由 ChatSession.clear 忘掉。
  onDestroy(() => {
    const conversationId = chat.main.conversationId;
    if (conversationId !== null) parkChatPaneViewState(conversationId);
    else tasks.enterConversation(null);
  });
</script>

<!-- 中间区的三个互斥视图（对话 / 委派详情 / 任务详情，docs/design/42、27 §3.2）：
     对话组件常驻底层，二级视图以绝对定位覆盖层叠在其上（委派详情 z-10 → 任务
     详情 z-20 → Git diff z-30）并随关闭卸载；委派详情里的任务卡点击进入任务页
     时委派详情仍留在下层（返回后滚动位置与会话状态都在），离开聊天区或切会话才关闭。
     D116 修订：任务详情页不再占满除左栏外的整区——都收进中间对话 pane，
     右栏（Bot 详情）保持可见；窄屏仍是单栏全屏层。 -->
{#snippet mainViews()}
  <div class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
    <!-- 下层对话内容：有覆盖层时隔离为独立叠放上下文（内部 z-30 的头部/浮层
         不会盖住二级页）并 inert，避免焦点落到被盖住的控件。 -->
    <div
      class="relative flex min-h-0 min-w-0 flex-1 {anyOverlayOpen ? 'isolate' : ''}"
      inert={anyOverlayOpen}
      aria-hidden={anyOverlayOpen ? 'true' : undefined}
    >
      <ChatView />
    </div>
    {#if delegationId !== null}
      <div
        class="absolute inset-0 z-10 flex min-h-0 min-w-0"
        inert={taskId !== null ||
          gitDiffTarget !== null ||
          messageViewerOpen ||
          reportOpen ||
          tableViewerOpen ||
          pairConversationId !== null}
        aria-hidden={taskId !== null ||
        gitDiffTarget !== null ||
        messageViewerOpen ||
        reportOpen ||
        tableViewerOpen ||
        pairConversationId !== null
          ? 'true'
          : undefined}
      >
        {#key delegationId}
          <DelegationDetailView {delegationId} />
        {/key}
      </div>
    {/if}
    {#if pairConversationId !== null}
      <!-- Bot↔Bot 持久配对会话的只读完整历史（D157；左栏不再提供入口）。 -->
      <div
        class="absolute inset-0 z-10 flex min-h-0 min-w-0"
        inert={taskId !== null ||
          gitDiffTarget !== null ||
          messageViewerOpen ||
          reportOpen ||
          tableViewerOpen ||
          delegationId !== null}
        aria-hidden={taskId !== null ||
        gitDiffTarget !== null ||
        messageViewerOpen ||
        reportOpen ||
        tableViewerOpen ||
        delegationId !== null
          ? 'true'
          : undefined}
      >
        {#key pairConversationId}
          <BotPairView conversationId={pairConversationId} />
        {/key}
      </div>
    {/if}
    {#if messageViewerOpen}
      <!-- 全屏消息浮层（与任务详情同为会话内二级页）：只盖对话 pane，右栏
           保持可见；会话常驻下层（inert + isolate）供跟手返回露出。 -->
      <div
        class="absolute inset-0 z-[15] flex min-h-0 min-w-0"
        inert={taskId !== null || gitDiffTarget !== null || tableViewerOpen || panelReportOpen}
        aria-hidden={taskId !== null || gitDiffTarget !== null || tableViewerOpen || panelReportOpen
          ? 'true'
          : undefined}
      >
        <MessageViewer />
      </div>
    {/if}
    {#if paneReportOpen}
      <!-- 报告阅读浮层：只盖对话 pane，不盖右栏；下层对话隔离并 inert、不卸载。
           会话内报告（host 'chats'）沿用会话内二级页层级 z-15；右栏「产物 → 报告」打开
           的文档（host 'panel'）是浮在本组件上层的最新动作，压过任务 / Git diff / 表格
           （z-40），避免被下层二级页遮住。 -->
      <div
        class="absolute inset-0 flex min-h-0 min-w-0 {panelReportOpen ? 'z-40' : 'z-[15]'}"
        inert={!panelReportOpen && (taskId !== null || gitDiffTarget !== null || tableViewerOpen)}
        aria-hidden={!panelReportOpen &&
        (taskId !== null || gitDiffTarget !== null || tableViewerOpen)
          ? 'true'
          : undefined}
      >
        <ReportViewer />
      </div>
    {/if}
    {#if taskId !== null}
      <div
        class="absolute inset-0 z-20 flex min-h-0 min-w-0"
        inert={gitDiffTarget !== null || tableViewerOpen || panelReportOpen}
        aria-hidden={gitDiffTarget !== null || tableViewerOpen || panelReportOpen
          ? 'true'
          : undefined}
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
          inert={tableViewerOpen || panelReportOpen}
          aria-hidden={tableViewerOpen || panelReportOpen ? 'true' : undefined}
        >
          <GitDiffView target={gitDiffTarget} />
        </div>
      {/key}
    {/if}
    {#if tableViewerOpen}
      <!-- 表格全屏查看浮层：与消息全屏 / 报告阅读同为对话 pane 内覆盖层，只盖对话
           组件、不盖左栏与右栏；层级最高，可从任务详情等二级页里打开（z-[35]）。 -->
      <div
        class="absolute inset-0 z-[35] flex min-h-0 min-w-0"
        inert={panelReportOpen}
        aria-hidden={panelReportOpen ? 'true' : undefined}
      >
        <TableViewer />
      </div>
    {/if}
  </div>
{/snippet}

{#if narrow}
  <!-- 窄屏（33-narrow-layout）：单栏，视图互斥占满；Bot 详情走全屏覆盖层。 -->
  <div class="relative flex min-h-0 min-w-0 flex-1">
    {@render mainViews()}
  </div>
{:else}
  <!-- 宽屏：relative 定位上下文供抽屉（absolute）与遮罩取位。 -->
  <div class="relative flex min-h-0 min-w-0 flex-1">
    <Resizable.PaneGroup direction="horizontal" class="min-h-0 flex-1">
      <!-- 抽屉开着时对话区在遮罩（z-30）之下：inert 挡住焦点与点击落到被盖住的控件。 -->
      <Resizable.Pane defaultSize={65} minSize={40} class={paneTransition}>
        <div class="flex h-full min-h-0 flex-col" inert={drawerOpen}>
          {@render mainViews()}
        </div>
      </Resizable.Pane>
      {#if !rightCollapsed && !drawerMode}
        <!-- 分割线即右栏 border-l（1px）；hover / 拖拽时 Handle 组件内的高亮
             分隔线条会盖住它并亮出指示胶囊与提示气泡。拖拽中关掉 flex-grow
             过渡才能跟手。抽屉形态没有并排分割线：手柄只在并排形态渲染。 -->
        <Resizable.Handle
          label={t('chats.resizeHandleDrag')}
          onDraggingChange={onHandleDraggingChange}
          onkeydown={onHandleKeydown}
        />
      {/if}
      <!-- 收起态 defaultSize 0：挂载即闭合，展开时 resize 到记录值 / 默认宽度才有动画；
           抽屉形态下 pane 恒收起（对话占满），右栏由宿主 div 浮层渲染。 -->
      <Resizable.Pane
        bind:this={rightPane}
        defaultSize={0}
        minSize={WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT}
        collapsible
        collapsedSize={0}
        class={paneTransition}
      >
        {#if panelPresent}
          <!-- 收起时宽度为 0，内容留到折叠动画结束；inert 防止焦点落到不可见控件上。
               抽屉形态：同一宿主 div 只换 class（absolute 贴右、固定宽、投影），
               深链「打开后切到任务详情」也不丢 RightPanel 内的未提交草稿。
               border-l 由 RightPanel 自身的 aside 提供（非覆盖层形态），这里不重复。 -->
          <div
            class="h-full min-h-0 bg-background {drawerMode
              ? 'absolute inset-y-0 right-0 z-40 shadow-2xl'
              : ''}"
            style:width={drawerMode ? `${PANEL_DRAWER_WIDTH}px` : undefined}
            inert={rightCollapsed}
            in:fly={panelFlyIn}
            out:fly={panelFlyOut}
          >
            <RightPanel />
          </div>
        {/if}
      </Resizable.Pane>
    </Resizable.PaneGroup>
    {#if drawerOpen}
      <!-- 背板遮罩：点击关闭（Esc 走 escape-layers，见上方 effect）。DOM 在
           PaneGroup 之后：与主区内的浮层同 z-30 时后者先出现、遮罩盖住它们。
           抽屉本体 z-40，压在遮罩之上（右侧 360px 不受遮罩影响）。 -->
      <button
        type="button"
        class="absolute inset-0 z-30 bg-black/30"
        onclick={() => (shell.rightPanelCollapsed = true)}
        transition:fade={{ duration: motionMs(MOTION.enter) }}
        aria-label={t('shell.rightPanelHide')}
      ></button>
    {/if}
    {#if drawerMode && panelReportOpen}
      <!-- 抽屉形态右栏（z-40）压在对话右侧：报告只盖对话区域，右边界让出抽屉宽度，
           压过遮罩（z-30）、在抽屉之下（z-[35]）。对话组件仍常驻底层（mainViews 已 inert）。 -->
      <div
        class="absolute inset-y-0 left-0 z-[35] flex min-h-0 min-w-0 flex-col bg-background"
        style:right={drawerOpen ? `${PANEL_DRAWER_WIDTH}px` : '0px'}
        data-testid="report-panel-drawer-overlay"
      >
        <ReportViewer />
      </div>
    {/if}
  </div>
{/if}
