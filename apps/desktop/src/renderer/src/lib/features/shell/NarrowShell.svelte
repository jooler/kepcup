<script lang="ts">
  import { chat } from '$lib/stores/chat.svelte';
  import { botPairs } from '$lib/stores/bot-pairs.svelte';
  import { releaseFocusBeforeHide } from '$lib/focus-release';
  import * as Sidebar from '$lib/components/ui/sidebar';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import AppSidebar from '$lib/features/sidebar/AppSidebar.svelte';
  import ChatsArea from '$lib/features/chats/ChatsArea.svelte';
  import NarrowTabBar from './NarrowTabBar.svelte';
  import NarrowContactsPage from './NarrowContactsPage.svelte';
  import NarrowExtensionsPage from './NarrowExtensionsPage.svelte';
  import NarrowMePage from './NarrowMePage.svelte';
  import { fly } from 'svelte/transition';
  import { motionMs, MOTION } from '$lib/motion';
  import { swipeAwareFlyOut } from '$lib/features/web-shell/layer-transition';
  import { narrowLayout, bindNarrowTeamMode } from './narrow-layout.svelte';
  import { resolveNarrowTab, showNarrowTabBar } from './narrow-layout';
  import { bindNarrowRouting } from './narrow-routing.svelte';
  import { teamContext } from '$lib/features/team/team-context.svelte';

  /**
   * 窄屏外壳（33-narrow-layout，未来移动端的导航参考）：单栏一屏一页——底部
   * 全局 tab（对话 / 通讯录 / 扩展 / 我）为第一层；「对话」tab 内是两层（列表
   * → 会话详情），详情层隐藏 tab 栏、左上角返回（ChatView）；会话详情顶部药丸
   * 打开 Bot 详情覆盖层（宽屏右栏的 RightPanel 内容）。
   *
   * 页面复用：列表 = 宽屏左栏 AppSidebar（--sidebar-width 覆盖为全宽）、详情 =
   * ChatsArea、通讯录 / 我 = 设置弹框对应分区、扩展 = 扩展中心分组主体。
   * 全屏层（Bot 详情覆盖层 BotDetailOverlay、设置全屏页 NarrowSettings、搜索层
   * GlobalSearchDialog）都挂在 App 根、不在本组件内：App 把本组件所在容器置 inert，
   * 层开着时底层不可聚焦（Tab 不会跑到被盖住的按钮上）。
   *
   * Tooltip.Provider 在宽屏由 Sidebar.Provider 提供（sidebar-provider.svelte），
   * 窄屏不渲染它——消息行等处的 Tooltip.Root 需要这里补一个，否则取上下文
   * 直接抛错（Context "Tooltip.Provider" not found）。
   */
  // The project compose (chat.composingProject) and the team-server picker
  // (chat.teamBotCreate) occupy the detail layer like an open conversation: on
  // the list page currentId is null, so looking at currentId alone would make
  // the "new project" / "new server Bot" click do nothing.
  // 团队服务器模式：底部「扩展」tab 隐藏（用户端没有配置扩展的能力），且窄屏
  // tab 选择 / 深链不能落到「扩展」。先同步绑定判定（NarrowShell 挂载即生效），
  // 再在 effect 里把已选中的「扩展」tab 回落到合法 tab（进入团队模式前选中，或
  // 首次探测 / 登录后动态进入团队模式）。
  bindNarrowTeamMode(() => teamContext.endpointIsTeam);
  const teamMode = $derived(teamContext.endpointIsTeam);
  const currentTab = $derived(resolveNarrowTab(narrowLayout.tab, teamMode));
  $effect(() => {
    if (teamMode && narrowLayout.tab === 'extensions') narrowLayout.selectTab('chats');
  });

  const showDetail = $derived(
    chat.currentId !== null || chat.mainAreaOccupied || botPairs.openConversationId !== null,
  );
  const showTabBar = $derived(showNarrowTabBar(currentTab, showDetail, narrowLayout.botDetailOpen));

  // 详情层打开时列表层会 inert + aria-hidden：在 DOM 更新前先把焦点从列表里移走，
  // 否则 Chromium 报 "Blocked aria-hidden ... descendant retained focus"。
  let listLayer = $state<HTMLDivElement | null>(null);
  let detailWasShown = false;
  $effect.pre(() => {
    const shown = showDetail;
    if (shown && !detailWasShown) releaseFocusBeforeHide(listLayer);
    detailWasShown = shown;
  });

  // 会话变化 → 对话 tab。扩展中心深链 → 扩展 tab 由 shell.openExtensionCenter 直接
  // selectTab（narrow-routing.svelte.ts 的头注释）。依赖细节与回归见该模块。
  bindNarrowRouting({
    currentChat: () => chat.current,
    layout: narrowLayout,
  });
</script>

<Tooltip.Provider delayDuration={0}>
  <div class="relative flex min-h-0 min-w-0 flex-1 flex-col" data-testid="narrow-shell">
    {#if currentTab === 'chats'}
      <!-- 对话 tab：列表层常驻在详情层之下（跟手返回要露出真实的列表与底部 tab 栏）。
           详情打开时列表层仍留在 DOM（滚动位置与订阅不丢），但 inert + 隐藏于辅助技术；
           详情层绝对铺满并铺不透明背景（macOS 毛玻璃只保留在列表页侧栏）。 -->
      <div
        class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-sidebar"
        data-testid="narrow-chats-stack"
      >
        <div
          class="absolute inset-0 isolate flex min-h-0 min-w-0 flex-col"
          data-testid="narrow-list-layer"
          bind:this={listLayer}
          inert={showDetail}
          aria-hidden={showDetail ? 'true' : undefined}
        >
          <!-- 会话列表：复用宽屏左栏组件，宽度变量覆盖为全宽（图标模式不适用）；
               iPad 单栏宽屏按 max-w-3xl 居中，避免列表行被拉满整屏。 -->
          <div class="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
            <Sidebar.Provider style="--sidebar-width: 100%" class="min-h-0 flex-1">
              <AppSidebar />
            </Sidebar.Provider>
          </div>
          <!-- tab 栏挂在列表页内部：详情滑出时底部 tab 随列表一起露出。 -->
          <NarrowTabBar />
        </div>
        {#if showDetail}
          <div
            class="absolute inset-0 z-10 flex min-h-0 min-w-0 flex-1 flex-col bg-background"
            data-testid="narrow-detail-layer"
            in:fly={{ x: 48, duration: motionMs(MOTION.enter) }}
            out:swipeAwareFlyOut={{ x: 48, duration: motionMs(MOTION.exit) }}
          >
            <!-- iPad 宽屏：对话区按舒适阅读列宽居中（顶栏药丸与底部输入坞随之居中）。 -->
            <div class="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
              <ChatsArea />
            </div>
          </div>
        {/if}
      </div>
    {:else}
      {#if currentTab === 'contacts'}
        <NarrowContactsPage />
      {:else if currentTab === 'extensions'}
        <NarrowExtensionsPage />
      {:else}
        <NarrowMePage />
      {/if}

      {#if showTabBar}
        <NarrowTabBar />
      {/if}
    {/if}
  </div>
</Tooltip.Provider>
