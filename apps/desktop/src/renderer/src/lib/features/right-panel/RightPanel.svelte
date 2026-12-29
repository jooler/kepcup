<script lang="ts">
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { onMount, tick, untrack } from 'svelte';
  import { fade } from 'svelte/transition';
  import {
    X,
    Monitor,
    Pencil,
    Info,
    Blocks,
    ListTodo,
    StickyNote,
    GitBranch,
  } from '@lucide/svelte';
  import type { BotProfile, GitStatusResult } from '@kepcup/shared';
  import { t, errorText, type MessageKey } from '$lib/i18n';
  import { connections, type SourceId } from '$lib/rpc/connections.svelte';
  import { motionMs, MOTION } from '$lib/motion';
  import { toast } from 'svelte-sonner';
  import { shell } from '$lib/stores/shell.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { sidebarSections } from '$lib/features/sidebar/sidebar-sections.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import { uploadedAvatarShapeClass } from '$lib/avatars/presets';
  import BotProfileForm from '$lib/features/bot-panel/BotProfileForm.svelte';
  import AgentBadge from '$lib/features/bot-panel/AgentBadge.svelte';
  import {
    BOT_CONFIG_ANCHOR_SECTIONS,
    BOT_CONFIG_SECTION_LABEL_KEYS,
    type BotConfigSection,
  } from '$lib/features/bot-panel/bot-config-sections';
  import BotMenu from './BotMenu.svelte';
  import BotWidgetsTab from './BotWidgetsTab.svelte';
  import BotTasksPanel from './BotTasksPanel.svelte';
  import BotGitTab from './BotGitTab.svelte';
  import NotesTab from './NotesTab.svelte';
  import MemberContactPanel from './MemberContactPanel.svelte';
  import DetailHeader from './DetailHeader.svelte';
  import { botTasks } from './bot-tasks.svelte';
  import { botActiveTasks } from '$lib/features/sidebar/bot-active-tasks.svelte';
  import WorkdirSelector from '$lib/features/workdirs/WorkdirSelector.svelte';
  import MemoryTab from './MemoryTab.svelte';
  import SkillsTab from './SkillsTab.svelte';
  import {
    findNode,
    findParent,
    memoryNav,
    type MemoryCategoryNode,
  } from './memory-categories.svelte';
  import { skillNav } from './skills-nav.svelte';
  import WikiBrowser from '../wiki/WikiBrowser.svelte';
  import SchedulesPanel from './SchedulesPanel.svelte';
  import WatchesPanel from '$lib/features/watches/WatchesPanel.svelte';
  import TriggersPanel from '$lib/features/triggers/TriggersPanel.svelte';
  import AvatarPicker from './AvatarPicker.svelte';
  import EgressSummary from '$lib/features/bot-panel/EgressSummary.svelte';
  import ExportBotTemplateButton from '$lib/features/bot-template/ExportBotTemplateButton.svelte';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import {
    loadTeamBots,
    teamBots,
    teamBotsOf,
    type TeamTaskEngineOption,
  } from '$lib/features/team/team-bots.svelte';
  import {
    failedModelOptionsView,
    modelOptionsViewOf,
    panelProfileWriteRoute,
    teamActiveTaskCount,
    teamReadOnlyOf,
  } from './team-source';
  import {
    botPanelEditAction,
    botPanelRemoveAction,
    teamBotPatchOfProfile,
  } from '$lib/features/team/team-bot-dialogs.svelte';
  import TeamWorkdirPicker from '$lib/features/team/TeamWorkdirPicker.svelte';
  import { showBrowser, closeBrowser, BROWSER_SHOW_BTN_CLASS } from './show-browser';
  import { browserPages } from '$lib/stores/browser-pages.svelte';
  import { deepEqual, isEngineOnlyChange, reconcileBotDraft } from './bot-draft';
  import { nextFrame, revealSettingsAnchor } from '$lib/features/settings/anchor-scroll';
  import {
    defaultPanelTab,
    panelTabAvailable,
    restorePanelTab,
    savePanelTab,
    type PanelTab,
  } from './panel-tab-persist';
  import { resolvePanelTabRequest } from './panel-tab-request';
  import { deletePreviewHomeLabel } from '../contacts/delete-preview-home';
  import { BotGroupLoader } from './bot-group.svelte';
  import {
    botGroupAfterLeaderToggle,
    groupLeaderToggleToast,
    shouldRetryBotGroupAfterFailure,
  } from './group-leader-config';

  const conversation = $derived(chat.current?.conversation ?? null);
  const bot = $derived(chat.current?.conversation.bot ?? null);
  /**
   * 头像按钮的形状跟随遮罩：只有「上传头像 + 圆角方」才变方，预置头像 / 首字母
   * 占位仍是圆，避免圆按钮里套方图（按钮本身、hover 蒙层、焦点环共用这一个类）。
   */
  const avatarShapeClass = $derived(uploadedAvatarShapeClass(bot?.avatar, bot?.avatarMask));
  browserPages.start();
  // 仅当该 Bot 在当前对话里已拉起浏览器页面时显示「查看浏览器」。
  const browserOpen = $derived(
    bot !== null && conversation !== null && browserPages.has(bot.id, conversation.id),
  );
  const grants = $derived(permissions.grants);
  const confirmMode = $derived(permissions.sandbox !== null && !permissions.sandbox.available);
  // 窄屏（33-narrow-layout），或宽屏但放不下并排右栏：本组件渲染为全屏 Bot 详情覆盖层
  // （BotDetailOverlay），无左边框、✕ 关闭的是覆盖层，头部让出 macOS 红绿灯占位。
  const narrow = $derived(sidebarLayout.panelAsOverlay);
  const isMac = IS_MAC_DESKTOP;

  // D116：任务 tab 的列表与「任务」tab 触发器的进行中徽标共用 botTasks；按
  // Bot **id** 变化重载（不在 bot 对象被资料更新替换时重载，否则会无谓重置
  // 游标、丢掉已加载的深页）。
  // 徽标口径不读已加载页（分页后只有第一页），改用左栏同一份进行中台账
  // （`tasks.activeByBot` 快照 + `task.updated` 增量），与左栏 Bot 徽标一致。
  const activeTaskCount = $derived.by(() => {
    if (bot === null) return 0;
    // 团队来源不读 `tasks.activeByBot`（服务端 deny）：徽标改用该来源 botTasks 切片
    // 的进行中条目（同一 `task.updated` 流，与任务 tab 同一份数据）。
    if (teamConversation) return teamActiveTaskCount(botTasks.sliceOf(panelSource), bot.id);
    return botActiveTasks.countFor(bot.id);
  });
  let taskListBotId: string | null = null;
  let taskListSource: SourceId | null = null;
  $effect(() => {
    const current = bot;
    const source = panelSource;
    if (current === null || current.status !== 'active') return;
    if (!teamConversation) botActiveTasks.start();
    if (current.id === taskListBotId && source === taskListSource) return;
    taskListBotId = current.id;
    taskListSource = source;
    if (!teamConversation) {
      // 换 Bot 时补一次全量快照（徽标平时靠 task.updated 增量、core 就绪/重连对账与窗口聚焦重拉）。
      void botActiveTasks.refresh();
    }
    void botTasks.load(current.id, source);
  });

  let draft = $state<BotProfile | null>(null);
  /**
   * D116 多 tab + 便签：头部资料卡下切换 任务（默认，第一位）/ 组件 / Git（工作
   * 目录是 git 仓库时）/ 便签（仅私聊）/ 配置（原详情二级菜单，末位）。
   * tab 条手写（不用 components/ui/tabs——bits-ui 输出 data-state 而样式变体
   * 在 data-active 上）。
   *
   * tab 按对话记忆：每个对话恢复自己上次停留的 tab（localStorage，见
   * panel-tab-persist.ts）；应用重启 / 面板重新挂载 / 切回对话都走同一条恢复。
   */
  const conversationId = $derived(conversation?.id ?? null);
  const workdirId = $derived(conversation?.workdirId ?? null);
  /**
   * Git tab 是否可用：工作目录绑定存在且是 git 仓库时动态加入 tabs（见下方
   * probe）。探测未完成 / 非仓库都不显示；探测到非仓库后若当前停在 git 则
   * 退回第一个可用 tab（任务）。
   */
  let gitRepoAvailable = $state(false);
  let gitRepoChecked = $state(false);
  let gitProbeSeq = 0;
  $effect(() => {
    const id = conversationId;
    const dirId = workdirId;
    const source = chat.currentSource;
    gitRepoAvailable = false;
    gitRepoChecked = false;
    if (id === null || dirId === null) {
      gitProbeSeq += 1;
      gitRepoChecked = true;
      return;
    }
    const connection = connections.get(source);
    let disposed = false;
    const probe = (): void => {
      const seq = ++gitProbeSeq;
      void connection
        .call('git.status', { conversationId: id })
        .then((result) => {
          if (disposed || seq !== gitProbeSeq) return;
          gitRepoAvailable = (result as GitStatusResult).isRepo === true;
          gitRepoChecked = true;
        })
        .catch(() => {
          if (disposed || seq !== gitProbeSeq) return;
          gitRepoAvailable = false;
          gitRepoChecked = true;
        });
    };
    probe();
    // Re-probe when the bound workdir changes on disk (e.g. `git init` /
    // directory refresh) or when the window regains focus; background probes
    // update availability without resetting the current tab first.
    const offWorkdir = connection.onEvent('workdir.updated', (payload) => {
      const changed = (payload as { workdir?: { id?: string } }).workdir;
      if (changed?.id === dirId) probe();
    });
    const onFocus = (): void => probe();
    window.addEventListener('focus', onFocus);
    return () => {
      disposed = true;
      gitProbeSeq += 1;
      offWorkdir();
      window.removeEventListener('focus', onFocus);
    };
  });
  /** 该对话上次停留的 tab；没有记录、已不适用或为已移除的旧 tab 时取第一个可用 tab。 */
  function storedTab(id: string | null, type: string | null): PanelTab {
    return restorePanelTab(globalThis.localStorage ?? null, id, type);
  }
  // 初始值只取一次（untrack）：挂载时的对话决定第一眼的 tab，之后的对话
  // 切换由下面的 effect 接续。
  const initialTab = untrack(() => storedTab(conversationId, conversation?.type ?? null));
  let tab = $state<PanelTab>(initialTab);
  /** 当前 tab 属于哪个对话；切对话时据此加载新对话的记录。 */
  let tabConversationId = $state<string | null>(untrack(() => conversationId));
  /**
   * 配置 tab（原「详情」，内部 id 仍为 detail）的统一下钻状态：null = 菜单首页；
   * 否则为下钻的详情——配置条目（BotProfileForm section 模式）或原各 tab 的内容。
   * 深链锚点按 BOT_CONFIG_ANCHOR_SECTIONS 直达对应配置条目。组件 tab 无下钻
   * （2026-11-06 精简：metadata 上卡、菜单只留删除）。
   */
  type PanelDetail =
    | { kind: 'profile'; section: BotConfigSection }
    | { kind: 'details' }
    | { kind: 'memory' }
    | { kind: 'skills' }
    | { kind: 'wiki' }
    | { kind: 'access' }
    | { kind: 'schedules' }
    | { kind: 'triggers' }
    | { kind: 'watches' };
  let detail = $state<PanelDetail | null>(null);
  let workdirSelector = $state<WorkdirSelector | null>(null);
  /** tab 条的固定顺序（任务 / 组件 / Git / 便签 / 配置）与图标。 */
  const PANEL_TABS: Array<{ id: PanelTab; icon: typeof Info }> = [
    { id: 'tasks', icon: ListTodo },
    { id: 'widgets', icon: Blocks },
    { id: 'git', icon: GitBranch },
    { id: 'notes', icon: StickyNote },
    { id: 'detail', icon: Info },
  ];

  /** 详情标题的文案键（返回头 + 深链共用）。 */
  const DETAIL_TITLE_KEYS: Record<Exclude<PanelDetail['kind'], 'profile'>, MessageKey> = {
    details: 'rightPanel.configDetails',
    memory: 'rightPanel.tabMemory',
    skills: 'rightPanel.tabSkills',
    wiki: 'rightPanel.tabWiki',
    access: 'rightPanel.tabAccess',
    schedules: 'rightPanel.tabSchedules',
    triggers: 'triggers.title',
    watches: 'watches.title',
  };

  /** 各 tab 的文案键（tab 条）。 */
  const TAB_LABEL_KEYS: Record<PanelTab, MessageKey> = {
    detail: 'rightPanel.tabDetail',
    widgets: 'rightPanel.tabWidgets',
    tasks: 'rightPanel.tabTasks',
    git: 'rightPanel.tabGit',
    notes: 'rightPanel.tabNotes',
  };

  /**
   * 便签目前只在 Bot 与用户的私聊里提供入口（项目组 / Bot 间对话不显示）；
   * Git tab 只在工作目录是 git 仓库时加入。
   */
  const panelTabs = $derived(
    PANEL_TABS.filter(
      (entry) =>
        panelTabAvailable(entry.id, conversation?.type ?? null) &&
        (entry.id !== 'git' || gitRepoAvailable),
    ),
  );

  // 切到不支持便签的对话时，正在看的便签 tab 退回第一个可用 tab。
  $effect(() => {
    if (tab === 'notes' && conversation?.type !== 'direct')
      tab = defaultPanelTab(conversation?.type ?? null);
  });

  // 工作目录不是 git 仓库（或探测失败 / 绑定被移除）时，正在看的 git tab 退回第一个可用 tab。
  $effect(() => {
    if (tab === 'git' && gitRepoChecked && !gitRepoAvailable)
      tab = defaultPanelTab(conversation?.type ?? null);
  });

  // 每个对话记住自己上次打开的 tab：切对话先按新对话的记录恢复（应用重启 /
  // 面板重挂载由上面的初始化 + 本 effect 覆盖），随后 tab 的任何变化都写回
  // 当前对话。便签的适用性由 storedTab 兜底（非法类型退回默认 tab）。
  $effect(() => {
    const id = conversationId;
    const type = conversation?.type ?? null;
    if (id === tabConversationId) return;
    tabConversationId = id;
    tab = storedTab(id, type);
  });

  $effect(() => {
    const id = tabConversationId;
    const value = tab;
    if (id !== null) savePanelTab(globalThis.localStorage ?? null, id, value);
  });

  // D80（回执卡 / 提议卡的「全部定时任务」）、设置卡深链（'profile' / 'skills'）
  // 与左栏任务徽标（'tasks'）：一律由 resolvePanelTabRequest 解释。「notes」来自
  // 消息侧的「追加到便签」——直接切到便签 tab（仅私聊；不适用的对话回退第一个可用 tab）。
  //
  // 跨对话请求（任务徽标）带目标对话 id：当前对话还没切到它时先不消费（返回
  // wait 留在 store 里），切到后本 effect 因依赖 conversationId 再跑一次。消费时
  // 同步 tabConversationId —— 上面「切对话恢复上次 tab」的 effect 看到 id 相同就
  // 直接返回，不会在同一批刷新里把这次的 tab 覆盖回该对话记录。
  $effect(() => {
    const outcome = resolvePanelTabRequest({
      requested: shell.rightPanelTabRequest,
      targetConversationId: shell.rightPanelTabRequestConversationId,
      conversationId,
      conversationType: conversation?.type ?? null,
    });
    if (outcome === null || outcome.kind === 'wait') return;
    shell.rightPanelTabRequest = null;
    shell.rightPanelTabRequestConversationId = null;
    tabConversationId = conversationId;
    tab = outcome.tab;
    if (outcome.detail !== undefined) {
      detailReturnToDetails = false;
      detail = outcome.detail === null ? null : { kind: outcome.detail };
    }
  });

  /** 从「详情」二级页面下钻的具体详情返回时回到二级页面（而非配置首页）。 */
  let detailReturnToDetails = $state(false);

  function openDetail(target: PanelDetail): void {
    detailReturnToDetails = detail?.kind === 'details';
    detail = target;
  }

  /** 具体详情的返回：回到来源页（从「详情」页下钻的回「详情」页，否则回配置首页）。 */
  function backFromDetail(): void {
    detail = detailReturnToDetails ? { kind: 'details' } : null;
    detailReturnToDetails = false;
  }

  /**
   * 实际渲染的 tab：探测中 / 不可用的 git、非私聊的 notes 在 effect 复位前先按
   * 第一个可用 tab（任务）渲染，避免闪到配置页或空白。
   */
  const viewTab = $derived.by<PanelTab>(() => {
    const fallback = defaultPanelTab(conversation?.type ?? null);
    if (tab === 'git' && !(gitRepoAvailable && conversation !== null)) return fallback;
    if (tab === 'notes' && conversation?.type !== 'direct') return fallback;
    return tab;
  });

  /**
   * 记忆详情的面包屑（DetailHeader 用）：根段「记忆」点击回顶层目录，其后每级
   * 分类按路径展示、点击对应跳转；末段为当前位置不可点。仅 memory 详情有
   * （Wiki 详情的面包屑随头行一起由 WikiBrowser 自绘）。
   */
  const detailBreadcrumb = $derived.by(() => {
    if (detail === null || detail.kind !== 'memory') return undefined;
    const chain: MemoryCategoryNode[] = [];
    for (
      let node = memoryNav.id === null ? null : findNode(memoryNav.id);
      node !== null;
      node = findParent(node.id)
    ) {
      chain.unshift(node);
    }
    const crumbs: Array<{ label: string; onJump?: () => void }> = [];
    crumbs.push({
      label: t(DETAIL_TITLE_KEYS.memory),
      ...(chain.length > 0 ? { onJump: () => memoryNav.select(null) } : {}),
    });
    for (const node of chain) {
      crumbs.push({
        label: t(node.labelKey),
        ...(node.id !== memoryNav.id ? { onJump: () => memoryNav.select(node.id) } : {}),
      });
    }
    return crumbs;
  });
  // 对话内设置卡的深链（shell.openBotPanel）：按锚点映射直接落到二级菜单对应
  // 配置条目，再滚到 [data-settings-anchor]。草稿克隆完才渲染配置表单，找不到
  // 就逐帧重试一小会儿（anchor-scroll.ts）。
  $effect(() => {
    const anchor = shell.botPanelAnchor;
    if (anchor === null) return;
    const section = BOT_CONFIG_ANCHOR_SECTIONS[anchor];
    tab = 'detail';
    detailReturnToDetails = false;
    detail = section !== undefined ? { kind: 'profile', section } : null;
    void revealSettingsAnchor({
      anchor,
      container: () => document.querySelector('[data-testid="bot-panel-content"]'),
      flush: tick,
      wait: nextFrame,
      attempts: 30,
      clear: () => (shell.botPanelAnchor = null),
    });
  });

  /** 「其它」分组：移除 Bot（删除全部数据，历史保留为只读）。 */
  let removeOpen = $state(false);
  let removePreview = $state({
    conversations: 0,
    messages: 0,
    ledProjects: [] as Array<{ id: string; title: string | null }>,
    homeBytes: 0,
    homeFiles: 0,
    homeTruncated: false,
  });
  let removing = $state(false);

  /**
   * 「移除 Bot」行的成员面判定：团队服务器上 core `bots.delete` /
   * `bots.deletionPreview` 对成员一律 deny（method-policy bot-edit 拒绝面）——
   * 旧链路点击无反应的根因。所有者 Bot（canDelete）改走 `team.bots.delete`，
   * 其余（butler / 管理员共享 / 非所有者 / 清单未解析）隐藏该行；非团队上下文
   * 维持本地 core 链路。清单由下方 effect 自足加载，面板不依赖侧栏的加载时机。
   */
  const removeAction = $derived(
    botPanelRemoveAction({
      teamActive: teamContext.active,
      conversationSource: chat.currentSource,
      botId: bot?.id ?? null,
      systemButler: bot?.systemRole === 'butler',
      resolveSlice: teamBotsOf,
    }),
  );
  /**
   * 参数编辑 / 工作路径的成员面判定（botPanelRemoveAction 的姊妹函数）：所有者
   * Bot（canEdit）→ Profile 保存与工作路径改绑改走 `team.bots.update`（core
   * `bots.update` / `workdirs.*` 在服务器上是 bot-edit / workdir-pick 拒绝面，
   * 旧链路「改参数静默 403」「工作路径行缺失 / 点击报错」即源于此）；其余回退
   * 本地链路（行为不变）。与 removeAction 共用同一条自足加载 effect。
   */
  const editAction = $derived(
    botPanelEditAction({
      teamActive: teamContext.active,
      conversationSource: chat.currentSource,
      botId: bot?.id ?? null,
      resolveSlice: teamBotsOf,
    }),
  );
  /**
   * 当前对话是否在团队来源上（web 团队端点 / 桌面融合团队来源）：本机会话工作
   * 目录选择器（workdirs.* 全是本机 core 面）对团队对话不存在——服务端 deny
   * 之外，客户端也按同一规则隐藏整行（B-3 惯例）。
   */
  const teamConversation = $derived(teamContext.active || chat.currentSource !== 'local');
  /**
   * 右栏所有数据读取的来源（62.08 多来源）：桌面融合下是当前会话的 `team:<hash>`，
   * 本机 / web 团队端点是 `'local'`（web 团队端点下 core 即 team-server，同一调用
   * 自动落回服务端）。所有子面板按它走 `callSource`，绝不回落本机数据。
   */
  const panelSource = $derived<SourceId>(chat.currentSource);
  /** 团队层方法（team.bots.*）所在的来源：web 团队端点恒 'local'，桌面融合取当前团队来源。 */
  const teamApiSource = $derived<SourceId>(teamContext.active ? 'local' : chat.currentSource);
  /**
   * 团队来源只读态（本地来源恒 false）：仅当 `team.bots.list` 已加载且该 Bot 的
   * `canEdit` 为真（所有者）时可编辑；清单未加载 / 加载失败 / 非所有者一律只读，
   * 绝不回落本机写入链路（`teamReadOnlyOf` 内含同一判定）。
   */
  const teamReadOnly = $derived(teamReadOnlyOf(teamConversation, editAction));
  /**
   * 该 Bot 所在左栏分组与负责人（`sidebar.botGroup`）：负责人挂在 Bot 单聊所在的
   * 左栏命名分组上（不是 `bot.kind` 领域分类）。`sidebarSections.state` 随
   * `sidebar.changed` 刷新，效果依赖它，在分组归属 / 负责人变化后重拉。
   */
  const botGroupLoader = new BotGroupLoader();
  $effect(() => {
    botGroupLoader.sync(bot?.id ?? null, teamConversation, sidebarSections.state);
  });
  const botGroupLoaded = $derived(
    bot !== null &&
      !teamConversation &&
      botGroupLoader.ownerBotId === bot.id &&
      !botGroupLoader.failed,
  );
  const botGroupReadFailed = $derived(
    bot !== null &&
      !teamConversation &&
      botGroupLoader.ownerBotId === bot.id &&
      botGroupLoader.failed,
  );
  const botGroupStaleCore = $derived(botGroupReadFailed && botGroupLoader.staleCore);
  /** 仅当已读成功且属于当前 Bot 时才采用，切换 Bot / 失败时不会沿用上一个 Bot 的分组名。 */
  const currentBotGroup = $derived(
    bot !== null &&
      !teamConversation &&
      botGroupLoader.ownerBotId === bot.id &&
      !botGroupLoader.failed
      ? botGroupLoader.group
      : null,
  );
  const groupLeader = $derived(
    currentBotGroup !== null && bot !== null && currentBotGroup.leaderBotId === bot.id,
  );
  /**
   * 同一左栏分组里另一个正在生效的负责人名字：非空时右栏开关旁提示「开启将替换它」。
   * 负责人 id 来自 `sidebar.botGroup.leaderBotId`，名字从通讯录（`bot.updated` 维护）查。
   */
  const otherGroupLeaderName = $derived.by(() => {
    const leaderId = currentBotGroup?.leaderBotId ?? null;
    if (bot === null || leaderId === null || leaderId === bot.id) return null;
    return contacts.bots.find((entry) => entry.id === leaderId)?.name ?? leaderId;
  });

  function retryBotGroup(): void {
    botGroupLoader.retry();
  }

  async function setGroupLeader(enabled: boolean): Promise<void> {
    const currentBot = bot;
    if (currentBot === null) return;
    const layoutBeforeCall = sidebarSections.state;
    try {
      const result = await sidebarSections.setBotLeader(currentBot.id, enabled);
      // 用返回的新 layout 立即回填开关状态，不等 sidebar.changed 触发重拉。
      if (botGroupLoader.ownerBotId === currentBot.id) {
        const next = botGroupAfterLeaderToggle(
          botGroupLoader.group,
          currentBot.id,
          enabled,
          result.layout,
        );
        if (next !== null) botGroupLoader.group = next;
      }
      const notice = groupLeaderToggleToast({
        enabled,
        botName: currentBot.name,
        ...(result.replacedBotId !== undefined ? { replacedBotId: result.replacedBotId } : {}),
        lookupBotName: (id) => contacts.bots.find((entry) => entry.id === id)?.name,
      });
      toast.success(t(notice.key, notice.params));
    } catch (error) {
      toast.error(
        errorText(
          (error as { code?: string } | undefined)?.code,
          t('rightPanel.groupLeader.toastFailed'),
        ),
      );
      // 可能因分组漂移失败：重拉左栏分组归属，不让界面停在旧状态。store 失败时
      // 已 reload() 替换 layout（effect 会随 layout 变化重拉一次），只有引用未变
      // 时才在这里显式重试，避免同一失败路径发两次 `sidebar.botGroup`。
      if (
        shouldRetryBotGroupAfterFailure({
          currentBotId: currentBot.id,
          activeBotId: bot?.id ?? null,
          layoutBefore: layoutBeforeCall,
          layoutAfter: sidebarSections.state,
        })
      ) {
        retryBotGroup();
      }
    }
  }
  // 成员面 Bot 清单自足加载：键只取对话身份与团队态（不依赖切片内容，避免
  // 「加载 → 切片更新 → 重触发」回环）。
  $effect(() => {
    const teamSource = teamContext.active
      ? 'local'
      : chat.currentSource !== 'local'
        ? chat.currentSource
        : null;
    const botId = bot?.id ?? null;
    if (teamSource !== null && botId !== null) void loadTeamBots(teamSource);
  });

  /**
   * 团队来源的模型 / 任务引擎选项（team.bots.modelOptions）：**只要**当前是团队
   * 来源就请求（不再要求所有者可编辑——只读视图也要显示服务端模型标签）。团队端点
   * 上 settingsStore.providers 恒空（providers.list admin plane）、桌面融合则是本机
   * 清单——都不代表服务器；表单注入该覆盖，失败保持 null 且团队来源**绝不回落本机
   * 模型**（只显示当前值 + 错误提示）。`taskEngines` / `defaultTaskEngine` 是服务端
   * 契约的可选扩展字段：缺省时引擎区块隐藏、不读本机 agentsStore。
   */
  let teamModelOptions = $state<Array<{ ref: string; label: string }> | null>(null);
  let teamModelOptionsError = $state<string | null>(null);
  let teamTaskEngines = $state<TeamTaskEngineOption[]>([]);
  let teamDefaultTaskEngine = $state<string | null>(null);
  /** 团队连接（重）建立时重拉一次选项（首次请求可能早于端口就绪）。 */
  let modelOptionsRevision = $state(0);
  $effect(() => {
    if (!teamConversation) return;
    const source = teamApiSource;
    return connections.get(source).onConnected(() => {
      modelOptionsRevision += 1;
    });
  });
  $effect(() => {
    if (!teamConversation) {
      teamModelOptions = null;
      teamModelOptionsError = null;
      teamTaskEngines = [];
      teamDefaultTaskEngine = null;
      return;
    }
    const source = teamApiSource;
    void modelOptionsRevision;
    let cancelled = false;
    void teamBots
      .modelOptionsPayload(source)
      .then((payload) => {
        if (cancelled) return;
        const view = modelOptionsViewOf(payload);
        teamModelOptions = view.models;
        teamTaskEngines = view.taskEngines;
        teamDefaultTaskEngine = view.defaultTaskEngine;
        teamModelOptionsError = null;
      })
      .catch((error) => {
        if (cancelled) return;
        const view = failedModelOptionsView();
        teamModelOptions = view.models;
        teamTaskEngines = view.taskEngines;
        teamDefaultTaskEngine = view.defaultTaskEngine;
        teamModelOptionsError = errorText(
          (error as { code?: string } | undefined)?.code,
          t('teamBot.modelOptionsFailed'),
        );
      });
    return () => {
      cancelled = true;
    };
  });

  // --- 成员面工作路径改绑（团队上下文所有者 Bot，B-10）---------------------------
  let teamWorkdirOpen = $state(false);
  /** 选中的 opaque 选项 key（服务端解析真实路径；成员端不见路径）。 */
  let teamWorkdirSelected = $state<string | null>(null);
  let teamWorkdirSaving = $state(false);
  let teamWorkdirError = $state<string | null>(null);

  /** 工作路径行的成员面变体（undefined = 团队行不渲染；摘要 = 展示名）。 */
  const teamWorkdirRow = $derived(
    editAction.kind === 'team'
      ? {
          summary: editAction.view.workdirName ?? t('teamBot.workdirUnbound'),
        }
      : undefined,
  );

  function openTeamWorkdir(): void {
    if (editAction.kind !== 'team') return;
    teamWorkdirSelected = editAction.view.workdirKey ?? null;
    teamWorkdirError = null;
    teamWorkdirOpen = true;
  }

  /** 改绑 Bot 工作路径（team.bots.update { workdirKey }）；服务端校验 B-10 边界。 */
  async function confirmTeamWorkdir(): Promise<void> {
    if (editAction.kind !== 'team' || teamWorkdirSelected === null) return;
    const { source, view } = editAction;
    teamWorkdirSaving = true;
    teamWorkdirError = null;
    try {
      await teamBots.updateBot(source, view.id, { workdirKey: teamWorkdirSelected });
      teamWorkdirOpen = false;
    } catch (error) {
      teamWorkdirError = (error as { code?: string } | undefined)?.code ?? 'INTERNAL';
    } finally {
      teamWorkdirSaving = false;
    }
  }

  /**
   * The bot leads projects: deletion is blocked (the backend would reject with
   * PROJECT_LEAD_REQUIRED). Jump to that project's members section so the
   * user can hand the lead over first.
   */
  async function goReplaceLead(conversationId: string): Promise<void> {
    removeOpen = false;
    await chat.select(conversationId);
    shell.openProjectSettings('members');
  }

  /**
   * 最近一次保存到 core 的完整 profile。头像 / 名称 / 简介的点按直编以它为
   * 基准合并，配置表单的自动保存也用它做回声抑制：RPC 回写 store 后 draft
   * 与它一致则不再触发下一轮保存。
   */
  let savedProfile = $state<BotProfile | null>(null);

  /** 当前草稿所属 Bot；换 Bot 才强制重载，同 Bot 的推送与未保存改动按字段合并。 */
  let draftBotId = $state<string | null>(null);

  $effect(() => {
    if (bot && bot.status === 'active') {
      // 草稿本身不进依赖：用户改模型只走自动保存 effect，不重跑本同步。
      const serverProfile = $state.snapshot(bot.profile) as BotProfile;
      const result = reconcileBotDraft({
        sameBot: draftBotId === bot.id,
        draft: untrack(() => draft && ($state.snapshot(draft) as BotProfile)),
        savedProfile: untrack(() => savedProfile && ($state.snapshot(savedProfile) as BotProfile)),
        serverProfile,
      });
      if (result.action === 'replace') {
        // 换 Bot 时下钻详情回到菜单首页；tab 归对话记忆，由上面的对话切换
        // effect 按新对话恢复。
        if (draftBotId !== bot.id) {
          detail = null;
          detailReturnToDetails = false;
        }
        draft = structuredClone(result.draft);
        savedProfile = bot.profile;
        draftBotId = bot.id;
      }
    } else {
      draft = null;
      savedProfile = null;
      draftBotId = null;
      detail = null;
      detailReturnToDetails = false;
      tab = defaultPanelTab(conversation?.type ?? null);
    }
  });

  /**
   * 一份完整 Profile 的持久化分派点（自动保存 / 直编 / 预置头像共用）：成员面
   * Bot（canEdit）走 `team.bots.update`（子结构整体替换，服务端三方合并回当前
   * Profile），本机 Bot 走 core `bots.update`（base 三方合并防过期覆盖）。
   */
  async function persistProfile(
    id: string,
    profile: BotProfile,
    base: BotProfile | null,
  ): Promise<void> {
    const route = panelProfileWriteRoute(teamConversation, editAction);
    if (route.kind === 'readonly') {
      // 团队来源只读态（非所有者 / 清单未加载）：直接忽略并提示，
      // **绝不**回落 contacts.update / 本机 bots.update（会写到本机同 id 的 Bot）。
      toast.error(t('teamBot.readOnlyHint'));
      return;
    }
    if (route.kind === 'team') {
      try {
        await teamBots.updateBot(route.source, id, teamBotPatchOfProfile(profile));
        // 成员面没有回传 Profile；以送出的草稿为基线做回声抑制，服务端收敛
        //（如 MCP 清单过滤）经 bot.updated 到达后由 reconcile 三方合并进草稿。
        savedProfile = $state.snapshot(profile) as BotProfile;
      } catch (error) {
        toast.error(
          errorText((error as { code?: string } | undefined)?.code, t('teamBot.editSaveFailed')),
        );
      }
      return;
    }
    try {
      const updated = await contacts.update(
        id,
        $state.snapshot(profile) as BotProfile,
        // base = 草稿出发时的版本（最近一次保存 / 合并进来的服务端 profile）：core 据此三方合并，
        // 草稿没碰的字段不会把 Bot 刚直改或设置卡刚写的值覆盖回去。换 Bot 的补救保存不带 base。
        base,
      );
      savedProfile = updated.profile;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  async function saveProfile(id: string, profile: BotProfile): Promise<void> {
    await persistProfile(
      id,
      profile,
      savedProfile !== null && draftBotId === id
        ? ($state.snapshot(savedProfile) as BotProfile)
        : null,
    );
  }

  /**
   * 配置表单自动保存：深度监听 draft（snapshot 建立全量依赖），变更后防抖
   * 落盘，无需手动保存按钮。与最近保存结果一致时跳过，避免保存回写 store
   * 引发的回声循环。
   */
  $effect(() => {
    const currentBot = bot;
    const currentDraft = draft;
    if (!currentBot || !currentDraft) return;
    // snapshot 读遍 draft 的每个字段，借此建立全量依赖。
    const draftSnapshot = $state.snapshot(currentDraft) as BotProfile;
    const saved = savedProfile && ($state.snapshot(savedProfile) as BotProfile);
    if (saved && deepEqual(saved, draftSnapshot)) return;
    // 主/轻量模型与 Agent 切换立即落盘，避免 500ms 窗口内发消息仍打旧模型。
    const delay = saved && isEngineOnlyChange(saved, draftSnapshot) ? 0 : 500;
    const timer = setTimeout(() => void saveProfile(currentBot.id, currentDraft), delay);
    return () => {
      clearTimeout(timer);
      // 防抖期间切换到其它 Bot（draft 被整体重克隆）会清掉定时器，窗口内的
      // 未落盘改动在这里立即补救。同一 Bot 的重跑（按键 / save_profile 外部
      // 更新触发重克隆）不在此列：前者交给新定时器，后者以服务端数据为准；
      // bot 为空是移除 / 关闭会话，不补写。
      if (bot && currentBot.id !== bot.id) void saveProfile(currentBot.id, currentDraft);
    };
  });

  /**
   * W8：确认切换浏览器资料后立即保存（不走防抖自动保存）；draft 随之更新，
   * 保存回写 savedProfile 后自动保存判定为一致，不会再存一次。
   */
  async function confirmBrowserProfile(next: string): Promise<void> {
    if (!bot || !draft) return;
    draft.runtime.browser_profile = next;
    await saveProfile(bot.id, draft);
  }

  /** draft 相对最近一次保存仍有未落盘改动时立即保存。 */
  function flushDirtyDraft(): void {
    if (!bot || !draft || !savedProfile) return;
    if (deepEqual($state.snapshot(draft), $state.snapshot(savedProfile))) return;
    void saveProfile(bot.id, draft);
  }

  // 右栏收起是整个卸载（ChatsArea 的 {#if}）：卸载清理里把防抖窗口内的
  // 未落盘改动立即保存，live draft/bot 就是待保存值。
  onMount(() => () => flushDirtyDraft());

  /** 名称 / 简介的点按直编：在最近保存的 profile 上做字段级合并，并带上这份基线。 */
  async function patchIdentity(patch: Partial<BotProfile['identity']>): Promise<void> {
    if (!bot) return;
    // base = 写入前所基于的整份 profile（savedProfile ?? bot.profile）：core 三方合并，
    // 没改的字段（如 Bot 刚直改的模型）不会被这份改名 / 简介盖回去。
    const base = $state.snapshot(savedProfile ?? bot.profile) as BotProfile;
    await persistProfile(
      bot.id,
      {
        ...base,
        identity: { ...base.identity, ...patch },
      } as BotProfile,
      base,
    );
  }

  // --- 名称 / 简介点按直编 -------------------------------------------------
  let pickerOpen = $state(false);
  let editingName = $state(false);
  let nameDraft = $state('');
  let editingBio = $state(false);
  let bioDraft = $state('');

  /** 编辑态输入控件挂载即聚焦，点按后光标立即可见（input / textarea 通用）。 */
  function focusOnMount(node: HTMLElement): void {
    node.focus();
  }

  function startNameEdit(): void {
    if (!bot) return;
    nameDraft = bot.profile.identity.name;
    editingName = true;
  }

  async function commitName(): Promise<void> {
    if (!editingName) return;
    editingName = false;
    const name = nameDraft.trim();
    if (!bot || name.length === 0 || name === bot.profile.identity.name) return;
    await patchIdentity({ name });
  }

  function startBioEdit(): void {
    if (!bot) return;
    bioDraft = bot.profile.identity.bio;
    editingBio = true;
  }

  async function commitBio(): Promise<void> {
    if (!editingBio) return;
    editingBio = false;
    if (!bot || bioDraft === bot.profile.identity.bio) return;
    await patchIdentity({ bio: bioDraft.trim() });
  }

  async function askRemove(): Promise<void> {
    if (!bot) return;
    // 成员面 Bot：core bots.deletionPreview 在服务器上对成员 deny，确认框直接
    // 走成员面文案（公开 Bot 在框内追加「其他成员将无法访问」警示）。本地链路
    // 照旧拉预览；预览失败显式 toast，不再静默无反应。
    if (removeAction.kind === 'team') {
      removePreview = {
        conversations: 0,
        messages: 0,
        ledProjects: [],
        homeBytes: 0,
        homeFiles: 0,
        homeTruncated: false,
      };
      removeOpen = true;
      return;
    }
    try {
      removePreview = await contacts.deletionPreview(bot.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return;
    }
    removeOpen = true;
  }

  async function confirmRemove(): Promise<void> {
    if (!bot) return;
    // remove 生效后派生值 bot / removeAction 即翻空，判定与名字要在 await 前捕获。
    const { id, name } = bot;
    const teamSource = removeAction.kind === 'team' ? removeAction.source : null;
    removing = true;
    try {
      if (teamSource !== null) {
        await teamBots.deleteBot(teamSource, id);
      } else {
        await contacts.remove(id);
      }
      removeOpen = false;
      toast.success(t('contacts.deleteTitle', { name }));
      chat.close();
    } catch (error) {
      // 服务端拒绝（PROJECT_LEAD_REQUIRED / FORBIDDEN / 断线）显式呈现。
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('teamBot.deleteFailed')),
      );
    } finally {
      removing = false;
    }
  }
</script>

<aside
  class="flex h-full min-h-0 flex-col bg-background {narrow ? '' : 'border-l'}"
  data-testid="right-panel"
>
  <!-- 按钮组贴右时（mac）win/linux 的 caption 三键会压在同一行的右端——窄屏
       让位后圆钮仍紧贴三键（33-narrow-layout）。适配：mac 保持贴右（窄屏覆盖层
       额外让出左侧红绿灯 pl-20）；win/linux 把按钮组整体移到左侧——左上角无
       系统控件，px-4 即可，也不再需要 wco-inset-end 让位（右侧只剩空白拖拽区）。 -->
  <header
    class="app-drag @container relative z-30 flex h-12 shrink-0 items-center {isMac
      ? 'justify-end'
      : 'justify-start'} {narrow && isMac ? 'pr-2 pl-20' : 'px-4'}"
  >
    <div class="app-no-drag flex items-center gap-1">
      <!-- P11 任务 5: 查看该 Bot 在当前对话中的浏览器页面（直聊才有单一 Bot）。 -->
      {#if bot?.status === 'active' && conversation && browserOpen}
        <Button
          variant="outline"
          size="sm"
          class={BROWSER_SHOW_BTN_CLASS}
          title={t('rightPanel.browserShowHint')}
          onclick={() => void showBrowser(bot.id, conversation.id, bot.name)}
          data-testid="browser-show"
        >
          <Monitor class="size-3.5" aria-hidden="true" />
          <!-- 顶栏放不下文字（win 三键让位 + 窄 pane）就退成纯图标，hint 走 title。 -->
          <span class="@max-[380px]:hidden">{t('rightPanel.browserShow')}</span>
        </Button>
        <!-- 强制释放：Bot 用完没调 browser_close / 卡住时，手动释放页面资源。 -->
        <Button
          variant="outline"
          size="sm"
          class={BROWSER_SHOW_BTN_CLASS}
          title={t('rightPanel.browserCloseHint')}
          onclick={() => void closeBrowser(bot.id, conversation.id)}
          data-testid="browser-close"
        >
          <X class="size-3.5" aria-hidden="true" />
          <span class="@max-[380px]:hidden">{t('rightPanel.browserClose')}</span>
        </Button>
      {/if}
      <!-- D48：导出为模板（人设/能力/自写技能/头像）——顶栏图标钮，与关闭按钮同款样式。
           团队来源不支持（bots.template* 在服务端是 admin plane deny）。 -->
      {#if bot?.status === 'active' && !teamConversation}
        <ExportBotTemplateButton botId={bot.id} botName={bot.name} />
      {/if}
      <!-- 关闭按钮与对话列表页的搜索 / 新增同款（圆形带边框，33-narrow-layout）。 -->
      <Button
        variant="ghost"
        size="icon"
        class="size-8 rounded-full border border-border bg-background text-muted-foreground shadow-none hover:text-foreground"
        onclick={() => (narrow ? narrowLayout.closeBotDetail() : shell.toggleRightPanel())}
        data-testid="right-panel-hide"
        aria-label={t('shell.rightPanelHide')}
      >
        <X class="size-5" aria-hidden="true" />
      </Button>
    </div>
  </header>

  {#if conversation?.type === 'dm'}
    <!-- 真人 dm：右栏是联系人资料 / 私有备注（2026-11）。没有 Bot 详情的 tab，
         内容按对话重建，切到另一个人时编辑态不残留。 -->
    {#key `${chat.currentSource}::${conversation.id}`}
      <MemberContactPanel source={chat.currentSource} {conversation} />
    {/key}
  {:else if !bot}
    <div class="flex flex-1 items-center justify-center p-6">
      <p class="text-sm text-muted-foreground">{t('rightPanel.placeholder')}</p>
    </div>
  {:else if bot.status !== 'active'}
    <div class="flex flex-1 items-center justify-center p-6">
      <p class="text-sm text-muted-foreground" data-testid="deleted-bot-note">
        {t('rightPanel.deletedBot')}
      </p>
    </div>
  {:else if draft}
    <div class="flex min-h-0 flex-1 flex-col">
      <!-- 头部资料卡（参考 Grok Bot）：头像 / 名称 / 简介，点按直接编辑 -->
      <div class="relative shrink-0 px-4 pb-3">
        <div class="flex flex-col items-center gap-1 text-center">
          <button
            type="button"
            class="group relative size-24 shrink-0 {avatarShapeClass} outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onclick={() => {
              if (!teamReadOnly) pickerOpen = !pickerOpen;
            }}
            disabled={teamReadOnly}
            title={teamReadOnly ? t('teamBot.readOnlyHint') : t('rightPanel.avatarEditTitle')}
            data-testid="bot-avatar-button"
          >
            <BotAvatar
              botId={bot.id}
              name={bot.name}
              avatar={bot.avatar}
              accentColor={bot.accentColor ?? null}
              mask={bot.avatarMask}
              padding={bot.avatarPadding}
              class="size-24"
              fallbackClass="text-2xl"
              testId="bot-avatar"
            />
            {#if !teamReadOnly}
              <span
                class="absolute inset-0 flex items-center justify-center {avatarShapeClass} bg-black/35 text-white opacity-0 transition-opacity group-hover:opacity-100"
              >
                <Pencil class="size-6" aria-hidden="true" />
              </span>
            {/if}
          </button>
          {#if editingName}
            <!-- 编辑态与展示态盒子对齐（同高 h-8、同水平内边距 px-2）：不加边框，
                 以 bg-accent 标识编辑中；field-sizing:content 让宽度贴文本，切换不跳动。 -->
            <input
              class="field-sizing-content h-8 max-w-full min-w-12 rounded-md bg-accent px-2 text-center text-xl font-semibold outline-none"
              bind:value={nameDraft}
              maxlength={50}
              use:focusOnMount
              onkeydown={(e) => {
                if (e.key === 'Enter') void commitName();
                if (e.key === 'Escape') {
                  // 取消编辑并消费 Esc：外层（Bot 详情覆盖层等）看到 defaultPrevented 就不再关自己。
                  e.preventDefault();
                  editingName = false;
                }
              }}
              onblur={() => void commitName()}
              data-testid="bot-name-inline-input"
            />
          {:else}
            <button
              type="button"
              class="h-8 max-w-full truncate rounded-md px-2 py-0.5 text-xl font-semibold transition-colors hover:bg-accent disabled:hover:bg-transparent"
              onclick={() => {
                if (!teamReadOnly) startNameEdit();
              }}
              disabled={teamReadOnly}
              title={teamReadOnly ? t('teamBot.readOnlyHint') : t('rightPanel.clickToEdit')}
              data-testid="bot-name-edit"
            >
              {bot.name}
            </button>
          {/if}
          {#if editingBio}
            <!-- 多行直编：Enter 换行、Cmd/Ctrl+Enter 提交、Esc 取消、blur 提交；
                 宽度与展示态同约束（min(36ch,100%)），两态切换不跳动；空简介时宽度
                 由 placeholder 撑起（field-sizing:content 对空值取 placeholder
                 尺寸），与展示态的占位文案宽度衔接。 -->
            <textarea
              class="field-sizing-content max-w-[min(36ch,100%)] min-w-12 resize-none rounded-md bg-accent px-2 py-0.5 text-center text-sm outline-none placeholder:text-muted-foreground"
              bind:value={bioDraft}
              maxlength={500}
              rows={1}
              placeholder={t('rightPanel.bioPlaceholder')}
              use:focusOnMount
              onkeydown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void commitBio();
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  editingBio = false;
                }
              }}
              onblur={() => void commitBio()}
              data-testid="bot-bio-inline-input"></textarea>
          {:else}
            <button
              type="button"
              class="max-w-[min(36ch,100%)] rounded-md px-2 py-0.5 text-sm break-words whitespace-pre-wrap text-muted-foreground transition-colors hover:bg-accent disabled:hover:bg-transparent {bot.bio
                ? ''
                : 'italic'}"
              onclick={() => {
                if (!teamReadOnly) startBioEdit();
              }}
              disabled={teamReadOnly}
              title={teamReadOnly ? t('teamBot.readOnlyHint') : t('rightPanel.clickToEdit')}
              data-testid="bot-bio-edit"
            >
              {bot.bio || t('rightPanel.bioPlaceholder')}
            </button>
          {/if}
          {#if !teamConversation && bot.profile.runtime.agent.id.length > 0 && bot.setupState !== 'interviewing'}
            <!-- D72：外部智能体驱动的 Bot——徽标 + 隔离说明，点击跳设置页对应 Agent。
                 团队来源不读本机 agentsStore（agents.* 服务端 deny）：不渲染该徽标。 -->
            <AgentBadge agentId={bot.profile.runtime.agent.id} />
          {/if}
        </div>
        <AvatarPicker
          bind:open={pickerOpen}
          {bot}
          updateProfile={persistProfile}
          source={panelSource}
          canEdit={!teamReadOnly}
        />
      </div>

      <!-- 任务 / 组件（D116）+ Git + 便签（仅私聊）+ 配置。横向居中 +
           图标；手写 pill 条（components/ui/tabs 的 bits-ui data-state 与样式变体
           不匹配，见 ProjectTabs 注释）。外层横向滚动：右栏可窄到 20%，tab
           放不下时不换行、不裁掉首尾（内层 w-max + mx-auto 让放得下时仍居中）。 -->
      <div class="shrink-0 overflow-x-auto px-4 pb-2">
        <div
          class="mx-auto flex w-max items-center gap-0.5"
          role="tablist"
          data-testid="right-panel-tabs"
        >
          {#each panelTabs as entry (entry.id)}
            {@const tabActive = viewTab === entry.id}
            {@const TabIcon = entry.icon}
            <button
              type="button"
              role="tab"
              aria-selected={tabActive}
              data-active={tabActive ? 'true' : undefined}
              data-testid={`right-panel-tab-${entry.id}`}
              class="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full px-2.5 py-0.5 text-[13px] whitespace-nowrap transition-colors {tabActive
                ? 'bg-muted font-medium text-foreground'
                : 'text-foreground/50 hover:bg-accent/60 hover:text-foreground/80'}"
              onclick={() => {
                tab = entry.id;
                // 首次打开该 Bot 的任务 tab 才拉第一页：已有列表不重置（否则每次切换
                // 都回到第一页、丢掉已加载的深页），新鲜度靠 task.updated 与刷新按钮。
                if (
                  entry.id === 'tasks' &&
                  bot?.status === 'active' &&
                  botTasks.sliceOf(panelSource).botId !== bot.id
                ) {
                  void botTasks.load(bot.id, panelSource);
                }
              }}
            >
              <TabIcon class="size-3.5 shrink-0" aria-hidden="true" />
              {t(TAB_LABEL_KEYS[entry.id])}
              {#if entry.id === 'tasks' && activeTaskCount > 0}
                <span
                  class="text-[11px] text-foreground/60 tabular-nums"
                  data-testid="right-panel-tab-tasks-badge"
                >
                  {activeTaskCount}
                </span>
              {/if}
            </button>
          {/each}
        </div>
      </div>

      {#if viewTab === 'tasks'}
        <!-- 任务 tab（D116，默认第一位）：该 Bot 拉起的全部任务，行点击进主区任务详情页。
             外层只留纵向 padding：水平留白下沉到 BotTasksPanel 各子元素，
             滚动容器横向贴到面板最右缘，滚动条不再右侧留 16px 空隙。 -->
        <div class="flex min-h-0 flex-1 flex-col py-4">
          <BotTasksPanel botId={bot.id} source={panelSource} />
        </div>
      {:else if viewTab === 'git' && conversation}
        <!-- Git tab：工作目录是 git 仓库时动态出现；高保真 VS Code 源代码管理
             面板（Changes + Graph），点文件条目在主区打开全屏 diff 详情页。
             面板贴边渲染（无 p-4）：22px 紧凑行高与 VS Code 列表观感一致。 -->
        <div class="flex min-h-0 flex-1 flex-col">
          {#key `${chat.currentSource}:${conversation.id}:${conversation.workdirId ?? ''}`}
            <BotGitTab
              conversationId={conversation.id}
              workdirId={conversation.workdirId ?? null}
              source={chat.currentSource}
              readOnly={teamConversation || conversation.readOnly}
              {teamConversation}
              onAvailabilityChange={(available) => {
                gitRepoAvailable = available;
                gitRepoChecked = true;
              }}
            />
          {/key}
        </div>
      {:else if viewTab === 'notes' && conversation?.type === 'direct'}
        <!-- 便签 tab：仅私聊提供；纯用户数据，不进入 Bot 上下文。按对话重建：切对话
             时旧实例先 flush 未落库的编辑，新对话从空列表加载（不残留上一对话的条目）。 -->
        <div class="flex min-h-0 flex-1 flex-col p-4">
          {#if conversation}
            {#key conversation.id}
              <NotesTab conversationId={conversation.id} source={panelSource} />
            {/key}
          {/if}
        </div>
      {:else if viewTab === 'widgets'}
        <!-- 组件 tab（D117）：卡片直运行 + 「…」菜单 + 详情下钻。 -->
        <div class="flex min-h-0 flex-1 flex-col p-4">
          <BotWidgetsTab
            botId={bot.id}
            conversationId={conversation?.id}
            source={panelSource}
            readOnly={teamConversation}
          />
        </div>
      {:else}
        <!-- 配置 tab：统一二级菜单 / 下钻详情（位于末位；首次进入默认停在任务 tab）。 -->
        <div class="min-h-0 flex-1 overflow-y-auto p-4" data-testid="bot-panel-content">
          <!-- 工作目录（P04）：目录设置弹框挂在这里，菜单的工作目录行经 openWorkdir 打开。 -->
          {#if conversation}
            <WorkdirSelector
              bind:this={workdirSelector}
              conversationId={conversation.id}
              workdirId={conversation.workdirId}
              disabled={conversation.readOnly}
              showBlock={false}
            />
          {/if}
          {#if detail === null || detail.kind === 'details'}
            <div class="space-y-4" in:fade={{ duration: motionMs(MOTION.content) }}>
              {#if detail === null && !teamConversation}
                <!-- D73 P2：污点外发汇总（有记录才占位），置于配置首页菜单之上。
                     团队来源不渲染（apps.egressSummary 服务端 deny，且可能错读本机同 id 数据）。 -->
                <EgressSummary botId={bot.id} />
              {/if}
              <!-- D48 导出为模板已上移到顶栏（关闭按钮左侧）。 -->
              <BotMenu
                profile={draft}
                botId={bot.id}
                source={panelSource}
                modelOptions={teamConversation ? teamModelOptions : null}
                conversationId={conversation?.id}
                workdirId={conversation?.workdirId ?? null}
                workdirDisabled={conversation?.readOnly}
                {teamConversation}
                teamWorkdir={teamWorkdirRow}
                onOpenTeamWorkdir={openTeamWorkdir}
                deletable={removeAction.kind !== 'hidden'}
                groupName={currentBotGroup?.sectionName ?? null}
                groupLoaded={botGroupLoaded}
                groupFailed={botGroupReadFailed}
                groupStaleCore={botGroupStaleCore}
                {groupLeader}
                onRetryGroupLeader={retryBotGroup}
                isButler={bot?.systemRole === 'butler'}
                interviewing={bot?.setupState === 'interviewing'}
                botActive={bot?.status === 'active'}
                {otherGroupLeaderName}
                onSetGroupLeader={setGroupLeader}
                view={detail === null ? 'home' : 'details'}
                onOpenDetails={() => {
                  detailReturnToDetails = false;
                  detail = { kind: 'details' };
                }}
                onBackHome={() => {
                  detail = null;
                  detailReturnToDetails = false;
                }}
                onOpenSection={(section) => openDetail({ kind: 'profile', section })}
                onOpenWorkdir={() => workdirSelector?.openWorkdir()}
                onOpenMemory={() => openDetail({ kind: 'memory' })}
                onOpenSkills={() => openDetail({ kind: 'skills' })}
                onOpenWiki={() => openDetail({ kind: 'wiki' })}
                onOpenAccess={() => openDetail({ kind: 'access' })}
                onOpenSchedules={() => openDetail({ kind: 'schedules' })}
                onOpenTriggers={() => openDetail({ kind: 'triggers' })}
                onOpenWatches={() => openDetail({ kind: 'watches' })}
                onRemoveBot={() => void askRemove()}
              />
            </div>
          {:else if detail.kind === 'profile'}
            <!-- 配置条目详情：返回回来源页（配置首页 / 详情二级页）；字段变化仍走表单自动保存。 -->
            <div
              class="space-y-3"
              data-testid={`bot-detail-${detail.section}`}
              in:fade={{ duration: motionMs(MOTION.content) }}
            >
              <DetailHeader
                title={t(BOT_CONFIG_SECTION_LABEL_KEYS[detail.section])}
                onBack={backFromDetail}
              />
              <!-- 名字/简介走上方头部资料卡的点按直编；表单值变化即自动保存，无需按钮。 -->
              <BotProfileForm
                bind:profile={draft}
                showIdentity={false}
                botId={bot?.id}
                source={panelSource}
                modelOptions={teamConversation ? (teamModelOptions ?? []) : undefined}
                teamManaged={teamConversation}
                {teamReadOnly}
                {teamTaskEngines}
                {teamDefaultTaskEngine}
                {teamModelOptionsError}
                onBrowserProfileConfirm={confirmBrowserProfile}
                section={detail.section}
              />
            </div>
          {:else}
            <!-- 原 tab 内容详情：授权 / 记忆 / Skills / Wiki / 定时任务 / 网页监看。 -->
            <div
              class="flex min-h-0 flex-col gap-3"
              data-testid={`bot-detail-${detail.kind}`}
              in:fade={{ duration: motionMs(MOTION.content) }}
            >
              {#if detail.kind !== 'wiki' && !(detail.kind === 'skills' && skillNav.selectedName !== null)}
                <!-- 技能详情态隐藏「< Skills」一行：返回由 SkillsTab 详情内的「返回」承担，
                   顶栏出现会造成两层返回（skillNav 状态在 skills-nav.svelte）。
                   Wiki 详情的头行（返回 + 面包屑 + 页面删除）整个由 WikiBrowser 自绘。 -->
                <DetailHeader
                  title={t(DETAIL_TITLE_KEYS[detail.kind])}
                  onBack={backFromDetail}
                  breadcrumb={detailBreadcrumb}
                  breadcrumbTestid={detail.kind === 'memory' ? 'memory-breadcrumb' : undefined}
                />
              {/if}
              {#if detail.kind === 'access'}
                {#if confirmMode}
                  <p
                    class="rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-400"
                    data-testid="confirm-mode-hint"
                  >
                    {t('chats.confirmModeBanner', { reason: permissions.sandbox?.reason ?? '' })}
                  </p>
                {/if}
                {#if grants.length === 0}
                  <p class="text-muted-foreground" data-testid="grants-empty">
                    {t('rightPanel.grantsEmpty')}
                  </p>
                {:else}
                  <ul class="space-y-2" data-testid="grants-list">
                    {#each grants as grant (grant.id)}
                      <li class="rounded-md border p-2" data-testid={`grant-item-${grant.id}`}>
                        <code class="block text-xs break-all">{grant.path}</code>
                        <div class="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                          <span
                            >{t(
                              grant.access === 'write'
                                ? 'rightPanel.grantWrite'
                                : 'rightPanel.grantRead',
                            )}</span
                          >
                          <span>·</span>
                          <span
                            >{t(
                              grant.duration === 'once'
                                ? 'rightPanel.grantOnce'
                                : grant.duration === 'task'
                                  ? 'rightPanel.grantTask'
                                  : 'rightPanel.grantConversation',
                            )}</span
                          >
                          <Button
                            variant="ghost"
                            size="sm"
                            class="ml-auto h-6 px-2 text-xs text-destructive"
                            onclick={() => void permissions.revokeGrant(grant.id)}
                            data-testid={`grant-revoke-${grant.id}`}
                          >
                            {t('rightPanel.revoke')}
                          </Button>
                        </div>
                      </li>
                    {/each}
                  </ul>
                {/if}
                <p class="text-xs text-muted-foreground">{t('rightPanel.grantsHint')}</p>
              {:else if detail.kind === 'memory'}
                <MemoryTab botId={bot.id} active={true} source={panelSource} />
              {:else if detail.kind === 'skills'}
                <SkillsTab
                  botId={bot.id}
                  active={true}
                  teamManaged={teamConversation}
                  source={panelSource}
                />
              {:else if detail.kind === 'wiki'}
                <WikiBrowser
                  owner={{ kind: 'bot', id: bot.id }}
                  active={true}
                  source={panelSource}
                  readOnly={teamConversation}
                  onBack={backFromDetail}
                  headerTitle={t(DETAIL_TITLE_KEYS.wiki)}
                />
              {:else if conversation}
                {#if detail.kind === 'schedules'}
                  <!-- P10: the current conversation's schedules (direct chat = this bot). -->
                  <SchedulesPanel
                    conversationId={conversation.id}
                    source={panelSource}
                    testid="schedules-tab"
                  />
                {:else if detail.kind === 'triggers'}
                  <!-- D146: 触发器（MVP 只有应用启动源），与定时任务同层的独立入口。 -->
                  <TriggersPanel
                    conversationId={conversation.id}
                    source={panelSource}
                    testid="triggers-tab"
                  />
                {:else}
                  <!-- W7: the conversation's web-page watches. -->
                  <WatchesPanel
                    conversationId={conversation.id}
                    source={panelSource}
                    testid="watches-tab"
                  />
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</aside>

<Dialog bind:open={removeOpen}>
  <DialogContent class="max-w-md" data-testid="bot-remove-dialog">
    {@const homeLabel = deletePreviewHomeLabel(removePreview, t('botHome.approx'))}
    <DialogHeader>
      <DialogTitle>{t('contacts.deleteTitle', { name: bot?.name ?? '' })}</DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid="bot-remove-body">
      {#if removeAction.kind === 'team' && removeAction.view.mode === 'public'}
        {t('contacts.deleteBodyTeamPublic')}
      {:else if removeAction.kind === 'team'}
        {t('contacts.deleteBodyTeam')}
      {:else}
        {t('contacts.deleteBody', {
          conversations: removePreview.conversations,
          messages: removePreview.messages,
        })}
      {/if}
    </p>
    {#if (bot?.profile.runtime.agent.id ?? '').length > 0}
      <p class="text-xs text-muted-foreground" data-testid="bot-remove-body-agent-note">
        {t('contacts.deleteAgentNote')}
      </p>
    {/if}
    {#if homeLabel !== null}
      <!-- D154: the Bot Home is deleted with the bot; show its occupancy. -->
      <p class="text-xs text-muted-foreground" data-testid="bot-remove-home">
        {t('contacts.deleteHome', { size: homeLabel.size, files: homeLabel.files })}
      </p>
    {/if}
    {#if removePreview.ledProjects.length > 0}
      <!-- Leading projects block the delete: no confirm button, offer the
           "go replace" jump into each project's members section instead. -->
      <div class="space-y-1.5" data-testid="bot-remove-lead-blocked">
        <p class="text-sm text-muted-foreground">
          {t('contacts.deleteBlockedLead', { count: removePreview.ledProjects.length })}
        </p>
        <ul class="space-y-1.5">
          {#each removePreview.ledProjects as project (project.id)}
            <li class="flex items-center gap-2 rounded-md border p-2 text-sm">
              <span class="min-w-0 flex-1 truncate">
                {project.title ?? t('project.untitled')}
              </span>
              <Button
                size="sm"
                variant="outline"
                onclick={() => void goReplaceLead(project.id)}
                data-testid={`bot-remove-go-replace-${project.id}`}
              >
                {t('contacts.deleteGoReplace')}
              </Button>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
    <DialogFooter>
      <Button
        variant="outline"
        onclick={() => (removeOpen = false)}
        data-testid="bot-remove-cancel"
      >
        {t('contacts.cancel')}
      </Button>
      {#if removePreview.ledProjects.length === 0}
        <Button
          variant="destructive"
          onclick={confirmRemove}
          disabled={removing}
          data-testid="bot-remove-confirm"
        >
          {t('contacts.deleteConfirm')}
        </Button>
      {/if}
    </DialogFooter>
  </DialogContent>
</Dialog>

<!-- 成员面工作路径改绑（团队上下文所有者 Bot）：team.bots.workdirOptions 选项集
     （预置根 / 我的目录子树，B-10 opaque key）内选择，team.bots.update
     { workdirKey } 落绑；无自由路径输入——成员永不浏览任意 FS，服务器真实路径
     不出服务端。 -->
<Dialog bind:open={teamWorkdirOpen}>
  <DialogContent class="max-w-lg" data-testid="bot-team-workdir-dialog">
    <DialogHeader>
      <DialogTitle>{t('teamBot.workdirLabel')}</DialogTitle>
    </DialogHeader>
    {#if editAction.kind === 'team'}
      <p class="text-xs text-muted-foreground" data-testid="bot-team-workdir-current">
        {t('teamBot.workdirCurrent', {
          path: editAction.view.workdirName ?? t('teamBot.workdirUnbound'),
        })}
      </p>
      <TeamWorkdirPicker
        source={editAction.source}
        selected={teamWorkdirSelected}
        adminOnly={editAction.view.mode !== 'private'}
        onSelect={(path) => (teamWorkdirSelected = path)}
      />
      {#if teamWorkdirError !== null}
        <p class="text-xs text-destructive" data-testid="bot-team-workdir-error">
          {errorText(teamWorkdirError, t('teamBot.editSaveFailed'))}
        </p>
      {/if}
      <DialogFooter>
        <Button
          variant="outline"
          onclick={() => (teamWorkdirOpen = false)}
          data-testid="bot-team-workdir-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        <Button
          disabled={teamWorkdirSaving || teamWorkdirSelected === null}
          onclick={() => void confirmTeamWorkdir()}
          data-testid="bot-team-workdir-confirm"
        >
          {t('common.save')}
        </Button>
      </DialogFooter>
    {/if}
  </DialogContent>
</Dialog>
