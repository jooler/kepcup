<script lang="ts">
  import { untrack } from 'svelte';
  import { Toaster } from 'svelte-sonner';
  import { ModeWatcher, mode, userPrefersMode } from 'mode-watcher';
  import { core } from '$lib/rpc/client.svelte';
  import { connections, serverHashOf } from '$lib/rpc/connections.svelte';
  import { teamSettings } from '$lib/features/team/team-settings.svelte';
  import { avatarRuntime } from '$lib/features/team/avatar-runtime.svelte';
  import { profilePush } from '$lib/features/team/profile-push.svelte';
  import { friends } from '$lib/features/team/friends.svelte';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { submissionAutoSubmitter } from '$lib/features/extension-center/submission-auto-submitter.svelte';
  import { preloadContactGroups } from '$lib/features/contacts/contacts-preload';
  import { memberProfiles } from '$lib/features/team/member-profiles.svelte';
  import ProfilePushDialog from '$lib/features/team/ProfilePushDialog.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { environmentStore } from '$lib/stores/environment.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { episodes } from '$lib/stores/episodes.svelte';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import { updateStore } from '$lib/stores/update.svelte';
  import { appNotices } from '$lib/stores/app-notices.svelte';
  import { taskQuotaNotices } from '$lib/stores/task-quota-notices.svelte';
  import TaskQuotaNoticeStack from '$lib/features/tasks/TaskQuotaNoticeStack.svelte';
  import { onboarding } from '$lib/stores/onboarding.svelte';
  import { runStartupPluginRefresh } from '$lib/features/plugins/plugins-startup';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import { i18n, t } from '$lib/i18n';
  import { shell } from '$lib/stores/shell.svelte';
  import AppSidebar from '$lib/features/sidebar/AppSidebar.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { sidebarSections } from '$lib/features/sidebar/sidebar-sections.svelte';
  import { sidebarHidden } from '$lib/features/sidebar/sidebar-hidden.svelte';
  import LockedPage from '$lib/features/shell/LockedPage.svelte';
  import CoreErrorPage from '$lib/features/shell/CoreErrorPage.svelte';
  import UpdateProgressCard from '$lib/features/sidebar/UpdateProgressCard.svelte';
  import { resolveUpdateAvailability } from '$lib/features/update/external-update';
  import NarrowShell from '$lib/features/shell/NarrowShell.svelte';
  import BotDetailOverlay from '$lib/features/shell/BotDetailOverlay.svelte';
  import NarrowSettings from '$lib/features/settings/NarrowSettings.svelte';
  import GlobalSearchDialog from '$lib/features/search/GlobalSearchDialog.svelte';
  import MissingSkillDialog from '$lib/features/right-panel/MissingSkillDialog.svelte';
  import RemotePairDialog from '$lib/features/remote/RemotePairDialog.svelte';
  import ClientNameDialog from '$lib/features/collab/ClientNameDialog.svelte';
  import WorkbenchNudge from '$lib/features/workbench/WorkbenchNudge.svelte';
  import ShareRecoveryPanel from '$lib/features/share/ShareRecoveryPanel.svelte';
  import FileViewer from '$lib/features/files/FileViewer.svelte';
  import WidgetViewer from '$lib/features/widgets/WidgetViewer.svelte';
  import SidebarDialogs from '$lib/features/sidebar/SidebarDialogs.svelte';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { loadLastMainView } from '$lib/features/shell/last-main-view-persist';
  import ChatsArea from '$lib/features/chats/ChatsArea.svelte';
  import ConnectImView from '$lib/features/connect-im/ConnectImView.svelte';
  import WorkbenchView from '$lib/features/workbench/WorkbenchView.svelte';
  import { composerDrafts } from '$lib/features/chats/composer-drafts.svelte';
  import { messageVisibility } from '$lib/stores/message-visibility.svelte';
  import { presence } from '$lib/features/collab/presence.svelte';
  import { stickies } from '$lib/features/chats/stickies.svelte';
  import SettingsPage from '$lib/features/settings/SettingsPage.svelte';
  import PlaceholderPage from '$lib/features/shell/PlaceholderPage.svelte';
  import CoreStatusBar from '$lib/features/shell/CoreStatusBar.svelte';
  import TopBanners from '$lib/features/shell/TopBanners.svelte';
  import SandboxSetupPrompt from '$lib/features/settings/SandboxSetupPrompt.svelte';
  import SandboxWizard from '$lib/features/settings/SandboxWizard.svelte';
  import OnboardingWizard from '$lib/features/onboarding/OnboardingWizard.svelte';
  import { mountWindowDragBand } from '$lib/features/shell/window-drag-band';
  import { syncThemeColorMeta } from '$lib/features/shell/theme-color';
  import { mountImeEnterGuard } from '$lib/features/shell/ime-enter-guard';
  import WebShellGate from '$lib/features/web-shell/WebShellGate.svelte';
  import { ENDPOINT_KIND } from '$lib/features/web-shell/endpoint';
  import {
    hasOpenModal,
    isSearchShortcut,
    resolveSearchShortcut,
  } from '$lib/features/shell/global-shortcuts';
  import * as Sidebar from '$lib/components/ui/sidebar';

  // 全局弹层拖拽带：任何全屏浮层打开时窗口仍可从顶部拖动（模块头注释）。
  // 只服务桌面窗口；移动 web / 原生壳没有窗口拖拽，跳过挂载。
  $effect(() => {
    if (ENDPOINT_KIND === 'remote') return;
    return mountWindowDragBand();
  });

  // 移动端（web 构建 / 原生壳）：<meta name="theme-color"> 跟随实际明暗主题，
  // 避免状态栏 / 浏览器顶栏 / iOS 26 滚动边缘按固定黑色渲染出暗色渐变；
  // data-kepcup-theme 向原生壳上报「主题偏好」（light / dark / system），原生只按
  // 偏好决定是否强制外观——跟随系统时必须交还系统，否则 overrideUserInterfaceStyle
  // 会反过来影响网页 prefers-color-scheme，导致切回「跟随系统」后卡在旧主题
  // （见 features/shell/theme-color.ts 与 apps/mobile 的 SceneDelegate.swift）。
  $effect(() => {
    if (ENDPOINT_KIND !== 'remote') return;
    document.documentElement.dataset.kepcupTheme = userPrefersMode.current;
    syncThemeColorMeta(mode.current === 'dark' ? 'dark' : 'light');
  });

  // IME 回车守卫：拼音等输入法在候选浮窗里按 Enter 是选词确认，不是业务确认；
  // 全局捕获阶段截停，避免各输入框的 `key === 'Enter'` 确认逻辑误触发（模块头注释）。
  $effect(() => mountImeEnterGuard());

  let remotePair = $state<RemotePairDialog | null>(null);
  let started = false;
  $effect(() => {
    if (started) return;
    started = true;
    void core.start();
    // T7 融合视图：多来源连接注册表（web 端点 / 未配置团队服务器时休眠）。
    connections.start();
    // T10 分身运行时（桌面端点才注册；web / 未连接休眠——零事件订阅）。
    avatarRuntime.start();
    teamSettings.start();
    // 画像上行（T7）：真·上线边沿自动同步（首次弹确认清单、之后静默差额上行）。
    profilePush.start();
    // 好友层（62.04 D129v2）：通讯录好友栏的数据源（个人版 / 未连接休眠）。
    friends.start();
    // 通讯录「真人联系人」与「好友请求」启动即预载（仅桌面端点；员工 / 项目组由
    // 下方 bootstrap 的 contacts.refresh 拉取）：tab 计数一进来就是正确值。
    // 启动时未登录会落到 unauthenticated，登录后由下方 connectIm 就绪 effect 补齐。
    if (ENDPOINT_KIND === 'desktop') void preloadContactGroups();
    // 成员私有备注 / 成员资料（2026-11 dm 右栏）：连接后预拉，左栏别名 /
    // 替代头像先读本地缓存再以服务端结果覆盖。
    memberProfiles.start();
    updateStore.start();
    appNotices.start();
    taskQuotaNotices.start();
    // 通知点击 → 打开对应对话（主进程经 ipc 转发）。
    window.kepcup.onNavigateConversation((conversationId) => {
      void chat.select(conversationId);
    });
    // D96: 托盘「连接手机…」→ 打开窗口后弹出配对二维码小窗（设置 remote 分区的
    // 按钮走 RemoteSection 自己的入口，同一个小窗实例）。
    window.kepcup.onOpenRemotePairing(() => {
      remotePair?.show();
    });
    // 独立对话窗口里的设置深链（「去设置」等）由主进程转来，主窗口在这里打开对应
    // 分区 / 锚点（对话窗口不渲染设置页）。
    window.kepcup.onOpenSettings((payload) => {
      if (payload.section === 'extension-center') {
        shell.openExtensionCenter('installed', payload.anchor ?? undefined);
        return;
      }
      shell.openSettings(
        (payload.section ?? undefined) as Parameters<typeof shell.openSettings>[0],
        payload.anchor ?? undefined,
      );
    });
  });

  // 团队来源停用 / 移除：当前正打开该来源的会话时退出到列表层，不留下仍可
  // 交互的团队视图（停用后所有团队 UI 与连接一起收口）。
  $effect(() => {
    if (!connections.ready) return;
    const ref = chat.currentRef;
    if (ref === null || serverHashOf(ref.source) === null) return;
    if (connections.sources().includes(ref.source)) return;
    untrack(() => chat.leaveCurrent());
  });

  // 窄屏宽度监听：svelte:window bind:innerWidth 随窗口拉伸即时回填（拖拽中
  // 逐帧触发），narrow 抽值带滞回（640 进入 / 680 退出，narrow-layout.ts）切换
  // 宽/窄布局形态（narrow-layout.svelte.ts）。
  //
  // 宽 / 窄切换时：设置类浮层状态统一复位（宽屏设置页与窄屏 NarrowSettings 是两套
  // 互不相通的状态，shell.resetForLayoutChange）；窄屏拉回宽屏时，窄屏「返回列表」
  // （chat.leaveCurrent）留下的空选中恢复到上次查看的会话（宽屏没有「列表层」，右侧聊天区
  // 不该是空的）。Bot 详情覆盖层由 BotDetailOverlay 按「是否仍需要覆盖层」自行收放。
  // 首次运行只记录形态，不当作切换（启动恢复归 bootstrap）。
  let previousNarrow: boolean | null = null;
  $effect(() => {
    const narrow = narrowLayout.narrow;
    const previous = previousNarrow;
    previousNarrow = narrow;
    if (previous === null || previous === narrow) return;
    untrack(() => {
      shell.resetForLayoutChange();
      // 主区被新建项目组 / 多服务器 Bot 选择页占用时不恢复上次会话：会把用户
      // 正在操作的主区静默替换掉（选择页在窄屏由 detail 层承载，拉宽时仍应保留）。
      if (previous && !narrow && coreReady && chat.currentId === null && !chat.mainAreaOccupied) {
        void chat.restoreLast();
      }
    });
  });

  const coreReady = $derived(core.coreStatus?.status === 'ready');

  // 模型额度耗尽排队通知独立堆叠（TaskQuotaNoticeStack）的实测高度：给通用 Toaster
  // 让出位置，避免同处右下角 / 窄屏顶部居中时重叠。无通知时按 0（堆叠卸载后的
  // 残留测量值不会把 Toaster 顶开）。
  let quotaNoticeStackHeight = $state(0);
  const toasterOffset = $derived.by(() => {
    const measured = taskQuotaNotices.notices.length > 0 ? quotaNoticeStackHeight : 0;
    if (measured <= 0) return undefined;
    // 堆叠宽屏贴右下角（bottom 16px），窄屏顶部居中（top 12px）；留 12px 间隙。
    const edge = (narrowLayout.narrow ? 12 : 16) + measured + 12;
    return narrowLayout.narrow ? { top: `${edge}px` } : { bottom: `${edge}px` };
  });

  // 窄屏全屏层（Bot 详情覆盖层 / 设置页 / 搜索层）开着时，其下的主布局不可聚焦（inert）：
  // 这些自绘 fixed 层没有 bits-ui 弹框的焦点约束，Tab 会跑到被盖住的按钮上。层本身挂在
  // 主布局容器之外（下面的兄弟节点），不受 inert 影响。宽屏的搜索弹框是 bits-ui 模态，自带约束。
  const layerCoversMain = $derived(
    narrowLayout.botDetailOpen ||
      shell.narrowSettingsOpen ||
      (narrowLayout.narrow && shell.searchOpen),
  );

  // Cmd/Ctrl+K 打开全局搜索：挂在这里而不是 AppSidebar——窄屏的会话详情 / 其它 tab 里
  // AppSidebar 并未挂载。先判定能不能开（global-shortcuts.ts：核心未就绪、设置页 /
  // 向导 / 已有任何模态时不叠层），能开才 preventDefault；否则不吞事件。
  function onGlobalKeydown(event: KeyboardEvent): void {
    if (!isSearchShortcut(event)) return;
    const action = resolveSearchShortcut({
      coreReady,
      searchOpen: shell.searchOpen,
      onboardingOpen: onboarding.open,
      settingsOpen: shell.settingsOpen,
      narrowSettingsOpen: shell.narrowSettingsOpen,
      modalOpen: hasOpenModal(document),
    });
    if (action !== 'open') return;
    event.preventDefault();
    shell.openSearch();
  }

  // macOS 毛玻璃材质跟随应用主题（preload setNativeThemeSource → 主进程
  // nativeTheme.themeSource）：应用内选了亮/暗时侧栏的原生模糊同步换挡，
  // 「跟随系统」则透传 system，不产生自反馈。
  $effect(() => {
    void window.kepcup.setNativeThemeSource(userPrefersMode.current);
  });

  // Connect 登录 / 切换账号 / 同步后，把此前「未登录」或未拉取的通讯录分组补齐（只对
  // idle / unauthenticated 发请求，已就绪 / 加载中 / 失败的分支是 no-op）。
  $effect(() => {
    if (ENDPOINT_KIND !== 'desktop') return;
    if (connectIm.status !== 'ready') return;
    const revision = connectIm.syncRevision;
    void revision;
    void untrack(() => preloadContactGroups());
  });

  // 插件投稿自动提交：登录完成后，之前被「未登录」挡住的待投稿条目重新计 5 秒再试。
  $effect(() => {
    if (ENDPOINT_KIND !== 'desktop') return;
    if (connectIm.status !== 'ready') return;
    const revision = connectIm.syncRevision;
    void revision;
    untrack(() => submissionAutoSubmitter.retryBlocked());
  });

  // Load app data once the core reports ready (and after reconnects).
  let loaded = $state(false);
  $effect(() => {
    if (!coreReady || loaded) return;
    loaded = true;
    chat.start();
    // 输入框草稿缓存的事件接线（conversation.deleted → 丢弃该会话的缓存条目）。
    composerDrafts.start();
    // 多客户端在线状态（D119）：事件订阅 + 心跳；具体会话由 Composer 上报。
    presence.start();
    // 便签：事件接线（conversation.deleted → 修剪本地缓存）+ 恢复已钉便签。
    stickies.start();
    contacts.start();
    settingsStore.start();
    permissions.start();
    // 协作回合（暂停卡的 episode.updated 事件接线）。
    episodes.start();
    workdirs.start();
    environmentStore.start();
    // 插件投稿：本地预审通过 5 秒倒计时自动提交（全局调度，不依赖「我的插件」页是否
    // 打开；启动时扫一遍仍是 passed 的草稿重新计时）。仅桌面端有 Connect 插件投稿 API。
    if (ENDPOINT_KIND === 'desktop') void submissionAutoSubmitter.start();
    void bootstrap();
  });

  /**
   * 初始加载 + 启动恢复：优先回到上次查看的会话（私聊或项目组，localStorage
   * 记忆，见 last-conversation-persist）；没有记忆/记忆失效则按最近消息挑
   * （从没聊过则打开第一个 Bot，初始化向导创建的即第一个）；一个 Bot 都
   * 没有（跳过了向导）时停在空态、右栏默认收起、左栏「+」面板自动下拉
   * 展开引导新建。主内容区在 shell 初始化时直接按上次落点载入（工作台 /
   * 对话）；落在工作台时会话仍在后台恢复，但主区不切回对话，不会先闪一下上一会话。
   */
  async function bootstrap(): Promise<void> {
    // 主区落点已在 shell 初始化时读回；这里先记下，避免 restoreLast 的 select 覆盖记忆。
    const lastView = loadLastMainView(globalThis.localStorage ?? null);

    await Promise.all([
      chat.refresh(),
      contacts.refresh(),
      settingsStore.refresh(),
      permissions.refreshSandbox(),
      workdirs.refresh(),
      stickies.load(),
      // 渲染层持久化 store 的启动载入（IndexedDB）：消息隐藏覆盖与草稿快照要
      // 在恢复会话 / 渲染消息列表之前就位，否则已隐藏消息会先闪现、草稿会被
      // 空快照盖掉。
      messageVisibility.ready(),
      composerDrafts.ready(),
      // 左栏分组（main.db sidebar_sections / conversation_sidebar）；升级时把旧
      // localStorage 分组一次性导入。
      sidebarSections.start(),
      // 左栏「从对话列表移除」的隐藏键（Connect / team-server 条目，IndexedDB）：
      // 载入完再渲染左栏，已移除的条目不先闪现。
      sidebarHidden.ready(),
    ]);
    // 工作台入口关掉时退回对话，并修正记忆，避免下次再冒出来。
    const workbenchUsable =
      lastView === 'workbench' && settingsStore.settings?.workbenchEnabled === true;
    if (!workbenchUsable) shell.showChats();

    // 落在工作台时会话仍后台装好，但不把主区拉回对话。
    const restored = await chat.restoreLast({ keepMainView: workbenchUsable });
    // 没有对话/Bot 可恢复（如跳过向导的首次启动）时不进工作台，留给空态引导。
    if (workbenchUsable && restored === 'empty') shell.showChats();
    if (restored === 'empty' && !onboarding.open) {
      // 名单复核：极端负载下 contacts.refresh 可能在第一个 Bot 创建前就返回
      // 过空名单（store 是旧的），restoreLast 因此误判 'empty'。拉起全屏引导
      // 面板前对 DB 再核一次（核不动=连接异常，同样不开），避免把刚建好
      // Bot 的用户挡在 backdrop 之后。
      let emptyConfirmed: boolean;
      try {
        const fresh = (await core.call('bots.list')) as { bots: Array<{ id: string }> };
        emptyConfirmed = fresh.bots.length === 0;
      } catch {
        emptyConfirmed = false;
      }
      if (emptyConfirmed) {
        // 跳过了初始化向导且没有 Bot：空态保持干净——右栏保持默认收起，
        //「+」面板下拉展开引导新建。
        shell.rightPanelCollapsed = true;
        shell.autoOpenStartPanel = true;
      }
    }
    // 启动完成（会话恢复 / 首启向导判定）后，在后台刷新插件目录并检查更新：每次
    // 启动只执行一次，不阻塞首屏；离线 / 服务端不支持等失败静默记日志，不弹 toast。
    runStartupPluginRefresh();
  }

  // P13 任务 4: the first-run wizard opens once, when the persisted onboarding
  // state says not completed and the platform allows it (e2e seam can hide it;
  // packaged builds always allow). Late settings loads are covered: the flag
  // flips only after settingsStore.settings arrives.
  // Keep core's copy of the UI language in sync: prompts, butler copy, and
  // onboarding/interview copy are generated in core and must follow the UI.
  $effect(() => {
    const settings = settingsStore.settings;
    if (settings === null) return;
    const language = i18n.locale === 'en-US' ? 'en-US' : 'zh-CN';
    if (settings.appLanguage === language) return;
    void settingsStore.update({ appLanguage: language }).catch(() => undefined);
  });

  let onboardingChecked = false;
  $effect(() => {
    if (onboardingChecked) return;
    if (!coreReady || settingsStore.settings === null) return;
    if (core.platform === null) return;
    // 团队端点（web / 手机壳）：成员由管理员邀请进入已配置好的服务器，模型 /
    // Bot / 工作路径全部在管理台配置；首启向导是「本机 KepCup」的引导，不该出现
    // 在团队成员面前（也会暴露本机数据目录等无关文案）。桌面融合视图不走这里
    // （ENDPOINT_KIND === 'desktop'，本机 onboarding 仍按原逻辑）。
    if (ENDPOINT_KIND === 'remote' && teamContext.endpointIsTeam) {
      onboardingChecked = true;
      return;
    }
    onboardingChecked = true;
    // 团队成员的完成标记落本地（settings.update 对成员是 admin plane，见
    // OnboardingWizard.finish）；本地已跳过就不再弹。桌面 / 个人版的标记在
    // settings 里，不走这条。
    const localCompleted =
      teamContext.endpointIsTeam &&
      globalThis.localStorage?.getItem('kepcup.onboarding.completed') === '1';
    if (
      core.platform.onboardingVisible &&
      settingsStore.settings.onboarding.completed === false &&
      !localCompleted
    ) {
      // 引导接管首启：不自动展开「+」面板（向导本身会创建第一个 Bot）。
      shell.autoOpenStartPanel = false;
      onboarding.show();
    }
  });
</script>

{#snippet kepCupApp()}
  <ModeWatcher />
  <!-- 顶层高度收敛到视口并裁剪溢出：各页面自己有滚动区，内容再宽/再高也不能把
       document 撑出全局滚动条（含横向）。 -->
  <div class="flex h-screen min-h-0 flex-col overflow-hidden" data-testid="app-shell">
    <div class="flex min-h-0 min-w-0 flex-1" inert={layerCoversMain}>
      {#if core.connection === 'failed'}
        <CoreErrorPage />
      {:else if narrowLayout.narrow}
        <!-- 窄屏（33-narrow-layout）：手机式单栏 + 底部全局 tab；核心状态页全屏
           呈现（包 main 以铺不透明背景，macOS 毛玻璃下同宽屏）。 -->
        <main class="flex min-h-0 min-w-0 flex-1 flex-col">
          {#if core.coreStatus?.status === 'locked'}
            <LockedPage reason={core.coreStatus.reason} />
          {:else if core.coreStatus?.status === 'error'}
            <!-- 启动失败（迁移拒绝、钥匙串错误等）：reason 是 core 已本地化的
                 可读原因，必须展示——否则打包版只剩「启动中…」永远转圈。 -->
            <CoreErrorPage
              reason={core.coreStatus.reason}
              hint={t('shell.coreErrorHint')}
              testid="core-status-error"
            />
          {:else if !coreReady}
            <PlaceholderPage title={t('shell.coreStarting')} message="" testid="core-starting" />
          {:else}
            <NarrowShell />
          {/if}
        </main>
      {:else}
        <!-- 左栏宽度可拖拽调节：动态 --sidebar-width 经 style 覆盖套件默认值
           （provider 的 style 拼在默认声明之后，后写胜出）。 -->
        <Sidebar.Provider style={sidebarLayout.widthStyle}>
          <AppSidebar />
          <main class="flex min-h-0 min-w-0 flex-1 flex-col">
            {#if core.coreStatus?.status === 'locked'}
              <LockedPage reason={core.coreStatus.reason} />
            {:else if core.coreStatus?.status === 'error'}
              <CoreErrorPage
                reason={core.coreStatus.reason}
                hint={t('shell.coreErrorHint')}
                testid="core-status-error"
              />
            {:else if !coreReady}
              <PlaceholderPage title={t('shell.coreStarting')} message="" testid="core-starting" />
            {:else}
              <!-- 宽屏主区三选一：设置页打开时接管主区（左栏同时变成分类列表）；
                 工作台开着时对话区卸载；草稿在 composerDrafts 里，回到对话
                 （chat.select）后重新水合。 -->
              {#if shell.settingsOpen}
                <SettingsPage />
              {:else if shell.imOpen}
                <ConnectImView />
              {:else if shell.mainView === 'workbench'}
                <WorkbenchView />
              {:else}
                <ChatsArea />
              {/if}
            {/if}
          </main>
        </Sidebar.Provider>
      {/if}
    </div>

    <!-- 状态栏是开发/e2e 专用（连通性 ping 与 Node 版本），打包产物经 DCE 剔除。 -->
    {#if __KEPCUP_TEST_HOOKS__}
      <CoreStatusBar />
    {/if}

    <!-- 全局顶部浮层通知（重连 / 无模型）：固定定位、不占布局高度，
       挂在主布局之后压过各栏顶部的窗口拖拽矩形；z-40 仍低于全屏浮层（z-50）。 -->
    <TopBanners />

    <!-- Bot 文件卡片的放大查看层（占满中部 + 右栏，左栏保持可交互）。 -->
    <FileViewer />

    <!-- 组件海报点击后的运行覆盖层（几何同 FileViewer）：真正运行组件的地方。 -->
    <WidgetViewer />

    <!-- 全屏层与全局弹框挂在 App 根（不依赖侧栏 / 外壳是否挂载，宽窄切换也不丢状态）：
       Bot 详情覆盖层（z-40）→ 窄屏设置页（z-50）→ 全局搜索（z-50）；侧栏触发的模态对话框；
       技能目录缺失提示（原挂在 AppSidebar，窄屏会话详情里侧栏不在，订阅与弹框都不存在）。 -->
    {#if coreReady}
      <BotDetailOverlay />
      {#if narrowLayout.narrow}
        <Tooltip.Provider delayDuration={0}>
          <NarrowSettings />
        </Tooltip.Provider>
      {/if}
      <GlobalSearchDialog bind:open={shell.searchOpen} />
      <SidebarDialogs />
      <MissingSkillDialog />
      <!-- D96: 配对二维码小窗（托盘与设置页共用；托盘路径经 onOpenRemotePairing）。 -->
      <RemotePairDialog bind:this={remotePair} />
      <!-- D121 P3：本机设备名（只存本机；协作里其他设备看到的名字）。 -->
      <ClientNameDialog />
      <WorkbenchNudge />
      <!-- D94：系统分享导入失败时的恢复面板（重选目标 / 重试 / 删除）。 -->
      <ShareRecoveryPanel />
    {/if}

    <!-- P12-B：沙箱准备向导（设置页/首启提示共用）与首次启动入口 -->
    {#if coreReady}
      <SandboxSetupPrompt />
    {/if}
    <SandboxWizard />

    <!-- P13 任务 4：首次启动引导 -->
    {#if onboarding.open}
      <OnboardingWizard />
    {/if}

    <!-- 全局更新进度卡片（唯一实例，open 绑定 updateStore.progressOpen）：侧栏
       更新圆钮与核心错误页「检查更新」共同指向它。不进 coreReady 门——核心
       终局失败（如低版本打开高版本数据）时检查更新 / 下载 / 应用更新的整条
       流程仍要可用，Portal 到 body 与布局无关，宽窄切换也不丢状态。商店 /
       Flatpak / Snap 版由平台更新，整张卡片不挂载（主进程也不会产生相位）；
       platform.info 未返回时也不挂载，避免先露出误导入口。 -->
    {#if resolveUpdateAvailability(core.platform?.updateChannel) === 'in-app'}
      <!-- 挂载标记：Dialog.Content 只在 open 时渲染，e2e 需要能验证组件本身是否挂载。 -->
      <div class="hidden" data-testid="update-card-mount" aria-hidden="true"></div>
      <UpdateProgressCard />
    {/if}

    <!-- 窄屏 toast 改顶部居中（33-narrow-layout）：sonner 单条 toast 默认 356px 宽，
       bottom-right 在手机宽度窗口里会横贯整个底部 tab 栏。通用 Toaster 维持默认
       条数切片；模型额度耗尽排队通知走独立堆叠（不自动关闭、可无限叠加），
       其高度通过 toasterOffset 给通用 Toaster 让位。 -->
    <TaskQuotaNoticeStack narrow={narrowLayout.narrow} bind:height={quotaNoticeStackHeight} />
    <Toaster
      position={narrowLayout.narrow ? 'top-center' : 'bottom-right'}
      offset={toasterOffset}
      mobileOffset={toasterOffset}
    />
    <!-- T7 画像上行确认清单（仅桌面端点且团队连接建立后打开）。 -->
    <ProfilePushDialog />
  </div>
{/snippet}

<!-- svelte:window 只能放模板顶层（不能进 snippet / block）：宽窄断点回填与全局
     快捷键两种形态（web 门 / App UI）都需要它在场。 -->
<svelte:window bind:innerWidth={narrowLayout.windowWidth} onkeydown={onGlobalKeydown} />

<!-- 组件窗口模式不进 App：main.ts 在挂载点按 ?kcWindow=widget 直接分流到
     WidgetWindowApp（widget-window.md §4.4），主壳模块图整段不加载。 -->

{#if ENDPOINT_KIND === 'remote'}
  <!-- D96 web 构建（手机 PWA）：App UI 整体作为 children 交给门，配对完成后才
       渲染；未配对 / 桌面离线等状态由 WebShellGate 的状态页接管（§3.2 纯遥控器）。 -->
  <WebShellGate>
    {@render kepCupApp()}
  </WebShellGate>
{:else}
  {@render kepCupApp()}
{/if}
