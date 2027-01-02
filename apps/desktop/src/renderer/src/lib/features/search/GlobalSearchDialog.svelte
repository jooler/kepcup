<script lang="ts">
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { tick } from 'svelte';
  import { fly } from 'svelte/transition';
  import type { Component } from 'svelte';
  import { ChevronLeft, MessageSquare, Search, SlidersHorizontal } from '@lucide/svelte';
  import { motionMs, MOTION } from '$lib/motion';
  import type { Bot, Conversation, MessageSearchHit, TeamMember } from '@kepcup/shared';
  import type { ImMessageSearchHit, ImUserSummary } from '@kepcup/chat-store';
  import {
    Activity,
    BarChart3,
    BookUser,
    Box,
    Cable,
    Cpu,
    Database,
    HardDrive,
    Info,
    Monitor,
    Moon,
    Palette,
    Settings2,
    ShieldCheck,
    Smartphone,
    Sun,
    SunMoon,
    UserRound,
    Users,
    type LucideIcon,
  } from '@lucide/svelte';
  import { userPrefersMode } from 'mode-watcher';
  import { i18n, t, type MessageKey } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import {
    connections,
    serverHashOf,
    teamSourceId,
    type SourceId,
  } from '$lib/rpc/connections.svelte';
  import { shell, type SettingsSectionId } from '$lib/stores/shell.svelte';
  import { chat, type ConversationView } from '$lib/stores/chat.svelte';
  import { messageVisibility } from '$lib/stores/message-visibility.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { botPairs } from '$lib/stores/bot-pairs.svelte';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { connectContacts } from '$lib/features/contacts/connect-contacts.svelte';
  import { friends } from '$lib/features/team/friends.svelte';
  import { memberProfiles } from '$lib/features/team/member-profiles.svelte';
  import { openTeamBotChat, openTeamMemberChat } from '$lib/features/team/team-open';
  import { pairParticipantIds } from '$lib/features/bot-pairs/bot-pairs-view';
  import { parseConversationPreview } from '$lib/conversation-preview';
  import { stripMarkdown } from '$lib/strip-markdown';
  import {
    contactDisplayNameForUser,
    contactInitial,
    contactRemarkNameForUser,
  } from '$lib/features/contacts/contact-edit';
  import {
    conversationTitle as connectConversationTitle,
    directPeerOf,
  } from '$lib/features/connect-im/connect-im-format';
  import {
    buildDirectConversationMap,
    mergeConnectUserHits,
    matchConnectLocals,
    ConnectUserSearchController,
    ConnectMessageSearchController,
    connectMessageHitTitle,
    connectMessageSearchRequest,
    CONNECT_MEMBER_CAP,
    CONNECT_GROUP_CAP,
    CONNECT_MESSAGE_SEARCH_CAP,
    type ConnectGroupHit,
    type ConnectMemberHit,
    type ConnectMessageSearchError,
  } from './connect-search';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { swipeAwareFlyOut } from '$lib/features/web-shell/layer-transition';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import { isTeamHidden } from '$lib/features/team/surface-gate';
  import { getConnectAccountApi } from '$lib/features/connect-account/platform-connect-account';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import { Button } from '$lib/components/ui/button';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import * as Avatar from '$lib/components/ui/avatar';
  import * as Dialog from '$lib/components/ui/dialog';
  import { matchesConversationSearch, safeConversationPreview } from './conversation-search';
  import {
    formatSearchHitTime,
    highlightParts,
    jumpToSearchHit,
    MessageSearchController,
    MESSAGE_SEARCH_RESULT_CAP,
  } from './message-search';
  import {
    allSearchScopesDisabled,
    anyScopedSearchPending,
    clampActiveIndex,
    emptyResultReason,
    loadSearchScope,
    saveSearchScope,
    scopeAllowsRow,
    scopedConnectMessageQuery,
    scopedConnectUserQuery,
    scopedMessagesQuery,
    searchScopeGates,
    toggleSearchScope,
    type ConversationScopeKind,
    type SearchScopeKind,
    type SearchScopeState,
  } from './search-scope';
  import { QUICK_SETTING_IDS, dedupeRowsByKey, uniqueStrings } from './search-rows';

  /**
   * 全局搜索弹框（侧栏搜索按钮 / Cmd+K）：检索 Bot、会话、消息内容与设置条目。
   * 空查询时展示快捷入口——Bots 列表与高频设置；有查询时按
   * 员工 → 对话 → 消息 → 设置分组展示，前 9 条带 ⌘N 直达。
   * 消息内容检索带防抖与竞态丢弃，点击结果跳转到对应对话并定位/高亮该消息。
   * 外观三条（自动风格/亮色/暗色）不跳设置，选中即生效。
   *
   * 窄屏（33-narrow-layout）不用弹框：全屏浮层带背景色把底层盖住（像打开
   * 新页面），顶部给 macOS 红绿灯留位；返回按钮 / Esc 关闭。结果行两种形态共用。
   *
   * 本组件挂在 App 根（不在 AppSidebar 里）：Cmd/Ctrl+K 与窄屏的任意 tab / 详情层都要
   * 能用，宽窄切换（整树重挂载）也不丢打开状态。窄屏的全屏层是自绘 fixed 层，没有 bits-ui
   * 的 Esc 与焦点约束，所以：Esc 经 escape-layers 仲裁；App 把底层容器置 inert（Tab 不会跑到
   * 被盖住的侧栏按钮）；关闭时焦点还给打开前的元素。
   */

  let {
    open = $bindable(false),
  }: {
    open?: boolean;
  } = $props();

  const isMac = IS_MAC_DESKTOP;
  const narrow = $derived(narrowLayout.narrow);

  let query = $state('');
  let activeIndex = $state(0);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLElement | null>(null);

  // --- 搜索范围设置（对话 / 联系人六类；本机 UI 偏好存 localStorage） ------------
  let scope = $state<SearchScopeState>(loadSearchScope());
  let scopeOpen = $state(false);

  const CONVERSATION_SCOPE_OPTIONS: ReadonlyArray<{
    kind: ConversationScopeKind;
    labelKey: MessageKey;
  }> = [
    { kind: 'botConversation', labelKey: 'search.scopeBotConversation' },
    { kind: 'projectConversation', labelKey: 'search.scopeProjectConversation' },
    { kind: 'humanConversation', labelKey: 'search.scopeHumanConversation' },
    { kind: 'botPairConversation', labelKey: 'search.scopeBotPairConversation' },
  ];
  const CONTACT_SCOPE_OPTIONS: ReadonlyArray<{
    kind: 'botContact' | 'humanContact';
    labelKey: MessageKey;
  }> = [
    { kind: 'botContact', labelKey: 'search.scopeBotContact' },
    { kind: 'humanContact', labelKey: 'search.scopeHumanContact' },
  ];

  function toggleScope(kind: SearchScopeKind): void {
    scope = toggleSearchScope(scope, kind);
    saveSearchScope(scope);
  }

  /**
   * 点面板外部收起范围面板（搜索框与面板包在同一个 data-search-scope-root 容器里）。
   * 用冒泡 click 而不是 pointerdown：结果行按钮的 click 先派发并激活行，面板随后收起，
   * 不会在 pointerup 前把面板从文档流里抽掉导致首击落空。
   */
  function onScopeClick(event: MouseEvent): void {
    if (!scopeOpen) return;
    const target = event.target;
    if (target instanceof Element && target.closest('[data-search-scope-root]') !== null) return;
    scopeOpen = false;
  }

  /** 各远程检索按范围门控的门控表（范围关闭不发请求、不显示加载与错误）。 */
  const scopeGates = $derived(searchScopeGates(scope));
  const botPairsScopeOn = $derived(scopeGates.botPairs);
  const allScopesOff = $derived(allSearchScopesDisabled(scope));

  /** Esc 先收范围面板（捕获阶段拦截，避免同一按 Esc 关掉整个搜索弹框 / 浮动层）。 */
  function onScopeKeydownCapture(event: KeyboardEvent): void {
    if (!open || !scopeOpen || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    scopeOpen = false;
  }

  // --- 消息内容检索（防抖 + 竞态丢弃） -----------------------------------------
  type SourcedMessageHit = MessageSearchHit & { source: SourceId };
  let messageHits = $state<SourcedMessageHit[]>([]);
  let messageHitsQuery = $state('');
  let messageSearchPending = $state(false);
  const messageSearch = new MessageSearchController<SourcedMessageHit>({
    search: async (q, limit) => {
      // 本机 + 已连接团队来源（各自按会话主体过滤）；离线 / 旧服务端不支持该方法时跳过。
      const sources = connections
        .sources()
        .filter((source) => source === 'local' || connections.get(source).status === 'connected');
      const settled = await Promise.allSettled(
        sources.map(async (source) => {
          const result = (await connections.get(source).call('messages.search', {
            query: q,
            limit,
          })) as { hits: MessageSearchHit[] };
          // 隐藏消息是本地 UI 遮罩：命中的隐藏消息不展示，避免泄漏其片段。
          return result.hits
            .filter((hit) => !messageVisibility.isHidden(source, hit.conversationId, hit.messageId))
            .map((hit): SourcedMessageHit => ({ ...hit, source }));
        }),
      );
      return settled
        .flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
        .sort((left, right) => right.createdAt - left.createdAt)
        .slice(0, limit);
    },
    onResult: ({ query: doneQuery, hits }) => {
      messageHits = hits;
      messageHitsQuery = doneQuery;
    },
    onPendingChange: (pending) => {
      messageSearchPending = pending;
    },
  });

  // --- 真人对话（Connect IM）检索：成员 + 群聊名称 + 消息内容 --------------------
  let connectUsers = $state<ImUserSummary[]>([]);
  let connectUsersQuery = $state('');
  let connectSearchPending = $state(false);
  const connectUserSearch = new ConnectUserSearchController({
    search: async (q) => {
      if (connectIm.status !== 'ready' || !connectIm.searchUsersAvailable) return [];
      try {
        return (await connectIm.searchUsers(q)).items;
      } catch {
        return [];
      }
    },
    onResult: ({ query: doneQuery, users }) => {
      connectUsers = users;
      connectUsersQuery = doneQuery;
    },
    onPendingChange: (pending) => {
      connectSearchPending = pending;
    },
  });

  // 真人消息内容搜索（服务端 searchImMessages）：防抖 + 代次丢弃，超长 / 限流给可读提示。
  let connectMessageHits = $state<ImMessageSearchHit[]>([]);
  let connectMessageQuery = $state('');
  let connectMessageError = $state<ConnectMessageSearchError | null>(null);
  let connectMessageSearchPending = $state(false);
  const connectMessageSearch = new ConnectMessageSearchController({
    // 未登录 / 未就绪静默为空（不误报重启）；仅旧 preload 缺 searchImMessages 时提示重启。
    // 门控在每次请求时读取当前 Connect 状态（见 connectMessageSearchRequest）。
    search: connectMessageSearchRequest(() => ({
      status: connectIm.status,
      searchMessagesAvailable: connectIm.searchMessagesAvailable,
      searchMessages: (q, limit) => connectIm.searchMessages(q, { limit }),
    })),
    onResult: (result) => {
      connectMessageHits = result.hits;
      connectMessageQuery = result.query;
      connectMessageError = result.error;
    },
    onPendingChange: (pending) => {
      connectMessageSearchPending = pending;
    },
  });

  // --- 设置条目 ---------------------------------------------------------------

  interface SettingsTarget {
    id: string;
    icon: LucideIcon;
    label: string;
    /** 行副标题：顶级分组为「设置」，分区/子项为「设置 · 父分组」。 */
    subtitle: string;
    /** 中文之外的匹配词（英文别名，小写）。 */
    keywords: string;
    section: SettingsSectionId;
    /** 分组内锚点（[data-settings-anchor]），打开后滚动定位。 */
    anchor?: string;
    /** 直接生效的动作（外观切换）；存在时不跳设置弹框。 */
    apply?: () => void;
  }

  function applyTheme(mode: 'system' | 'light' | 'dark', label: string): void {
    userPrefersMode.current = mode;
    toast.success(t('search.themeApplied', { mode: label }));
  }

  /**
   * 搜索候选的设置条目（静态清单 + 语言响应）：团队端点（T5）按
   * `team.bootstrap.surfaces.hidden` 过滤——被拒分区不再从搜索可达（侧栏导航
   * 已隐藏的入口，搜索是它的旁路；统一经 isTeamHidden 判定，任务书步骤 2.1）。
   * 非团队上下文集合为空，清单与现状逐项一致。
   */
  const settingsTargets = $derived.by<SettingsTarget[]>(() => {
    const parent = t('search.settingsEntry');
    const appearance = `${parent} · ${t('settings.appearanceSection')}`;
    // 「KepCup Connect」是桌面端点专属顶层分区（platform.connectAccount 可用时）：
    // web / 未暴露该能力时不进搜索候选。
    const connectTarget: SettingsTarget[] =
      getConnectAccountApi() !== null
        ? [
            {
              id: 'nav-connect',
              icon: Cable,
              label: t('settings.navConnect'),
              subtitle: parent,
              keywords: 'kepcup connect account plugins',
              section: 'connect',
            },
          ]
        : [];
    const all: SettingsTarget[] = [
      {
        id: 'settings',
        icon: Settings2,
        label: t('menu.settings'),
        subtitle: parent,
        keywords: 'settings',
        section: 'general',
      },
      {
        id: 'nav-general',
        icon: Settings2,
        label: t('settings.navGeneral'),
        subtitle: parent,
        keywords: 'general',
        section: 'general',
      },
      {
        id: 'appearance',
        icon: Palette,
        label: t('settings.appearanceSection'),
        subtitle: `${parent} · ${t('settings.navGeneral')}`,
        keywords: 'appearance theme',
        section: 'general',
        anchor: 'appearance',
      },
      {
        id: 'nav-models',
        icon: Cpu,
        label: t('settings.navModels'),
        subtitle: parent,
        keywords: 'models model',
        section: 'models',
      },
      {
        id: 'default-models',
        icon: Cpu,
        label: t('settings.modelsSection'),
        subtitle: `${parent} · ${t('settings.navModels')}`,
        keywords: 'default model',
        section: 'models',
        anchor: 'default-models',
      },
      {
        id: 'embedding',
        icon: Database,
        label: t('settings.embeddingSection'),
        subtitle: `${parent} · ${t('settings.navModels')}`,
        keywords: 'embedding vector',
        section: 'models',
        anchor: 'embedding',
      },
      {
        id: 'nav-contacts',
        icon: BookUser,
        label: t('settings.navContacts'),
        subtitle: parent,
        keywords: 'contacts bots',
        section: 'contacts',
      },
      {
        id: 'nav-sandbox',
        icon: Box,
        label: t('settings.sandboxSection'),
        subtitle: `${parent} · ${t('settings.navEnvironment')}`,
        keywords: 'sandbox',
        section: 'environment',
        anchor: 'sandbox',
      },
      {
        id: 'nav-remote',
        icon: Smartphone,
        label: t('settings.navRemote'),
        subtitle: parent,
        keywords: 'remote control phone 远程遥控 远程控制',
        section: 'remote',
      },
      {
        id: 'theme-auto',
        icon: SunMoon,
        label: t('search.themeAuto'),
        subtitle: appearance,
        keywords: 'system auto theme',
        section: 'general',
        apply: () => applyTheme('system', t('search.themeAuto')),
      },
      {
        id: 'theme-light',
        icon: Sun,
        label: t('search.themeLight'),
        subtitle: appearance,
        keywords: 'light theme',
        section: 'general',
        apply: () => applyTheme('light', t('search.themeLight')),
      },
      {
        id: 'theme-dark',
        icon: Moon,
        label: t('search.themeDark'),
        subtitle: appearance,
        keywords: 'dark theme',
        section: 'general',
        apply: () => applyTheme('dark', t('search.themeDark')),
      },
      {
        id: 'nav-taint-guard',
        icon: ShieldCheck,
        label: t('settings.taintGuard'),
        subtitle: `${parent} · ${t('settings.navGeneral')}`,
        keywords: 'taint guard 污点',
        section: 'general',
        anchor: 'general-taint-guard',
      },
      {
        id: 'nav-allowlist',
        icon: ShieldCheck,
        label: t('allowlist.settingsSection'),
        subtitle: `${parent} · ${t('settings.navEnvironment')}`,
        keywords: 'allowlist',
        section: 'environment',
        anchor: 'allowlist',
      },
      {
        id: 'nav-environment',
        icon: Monitor,
        label: t('settings.navEnvironment'),
        subtitle: parent,
        keywords: 'environment',
        section: 'environment',
      },
      {
        id: 'profile',
        icon: UserRound,
        label: t('settings.profileSection'),
        subtitle: parent,
        keywords: 'profile',
        section: 'profile',
      },
      ...connectTarget,
      {
        id: 'nav-usage',
        icon: BarChart3,
        label: t('settings.navUsage'),
        subtitle: parent,
        keywords: 'usage',
        section: 'usage',
      },
      {
        id: 'nav-storage',
        icon: HardDrive,
        label: t('settings.navStorage'),
        subtitle: parent,
        keywords: 'storage cleanup disk',
        section: 'storage',
      },
      {
        id: 'nav-diagnostics',
        icon: Activity,
        label: t('settings.navDiagnostics'),
        subtitle: parent,
        keywords: 'diagnostics logs',
        section: 'diagnostics',
      },
      {
        id: 'nav-about',
        icon: Info,
        label: t('settings.navAbout'),
        subtitle: parent,
        keywords: 'about version 关于',
        section: 'about',
      },
    ];
    return all.filter((target) => !isTeamHidden(target.section));
  });

  /** 高频设置（产品钦定的 8 条，顺序固定；见 search-rows.ts）。 */
  const quickSettingsIds = QUICK_SETTING_IDS;

  const quickSettings = $derived(
    uniqueStrings(quickSettingsIds)
      .map((id) => settingsTargets.find((target) => target.id === id))
      .filter((target) => target !== undefined),
  );

  // --- 结果行 -----------------------------------------------------------------

  type Row =
    | { kind: 'bot'; key: string; bot: Bot; source: SourceId }
    | {
        kind: 'conversation';
        key: string;
        conversation: ConversationView;
        source: SourceId;
        title: string;
        pending: boolean;
        preview: string;
      }
    | { kind: 'bot-pair'; key: string; conversation: Conversation; title: string; preview: string }
    | { kind: 'message'; key: string; hit: SourcedMessageHit }
    | { kind: 'connect-member'; key: string; member: ConnectMemberHit }
    | { kind: 'connect-group'; key: string; group: ConnectGroupHit }
    | { kind: 'connect-message'; key: string; hit: ImMessageSearchHit }
    | {
        kind: 'team-member';
        key: string;
        source: SourceId;
        member: TeamMember;
        name: string;
        avatar: string | null;
      }
    | { kind: 'settings'; key: string; target: SettingsTarget };

  interface SearchGroup {
    key: string;
    heading: string;
    rows: Row[];
  }

  const BOT_CAP = 6;
  const CONVERSATION_CAP = 6;
  const SETTINGS_CAP = 10;
  const QUICK_BOT_CAP = 8;

  function conversationTitle(conversation: ConversationView): string {
    // dm（T5）：对端成员名（自我会话「我」），解析与侧栏同源；非团队上下文无 dm。
    if (conversation.type === 'dm') {
      return teamContext.dmPeerView(conversation.peerPrincipalIds).title;
    }
    return conversation.type === 'project'
      ? (conversation.title ?? conversation.id)
      : (conversation.bot?.name ?? conversation.directBotId ?? conversation.id);
  }

  /** dm 名字未结算：搜索结果同样不上屏主体 id（与左栏 / 会话头一致）。 */
  function conversationTitlePending(conversation: ConversationView): boolean {
    return (
      conversation.type === 'dm' && teamContext.dmPeerView(conversation.peerPrincipalIds).pending
    );
  }

  function conversationPreview(conversation: ConversationView): string {
    if (messageVisibility.previewHidden('local', conversation.id, conversation.lastPreviewSeq)) {
      return t('messages.hidden');
    }
    return safeConversationPreview({
      preview: chat.lastMessageText[conversation.id] ?? '',
      summary: conversation.summary ?? '',
      hasHiddenMessages: messageVisibility.hasHiddenMessages('local', conversation.id),
    });
  }

  function conversationTypeLabel(type: MessageSearchHit['conversationType']): string {
    switch (type) {
      case 'direct':
        return t('search.typeDirect');
      case 'project':
        return t('search.typeProject');
      case 'dm':
        return t('search.typeDm');
      case 'bot_direct':
        return t('search.typeBotDirect');
      default:
        return t('search.typeConversation');
    }
  }

  /** 所属对话展示名：优先取服务端解析的标题，其次对应来源的会话列表，最后退到类型名。 */
  function messageConversationTitle(hit: SourcedMessageHit): string {
    if (hit.conversationTitle !== null && hit.conversationTitle.length > 0) {
      return hit.conversationTitle;
    }
    const hash = serverHashOf(hit.source);
    const conversation =
      hash === null
        ? chat.conversations.find((item) => item.id === hit.conversationId)
        : chat.team.sliceOf(hash)?.conversations.find((item) => item.id === hit.conversationId);
    if (conversation !== undefined) return conversationTitle(conversation);
    return conversationTypeLabel(hit.conversationType);
  }

  function messageSenderLabel(hit: MessageSearchHit): string {
    if (hit.senderName !== null && hit.senderName.length > 0) return hit.senderName;
    if (hit.senderType === 'user') return t('search.senderUser');
    if (hit.senderType === 'bot') return hit.senderBotId ?? t('search.senderSystem');
    return t('search.senderSystem');
  }

  // --- 跨端数据源（不区分本机 / team-server / Connect） --------------------------
  interface SourcedBot {
    source: SourceId;
    bot: Bot;
  }

  interface SourcedTeamConversation {
    source: SourceId;
    serverHash: string;
    conversation: ConversationView;
  }

  interface SourcedTeamContact {
    source: SourceId;
    serverHash: string;
    member: TeamMember;
  }

  /** 所有端的数字员工：本机名册 + 已融合的 team-server 切片名册。 */
  const allBots = $derived.by<SourcedBot[]>(() => {
    const out: SourcedBot[] = contacts.bots.map((bot) => ({ source: 'local' as SourceId, bot }));
    for (const slice of Object.values(contacts.teamSources)) {
      if (!slice.connected) continue;
      const source = teamSourceId(slice.serverHash);
      for (const bot of slice.bots) out.push({ source, bot });
    }
    return out;
  });

  /** team-server 会话（各已连接来源切片）。 */
  const teamConversations = $derived.by<SourcedTeamConversation[]>(() => {
    const out: SourcedTeamConversation[] = [];
    for (const [serverHash, slice] of Object.entries(chat.team.slices)) {
      const source = teamSourceId(serverHash);
      for (const conversation of slice.conversations) {
        out.push({ source, serverHash, conversation });
      }
    }
    return out;
  });

  /** team-server 真人联系人（各来源好友切片）。 */
  const teamContacts = $derived.by<SourcedTeamContact[]>(() => {
    const out: SourcedTeamContact[] = [];
    for (const [key, slice] of Object.entries(friends.slices)) {
      if (!slice.connected) continue;
      const source = key === 'local' ? ('local' as SourceId) : teamSourceId(key);
      for (const member of slice.friends) out.push({ source, serverHash: key, member });
    }
    return out;
  });

  function teamConversationTitle(
    source: SourceId,
    conversation: ConversationView,
  ): { title: string; pending: boolean } {
    if (conversation.type === 'dm') {
      const view = contacts.dmPeerViewOf(source, conversation.peerPrincipalIds);
      return { title: view.title, pending: view.pending };
    }
    if (conversation.type === 'project') {
      return { title: conversation.title ?? conversation.id, pending: false };
    }
    return {
      title: conversation.bot?.name ?? conversation.directBotId ?? conversation.id,
      pending: false,
    };
  }

  function teamConversationPreview(
    source: SourceId,
    serverHash: string,
    conversation: ConversationView,
  ): string {
    if (messageVisibility.previewHidden(source, conversation.id, conversation.lastPreviewSeq)) {
      return t('messages.hidden');
    }
    return safeConversationPreview({
      preview: chat.team.slices[serverHash]?.lastMessageText[conversation.id] ?? '',
      summary: conversation.summary ?? '',
      hasHiddenMessages: messageVisibility.hasHiddenMessages(source, conversation.id),
    });
  }

  function botNameOf(botId: string): string {
    const bot = contacts.bots.find((item) => item.id === botId);
    return bot?.name || botId;
  }

  function pairTitle(conversation: Conversation): string {
    const ids = pairParticipantIds(conversation);
    if (ids === null) return conversation.id;
    return `${botNameOf(ids[0])} ⇄ ${botNameOf(ids[1])}`;
  }

  function pairPreview(conversation: Conversation): string {
    const raw = conversation.lastMessageText ?? '';
    if (raw.length === 0) return '';
    return parseConversationPreview(stripMarkdown(raw)).text;
  }

  const quickBotRows = $derived(
    scopeAllowsRow(scope, { kind: 'bot' })
      ? dedupeRowsByKey(
          allBots.slice(0, QUICK_BOT_CAP).map(({ source, bot }): Row => ({
            kind: 'bot',
            key: source === 'local' ? `bot-${bot.id}` : `bot-${source}-${bot.id}`,
            bot,
            source,
          })),
        )
      : [],
  );

  const quickSettingRows = $derived(
    dedupeRowsByKey(
      quickSettings.map((target): Row => ({
        kind: 'settings',
        key: `settings-${target.id}`,
        target,
      })),
    ),
  );

  /** 当前查询对应的消息命中（旧查询的命中在输入变化后立即隐藏，不拿旧片段配新词高亮）。 */
  const currentMessageHits = $derived(messageHitsQuery === query.trim() ? messageHits : []);

  /** 当前查询对应的真人用户远程命中（旧查询结果立即隐藏）。 */
  const currentConnectUsers = $derived(connectUsersQuery === query.trim() ? connectUsers : []);

  /** 当前查询对应的真人消息命中（旧查询结果立即隐藏，不拿旧片段配新词高亮）。 */
  const currentConnectMessageHits = $derived(
    connectMessageQuery === query.trim() ? connectMessageHits : [],
  );
  const currentConnectMessageError = $derived(
    connectMessageQuery === query.trim() ? connectMessageError : null,
  );
  const connectMessageErrorText = $derived.by(() => {
    // 对应范围关闭时不展示错误条（被关闭范围的限流 / 失败不应暴露到界面上）。
    if (!scopeGates.connectMessages) return '';
    switch (currentConnectMessageError) {
      case 'too-long':
        return t('search.connectMessageTooLong');
      case 'rate-limited':
        return t('connectIm.errRateLimited');
      case 'unavailable':
        return t('connectIm.featureUnavailableRestart');
      case 'failed':
        return t('search.connectMessageFailed');
      default:
        return '';
    }
  });

  /**
   * 真人消息命中的会话展示名：本地 1:1 会话能解析出对端（备注名优先，其次对端名）时
   * 优先本地；否则服务端 conversationTitle 优先，空串回退本地会话标题 / 类型名
   * （成员表未加载时不拿 directFallback 覆盖服务端真实标题）。
   */
  function connectMessageTitle(hit: ImMessageSearchHit): string {
    const local = connectIm.conversations.find(
      (conversation) => conversation.conversationId === hit.conversationId,
    );
    const members = connectIm.membersByConversation[hit.conversationId] ?? [];
    const localTitle =
      local === undefined
        ? ''
        : connectConversationTitle(
            local,
            members,
            connectIm.selfUserId,
            connectIm.account?.displayName ?? null,
            connectContacts.contacts,
          );
    if (local?.type === 'direct') {
      const peer = directPeerOf(local, members, connectIm.selfUserId);
      if (peer !== null) {
        return contactDisplayNameForUser(
          connectContacts.contacts,
          peer.userId,
          peer.displayName?.trim() || peer.userId.slice(0, 8),
          connectIm.selfUserId,
        );
      }
    }
    return connectMessageHitTitle(hit, localTitle);
  }

  function connectMessageTypeLabel(type: string): string {
    switch (type) {
      case 'direct':
        return t('search.typeDirect');
      case 'group':
        return t('search.connectGroupKind');
      case 'official':
        return t('search.connectTypeOfficial');
      case 'self':
        return t('search.connectTypeSelf');
      default:
        return t('search.typeConversation');
    }
  }

  function connectMessageSenderLabel(hit: ImMessageSearchHit): string {
    const remark = contactRemarkNameForUser(
      connectContacts.contacts,
      hit.senderUserId,
      connectIm.selfUserId,
    );
    if (remark !== null) return remark;
    const name = hit.senderDisplayName?.trim() ?? '';
    if (name !== '') return name;
    return hit.senderUserId === null ? '' : t('search.senderUser');
  }

  function connectMessageTime(hit: ImMessageSearchHit): string {
    const at = Date.parse(hit.createdAt);
    if (Number.isNaN(at)) return '';
    return formatSearchHitTime(at, Date.now(), i18n.locale);
  }

  /** 点击真人消息命中：打开 Connect 视图并定位到该会话的该条消息（高亮 / 找不到提示）。 */
  async function activateConnectMessage(hit: ImMessageSearchHit): Promise<void> {
    try {
      shell.openConnectIm();
      const result = await connectIm.jumpToMessage(hit.conversationId, hit.messageId, hit.seq);
      if (result === 'not-found') toast.error(t('search.connectMessageJumpFailed'));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('search.connectMessageJumpFailed'));
    }
  }

  /** 真人对话（Connect IM）本地匹配：成员（含自己）+ 群聊名称。 */
  const connectLocalMatches = $derived.by(() => {
    const q = query.trim();
    if (q.length === 0 || connectIm.status !== 'ready') return { members: [], groups: [] };
    return matchConnectLocals({
      conversations: connectIm.conversations,
      membersByConversation: connectIm.membersByConversation,
      selfUserId: connectIm.selfUserId,
      selfDisplayName: connectIm.account?.displayName ?? null,
      selfAvatarUrl: connectIm.account?.avatarUrl ?? null,
      contacts: connectContacts.contacts,
      query: q,
    });
  });

  /**
   * 有查询：按 员工 → 对话（本机 + team-server + 数字员工间）→ 消息 → 真人对话 → 设置 分组，
   * 空组不展示。各组的行都按搜索范围（scope）过滤：只按语义类型归类，不区分本机 /
   * team-server / Connect 端。
   */
  const searchGroups = $derived.by<SearchGroup[]>(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return [];
    const matches = (texts: string[]): boolean =>
      texts.some((text) => text.toLowerCase().includes(q));

    // 数字员工（本机 + team-server；受「联系人 · 数字员工」范围控制）。
    const bots = scopeAllowsRow(scope, { kind: 'bot' })
      ? allBots
          .filter((entry) => matches([entry.bot.name, entry.bot.bio, entry.bot.id]))
          .slice(0, BOT_CAP)
      : [];
    const botKeys = new Set(bots.map((entry) => `${entry.source}:${entry.bot.id}`));

    // 对话（本机 + team-server）：按会话类型归入四个对话范围，与来源端无关。
    const conversationRows: Row[] = [];
    for (const conversation of chat.conversations) {
      if (!scopeAllowsRow(scope, { kind: 'conversation', conversationType: conversation.type })) {
        continue;
      }
      // 已作为「数字员工」联系人命中的直聊不重复出对话行（与既有去重一致）。
      if (
        conversation.type !== 'project' &&
        conversation.directBotId != null &&
        botKeys.has(`local:${conversation.directBotId}`)
      ) {
        continue;
      }
      const title = conversationTitle(conversation);
      const preview = conversationPreview(conversation);
      if (
        !matchesConversationSearch(
          {
            title,
            summary: conversation.summary ?? '',
            preview,
            hasHiddenMessages: messageVisibility.hasHiddenMessages('local', conversation.id),
          },
          q,
        )
      ) {
        continue;
      }
      conversationRows.push({
        kind: 'conversation',
        key: `conversation-${conversation.id}`,
        conversation,
        source: 'local',
        title,
        pending: conversationTitlePending(conversation),
        preview,
      });
    }
    for (const entry of teamConversations) {
      const { source, serverHash, conversation } = entry;
      if (!scopeAllowsRow(scope, { kind: 'conversation', conversationType: conversation.type })) {
        continue;
      }
      if (
        conversation.type !== 'project' &&
        conversation.directBotId != null &&
        botKeys.has(`${source}:${conversation.directBotId}`)
      ) {
        continue;
      }
      const titleInfo = teamConversationTitle(source, conversation);
      const preview = teamConversationPreview(source, serverHash, conversation);
      if (
        !matchesConversationSearch(
          {
            title: titleInfo.title,
            summary: conversation.summary ?? '',
            preview,
            hasHiddenMessages: messageVisibility.hasHiddenMessages(source, conversation.id),
          },
          q,
        )
      ) {
        continue;
      }
      conversationRows.push({
        kind: 'conversation',
        key: `conversation-${source}-${conversation.id}`,
        conversation,
        source,
        title: titleInfo.title,
        pending: titleInfo.pending,
        preview,
      });
    }
    conversationRows.sort((left, right) => {
      if (left.kind !== 'conversation' || right.kind !== 'conversation') return 0;
      const at = (row: Row): number => {
        if (row.kind !== 'conversation') return 0;
        return row.conversation.lastMessageAt ?? row.conversation.createdAt ?? 0;
      };
      return at(right) - at(left);
    });
    const conversations = conversationRows.slice(0, CONVERSATION_CAP);

    // 数字员工间的对话（bot_direct 配对会话；本机数据源）。
    const pairRows: Row[] = scopeAllowsRow(scope, { kind: 'bot-pair' })
      ? botPairs.pairs
          .map((item) => ({
            item,
            title: pairTitle(item.conversation),
            preview: pairPreview(item.conversation),
          }))
          .filter(({ item, title, preview }) =>
            matches([title, preview, item.conversation.summary ?? '', item.conversation.id]),
          )
          .slice(0, CONVERSATION_CAP)
          .map(({ item, title, preview }): Row => ({
            kind: 'bot-pair',
            key: `bot-pair-${item.conversation.id}`,
            conversation: item.conversation,
            title,
            preview,
          }))
      : [];

    // 消息内容命中（本机 + team-server）：按所属会话类型归入对话范围。
    const messages = scopeGates.messages
      ? currentMessageHits
          .filter((hit) =>
            scopeAllowsRow(scope, {
              kind: 'conversation',
              conversationType: hit.conversationType,
            }),
          )
          .slice(0, MESSAGE_SEARCH_RESULT_CAP)
          .map((hit): Row => ({
            kind: 'message',
            key: `message-${hit.source}-${hit.conversationId}-${hit.messageId}`,
            hit,
          }))
      : [];

    // 真人（Connect 端）。
    const connectDirectByUser = buildDirectConversationMap(
      connectIm.conversations,
      connectIm.membersByConversation,
      connectIm.selfUserId,
    );
    const connectMembers = scopeAllowsRow(scope, { kind: 'connect-member' })
      ? mergeConnectUserHits(
          connectLocalMatches.members,
          currentConnectUsers,
          connectDirectByUser,
          connectContacts.contacts,
          connectIm.selfUserId,
        ).slice(0, CONNECT_MEMBER_CAP)
      : [];
    const connectGroups = scopeAllowsRow(scope, {
      kind: 'connect-conversation',
      conversationType: 'group',
    })
      ? connectLocalMatches.groups.slice(0, CONNECT_GROUP_CAP)
      : [];
    const connectMessages = currentConnectMessageHits
      .filter((hit) =>
        scopeAllowsRow(scope, {
          kind: 'connect-conversation',
          conversationType: hit.conversationType,
        }),
      )
      .slice(0, CONNECT_MESSAGE_SEARCH_CAP)
      .map((hit): Row => ({
        kind: 'connect-message',
        key: `connect-message-${hit.conversationId}-${hit.messageId}`,
        hit,
      }));
    // team-server 真人联系人（好友切片；受「联系人 · 真人联系人」范围控制）。
    const teamMembers = scopeAllowsRow(scope, { kind: 'team-member' })
      ? teamContacts
          .map((entry) => {
            const alias = memberProfiles.aliasOf(entry.source, entry.member.id);
            return {
              ...entry,
              name: alias ?? entry.member.displayName,
              avatar: memberProfiles.avatarOf(
                entry.source,
                entry.member.id,
                entry.member.avatar ?? null,
              ),
            };
          })
          .filter((entry) => matches([entry.name, entry.member.displayName, entry.member.id]))
          .slice(0, CONNECT_MEMBER_CAP)
      : [];

    const settings = settingsTargets
      .filter((target) => matches([target.label, target.keywords]))
      .slice(0, SETTINGS_CAP);

    const groups: SearchGroup[] = [];
    if (bots.length > 0) {
      groups.push({
        key: 'bots',
        heading: t('search.groupBots'),
        rows: bots.map(({ source, bot }): Row => ({
          kind: 'bot',
          key: source === 'local' ? `bot-${bot.id}` : `bot-${source}-${bot.id}`,
          bot,
          source,
        })),
      });
    }
    if (conversations.length > 0) {
      groups.push({
        key: 'conversations',
        heading: t('search.groupConversations'),
        rows: conversations,
      });
    }
    if (pairRows.length > 0) {
      groups.push({
        key: 'botPairs',
        heading: t('search.groupBotPairs'),
        rows: pairRows,
      });
    }
    if (messages.length > 0) {
      groups.push({ key: 'messages', heading: t('search.groupMessages'), rows: messages });
    }
    if (
      connectMembers.length > 0 ||
      teamMembers.length > 0 ||
      connectGroups.length > 0 ||
      connectMessages.length > 0
    ) {
      groups.push({
        key: 'connect',
        heading: t('search.groupConnect'),
        rows: [
          ...connectMembers.map((member): Row => ({
            kind: 'connect-member',
            key: `connect-member-${member.userId}`,
            member,
          })),
          ...teamMembers.map((entry): Row => ({
            kind: 'team-member',
            key: `team-member-${entry.serverHash}-${entry.member.id}`,
            source: entry.source,
            member: entry.member,
            name: entry.name,
            avatar: entry.avatar,
          })),
          ...connectGroups.map((group): Row => ({
            kind: 'connect-group',
            key: `connect-group-${group.conversationId}`,
            group,
          })),
          ...connectMessages,
        ],
      });
    }
    if (settings.length > 0) {
      groups.push({
        key: 'settings',
        heading: t('search.groupSettings'),
        rows: settings.map((target): Row => ({
          kind: 'settings',
          key: `settings-${target.id}`,
          target,
        })),
      });
    }
    return groups.map((group) => ({ ...group, rows: dedupeRowsByKey(group.rows) }));
  });

  const searchRows = $derived(searchGroups.flatMap((group) => group.rows));

  /** 键盘/⌘N 定位的可激活行：搜索态是分组展开后的平铺结果，快捷态是两组入口串联。 */
  const rows = $derived(
    query.trim().length > 0 ? searchRows : [...quickBotRows, ...quickSettingRows],
  );

  const isSearching = $derived(query.trim().length > 0);

  /** 任一启用范围的在途检索（关闭范围的在途请求不显示「搜索中」）。 */
  const searchPending = $derived(
    anyScopedSearchPending(scope, {
      messages: messageSearchPending,
      connectUsers: connectSearchPending,
      connectMessages: connectMessageSearchPending,
    }),
  );

  // 查询变化：高亮回到第一条；消息内容检索按防抖发起（空查询 / 范围关闭立即清空）。
  $effect(() => {
    void query;
    activeIndex = 0;
  });
  // 范围变化：过滤后的结果集改变，高亮回到第一条（避免索引越界后无高亮且 Enter 无效）。
  $effect(() => {
    void scope;
    activeIndex = 0;
  });
  $effect(() => {
    // 对话范围全关时不发 messages.search（空串让控制器清空旧命中并取消在途）。
    messageSearch.update(scopedMessagesQuery(scope, query));
  });
  $effect(() => () => messageSearch.dispose());
  $effect(() => {
    // 「真人联系人」范围关闭时不发 searchImUsers。
    connectUserSearch.update(scopedConnectUserQuery(scope, query));
  });
  $effect(() => () => connectUserSearch.dispose());
  $effect(() => {
    // Connect 状态变化（如 idle / loading / 未登录 → ready）时重跑当前查询：弹框已开且
    // 已有 query 时无需再改输入即可出真人消息命中；update 自带防抖与代次丢弃旧响应。
    // 「与真人的对话」与「与数字员工的对话」均关闭时不发 searchImMessages。
    void connectIm.status;
    connectMessageSearch.update(scopedConnectMessageQuery(scope, query));
  });
  $effect(() => () => connectMessageSearch.dispose());
  $effect(() => {
    // 「数字员工间的对话」即使未在左栏显示（showBotPairs 关闭）也拉一次，搜索才能搜到；
    // 该范围关闭时不拉（弹框打开后开启该范围时再拉）。
    if (!open || !botPairsScopeOn) return;
    void botPairs.refresh(true);
  });
  $effect(() => {
    if (!open) return;
    query = '';
    activeIndex = 0;
    scopeOpen = false;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => inputEl?.focus());
    return () => {
      // 窄屏全屏层没有 bits-ui 的焦点归还：关闭时把焦点还给打开前的元素。
      if (!narrow) return;
      void tick().then(() => {
        if (opener?.isConnected) opener.focus();
      });
    };
  });

  // 窄屏全屏层的 Esc（宽屏弹框由 bits-ui 处理）。输入框自带焦点，Esc 直接关层。
  $effect(() => {
    if (!open || !narrow) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.page,
      onEscape: () => {
        open = false;
      },
    });
  });

  /** 打开真人成员命中：自己 → 自我会话；已有 1:1 → 直接打开；否则幂等建聊后打开。 */
  async function activateConnectMember(member: ConnectMemberHit): Promise<void> {
    try {
      if (member.isSelf) {
        if (!connectIm.selfConversationAvailable) {
          toast.error(t('connectIm.featureUnavailableRestart'));
          return;
        }
        const id = await connectIm.openSelfConversation();
        shell.openConnectIm(id);
        return;
      }
      if (member.conversationId !== null) {
        shell.openConnectIm(member.conversationId);
        return;
      }
      const id = await connectIm.createDirect(member.userId);
      shell.openConnectIm(id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('common.actionFailed'));
    }
  }

  /** 打开 team-server 真人联系人：web 团队端点（local）走 contacts.openDm，桌面切片走该来源连接。 */
  async function activateTeamMember(source: SourceId, memberId: string): Promise<void> {
    try {
      if (source === 'local') {
        const conversationId = await contacts.openDm(memberId);
        if (conversationId !== null) await chat.select(conversationId);
        else toast.error(t('team.rosterOpenFailed'));
        return;
      }
      const ok = await openTeamMemberChat(source, memberId);
      if (!ok) toast.error(t('team.rosterOpenFailed'));
    } catch (error) {
      // local 的 openDm 直接 await RPC（无内部捕获）：失败给可读提示，不留未处理拒绝。
      toast.error(error instanceof Error ? error.message : t('team.rosterOpenFailed'));
    }
  }

  function activate(row: Row): void {
    open = false;
    query = '';
    if (row.kind === 'bot') {
      if (row.source === 'local') {
        void chat.openDirect(row.bot.id);
        return;
      }
      // team-server Bot：走该来源连接开直聊（失败 toast，不伪造会话）。
      void openTeamBotChat(row.source, row.bot.id).then((ok) => {
        if (!ok) toast.error(t('team.rosterOpenFailed'));
      });
      return;
    }
    if (row.kind === 'conversation') {
      if (row.source === 'local') void chat.select(row.conversation.id);
      else void chat.select({ source: row.source, id: row.conversation.id });
      return;
    }
    if (row.kind === 'bot-pair') {
      delegations.closeDetail();
      shell.showChats();
      botPairs.open(row.conversation.id);
      return;
    }
    if (row.kind === 'team-member') {
      void activateTeamMember(row.source, row.member.id);
      return;
    }
    if (row.kind === 'connect-member') {
      void activateConnectMember(row.member);
      return;
    }
    if (row.kind === 'connect-group') {
      shell.openConnectIm(row.group.conversationId);
      return;
    }
    if (row.kind === 'connect-message') {
      void activateConnectMessage(row.hit);
      return;
    }
    if (row.kind === 'message') {
      void jumpToSearchHit(row.hit, (conversationId, messageId, options) =>
        chat.jumpToMessageResult(conversationId, messageId, {
          ...options,
          source: row.hit.source,
        }),
      ).then((result) => {
        // 'stale'：被更新的跳转 / 切换会话取代，不误报失败。
        if (result === 'not-found') toast.error(t('search.messageJumpFailed'));
      });
      return;
    }
    if (row.target.apply) {
      row.target.apply();
      return;
    }
    shell.openSettings(row.target.section, row.target.anchor);
  }

  // 网格布局下 ↑↓ 仍按 rows 线性步进（与 ⌘1–9 的 reading order 一一对应），
  // 不按网格几何换列——有意取舍，避免两套定位口径。
  function moveActive(delta: number): void {
    if (rows.length === 0) return;
    activeIndex = (clampActiveIndex(activeIndex, rows.length) + delta + rows.length) % rows.length;
    void tick().then(() => {
      listEl?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
    });
  }

  function shortcutHint(index: number): string {
    return `${isMac ? '⌘' : 'Ctrl+'}${index + 1}`;
  }

  function onWindowKeydown(event: KeyboardEvent): void {
    if (!open || event.isComposing) return;
    // 焦点在范围面板的复选框上时，Enter / 空格只交给复选框自身，不触发结果行。
    if (event.target instanceof HTMLInputElement && event.target.type === 'checkbox') return;
    if ((event.metaKey || event.ctrlKey) && event.key >= '1' && event.key <= '9') {
      const row = rows[Number(event.key) - 1];
      if (row) {
        event.preventDefault();
        activate(row);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === 'Enter') {
      const row = rows[clampActiveIndex(activeIndex, rows.length)];
      if (row) {
        event.preventDefault();
        activate(row);
      }
    }
  }
</script>

<svelte:window onkeydown={onWindowKeydown} onclick={onScopeClick} />
<svelte:document onkeydowncapture={onScopeKeydownCapture} />

<!-- 结果区（宽窄两形态共用）：空态 / 搜索平铺 / 快捷入口两组。 -->
{#snippet rowsList()}
  {#snippet rowButton(row: Row, index: number)}
    <button
      type="button"
      class="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors
        {activeIndex === index ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50'}"
      data-active={activeIndex === index}
      onclick={() => activate(row)}
      onmousemove={() => (activeIndex = index)}
      data-testid={`global-search-item-${row.key}`}
    >
      {#if row.kind === 'bot'}
        <BotAvatar
          botId={row.bot.id}
          name={row.bot.name}
          avatar={row.bot.avatar}
          accentColor={row.bot.accentColor ?? null}
          mask={row.bot.avatarMask}
          padding={row.bot.avatarPadding}
          class="size-10"
          fallbackClass="text-base"
        />
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate text-sm font-medium">{row.bot.name}</span>
          {#if row.bot.bio.length > 0}
            <span class="truncate text-xs text-muted-foreground">{row.bot.bio}</span>
          {/if}
        </span>
      {:else if row.kind === 'conversation'}
        {#if row.conversation.type === 'dm'}
          <!-- dm：对端成员头像 + 状态点；自我会话显示自己的显示名（2026-11）。
               text-base 与 Bot 条目首字母同规格。本机走 teamContext，team-server 走来源切片。 -->
          {@const peer =
            row.source === 'local'
              ? teamContext.dmPeerView(row.conversation.peerPrincipalIds)
              : contacts.dmPeerViewOf(row.source, row.conversation.peerPrincipalIds)}
          <MemberAvatar
            name={peer.pending ? '' : peer.title}
            avatar={peer.avatar}
            state={peer.state}
            class="size-10 text-base"
          />
        {:else if row.conversation.type === 'project'}
          <Avatar.Root class="size-10">
            <Avatar.Fallback class="bg-emerald-600 text-primary-foreground">
              <Users class="size-5" aria-hidden="true" />
            </Avatar.Fallback>
          </Avatar.Root>
        {:else}
          <BotAvatar
            botId={row.conversation.directBotId ?? row.conversation.id}
            name={row.conversation.bot?.name ?? row.conversation.directBotId ?? '?'}
            avatar={row.conversation.bot?.avatar ?? null}
            accentColor={row.conversation.bot?.accentColor ?? null}
            mask={row.conversation.bot?.avatarMask ?? null}
            padding={row.conversation.bot?.avatarPadding ?? null}
            class="size-10"
            fallbackClass="text-base"
          />
        {/if}
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate text-sm font-medium">
            {#if row.pending}
              <span
                class="inline-block h-3.5 w-24 animate-pulse rounded bg-muted align-middle"
                aria-hidden="true"
              ></span>
            {:else}
              {row.title}
            {/if}
          </span>
          {#if row.preview.length > 0}
            <span class="truncate text-xs text-muted-foreground">
              {row.preview}
            </span>
          {/if}
        </span>
      {:else if row.kind === 'bot-pair'}
        {@const ids = pairParticipantIds(row.conversation)}
        <span class="flex size-10 shrink-0 items-center justify-center">
          {#if ids !== null}
            <span class="flex -space-x-2">
              {#each ids as botId, idx (`${botId}-${idx}`)}
                {@const bot = contacts.bots.find((item) => item.id === botId)}
                <BotAvatar
                  {botId}
                  name={bot?.name ?? botId}
                  avatar={bot?.avatar ?? null}
                  accentColor={bot?.accentColor ?? null}
                  mask={bot?.avatarMask ?? null}
                  padding={bot?.avatarPadding ?? null}
                  class="size-7 {idx === 0 ? 'z-10' : 'ring-2 ring-background'}"
                  fallbackClass="text-[10px]"
                  animated={false}
                />
              {/each}
            </span>
          {:else}
            <MessageSquare class="size-4.5" aria-hidden="true" />
          {/if}
        </span>
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate text-sm font-medium">{row.title}</span>
          {#if row.preview.length > 0}
            <span class="truncate text-xs text-muted-foreground">{row.preview}</span>
          {/if}
        </span>
      {:else if row.kind === 'message'}
        {@const parts = highlightParts(row.hit.snippet, messageHitsQuery)}
        <span
          class="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/40 text-foreground/80"
        >
          <MessageSquare class="size-4.5" aria-hidden="true" />
        </span>
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span class="truncate text-sm font-medium text-foreground">
              {messageConversationTitle(row.hit)}
            </span>
            <span class="shrink-0 rounded border px-1 text-[10px]">
              {conversationTypeLabel(row.hit.conversationType)}
            </span>
            <span class="truncate">{messageSenderLabel(row.hit)}</span>
            <span class="ml-auto shrink-0 tabular-nums">
              {formatSearchHitTime(row.hit.createdAt, Date.now(), i18n.locale)}
            </span>
          </span>
          <span class="line-clamp-2 text-xs break-words text-muted-foreground">
            {#each parts as part, partIndex (partIndex)}{#if part.match}<mark
                  class="rounded-xs bg-primary/15 px-0.5 text-foreground">{part.text}</mark
                >{:else}{part.text}{/if}{/each}
          </span>
        </span>
      {:else if row.kind === 'connect-member'}
        {#if row.member.avatarUrl !== null && row.member.avatarUrl.trim() !== ''}
          <span
            class="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted"
          >
            <img
              src={row.member.avatarUrl}
              alt=""
              class="size-full object-cover"
              draggable="false"
            />
          </span>
        {:else}
          <span
            class="flex size-10 shrink-0 items-center justify-center rounded-full bg-foreground text-sm font-medium text-background"
            aria-hidden="true"
          >
            {contactInitial(row.member.displayName)}
          </span>
        {/if}
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate text-sm font-medium">{row.member.displayName}</span>
          <span class="truncate text-xs text-muted-foreground">
            {row.member.isSelf ? t('search.connectSelfKind') : t('search.connectMemberKind')}
          </span>
        </span>
      {:else if row.kind === 'team-member'}
        <MemberAvatar
          name={row.name}
          avatar={row.avatar}
          state={row.member.state}
          class="size-10 text-base"
        />
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate text-sm font-medium">{row.name}</span>
          <span class="truncate text-xs text-muted-foreground">
            {t('search.scopeHumanContact')}
          </span>
        </span>
      {:else if row.kind === 'connect-group'}
        <span
          class="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-muted-foreground"
        >
          {#if row.group.avatarUrl !== null && row.group.avatarUrl.trim() !== ''}
            <img
              src={row.group.avatarUrl}
              alt=""
              class="size-full object-cover"
              draggable="false"
            />
          {:else}
            <Users class="size-5" aria-hidden="true" />
          {/if}
        </span>
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate text-sm font-medium">{row.group.title}</span>
          <span class="truncate text-xs text-muted-foreground">{t('search.connectGroupKind')}</span>
        </span>
      {:else if row.kind === 'connect-message'}
        {@const parts = highlightParts(row.hit.snippet, query)}
        <span
          class="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/40 text-foreground/80"
        >
          <MessageSquare class="size-4.5" aria-hidden="true" />
        </span>
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span class="truncate text-sm font-medium text-foreground">
              {connectMessageTitle(row.hit)}
            </span>
            <span class="shrink-0 rounded border px-1 text-[10px]">
              {connectMessageTypeLabel(row.hit.conversationType)}
            </span>
            {#if connectMessageSenderLabel(row.hit).length > 0}
              <span class="truncate">{connectMessageSenderLabel(row.hit)}</span>
            {/if}
            <span class="ml-auto shrink-0 tabular-nums">{connectMessageTime(row.hit)}</span>
          </span>
          <span class="line-clamp-2 text-xs break-words text-muted-foreground">
            {#each parts as part, partIndex (partIndex)}{#if part.match}<mark
                  class="rounded-xs bg-primary/15 px-0.5 text-foreground">{part.text}</mark
                >{:else}{part.text}{/if}{/each}
          </span>
        </span>
      {:else}
        {@const Icon = row.target.icon as unknown as Component<{ class?: string }>}
        <span
          class="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/40 text-foreground/80"
        >
          <Icon class="size-4.5" />
        </span>
        <span class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate text-sm font-medium">{row.target.label}</span>
          <span class="truncate text-xs text-muted-foreground">{row.target.subtitle}</span>
        </span>
      {/if}
      {#if index < 9}
        <kbd
          class="shrink-0 rounded-md border bg-muted/50 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground"
        >
          {shortcutHint(index)}
        </kbd>
      {/if}
    </button>
  {/snippet}

  {#if allScopesOff}
    <p
      class="px-2 pt-2 pb-1 text-xs text-muted-foreground"
      data-testid="global-search-scope-all-off"
    >
      {t('search.scopeAllOff')}
    </p>
  {/if}
  {#if isSearching && connectMessageErrorText.length > 0}
    <p
      class="px-2 py-1.5 text-xs text-destructive"
      role="alert"
      data-testid="global-search-connect-error"
    >
      {connectMessageErrorText}
    </p>
  {/if}
  {#snippet quickRowButton(row: Row, index: number)}
    {@const label =
      row.kind === 'bot' ? row.bot.name : row.kind === 'settings' ? row.target.label : ''}
    {@const itemTitle = index < 9 ? `${label} · ${shortcutHint(index)}` : label}
    <button
      type="button"
      class="flex min-w-0 flex-col items-center gap-1.5 rounded-xl px-1.5 py-2 text-center transition-colors
        {activeIndex === index ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50'}"
      data-active={activeIndex === index}
      onclick={() => activate(row)}
      onmousemove={() => (activeIndex = index)}
      data-testid={`global-search-item-${row.key}`}
      title={itemTitle}
    >
      {#if row.kind === 'bot'}
        <BotAvatar
          botId={row.bot.id}
          name={row.bot.name}
          avatar={row.bot.avatar}
          accentColor={row.bot.accentColor ?? null}
          mask={row.bot.avatarMask}
          padding={row.bot.avatarPadding}
          class="size-10"
          fallbackClass="text-base"
        />
      {:else if row.kind === 'settings'}
        {@const Icon = row.target.icon as unknown as Component<{ class?: string }>}
        <span
          class="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/40 text-foreground/80"
        >
          <Icon class="size-4.5" />
        </span>
      {/if}
      <span class="line-clamp-2 w-full text-xs font-medium break-words">{label}</span>
    </button>
  {/snippet}

  {#if rows.length === 0}
    {#if isSearching && searchPending}
      <p class="p-6 text-center text-sm text-muted-foreground" data-testid="global-search-loading">
        {t('search.loading')}
      </p>
    {:else if emptyResultReason(scope) === 'no-results'}
      <p class="p-6 text-center text-sm text-muted-foreground" data-testid="global-search-empty">
        {t('search.noResults')}
      </p>
    {/if}
  {:else if isSearching}
    {#if searchPending}
      <!-- 已有本地结果时也显示加载态（任一启用范围的检索仍在途），不让「搜索中」只出现在空结果时。 -->
      <p class="px-2 py-1.5 text-xs text-muted-foreground" data-testid="global-search-loading">
        {t('search.loading')}
      </p>
    {/if}
    {#each searchGroups as group (group.key)}
      <p class="px-2 pt-2 pb-1 text-[11px] font-medium text-muted-foreground">{group.heading}</p>
      {#each group.rows as row (row.key)}
        {@render rowButton(row, searchRows.indexOf(row))}
      {/each}
    {/each}
  {:else}
    {#if quickBotRows.length > 0}
      <p class="px-2 pt-2 pb-1 text-[11px] font-medium text-muted-foreground">
        {t('search.groupBots')}
      </p>
      <div
        class="grid grid-cols-[repeat(auto-fill,minmax(min(7rem,100%),1fr))] gap-1"
        data-testid="global-search-quick-bots-grid"
      >
        {#each quickBotRows as row, index (row.key)}
          {@render quickRowButton(row, index)}
        {/each}
      </div>
    {/if}
    {#if quickSettingRows.length > 0}
      <p class="px-2 pt-2 pb-1 text-[11px] font-medium text-muted-foreground">
        {t('search.quickSettings')}
      </p>
      <div
        class="grid grid-cols-[repeat(auto-fill,minmax(min(7rem,100%),1fr))] gap-1"
        data-testid="global-search-quick-settings-grid"
      >
        {#each quickSettingRows as row, index (row.key)}
          {@render quickRowButton(row, quickBotRows.length + index)}
        {/each}
      </div>
    {/if}
  {/if}
{/snippet}

{#snippet scopePanel()}
  <div
    id="global-search-scope-panel"
    class="border-t px-4 py-2.5 text-left"
    data-testid="global-search-scope-panel"
  >
    <div
      class="grid gap-1.5"
      role="group"
      aria-labelledby="global-search-scope-conversations-label"
      data-testid="global-search-scope-conversations"
    >
      <p
        id="global-search-scope-conversations-label"
        class="text-[11px] font-medium text-muted-foreground"
      >
        {t('search.scopeConversations')}
      </p>
      <div class="flex flex-wrap gap-x-4 gap-y-1.5">
        {#each CONVERSATION_SCOPE_OPTIONS as option (option.kind)}
          <label class="flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
            <input
              type="checkbox"
              class="size-3.5 accent-primary"
              checked={scope[option.kind]}
              onchange={() => toggleScope(option.kind)}
              data-testid={`global-search-scope-${option.kind}`}
            />
            <span>{t(option.labelKey)}</span>
          </label>
        {/each}
      </div>
    </div>
    <div
      class="mt-2 grid gap-1.5"
      role="group"
      aria-labelledby="global-search-scope-contacts-label"
      data-testid="global-search-scope-contacts"
    >
      <p
        id="global-search-scope-contacts-label"
        class="text-[11px] font-medium text-muted-foreground"
      >
        {t('search.scopeContacts')}
      </p>
      <div class="flex flex-wrap gap-x-4 gap-y-1.5">
        {#each CONTACT_SCOPE_OPTIONS as option (option.kind)}
          <label class="flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
            <input
              type="checkbox"
              class="size-3.5 accent-primary"
              checked={scope[option.kind]}
              onchange={() => toggleScope(option.kind)}
              data-testid={`global-search-scope-${option.kind}`}
            />
            <span>{t(option.labelKey)}</span>
          </label>
        {/each}
      </div>
    </div>
  </div>
{/snippet}

{#if narrow && open}
  <!-- 窄屏全屏浮层：盖住整个应用（像打开新页面），顶部拖拽带让出红绿灯。
       根节点 app-no-drag 盖掉下层延伸上来的 drag 矩形；顶栏是 app-drag，但输入框与按钮必须
       自带 app-no-drag——Electron 把 drag 区内的输入框也当窗口拖拽区，真实鼠标点击 / 框选
       会被吞（Playwright 的 CDP 点击测不出，由 e2e 的结构性断言守护）。 -->
  <div
    class="app-no-drag native-safe-area fixed inset-0 z-50 flex flex-col bg-background"
    data-testid="global-search-layer"
    in:fly={{ x: 48, duration: motionMs(MOTION.enter) }}
    out:swipeAwareFlyOut={{ x: 48, duration: motionMs(MOTION.exit) }}
  >
    <div class="shrink-0 border-b" data-search-scope-root>
      <div
        class="app-drag wco-inset-end mx-auto flex h-14 w-full max-w-3xl items-center gap-1 {isMac
          ? 'pr-3 pl-20'
          : 'px-3'}"
      >
        <Button
          variant="ghost"
          size="icon"
          class="app-no-drag size-9 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          onclick={() => (open = false)}
          aria-label={t('narrow.back')}
          title={t('narrow.back')}
          data-testid="global-search-back"
        >
          <ChevronLeft class="size-5" aria-hidden="true" />
        </Button>
        <Search class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          bind:this={inputEl}
          bind:value={query}
          maxlength="200"
          placeholder={t('search.placeholder')}
          class="app-no-drag h-10 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          data-testid="global-search-input"
        />
        <Button
          variant="ghost"
          size="icon"
          class="app-no-drag size-9 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          onclick={() => (scopeOpen = !scopeOpen)}
          aria-label={t('search.scopeSettings')}
          title={t('search.scopeSettings')}
          aria-expanded={scopeOpen}
          aria-controls="global-search-scope-panel"
          data-testid="global-search-scope-button"
        >
          <SlidersHorizontal class="size-4" aria-hidden="true" />
        </Button>
      </div>
      {#if scopeOpen}
        <div class="mx-auto w-full max-w-3xl">{@render scopePanel()}</div>
      {/if}
    </div>
    <div
      class="min-h-0 flex-1 overflow-y-auto p-2"
      bind:this={listEl}
      data-testid="global-search-list"
    >
      <div class="mx-auto w-full max-w-3xl">{@render rowsList()}</div>
    </div>
  </div>
{:else}
  <Dialog.Root bind:open>
    <Dialog.Content
      class="w-[min(36rem,calc(100%_-_2rem))] max-w-none gap-0 overflow-hidden p-0 sm:max-w-none"
      showCloseButton={false}
      data-testid="global-search-dialog"
    >
      <Dialog.Title class="sr-only">{t('search.open')}</Dialog.Title>
      <div class="border-b" data-search-scope-root>
        <div class="flex items-center gap-2.5 px-4">
          <Search class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            bind:this={inputEl}
            bind:value={query}
            maxlength="200"
            placeholder={t('search.placeholder')}
            class="h-14 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            data-testid="global-search-input"
          />
          <Button
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
            onclick={() => (scopeOpen = !scopeOpen)}
            aria-label={t('search.scopeSettings')}
            title={t('search.scopeSettings')}
            aria-expanded={scopeOpen}
            aria-controls="global-search-scope-panel"
            data-testid="global-search-scope-button"
          >
            <SlidersHorizontal class="size-4" aria-hidden="true" />
          </Button>
        </div>
        {#if scopeOpen}
          {@render scopePanel()}
        {/if}
      </div>

      <div
        class="max-h-[min(26rem,55vh)] overflow-y-auto p-2"
        bind:this={listEl}
        data-testid="global-search-list"
      >
        {@render rowsList()}
      </div>
    </Dialog.Content>
  </Dialog.Root>
{/if}
