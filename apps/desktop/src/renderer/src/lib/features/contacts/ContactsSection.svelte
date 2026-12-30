<script lang="ts">
  import {
    Ban,
    Check,
    MessageSquareText,
    Moon,
    Pencil,
    RotateCcw,
    Search,
    UserMinus,
    UserPlus,
    X,
    type LucideIcon,
  } from '@lucide/svelte';
  import type { Component } from 'svelte';
  import { onMount, tick, untrack } from 'svelte';
  import { errorText, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import type { ImContact } from '@kepcup/chat-store';
  import type {
    Bot,
    Conversation,
    TeamBotView,
    TeamFriendRequestView,
    TeamMember,
  } from '@kepcup/shared';
  import { isArchivedConversation } from '@kepcup/shared';
  import { contacts, type TeamSourceSlice } from '$lib/stores/contacts.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import { memberProfiles } from '$lib/features/team/member-profiles.svelte';
  import { canRequestFriend, friends as friendsStore } from '$lib/features/team/friends.svelte';
  // 成员面 Bot（B4 子域 B）：store 与编辑框是子域 A 的契约交付物。
  import { loadTeamBots, teamBots, teamBotsOf } from '$lib/features/team/team-bots.svelte';
  import { openTeamBotChat } from '$lib/features/team/team-open';
  import TeamBotEditDialog from '$lib/features/team/TeamBotEditDialog.svelte';
  import { connections, type SourceId } from '$lib/rpc/connections.svelte';
  import { callSource } from '$lib/rpc/source-call';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import ProjectAvatarStack from '$lib/avatars/ProjectAvatarStack.svelte';
  import { Button } from '$lib/components/ui/button';
  import { deletePreviewHomeLabel } from './delete-preview-home';
  import { contactAvatarUrl, contactDisplayName } from './contact-edit';
  import {
    contactLetterRail,
    groupContactsByLetter,
    presentContactLetters,
  } from './contacts-index';
  import { buildContactTabs, contactTabCount, resolveActiveContactTab } from './contacts-tabs';
  import {
    jumpToBotDetailRow,
    sendBotMessage,
    sendProjectMessage,
    type BotDetailRowTarget,
    type BotNavDeps,
  } from './contacts-actions';
  import { connectContacts } from './connect-contacts.svelte';
  import {
    connectFriendRequests,
    refreshFriendRequestsAndContacts,
  } from './connect-friend-requests.svelte';
  import ConnectFriendsSection from './ConnectFriendsSection.svelte';
  import { ConnectContactChatOpener, ConnectSelfChatOpener } from './connect-self-chat.svelte';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import ContactsLetterNav from './ContactsLetterNav.svelte';
  import ContactEditView from './ContactEditView.svelte';
  import BotContactDetail from './BotContactDetail.svelte';
  import ProjectContactDetail from './ProjectContactDetail.svelte';

  /** 行内动作按钮里的图标组件（只用到 class 与 aria-hidden）。 */
  type CardIcon = Component<{ class?: string; 'aria-hidden'?: 'true' | 'false' }>;
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';

  /**
   * 设置「通讯录」分区（宽屏设置页 / 窄屏底部通讯录 tab 共用）：
   * - 顶级 tab 分组：员工（Bot）/ 真人联系人（Connect 通讯录）/ 项目组，以及每个
   *   团队服务器端点一个 tab（web 团队端点 + 桌面融合切片）；
   * - 列表化：卡片改成列表行，去掉「发消息」按钮；点击条目原地打开「联系人详情」
   *   （不直接进会话）——数字员工（含 team-server 端）复用右栏「配置 → 详情」
   *   内容（BotMenu view='details'），项目组复用项目组设置组件内容，真人联系人
   *   进入联系人编辑页（备注名 / 标签 / 删除 / 拉黑，数据走 Connect 通讯录 API）；
   *   数字员工 / 项目组详情顶部卡片的「发送消息」图标才是原点击条目的进会话行为；
   * - 列表右侧字母索引（A–Z + #，中文按拼音首字母；规则见 contacts-index.ts）。
   * 团队端点 tab 保留原有好友栏（搜索加好友 / 申请 / 已拉黑）、团队员工与团队项目组。
   */

  // --- 删除 Bot 预览 / 确认 ----------------------------------------------------
  let deleteTarget = $state<Bot | null>(null);
  let deletePreview = $state({
    conversations: 0,
    messages: 0,
    ledProjects: [] as Array<{ id: string; title: string | null }>,
    homeBytes: 0,
    homeFiles: 0,
    homeTruncated: false,
  });
  let deleting = $state(false);

  // --- 项目组 / Bot 名册 -------------------------------------------------------
  const projects = $derived(contacts.projects);
  const activeProjects = $derived(projects.filter((p) => !isArchivedConversation(p)));
  const archivedProjects = $derived(projects.filter((p) => isArchivedConversation(p)));

  /** 团队上下文（web 团队端点）的好友栏开关。 */
  const teamActive = $derived(teamContext.active);
  const selfMember = $derived(contacts.self);

  // --- 成员面 Bot 行操作（B4 子域 B） ------------------------------------------
  // web 团队端点下本名册即团队服务器的可见 Bot：按 canEdit 接团队编辑入口
  // （转交 / 删除在 TeamBotEditDialog 内，B-1）；桌面本机名册不在成员面
  // （切片恒空、teamActive false），本地删除行为零变化。
  const memberBotViews = $derived(teamActive ? teamBotsOf('local').bots : []);
  /** 当前打开团队编辑框的 Bot id（null = 关闭）。 */
  let teamBotEditTarget = $state<string | null>(null);

  // 通讯录可能脱离 AppSidebar 挂载（窄屏 contacts tab / 设置分区视图），
  // AppSidebar 的加载接线不一定在：这里兜底拉一次，成员面判定自给自足。
  $effect(() => {
    if (!teamActive) return;
    void loadTeamBots('local');
  });

  function memberBotOf(bot: Bot): TeamBotView | null {
    return memberBotViews.find((view) => view.id === bot.id) ?? null;
  }

  /**
   * 桌面融合视图的团队名册切片（T7，62.04 §1 双源名册）：每个已融合服务器
   * 「一个端点一个 tab」（与 web 端点的好友栏同一呈现，标题带服务器名）。
   * 断开时切片 connected=false——显示「未连接」占位，不伪造数据。
   */
  const teamSlices = $derived(
    Object.values(contacts.teamSources).sort((a, b) => a.serverHash.localeCompare(b.serverHash)),
  );

  /**
   * 名册栏标题：设置 - 团队服务器里本机命名的名称优先；未命名回退现状链
   *（服务器自报名 / hash）——本面未命名行为不变，只贯通用户改的名。
   */
  function teamServerTitleOf(slice: TeamSourceSlice): string {
    return connections.serverOf(slice.serverHash)?.name || slice.serverName || slice.serverHash;
  }

  // --- 顶级 tab 分组 -----------------------------------------------------------
  const tabs = $derived(
    buildContactTabs({
      botsLabel: t('contacts.botsTitle'),
      peopleLabel: t('contacts.peopleTitle'),
      projectsLabel: t('contacts.projectsTitle'),
      teamActiveLabel: teamActive ? teamContext.serverName || 'local' : null,
      teamSlices: teamSlices.map((slice) => ({
        serverHash: slice.serverHash,
        label: teamServerTitleOf(slice),
      })),
      counts: {
        // 未就绪不显示计数，避免把「还没拉到」显示成 0（加载中 / 失败隐藏；员工名册
        // 失败保持未就绪）。
        bots: contactTabCount(contacts.botsLoaded, contacts.bots.length),
        // 真人联系人计数含自己（服务端通讯录第一项是 isSelf）；未就绪（加载中 /
        // 未登录 / 失败 / 账号切换后复位）不显示计数。
        people: contactTabCount(
          connectContacts.status === 'ready',
          connectContacts.contacts.length,
        ),
        // 项目组名册拉取失败按「暂无项目组」处理（rosterLoaded 置真，显示 0）。
        projects: contactTabCount(contacts.rosterLoaded, projects.length),
      },
    }),
  );
  let activeTabId = $state<string | null>(null);
  const activeTab = $derived(resolveActiveContactTab(tabs, activeTabId));
  /** 真人联系人编辑页当前打开的联系人 userId（null = 列表）。 */
  let editingContactId = $state<string | null>(null);
  const editingContact = $derived(
    editingContactId === null ? null : connectContacts.contactOf(editingContactId),
  );
  // 静默重拉后正在编辑的联系人已不在列表里（在别处被删除）：退出编辑页回到列表。
  $effect(() => {
    if (
      editingContactId !== null &&
      connectContacts.status === 'ready' &&
      editingContact === null
    ) {
      editingContactId = null;
    }
  });

  function selectTab(id: string): void {
    const sameTab = activeTabId === id;
    activeTabId = id;
    // 详情页点击当前高亮 tab 也回到列表（先清详情状态再早退）。
    editingContactId = null;
    editingBot = null;
    editingProject = null;
    if (sameTab) return;
    // 进入真人联系人 tab：已就绪时静默重拉（列表不闪、失败保留旧列表）；未登录 /
    // 失败 / 空闲时重新拉取（登录 Connect 后切回本 tab 即可恢复，不必重启应用）。
    if (tabs.find((item) => item.id === id)?.kind === 'people') {
      if (connectContacts.status === 'ready') void connectContacts.load({ silent: true });
      else if (connectContacts.status !== 'loading') void connectContacts.load();
    }
    // 切 tab 后回到列表顶部（滚动容器可能是设置页 / 窄屏页的内容区）。
    // tick 后列表可能已卸载（listRoot 为 null），scrollParentOf 对 null 安全早退。
    void tick().then(() => {
      const scroller = scrollParentOf(listRoot);
      scroller?.scrollTo({ top: 0 });
    });
  }

  // 进入「真人联系人」tab 时拉取通讯录（idle 才拉；重试 / 刷新由用户或动作触发）。
  $effect(() => {
    if (activeTab?.kind === 'people' && connectContacts.status === 'idle') {
      void connectContacts.load();
    }
  });

  // 好友请求：进入真人联系人 tab / 同步成功后刷新（待处理列表与角标共用同一份状态）。
  $effect(() => {
    if (activeTab?.kind !== 'people') return;
    void untrack(() =>
      connectFriendRequests.status === 'idle'
        ? connectFriendRequests.load()
        : connectFriendRequests.refresh(),
    );
  });
  $effect(() => {
    if (connectIm.status !== 'ready') return;
    const revision = connectIm.syncRevision;
    void revision;
    void untrack(() => refreshFriendRequestsAndContacts(connectFriendRequests, connectContacts));
  });
  // 账号资料（昵称 / 头像）更新后，已加载的通讯录里「自己」条目静默重拉。
  let seenProfileRevision = 0;
  $effect(() => {
    if (connectIm.status !== 'ready') return;
    const revision = connectIm.profileRevision;
    if (revision === seenProfileRevision) return;
    seenProfileRevision = revision;
    void untrack(() => {
      if (connectContacts.status === 'ready') void connectContacts.load({ silent: true });
    });
  });
  // 点击「通讯录」进入本页即视为看过待处理好友请求（角标隐藏）。
  onMount(() => {
    void connectFriendRequests.markSeen();
  });

  // --- 联系人列表（员工 / 真人联系人 / 项目组）与字母索引 ----------------------

  type ListEntry =
    | { kind: 'bot'; key: string; name: string; bot: Bot; teamBot: TeamBotView | null }
    | { kind: 'contact'; key: string; name: string; contact: ImContact }
    | { kind: 'project'; key: string; name: string; project: Conversation };

  /** 首字符（码点）占位头像字。 */
  function initialOf(name: string): string {
    const first = Array.from(name.trim())[0];
    return first === undefined ? '?' : first.toUpperCase();
  }

  const listEntries = $derived.by<ListEntry[]>(() => {
    const tab = activeTab;
    if (tab === null) return [];
    if (tab.kind === 'bots') {
      return contacts.bots.map((bot) => ({
        kind: 'bot' as const,
        key: `bot:${bot.id}`,
        name: bot.name || bot.id,
        bot,
        teamBot: teamActive ? memberBotOf(bot) : null,
      }));
    }
    if (tab.kind === 'people') {
      return connectContacts.contacts.map((contact) => ({
        kind: 'contact' as const,
        key: `contact:${contact.userId}`,
        name: contactDisplayName(contact) || contact.userId,
        contact,
      }));
    }
    if (tab.kind === 'projects') {
      return [...activeProjects, ...archivedProjects].map((project) => ({
        kind: 'project' as const,
        key: `project:${project.id}`,
        name: project.title ?? t('project.untitled'),
        project,
      }));
    }
    return [];
  });
  const listGroups = $derived(
    groupContactsByLetter(
      listEntries,
      (entry) => entry.name,
      (entry) => entry.key,
    ),
  );
  const presentLetters = $derived(presentContactLetters(listGroups));
  const railEntries = $derived(contactLetterRail(presentLetters));
  let activeLetter = $state<string | null>(null);
  // 注意：Svelte 5 在 <ul> 卸载（切 tab / 进详情 / 列表变空）时把 bind:this 变量写成 null，
  // 不是 undefined；因此声明为 `| null`，所有判空都用 `=== null`。
  let listRoot = $state<HTMLUListElement | null>(null);

  /** 找到最近的纵向滚动容器（设置页 / 窄屏页 / 独立分区）；无元素或无容器返回 null。 */
  function scrollParentOf(element: HTMLElement | null): HTMLElement | null {
    let node = element === null ? null : element.parentElement;
    while (node !== null) {
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return node;
      node = node.parentElement;
    }
    return null;
  }

  function jumpToLetter(letter: string): void {
    const root = listRoot;
    if (root === null) return;
    const header = root.querySelector<HTMLElement>(`[data-contact-letter="${letter}"]`);
    if (header === null) return;
    activeLetter = letter;
    const scroller = scrollParentOf(root);
    if (scroller === null) {
      header.scrollIntoView({ block: 'start' });
      return;
    }
    const delta = header.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 4;
    scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta) });
  }

  // 滚动时高亮当前可见分组：最后一个已经滚到可视区顶部（含一点余量）的分组。
  // 依赖分组集合（切 tab / 增删条目后重算），避免残留高亮已被禁用的字母。
  $effect(() => {
    const root = listRoot;
    const letters = presentLetters;
    if (root === null) return;
    const scroller = scrollParentOf(root);
    const update = (): void => {
      const headers = root.querySelectorAll<HTMLElement>('[data-contact-letter]');
      if (headers.length === 0) {
        activeLetter = null;
        return;
      }
      const top = scroller === null ? 0 : scroller.getBoundingClientRect().top;
      let current: string | null = null;
      for (const header of headers) {
        const relative = header.getBoundingClientRect().top - top;
        if (relative <= 28) current = header.dataset.contactLetter ?? null;
      }
      const next = current ?? headers[0]?.dataset.contactLetter ?? null;
      activeLetter = next !== null && letters.includes(next) ? next : null;
    };
    update();
    if (scroller === null) {
      window.addEventListener('scroll', update, { passive: true });
      return () => window.removeEventListener('scroll', update);
    }
    scroller.addEventListener('scroll', update, { passive: true });
    return () => scroller.removeEventListener('scroll', update);
  });

  // --- 好友搜索与申请（web 本地与融合来源互斥出现，共用一份搜索状态） ---------

  let friendSearchQuery = $state('');
  let friendSearchSource = $state<SourceId>('local');
  let friendSearchResults = $state<TeamMember[]>([]);
  let friendSearching = $state(false);

  async function searchMembers(source: SourceId): Promise<void> {
    const query = friendSearchQuery.trim();
    friendSearchSource = source;
    if (query.length === 0) {
      friendSearchResults = [];
      return;
    }
    friendSearching = true;
    try {
      friendSearchResults = await friendsStore.search(source, query);
    } finally {
      friendSearching = false;
    }
  }

  async function sendFriendRequest(source: SourceId, member: TeamMember): Promise<void> {
    const handle = member.username ?? member.id;
    try {
      await friendsStore.request(source, handle);
      toast.success(t('friends.requestSent', { name: member.displayName }));
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('friends.requestFailed')));
    }
  }

  async function acceptFriend(source: SourceId, requestId: string): Promise<void> {
    try {
      await friendsStore.accept(source, requestId);
      toast.success(t('friends.accepted'));
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('friends.actionFailed')));
    }
  }

  /**
   * 已拒绝的申请（2026-11，本会话本地保留）：refresh 后 pending 里已无此条，
   * 行转为「已拒绝」提示 + 拉黑入口；拉黑成功或对方再次发来申请后移除。
   */
  let declinedRequests = $state<Array<{ source: SourceId; requestId: string; member: TeamMember }>>(
    [],
  );

  async function declineFriend(source: SourceId, request: TeamFriendRequestView): Promise<void> {
    try {
      await friendsStore.decline(source, request.id);
      // 服务端 refresh 只会把该条移出 incoming，这里本地记住成员快照兜住行展示。
      declinedRequests = [
        ...declinedRequests.filter(
          (entry) => !(entry.source === source && entry.member.id === request.from.id),
        ),
        { source, requestId: request.id, member: request.from },
      ];
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('friends.actionFailed')));
    }
  }

  /** 拉黑已拒绝的成员：成功后本地行移除（blocked 名单以服务端 refresh 为准）。 */
  async function blockDeclinedMember(source: SourceId, memberId: string): Promise<void> {
    try {
      await friendsStore.block(source, memberId);
      declinedRequests = declinedRequests.filter(
        (entry) => !(entry.source === source && entry.member.id === memberId),
      );
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('friends.actionFailed')));
    }
  }

  /** 解除拉黑（「已拉黑」小节）；名单随 friend.unblocked 事件 refresh 收敛。 */
  async function unblockMember(source: SourceId, memberId: string): Promise<void> {
    try {
      await friendsStore.unblock(source, memberId);
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('friends.actionFailed')));
    }
  }

  async function cancelFriendRequest(source: SourceId, requestId: string): Promise<void> {
    try {
      await friendsStore.cancel(source, requestId);
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('friends.actionFailed')));
    }
  }

  /** 删除好友确认（两段式轻确认；既有 dm 保留为历史）。 */
  let removeFriendTarget = $state<{ source: SourceId; member: TeamMember } | null>(null);

  async function confirmRemoveFriend(): Promise<void> {
    const target = removeFriendTarget;
    if (target === null) return;
    try {
      await friendsStore.remove(target.source, target.member.id);
      toast.success(t('friends.removed', { name: target.member.displayName }));
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('friends.actionFailed')));
    } finally {
      removeFriendTarget = null;
    }
  }

  /** 点好友条目 → 打开与该成员的 dm（web 本地与团队来源统一入口）。 */
  async function openFriendDm(source: SourceId, memberId: string): Promise<void> {
    shell.closeSettings();
    if (source === 'local') {
      const conversationId = await contacts.openDm(memberId);
      if (conversationId !== null) await chat.select(conversationId);
      return;
    }
    const ref = await contacts.openTeamDm(source, memberId);
    if (ref !== null) await chat.select(ref);
  }

  /** 最近在线的单行文本（离线成员行副行；从未在线不渲染）。 */
  function lastSeenLabel(member: { lastSeenAt?: number }): string | null {
    if (member.lastSeenAt === undefined) return null;
    return t('team.lastSeen', { time: new Date(member.lastSeenAt).toLocaleString() });
  }

  /** 真人联系人自己的「给自己发消息」：等待 Connect 就绪后打开自我会话（带在途防重）。 */
  const selfChatOpener = new ConnectSelfChatOpener();
  /** 真人联系人详情顶部卡片「发送消息」：创建 / 打开与对方的 1:1 会话。 */
  const contactChatOpener = new ConnectContactChatOpener();

  /** 点「我」= 打开自我会话（team.dm.open 无目标）。 */
  async function openSelfConversation(): Promise<void> {
    shell.closeSettings();
    const conversationId = await contacts.openDm();
    if (conversationId !== null) await chat.select(conversationId);
  }

  // --- 联系人详情（原地详情页；点击条目进入，不直接进会话） --------------------
  // 数字员工（本机 / team-server 端）：复用右栏「配置 → 详情」内容（BotContactDetail）；
  // 项目组：复用项目组设置组件（ProjectContactDetail）；真人：ContactEditView。
  // 详情页顶部卡片的「发送消息」图标才是原点击条目的进会话行为（contacts-actions）。
  interface BotDetailRef {
    botId: string;
    source: SourceId;
    teamConversation: boolean;
  }
  interface ProjectDetailRef {
    projectId: string;
    source: SourceId;
  }
  let editingBot = $state<BotDetailRef | null>(null);
  let editingProject = $state<ProjectDetailRef | null>(null);

  const editingBotData = $derived.by(() => {
    const ref = editingBot;
    if (ref === null) return null;
    return contacts.botAt(ref.source, ref.botId);
  });
  // 详情打开期间 Bot 被删 / 从名册消失：退回列表。
  $effect(() => {
    if (editingBot !== null && editingBotData === null) editingBot = null;
  });
  // 团队来源的 Bot 详情：按来源加载成员面清单（canDelete 决定「移除员工」行是否出现）。
  $effect(() => {
    const ref = editingBot;
    if (ref === null || !ref.teamConversation) return;
    void loadTeamBots(ref.source);
  });

  const editingProjectData = $derived.by(() => {
    const ref = editingProject;
    if (ref === null) return null;
    if (ref.source === 'local') {
      return contacts.projects.find((project) => project.id === ref.projectId) ?? null;
    }
    return (
      contacts.teamSliceOf(ref.source)?.conversations.find((c) => c.id === ref.projectId) ?? null
    );
  });
  // 详情打开期间项目组被删除：退回列表（ProjectSettingsDanger 删除后会话从名册消失）。
  $effect(() => {
    if (editingProject !== null && editingProjectData === null) editingProject = null;
  });

  /** 详情里「移除员工」是否可用：本机非管家；团队来源看成员面 canDelete。 */
  const editingBotDeletable = $derived.by(() => {
    const ref = editingBot;
    const bot = editingBotData;
    if (ref === null || bot === null) return false;
    if (!ref.teamConversation) return bot.systemRole !== 'butler';
    if (bot.systemRole === 'butler') return false;
    const view = teamBotsOf(ref.source).bots.find((entry) => entry.id === bot.id);
    return view?.canDelete === true;
  });

  function openBotDetail(bot: Bot, source: SourceId = 'local', teamConversation = false): void {
    editingProject = null;
    editingContactId = null;
    editingBot = { botId: bot.id, source, teamConversation };
  }

  function openProjectDetail(project: Conversation, source: SourceId = 'local'): void {
    editingBot = null;
    editingContactId = null;
    editingProject = { projectId: project.id, source };
  }

  function closeDetails(): void {
    editingBot = null;
    editingProject = null;
  }

  /** 进入 Bot 会话的导航依赖（本机 chat.openDirect；团队来源 openTeamBotChat）。 */
  function botNavDeps(source: SourceId): BotNavDeps {
    return {
      closeSettings: () => shell.closeSettings(),
      openBotChat: async (botId: string) => {
        if (source === 'local') {
          await chat.openDirect(botId);
          return true;
        }
        return openTeamBotChat(source, botId);
      },
      currentConversationId: () => chat.currentId,
      openBotPanel: (tab, anchor, targetConversationId) =>
        shell.openBotPanel(tab, anchor, targetConversationId),
    };
  }

  /** 「数字员工详情」顶部卡片「发送消息」图标：进入与它的会话（原点击条目的行为）。 */
  async function messageBot(bot: Bot): Promise<void> {
    const ref = editingBot;
    if (ref === null) return;
    if (!(await sendBotMessage(botNavDeps(ref.source), bot.id))) {
      toast.error(t('team.rosterOpenFailed'));
    }
  }

  function messageEditingBot(): void {
    const bot = editingBotData;
    if (bot !== null) void messageBot(bot);
  }

  /** 「数字员工详情」里的配置行 → 进入会话并把右栏落到对应子页（复用右栏下钻）。 */
  async function openBotDetailRow(bot: Bot, target: BotDetailRowTarget): Promise<void> {
    const ref = editingBot;
    if (ref === null) return;
    if (!(await jumpToBotDetailRow(botNavDeps(ref.source), bot.id, target))) {
      toast.error(t('team.rosterOpenFailed'));
    }
  }

  function openEditingBotRow(target: BotDetailRowTarget): void {
    const bot = editingBotData;
    if (bot !== null) void openBotDetailRow(bot, target);
  }

  function removeEditingBot(): void {
    const bot = editingBotData;
    if (bot !== null) void removeBotFromDetail(bot);
  }

  /** 项目组「发送消息」（详情顶部图标 / 列表行图标）：已归档先恢复，再进入会话。 */
  async function messageProject(project: Conversation, source: SourceId = 'local'): Promise<void> {
    await sendProjectMessage(
      {
        closeSettings: () => shell.closeSettings(),
        restoreConversation: async (conversationId: string) => {
          if (source === 'local') await chat.restoreConversation(conversationId);
          else await callSource(source, 'conversations.unarchive', { id: conversationId });
        },
        selectProject: async (conversationId: string) => {
          if (source === 'local') await chat.select(conversationId);
          else await chat.select({ source, id: conversationId });
        },
      },
      { id: project.id, archived: isArchivedConversation(project) },
    );
  }

  function messageEditingProject(): void {
    const project = editingProjectData;
    const ref = editingProject;
    if (project !== null && ref !== null) void messageProject(project, ref.source);
  }

  /** 恢复 Bot 的直聊（它被从对话列表移除过）：只回列表，不打开。 */
  async function restoreBotChat(bot: Bot): Promise<void> {
    const conversation = contacts.archivedChatOf(bot.id);
    if (!conversation) return;
    await chat.restoreConversation(conversation.id);
    toast.success(t('contacts.restored'));
  }

  // --- 桌面融合来源的 Bot / 项目组 / 我（62.01 S04、62.04 §1） -------------------
  // 通讯录的团队 tab 不只有好友：可见服务端 Bot 与团队项目组也要与成员并列。
  // 团队会话必须经该来源连接打开（conversations.openDirect / chat.select ref）。

  /** 「数字员工详情」里的「移除员工」：本机走既有删除确认；团队走团队删除确认。 */
  async function removeBotFromDetail(bot: Bot): Promise<void> {
    const ref = editingBot;
    if (ref === null) return;
    if (!ref.teamConversation) {
      await askDelete(bot);
      return;
    }
    const view = teamBotsOf(ref.source).bots.find((entry) => entry.id === bot.id);
    teamDeleteTarget = { source: ref.source, bot, mode: view?.mode ?? 'private' };
  }

  // --- 团队 Bot 删除确认（成员面 team.bots.delete；仅 canDelete 的 Bot 有入口） ---
  let teamDeleteTarget = $state<{
    source: SourceId;
    bot: Bot;
    mode: 'private' | 'public' | 'restricted';
  } | null>(null);
  let teamDeleting = $state(false);

  async function confirmTeamDelete(): Promise<void> {
    const target = teamDeleteTarget;
    if (target === null) return;
    teamDeleting = true;
    try {
      await teamBots.deleteBot(target.source, target.bot.id);
      await contacts.refreshTeamSlice(target.source);
      toast.success(t('contacts.deleteTitle', { name: target.bot.name }));
      if (editingBot?.botId === target.bot.id && editingBot.source === target.source) {
        editingBot = null;
      }
      teamDeleteTarget = null;
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('teamBot.deleteFailed')),
      );
    } finally {
      teamDeleting = false;
    }
  }

  /** 团队来源的自我会话（S07）：点开自己的备忘 / 文件中转。 */
  async function openTeamSelf(source: SourceId): Promise<void> {
    shell.closeSettings();
    const ref = await contacts.openTeamDm(source);
    if (ref === null) {
      toast.error(t('team.rosterOpenFailed'));
      return;
    }
    await chat.select(ref);
  }

  async function askDelete(bot: Bot): Promise<void> {
    deletePreview = await contacts.deletionPreview(bot.id);
    deleteTarget = bot;
  }

  /**
   * The bot leads projects: deletion is blocked (the backend would reject it
   * with PROJECT_LEAD_REQUIRED anyway). Jump to the members section of that
   * project so the user can hand the lead over first.
   */
  async function goReplaceLead(conversationId: string): Promise<void> {
    deleteTarget = null;
    shell.closeSettings();
    await chat.select(conversationId);
    shell.openProjectSettings('members');
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget) return;
    deleting = true;
    try {
      await contacts.remove(deleteTarget.id);
      toast.success(t('contacts.deleteTitle', { name: deleteTarget.name }));
      if (editingBot?.botId === deleteTarget.id) editingBot = null;
      deleteTarget = null;
    } finally {
      deleting = false;
    }
  }
</script>

<div class="space-y-4" data-testid="contacts-page-content">
  <!-- 顶级 tab 分组：一个联系人类别一个 tab，团队服务器一个端点一个 tab。 -->
  <div
    class="flex gap-1 overflow-x-auto border-b pb-1"
    role="tablist"
    aria-label={t('contacts.title')}
    data-testid="contacts-tabs"
  >
    {#each tabs as tab (tab.id)}
      <button
        type="button"
        role="tab"
        aria-selected={activeTab?.id === tab.id}
        class="shrink-0 cursor-pointer rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap transition-colors {activeTab?.id ===
        tab.id
          ? 'bg-accent font-medium text-foreground'
          : 'text-muted-foreground hover:bg-accent/60'}"
        onclick={() => selectTab(tab.id)}
        data-testid={`contacts-tab-${tab.id}`}
      >
        {tab.label}{#if tab.count !== undefined}<span
            class="ml-1 text-xs font-normal text-muted-foreground"
            data-testid={`contacts-tab-count-${tab.id}`}>{tab.count}</span
          >{/if}
      </button>
    {/each}
  </div>

  <!--
    行内动作按钮（行右侧图标钮，文字靠悬停提示 title 与 aria-label 给出）。
    点击条目进入联系人详情；项目组行的归档 / 恢复按钮已移除，只保留「发送消息」图标。
  -->
  {#snippet iconAction(icon: LucideIcon, label: string, onclick: () => void, testid: string)}
    {@const Icon = icon as unknown as CardIcon}
    <Button
      variant="outline"
      size="icon"
      class="size-7 shrink-0"
      {onclick}
      aria-label={label}
      title={label}
      data-testid={testid}
    >
      <Icon class="size-4" aria-hidden="true" />
    </Button>
  {/snippet}

  <!-- 成员三态副行（好友行与搜索结果共用；与旧成员卡同一呈现）。 -->
  {#snippet memberPresence(member: TeamMember)}
    {#if member.state === 'offline' && lastSeenLabel(member) !== null}
      <p class="truncate text-xs text-muted-foreground">{lastSeenLabel(member)}</p>
    {:else if member.state !== 'offline'}
      <p class="flex items-center gap-1 truncate text-xs text-muted-foreground">
        {#if member.state === 'away'}
          <Moon class="size-3 shrink-0 text-amber-500" aria-hidden="true" />
        {/if}
        <span class="truncate">
          {member.state === 'online' ? t('team.memberOnline') : t('team.memberAway')}
        </span>
        {#if member.state === 'away' && member.avatarBotName !== undefined}
          <span class="truncate">{t('team.awayAvatarHandling', { bot: member.avatarBotName })}</span
          >
        {/if}
      </p>
    {/if}
  {/snippet}

  <!-- 好友栏主体（web 团队端点与融合切片共用）：搜索加好友、待处理申请、
       好友行（点击打开 dm，右侧删除好友）、已拉黑小节。 -->
  {#snippet friendsLane(source: SourceId)}
    {@const slice = friendsStore.sliceOf(source)}
    {#if selfMember !== null && source === 'local'}
      <ul class="space-y-1">
        <li>
          <button
            type="button"
            class="flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors hover:bg-accent/40"
            onclick={() => void openSelfConversation()}
            data-testid="contacts-self-row"
          >
            <MemberAvatar
              name={selfMember.displayName}
              avatar={selfMember.avatar ?? null}
              state={selfMember.state}
              class="size-10"
            />
            <div class="min-w-0">
              <p class="truncate text-sm font-medium">{selfMember.displayName}</p>
              <p class="truncate text-xs text-muted-foreground">{t('contacts.selfEntry')}</p>
            </div>
          </button>
        </li>
      </ul>
    {/if}
    <!-- 添加好友：搜索用户名 / 显示名 → 发申请（D129v2 唯一加好友入口）。 -->
    <div class="flex items-center gap-2" data-testid="friends-search">
      <input
        class="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
        type="text"
        placeholder={t('friends.searchPlaceholder')}
        bind:value={friendSearchQuery}
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void searchMembers(source);
          }
        }}
        data-testid="friends-search-input"
      />
      <Button
        variant="outline"
        size="sm"
        disabled={friendSearching || friendSearchQuery.trim().length === 0}
        onclick={() => void searchMembers(source)}
        data-testid="friends-search-submit"
      >
        <Search class="size-4" aria-hidden="true" />
        {t('friends.searchAction')}
      </Button>
    </div>
    {#if friendSearchSource === source && friendSearchResults.length > 0}
      <ul class="space-y-1.5" data-testid="friends-search-results">
        {#each friendSearchResults as member (member.id)}
          <li class="flex items-center gap-3 rounded-lg border p-2">
            <MemberAvatar
              name={memberProfiles.aliasOf(source, member.id) ?? member.displayName}
              avatar={memberProfiles.avatarOf(source, member.id, member.avatar ?? null)}
              state={member.state}
              class="size-8"
            />
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm">
                {memberProfiles.aliasOf(source, member.id) ?? member.displayName}
              </p>
              {#if member.username !== undefined}
                <p class="truncate text-xs text-muted-foreground">{member.username}</p>
              {/if}
            </div>
            <!-- 禁用判定与加好友弹框同款（canRequestFriend，切片驱动）：
                 pending outgoing / 已是好友才禁，拒绝后自动恢复。 -->
            <Button
              variant="outline"
              size="sm"
              disabled={!canRequestFriend(slice, member.id)}
              onclick={() => void sendFriendRequest(source, member)}
              data-testid={`friend-request-${member.id}`}
            >
              <UserPlus class="size-4" aria-hidden="true" />
              {t('friends.requestAction')}
            </Button>
          </li>
        {/each}
      </ul>
    {:else if friendSearchSource === source && !friendSearching && friendSearchQuery.trim().length > 0}
      <p class="text-xs text-muted-foreground" data-testid="friends-search-empty">
        {t('friends.searchEmpty')}
      </p>
    {/if}
    <!-- 待处理申请：收到的（同意 / 拒绝）与发出的（撤回）。本会话已拒绝的
         申请立即从待处理行收起（转下方「已拒绝」行），不等 refresh 落地。 -->
    {@const pendingIncoming = (slice?.incoming ?? []).filter(
      (request) =>
        !declinedRequests.some(
          (entry) => entry.source === source && entry.requestId === request.id,
        ),
    )}
    {#if slice !== null && (pendingIncoming.length > 0 || slice.outgoing.length > 0)}
      <div class="space-y-1.5" data-testid="friends-requests">
        {#each pendingIncoming as request (request.id)}
          <div
            class="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-2"
            data-testid={`friend-incoming-${request.id}`}
          >
            <MemberAvatar
              name={request.from.displayName}
              avatar={request.from.avatar ?? null}
              state={request.from.state}
              class="size-8"
            />
            <p class="min-w-0 flex-1 truncate text-sm">
              {request.from.displayName}
              {#if request.message !== undefined}
                <span class="text-xs text-muted-foreground"> · {request.message}</span>
              {/if}
            </p>
            <Button
              size="sm"
              onclick={() => void acceptFriend(source, request.id)}
              data-testid={`friend-accept-${request.id}`}
            >
              <Check class="size-4" aria-hidden="true" />
              {t('friends.accept')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onclick={() => void declineFriend(source, request)}
              data-testid={`friend-decline-${request.id}`}
            >
              <X class="size-4" aria-hidden="true" />
              {t('friends.decline')}
            </Button>
          </div>
        {/each}
        {#each slice.outgoing as request (request.id)}
          <div
            class="flex items-center gap-2 rounded-lg border p-2 opacity-80"
            data-testid={`friend-outgoing-${request.id}`}
          >
            <MemberAvatar
              name={request.to.displayName}
              avatar={request.to.avatar ?? null}
              state={request.to.state}
              class="size-8"
            />
            <p class="min-w-0 flex-1 truncate text-sm text-muted-foreground">
              {t('friends.outgoingLabel', { name: request.to.displayName })}
            </p>
            <Button
              variant="outline"
              size="sm"
              onclick={() => void cancelFriendRequest(source, request.id)}
              data-testid={`friend-cancel-${request.id}`}
            >
              {t('friends.cancelRequest')}
            </Button>
          </div>
        {/each}
      </div>
    {/if}
    <!-- 已拒绝的申请（2026-11，本会话本地保留）：「已拒绝」提示 + 拉黑入口。
         对方再次发来申请时行让位给上方待处理行；拉黑成功后本地移除。 -->
    {#if slice !== null}
      {@const declinedVisible = declinedRequests.filter(
        (entry) =>
          entry.source === source &&
          !slice.incoming.some((request) => request.from.id === entry.member.id),
      )}
      {#if declinedVisible.length > 0}
        <div class="space-y-1.5" data-testid="friends-declined">
          {#each declinedVisible as entry (entry.member.id)}
            <div
              class="flex items-center gap-2 rounded-lg border border-dashed p-2 opacity-75"
              data-testid={`friend-declined-${entry.member.id}`}
            >
              <MemberAvatar
                name={entry.member.displayName}
                avatar={entry.member.avatar ?? null}
                state={entry.member.state}
                class="size-8"
              />
              <p class="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                {entry.member.displayName}
                <span class="text-xs"> · {t('friends.declined')}</span>
              </p>
              <Button
                variant="outline"
                size="sm"
                onclick={() => void blockDeclinedMember(source, entry.member.id)}
                data-testid={`friend-block-${entry.member.id}`}
              >
                <Ban class="size-4" aria-hidden="true" />
                {t('friends.block')}
              </Button>
            </div>
          {/each}
        </div>
      {/if}
    {/if}
    <!-- 好友行（点击打开 dm；右侧删除好友）。 -->
    {#if slice === null || slice.connected === false}
      <div
        class="flex h-16 items-center justify-center text-sm text-muted-foreground"
        data-testid="friends-disconnected"
      >
        {t('team.serverDisconnectedRows')}
      </div>
    {:else if slice.friends.length === 0}
      <div
        class="flex h-16 items-center justify-center text-sm text-muted-foreground"
        data-testid="friends-empty"
      >
        {t('friends.empty')}
      </div>
    {:else}
      <ul class="space-y-1">
        {#each slice.friends as member (member.id)}
          <li
            class="contacts-card flex items-center gap-1 rounded-lg border px-3 py-2 transition-colors hover:bg-accent/40"
            data-testid={`friend-card-${member.id}`}
          >
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-3 text-left"
              onclick={() => void openFriendDm(source, member.id)}
              data-testid={`friend-card-open-${member.id}`}
            >
              <MemberAvatar
                name={memberProfiles.aliasOf(source, member.id) ?? member.displayName}
                avatar={memberProfiles.avatarOf(source, member.id, member.avatar ?? null)}
                state={member.state}
                class="size-10"
              />
              <div class="min-w-0">
                <p class="truncate text-sm font-medium">
                  {memberProfiles.aliasOf(source, member.id) ?? member.displayName}
                </p>
                {@render memberPresence(member)}
              </div>
            </button>
            <button
              type="button"
              class="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-50 transition-opacity hover:bg-accent hover:text-foreground hover:opacity-100"
              onclick={() => (removeFriendTarget = { source, member })}
              aria-label={t('friends.remove')}
              title={t('friends.remove')}
              data-testid={`friend-remove-${member.id}`}
            >
              <UserMinus class="size-4" aria-hidden="true" />
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    <!-- 已拉黑小节（2026-11）：名单来自服务端切片，仅拉黑方可见；
         「解除拉黑」后名单随 friend.unblocked 事件 refresh 收敛。 -->
    {#if slice !== null && slice.connected && slice.blocked.length > 0}
      <div class="space-y-1.5" data-testid="friends-blocked">
        <p class="text-xs text-muted-foreground">{t('friends.blocked')}</p>
        <ul class="space-y-1.5">
          {#each slice.blocked as member (member.id)}
            <li
              class="flex items-center gap-3 rounded-lg border border-dashed p-2 opacity-75"
              data-testid={`friend-blocked-${member.id}`}
            >
              <MemberAvatar
                name={memberProfiles.aliasOf(source, member.id) ?? member.displayName}
                avatar={memberProfiles.avatarOf(source, member.id, member.avatar ?? null)}
                state={member.state}
                class="size-8"
              />
              <p class="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                {memberProfiles.aliasOf(source, member.id) ?? member.displayName}
              </p>
              <Button
                variant="outline"
                size="sm"
                onclick={() => void unblockMember(source, member.id)}
                data-testid={`friend-unblock-${member.id}`}
              >
                {t('friends.unblock')}
              </Button>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/snippet}

  <!-- 列表行（员工 / 真人联系人 / 项目组统一走这里；行本身是 li，保留移动端
       WebView 合成层类名）。 -->
  {#snippet listRow(entry: ListEntry)}
    {#if entry.kind === 'bot'}
      {@const bot = entry.bot}
      <li
        class="contacts-card flex items-center gap-1 rounded-lg border px-3 py-2 transition-colors hover:bg-accent/40"
        data-testid={`bot-card-${bot.id}`}
      >
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-3 text-left"
          onclick={() => openBotDetail(bot, 'local', teamActive)}
          data-testid={`bot-edit-${bot.id}`}
        >
          <BotAvatar
            botId={bot.id}
            name={bot.name}
            avatar={bot.avatar}
            accentColor={bot.accentColor ?? null}
            mask={bot.avatarMask}
            padding={bot.avatarPadding}
            class="size-10"
          />
          <span class="min-w-0 flex-1">
            <span class="block truncate text-sm font-medium" data-testid="bot-card-name"
              >{bot.name}</span
            >
            <span class="block truncate text-xs text-muted-foreground">{bot.bio}</span>
            {#if contacts.isChatArchived(bot.id)}
              <span
                class="block text-xs text-muted-foreground"
                data-testid={`bot-archived-${bot.id}`}>{t('contacts.archivedBadge')}</span
              >
            {/if}
          </span>
        </button>
        {#if contacts.isChatArchived(bot.id)}
          {@render iconAction(
            RotateCcw,
            t('contacts.restore'),
            () => void restoreBotChat(bot),
            `bot-restore-${bot.id}`,
          )}
        {/if}
        {#if entry.teamBot !== null}
          <!-- 成员面 Bot（B4 子域 B）：canEdit 才出编辑入口；本机删除流
               （deletionPreview + bots.delete）对成员会被服务端拒绝，
               转交 / 删除收进 TeamBotEditDialog。 -->
          {#if entry.teamBot.canEdit}
            {@render iconAction(
              Pencil,
              t('teamBot.editAction'),
              () => (teamBotEditTarget = bot.id),
              `bot-team-edit-${bot.id}`,
            )}
          {/if}
        {/if}
        <!-- 条目上的删除按钮已移除：点条目进「数字员工详情」，详情内容（复用右栏
             配置 → 详情）里的「移除员工」承担删除。 -->
      </li>
    {:else if entry.kind === 'contact'}
      {@const contact = entry.contact}
      {@const contactAvatar = contactAvatarUrl(contact)}
      <li
        class="contacts-card flex items-center gap-1 rounded-lg border px-3 py-2 transition-colors hover:bg-accent/40"
        data-testid={`contact-card-${contact.userId}`}
        data-is-self={connectContacts.isSelfContact(contact) ? 'true' : 'false'}
      >
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-3 text-left"
          onclick={() => (editingContactId = contact.userId)}
          data-testid={`contact-open-${contact.userId}`}
        >
          {#if contactAvatar !== null}
            <img
              src={contactAvatar}
              alt=""
              class="size-10 shrink-0 rounded-full object-cover"
              draggable="false"
              data-testid="contact-card-avatar"
            />
          {:else}
            <span
              class="flex size-10 shrink-0 items-center justify-center rounded-full bg-foreground text-sm font-medium text-background"
              aria-hidden="true">{initialOf(contactDisplayName(contact))}</span
            >
          {/if}
          <span class="min-w-0 flex-1">
            <span class="flex min-w-0 items-center gap-1.5">
              <span class="truncate text-sm font-medium" data-testid="contact-card-name"
                >{entry.name}</span
              >
              {#if connectContacts.isSelfContact(contact)}
                <span
                  class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
                  data-testid="contact-self-badge">{t('contacts.selfBadge')}</span
                >
              {/if}
              {#if contact.blocked}
                <span
                  class="shrink-0 rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground"
                  data-testid="contact-blocked-badge">{t('contacts.blockedBadge')}</span
                >
              {/if}
            </span>
            {#if contact.remark.trim().length > 0 && contact.displayName.trim().length > 0}
              <span class="block truncate text-xs text-muted-foreground">{contact.displayName}</span
              >
            {/if}
            {#if contact.tags.length > 0}
              <span class="mt-0.5 flex flex-wrap gap-1">
                {#each contact.tags as tag (tag)}
                  <span class="rounded bg-muted px-1 text-[10px] text-muted-foreground">{tag}</span>
                {/each}
              </span>
            {/if}
          </span>
        </button>
      </li>
    {:else}
      {@const project = entry.project}
      {@const archived = isArchivedConversation(project)}
      <li
        class="contacts-card flex items-center gap-1 rounded-lg border px-3 py-2 transition-colors hover:bg-accent/40 {archived
          ? 'border-dashed opacity-80'
          : ''}"
        data-testid={`project-card-${project.id}`}
      >
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-3 text-left"
          onclick={() => openProjectDetail(project, 'local')}
          data-testid={`project-edit-${project.id}`}
        >
          <ProjectAvatarStack
            members={project.memberPreviews ?? []}
            leadBotId={project.leadBotId ?? null}
            class="size-10"
          />
          <span class="min-w-0 flex-1">
            <span class="block truncate text-sm font-medium" data-testid="project-card-name"
              >{project.title ?? t('project.untitled')}</span
            >
            {#if archived}
              <span class="block text-xs text-muted-foreground" data-testid="project-archived"
                >{t('contacts.archivedBadge')}</span
              >
            {:else if project.goal}
              <span class="block truncate text-xs text-muted-foreground">{project.goal}</span>
            {/if}
          </span>
        </button>
        {@render iconAction(
          MessageSquareText,
          t('contacts.sendMessage'),
          () => void messageProject(project, 'local'),
          `project-send-${project.id}`,
        )}
      </li>
    {/if}
  {/snippet}

  {#if editingBot !== null && editingBotData !== null}
    {#key `${editingBot.source}:${editingBot.botId}`}
      <BotContactDetail
        bot={editingBotData}
        source={editingBot.source}
        teamConversation={editingBot.teamConversation}
        deletable={editingBotDeletable}
        onBack={closeDetails}
        onSendMessage={messageEditingBot}
        onOpenSection={(section) => openEditingBotRow({ kind: 'section', section })}
        onOpenDetail={(detail) => openEditingBotRow({ kind: 'detail', detail })}
        onRemove={removeEditingBot}
      />
    {/key}
  {:else if editingProject !== null && editingProjectData !== null}
    {#key `${editingProject.source}:${editingProject.projectId}`}
      <ProjectContactDetail
        project={editingProjectData}
        source={editingProject.source}
        onBack={closeDetails}
        onSendMessage={messageEditingProject}
      />
    {/key}
  {:else if activeTab?.kind === 'people' && editingContact !== null && editingContact !== undefined}
    <ContactEditView
      contact={editingContact}
      onBack={() => (editingContactId = null)}
      onDeleted={() => (editingContactId = null)}
      onSelfMessage={connectIm.selfConversationAvailable
        ? () => void selfChatOpener.open()
        : undefined}
      selfMessagePending={selfChatOpener.pending}
      onSendMessage={() => void contactChatOpener.open(editingContact.userId)}
      sendMessagePending={contactChatOpener.pending}
    />
  {:else if activeTab?.kind === 'people' && connectContacts.status !== 'ready'}
    <!--
      通讯录未就绪（加载中 / 未登录 / 失败）时仍渲染好友请求区：通讯录接口单独失败时
      好友请求列表与搜索入口不跟着消失（搜索结果只能排除自己，已是联系人者由服务端
      ALREADY_CONTACTS 兜底提示）。
    -->
    <div class="space-y-3">
      <ConnectFriendsSection />
      {#if connectContacts.status === 'loading' || connectContacts.status === 'idle'}
        <div
          class="flex h-24 items-center justify-center text-sm text-muted-foreground"
          data-testid="contacts-people-loading"
        >
          {t('contacts.peopleLoading')}
        </div>
      {:else if connectContacts.status === 'unauthenticated'}
        <div
          class="flex h-24 flex-col items-center justify-center gap-2 px-4 text-center text-sm text-muted-foreground"
          data-testid="contacts-people-unauthenticated"
        >
          <p>{t('contacts.peopleUnauthenticated')}</p>
          <Button
            variant="outline"
            size="sm"
            onclick={() => void connectContacts.load()}
            data-testid="contacts-people-retry">{t('contacts.peopleRetry')}</Button
          >
        </div>
      {:else if connectContacts.status === 'unavailable'}
        <div
          class="flex h-24 items-center justify-center px-4 text-center text-sm text-muted-foreground"
          data-testid="contacts-people-unavailable"
        >
          {t('contacts.peopleUnavailable')}
        </div>
      {:else}
        <div
          class="flex h-24 flex-col items-center justify-center gap-2 px-4 text-center text-sm text-muted-foreground"
          data-testid="contacts-people-error"
        >
          <p>{connectContacts.error ?? t('contacts.peopleLoadFailed')}</p>
          <Button
            variant="outline"
            size="sm"
            onclick={() => void connectContacts.load()}
            data-testid="contacts-people-retry">{t('contacts.peopleRetry')}</Button
          >
        </div>
      {/if}
    </div>
  {:else if activeTab?.kind === 'team'}
    <!-- 团队服务器端点 tab：每个端点一个 tab（web 团队端点 / 桌面融合切片）。 -->
    {#if activeTab.serverHash === 'local'}
      <section class="space-y-3" data-testid="contacts-friends-section">
        {@render friendsLane('local')}
      </section>
    {:else}
      {@const slice = teamSlices.find((item) => item.serverHash === activeTab.serverHash)}
      {#if slice !== undefined}
        {@const source = `team:${slice.serverHash}` as SourceId}
        {@const teamBots = slice.connected ? slice.bots : []}
        {@const teamProjects = slice.connected
          ? slice.conversations.filter((conversation) => conversation.type === 'project')
          : []}
        <section
          class="space-y-3"
          data-testid={`contacts-team-${slice.serverHash}`}
          data-connected={slice.connected ? 'true' : 'false'}
        >
          <!-- 「我」：团队成员栏顶部固定，点开自我会话（S07）。 -->
          {#if slice.connected && slice.self !== null}
            <ul class="space-y-1">
              <li>
                <button
                  type="button"
                  class="flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors hover:bg-accent/40"
                  onclick={() => void openTeamSelf(source)}
                  data-testid={`contacts-team-self-${slice.serverHash}`}
                >
                  <MemberAvatar
                    name={slice.self.displayName}
                    avatar={slice.self.avatar ?? null}
                    state={slice.self.state}
                    class="size-10"
                  />
                  <div class="min-w-0">
                    <p class="truncate text-sm font-medium">{slice.self.displayName}</p>
                    <p class="truncate text-xs text-muted-foreground">{t('contacts.selfEntry')}</p>
                  </div>
                </button>
              </li>
            </ul>
          {/if}

          {@render friendsLane(source)}

          <!-- 可见服务端 Bot（62.01 S04）：与好友并列，带「团队」徽标。 -->
          {#if teamBots.length > 0}
            <h4
              class="pt-1 text-xs font-medium text-muted-foreground"
              data-testid={`contacts-team-bots-title-${slice.serverHash}`}
            >
              {t('contacts.botsTitleTeam', { server: teamServerTitleOf(slice) })}
            </h4>
            <ul class="space-y-1">
              {#each teamBots as bot (bot.id)}
                <li
                  class="contacts-card flex items-center gap-1 rounded-lg border px-3 py-2 transition-colors hover:bg-accent/40"
                  data-testid={`team-bot-card-${slice.serverHash}-${bot.id}`}
                >
                  <button
                    type="button"
                    class="flex min-w-0 flex-1 items-center gap-3 text-left"
                    onclick={() => openBotDetail(bot, source, true)}
                    data-testid={`team-bot-open-${slice.serverHash}-${bot.id}`}
                  >
                    <BotAvatar
                      botId={bot.id}
                      name={bot.name}
                      avatar={bot.avatar}
                      accentColor={bot.accentColor ?? null}
                      mask={bot.avatarMask}
                      padding={bot.avatarPadding}
                      class="size-10"
                    />
                    <span class="min-w-0 flex-1">
                      <span class="flex min-w-0 items-center gap-1 text-sm font-medium">
                        <span class="truncate" data-testid="team-bot-card-name">{bot.name}</span>
                        <span
                          class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
                          data-testid="team-badge">{t('team.teamBadge')}</span
                        >
                      </span>
                      <span class="block truncate text-xs text-muted-foreground">{bot.bio}</span>
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}

          <!-- 团队项目组：与好友 / Bot 并列，带「团队」徽标。 -->
          {#if teamProjects.length > 0}
            <h4
              class="pt-1 text-xs font-medium text-muted-foreground"
              data-testid={`contacts-team-projects-title-${slice.serverHash}`}
            >
              {t('contacts.projectsTitleTeam', { server: teamServerTitleOf(slice) })}
            </h4>
            <ul class="space-y-1">
              {#each teamProjects as project (project.id)}
                <li
                  class="contacts-card flex items-center gap-1 rounded-lg border px-3 py-2 transition-colors hover:bg-accent/40"
                  data-testid={`team-project-card-${slice.serverHash}-${project.id}`}
                >
                  <button
                    type="button"
                    class="flex min-w-0 flex-1 items-center gap-3 text-left"
                    onclick={() => openProjectDetail(project, source)}
                    data-testid={`team-project-open-${slice.serverHash}-${project.id}`}
                  >
                    <ProjectAvatarStack
                      members={project.memberPreviews ?? []}
                      leadBotId={project.leadBotId ?? null}
                      class="size-10"
                    />
                    <span class="min-w-0 flex-1">
                      <span class="flex min-w-0 items-center gap-1 text-sm font-medium">
                        <span class="truncate">{project.title ?? t('project.untitled')}</span>
                        <span
                          class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
                          data-testid="team-badge">{t('team.teamBadge')}</span
                        >
                      </span>
                      {#if project.goal}
                        <span class="block truncate text-xs text-muted-foreground"
                          >{project.goal}</span
                        >
                      {/if}
                    </span>
                  </button>
                  {@render iconAction(
                    MessageSquareText,
                    t('contacts.sendMessage'),
                    () => void messageProject(project, source),
                    `team-project-send-${slice.serverHash}-${project.id}`,
                  )}
                </li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}
    {/if}
  {:else}
    {#if activeTab?.kind === 'people'}
      <ConnectFriendsSection />
    {/if}
    {#if listEntries.length === 0}
      <div
        class="flex h-24 items-center justify-center text-sm text-muted-foreground"
        data-testid={activeTab?.kind === 'projects'
          ? 'contacts-projects-empty'
          : activeTab?.kind === 'people'
            ? 'contacts-people-empty'
            : 'contacts-empty'}
      >
        {activeTab?.kind === 'projects'
          ? t('contacts.projectsEmpty')
          : activeTab?.kind === 'people'
            ? t('contacts.peopleEmpty')
            : t('contacts.empty')}
      </div>
    {:else}
      <!-- 列表 + 右侧字母索引：按首字母分组（A–Z 后 #，无空分组），滚动高亮当前分组。 -->
      <div class="flex items-start gap-1" data-testid="contacts-list-frame">
        <ul class="min-w-0 flex-1 space-y-0.5" bind:this={listRoot} data-testid="contacts-list">
          {#each listGroups as group (group.letter)}
            {#each group.items as entry, index (entry.key)}
              {#if index === 0}
                <li
                  class="list-none px-1 pt-1 text-[11px] font-semibold text-muted-foreground"
                  data-contact-letter={group.letter}
                  data-testid={`contacts-letter-header-${group.letter}`}
                >
                  {group.letter}
                </li>
              {/if}
              {@render listRow(entry)}
            {/each}
          {/each}
        </ul>
        <ContactsLetterNav {railEntries} {activeLetter} onpick={jumpToLetter} />
      </div>
    {/if}
  {/if}

  <Dialog
    open={deleteTarget !== null}
    onOpenChange={(open) => (deleteTarget = open ? deleteTarget : null)}
  >
    <DialogContent class="max-w-md" data-testid="bot-delete-dialog">
      {@const homeLabel = deletePreviewHomeLabel(deletePreview, t('botHome.approx'))}
      <DialogHeader>
        <DialogTitle>{t('contacts.deleteTitle', { name: deleteTarget?.name ?? '' })}</DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground" data-testid="bot-delete-body">
        {t('contacts.deleteBody', {
          conversations: deletePreview.conversations,
          messages: deletePreview.messages,
        })}
      </p>
      {#if homeLabel !== null}
        <!-- D154: the Bot Home is deleted with the bot; show its occupancy. -->
        <p class="text-xs text-muted-foreground" data-testid="bot-delete-home">
          {t('contacts.deleteHome', { size: homeLabel.size, files: homeLabel.files })}
        </p>
      {/if}
      {#if (deleteTarget?.profile.runtime.agent.id ?? '').length > 0}
        <p class="text-xs text-muted-foreground" data-testid="bot-delete-body-agent-note">
          {t('contacts.deleteAgentNote')}
        </p>
      {/if}
      {#if deletePreview.ledProjects.length > 0}
        <!-- Leading projects block the delete: no confirm button, offer the
             "go replace" jump into each project's members section instead. -->
        <div class="space-y-1.5" data-testid="bot-delete-lead-blocked">
          <p class="text-sm text-muted-foreground">
            {t('contacts.deleteBlockedLead', { count: deletePreview.ledProjects.length })}
          </p>
          <ul class="space-y-1.5">
            {#each deletePreview.ledProjects as project (project.id)}
              <li class="flex items-center gap-2 rounded-md border p-2 text-sm">
                <span class="min-w-0 flex-1 truncate">
                  {project.title ?? t('project.untitled')}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  onclick={() => void goReplaceLead(project.id)}
                  data-testid={`bot-delete-go-replace-${project.id}`}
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
          onclick={() => (deleteTarget = null)}
          data-testid="bot-delete-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        {#if deletePreview.ledProjects.length === 0}
          <Button
            variant="destructive"
            onclick={confirmDelete}
            disabled={deleting}
            data-testid="bot-delete-confirm"
          >
            {t('contacts.deleteConfirm')}
          </Button>
        {/if}
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <!-- 团队 Bot 删除确认（成员面 team.bots.delete；通讯录「数字员工详情」的
       「移除员工」行触发，仅 canDelete 的 Bot 有入口）。 -->
  <Dialog
    open={teamDeleteTarget !== null}
    onOpenChange={(open) => (teamDeleteTarget = open ? teamDeleteTarget : null)}
  >
    <DialogContent class="max-w-md" data-testid="bot-team-delete-dialog">
      <DialogHeader>
        <DialogTitle>
          {t('contacts.deleteTitle', { name: teamDeleteTarget?.bot.name ?? '' })}
        </DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground" data-testid="bot-team-delete-body">
        {teamDeleteTarget?.mode === 'public'
          ? t('contacts.deleteBodyTeamPublic')
          : t('contacts.deleteBodyTeam')}
      </p>
      <DialogFooter>
        <Button
          variant="outline"
          onclick={() => (teamDeleteTarget = null)}
          data-testid="bot-team-delete-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        <Button
          variant="destructive"
          disabled={teamDeleting}
          onclick={() => void confirmTeamDelete()}
          data-testid="bot-team-delete-confirm"
        >
          {t('contacts.deleteConfirm')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <!-- 团队 Bot 编辑框（B4 子域 B，成员面名册行入口；组件是子域 A 的交付物）。 -->
  {#if teamBotEditTarget !== null}
    <TeamBotEditDialog
      source="local"
      botId={teamBotEditTarget}
      onClose={() => (teamBotEditTarget = null)}
    />
  {/if}

  <!-- 删除好友确认（微信式移除：好友关系解除，既有 dm 保留为历史）。 -->
  <Dialog
    open={removeFriendTarget !== null}
    onOpenChange={(open) => (removeFriendTarget = open ? removeFriendTarget : null)}
  >
    <DialogContent class="max-w-md" data-testid="friend-remove-dialog">
      <DialogHeader>
        <DialogTitle>
          {t('friends.removeTitle', { name: removeFriendTarget?.member.displayName ?? '' })}
        </DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground" data-testid="friend-remove-body">
        {t('friends.removeBody')}
      </p>
      <DialogFooter>
        <Button
          variant="outline"
          onclick={() => (removeFriendTarget = null)}
          data-testid="friend-remove-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        <Button
          variant="destructive"
          onclick={() => void confirmRemoveFriend()}
          data-testid="friend-remove-confirm"
        >
          {t('friends.removeConfirm')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</div>
