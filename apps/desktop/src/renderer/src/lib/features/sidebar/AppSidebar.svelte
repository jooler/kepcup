<script lang="ts">
  import { onDestroy, onMount, tick, untrack, type Component } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { dragHandle, dragHandleZone, type DndEvent } from 'svelte-dnd-action';
  import {
    ArrowDown,
    ArrowUp,
    ArrowLeft,
    Cable,
    Search,
    Plus,
    Users,
    User,
    Bot,
    BadgeCheck,
    Bell,
    MessagesSquare,
    Settings2,
    BookUser,
    Blocks,
    Pencil,
    Copy,
    Trash2,
    Archive,
    ChevronLeft,
    ChevronRight,
    Folder,
    FolderPlus,
    Check,
    Pin,
    PinOff,
    ListTodo,
    Smartphone,
    MonitorSmartphone,
    Server,
    ShieldAlert,
    IdCard,
    Globe,
    FileUp,
    Moon,
    UserPlus,
    type LucideIcon,
  } from '@lucide/svelte';
  import { t, errorText } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { stripMarkdown } from '$lib/strip-markdown';
  import { parseConversationPreview } from '$lib/conversation-preview';
  import { logoDarkUrl, logoLightUrl } from './sidebar-icons';
  import { ENDPOINT_KIND, IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import TeamConversationsGroup from '$lib/features/team/TeamConversationsGroup.svelte';
  import BotPairsSection from '$lib/features/bot-pairs/BotPairsSection.svelte';
  import {
    showBotPairsSetting,
    sidebarHasVisibleConversations,
  } from '$lib/features/bot-pairs/bot-pairs-view';
  import { awayState } from '$lib/features/team/away-state.svelte';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import AddFriendDialog from '$lib/features/team/AddFriendDialog.svelte';
  // 团队 Bot 面（B4 子域 B）：store 与对话框组件是子域 A 的契约交付物——
  // loadTeamBots / teamBotsOf 见 team-bots.svelte.ts；
  // 对话框 props 契约 { source, onClose }（Edit 另带 botId）；项目组流
  // openTeamProjectCreate + 挂 TeamProjectCreateDialog（宿主状态在
  // team-project-create.svelte）。
  import { loadTeamBots, teamBotsOf } from '$lib/features/team/team-bots.svelte';
  import {
    teamBotCreateSources,
    resolveTeamBotCreateRoute,
  } from '$lib/features/team/team-create-sources.svelte';
  import TeamBotTemplateImportDialog from '$lib/features/team/TeamBotTemplateImportDialog.svelte';
  import TeamBotEditDialog from '$lib/features/team/TeamBotEditDialog.svelte';
  import TeamProjectCreateDialog from '$lib/features/team/TeamProjectCreateDialog.svelte';
  import { openTeamProjectCreate } from '$lib/features/team/team-project-create.svelte';
  import { serverHashOf, type SourceId } from '$lib/rpc/connections.svelte';
  import { core } from '$lib/rpc/client.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { chat, type ConversationView } from '$lib/stores/chat.svelte';
  import { botPairs } from '$lib/stores/bot-pairs.svelte';
  import { detachedBotWindowRequest } from '$lib/features/chats/detached-bot-window';
  import { messageVisibility } from '$lib/stores/message-visibility.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { connectFriendRequests } from '$lib/features/contacts/connect-friend-requests.svelte';
  import { friendRequestEntryCount } from '$lib/features/contacts/connect-friend-request-stack';
  import ConnectFriendRequestCardsDialog from '$lib/features/contacts/ConnectFriendRequestCardsDialog.svelte';
  import { connectContacts } from '$lib/features/contacts/connect-contacts.svelte';
  import { contactInitial } from '$lib/features/contacts/contact-edit';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { onboarding } from '$lib/stores/onboarding.svelte';
  import { createBotConversational, createTeamBotConversational } from '$lib/features/bot-setup';
  import { safeConversationPreview } from '$lib/features/search/conversation-search';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import ProjectAvatarStack from '$lib/avatars/ProjectAvatarStack.svelte';
  import UserAvatar from '$lib/avatars/UserAvatar.svelte';
  import { activeTaskBadgePaint, activeTaskBotIdOf } from './active-task-badge';
  import { pendingCardCountLabel } from './pending-card-badge';
  import { groupLeaderBadgePlacement, isConversationGroupLeader } from './group-leader-badge';
  import SidebarUpdateButton from './SidebarUpdateButton.svelte';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import * as Sidebar from '$lib/components/ui/sidebar';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import BotTemplateImportDialog from '$lib/features/bot-template/BotTemplateImportDialog.svelte';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import { remotePairing } from '$lib/features/remote/remote-pairing.svelte';
  import { clientNameDialog } from '$lib/features/collab/client-name-dialog.svelte';
  import { isButlerConversation, partitionSidebarConversations, showButlerSetting } from './butler';
  import { sidebarDialogs } from './sidebar-dialogs.svelte';
  import { sidebarSections } from './sidebar-sections.svelte';
  import { botActiveTasks } from './bot-active-tasks.svelte';
  import { workbenchIconDarkUrl, workbenchIconLightUrl } from './sidebar-icons';
  import { SIDEBAR_ICON_ACTIVE_CLASS, SIDEBAR_ROW_ACTIVE_CLASS } from './sidebar-active-class';
  import {
    conversationRowActiveId,
    isConnectRowActive,
    isWorkbenchNavActive,
    resolveSidebarSelection,
  } from './sidebar-selection';
  import {
    asIconComponent,
    visibleSettingsSections,
  } from '$lib/features/settings/settings-sections-list';
  import type { SettingsPageSection } from '$lib/features/settings/sections';
  import { isConnectSectionAvailable } from '$lib/features/settings/settings-section-labels';
  import {
    UNASSIGNED_SECTION_ID,
    SECTION_NAME_MAX,
    connectSectionIdOf,
    conversationActivityOf,
    isConversationPinned,
    layoutSidebarSections,
    sectionIdOf,
    sectionStepTarget,
    type SectionGroup,
  } from './sidebar-sections';
  import {
    buildConnectSidebarViews,
    connectKindLabelKey,
    connectSidebarSyncItems,
    connectUnreadBadgeText,
    createConnectSidebarSyncScheduler,
    layoutMixedSidebarSections,
    localConversationItemKind,
    officialMessagesTargetOf,
    officialNotificationOf,
    sidebarListConnectViews,
    type ConnectSidebarView,
    type MixedSidebarRow,
  } from './sidebar-connect';
  import { hasOpenSidebarMenu, menuFocusTarget } from './sidebar-menu';
  import {
    connectFoldSignal,
    filterFoldedRows,
    foldHideIds,
    localFoldSignal,
    sectionFoldSummary,
    type FoldSignal,
  } from './sidebar-fold';
  import { bindSidebarFoldReveal } from './sidebar-fold-reveal.svelte';
  import { sidebarHidden } from './sidebar-hidden.svelte';
  import {
    connectEntryKey,
    teamSidebarMenuEntryKey,
    type TeamSidebarMenuTarget,
  } from './sidebar-hidden';
  import {
    anchorFromFinalize,
    boardFlipDurationMs,
    createClickGuard,
    draggedElementHeight,
    isNoopMove,
    isShadow,
    stripShadow,
  } from '$lib/features/board/board-dnd';
  import {
    SIDEBAR_SORT_DEBOUNCE_MS,
    SIDEBAR_SORT_MAX_WAIT_MS,
    activitySnapshotOf,
    sameActivitySnapshot,
  } from './sidebar-activity';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import { sidebarLayout } from './sidebar-layout.svelte';
  import { windowCornerRadiusPx } from './sidebar-window-corners';
  import { botRowMenuAction, teamPlusSource } from './sidebar-team-group.svelte';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import * as Tooltip from '$lib/components/ui/tooltip';

  /**
   * 左栏（参考 Grok Bot）：顶部只有搜索与新增。对话按分组列出：默认都在
   * 「未指定」，只有这一组时不显示组名；建了分组后，点组名折叠（折叠时右侧
   * 是本组对话数），组名可拖拽排序。管家私聊不参与分组，始终在列表第一位。
   * 条目是头像 + 名称 + 最后一条消息的单行
   * 预览（无消息且无未读/执行中/待确认信号时预览行整行不渲染，只剩名称与头像
   * 垂直居中）。组内按最后消息时间自动排序（去抖提交，避免频繁更新时闪烁），
   * 置顶条目固定在组内最前。管理操作（置顶 / 移动到分组 / 重命名 /
   * 复制会话 id / 从对话列表移除）收进右键上下文菜单，不再有常驻「…」按钮。
   * 「从对话列表移除」永不删数据：本地会话走归档（`conversations.archive`），
   * Connect / team-server 条目记本地隐藏键（`sidebarHidden`）。
   * 新建只保留「+」面板里的对话式新建和新建项目组。搜索按钮打开全局
   * 搜索弹框（Bot/会话/设置条目，Cmd+K 同效；搜索层与侧栏触发的模态对话框挂在 App 根）。
   * 设置页（宽屏整页视图）打开时，左栏内容区换成设置分类列表（顶部「返回对话」），
   * 底部 footer（头像菜单 / 扩展中心 / 更新圆钮）保持不变；团队 Web 端例外：
   * 头像在顶部 logo 位，footer 只剩扩展中心 / 更新（均由服务端管理）。
   *
   * 工作台入口（D90）在管家之上：只改 `shell.mainView`，不清当前会话；对话行的选中高亮
   * 据此派生（工作台打开时没有对话高亮）。窄屏（本组件复用为对话 tab）暂不显示入口。
   *
   * 宽度可拖拽调节（右缘手柄，sidebar-layout）：收窄到 macOS 红绿灯占位宽
   * 即图标模式——顶部搜索隐藏、「+」移到底部（与参考一致），对话只剩头像、
   * 名称/预览走 hover 提示，底部技能市场收成图标。
   *
   * 窄屏模式（33-narrow-layout）本组件复用为「对话」tab 的列表页：--sidebar-width
   * 由 NarrowShell 覆盖为全宽，图标模式不适用（强制展开）、底部 footer 与调宽
   * 手柄隐藏（扩展中心 / 我移到底部 tab），「+」面板定位改贴窗口左缘。
   */
  // 红绿灯让位只属于 Electron 桌面壳；web 端点（浏览器）没有系统窗控，一律
  // 不做 macOS 适配——左上角 logo 恒显、无 pl-20 让位。
  const isMac = IS_MAC_DESKTOP;

  /** 图标模式（拖到最小宽 = 红绿灯占位）：顶部搜索隐藏、「+」落底部、对话只显示头像。 */
  const narrow = $derived(narrowLayout.narrow);
  const collapsed = $derived(narrow ? false : sidebarLayout.collapsed);

  /**
   * 左栏右侧窗口圆角半径（右上 / 右下两角，与宿主系统窗口圆角同大，见
   * sidebar-window-corners.ts）：圆角处露出右侧内容区背景，视觉上左栏像一张
   * 盖在内容区上层的圆角面板。窄屏（本组件复用为对话 tab 列表页）不做；
   * Linux / Web 返回 0，根元素不加圆角类。
   */
  const windowCornerRadius = $derived(narrow ? 0 : windowCornerRadiusPx(window.kepcup?.osPlatform));

  /**
   * 团队 Web 端（remote 端点）宽屏：扩展中心与更新都由服务端管理，左栏底部
   * 只剩一枚用户头像，因此头像上移到顶部左上角原品牌 logo 的位置，logo 不再
   * 渲染；底部 footer 里这枚头像随之移除。窄屏没有侧栏 footer（头像在「我」
   * tab），保持原样。
   */
  const userMenuInHeader = $derived(ENDPOINT_KIND === 'remote' && !narrow);
  /**
   * 头像菜单「KepCup Connect」入口可见性：桌面端点专属 + 设置页「KepCup Connect」
   * 分区同一可用性口径（platform.connectAccount 7 方法齐备且未被团队隐藏），
   * 能力不可用时不渲染（避免死入口；团队 Web 端头部同一 snippet 也不出现）。
   */
  const connectMenuVisible = $derived(ENDPOINT_KIND === 'desktop' && isConnectSectionAvailable());

  /**
   * 左栏唯一的选中项：设置页 / Connect 聊天页 / 工作台 / 普通会话四选一（与主区
   * 渲染同优先级）。所有条目的高亮都从它派生，Connect 条目与普通条目天然互斥。
   */
  const sidebarSelection = $derived(
    resolveSidebarSelection({
      settingsOpen: shell.settingsOpen,
      imOpen: shell.imOpen,
      workbenchShown: shell.workbenchShown,
      chatActiveId: chat.activeId,
      connectConversationId: connectIm.selectedConversationId,
    }),
  );
  /** 高亮的对话行：只在普通会话视图里有（工作台 / Connect / 设置页占用主区时无）。 */
  const activeConversationId = $derived(conversationRowActiveId(sidebarSelection));
  const workbenchActive = $derived(isWorkbenchNavActive(sidebarSelection));
  /** 左栏混排 Connect 会话与连接初始化：仅桌面端点（真人有会话时条目直接出现在左栏，不再按开发环境开关隐藏）。 */
  const connectImVisible = $derived(ENDPOINT_KIND === 'desktop');
  /** 未看过的待处理好友请求数（头像按钮 / 通讯录条目角标共用）。 */
  const friendRequestBadge = $derived(pendingCardCountLabel(connectFriendRequests.unseenCount));
  const friendRequestBadgeLabel = $derived(
    t('contacts.friendRequestsBadge', { count: connectFriendRequests.unseenCount }),
  );
  /** 收到的待处理好友请求数（左栏顶部入口的显示条件与角标；只看待处理请求，与看过的角标无关）。 */
  const pendingFriendRequestCount = $derived(
    friendRequestEntryCount(connectFriendRequests.received),
  );
  const pendingFriendRequestBadge = $derived(pendingCardCountLabel(pendingFriendRequestCount));
  // 好友请求在 Connect 就绪与每次同步成功后刷新（Centrifugo 同步提示 → triggerSync → syncRevision）。
  $effect(() => {
    if (connectIm.status !== 'ready') return;
    const revision = connectIm.syncRevision;
    void revision;
    void untrack(() => connectFriendRequests.refresh());
  });
  /** 设置 → 通用「显示工作台」；未加载快照前按默认关闭，避免闪一下。 */
  const workbenchNavVisible = $derived(settingsStore.settings?.workbenchEnabled === true);

  /**
   * 设置页（宽屏整页视图）打开时，左栏内容区换成分类列表：顶部「返回对话」退出
   * 设置，随后是分类条目——「个人资料」下方是「KepCup Connect」（桌面端点专属
   * 顶层分区），再是「扩展中心」（伪分区，主体渲染扩展中心的市场 / 已安装 / 设置
   * 页签），其下分隔线与「通用」开始的设置分区隔开。
   * 图标模式（收窄到最小宽）下同一份列表只剩图标 + hover 提示。底部 footer
   * （头像菜单 / 扩展中心 / 更新圆钮）两种形态都保留。
   */

  /** 设置页是否接管左栏：窄屏没有整页设置（NarrowSettings 全屏页），恒为 false。 */
  const settingsPage = $derived(!narrow && shell.settingsOpen);

  interface SettingsNavEntry {
    id: SettingsPageSection;
    label: string;
    icon: LucideIcon;
  }

  /**
   * 设置分类条目：分区清单的事实源在 settings-section-labels（可见分区，宽屏全集；
   * 「KepCup Connect」作为桌面专属分区动态插在「个人资料」正下方）。这里在其后
   * 插入「扩展中心」（Connect 存在时落在 Connect 下方）。主体内容渲染在
   * SettingsSectionView。团队端点（T5）把扩展中心入口列为被拒 surfaces
   * （'extension-center'）时不再插入——被隐藏入口从导航消失，深链按
   * resolveSettingsSection 回落。
   */
  const settingsNavEntries = $derived.by(() => {
    const entries: SettingsNavEntry[] = visibleSettingsSections(false).map((section) => ({
      id: section.id,
      label: section.label,
      icon: section.icon,
    }));
    if (!teamContext.isTeamHidden('extension-center')) {
      // 「扩展中心」跟在「个人资料」/「KepCup Connect」之后：Connect 存在时排在
      // Connect 下方（Connect 紧贴「个人资料」下方）；不存在时退回落「个人资料」之后。
      const profileIndex = entries.findIndex((entry) => entry.id === 'profile');
      const connectIndex = entries.findIndex((entry) => entry.id === 'connect');
      const anchor = connectIndex >= 0 ? connectIndex : profileIndex;
      entries.splice(anchor + 1, 0, {
        id: 'extension-center',
        label: t('sidebar.extensionCenter'),
        icon: Blocks,
      });
    }
    return entries;
  });

  /** 点分类条目：清掉可能残留的深链锚点（换分类不滚动），再落到目标分类。 */
  function selectSettingsSection(id: SettingsPageSection): void {
    shell.settingsAnchor = null;
    shell.settingsSection = id;
    // 点左栏「通讯录」条目即视为看过待处理好友请求（角标隐藏）——已停留在通讯录
    // 分区时收到新请求再点此条目也要隐藏，不能只靠 ContactsSection 首次挂载。
    if (id === 'contacts') connectFriendRequests.markSeen();
  }

  /**
   * 左栏条目是否高亮：「智能体」与「模型」合并为「模型与智能体」一个条目，内容
   * 用分区内页签切换（分区 id 仍是 `models` / `agents`），两个 id 都算这一条。
   */
  function settingsNavActive(id: SettingsPageSection): boolean {
    const current = shell.settingsSection;
    return current === id || (id === 'models' && current === 'agents');
  }

  $effect(() => {
    // 设置快照未到时不要抢先复位：启动恢复可能已经按记忆切到工作台，
    // 等开关真正加载后再判断是否关闭入口。
    if (settingsStore.settings === null || workbenchNavVisible) return;
    if (shell.mainView === 'workbench') shell.showChats();
  });

  // 左栏 Bot 条目的「进行中任务数」徽标：一次性建台账（tasks.activeByBot）并
  // 订阅 task.updated 增量维护；core 就绪 / 重连（core.status=ready）时由
  // BotActiveTasksState 自身重新对账，不依赖右栏打开；start() 自身幂等。
  $effect(() => {
    botActiveTasks.start();
  });

  // Connect 会话列表常驻初始化（左栏混排要读；聊天页离开不销毁）。
  onMount(() => {
    if (ENDPOINT_KIND === 'desktop') void connectIm.init();
  });

  // 扩展中心「待安装」角标：待安装记录从 localStorage 读入；启动时拉一次已安装
  // 清单对账（已装 / 已更新的记录自动消失），并订阅后台下载完成事件。
  // 侧栏在 core 就绪前就会挂载，必须等 core ready 再调 RPC，否则启动阶段会报
  // 「not connected」。
  $effect(() => {
    if (core.coreStatus?.status !== 'ready') return;
    untrack(() => {
      plugins.start();
      void plugins.load();
    });
  });

  /**
   * 扩展中心入口：有待安装的插件时直达「待安装」页签（用户装完 / 移除后角标归零，
   * 恢复落到「已安装」）。宽窄屏都由 openExtensionCenter 处理落点。
   */
  function openExtensionCenter(): void {
    shell.openExtensionCenter(plugins.pendingCount > 0 ? 'pending' : 'installed');
  }

  /**
   * Electron 按 DOM 顺序合并 app-region，后出现的矩形胜出。开始对话面板和
   * 右键菜单写在侧栏里，排在聊天区 drag 之前，no-drag 会被后面的 drag 盖掉。
   * 挂到 sidebar-wrapper 末尾后，它们位于聊天区之后，重叠处才能收到点击。
   * 仍留在 wrapper 内，--sidebar-width 和头部 z-50 的层叠关系保持不变。
   */
  function mountAboveDragRegion(node: HTMLElement) {
    const target = node.closest('[data-slot="sidebar-wrapper"]') ?? document.body;
    target.appendChild(node);
  }

  let plusOpen = $state(false);
  let plusQuery = $state('');
  /** 「添加好友」弹框（+ 面板入口 → AddFriendDialog，2026-11）。 */
  let addFriendOpen = $state(false);
  /** 左栏顶部「收到好友请求」叠加卡片弹框。 */
  let friendRequestsOpen = $state(false);
  /** D48：从模板导入 Bot（.kepcup-bot.json → 新建 Bot）。 */
  let templateImportOpen = $state(false);

  /** 右键上下文菜单（视口坐标 + 目标会话）。 */
  let contextMenu = $state<{ x: number; y: number; conversationId: string } | null>(null);
  /** Connect 会话条目的右键菜单（移动到分组 + 从对话列表移除）。 */
  let connectContextMenu = $state<{ x: number; y: number; conversationId: string } | null>(null);
  let connectMenuEl = $state<HTMLElement | null>(null);
  /** team-server 条目（Bot / 真人会话行与名册行）的右键菜单：只有「从对话列表移除」。 */
  let teamContextMenu = $state<{
    x: number;
    y: number;
    target: TeamSidebarMenuTarget;
    label: string;
  } | null>(null);
  let teamMenuEl = $state<HTMLElement | null>(null);
  /** Connect 侧栏同步防抖：活跃会话频繁变化时只上报窗口内最新一份载荷。 */
  const connectSyncScheduler = createConnectSidebarSyncScheduler((items) => {
    sidebarSections.syncConnect(items);
  });
  onDestroy(() => connectSyncScheduler.dispose());
  /** 「移动到」子菜单。creatingSection 为真时子菜单里是名称输入，不因指针移出而收起。 */
  let moveMenu = $state<{ x: number; y: number } | null>(null);
  let creatingSection = $state(false);
  let sectionDraft = $state('');
  let sectionNameInput = $state<HTMLInputElement | null>(null);
  let moveCloseTimer: ReturnType<typeof setTimeout> | null = null;
  /** 自定义分组的右键菜单（重命名 / 上移 / 下移 / 删除）。「未指定」没有这个菜单。 */
  let sectionMenu = $state<{ x: number; y: number; sectionId: string } | null>(null);
  let sectionMenuEl = $state<HTMLElement | null>(null);
  let renamingSectionId = $state<string | null>(null);
  let renameDraft = $state('');
  let renameInput = $state<HTMLInputElement | null>(null);
  let renameCancelled = false;
  /**
   * 分组标题拖拽（svelte-dnd-action，同工作台备忘分组区）：组名 header 是把手，
   * 整个分组块（header + 对话行）作为 zone item 被克隆跟随光标，原位由高度钉住
   * 的 shadow 占位。type 用独立名——左栏与工作台同时挂载，不能与备忘分组区
   * （type 'group'）互通。beforeId 由 anchorFromFinalize 给出，null 表示落到末尾。
   */
  let sectionItems = $state.raw<SectionGroup<ConversationView>[]>([]);
  let sectionDragging = $state(false);
  let sectionShadowHeight = $state<number | null>(null);
  let reducedMotion = $state(false);
  const sectionClickGuard = createClickGuard();
  const sectionFlipDurationMs = $derived(boardFlipDurationMs(reducedMotion));
  const contextConversation = $derived(
    contextMenu === null
      ? null
      : (chat.conversations.find((c) => c.id === contextMenu?.conversationId) ?? null),
  );

  /**
   * 自动排序的活动时间快照（见 sidebar-activity）：多个 Bot 同时执行时，
   * 消息事件会频繁改 lastMessageAt。这里先攒着，安静 900ms 后一次性提交；
   * 持续更新则最多 4s 强制提交一次。提交前布局继续用旧快照，列表不会闪。
   */
  let activitySnapshot = $state<Record<string, number>>({});
  let activityTimer: ReturnType<typeof setTimeout> | null = null;
  let activityDeadline: ReturnType<typeof setTimeout> | null = null;
  let activityFirstPendingAt = 0;

  function clearActivityTimers(): void {
    if (activityTimer !== null) clearTimeout(activityTimer);
    if (activityDeadline !== null) clearTimeout(activityDeadline);
    activityTimer = null;
    activityDeadline = null;
    activityFirstPendingAt = 0;
  }

  function commitActivitySnapshot(): void {
    clearActivityTimers();
    const next = activitySnapshotOf(chat.conversations);
    if (!sameActivitySnapshot(next, activitySnapshot)) activitySnapshot = next;
  }

  $effect(() => {
    const next = activitySnapshotOf(chat.conversations);
    if (sameActivitySnapshot(next, activitySnapshot)) {
      clearActivityTimers();
      return;
    }
    const now = Date.now();
    if (activityFirstPendingAt === 0) activityFirstPendingAt = now;
    if (activityTimer !== null) clearTimeout(activityTimer);
    activityTimer = setTimeout(commitActivitySnapshot, SIDEBAR_SORT_DEBOUNCE_MS);
    if (activityDeadline === null) {
      activityDeadline = setTimeout(
        commitActivitySnapshot,
        Math.max(0, SIDEBAR_SORT_MAX_WAIT_MS - (now - activityFirstPendingAt)),
      );
    }
  });

  onDestroy(clearActivityTimers);

  const plusBots = $derived.by(() => {
    const query = plusQuery.trim().toLowerCase();
    if (query.length === 0) return contacts.bots;
    return contacts.bots.filter(
      (bot) =>
        bot.name.toLowerCase().includes(query) ||
        bot.bio.toLowerCase().includes(query) ||
        bot.id.toLowerCase().includes(query),
    );
  });

  // 启动时一个 Bot 都没有 → 「+」面板自动下拉展开（App 恢复逻辑设置标志）；
  // 首启向导实际弹出时收起（向导本身会创建第一个 Bot，避免面板挡在向导下）。
  $effect(() => {
    if (onboarding.open) plusOpen = false;
  });
  $effect(() => {
    if (!shell.autoOpenStartPanel) return;
    shell.autoOpenStartPanel = false;
    // 守卫语义是「空态引导」：restoreLast 在慢机器上是异步尾巴，可能在
    // 用户已建好第一个 Bot 之后才返回 'empty'——此刻再拉全屏 backdrop 会
    // 挡住一切交互，只有「仍无任何 Bot/对话」时才真正展开。
    if (contacts.bots.length === 0 && chat.conversations.length === 0) plusOpen = true;
  });

  /** 打开全局搜索弹框（「+」面板开着时先收起，避免两层浮层叠加）。 */
  function openGlobalSearch(): void {
    plusOpen = false;
    shell.openSearch();
  }

  // 搜索层可从 Cmd/Ctrl+K 等任意入口打开（状态在 shell，层本身挂在 App 根）：
  // 无论从哪打开，「+」面板都要收起，避免两层浮层叠加。
  $effect(() => {
    if (shell.searchOpen) plusOpen = false;
  });

  // 右键菜单 / 「+」面板的 Esc：窄屏的「开始对话」是 z-50 全屏页，宽屏的面板是局部弹出层。
  $effect(() => {
    const open = hasOpenSidebarMenu({
      contextMenu: contextMenu !== null,
      sectionMenu: sectionMenu !== null,
      connectContextMenu: connectContextMenu !== null,
      teamContextMenu: teamContextMenu !== null,
    });
    if (!open) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.popover,
      onEscape: () => {
        closeContextMenu();
        closeSectionMenu();
      },
    });
  });
  // 分组菜单 / Connect 会话菜单打开：焦点进第一项，键盘可直接操作。
  $effect(() => {
    const menu = sectionMenuEl;
    if (sectionMenu === null || menu === null) return;
    menu.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  });
  $effect(() => {
    const menu = connectMenuEl;
    if (connectContextMenu === null || menu === null) return;
    menu.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  });
  $effect(() => {
    const menu = teamMenuEl;
    if (teamContextMenu === null || menu === null) return;
    menu.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  });
  $effect(() => {
    if (!creatingSection) return;
    sectionNameInput?.focus();
  });
  $effect(() => {
    if (renamingSectionId === null) return;
    renameInput?.focus();
    renameInput?.select();
  });
  $effect(() => {
    if (!plusOpen) return;
    return registerEscapeLayer({
      priority: narrow ? ESCAPE_PRIORITY.page : ESCAPE_PRIORITY.popover,
      onEscape: () => {
        plusOpen = false;
      },
    });
  });

  /** 条目第二行的单行预览：本会话积累的最后一条消息，启动时回退会话摘要；
   *  有隐藏消息时摘要可能含被隐藏的原文，必须留空、不回退（消息是 markdown
   *  渲染的，这里剥掉语法标记只留可读文本）。 */
  function previewOf(conversation: ConversationView): string {
    const raw = messageVisibility.previewHidden(
      'local',
      conversation.id,
      conversation.lastPreviewSeq,
    )
      ? t('messages.hidden')
      : safeConversationPreview({
          preview: chat.lastMessageText[conversation.id] ?? '',
          summary: conversation.summary ?? '',
          hasHiddenMessages: messageVisibility.hasHiddenMessages('local', conversation.id),
        });
    return stripMarkdown(raw);
  }

  /** 条目标题（图标模式的 hover 提示同源）：项目组用标题，私聊用 Bot 名，dm 用对端成员名。 */
  function nameOf(conversation: ConversationView): string {
    if (conversation.type === 'dm')
      return teamContext.dmPeerView(conversation.peerPrincipalIds).title;
    return conversation.type === 'project'
      ? (conversation.title ?? conversation.id)
      : (conversation.bot?.name ?? conversation.directBotId ?? conversation.id);
  }

  /**
   * dm 名字尚未就绪（名册未到且无本地名字缓存）：左栏渲染骨架而不是把主体 id
   * 当名字上屏（2026-11 首帧 id→名字闪烁修复）。
   */
  function isNamePending(conversation: ConversationView): boolean {
    return (
      conversation.type === 'dm' && teamContext.dmPeerView(conversation.peerPrincipalIds).pending
    );
  }

  // 名册外的 dm 对端（服务端静默新增成员）会触发一次节流补拉，名字随名册收敛。
  $effect(() => {
    for (const conversation of chat.conversations) {
      if (conversation.type === 'dm') {
        teamContext.ensureMembersFresh(conversation.peerPrincipalIds);
      }
    }
  });

  async function selectConversation(id: string): Promise<void> {
    await chat.select(id);
  }

  /**
   * 左栏 Bot 条目双击：把该 Bot 的对话摘出为独立窗口（只渲染对话组件，无左栏 / 右栏）。
   * 同 Bot 已开时主进程聚焦现有窗口；不改变单击切会话的现有行为。
   */
  async function openBotInWindow(conversation: ConversationView): Promise<void> {
    const request = detachedBotWindowRequest(conversation, ENDPOINT_KIND);
    if (request === null) return;
    try {
      await window.kepcup.openBotChatWindow(request);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('botChatWindow.loadFailed'));
    }
  }

  /**
   * 左栏「进行中任务数」徽标：先走条目正常的打开行为（选中该 Bot 对话），再展开
   * 右栏并激活「任务」tab——现成入口直接看这个 Bot 正在跑什么。请求带目标对话
   * id，RightPanel 等切换完成才消费（见 shell.openBotTasks）。
   */
  async function openTasksTab(conversationId: string): Promise<void> {
    await selectConversation(conversationId);
    shell.openBotTasks(conversationId);
  }

  async function openBotChat(botId: string): Promise<void> {
    plusOpen = false;
    plusQuery = '';
    await chat.openDirect(botId);
  }

  async function startConversationalCreate(): Promise<void> {
    plusOpen = false;
    await createBotConversational();
  }

  async function openCreateProject(): Promise<void> {
    plusOpen = false;
    chat.beginProjectCompose();
  }

  // --- 团队分组（B4 子域 B，方案决策 B-4） -------------------------------------
  // 「+」面板团队分组 / Bot 行 per-bot 菜单：判定逻辑在 sidebar-team-group，
  // 这里只做 store 接线（团队 Bot 清单与对话框来自子域 A 的契约交付物）。

  /**
   * 团队分组的目标来源：web 团队端点 = 'local'（同源 core 即团队服务器）；
   * 桌面融合 = 当前选中会话的团队来源（未连接则隐藏），否则首个已连接团队
   * 来源；非团队上下文 null——分组整体不渲染，本地条目与顺序零变化。
   */
  const teamPlus = $derived(teamPlusSource());

  /**
   * 公开档新建入口的显隐依据：任一已连接团队来源允许创建公共 Bot（多服务器
   * 取并集；只有一台服务器时等价于原 teamPlus 能力判定）。
   */
  const teamPublicBotCreatable = $derived(
    teamBotCreateSources('public').some((source) => source.allowed),
  );

  /**
   * 团队模板导入弹框（2026-11「+」菜单重构）：打开时定格来源，选中态变化不
   * 影响已开的框；null = 关闭。
   */
  let teamTemplateImportSource = $state<SourceId | null>(null);
  /** 团队 Bot 编辑框（右键 per-bot 入口 / 通讯录行入口）。 */
  let teamBotEditTarget = $state<{ source: SourceId; botId: string } | null>(null);

  // 目标来源出现 / 重连时拉成员面 Bot 清单（右键 per-bot 判定与 A 的对话框
  // 共用同一份切片；非团队上下文不发起——本机 core 没有 team.bots.* 方法）。
  // bootstrap 的 botCapabilities / 成员 id 由 team-context 写入 store（B4 B3）。
  $effect(() => {
    const source = teamPlus;
    if (source === null) return;
    void loadTeamBots(source);
  });

  /** 右键菜单所在 Bot 行的成员面判定（B-12 per-bot）：本地行零变化。 */
  const contextBotAction = $derived.by(() => {
    // 右键行来自 chat.conversations（本机列表）：web 团队端点下同源 core 即
    // 团队服务器，成员面切片就是 'local'；桌面本机名册从不在成员面里。
    const slice = teamBotsOf('local');
    return botRowMenuAction({
      teamActive: teamContext.active,
      memberBots: slice.bots,
      memberBotsResolved: slice.loaded || slice.error !== undefined,
      botId: contextConversation?.bot?.id ?? null,
      botActive: contextConversation?.bot?.status === 'active',
      editSurfaceHidden: teamContext.isTeamHidden('bot-edit'),
    });
  });

  /**
   * 团队分组直建入口（2026-11「+」菜单重构）：无对话框，菜单项即定私有 /
   * 公开档——服务端 `team.bots.create { interview: true }` 建 Bot、开本人直聊
   * 会话并启动访谈（B-11），跳转后参数在访谈对话里逐步完善（名称 / 工作目录
   * 由访谈与目录卡确定，SetupPathCard 团队分支提供选项集 + 新建文件夹）。
   *
   * 多团队服务器（>1 台已连接）：不直接创建，先把主区切到对话区的服务器选择页
   * （chat.beginTeamBotCreate），用户选定后才由选择页真正创建；只有一台可建
   * 服务器时维持原直建流程。失败 toast（BOT_LIMIT_REACHED / FORBIDDEN 等错误码
   * → errorText）。
   */
  async function createTeamBotFromMenu(mode: 'private' | 'public'): Promise<void> {
    plusOpen = false;
    plusQuery = '';
    const route = resolveTeamBotCreateRoute(teamBotCreateSources(mode));
    if (route.kind === 'empty') {
      toast.error(t('teamBot.chooseServerEmpty'));
      return;
    }
    if (route.kind === 'picker') {
      chat.beginTeamBotCreate(mode);
      return;
    }
    if (route.kind === 'denied') {
      // 公开档在服务端没有权限（菜单项按并集能力出现，但唯一可建服务器不支持）。
      toast.error(t('teamBot.publicUnavailable'));
      return;
    }
    const result = await createTeamBotConversational(route.source, { mode });
    if (!result.ok) {
      toast.error(errorText(result.code, t('teamBot.createFailed')));
    } else if (!result.opened) {
      // Bot 已在服务端建好，只是会话没打开：不要报「创建失败」诱导重试。
      toast.info(t('teamBot.createdOpenFailed'));
    }
  }

  /** 团队模板导入（2026-11「+」菜单重构）：类型 → 文件两步弹框，见新组件。 */
  function openTeamTemplateImport(source: SourceId): void {
    plusOpen = false;
    plusQuery = '';
    teamTemplateImportSource = source;
  }

  /** 新建团队项目组（B4 子域 B）：A 的项目流宿主（对话框挂在本组件尾部）。 */
  function openTeamProject(source: SourceId): void {
    plusOpen = false;
    plusQuery = '';
    openTeamProjectCreate(source);
  }

  function openTeamBotEditFromContext(): void {
    const action = contextBotAction;
    closeContextMenu();
    if (action.kind !== 'teamEdit') return;
    teamBotEditTarget = { source: 'local', botId: action.bot.id };
  }

  /**
   * 管家不进入任何分组，单独排在列表最前。其余对话保持 store 的时间顺序，
   * 再按分组装桶。
   */
  const sidebarConversations = $derived(chat.conversations);
  /** 设置 → 通用 →「显示“管家”」（默认开启）：关闭只隐藏左栏管家条目，数据与分组状态不动。 */
  const showButler = $derived(showButlerSetting(settingsStore.settings));
  const sidebarPartition = $derived(
    partitionSidebarConversations(sidebarConversations, showButler),
  );
  const butlerConversations = $derived(sidebarPartition.butler);
  /** 设置 → 通用 →「显示数字员工之间的对话」（默认关闭）：打开才在左栏挂载 Bot 对话分组。 */
  const showBotPairs = $derived(showBotPairsSetting(settingsStore.settings));
  // 左栏「Bot 对话」分组默认隐藏：仅在开关打开时才激活并预热配对会话 store
  // （start() 自身幂等；重新打开时补一次 refresh）；关闭时停掉后台事件重拉，
  // 不预热、不发无谓请求。配对会话数据本身保留，重新打开即恢复显示。
  $effect(() => {
    if (showBotPairs) {
      botPairs.setActive(true);
      botPairs.start();
      void botPairs.refresh();
    } else {
      botPairs.setActive(false);
    }
  });
  /** 正在真正查看的 Connect 会话（聊天页挂载 + 已选中 + 文档可见 + 窗口聚焦）：左栏该条目不显示未读红点。 */
  const connectViewingId = $derived(connectIm.viewingConversationId);
  /** Connect 会话左栏视图：桌面端点且本地聊天库就绪时展示；本地映射表提供分组归属。 */
  const connectSidebarViews = $derived.by(() => {
    if (!connectImVisible || connectIm.status !== 'ready') return [];
    return buildConnectSidebarViews(
      sidebarSections.state,
      connectIm.conversations,
      connectIm.previews,
      connectIm.membersByConversation,
      connectIm.selfUserId,
      connectIm.account?.displayName ?? null,
      connectIm.account?.avatarUrl ?? null,
      connectViewingId,
      connectContacts.contacts,
    );
  });
  // 左栏列表实际渲染的 Connect 会话：官方账号会话不进左栏列表（改由底部圆形通知按钮
  // 承载）；已「从对话列表移除」的会话同样不进列表（sidebarHidden 纯隐藏）。
  // 数据、未读判定与 sync 上报仍用完整视图 connectSidebarViews。
  const sidebarConnectViews = $derived(
    sidebarListConnectViews(connectSidebarViews, (key) => sidebarHidden.isHidden(key)),
  );
  // 底部官方通知按钮：官方会话有未读才显示（无未读为 null → 不渲染），徽标为未读总数。
  // 与头像菜单「系统消息」「KepCup Connect」条目同口径（桌面端点 + Connect 能力可用
  // 且未被团队隐藏），避免团队隐藏 connect 时圆钮可见而菜单没有对应入口。
  const officialNotification = $derived(
    connectMenuVisible ? officialNotificationOf(connectSidebarViews) : null,
  );
  // 头像菜单「系统消息」条目：官方账号会话即使已看完（通知圆钮隐藏）也保留入口。
  // 门控与「KepCup Connect」条目同口径（桌面端点 + Connect 能力可用且未被团队隐藏）；
  // 没有任何官方会话时为 null（不渲染，避免死入口）。
  const officialMessagesTarget = $derived(
    connectMenuVisible ? officialMessagesTargetOf(connectSidebarViews) : null,
  );
  // 把 Connect 会话的最小元数据同步进 main.db 映射表（同签名去重；在途写入串行）。
  $effect(() => {
    if (!connectImVisible || connectIm.status !== 'ready') {
      untrack(() => connectSyncScheduler.dispose());
      return;
    }
    const conversations = connectIm.conversations;
    const previews = connectIm.previews;
    const members = connectIm.membersByConversation;
    const selfUserId = connectIm.selfUserId;
    const selfDisplayName = connectIm.account?.displayName ?? null;
    const selfAvatarUrl = connectIm.account?.avatarUrl ?? null;
    // 备注名变化也要重新上报左栏标题（映射表 title 供旧入口 / 搜索使用）。
    const contactsList = connectContacts.contacts;
    untrack(() => {
      const views = buildConnectSidebarViews(
        sidebarSections.state,
        conversations,
        previews,
        members,
        selfUserId,
        selfDisplayName,
        selfAvatarUrl,
        null,
        contactsList,
      );
      connectSyncScheduler.schedule(connectSidebarSyncItems(views));
    });
  });

  /** 左栏是否还有可见对话：只有管家且关闭显示时按空列表处理（不残留空组 / 分隔线）；
   *  配对会话仅在开关打开时计入；Connect 会话混排计入。 */
  const hasVisibleConversations = $derived(
    sidebarHasVisibleConversations({
      butlerCount: butlerConversations.length,
      otherCount: sidebarPartition.others.length,
      showBotPairs,
      pairCount: botPairs.pairs.length,
    }) || sidebarConnectViews.length > 0,
  );
  const sectionLayout = $derived(
    layoutSidebarSections(
      sidebarPartition.others,
      sidebarSections.state,
      (conversation) => activitySnapshot[conversation.id] ?? conversationActivityOf(conversation),
    ),
  );
  /** 本地对话与 Connect 会话按同一套分组顺序 / 置顶 / 活跃时间混排。 */
  const mixedSectionLayout = $derived(
    layoutMixedSidebarSections(
      sidebarPartition.others,
      sidebarConnectViews,
      sidebarSections.state,
      (conversation) => activitySnapshot[conversation.id] ?? conversationActivityOf(conversation),
    ),
  );
  const mixedGroupsById = $derived(
    new Map(mixedSectionLayout.groups.map((group) => [group.id, group] as const)),
  );
  /**
   * 折叠判定信号（与行徽标同源）：本地会话看 待确认 / @提及 / 未读（正在看时不算）/
   * 进行中任务数 / 运行中；Connect 看未读；两者都以「当前打开的会话」为活跃信号。
   */
  function foldSignalOfRow(row: MixedSidebarRow<ConversationView>): FoldSignal {
    if (row.kind === 'connect') {
      return connectFoldSignal({
        id: row.id,
        unreadCount: row.view.unreadCount,
        active: isConnectRowActive(sidebarSelection, row.view.conversationId),
      });
    }
    const conversation = row.conversation;
    const taskBotId = activeTaskBotIdOf(conversation);
    return localFoldSignal({
      id: row.id,
      pendingCount: permissions.pendingCountOf(conversation.id),
      viewing: chat.isViewing(conversation.id),
      mentionCount: chat.mentionCounts[conversation.id] ?? 0,
      unreadCount: conversation.unreadCount ?? 0,
      activeTaskCount: taskBotId === null ? 0 : botActiveTasks.countFor(taskBotId),
      running: (conversation.runningBotIds?.length ?? 0) > 0,
      active: activeConversationId === conversation.id,
    });
  }
  // 折叠中的隐藏条目一旦出现显示信号（新消息 / 新任务 / 待确认 / 被打开），立刻从
  // 隐藏集合移除并落库；已显示的条目之后即使信号消失也不自动折回（只在用户点折叠时
  // 按当时的信号重算隐藏集合）。写入失败同一条目只自动尝试一次，避免死循环弹 toast。
  bindSidebarFoldReveal({
    hiddenEntries: () => sidebarSections.state.hiddenEntries,
    signalsOf: (sectionId) => (mixedGroupsById.get(sectionId)?.rows ?? []).map(foldSignalOfRow),
    reveal: (sectionId, ids) => sidebarSections.reveal(sectionId, ids),
  });
  /** 某分组内的混排行；折叠时滤掉隐藏条目（图标态不读这里，仍显示全部）；
   *  没有分组标题时管家并进「未指定」组最前面。 */
  function mixedRowsForGroup(groupId: string): MixedSidebarRow<ConversationView>[] {
    const group = mixedGroupsById.get(groupId);
    const all = group?.rows ?? [];
    // 隐藏条目一旦出现显示信号（新消息 / 新任务 / 被打开）立刻显示，不等自动 reveal 的
    // 落库回来；已显示的条目不会因为信号消失而自动折回（不在隐藏集合里）。
    const mixed = filterFoldedRows(all, group?.hiddenIds ?? [], foldSignalOfRow);
    if (mixedSectionLayout.showHeaders || groupId !== UNASSIGNED_SECTION_ID) return mixed;
    return [
      ...butlerConversations.map((conversation): MixedSidebarRow<ConversationView> => ({
        kind: 'conversation',
        id: conversation.id,
        conversation,
        pinned: true,
        activity: 0,
      })),
      ...mixed,
    ];
  }
  /**
   * 图标模式没有组名可点，折叠会把对话藏起来且无法展开，所以这里忽略折叠，
   * 只沿用分组顺序。管家仍在最前。组名隐藏后分组之间用分隔线区分（样式同
   * 工作台下方的分隔线）；只有「未指定」时不显示线。
   */
  const iconGroups = $derived.by(() => {
    if (!mixedSectionLayout.showHeaders) {
      return [
        {
          id: UNASSIGNED_SECTION_ID,
          rows: [
            ...butlerConversations.map((conversation): MixedSidebarRow<ConversationView> => ({
              kind: 'conversation',
              id: conversation.id,
              conversation,
              pinned: true,
              activity: 0,
            })),
            ...(mixedGroupsById.get(UNASSIGNED_SECTION_ID)?.rows ?? []),
          ],
        },
      ];
    }
    return [
      ...(butlerConversations.length > 0
        ? [
            {
              id: 'butler',
              rows: butlerConversations.map((conversation): MixedSidebarRow<ConversationView> => ({
                kind: 'conversation',
                id: conversation.id,
                conversation,
                pinned: true,
                activity: 0,
              })),
            },
          ]
        : []),
      ...mixedSectionLayout.groups
        .filter((group) => group.rows.length > 0)
        .map((group) => ({ id: group.id, rows: group.rows })),
    ];
  });
  const contextIsButler = $derived(isButlerConversation(contextConversation ?? undefined));
  const contextPinned = $derived(
    contextMenu === null
      ? false
      : isConversationPinned(sidebarSections.state, contextMenu.conversationId),
  );

  // 管家不能留在分组里。之前若被移入过，这里把归属清掉（不展开「未指定」：
  // 这不是用户的移动操作）。写入失败会从库里重读、归属恢复，记录已尝试的会话
  // 避免 effect 立刻重试形成循环（下次启动仍会再清一次）。
  const butlerUnassignAttempted = new SvelteSet<string>();
  $effect(() => {
    const assigned = butlerConversations.filter(
      (conversation) =>
        sidebarSections.state.assignments[conversation.id] !== undefined &&
        !butlerUnassignAttempted.has(conversation.id),
    );
    for (const conversation of assigned) {
      butlerUnassignAttempted.add(conversation.id);
      sidebarSections.unassign(conversation.id);
    }
  });

  const contextSectionId = $derived(
    contextMenu === null
      ? UNASSIGNED_SECTION_ID
      : sectionIdOf(sidebarSections.state, contextMenu.conversationId),
  );
  const connectContextSectionId = $derived(
    connectContextMenu === null
      ? UNASSIGNED_SECTION_ID
      : connectSectionIdOf(sidebarSections.state, connectContextMenu.conversationId),
  );
  /** 「移动到」菜单当前高亮的分组：本地会话菜单与 Connect 会话菜单共用同一子菜单。 */
  const moveMenuSectionId = $derived(
    contextMenu !== null
      ? contextSectionId
      : connectContextMenu !== null
        ? connectContextSectionId
        : UNASSIGNED_SECTION_ID,
  );

  function sectionLabel(sectionId: string): string {
    if (sectionId === UNASSIGNED_SECTION_ID) return t('sidebar.sectionUnassigned');
    return (
      sidebarSections.state.sections.find((section) => section.id === sectionId)?.name ??
      t('sidebar.sectionUnassigned')
    );
  }

  function openContextMenu(event: MouseEvent, conversationId: string): void {
    event.preventDefault();
    sectionMenu = null;
    connectContextMenu = null;
    teamContextMenu = null;
    renameCancelled = true;
    renamingSectionId = null;
    contextMenu = {
      x: Math.min(event.clientX, window.innerWidth - 220),
      y: Math.min(event.clientY, window.innerHeight - 220),
      conversationId,
    };
    moveMenu = null;
    creatingSection = false;
    sectionDraft = '';
  }

  function closeContextMenu(): void {
    contextMenu = null;
    connectContextMenu = null;
    teamContextMenu = null;
    moveMenu = null;
    creatingSection = false;
    sectionDraft = '';
    if (moveCloseTimer !== null) {
      clearTimeout(moveCloseTimer);
      moveCloseTimer = null;
    }
  }

  /** Connect 会话条目的右键菜单（移动到分组 / 从对话列表移除）。 */
  function openConnectContextMenu(event: MouseEvent, conversationId: string): void {
    event.preventDefault();
    sectionMenu = null;
    closeContextMenu();
    renameCancelled = true;
    renamingSectionId = null;
    connectContextMenu = {
      x: Math.min(event.clientX, window.innerWidth - 220),
      y: Math.min(event.clientY, window.innerHeight - 220),
      conversationId,
    };
  }

  /** team-server 条目（Bot / 真人）的右键菜单：只有「从对话列表移除」。 */
  function openTeamContextMenu(
    event: MouseEvent,
    target: TeamSidebarMenuTarget,
    label: string,
  ): void {
    event.preventDefault();
    sectionMenu = null;
    closeContextMenu();
    renameCancelled = true;
    renamingSectionId = null;
    teamContextMenu = {
      x: Math.min(event.clientX, window.innerWidth - 220),
      y: Math.min(event.clientY, window.innerHeight - 160),
      target,
      label,
    };
  }

  function openMoveMenu(anchor: HTMLElement): void {
    if (moveCloseTimer !== null) {
      clearTimeout(moveCloseTimer);
      moveCloseTimer = null;
    }
    const rect = anchor.getBoundingClientRect();
    const menuWidth = 208;
    let x = rect.right - 6;
    if (x + menuWidth > window.innerWidth - 8) x = Math.max(8, rect.left - menuWidth + 6);
    const rows = sectionLayout.groups.length + 1;
    const height = Math.min(320, rows * 32 + 52);
    let y = rect.top - 4;
    if (y + height > window.innerHeight - 8) y = Math.max(8, window.innerHeight - 8 - height);
    moveMenu = { x, y };
  }

  function scheduleCloseMoveMenu(): void {
    if (creatingSection) return;
    if (moveCloseTimer !== null) clearTimeout(moveCloseTimer);
    // 从「移动到」移进子菜单时，按钮的 pointerleave 会晚于子菜单的 pointerenter。
    // 延后看指针还在不在这两块上，避免子菜单刚打开就被收起。
    moveCloseTimer = setTimeout(() => {
      moveCloseTimer = null;
      if (creatingSection) return;
      const hovered = document.querySelector(
        '[data-testid="conversation-move-menu"]:hover, [data-testid="context-move-to"]:hover, [data-testid="connect-context-move-to"]:hover',
      );
      if (hovered) return;
      moveMenu = null;
    }, 120);
  }

  function cancelCloseMoveMenu(): void {
    if (moveCloseTimer !== null) {
      clearTimeout(moveCloseTimer);
      moveCloseTimer = null;
    }
  }

  function moveConversationTo(sectionId: string): void {
    if (connectContextMenu !== null) {
      sidebarSections.assignConnect(
        connectContextMenu.conversationId,
        sectionId === UNASSIGNED_SECTION_ID ? null : sectionId,
      );
      closeContextMenu();
      return;
    }
    if (!contextMenu || contextIsButler) return;
    sidebarSections.assign(contextMenu.conversationId, sectionId);
    closeContextMenu();
  }

  /** 点击 Connect 会话条目：打开（或切到）Connect 聊天页并选中该会话。 */
  function openConnectConversation(conversationId: string): void {
    shell.openConnectIm(conversationId);
  }

  /** 点击左栏顶部「收到好友请求」：打开叠加卡片弹框，并把看过的请求标记为已看（隐藏头像 / 通讯录角标；入口仍按待处理数显示）。 */
  function openFriendRequests(): void {
    connectFriendRequests.markSeen();
    friendRequestsOpen = true;
  }

  /** 右键置顶 / 取消置顶：只影响所在分组内的先后，立即生效。 */
  function togglePinFromContext(): void {
    if (!contextMenu || contextIsButler) return;
    sidebarSections.togglePin(contextMenu.conversationId);
    closeContextMenu();
  }

  function beginCreateSection(): void {
    creatingSection = true;
    sectionDraft = '';
    cancelCloseMoveMenu();
  }

  function confirmCreateSection(event?: Event): void {
    event?.preventDefault();
    if (connectContextMenu !== null) {
      const id = sidebarSections.createAndAssignConnect(
        sectionDraft,
        connectContextMenu.conversationId,
      );
      if (id === null) return;
      closeContextMenu();
      return;
    }
    if (!contextMenu || contextIsButler) return;
    const id = sidebarSections.createAndAssign(sectionDraft, contextMenu.conversationId);
    if (id === null) return;
    closeContextMenu();
  }

  function openSectionMenu(event: MouseEvent, sectionId: string): void {
    event.preventDefault();
    event.stopPropagation();
    if (sectionId === UNASSIGNED_SECTION_ID) return;
    closeContextMenu();
    // 键盘触发（Shift+F10 / 菜单键）时没有指针坐标：贴着标题按钮出现。
    let { clientX: x, clientY: y } = event;
    if (x === 0 && y === 0 && event.currentTarget instanceof HTMLElement) {
      const rect = event.currentTarget.getBoundingClientRect();
      x = rect.left + 8;
      y = rect.bottom;
    }
    sectionMenu = {
      x: Math.min(x, window.innerWidth - 200),
      y: Math.min(y, window.innerHeight - 160),
      sectionId,
    };
  }

  function focusSectionHeader(sectionId: string): void {
    void tick().then(() => {
      const header = [...document.querySelectorAll<HTMLElement>('[data-section-header]')].find(
        (element) => element.dataset.sectionId === sectionId,
      );
      header?.focus();
    });
  }

  /** 关闭分组菜单；restoreFocus 时焦点回到该分组标题（键盘用户不丢位置）。 */
  function closeSectionMenu(restoreFocus = true): void {
    if (sectionMenu === null) return;
    const { sectionId } = sectionMenu;
    sectionMenu = null;
    if (restoreFocus) focusSectionHeader(sectionId);
  }

  /** 分组菜单 / Connect 会话菜单共用的方向键焦点移动（Home / End / 上下）。 */
  function onMenuKeydown(event: KeyboardEvent): void {
    const menu = event.currentTarget;
    if (!(menu instanceof HTMLElement)) return;
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = menuFocusTarget(event.key, index, items.length);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  }

  const sectionMenuUp = $derived(
    sectionMenu === null
      ? undefined
      : sectionStepTarget(sidebarSections.state.order, sectionMenu.sectionId, 'up'),
  );
  const sectionMenuDown = $derived(
    sectionMenu === null
      ? undefined
      : sectionStepTarget(sidebarSections.state.order, sectionMenu.sectionId, 'down'),
  );

  /** 分组右键菜单「上移 / 下移」：拖拽排序的键盘替代。 */
  function moveSectionStep(direction: 'up' | 'down'): void {
    if (!sectionMenu) return;
    const { sectionId } = sectionMenu;
    const beforeId = sectionStepTarget(sidebarSections.state.order, sectionId, direction);
    if (beforeId === undefined) return;
    sidebarSections.move(sectionId, beforeId);
    closeSectionMenu();
  }

  function startRenameFromMenu(): void {
    if (!sectionMenu) return;
    renameDraft = sectionLabel(sectionMenu.sectionId);
    renameCancelled = false;
    renamingSectionId = sectionMenu.sectionId;
    // 焦点交给行内改名输入框（见上面的 renamingSectionId effect）。
    closeSectionMenu(false);
  }

  function commitRename(sectionId: string): void {
    if (renameCancelled || renamingSectionId !== sectionId) return;
    renamingSectionId = null;
    sidebarSections.rename(sectionId, renameDraft);
  }

  function cancelRename(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    renameCancelled = true;
    renamingSectionId = null;
  }

  function deleteSectionFromMenu(): void {
    if (!sectionMenu) return;
    sidebarSections.remove(sectionMenu.sectionId);
    closeSectionMenu(false);
    toast.success(t('sidebar.sectionDeleted'));
  }

  /**
   * 左栏实际渲染的分组：空分组整块隐藏（分组数据保留，见 `visibleSectionGroups`）。
   * 组名隐藏（只有「未指定」一组）时管家并进该组的同一列表渲染，此时即使组内没有
   * 普通对话也要留下这一组承载管家。
   */
  const sectionDisplayGroups = $derived(
    sectionLayout.showHeaders || butlerConversations.length === 0
      ? sectionLayout.groups.filter(
          (group) => (mixedGroupsById.get(group.id)?.count ?? group.conversations.length) > 0,
        )
      : sectionLayout.groups,
  );

  /** 拖拽区 items 与 sectionLayout 的同步：拖拽中外部重排（活动快照去抖提交、归属
   *  变化）不覆盖本地 items，否则 shadow 占位会被冲掉；结束后下一次同步自然对齐。 */
  $effect(() => {
    const next = sectionDisplayGroups;
    if (sectionDragging) return;
    sectionItems = next;
  });

  // 拖拽动画跟随系统「减少动态效果」设置（同工作台备忘/看板）。
  $effect(() => {
    if (typeof window === 'undefined') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotion = media.matches;
    const onChange = (): void => {
      reducedMotion = media.matches;
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  });

  /** 库不带 auto-scroll：拖拽期间靠近内容区上下边缘时继续滚动（沿用旧实现的手感）。 */
  function onSectionDragAutoScroll(event: MouseEvent): void {
    const scroller = document.querySelector<HTMLElement>('[data-slot="sidebar-content"]');
    if (scroller === null) return;
    const bounds = scroller.getBoundingClientRect();
    if (event.clientY < bounds.top + 28) scroller.scrollTop -= 10;
    else if (event.clientY > bounds.bottom - 28) scroller.scrollTop += 10;
  }

  function setSectionDragging(value: boolean): void {
    sectionDragging = value;
    if (value) window.addEventListener('mousemove', onSectionDragAutoScroll);
    else window.removeEventListener('mousemove', onSectionDragAutoScroll);
  }

  onDestroy(() => setSectionDragging(false));

  function onSectionConsider(event: CustomEvent<DndEvent<SectionGroup<ConversationView>>>): void {
    const info = event.detail.info;
    if (info.trigger === 'dragStopped') {
      sectionShadowHeight = null;
      setSectionDragging(false);
      return;
    }
    if (info.trigger === 'dragStarted') sectionShadowHeight = draggedElementHeight();
    sectionItems = event.detail.items;
    setSectionDragging(true);
  }

  function onSectionFinalize(event: CustomEvent<DndEvent<SectionGroup<ConversationView>>>): void {
    const info = event.detail.info;
    sectionShadowHeight = null;
    // 拖完浏览器会合成 click；先武装守卫，别让它触发折叠切换。
    if (info.source === 'pointer') sectionClickGuard.arm();
    const decision = anchorFromFinalize({
      items: event.detail.items,
      droppedId: info.id,
      info,
    });
    if (decision.kind === 'ignore') {
      if (info.trigger === 'droppedIntoAnother') sectionItems = stripShadow(event.detail.items);
      if (info.source !== 'keyboard') setSectionDragging(false);
      return;
    }
    const next = stripShadow(event.detail.items);
    // 比较基准用可见分组（拖拽区 items 的来源），空分组不参与，否则 noop 判定会错。
    const prevIds = sectionDisplayGroups.map((group) => group.id);
    sectionItems = next;
    if (
      !isNoopMove(
        prevIds,
        next.map((group) => group.id),
      )
    ) {
      sidebarSections.move(info.id, decision.beforeId);
    }
    if (info.source !== 'keyboard') setSectionDragging(false);
  }

  function onSectionClick(sectionId: string): void {
    if (sectionClickGuard.ignores()) return;
    // 折叠：只隐藏没有未读、没有执行中任务、不是当前打开的条目；已有隐藏条目时
    // 这一次点击是展开（store 里按隐藏集合是否为空判定）。presentIds 用于把「已不在
    // 组内」的陈旧隐藏 id 不当成折叠态（判定与渲染一致），并在折叠/展开时顺手清掉。
    const rows = mixedGroupsById.get(sectionId)?.rows ?? [];
    sidebarSections.toggle(
      sectionId,
      foldHideIds(rows.map(foldSignalOfRow)),
      rows.map((row) => row.id),
    );
  }

  /** 右键「项目详情」（WP6 §4 步骤 6）：进入该项目组并打开内容区的详情页。 */
  async function openProjectDetail(): Promise<void> {
    if (!contextMenu) return;
    const conversationId = contextMenu.conversationId;
    closeContextMenu();
    await chat.select(conversationId);
    shell.openProjectSettings();
  }

  function openRename(): void {
    const conversation = contextConversation;
    const bot = conversation?.bot ?? null;
    if (!bot || bot.status !== 'active') {
      closeContextMenu();
      return;
    }
    closeContextMenu();
    sidebarDialogs.openRename(bot);
  }

  async function copyConversationId(): Promise<void> {
    if (!contextMenu) return;
    await navigator.clipboard.writeText(contextMenu.conversationId);
    toast.success(t('sidebar.copiedConversationId'));
    closeContextMenu();
  }

  /**
   * 从对话列表移除（归档）：内容全留，会话仍在通讯录里可恢复。
   * 所有本地会话（含管家聊天）同一条路径：只写 `archived_at`，不删除任何数据。
   */
  async function removeFromContext(): Promise<void> {
    if (!contextMenu) return;
    const conversationId = contextMenu.conversationId;
    closeContextMenu();
    await chat.archiveConversation(conversationId);
    toast.success(t('sidebar.removedFromList'), { description: t('sidebar.removedFromListHint') });
  }

  /**
   * Connect 会话「从对话列表移除」：纯隐藏（sidebarHidden），不删本地聊天库里的任何
   * 数据，也不改映射表归属；从通讯录 / 搜索打开该会话时自动恢复。正在看的就是它时
   * 顺带收起聊天页（与本地会话归档后关闭当前会话同口径）。
   */
  function removeConnectFromContext(): void {
    if (connectContextMenu === null) return;
    const conversationId = connectContextMenu.conversationId;
    closeContextMenu();
    sidebarHidden.hide(connectEntryKey(conversationId));
    if (connectIm.selectedConversationId === conversationId) {
      connectIm.clearSelectedConversation(conversationId);
      if (shell.imOpen) shell.closeConnectIm();
    }
    toast.success(t('sidebar.removedFromList'), { description: t('sidebar.removedFromListHint') });
  }

  /**
   * team-server 条目（Bot / 真人会话行与名册行）「从对话列表移除」：纯隐藏（本地偏好），
   * 不碰团队服务端数据；从通讯录 / 搜索打开该会话（`chat.select`）时自动恢复。
   */
  function removeTeamFromContext(): void {
    if (teamContextMenu === null) return;
    const { target } = teamContextMenu;
    closeContextMenu();
    sidebarHidden.hide(teamSidebarMenuEntryKey(target));
    if (target.kind === 'conversation') {
      const ref = chat.currentRef;
      if (
        ref !== null &&
        serverHashOf(ref.source) === target.serverHash &&
        ref.id === target.conversationId
      ) {
        chat.close();
      }
    }
    toast.success(t('sidebar.removedFromList'), { description: t('sidebar.removedFromListHint') });
  }
</script>

<!-- 快捷键：Cmd/Ctrl+K 打开全局搜索在 App 根（全局，不依赖本组件挂载）。
     Esc 经层级仲裁（escape-layers）：右键菜单优先、其次「+」面板；有 bits-ui 弹框 /
     行内控件已处理的 Esc 不会再关它们。 -->

<!-- 右键菜单里的一行（同文件私有 snippet）。 -->
{#snippet contextItem(
  icon: LucideIcon,
  label: string,
  onclick: () => void,
  testid: string,
  destructive = false,
  disabled = false,
)}
  {@const Icon = icon as unknown as Component<{ class?: string }>}
  <button
    type="button"
    role="menuitem"
    class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent
      focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50
      {destructive ? 'text-destructive hover:text-destructive' : ''}"
    {disabled}
    {onclick}
    data-testid={testid}
  >
    <Icon class="size-3.5" />
    {label}
  </button>
{/snippet}

<!-- 工作台入口图标：无圆形底。 -->
{#snippet workbenchIcon()}
  <img
    src={workbenchIconLightUrl}
    alt=""
    class="size-10 shrink-0 object-contain dark:hidden"
    draggable="false"
    aria-hidden="true"
  />
  <img
    src={workbenchIconDarkUrl}
    alt=""
    class="hidden size-10 shrink-0 object-contain dark:block"
    draggable="false"
    aria-hidden="true"
  />
{/snippet}

<!-- 会话头像（展开/图标两模式共用）：项目组用成员头像堆叠，私聊用 Bot 头像，
     dm 用对端成员头像（T5；自我会话显示自己的显示名 / 头像，2026-11）。dm 的
     头像圆是 size-10（40px），外面套一个 size-12（48px）的定高容器——视觉上比
     之前小，但行高与 Bot 条目保持一致，不会因为换小头像而塌行。 -->
{#snippet conversationAvatar(conversation: ConversationView)}
  {#if conversation.type === 'dm'}
    {@const peer = teamContext.dmPeerView(conversation.peerPrincipalIds)}
    <span class="flex size-12 shrink-0 items-center justify-center">
      <MemberAvatar
        name={peer.pending ? '' : peer.title}
        avatar={peer.avatar}
        state={peer.state}
        class="size-10 text-base"
        testId="conversation-avatar"
      />
    </span>
  {:else if conversation.type === 'project'}
    <ProjectAvatarStack
      members={conversation.memberPreviews ?? []}
      leadBotId={conversation.leadBotId ?? null}
      class="size-11"
    />
  {:else}
    <BotAvatar
      botId={conversation.directBotId ?? conversation.id}
      name={conversation.bot?.name ?? conversation.directBotId ?? '?'}
      avatar={conversation.bot?.avatar ?? null}
      accentColor={conversation.bot?.accentColor ?? null}
      mask={conversation.bot?.avatarMask ?? null}
      padding={conversation.bot?.avatarPadding ?? null}
      class="size-12"
      fallbackClass="text-base"
      testId="conversation-avatar"
    />
  {/if}
{/snippet}

<!-- 分组负责人徽标 · 展开态：放在名字文字左侧、与名字同一行，只显示证件卡 icon（IdCard，无底色/圆形背景/阴影），
     尺寸（14px）与颜色跟随名字文字（text-sm）协调。只用非交互 span（不嵌 button，点它仍触发外层行按钮）。 -->
{#snippet groupLeaderBadgeInline()}
  <span
    class="inline-flex shrink-0 items-center justify-center text-amber-500 dark:text-amber-400"
    role="img"
    title={t('sidebar.groupLeaderBadgeTitle')}
    aria-label={t('sidebar.groupLeaderBadge')}
    data-testid="group-leader-badge"
  >
    <!-- MenuButton 的 [&_svg]:size-auto 会盖过 width/height 属性，这里用 ! 固定到 14px（与 text-sm 字高匹配）。 -->
    <IdCard size={14} strokeWidth={2.25} class="size-3.5! shrink-0" aria-hidden="true" />
  </span>
{/snippet}

<!-- 待确认权限卡片（头像右上角）：区别于第二行 meta 的小圆点与右上角任务 chip，
     做成带琥珀底色 / 描边 / ShieldAlert 图标的紧凑卡片，一眼可认作待审批；
     只用非交互 span（不嵌 button，点它仍触发外层行按钮）。positionClass 由调用方给
     （展开态相对头像容器且偏移留在 MenuButton 的 p-1 内、ring 不被 overflow-hidden
     裁剪；图标态传 null，由头像右上角的角标簇按流内排布、与任务徽标并排不重叠）。 -->
{#snippet pendingPermissionCard(count: number, positionClass: string | null)}
  <span
    class="{positionClass === null
      ? ''
      : `absolute ${positionClass}`} z-10 inline-flex h-[18px] min-w-[18px] items-center justify-center gap-0.5 rounded-[5px] border border-amber-500 bg-amber-400 px-1 text-[10px] leading-none font-bold text-amber-950 shadow-sm ring-2 ring-sidebar"
    role="img"
    title={t('sidebar.pendingBadge', { count })}
    aria-label={t('sidebar.pendingBadge', { count })}
    data-testid="pending-badge"
  >
    <ShieldAlert size={11} strokeWidth={2.5} aria-hidden="true" />
    <span>{pendingCardCountLabel(count)}</span>
  </span>
{/snippet}

<!-- 设置页分类条目（展开/图标两模式共用）：hover 与激活底色同对话条目取同一套
     token（展开态 SIDEBAR_ROW_ACTIVE_CLASS，图标态 SIDEBAR_ICON_ACTIVE_CLASS）。 -->
{#snippet settingsNavEntry(entry: SettingsNavEntry, iconMode: boolean)}
  {@const Icon = asIconComponent(entry.icon)}
  {@const active = settingsNavActive(entry.id)}
  {#if iconMode}
    <Tooltip.Root>
      <Tooltip.Trigger
        class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl
          transition-colors hover:bg-sidebar-accent {SIDEBAR_ICON_ACTIVE_CLASS}"
        data-active={active ? 'true' : undefined}
        aria-label={entry.label}
        onclick={() => selectSettingsSection(entry.id)}
        data-testid={`settings-nav-${entry.id}`}
      >
        <Icon class="size-5" />
        {#if entry.id === 'contacts' && friendRequestBadge !== ''}
          <span
            class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
            aria-label={friendRequestBadgeLabel}
            title={friendRequestBadgeLabel}
            data-testid="settings-nav-contacts-friend-badge">{friendRequestBadge}</span
          >
        {/if}
      </Tooltip.Trigger>
      <Tooltip.Content side="right" class="sidebar-no-select">{entry.label}</Tooltip.Content>
    </Tooltip.Root>
  {:else}
    <button
      type="button"
      class="flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm whitespace-nowrap text-muted-foreground transition-colors
        hover:bg-sidebar-accent hover:text-sidebar-accent-foreground
        data-active:font-medium data-active:text-sidebar-accent-foreground {SIDEBAR_ROW_ACTIVE_CLASS}"
      data-active={active ? 'true' : undefined}
      onclick={() => selectSettingsSection(entry.id)}
      data-testid={`settings-nav-${entry.id}`}
    >
      <Icon class="size-4" />
      <span class="min-w-0 flex-1 truncate">{entry.label}</span>
      {#if entry.id === 'contacts' && friendRequestBadge !== ''}
        <span
          class="ml-auto flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
          aria-label={friendRequestBadgeLabel}
          title={friendRequestBadgeLabel}
          data-testid="settings-nav-contacts-friend-badge">{friendRequestBadge}</span
        >
      {/if}
    </button>
  {/if}
{/snippet}

<!-- 设置页左栏分类列表：顶部「返回对话」退出设置（closeSettings 回到打开前的
     对话 / 工作台），「个人资料」下方是「KepCup Connect」与「扩展中心」，其下分隔线
     隔开设置分区。
     iconMode 是收窄到最小宽的图标形态（同一份清单只剩图标 + hover 提示）。 -->
{#snippet settingsNav(iconMode: boolean)}
  <div
    class="flex min-h-0 flex-col {iconMode ? 'items-center gap-1' : 'gap-0.5'}"
    data-testid="settings-nav"
  >
    {#if iconMode}
      <Tooltip.Root>
        <Tooltip.Trigger
          class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl
            transition-colors hover:bg-sidebar-accent"
          aria-label={t('settings.backToChats')}
          onclick={() => shell.closeSettings()}
          data-testid="settings-nav-back"
        >
          <ArrowLeft class="size-5" />
        </Tooltip.Trigger>
        <Tooltip.Content side="right" class="sidebar-no-select">{t('settings.backToChats')}</Tooltip.Content>
      </Tooltip.Root>
      <div role="separator" class="my-1 h-px w-6 shrink-0 bg-foreground/10"></div>
    {:else}
      <button
        type="button"
        class="flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-muted-foreground
          transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        onclick={() => shell.closeSettings()}
        data-testid="settings-nav-back"
      >
        <ArrowLeft class="size-4" />
        {t('settings.backToChats')}
      </button>
      <div role="separator" class="mx-1 my-2 h-px shrink-0 bg-foreground/10"></div>
    {/if}
    {#each settingsNavEntries as entry (entry.id)}
      {@render settingsNavEntry(entry, iconMode)}
      {#if entry.id === 'extension-center'}
        {#if iconMode}
          <div role="separator" class="my-1 h-px w-6 shrink-0 bg-foreground/10"></div>
        {:else}
          <div role="separator" class="mx-3 my-2 h-px shrink-0 bg-foreground/10"></div>
        {/if}
      {/if}
    {/each}
  </div>
{/snippet}

{#snippet moveSubmenu()}
  {#if moveMenu && (connectContextMenu !== null || (contextMenu !== null && !contextIsButler))}
    <div
      class="sidebar-no-select app-no-drag fixed z-50 w-52 rounded-xl border bg-popover p-1 shadow-xl"
      style="left: {moveMenu.x}px; top: {moveMenu.y}px;"
      role="group"
      aria-label={t('sidebar.moveTo')}
      use:mountAboveDragRegion
      onpointerenter={cancelCloseMoveMenu}
      onpointerleave={scheduleCloseMoveMenu}
      data-testid="conversation-move-menu"
    >
      <div class="max-h-80 overflow-y-auto">
        {#each sectionLayout.groups as group (group.id)}
          {@const current = moveMenuSectionId === group.id}
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent"
            onclick={() => moveConversationTo(group.id)}
            data-current={current ? 'true' : undefined}
            data-testid={group.id === UNASSIGNED_SECTION_ID
              ? 'context-move-unassigned'
              : `context-move-section-${group.id}`}
          >
            {#if current}
              <Check class="size-3.5 shrink-0" />
            {:else}
              <Folder class="size-3.5 shrink-0" />
            {/if}
            <span class="min-w-0 flex-1 truncate">{sectionLabel(group.id)}</span>
          </button>
        {/each}
      </div>
      <div class="my-1 h-px bg-border"></div>
      {#if creatingSection}
        <form class="flex items-center gap-1 px-1 py-1" onsubmit={confirmCreateSection}>
          <Input
            bind:value={sectionDraft}
            bind:ref={sectionNameInput}
            maxlength={SECTION_NAME_MAX}
            placeholder={t('sidebar.sectionNamePlaceholder')}
            class="h-8 min-w-0 flex-1 text-sm"
            data-testid="section-name-input"
          />
          <button
            type="submit"
            class="shrink-0 rounded-lg px-2 py-1.5 text-sm hover:bg-accent"
            data-testid="section-create-confirm"
          >
            {t('sidebar.createSectionConfirm')}
          </button>
        </form>
      {:else}
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent"
          onclick={beginCreateSection}
          data-testid="context-create-section"
        >
          <FolderPlus class="size-3.5" />
          {t('sidebar.createSection')}
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet connectKindIcon(kind: ConnectSidebarView['itemKind'])}
  {#if kind === 'official'}
    <BadgeCheck
      size={14}
      strokeWidth={2.25}
      class="size-3.5! shrink-0 text-emerald-600 dark:text-emerald-400"
      aria-hidden="true"
    />
  {:else if kind === 'bot'}
    <Bot
      size={14}
      strokeWidth={2.25}
      class="size-3.5! shrink-0 text-amber-500 dark:text-amber-400"
      aria-hidden="true"
    />
  {:else}
    <User
      size={14}
      strokeWidth={2.25}
      class="size-3.5! shrink-0 text-sky-600 dark:text-sky-400"
      aria-hidden="true"
    />
  {/if}
{/snippet}

<!-- Connect 会话条目类型标记（真人 / 数字员工 / 官方来源）：与名字同一行的小图标，
     无底色 / 阴影；title 与 aria-label 给出类型名。 -->
{#snippet connectKindBadge(kind: ConnectSidebarView['itemKind'])}
  <span
    class="inline-flex shrink-0 items-center"
    role="img"
    title={t(connectKindLabelKey(kind))}
    aria-label={t(connectKindLabelKey(kind))}
    data-testid="connect-kind-badge"
    data-connect-kind={kind}
  >
    {@render connectKindIcon(kind)}
  </span>
{/snippet}

<!-- Connect 会话头像：外层与本地会话行同规格（48px：size-12，条目高度不变）；有头像显示头像。
     无头像占位：真人好友（1:1）用备注名优先的显示名首字符（view.title 已在
     buildConnectSidebarViews 里按备注名优先解析，与 MemberAvatar 首字母占位一致）；
     自我会话 / 群聊 / 官方 / 数字员工仍用 icon 占位（与数字员工无头像时的图标占位一致）。
     真人侧（1:1 好友 / 自我会话 / 真人群聊）在 48px 外层内缩 4px（p-1），内层为 40px 圆形：
     Bot 预置头像自带透明边缘、视觉上小一圈，头像满框的真人条目会显得更大，内缩后视觉对齐。
     官方账号 / 数字员工保持 48px 满框；官方占位图标用金色 BadgeCheck，放大到 40px
     （size-10，约 2 倍），视觉上与其它条目的 40px 圆形头像等大。 -->
{#snippet connectAvatar(view: ConnectSidebarView)}
  {@const insetAvatar = view.itemKind !== 'official' && view.itemKind !== 'bot'}
  {@const realPerson = insetAvatar && view.conversationType !== 'group'}
  <span
    class="flex size-12 shrink-0 items-center justify-center {insetAvatar ? 'p-1' : ''}"
    aria-hidden="true"
  >
    {#if view.avatarUrl !== null && view.avatarUrl.trim() !== ''}
      <span
        class="flex size-full items-center justify-center overflow-hidden rounded-full bg-muted"
      >
        <img src={view.avatarUrl} alt="" class="size-full object-cover" draggable="false" />
      </span>
    {:else}
      <!-- 真人（1:1 好友 / 自我会话）无头像占位：圆形反色背景（亮色深底浅图标、
           暗色浅底深图标），随明暗主题自动切换，避免 bg-muted 融进背景不显眼。
           群聊 / 官方 / 数字员工占位保持原 bg-muted 样式（不属于真人好友头像）。 -->
      <span
        class="flex size-full items-center justify-center rounded-full {realPerson
          ? 'bg-foreground text-background'
          : 'bg-muted text-muted-foreground'}"
      >
        {#if view.conversationType === 'group'}
          <Users class="size-5! shrink-0" />
        {:else if view.itemKind === 'official'}
          <BadgeCheck class="size-10! shrink-0 text-amber-500 dark:text-amber-400" />
        {:else if view.itemKind === 'bot'}
          <Bot class="size-5! shrink-0" />
        {:else if view.conversationType === 'direct'}
          <span class="text-sm font-medium" data-testid="connect-avatar-initial"
            >{contactInitial(view.title)}</span
          >
        {:else}
          <User class="size-5! shrink-0" />
        {/if}
      </span>
    {/if}
  </span>
{/snippet}

<!-- Connect（真人即时通讯）会话行：与本地对话行同层渲染，带类型标记与未读 /
     预览，右键只提供「移动到」分组（复用同一子菜单）。 -->
{#snippet connectRow(view: ConnectSidebarView)}
  {@const active = isConnectRowActive(sidebarSelection, view.conversationId)}
  <!-- 自我会话（type=self）直接显示自己的用户名：渲染自己的头像（无头像时 icon 占位），
       不显示类型徽标。 -->
  {@const selfEntry = view.conversationType === 'self'}
  <Sidebar.MenuItem>
    <div
      class="app-no-drag group/conversation relative flex w-full items-center"
      role="presentation"
      oncontextmenu={(event) => openConnectContextMenu(event, view.conversationId)}
      data-testid={`connect-row-${view.conversationId}`}
      data-item-kind={view.itemKind}
      data-connect-self={selfEntry ? 'true' : undefined}
    >
      <Sidebar.MenuButton
        class="h-auto min-w-0 flex-1 cursor-pointer gap-2 rounded-lg p-1 {SIDEBAR_ROW_ACTIVE_CLASS} [&_svg]:size-auto"
        isActive={active}
        onclick={() => openConnectConversation(view.conversationId)}
        data-testid={`connect-item-${view.conversationId}`}
      >
        <span class="relative inline-flex shrink-0">
          {@render connectAvatar(view)}
        </span>
        <span class="grid min-w-0 flex-1 gap-0.5 text-left leading-tight">
          <span class="flex min-w-0 items-center justify-between gap-1">
            <span class="flex min-w-0 flex-1 items-center gap-1">
              {#if !selfEntry}
                {@render connectKindBadge(view.itemKind)}
              {/if}
              <span class="min-w-0 truncate text-sm" data-testid="connect-name">
                {view.title}
              </span>
            </span>
          </span>
          {#if view.preview.length > 0 || view.unreadCount > 0}
            <span class="flex min-h-4 min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {#if view.unreadCount > 0}
                <span
                  class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-medium text-white tabular-nums"
                  data-testid="connect-unread"
                >
                  {connectUnreadBadgeText(view.unreadCount)}
                </span>
              {/if}
              {#if view.preview.length > 0}
                <span class="truncate" data-testid="connect-preview">{view.preview}</span>
              {/if}
            </span>
          {/if}
        </span>
      </Sidebar.MenuButton>
    </div>
  </Sidebar.MenuItem>
{/snippet}

{#snippet conversationRow(conversation: ConversationView)}
  <!-- 预览行只在有内容（预览文本或未读/执行中信号）时渲染：
       什么都没有的条目只剩名称一行，与头像垂直居中。待确认权限不再占第二行，
       改在头像右上角渲染权限卡片。 -->
  {@const preview = previewOf(conversation)}
  {@const previewView = parseConversationPreview(preview)}
  {@const pendingCount = permissions.pendingCountOf(conversation.id)}
  {@const showMetaRow =
    preview.length > 0 ||
    ((conversation.unreadCount ?? 0) > 0 && !chat.isViewing(conversation.id)) ||
    ((chat.mentionCounts[conversation.id] ?? 0) > 0 && !chat.isViewing(conversation.id)) ||
    (conversation.runningBotIds?.length ?? 0) > 0}
  <!-- 进行中任务数只挂单聊 Bot 行：任务按 Bot 归属、跨对话聚合，dm / 项目组
       行没有「一个 Bot 的任务」语义（判定与图标态共用 activeTaskBotIdOf）。 -->
  {@const taskBotId = activeTaskBotIdOf(conversation)}
  {@const activeTaskCount = taskBotId === null ? 0 : botActiveTasks.countFor(taskBotId)}
  {@const leaderBadge = groupLeaderBadgePlacement({
    expanded: true,
    groupLeader: isConversationGroupLeader(sidebarSections.state, conversation),
  })}
  <Sidebar.MenuItem>
    <!-- relative：任务徽标在 MenuButton 之外绝对定位（<button> 不能嵌 <button>）。
         app-no-drag：整栏是窗口拖拽区（见 Sidebar.Root），这层带 oncontextmenu，
         不让它落在 drag 矩形里；按钮本身由 app.css 的 drag 区交互元素规则兜底。 -->
    <div
      class="app-no-drag group/conversation relative flex w-full items-center"
      role="presentation"
      oncontextmenu={(event) => openContextMenu(event, conversation.id)}
      ondblclick={(event) => {
        if (detachedBotWindowRequest(conversation, ENDPOINT_KIND) === null) return;
        event.preventDefault();
        void openBotInWindow(conversation);
      }}
      data-testid={`conversation-row-${conversation.id}`}
      data-item-kind={localConversationItemKind(conversation)}
    >
      <!-- [&_svg]:size-auto 解开 MenuButton 基础样式 [&_svg]:size-4 的钉死：
           否则预置头像 svg 被压成 16px，盖过自身的 size-full。
           激活态背景本地覆盖：--sidebar-accent 与 hover 共用、对比不够。
           底色 token 集中在 sidebar-active-class.ts，工作台入口与本条目共用一套
           （SIDEBAR_ROW_ACTIVE_CLASS），别再在这里内联字面量。 -->
      <Sidebar.MenuButton
        class="h-auto min-w-0 flex-1 cursor-pointer gap-2 rounded-lg p-1 {SIDEBAR_ROW_ACTIVE_CLASS} [&_svg]:size-auto"
        isActive={activeConversationId === conversation.id}
        onclick={() => void selectConversation(conversation.id)}
        data-testid={`conversation-item-${conversation.id}`}
      >
        <span class="relative inline-flex shrink-0">
          {@render conversationAvatar(conversation)}
          {#if pendingCount > 0}
            {@render pendingPermissionCard(pendingCount, '-top-px -right-px')}
          {/if}
        </span>
        <span class="grid min-w-0 flex-1 gap-0.5 text-left leading-tight">
          <span class="flex min-w-0 items-center justify-between gap-1">
            <span class="flex min-w-0 flex-1 items-center gap-1">
              {#if leaderBadge.visible}
                {@render groupLeaderBadgeInline()}
              {/if}
              <span class="min-w-0 truncate text-sm" data-testid="conversation-name">
                {#if isNamePending(conversation)}
                  <span
                    class="inline-block h-3.5 w-24 animate-pulse rounded bg-muted align-middle"
                    aria-hidden="true"
                    data-testid="conversation-name-loading"
                  ></span>
                {:else}
                  {nameOf(conversation)}
                {/if}
              </span>
            </span>
            <!-- mr-8：把右侧图标簇让开右上角的任务徽标 chip（绝对定位，宽度向左展开）。 -->
            <span class="flex shrink-0 items-center gap-1 pr-2 {activeTaskCount > 0 ? 'mr-8' : ''}">
              {#if isConversationPinned(sidebarSections.state, conversation.id)}
                <Pin
                  size={12}
                  class="mr-1 shrink-0 rotate-[30deg] text-muted-foreground"
                  aria-hidden="true"
                  data-testid="conversation-pinned"
                />
              {/if}
            </span>
          </span>
          <!-- min-h-4 仅在有内容时撑住一行高度；空条目整行不渲染。 -->
          {#if showMetaRow}
            <span class="flex min-h-4 min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {#if (conversation.unreadCount ?? 0) > 0 && !chat.isViewing(conversation.id)}
                <span
                  class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] text-primary-foreground"
                  data-testid="unread-badge"
                >
                  {conversation.unreadCount}
                </span>
              {/if}
              <!-- @ 提及角标（DEV-146：web 团队上下文经本机列表渲染的团队会话与
               团队切片同口径）；单用户本机无提及计数，恒不渲染。 -->
              {#if (chat.mentionCounts[conversation.id] ?? 0) > 0 && !chat.isViewing(conversation.id)}
                <span
                  class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground"
                  title={t('team.mentionBadge')}
                  data-testid="mention-badge"
                >
                  @{chat.mentionCounts[conversation.id]}
                </span>
              {/if}
              {#if (conversation.runningBotIds?.length ?? 0) > 0}
                <span
                  class="size-2 shrink-0 animate-pulse rounded-full bg-emerald-500"
                  title={t('sidebar.runningSuffix')}
                  data-testid="running-dot"
                ></span>
              {/if}
              {#if preview.length > 0}
                {#if previewView.kind === 'task'}
                  <!-- 任务卡预览：emoji 换成与右上角进行中任务徽标一致的 ListTodo。 -->
                  <span class="flex min-w-0 items-center gap-1" data-testid="conversation-preview">
                    <ListTodo size={12} class="shrink-0" aria-hidden="true" />
                    <span class="truncate">{previewView.text}</span>
                  </span>
                {:else}
                  <span class="truncate" data-testid="conversation-preview">
                    {previewView.text}
                  </span>
                {/if}
              {/if}
            </span>
          {/if}
        </span>
      </Sidebar.MenuButton>
      {#if activeTaskCount > 0}
        <!-- 进行中任务数（与 RightPanel「任务」tab 同口径）：只在 >0 时出现，0 不占位。
             hover 提示「有 X 个任务正在执行」；点击 = 打开该 Bot 对话 + 展开右栏
             「任务」tab。chip 底色取该 Bot 强调色；前景按 avatarOnFillForeground：
             非 auto 色一律白，auto（mono）随主题取反。 -->
        {@const badgePaint = activeTaskBadgePaint(
          conversation.bot?.accentColor ?? null,
          conversation.bot?.avatar ?? null,
        )}
        <Tooltip.Root>
          <Tooltip.Trigger
            class="absolute top-1 right-2 flex h-4 cursor-pointer items-center gap-0.5 rounded-full px-1.5
              text-[10px] leading-none font-medium focus-visible:ring-2 focus-visible:outline-none"
            style="background: {badgePaint.background}; color: {badgePaint.foreground};"
            aria-label={t('sidebar.activeTaskBadge', { count: activeTaskCount })}
            onclick={() => void openTasksTab(conversation.id)}
            data-testid="bot-task-badge"
          >
            <ListTodo size={12} aria-hidden="true" />
            {activeTaskCount}
          </Tooltip.Trigger>
          <Tooltip.Content side="right" align="center" class="sidebar-no-select">
            {t('sidebar.activeTaskBadge', { count: activeTaskCount })}
          </Tooltip.Content>
        </Tooltip.Root>
      {/if}
    </div>
  </Sidebar.MenuItem>
{/snippet}

<!-- 用户菜单（头像 + 下拉）：桌面 / 其它端点挂在左栏底部 footer（向上弹）；
     团队 Web 端挂在顶部左上角原品牌 logo 位（向下弹），底部不再重复。 -->
{#snippet userMenu(side: 'top' | 'bottom', align: 'start' | 'center')}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      <!-- 参考 Grok Bot：只有一枚圆形头像，不带文字与底色。头部在拖拽区内，
           加 app-no-drag（web 端点无窗口拖拽，class 无副作用）。 -->
      <button
        type="button"
        class="app-no-drag relative z-10 flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-accent/50"
        aria-label={t('menu.settings')}
        title={settingsStore.userDisplayName}
        onclick={() => connectFriendRequests.markSeen()}
        data-testid="user-menu-trigger"
      >
        <UserAvatar class="size-8" testId="user-menu-avatar" />
        {#if friendRequestBadge !== ''}
          <span
            class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
            aria-label={friendRequestBadgeLabel}
            title={friendRequestBadgeLabel}
            data-testid="user-menu-friend-request-badge">{friendRequestBadge}</span
          >
        {/if}
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Content {side} {align} class="sidebar-no-select min-w-40">
      <!-- 连接手机（D96）：拉起配对二维码小窗；未开启远程遥控时小窗先出
           「勾选即开启」门槛（见 RemotePairDialog）。桌面端点专属——web 端点
           本来就在浏览器里，手机访问同一网址即可。 -->
      {#if ENDPOINT_KIND === 'desktop'}
        <DropdownMenu.Item onclick={() => remotePairing.request()} data-testid="menu-connect-phone">
          <Smartphone aria-hidden="true" />
          {t('menu.connectPhone')}
        </DropdownMenu.Item>
      {/if}
      <DropdownMenu.Item
        onclick={() => clientNameDialog.openDialog()}
        data-testid="menu-device-name"
      >
        <MonitorSmartphone aria-hidden="true" />
        {t('menu.deviceName')}
      </DropdownMenu.Item>
      <!-- 团队服务器（62.08）：设置页 → 「团队服务器」独立分区的连接卡。
           与连接卡同口径：web 端点无 platform.teamServers，不渲染入口。 -->
      {#if ENDPOINT_KIND === 'desktop'}
        <DropdownMenu.Item
          onclick={() => shell.openSettings('team-server', 'team-server-connection')}
          data-testid="menu-team-server"
        >
          <Server aria-hidden="true" />
          {t('menu.teamServer')}
        </DropdownMenu.Item>
      {/if}
      <!-- KepCup Connect（桌面端点专属）：直达设置页「KepCup Connect」分区，
           与团队服务器同属桌面专属外部连接入口；文案复用设置分区标题 key。 -->
      {#if connectMenuVisible}
        <DropdownMenu.Item
          onclick={() => shell.openSettings('connect')}
          data-testid="menu-kepcup-connect"
        >
          <Cable aria-hidden="true" />
          {t('settings.navConnect')}
        </DropdownMenu.Item>
      {/if}
      <!-- 系统消息（桌面端点专属，随 Connect 能力可用性门控）：官方账号会话不进左栏
           列表，底部通知圆钮只在有未读时显示（看完即隐藏）；这里常驻一个入口，
           打开官方会话查看历史消息。无官方会话时不渲染。 -->
      {#if officialMessagesTarget !== null}
        {@const official = officialMessagesTarget}
        <DropdownMenu.Item
          onclick={() => openConnectConversation(official.conversationId)}
          data-testid="menu-system-messages"
        >
          <Bell aria-hidden="true" />
          {t('menu.systemMessages')}
        </DropdownMenu.Item>
      {/if}
      <!-- 设置离开（62.01 S12）独立成组：上方分割线把它与设备操作隔开
           （下方既有分割线隔开导航区；分割线随条目一起条件渲染）。 -->
      {#if awayState.activeSource() !== null}
        <DropdownMenu.Separator />
        <DropdownMenu.Item onclick={() => shell.openSettings('team')} data-testid="menu-away">
          <Moon aria-hidden="true" />
          {awayState.isAway(awayState.activeSource()!) ? t('team.awayClear') : t('team.awaySet')}
        </DropdownMenu.Item>
      {/if}
      <DropdownMenu.Separator />
      <DropdownMenu.Item onclick={() => shell.openSettings('general')} data-testid="menu-settings">
        <Settings2 aria-hidden="true" />
        {t('menu.settings')}
      </DropdownMenu.Item>
      <DropdownMenu.Item
        onclick={() => {
          connectFriendRequests.markSeen();
          shell.openSettings('contacts');
        }}
        data-testid="menu-contacts"
      >
        <BookUser aria-hidden="true" />
        {t('menu.contacts')}
        {#if friendRequestBadge !== ''}
          <span
            class="ml-auto flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
            aria-label={friendRequestBadgeLabel}
            title={friendRequestBadgeLabel}
            data-testid="menu-contacts-friend-badge">{friendRequestBadge}</span
          >
        {/if}
      </DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/snippet}

<!-- relative：右缘调宽手柄的定位基准；拖拽中不加 width 过渡（跟手），
     松手吸附/复位时恢复平滑动画。
     app-drag：整栏都是窗口拖拽面（列表下方留白、分组间隙、footer 背景都能
     拖窗口；列表滚动条槽与调宽手柄除外，见下方 Sidebar.Content / wrapper）。
     栏内交互元素由 app.css 的「drag 区交互元素」规则统一 no-drag，自定义可点
     容器自己挂 app-no-drag。 -->
<Sidebar.Root
  collapsible="none"
  class="sidebar-no-select app-drag relative border-r {windowCornerRadius > 0
    ? 'sidebar-window-corners'
    : ''} {sidebarLayout.transitionClass}"
  style="--sidebar-window-corner-radius: {windowCornerRadius}px"
  data-testid="sidebar"
>
  <!-- 头部：拖拽区 + 搜索/新增。macOS 红绿灯让出左侧空间；win/linux 左上放
       品牌 logo（无背景稿，明暗主题各一，按 html.dark 切换——工作台入口
       图标同口径），搜索/「+」贴右；图标模式下按钮整体隐藏，mac 剩红绿灯
       拖拽区、win/linux 剩 logo + 三键。
       团队 Web 端（remote）宽屏左上角不渲染品牌 logo，换成用户头像菜单（底部
       footer 不再重复）；该形态下图标模式也要渲染头部（只有头像）。
       win/linux 图标模式（collapsed）logo 一起隐藏，但保留一条空白拖拽带：
       第一个 Bot 头像不顶到上缘，空白处可拖动窗口（20px，比 window-drag-band
       的 40px 兜底带收窄一半，免得头像过分下移）。 -->
  <!-- relative z-50：面板 backdrop（fixed z-40）盖不住头部，「+」在面板开着时仍可点。 -->
  {#if isMac || !collapsed || userMenuInHeader}
    <div
      class="app-drag relative z-50 flex h-14 shrink-0 items-center gap-2 pr-2 {narrow
        ? 'wco-inset-end'
        : ''} {isMac ? (collapsed ? 'pl-0' : 'pl-20') : 'pl-4'}"
    >
      {#if userMenuInHeader}
        <!-- 团队 Web 端：应用 logo 拿掉，左上角在 logo 位放用户头像菜单。 -->
        {@render userMenu('bottom', 'start')}
      {:else if !isMac}
        <!-- 在 drag 区内不做按钮：按住 logo 拖动窗口是自然行为。深浅两稿各自只
           在对应主题渲染（dark:hidden / dark:block，与 workbenchIcon 同口径）。 -->
        <img
          src={logoLightUrl}
          alt=""
          draggable="false"
          class="h-4.5 shrink-0 object-contain dark:hidden"
          data-testid="sidebar-app-logo"
        />
        <img
          src={logoDarkUrl}
          alt=""
          draggable="false"
          class="hidden h-4.5 shrink-0 object-contain dark:block"
          data-testid="sidebar-app-logo"
        />
      {/if}
      {#if !collapsed}
        <div class="flex-1"></div>
        <Button
          variant="ghost"
          size="icon"
          class="app-no-drag size-9 rounded-full border border-border bg-background
          text-muted-foreground shadow-none hover:text-foreground"
          onclick={openGlobalSearch}
          aria-label={t('search.open')}
          title={t('search.open')}
          data-testid="sidebar-search-button"
        >
          <Search class="size-5" />
        </Button>
        <!-- 「+」新增面板（D128 曾对 web 团队直连端点整体移除——服务端 Bot /
             项目组由管理员在 console 创建；2026-11 加好友入口回归，按钮恢复，
             面板内 bot-create 条目仍按 surfaces 门控隐藏）。 -->
        <Button
          variant="ghost"
          size="icon"
          class="app-no-drag size-9 rounded-full border border-border bg-background
          text-muted-foreground shadow-none hover:text-foreground"
          onclick={() => (plusOpen = true)}
          aria-label={t('sidebar.startChatTitle')}
          title={t('sidebar.startChatTitle')}
          data-testid="new-chat-button"
        >
          <Plus class="size-5" />
        </Button>
      {/if}
    </div>
  {:else}
    <!-- win/linux 图标模式：空带即整条拖拽区，不排任何内容。 -->
    <div class="app-drag relative z-50 h-5 shrink-0"></div>
  {/if}

  <!-- app-no-drag：滚动容器本身不拖窗口——右侧滚动条槽（thin 滚动条约 11px）
       不能被 drag 矩形盖住，否则拖滚动条会变成拖窗口。内容区在下层再挂回
       app-drag（见内层 wrapper），滚动条槽仍归容器 no-drag。原来容器上的 px-2
       移到 wrapper 的 pl-2：wrapper 的 drag 矩形因此覆盖左内边距，右缘止于
       滚动条槽（内容盒宽度已扣除滚动条）。 -->
  <Sidebar.Content class="app-no-drag">
    <!-- 内容区拖拽面：列表不在视口内时 min-h-full 撑满滚动视口，列表下方留白
         也能拖窗口；滚动条槽在内容盒之外，保持 no-drag。交互元素由 app.css 的
         「drag 区交互元素」规则统一 no-drag；带事件的自定义容器自己挂 app-no-drag。
         shrink-0：列表超长时保持内容高度（不能被 flex 压回视口高），否则滚动后
         底部行的间隙会掉出 drag 矩形。 -->
    <div class="app-drag flex min-h-full w-full shrink-0 flex-col pl-2">
      <Sidebar.Group>
        <Sidebar.GroupContent>
          {#if settingsPage}
            <!-- 设置页接管左栏：分类列表替换对话列表（工作台入口一并隐藏）。 -->
            {@render settingsNav(collapsed)}
          {:else}
            {#if pendingFriendRequestCount > 0}
              <!-- 收到好友请求：左栏顶部只显示这一个入口条目（不逐条展开），点击打开叠加卡片弹框。
                   显示条件只看收到的待处理请求数，与 markSeen() 的未看角标无关（处理完才消失）。 -->
              {#if collapsed}
                <Sidebar.Menu class="items-center">
                  <Sidebar.MenuItem class="w-auto">
                    <Tooltip.Root>
                      <Tooltip.Trigger
                        class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl
                          transition-colors hover:bg-sidebar-accent {SIDEBAR_ICON_ACTIVE_CLASS}"
                        aria-label={t('contacts.friendRequestsBadge', {
                          count: pendingFriendRequestCount,
                        })}
                        onclick={openFriendRequests}
                        data-testid="sidebar-friend-requests"
                      >
                        <UserPlus class="size-5" aria-hidden="true" />
                        <span
                          class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] leading-none font-medium text-white tabular-nums"
                          data-testid="sidebar-friend-requests-count"
                        >
                          {pendingFriendRequestBadge}
                        </span>
                      </Tooltip.Trigger>
                      <Tooltip.Content side="right" class="sidebar-no-select">
                        {t('contacts.friendRequestsEntry')}
                      </Tooltip.Content>
                    </Tooltip.Root>
                  </Sidebar.MenuItem>
                </Sidebar.Menu>
              {:else}
                <Sidebar.Menu>
                  <Sidebar.MenuItem>
                    <Sidebar.MenuButton
                      class="h-auto min-w-0 flex-1 cursor-pointer gap-2 rounded-lg p-1 {SIDEBAR_ROW_ACTIVE_CLASS}"
                      onclick={openFriendRequests}
                      data-testid="sidebar-friend-requests"
                    >
                      <span
                        class="flex size-12 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400"
                        aria-hidden="true"
                      >
                        <UserPlus class="size-5" aria-hidden="true" />
                      </span>
                      <span class="min-w-0 flex-1 truncate text-left text-sm">
                        {t('contacts.friendRequestsEntry')}
                      </span>
                      <span
                        class="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-destructive px-1.5 text-[10px] font-medium text-white tabular-nums"
                        data-testid="sidebar-friend-requests-count"
                      >
                        {pendingFriendRequestBadge}
                      </span>
                    </Sidebar.MenuButton>
                  </Sidebar.MenuItem>
                </Sidebar.Menu>
              {/if}
            {/if}
            {#if !narrow && workbenchNavVisible}
              <!-- 工作台入口（D90）：管家之上，不参与分组；图标模式只剩图标。关闭时入口与分隔线一并隐藏。 -->
              {#if collapsed}
                <Sidebar.Menu class="items-center">
                  <Sidebar.MenuItem class="w-auto">
                    <Tooltip.Root>
                      <Tooltip.Trigger
                        class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl
                      transition-colors hover:bg-sidebar-accent {SIDEBAR_ICON_ACTIVE_CLASS}"
                        data-active={workbenchActive ? 'true' : undefined}
                        aria-label={t('sidebar.workbench')}
                        onclick={() => shell.openWorkbench()}
                        data-testid="workbench-nav"
                      >
                        {@render workbenchIcon()}
                      </Tooltip.Trigger>
                      <Tooltip.Content side="right" class="sidebar-no-select">{t('sidebar.workbench')}</Tooltip.Content>
                    </Tooltip.Root>
                  </Sidebar.MenuItem>
                </Sidebar.Menu>
              {:else}
                <Sidebar.Menu>
                  <Sidebar.MenuItem>
                    <Sidebar.MenuButton
                      class="h-auto min-w-0 flex-1 cursor-pointer gap-2 rounded-lg px-2 py-1 {SIDEBAR_ROW_ACTIVE_CLASS}
                    [&_svg]:size-auto"
                      isActive={workbenchActive}
                      onclick={() => shell.openWorkbench()}
                      data-testid="workbench-nav"
                    >
                      {@render workbenchIcon()}
                      <span class="min-w-0 flex-1 truncate text-left text-sm">
                        {t('sidebar.workbench')}
                      </span>
                    </Sidebar.MenuButton>
                  </Sidebar.MenuItem>
                </Sidebar.Menu>
              {/if}
              <!-- 不用 Sidebar.Separator：其 data-horizontal 样式对不上 bits-ui 的
               data-orientation，h-px 不生效会塌成 0 高；sidebar-border 在亮色侧栏也几乎看不出。 -->
              <div
                role="separator"
                class="mx-1 my-2 h-px shrink-0 bg-foreground/10"
                data-testid="workbench-nav-separator"
              ></div>
            {/if}
            {#if !hasVisibleConversations}
              {#if !collapsed}
                <p class="px-3 py-2 text-xs text-muted-foreground">{t('sidebar.chatsEmpty')}</p>
              {/if}
            {:else if collapsed}
              <!-- 图标模式：只剩头像，名称/预览走 hover 提示；角标簇锚在头像右上角，
               从左到右排「待确认 / @提及 / 未读（待确认优先于提及、未读）→ 进行中任务数」：
               任务徽标始终贴最右的头像右上角，其余角标出现时自动让位到它左侧，互不遮挡。 -->
              {#each iconGroups as group, groupIndex (group.id)}
                <!-- 组名在图标模式隐藏，分组之间用分隔线区分（同工作台下方的分隔线）。 -->
                {#if groupIndex > 0}
                  <div
                    role="separator"
                    class="mx-3 my-2 h-px shrink-0 bg-foreground/10"
                    data-testid="sidebar-group-separator"
                  ></div>
                {/if}
                <Sidebar.Menu class="items-center">
                  {#each group.rows as row (`${row.kind}:${row.id}`)}
                    {#if row.kind === 'conversation'}
                      {@const conversation = row.conversation}
                      {@const pendingCount = permissions.pendingCountOf(conversation.id)}
                      {@const taskBotId = activeTaskBotIdOf(conversation)}
                      {@const activeTaskCount =
                        taskBotId === null ? 0 : botActiveTasks.countFor(taskBotId)}
                      <Sidebar.MenuItem class="w-auto">
                        <Tooltip.Root>
                          <Tooltip.Trigger
                            class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl
                        transition-colors hover:bg-sidebar-accent {SIDEBAR_ICON_ACTIVE_CLASS}"
                            data-active={activeConversationId === conversation.id
                              ? 'true'
                              : undefined}
                            onclick={() => void selectConversation(conversation.id)}
                            ondblclick={(event) => {
                              if (detachedBotWindowRequest(conversation, ENDPOINT_KIND) === null)
                                return;
                              event.preventDefault();
                              void openBotInWindow(conversation);
                            }}
                            oncontextmenu={(event) => openContextMenu(event, conversation.id)}
                            data-testid={`conversation-item-${conversation.id}`}
                            data-item-kind={localConversationItemKind(conversation)}
                          >
                            {@render conversationAvatar(conversation)}
                            {#if (conversation.runningBotIds?.length ?? 0) > 0}
                              <span
                                class="absolute right-0.5 bottom-0.5 size-2.5 animate-pulse rounded-full bg-emerald-500 ring-2 ring-sidebar"
                                title={t('sidebar.runningSuffix')}
                                data-testid="running-dot"
                              ></span>
                            {/if}
                            <!-- 头像右上角角标簇：锚在头像右上角（-top-0.5 -right-0.5，留在
                              Sidebar.Group 的 p-1 内、不被滚动容器裁剪），多个信号并存时向右
                              对齐向左排开；最大宽度（待确认卡片 + 任务徽标）仍落在侧栏最小宽
                              80px 内。非交互 span，点击仍触发外层头像按钮（选中对话）。 -->
                            <span
                              class="absolute -top-0.5 -right-0.5 z-10 flex items-center gap-0.5"
                              data-testid="conversation-corner-badges"
                            >
                              {#if pendingCount > 0}
                                {@render pendingPermissionCard(pendingCount, null)}
                                <!-- @ 提及角标（DEV-146）：优先于未读数，与团队切片窄行同款。 -->
                              {:else if (chat.mentionCounts[conversation.id] ?? 0) > 0 && !chat.isViewing(conversation.id)}
                                <span
                                  class="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground"
                                  title={t('team.mentionBadge')}
                                  data-testid="mention-badge"
                                >
                                  @{chat.mentionCounts[conversation.id]}
                                </span>
                              {:else if (conversation.unreadCount ?? 0) > 0 && !chat.isViewing(conversation.id)}
                                <span
                                  class="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] text-primary-foreground"
                                  data-testid="unread-badge"
                                >
                                  {conversation.unreadCount}
                                </span>
                              {/if}
                              {#if activeTaskCount > 0 && taskBotId !== null}
                                {@const badgePaint = activeTaskBadgePaint(
                                  conversation.bot?.accentColor ?? null,
                                  conversation.bot?.avatar ?? null,
                                )}
                                <!-- 进行中任务数徽标（图标态）：放在簇最右 = 头像右上角；
                                 与宽态 chip 同配色（Bot 强调色底 / 对比前景），紧凑圆形只放数字，
                                 数字仍可读；ring-sidebar 把它从头像上分离出来，不挡头像视觉主体。 -->
                                <span
                                  class="flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-none font-medium tabular-nums ring-2 ring-sidebar"
                                  style="background: {badgePaint.background}; color: {badgePaint.foreground};"
                                  title={t('sidebar.activeTaskBadge', { count: activeTaskCount })}
                                  aria-label={t('sidebar.activeTaskBadge', {
                                    count: activeTaskCount,
                                  })}
                                  data-testid="bot-task-badge"
                                >
                                  {activeTaskCount}
                                </span>
                              {/if}
                            </span>
                          </Tooltip.Trigger>
                          <!-- 套件浮层基类是 inline-flex（横排）：这里改列方向，
                           名称一行、单行预览一行，超宽各自截断（上限 16rem）。 -->
                          <Tooltip.Content
                            side="right"
                            class="sidebar-no-select flex max-w-64 flex-col items-stretch gap-0.5"
                          >
                            <span class="truncate text-sm">
                              {isNamePending(conversation) ? '' : nameOf(conversation)}
                            </span>
                            {#if previewOf(conversation).length > 0}
                              {@const tipPreview = parseConversationPreview(
                                previewOf(conversation),
                              )}
                              <span
                                class="flex max-w-full min-w-0 items-center gap-1 text-xs opacity-80"
                              >
                                {#if tipPreview.kind === 'task'}
                                  <ListTodo size={12} class="shrink-0" aria-hidden="true" />
                                {/if}
                                <span class="truncate">{tipPreview.text}</span>
                              </span>
                            {/if}
                          </Tooltip.Content>
                        </Tooltip.Root>
                      </Sidebar.MenuItem>
                    {:else}
                      {@const view = row.view}
                      <Sidebar.MenuItem class="w-auto">
                        <Tooltip.Root>
                          <Tooltip.Trigger
                            class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl
                          transition-colors hover:bg-sidebar-accent {SIDEBAR_ICON_ACTIVE_CLASS}"
                            data-active={isConnectRowActive(sidebarSelection, view.conversationId)
                              ? 'true'
                              : undefined}
                            onclick={() => openConnectConversation(view.conversationId)}
                            oncontextmenu={(event) =>
                              openConnectContextMenu(event, view.conversationId)}
                            data-testid={`connect-item-${view.conversationId}`}
                            data-item-kind={view.itemKind}
                            data-connect-self={view.conversationType === 'self'
                              ? 'true'
                              : undefined}
                          >
                            {@render connectAvatar(view)}
                            {#if view.conversationType !== 'self'}
                              <span
                                class="absolute bottom-0 left-0 z-10 inline-flex items-center justify-center rounded-full bg-sidebar p-0.5"
                                role="img"
                                title={t(connectKindLabelKey(view.itemKind))}
                                aria-label={t(connectKindLabelKey(view.itemKind))}
                                data-testid="connect-kind-badge"
                                data-connect-kind={view.itemKind}
                              >
                                {@render connectKindIcon(view.itemKind)}
                              </span>
                            {/if}
                            {#if view.unreadCount > 0}
                              <span
                                class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] text-primary-foreground"
                                data-testid="connect-unread"
                              >
                                {view.unreadCount > 99 ? '99+' : view.unreadCount}
                              </span>
                            {/if}
                          </Tooltip.Trigger>
                          <Tooltip.Content
                            side="right"
                            class="sidebar-no-select flex max-w-64 flex-col items-stretch gap-0.5"
                          >
                            <span class="truncate text-sm">{view.title}</span>
                            {#if view.preview.length > 0}
                              <span class="truncate text-xs opacity-80">{view.preview}</span>
                            {/if}
                          </Tooltip.Content>
                        </Tooltip.Root>
                      </Sidebar.MenuItem>
                    {/if}
                  {/each}
                </Sidebar.Menu>
              {/each}
              {#if showBotPairs}
                <BotPairsSection collapsed />
              {/if}
            {:else}
              {#if sectionLayout.showHeaders && butlerConversations.length > 0}
                <!-- 管家不归属任何分组，固定在分组标题之上。 -->
                <Sidebar.Menu>
                  {#each butlerConversations as conversation (conversation.id)}
                    {@render conversationRow(conversation)}
                  {/each}
                </Sidebar.Menu>
              {/if}
              <!-- 分组拖拽区（type 'sidebar-section'，独立于工作台的 'group'，两个视图
                 同时挂载不能互通）。delayTouchStart 换掉了旧把手上的 touch-none：
                 触摸等一拍再拖，期间照常滚动列表。 -->
              <div
                use:dragHandleZone={{
                  items: sectionItems,
                  type: 'sidebar-section',
                  flipDurationMs: sectionFlipDurationMs,
                  delayTouchStart: true,
                  morphDisabled: true,
                  dropTargetStyle: {},
                }}
                onconsider={onSectionConsider}
                onfinalize={onSectionFinalize}
              >
                {#each sectionItems as group, _groupIndex (group.id)}
                  {#if isShadow(group)}
                    <!-- 原位占位插槽：高度钉住拖拽浮动副本的实测高度（同备忘分组区）。 -->
                    <div
                      class="min-h-10 rounded-lg"
                      style:height={sectionShadowHeight === null
                        ? undefined
                        : `${sectionShadowHeight}px`}
                      aria-hidden="true"
                    ></div>
                  {:else}
                    {@const rows = mixedRowsForGroup(group.id)}
                    <!-- 折叠状态与隐藏数取混排投影（同时含本地会话与 Connect 会话的隐藏集合），
                         sectionLayout 只含本地会话。 -->
                    {@const mixedGroup = mixedGroupsById.get(group.id)}
                    {@const foldSummary = sectionFoldSummary(mixedGroup, group.collapsed)}
                    <!-- data-sidebar-section 随克隆带到 body 上的浮动副本，用于克隆样式定界。 -->
                    <div data-sidebar-section class="relative mt-2 rounded-md">
                      {#if sectionLayout.showHeaders}
                        {#if renamingSectionId === group.id}
                          <form
                            onsubmit={(event) => {
                              event.preventDefault();
                              commitRename(group.id);
                            }}
                          >
                            <Input
                              bind:value={renameDraft}
                              bind:ref={renameInput}
                              maxlength={SECTION_NAME_MAX}
                              class="h-8 text-sm"
                              data-testid={`section-rename-input-${group.id}`}
                              onkeydown={cancelRename}
                              onblur={() => commitRename(group.id)}
                            />
                          </form>
                        {:else}
                          <!-- 同一按钮既是折叠开关又是拖拽把手：未过拖拽阈值时 click
                             正常触发；真实拖拽后的合成 click 由 sectionClickGuard 吞掉。 -->
                          <button
                            type="button"
                            class="flex w-full cursor-grab items-center gap-2 rounded-md px-2 pb-1 text-left text-xs text-muted-foreground select-none"
                            aria-expanded={!foldSummary.folded}
                            data-section-header
                            data-section-id={group.id}
                            data-testid={`section-header-${group.id}`}
                            use:dragHandle
                            onclick={() => onSectionClick(group.id)}
                            oncontextmenu={(event) => openSectionMenu(event, group.id)}
                          >
                            <span class="min-w-0 flex-1 truncate">{sectionLabel(group.id)}</span>
                            {#if foldSummary.folded}
                              <!-- 裸 span 上的 aria-label 在 Chromium 不暴露：无障碍名称由 sr-only 文案承载，
                                   数字 span 对读屏隐藏（避免重复朗读），title 保留鼠标悬停提示。 -->
                              <span class="sr-only"
                                >{t('sidebar.sectionFoldedCount', {
                                  count: foldSummary.hiddenCount,
                                })}</span
                              >
                              <span
                                class="shrink-0 tabular-nums"
                                title={t('sidebar.sectionFoldedCount', {
                                  count: foldSummary.hiddenCount,
                                })}
                                aria-hidden="true"
                                data-testid={`section-count-${group.id}`}
                              >
                                {foldSummary.hiddenCount}
                              </span>
                            {/if}
                          </button>
                        {/if}
                      {/if}
                      {#if rows.length > 0}
                        <Sidebar.Menu class={sectionLayout.showHeaders ? 'mt-1' : ''}>
                          {#each rows as row (`${row.kind}:${row.id}`)}
                            {#if row.kind === 'conversation'}
                              {@render conversationRow(row.conversation)}
                            {:else}
                              {@render connectRow(row.view)}
                            {/if}
                          {/each}
                        </Sidebar.Menu>
                      {/if}
                    </div>
                  {/if}
                {/each}
              </div>
            {/if}
            {#if showBotPairs}
              <!-- D157：Bot↔Bot 持久配对会话分组（本机会话之下、团队分组之上；
                   默认隐藏，设置 → 通用 →「显示数字员工之间的对话」打开后显示）。 -->
              <BotPairsSection />
            {/if}
            <!-- T7 融合视图：团队会话分组（本机分组之下；未融合时不渲染）。 -->
            <TeamConversationsGroup {collapsed} onRowContextMenu={openTeamContextMenu} />
          {/if}
        </Sidebar.GroupContent>
      </Sidebar.Group>
    </div>
  </Sidebar.Content>

  <!-- 底部 footer 窄屏隐藏：扩展中心（底部 tab「扩展」）与用户菜单（「我」页）
       移到了全局 tab 栏。设置页打开时同样隐藏：左栏只剩设置分类列表（头像 /
       扩展中心 / 更新圆钮等入口退出设置后回来）。
       团队 Web 端的头像在顶部 logo 位，这里只剩「+」/ 扩展中心 / 更新圆钮。 -->
  {#if !narrow && !settingsPage}
    <Sidebar.Footer>
      {#if collapsed}
        <!-- 图标模式（参考图）：「+」从顶部移到底部，与技能市场、头像竖排
             （团队 Web 端头像已上移，只剩「+」与不可见的技能市场 / 更新）。
             2026-11 与顶部「+」同口径恢复（加好友入口回归，见上）。 -->
        <div class="flex flex-col items-center gap-1 p-1">
          <button
            type="button"
            class="app-no-drag z-10 flex size-10 shrink-0 cursor-pointer items-center justify-center
              rounded-full text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
            onclick={() => (plusOpen = true)}
            aria-label={t('sidebar.startChatTitle')}
            title={t('sidebar.startChatTitle')}
            data-testid="new-chat-button"
          >
            <Plus class="size-5" />
          </button>
          <!-- 扩展中心入口（团队端点被拒 surfaces 时隐藏，T5）。 -->
          {#if !teamContext.isTeamHidden('extension-center')}
            <button
              type="button"
              class="app-no-drag relative z-10 flex size-10 shrink-0 cursor-pointer items-center justify-center
                rounded-full text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
              onclick={openExtensionCenter}
              aria-label={plugins.pendingCount > 0
                ? t('plugins.pending.sidebarBadge', { count: plugins.pendingCount })
                : t('sidebar.extensionCenter')}
              title={plugins.pendingCount > 0
                ? t('plugins.pending.sidebarBadge', { count: plugins.pendingCount })
                : t('sidebar.extensionCenter')}
              data-testid="extension-center-button"
            >
              <Blocks class="size-5" aria-hidden="true" />
              {#if plugins.pendingCount > 0}
                <span
                  class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center
                    rounded-full bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
                  data-testid="extension-center-pending-badge"
                >
                  {plugins.pendingCount}
                </span>
              {/if}
            </button>
          {/if}
          {#if officialNotification !== null}
            {@const official = officialNotification}
            <!-- 官方通知圆钮（图标模式）：官方账号会话不进左栏列表，有未读才显示；点击打开官方会话。 -->
            <button
              type="button"
              class="app-no-drag relative z-10 flex size-10 shrink-0 cursor-pointer items-center justify-center
                rounded-full text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
              onclick={() => openConnectConversation(official.conversationId)}
              aria-label={t('sidebar.officialNotifications', { count: official.unreadCount })}
              title={t('sidebar.officialNotifications', { count: official.unreadCount })}
              data-testid="sidebar-official-notifications"
            >
              <Bell class="size-5" aria-hidden="true" />
              <span
                class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center
                  rounded-full bg-destructive px-1 text-[10px] leading-none font-medium text-white tabular-nums"
                data-testid="sidebar-official-notifications-badge"
              >
                {connectUnreadBadgeText(official.unreadCount)}
              </span>
            </button>
          {/if}
          <!-- 更新圆钮（ready 普通态 / awaiting-user destructive 确认态，组件内自管）。 -->
          <SidebarUpdateButton />
          <!-- 团队 Web 端的头像在顶部 logo 位，这里不再重复。 -->
          {#if !userMenuInHeader}
            {@render userMenu('top', 'center')}
          {/if}
        </div>
      {:else}
        <div class="flex items-center gap-2 p-1">
          <!-- 团队 Web 端的头像在顶部 logo 位，这里不再重复。 -->
          {#if !userMenuInHeader}
            {@render userMenu('top', 'start')}
          {/if}
          <!-- 技能市场入口（参考 Connect apps 的胶囊形态）：预置技能的浏览/添加。
               团队端点被拒 surfaces 时隐藏（同图标模式口径）。 -->
          {#if !teamContext.isTeamHidden('extension-center')}
            <button
              type="button"
              class="app-no-drag z-10 flex h-10 min-w-0 flex-1 cursor-pointer items-center gap-2
                rounded-full border border-border bg-white px-3 text-sm text-muted-foreground
                shadow-none transition-colors hover:text-foreground dark:bg-accent"
              onclick={openExtensionCenter}
              aria-label={plugins.pendingCount > 0
                ? t('plugins.pending.sidebarBadge', { count: plugins.pendingCount })
                : t('sidebar.extensionCenter')}
              title={plugins.pendingCount > 0
                ? t('plugins.pending.sidebarBadge', { count: plugins.pendingCount })
                : t('sidebar.extensionCenter')}
              data-testid="extension-center-button"
            >
              <Blocks class="size-4 shrink-0" aria-hidden="true" />
              <span class="truncate">{t('sidebar.extensionCenter')}</span>
              {#if plugins.pendingCount > 0}
                <span
                  class="ml-auto flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full
                    bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
                  data-testid="extension-center-pending-badge"
                >
                  {plugins.pendingCount}
                </span>
              {/if}
            </button>
          {/if}
          {#if officialNotification !== null}
            {@const official = officialNotification}
            <!-- 官方通知圆钮：在扩展中心按钮右侧；官方账号会话有未读才显示；点击打开官方会话。 -->
            <button
              type="button"
              class="app-no-drag relative z-10 flex size-10 shrink-0 cursor-pointer items-center justify-center
                rounded-full border border-border bg-white text-muted-foreground transition-colors
                hover:text-foreground dark:bg-accent"
              onclick={() => openConnectConversation(official.conversationId)}
              aria-label={t('sidebar.officialNotifications', { count: official.unreadCount })}
              title={t('sidebar.officialNotifications', { count: official.unreadCount })}
              data-testid="sidebar-official-notifications"
            >
              <Bell class="size-5" aria-hidden="true" />
              <span
                class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center
                  rounded-full bg-destructive px-1 text-[10px] leading-none font-medium text-white tabular-nums"
                data-testid="sidebar-official-notifications-badge"
              >
                {connectUnreadBadgeText(official.unreadCount)}
              </span>
            </button>
          {/if}
          <!-- 更新圆钮（同图标模式的复用组件，语义见组件头注释）。 -->
          <SidebarUpdateButton />
        </div>
      {/if}
    </Sidebar.Footer>
  {/if}

  <!-- 右缘调宽手柄：整条侧栏高度可抓；DOM 上位于头部（app-drag）之后，
       重叠处 no-drag 胜出，红绿灯旁也能拖。hover / 拖拽时在分隔线上亮出居中
       的胶囊指示并弹出「拖拽 / 双击复位」提示气泡（参考桌面应用分隔线）。
       注意 Sidebar.Root 自带 class="group"，这里的 group-hover 必须用具名
       group/resize 限定到本手柄，否则指针在侧栏任何位置都会触发。
       窄屏下列表全宽（宽度跟窗口），无手柄。 -->
  {#if !narrow}
    <div
      class="app-no-drag group/resize absolute inset-y-0 right-0 z-50 w-1.5 cursor-col-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('sidebar.resizeHandle')}
      onpointerdown={(event) => sidebarLayout.startResize(event)}
      ondblclick={() => sidebarLayout.resetWidth()}
      data-testid="sidebar-resize-handle"
    >
      <!-- 高亮分隔线条：1px 宽、与容器 border-r 的直线段等高，right-0 恰好压在
          容器 border-r 那 1px 上（位置由结构保证，不按像素挪）。上下各内缩
          --sidebar-window-corner-radius：窗口圆角启用时只画在弧线之间的直线段
          （无圆角时为 0 = 整条高度），不会伸进圆角楔形区——楔形层（z-30）现在
          低于手柄，线若不内缩会在 hover 时横穿圆角。默认透明；hover 片刻以
          不透明 --divider-hover 淡入——实色把底下的边线完全盖住，整条线
          与胶囊（它的 flex 子元素）同色同层，看起来是一个整体。拖拽中经
          内联样式常亮（pointer capture 下 :hover 是否保留因平台而异）。 -->
      <div
        class="pointer-events-none absolute top-[var(--sidebar-window-corner-radius,0px)] right-0 bottom-[var(--sidebar-window-corner-radius,0px)] flex w-px items-center justify-center
          overflow-visible bg-(--divider-hover) opacity-0 transition-opacity duration-200
          group-hover/resize:opacity-100 group-hover/resize:delay-150"
        style:opacity={sidebarLayout.dragging ? '1' : undefined}
        aria-hidden="true"
      >
        <!-- 指示胶囊：在 1px 条内纵横居中（flex），宽度大于条、对称溢出；
            shrink-0 防止 flex 把它压扁回 1px。 -->
        <div
          class="h-12 w-1 shrink-0 rounded-full bg-(--divider-hover)"
          data-testid="sidebar-resize-indicator"
        ></div>
      </div>
      <!-- 提示气泡：胶囊下方、朝聊天区一侧弹出（hover 即出，拖拽中隐藏）。
           pointer-events-none，不挡聊天区的点击。 -->
      <div
        class="pointer-events-none absolute top-[calc(50%_+_2.5rem)] left-full z-10 ml-3 flex flex-col
          gap-0.5 rounded-xl border bg-popover px-3 py-2 whitespace-nowrap opacity-0 shadow-md
          transition-opacity duration-200 group-hover/resize:opacity-100 group-hover/resize:delay-500"
        style:visibility={sidebarLayout.dragging ? 'hidden' : undefined}
        aria-hidden="true"
      >
        <span class="text-sm">{t('sidebar.resizeHandleDrag')}</span>
        <span class="text-sm text-muted-foreground">{t('sidebar.resizeHandleReset')}</span>
      </div>
    </div>
  {/if}
</Sidebar.Root>

<!-- 「新增」面板内容（宽窄两形态共用）：搜索过滤 + 两个新建入口 + Bot 名单。 -->
{#snippet plusPanelBody()}
  <Input
    bind:value={plusQuery}
    placeholder={t('sidebar.startChatPlaceholder')}
    class="h-9 rounded-full bg-muted/50 text-sm"
    data-testid="start-chat-search"
  />
  <div class="mt-2 space-y-0.5">
    <!-- 添加好友（2026-11 web 团队端点回归的 + 面板入口）：搜索成员 → 发申请；
         非团队上下文不出现（好友层只存在于团队服务器）。 -->
    {#if teamContext.active}
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
        onclick={() => {
          plusOpen = false;
          plusQuery = '';
          addFriendOpen = true;
        }}
        data-testid="start-chat-add-friend"
      >
        <span class="flex size-7 items-center justify-center rounded-full bg-muted">
          <UserPlus class="size-4" />
        </span>
        {t('friends.addFriend')}
      </button>
    {/if}
    <!-- 团队端点 surfaces 门控（T5）+ 成员面让位（member-bots B4 审查修正）：
         web 团队端点上 core `bots.create` 对成员恒拒（B2 只放开 team.bots.create，
         bot-create surface 按 B-12 对成员不再隐藏）——本机入口会让位给下方团队
         分组的「在服务端创建 Bot」，避免出现必拒的重复入口；本机 / 非团队端点
         行为零变化。 -->
    {#if !teamContext.active && !teamContext.isTeamHidden('bot-create')}
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
        onclick={() => void startConversationalCreate()}
        data-testid="start-chat-create-bot"
      >
        <span class="flex size-7 items-center justify-center rounded-full bg-muted">
          <Plus class="size-4" />
        </span>
        {t('sidebar.createBot')}
      </button>
    {/if}
    <!-- 2026-11「+」菜单重构：web 团队端点第一组只留「添加好友」——本地新建
         项目组 / 本机模板导入仅桌面本机上下文出现（团队侧入口见下方团队分组）；
         桌面本机 / 非团队端点行为零变化。 -->
    {#if !teamContext.active}
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
        onclick={openCreateProject}
        data-testid="start-chat-create-project"
      >
        <span class="flex size-7 items-center justify-center rounded-full bg-muted">
          <Users class="size-4" />
        </span>
        {t('sidebar.createProject')}
      </button>
      <!-- D48：从模板导入本机 Bot（web 端点无本地文件对话框，置灰不隐藏；
           团队端点的成员面模板导入走下方团队分组入口）。 -->
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent
          {endpointSupports('local-file-dialog') ? '' : 'cursor-not-allowed opacity-50'}"
        disabled={!endpointSupports('local-file-dialog')}
        title={endpointSupports('local-file-dialog') ? '' : t('botTemplate.desktopOnly')}
        onclick={() => (templateImportOpen = true)}
        data-testid="start-chat-import-template"
      >
        <span class="flex size-7 items-center justify-center rounded-full bg-muted">
          <FileUp class="size-4" />
        </span>
        {t('botTemplate.importEntry')}
      </button>
    {/if}
  </div>
  <!-- 团队分组（2026-11「+」菜单重构）：连接团队服务器时出现四个条目——新建
       服务端 Bot（私有 / 公开两档直建，无对话框，参数在访谈里完善）、新建服务端
       项目组、从模板导入；非团队上下文（teamPlus 为 null）整体不渲染，上方本地
       条目与顺序零变化。连接了多台团队服务器时，两个新建 Bot 条目先进入对话区的
       服务器选择页，选定后才真正创建；只有一台可建服务器时维持直建。公开档按
       已连接服务器的成员面 botCapabilities.canCreatePublicBot 并集显隐
       （B-1 分组权限）；「我的私有 Bot」条目移除——通讯录列出全部可见 Bot。 -->
  {#if teamPlus !== null}
    <p
      class="px-2 pt-2 pb-1 text-[11px] text-muted-foreground"
      data-testid="start-chat-team-group-title"
    >
      {t('teamBot.groupSection')}
    </p>
    <div class="space-y-0.5" data-testid="start-chat-team-group">
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
        onclick={() => void createTeamBotFromMenu('private')}
        data-testid="start-chat-team-create-bot-private"
      >
        <span class="flex size-7 items-center justify-center rounded-full bg-muted">
          <Server class="size-4" />
        </span>
        {t('teamBot.createPrivateAction')}
      </button>
      {#if teamPublicBotCreatable}
        <button
          type="button"
          class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
          onclick={() => void createTeamBotFromMenu('public')}
          data-testid="start-chat-team-create-bot-public"
        >
          <span class="flex size-7 items-center justify-center rounded-full bg-muted">
            <Globe class="size-4" />
          </span>
          {t('teamBot.createPublicAction')}
        </button>
      {/if}
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
        onclick={() => openTeamProject(teamPlus)}
        data-testid="start-chat-team-create-project"
      >
        <span class="flex size-7 items-center justify-center rounded-full bg-muted">
          <Users class="size-4" />
        </span>
        {t('teamBot.createProjectAction')}
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
        onclick={() => openTeamTemplateImport(teamPlus)}
        data-testid="start-chat-team-import-template"
      >
        <span class="flex size-7 items-center justify-center rounded-full bg-muted">
          <FileUp class="size-4" />
        </span>
        {t('botTemplate.importEntry')}
      </button>
    </div>
  {/if}
  {#if plusBots.length > 0}
    <p class="px-2 pt-2 pb-1 text-[11px] text-muted-foreground">{t('contacts.title')}</p>
    <div class="space-y-0.5 pb-1 {narrow ? '' : 'max-h-[300px] overflow-y-auto'}">
      {#each plusBots as bot (bot.id)}
        <button
          type="button"
          class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent"
          onclick={() => void openBotChat(bot.id)}
          data-testid={`start-chat-bot-${bot.id}`}
        >
          <BotAvatar
            botId={bot.id}
            name={bot.name}
            avatar={bot.avatar}
            accentColor={bot.accentColor}
            mask={bot.avatarMask}
            padding={bot.avatarPadding}
            class="size-7"
            fallbackClass="text-xs"
          />
          <span class="min-w-0 flex-1">
            <span class="block truncate">{bot.name}</span>
            {#if bot.bio.length > 0}
              <span class="block truncate text-xs text-muted-foreground">{bot.bio}</span>
            {/if}
          </span>
          <MessagesSquare class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      {/each}
    </div>
  {/if}
{/snippet}

{#if plusOpen && narrow}
  <!-- 窄屏（33-narrow-layout）：全屏浮层带背景色盖住底层（像打开新页面），
       顶部拖拽带让出红绿灯，返回按钮关闭；页面级滚动（不再限 300px）。 -->
  <div
    class="sidebar-no-select app-no-drag native-safe-area fixed inset-0 z-50 flex flex-col bg-background"
    use:mountAboveDragRegion
    data-testid="start-chat-layer"
  >
    <div
      class="app-drag flex h-14 shrink-0 items-center gap-1 border-b {isMac
        ? 'pr-3 pl-20'
        : 'px-3'}"
    >
      <Button
        variant="ghost"
        size="icon"
        class="app-no-drag size-9 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
        onclick={() => (plusOpen = false)}
        aria-label={t('narrow.back')}
        title={t('narrow.back')}
        data-testid="start-chat-layer-back"
      >
        <ChevronLeft class="size-5" aria-hidden="true" />
      </Button>
      <span class="text-base font-semibold">{t('sidebar.startChatTitle')}</span>
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
      {@render plusPanelBody()}
    </div>
  </div>
{:else if plusOpen}
  <!-- 「新增」面板（参考 Grok Bot 的开始对话面板）：新建只有一个入口 -->
  <button
    type="button"
    class="app-no-drag fixed inset-0 z-40 cursor-default"
    aria-label={t('common.close')}
    onclick={() => (plusOpen = false)}
    use:mountAboveDragRegion
    data-testid="start-chat-backdrop"
  ></button>
  <div
    class="sidebar-no-select app-no-drag fixed top-3 z-50 w-[26rem] max-w-[calc(100vw-var(--sidebar-width,16rem)-1.5rem)] rounded-2xl border bg-popover p-2 shadow-xl"
    style="left: calc(var(--sidebar-width, 16rem) + 0.75rem);"
    use:mountAboveDragRegion
    data-testid="start-chat-panel"
  >
    {@render plusPanelBody()}
  </div>
{/if}

<!-- 添加好友弹框（+ 面板「添加好友」入口；团队上下文才挂载）。 -->
<AddFriendDialog bind:open={addFriendOpen} />

<!-- 左栏顶部「收到好友请求」入口打开的叠加卡片弹框（处理一个移除一张，处理完自动关闭）。 -->
<ConnectFriendRequestCardsDialog bind:open={friendRequestsOpen} />

<!-- 团队模板导入弹框（2026-11「+」菜单重构：类型 → 文件两步；上传后服务端
     直接建 Bot，无访谈）。仅团队上下文入口可达，非团队上下文永不挂载。 -->
{#if teamTemplateImportSource !== null}
  <TeamBotTemplateImportDialog
    source={teamTemplateImportSource}
    onClose={() => (teamTemplateImportSource = null)}
  />
{/if}
{#if teamBotEditTarget !== null}
  <TeamBotEditDialog
    source={teamBotEditTarget.source}
    botId={teamBotEditTarget.botId}
    onClose={() => (teamBotEditTarget = null)}
  />
{/if}
<!-- 团队项目组创建对话框（B4 子域 B 入口 + 子域 A 本体）：宿主状态在
     team-project-create.svelte，未打开时 Dialog 关闭、零渲染面。 -->
<TeamProjectCreateDialog />

{#if contextMenu}
  <!-- 条目右键菜单（参考 Grok Bot）：管理操作收在这里 -->
  <button
    type="button"
    class="app-no-drag fixed inset-0 z-40 cursor-default"
    aria-label={t('common.close')}
    onclick={closeContextMenu}
    use:mountAboveDragRegion
    oncontextmenu={(event) => {
      event.preventDefault();
      closeContextMenu();
    }}
    data-testid="conversation-context-backdrop"
  ></button>
  <div
    class="sidebar-no-select app-no-drag fixed z-50 w-52 rounded-xl border bg-popover p-1 shadow-xl"
    style="left: {contextMenu.x}px; top: {contextMenu.y}px;"
    role="menu"
    aria-label={contextConversation && !isNamePending(contextConversation)
      ? nameOf(contextConversation)
      : undefined}
    use:mountAboveDragRegion
    data-testid={`conversation-context-${contextMenu.conversationId}`}
  >
    {#if !contextIsButler}
      <button
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={moveMenu !== null}
        class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent
          {moveMenu !== null ? 'bg-accent' : ''}"
        onpointerenter={(event) => {
          if (event.currentTarget instanceof HTMLElement) openMoveMenu(event.currentTarget);
        }}
        onpointerleave={scheduleCloseMoveMenu}
        onclick={(event) => {
          if (event.currentTarget instanceof HTMLElement) openMoveMenu(event.currentTarget);
        }}
        data-testid="context-move-to"
      >
        <Folder class="size-3.5" />
        <span class="min-w-0 flex-1 truncate">{t('sidebar.moveTo')}</span>
        <ChevronRight class="size-3.5 text-muted-foreground" />
      </button>
    {/if}
    {#if !contextIsButler}
      {@render contextItem(
        contextPinned ? PinOff : Pin,
        contextPinned ? t('sidebar.unpin') : t('sidebar.pin'),
        togglePinFromContext,
        'context-toggle-pin',
      )}
    {/if}
    {#if contextConversation?.type === 'project'}
      {@render contextItem(
        Settings2,
        t('sidebar.projectDetail'),
        openProjectDetail,
        'context-project-settings',
      )}
    {:else if contextBotAction.kind === 'teamEdit'}
      <!-- 成员面 Bot（B4 子域 B，B-12 per-bot 判定）：canEdit 才出编辑入口，
           转交 / 删除在 TeamBotEditDialog 内；bot-edit surface 不再整体屏蔽。 -->
      {@render contextItem(
        Pencil,
        t('teamBot.editAction'),
        openTeamBotEditFromContext,
        'context-edit-team-bot',
      )}
    {:else if contextBotAction.kind === 'localRename'}
      {@render contextItem(Pencil, t('sidebar.renameBot'), openRename, 'context-rename-bot')}
    {/if}
    {@render contextItem(
      Copy,
      t('sidebar.copyConversationId'),
      copyConversationId,
      'context-copy-id',
    )}
    {@render contextItem(
      Archive,
      t('sidebar.removeFromList'),
      () => void removeFromContext(),
      'context-remove-conversation',
    )}
  </div>
  {@render moveSubmenu()}
{/if}

{#if connectContextMenu}
  <button
    type="button"
    class="app-no-drag fixed inset-0 z-40 cursor-default"
    aria-label={t('common.close')}
    onclick={closeContextMenu}
    use:mountAboveDragRegion
    oncontextmenu={(event) => {
      event.preventDefault();
      closeContextMenu();
    }}
    data-testid="connect-context-backdrop"
  ></button>
  <div
    bind:this={connectMenuEl}
    class="sidebar-no-select app-no-drag fixed z-50 w-52 rounded-xl border bg-popover p-1 shadow-xl"
    style="left: {connectContextMenu.x}px; top: {connectContextMenu.y}px;"
    role="menu"
    tabindex="-1"
    aria-label={t('sidebar.moveTo')}
    onkeydown={onMenuKeydown}
    use:mountAboveDragRegion
    data-testid={`connect-context-${connectContextMenu.conversationId}`}
  >
    <button
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={moveMenu !== null}
      class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent
        {moveMenu !== null ? 'bg-accent' : ''}"
      onpointerenter={(event) => {
        if (event.currentTarget instanceof HTMLElement) openMoveMenu(event.currentTarget);
      }}
      onpointerleave={scheduleCloseMoveMenu}
      onclick={(event) => {
        if (event.currentTarget instanceof HTMLElement) openMoveMenu(event.currentTarget);
      }}
      data-testid="connect-context-move-to"
    >
      <Folder class="size-3.5" />
      <span class="min-w-0 flex-1 truncate">{t('sidebar.moveTo')}</span>
      <ChevronRight class="size-3.5 text-muted-foreground" />
    </button>
    {@render contextItem(
      Archive,
      t('sidebar.removeFromList'),
      () => void removeConnectFromContext(),
      'connect-context-remove-conversation',
    )}
  </div>
  {@render moveSubmenu()}
{/if}

{#if teamContextMenu}
  <button
    type="button"
    class="app-no-drag fixed inset-0 z-40 cursor-default"
    aria-label={t('common.close')}
    onclick={closeContextMenu}
    use:mountAboveDragRegion
    oncontextmenu={(event) => {
      event.preventDefault();
      closeContextMenu();
    }}
    data-testid="team-context-backdrop"
  ></button>
  <div
    bind:this={teamMenuEl}
    class="sidebar-no-select app-no-drag fixed z-50 w-52 rounded-xl border bg-popover p-1 shadow-xl"
    style="left: {teamContextMenu.x}px; top: {teamContextMenu.y}px;"
    role="menu"
    tabindex="-1"
    aria-label={teamContextMenu.label.length > 0 ? teamContextMenu.label : undefined}
    onkeydown={onMenuKeydown}
    use:mountAboveDragRegion
    data-testid="team-context-menu"
  >
    {@render contextItem(
      Archive,
      t('sidebar.removeFromList'),
      () => void removeTeamFromContext(),
      'team-context-remove-conversation',
    )}
  </div>
{/if}

{#if sectionMenu}
  <button
    type="button"
    class="app-no-drag fixed inset-0 z-40 cursor-default"
    aria-label={t('common.close')}
    tabindex="-1"
    onclick={() => closeSectionMenu(false)}
    use:mountAboveDragRegion
    oncontextmenu={(event) => {
      event.preventDefault();
      closeSectionMenu(false);
    }}
    data-testid="section-context-backdrop"
  ></button>
  <div
    bind:this={sectionMenuEl}
    class="sidebar-no-select app-no-drag fixed z-50 w-44 rounded-xl border bg-popover p-1 shadow-xl"
    style="left: {sectionMenu.x}px; top: {sectionMenu.y}px;"
    role="menu"
    tabindex="-1"
    aria-label={sectionLabel(sectionMenu.sectionId)}
    onkeydown={onMenuKeydown}
    use:mountAboveDragRegion
    data-testid={`section-context-${sectionMenu.sectionId}`}
  >
    {@render contextItem(Pencil, t('sidebar.sectionRename'), startRenameFromMenu, 'section-rename')}
    {@render contextItem(
      ArrowUp,
      t('sidebar.sectionMoveUp'),
      () => moveSectionStep('up'),
      'section-move-up',
      false,
      sectionMenuUp === undefined,
    )}
    {@render contextItem(
      ArrowDown,
      t('sidebar.sectionMoveDown'),
      () => moveSectionStep('down'),
      'section-move-down',
      false,
      sectionMenuDown === undefined,
    )}
    {@render contextItem(
      Trash2,
      t('sidebar.sectionDelete'),
      deleteSectionFromMenu,
      'section-delete',
      true,
    )}
  </div>
{/if}

<BotTemplateImportDialog bind:open={templateImportOpen} />

<style>
  /* 分组拖拽的浮动副本挂在 body 下，组件作用域样式够不到；克隆携带 item 的
     data-sidebar-section 属性，据此刻定只作用于左栏分组（不影响备忘 / 看板的克隆）。
     副本与侧栏同底色、去掉边框与焦点环，否则行内容透在下层列表上难以辨认；
     阴影只用来标出副本范围。 */
  :global(#dnd-action-dragged-el[data-sidebar-section]) {
    /* 副本挂在 body 下，吃不到左栏根的 .sidebar-no-select 继承；拖拽副本同样禁止选中。 */
    -webkit-user-select: none;
    user-select: none;
    /* mac vibrancy / win 亚克力下 --sidebar 自带 alpha（65% / 85%），直接当底色
       克隆仍是半透明的。把它经背景图叠在不透明的 --background 上，合成出与侧栏
       同色但不透明的底；非材质平台 --sidebar 本就不透明，合成结果不变。
       两处都要 !important：库会把原元素的计算样式（背景等）内联到克隆上。 */
    background-color: var(--background) !important;
    background-image: linear-gradient(var(--sidebar), var(--sidebar)) !important;
    opacity: 1 !important;
    border: none !important;
    outline: none !important;
    border-radius: 0.75rem;
    box-shadow:
      0 4px 6px -1px rgb(0 0 0 / 0.1),
      0 2px 4px -2px rgb(0 0 0 / 0.1);
    overflow: hidden;
  }

  /* 左栏整体禁止选中与拖拽（文本 / 图片都不能被高亮选中后复制）：
     user-select 沿 DOM 树继承，根元素 Sidebar.Root 一条即覆盖整棵左栏子树；
     浮在左栏上方但渲染在 Sidebar.Root 之外的浮层挂同一个类：
       · 模板内 fixed 定位的内容型浮层：右键菜单 / 移动子菜单 /「+」面板 / 窄屏新增页；
       · 以组件 portal 渲染到 body、吃不到根类继承的 DropdownMenu.Content（用户头像
         下拉菜单）与 Tooltip.Content（悬停提示），逐个挂类。
     模态对话框（重命名 Bot、添加好友、团队 Bot 编辑、更新进度等）刻意不覆盖：用户
     需要在框内选中 / 复制文本，且它们本就挂在 body 下独立层级。
     空转的 * 选择器不用，避免逐元素命中。
     输入控件是唯一例外：分组重命名、+ 面板搜索等输入框必须能选字与编辑。 */
  :global(.sidebar-no-select) {
    -webkit-user-select: none;
    user-select: none;
  }
  :global(.sidebar-no-select img) {
    -webkit-user-drag: none;
  }
  /* 只对文本类输入控件放开选字；checkbox / radio / range / file / color 等非文本
     控件仍保持不可选（type 排除写法对齐 app.css）。 */
  :global(.sidebar-no-select input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='file']):not([type='color'])),
  :global(.sidebar-no-select textarea),
  :global(.sidebar-no-select [contenteditable]:not([contenteditable='false'])) {
    -webkit-user-select: text;
    user-select: text;
  }
</style>
