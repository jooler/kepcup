/**
 * 全局外壳状态。宽屏主区有三个视图：对话（默认）、工作台（D90，`mainView`）与
 * 设置页（`settingsOpen`）——设置是整页视图：左栏变成分类列表（顶部「返回对话」
 * 退出），主体渲染对应分区；扩展中心并入设置页（`settingsSection` 为
 * 'extension-center' 的伪分区），不再有独立弹框。`mainView` 在设置页打开期间保持
 * 不变，退出设置回到原视图。
 *
 * 窄屏（33-narrow-layout）例外：设置改走 NarrowSettings 全屏页，扩展中心直达
 * 底部「扩展」tab，通讯录 / 用户画像直达底部 tab——见 openSettings /
 * openExtensionCenter 的重路由；窄屏暂无工作台入口，`mainView` 不生效。
 */
import type { SettingsSectionId, SettingsPageSection } from '$lib/features/settings/sections';
import type {
  ExtensionCenterFilter,
  ExtensionCenterTab,
  ExtensionCenterTarget,
} from '$lib/features/extension-center/tabs';
import { resolveExtensionCenterTarget } from '$lib/features/extension-center/tabs';
import { PROJECT_MODULES, type ProjectModuleId, type ProjectSettingsSection } from '@kepcup/shared';
import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
import {
  resolveSettingsSection,
  settingsSectionExtensionTarget,
} from '$lib/features/settings/sections';
import { NARROW_HIDDEN_SETTINGS_SECTIONS } from '$lib/features/shell/narrow-layout';
import { loadLastMainView, saveLastMainView } from '$lib/features/shell/last-main-view-persist';
import {
  loadRightPanelCollapsed,
  saveRightPanelCollapsed,
} from '$lib/features/right-panel/panel-collapsed-persist';
import { isTeamHidden } from '$lib/features/team/surface-gate';

export type { SettingsSectionId } from '$lib/features/settings/sections';
export type {
  ExtensionCenterFilter,
  ExtensionCenterTab,
  ExtensionCenterTarget,
} from '$lib/features/extension-center/tabs';

export type MainView = 'chats' | 'workbench';

/** 项目组会话内容区的模块视图（D92 41 §11.2）；'settings' 是项目详情页。 */
export type ProjectView = 'chat' | 'wiki' | 'board' | 'tasks' | 'okr' | 'calendar' | 'settings';

class ShellState {
  /**
   * 宽屏主区当前视图（D90 §5.1）。收口不变式：只有 `chat.select()` 把它置回 'chats'——
   * 侧栏、搜索、通知、深链、卡片跳转都经 select，自然回到对话；`openWorkbench` 只改
   * 这个值，不清 `chat.currentId`，草稿 / 已读 / 右栏状态都不受影响。侧栏对话行的
   * 选中高亮据此派生（工作台打开时没有对话高亮）。落点持久化到 localStorage：
   * 初始化时直接读回上次关闭时的视图，重启/刷新不会先渲染对话再跳转；bootstrap
   * 再按工作台开关 / 是否有可恢复会话兜底修正。
   */
  mainView = $state<MainView>(loadLastMainView(globalThis.localStorage ?? null) ?? 'chats');

  /** 工作台此刻真的盖在对话区上：窄屏没有工作台，`mainView` 在窄屏不生效。 */
  get workbenchShown(): boolean {
    return this.mainView === 'workbench' && !narrowLayout.narrow;
  }

  /**
   * 用户主动打开工作台的次数。`chat.select()` 在开始时记下它，结算时若已变化（慢 select /
   * 启动恢复期间用户打开了工作台）就不把视图拉回对话；用户之后主动点对话行的 select
   * 记下的是新值，照常回到对话。
   */
  workbenchIntent = 0;

  openWorkbench(): void {
    this.workbenchIntent += 1;
    this.imOpen = false;
    this.settingsOpen = false;
    this.mainView = 'workbench';
    saveLastMainView(globalThis.localStorage ?? null, 'workbench');
  }

  /** 收口回对话视图并记住落点（`chat.select()` / 新建项目组）；启动时据此恢复。 */
  showChats(): void {
    this.imOpen = false;
    // 离开 Connect 聊天页时清掉一次性待打开目标，避免下次进入错误选中旧会话。
    this.connectImConversationId = null;
    this.mainView = 'chats';
    saveLastMainView(globalThis.localStorage ?? null, 'chats');
  }

  /**
   * 桌面端 KepCup Connect 聊天页是否占用主区（与工作台 / 设置页互斥）。
   * 入口：设置 → 个人资料 的 KepCup Connect 条目（桌面端点且能力可用时始终显示）；
   * 左栏混排 Connect 会话与初始化在桌面端点始终启用（不再按开发环境开关隐藏）。
   */
  imOpen = $state(false);

  /**
   * 左栏点击某条 Connect 会话时带给聊天页的待打开会话 id（一次性目标）：
   * ConnectImView 在状态就绪后消费并调用 selectConversation，然后清空。
   */
  connectImConversationId = $state<string | null>(null);

  openConnectIm(conversationId?: string | null): void {
    this.closeSettings();
    this.connectImConversationId = conversationId ?? null;
    this.imOpen = true;
  }

  closeConnectIm(): void {
    this.imOpen = false;
    this.connectImConversationId = null;
  }

  /** 消费待打开的 Connect 会话目标（读一次后清空；状态未就绪时不调用）。 */
  takeConnectImConversation(): string | null {
    const target = this.connectImConversationId;
    this.connectImConversationId = null;
    return target;
  }

  /**
   * 宽屏设置页是否打开（整页视图，左栏是分类列表；窄屏不用——窄屏走
   * NarrowSettings 全屏页）。
   */
  settingsOpen = $state(false);
  /** 设置页当前分类（左栏条目）；'extension-center' 渲染扩展中心主体。 */
  settingsSection = $state<SettingsPageSection>('general');
  /**
   * 打开时要滚动到的分区内锚点（[data-settings-anchor]，如「默认模型」）；
   * SettingsPage（宽屏设置页）/ NarrowSettings 渲染完目标分区后消费并复位。
   */
  settingsAnchor = $state<string | null>(null);
  /**
   * 右栏（Bot 详情）开合状态：默认收起，保持界面简单；只在用户点击顶部药丸 /
   * 深链时展开。落 localStorage（单键 `kepcup.rightPanel.collapsed.v1`），前端
   * reload / 应用重启后按上次状态还原，不再一律重置为收起；读取不到 / 值失效
   * 时回到默认收起。任何直接赋值（含关闭按钮 / Esc / 空态修正）都经 setter 落盘。
   */
  #rightPanelCollapsed = $state(loadRightPanelCollapsed(globalThis.localStorage ?? null) ?? true);

  get rightPanelCollapsed(): boolean {
    return this.#rightPanelCollapsed;
  }

  set rightPanelCollapsed(value: boolean) {
    this.#rightPanelCollapsed = value;
    saveRightPanelCollapsed(globalThis.localStorage ?? null, value);
  }

  /**
   * 项目组会话内容区的当前视图（内存，不持久化）：'chat' 是沟通 tab，'settings'
   * 是 ⚙ 打开的项目详情页（内容区页面，不是对话框），其余是模块 tab。收口不变式
   * （与 mainView 同一条）：只有 `chat.select()` / `leaveCurrent()` 把它置回
   * 'chat'——通知 / 搜索 / 卡片跳转都经 select，自然落到沟通；单聊不读它。
   */
  projectView = $state<ProjectView>('chat');
  /** 项目详情页当前分区（设置目录深链 project-detail/<section> 用）。 */
  projectSettingsSection = $state<ProjectSettingsSection>('overview');

  /** 打开项目详情页（内容区）；section 缺省回「概览」。 */
  openProjectSettings(section?: ProjectSettingsSection): void {
    this.projectView = 'settings';
    this.projectSettingsSection = section ?? 'overview';
  }

  /**
   * Switch to a project module tab. Modules whose registry status is not
   * `available` (okr / calendar, still planned) are ignored. The current
   * view is left unchanged.
   */
  openProjectModule(id: ProjectModuleId): void {
    const module = PROJECT_MODULES.find((entry) => entry.id === id);
    if (module === undefined || module.status !== 'available') return;
    if (this.projectView === id) return;
    this.projectView = id;
  }

  /**
   * Open one board card. `chat.select` resets the project view and closes any
   * open card, so the board tab and the card come after it.
   */
  async openBoardCard(projectId: string, cardId: string): Promise<void> {
    const { chat } = await import('./chat.svelte');
    const { board } = await import('$lib/features/board/board.svelte');
    await chat.select(projectId);
    this.openProjectModule('board');
    board.openCard(cardId);
  }
  /**
   * 启动时一个 Bot 都没有：左栏「+」面板自动下拉展开引导新建；
   * AppSidebar 消费后即复位。
   */
  autoOpenStartPanel = $state(false);
  /**
   * 扩展中心当前分组（市场 / 待安装 / 已安装 / 本机技能 / 设置）；`openExtensionCenter(tab)`
   * 指定，用户可再切换。侧栏扩展中心按钮在有「待安装」插件时直达 pending。
   */
  extensionCenterTab = $state<ExtensionCenterTab>('installed');
  /**
   * 「已安装」列表的内容筛选（D104：技能 / 连接 / MCP / 邮件由插件贡献自动归类，
   * 不再是独立页签而是筛选条件）。深链旧分组名 / `plugins-filter-*` 锚点都会落到这里。
   */
  extensionCenterFilter = $state<ExtensionCenterFilter>('all');
  /**
   * D105 P4：`localCollab` 旧深链 → 已安装页 + 滚动到「本机应用协作」系统卡。
   * ExtensionInstalled 消费后即复位（同 autoOpenStartPanel 的模式）。
   */
  extensionCenterSystemCardFocus = $state(false);
  /**
   * D124：深链到某个插件的详情管理视图（设置页能力槽位「插件提供」行、Bot 详情
   * 条目的「去配置」落点）。ExtensionInstalled 消费后即复位；筛选变化也清空。
   */
  extensionCenterPluginFocus = $state<string | null>(null);

  /**
   * 全局搜索层是否打开（侧栏搜索按钮 / Cmd+K 共用）。状态放 shell 而不是 AppSidebar：
   * 窄屏下侧栏只在「对话」列表层挂载，Cmd+K 与搜索层都要在任意 tab / 详情层可用；
   * 宽窄切换（整树重挂载）也不丢。
   */
  searchOpen = $state(false);

  openSearch(): void {
    this.searchOpen = true;
  }

  closeSearch(): void {
    this.searchOpen = false;
  }

  /**
   * 打开扩展中心。旧的分组页名（skills / connections / mcp / mail / localCollab）是深链别名：
   * 前四个落到「已安装」并选中对应内容筛选；`localCollab` 落到「已安装 / 全部」并滚动到
   * 系统卡（本机应用协作收编为卡片，不再占页签）。
   * `anchor` 为目录条目的 `plugins-filter-*` 锚点时同样选中筛选。
   *
   * 宽屏：扩展中心是设置页里的一个分类（`settingsSection = 'extension-center'`），
   * 打开它即打开设置页；`settings` 页签带锚点时（如 `plugins-updates`）一并设置
   * 分区内锚点。窄屏：直达底部「扩展」tab（覆盖层随之收起，selectTab 语义）。
   */
  openExtensionCenter(tab: ExtensionCenterTarget = 'installed', anchor?: string): void {
    const resolved = resolveExtensionCenterTarget(tab, anchor);
    this.extensionCenterTab = resolved.tab;
    this.extensionCenterFilter = resolved.filter;
    this.extensionCenterSystemCardFocus = resolved.systemCard;
    // D124：带插件深链的调用方先置 extensionCenterPluginFocus，再调本方法进「已安装」。
    if (tab !== 'installed') this.extensionCenterPluginFocus = null;
    if (narrowLayout.narrow) {
      narrowLayout.selectTab('extensions');
      return;
    }
    this.closeNarrowSettings();
    this.settingsAnchor = null;
    this.settingsSection = 'extension-center';
    this.settingsOpen = true;
    if (resolved.tab === 'settings' && anchor !== undefined) this.settingsAnchor = anchor;
  }

  /**
   * 打开设置页，可指定初始分区与分区内锚点（如「模型 → 默认模型」）。
   * 旧深链 `mcp` / `developer` / `plugins` 改开扩展中心（「应用」「插件」分区已移除，
   * 连接相关在扩展中心对应分组、插件供应链设置在扩展中心「设置」页签）。
   *
   * 窄屏重路由（33-narrow-layout）：不打开宽屏设置页——不带分区落到 NarrowSettings
   * 分组列表页，带分区直达该分区详情页；「通讯录」「用户画像」是底部 tab，
   * 深链直接切 tab；旧深链（含 plugins）照旧先改开扩展中心（窄屏即「扩展」tab）。
   */
  openSettings(section?: SettingsSectionId, anchor?: string): void {
    if (section !== undefined) {
      const target = settingsSectionExtensionTarget(section);
      if (target !== null) {
        this.closeSettings();
        this.openExtensionCenter(target, anchor);
        return;
      }
    }
    if (narrowLayout.narrow) {
      if (section === undefined) {
        this.narrowSettingsSection = null;
        this.narrowSettingsAnchor = null;
        this.narrowSettingsFromLink = false;
        this.narrowSettingsOpen = true;
        return;
      }
      const resolved = resolveSettingsSection(section);
      if (NARROW_HIDDEN_SETTINGS_SECTIONS.has(resolved.section)) {
        narrowLayout.selectTab(resolved.section === 'contacts' ? 'contacts' : 'me');
        return;
      }
      this.narrowSettingsSection = resolved.section;
      this.narrowSettingsAnchor = anchor ?? null;
      // 深链直达详情页：返回一次回到来源页（聊天里的「去配置模型」等），不是分组列表。
      this.narrowSettingsFromLink = true;
      this.narrowSettingsOpen = true;
      return;
    }
    // 旧深链别名已在上面改开扩展中心，到这里的一定是真实分区。团队端点（T5）
    // 分区被拒 surfaces 时回落到第一个可见分区（与窄屏的 resolveSettingsSection
    // 同口径——设置卡深链是导航的旁路）；非团队上下文 resolveSettingsSection
    // 是恒等映射，行为与现状一致。
    this.settingsSection = resolveSettingsSection(section ?? 'general').section;
    this.settingsAnchor = anchor ?? null;
    this.settingsOpen = true;
  }

  /**
   * 退出设置：宽屏设置页（回到打开前的对话 / 工作台）与窄屏全屏页统一关闭——
   * 调用方（设置左栏「返回对话」、新建 Bot 后进会话等）不用区分当前是哪种形态，
   * 否则窄屏的 z-50 设置页会盖在已切走的 tab 之上。
   */
  closeSettings(): void {
    this.settingsOpen = false;
    this.closeNarrowSettings();
  }

  /**
   * 窄屏设置全屏页（33-narrow-layout）：`narrowSettingsSection` 为 null 是分组
   * 列表页，否则是分组详情页；由 NarrowSettings 渲染，宽屏不用。
   */
  narrowSettingsOpen = $state(false);
  narrowSettingsSection = $state<SettingsSectionId | null>(null);
  /** 打开详情页时要滚动到的分区内锚点；NarrowSettings 渲染完消费并复位。 */
  narrowSettingsAnchor = $state<string | null>(null);

  /** 详情页是否由深链直达（返回一次回到来源页，而不是先回分组列表）。 */
  narrowSettingsFromLink = $state(false);

  closeNarrowSettings(): void {
    this.narrowSettingsOpen = false;
    this.narrowSettingsSection = null;
    this.narrowSettingsAnchor = null;
    this.narrowSettingsFromLink = false;
  }

  /** 列表页点进某个分组详情。 */
  selectNarrowSettingsSection(section: SettingsSectionId): void {
    this.narrowSettingsSection = section;
    this.narrowSettingsFromLink = false;
  }

  /**
   * 窄屏设置页的「返回」：列表点进的详情回列表；深链直达的详情与列表页本身都直接
   * 关闭页面（回到来源页）。Esc 同路径。
   */
  backNarrowSettings(): void {
    if (this.narrowSettingsSection !== null && !this.narrowSettingsFromLink) {
      this.narrowSettingsSection = null;
      this.narrowSettingsAnchor = null;
      return;
    }
    this.closeNarrowSettings();
  }

  /**
   * 宽 / 窄形态切换时统一复位设置类浮层状态：宽屏的设置页与窄屏的 NarrowSettings
   * 是两套互不相通的状态，不复位会出现「窄屏设置页开着→拉宽→再拉窄，设置页自己
   * 弹出」或「宽屏设置页开着拉窄，页面还留在窄屏里」。底部 tab 回到「对话」，
   * 往返后落点可预期。Bot 详情覆盖层由 BotDetailOverlay 按「是否仍需覆盖层」自行收放。
   */
  resetForLayoutChange(): void {
    this.settingsOpen = false;
    this.closeNarrowSettings();
    narrowLayout.tab = 'chats';
  }

  /**
   * 右栏要切到的标签（D80：回执卡 / 提议卡 / 定时消息标签的「全部定时任务」）；
   * RightPanel 消费后复位。
   */
  rightPanelTabRequest = $state<string | null>(null);

  /**
   * 页签请求的目标对话（null = 立即应用到当前对话）。跨对话入口（左栏任务徽标）
   * 带上目标 id：RightPanel 等当前对话切到它之后再消费，避免被「切对话恢复上次
   * tab」的 effect 覆盖回详情。
   */
  rightPanelTabRequestConversationId = $state<string | null>(null);

  toggleRightPanel(): void {
    this.rightPanelCollapsed = !this.rightPanelCollapsed;
  }

  /** 展开右栏并切到「定时任务」（单聊右栏；项目组的定时任务在项目详情页分区里）。 */
  openSchedules(): void {
    this.rightPanelCollapsed = false;
    this.rightPanelTabRequestConversationId = null;
    this.rightPanelTabRequest = 'schedules';
  }

  /** 展开右栏并切到「触发器」（与定时任务同层的独立入口；项目组的触发器在项目详情页分区里）。 */
  openTriggers(): void {
    this.rightPanelCollapsed = false;
    this.rightPanelTabRequestConversationId = null;
    this.rightPanelTabRequest = 'triggers';
  }

  /** 展开右栏并切到「便签」（仅私聊）：从消息侧追加便签后把结果展示出来。 */
  openConversationNotes(): void {
    this.openBotPanel('notes');
  }

  /**
   * 右栏切到页签后要滚动到的锚点（[data-settings-anchor]，如 Bot 配置里的「模型」）；
   * RightPanel 渲染完目标页签后消费并复位。
   */
  botPanelAnchor = $state<string | null>(null);

  /**
   * 打开 Bot 详情并切到页签、滚到锚点（对话内设置卡的「在设置中打开」，
   * todo/conversational-app-setup.md §6.1）。窄屏右栏是全屏覆盖层
   * （BotDetailOverlay）；宽屏不管并排还是覆盖抽屉都展开 rightPanelCollapsed
   * 即可，形态由渲染层按窗口宽自适。
   */
  openBotPanel(tab: string, anchor?: string, targetConversationId?: string | null): void {
    if (narrowLayout.narrow) narrowLayout.openBotDetail();
    else this.rightPanelCollapsed = false;
    this.rightPanelTabRequestConversationId = targetConversationId ?? null;
    this.rightPanelTabRequest = tab;
    this.botPanelAnchor = anchor ?? null;
  }

  /**
   * 左栏任务徽标：切到该 Bot 对话（调用方先 await 选会话）后展开右栏并激活
   * 「任务」tab。请求带目标对话 id，RightPanel 切到位才消费。
   */
  openBotTasks(conversationId: string): void {
    this.openBotPanel('tasks', undefined, conversationId);
  }

  /**
   * 请求打开当前会话所绑工作目录的「目录设置」对话框（可带锚点）：WorkdirSelector（Bot 配置页签 /
   * 群信息里）消费并复位；会话还没绑工作目录时先走系统目录选择器，保存确认后才绑定。
   */
  workdirSettingsRequest = $state<{ anchor: string | null } | null>(null);

  openWorkdirSettings(anchor?: string): void {
    // 团队端点（T5）：'workdir-pick' 被拒 surfaces 时入口不存在——深链回落为
    // no-op（工作目录只能由服务端 workdirRoots 供给，成员不得注册主机路径，
    // 62.08 §2）。非团队上下文 isTeamHidden 恒 false，行为与现状一致。
    if (isTeamHidden('workdir-pick')) return;
    this.openBotPanel('profile');
    this.workdirSettingsRequest = { anchor: anchor ?? null };
  }
}

export const shell = new ShellState();
