<script lang="ts">
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { tick } from 'svelte';
  import { fly } from 'svelte/transition';
  import type { Component } from 'svelte';
  import { ChevronLeft, MessageSquare, Search } from '@lucide/svelte';
  import { motionMs, MOTION } from '$lib/motion';
  import type { Bot, MessageSearchHit } from '@kepcup/shared';
  import type { ImMessageSearchHit, ImUserSummary } from '@kepcup/chat-store';
  import {
    Activity,
    BarChart3,
    BookUser,
    Box,
    CalendarClock,
    Cpu,
    Database,
    HardDrive,
    Monitor,
    Moon,
    MoonStar,
    Palette,
    Settings2,
    ShieldCheck,
    Sun,
    SunMoon,
    UserRound,
    Users,
    type LucideIcon,
  } from '@lucide/svelte';
  import { userPrefersMode } from 'mode-watcher';
  import { i18n, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { connections, serverHashOf, type SourceId } from '$lib/rpc/connections.svelte';
  import { shell, type SettingsSectionId } from '$lib/stores/shell.svelte';
  import { chat, type ConversationView } from '$lib/stores/chat.svelte';
  import { messageVisibility } from '$lib/stores/message-visibility.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { connectContacts } from '$lib/features/contacts/connect-contacts.svelte';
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
        id: 'nav-schedules',
        icon: CalendarClock,
        label: t('settings.schedulesSection'),
        subtitle: `${parent} · ${t('settings.navUnattended')}`,
        keywords: 'schedule cron',
        section: 'unattended',
        anchor: 'schedules',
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
        id: 'nav-unattended',
        icon: MoonStar,
        label: t('settings.navUnattended'),
        subtitle: parent,
        keywords: 'unattended',
        section: 'unattended',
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
    ];
    return all.filter((target) => !isTeamHidden(target.section));
  });

  /** 高频设置（产品钦定的 9 条，顺序固定）。 */
  const quickSettingsIds = [
    'settings',
    'default-models',
    'nav-schedules',
    'theme-auto',
    'theme-light',
    'theme-dark',
    'nav-unattended',
    'profile',
    'nav-diagnostics',
  ] as const;

  const quickSettings = $derived(
    quickSettingsIds
      .map((id) => settingsTargets.find((target) => target.id === id))
      .filter((target) => target !== undefined),
  );

  // --- 结果行 -----------------------------------------------------------------

  type Row =
    | { kind: 'bot'; key: string; bot: Bot }
    | { kind: 'conversation'; key: string; conversation: ConversationView }
    | { kind: 'message'; key: string; hit: SourcedMessageHit }
    | { kind: 'connect-member'; key: string; member: ConnectMemberHit }
    | { kind: 'connect-group'; key: string; group: ConnectGroupHit }
    | { kind: 'connect-message'; key: string; hit: ImMessageSearchHit }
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

  const quickBotRows = $derived(
    contacts.bots
      .slice(0, QUICK_BOT_CAP)
      .map((bot): Row => ({ kind: 'bot', key: `bot-${bot.id}`, bot })),
  );

  const quickSettingRows = $derived(
    quickSettings.map((target): Row => ({
      kind: 'settings',
      key: `settings-${target.id}`,
      target,
    })),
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

  /** 有查询：按 员工 → 对话（与已匹配 Bot 的直聊去重）→ 消息 → 真人对话 → 设置 分组，空组不展示。 */
  const searchGroups = $derived.by<SearchGroup[]>(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return [];
    const matches = (texts: string[]): boolean =>
      texts.some((text) => text.toLowerCase().includes(q));

    const bots = contacts.bots
      .filter((bot) => matches([bot.name, bot.bio, bot.id]))
      .slice(0, BOT_CAP);
    const botIds = new Set(bots.map((bot) => bot.id));

    const conversations = chat.conversations
      .filter(
        (conversation) =>
          (conversation.type === 'project' || !botIds.has(conversation.directBotId ?? '')) &&
          matchesConversationSearch(
            {
              title: conversationTitle(conversation),
              summary: conversation.summary ?? '',
              preview: conversationPreview(conversation),
              hasHiddenMessages: messageVisibility.hasHiddenMessages('local', conversation.id),
            },
            q,
          ),
      )
      .slice(0, CONVERSATION_CAP);

    const messages = currentMessageHits.slice(0, MESSAGE_SEARCH_RESULT_CAP).map((hit): Row => ({
      kind: 'message',
      key: `message-${hit.source}-${hit.conversationId}-${hit.messageId}`,
      hit,
    }));

    const connectDirectByUser = buildDirectConversationMap(
      connectIm.conversations,
      connectIm.membersByConversation,
      connectIm.selfUserId,
    );
    const connectMembers = mergeConnectUserHits(
      connectLocalMatches.members,
      currentConnectUsers,
      connectDirectByUser,
      connectContacts.contacts,
      connectIm.selfUserId,
    ).slice(0, CONNECT_MEMBER_CAP);
    const connectGroups = connectLocalMatches.groups.slice(0, CONNECT_GROUP_CAP);
    const connectMessages = currentConnectMessageHits
      .slice(0, CONNECT_MESSAGE_SEARCH_CAP)
      .map((hit): Row => ({
        kind: 'connect-message',
        key: `connect-message-${hit.conversationId}-${hit.messageId}`,
        hit,
      }));

    const settings = settingsTargets
      .filter((target) => matches([target.label, target.keywords]))
      .slice(0, SETTINGS_CAP);

    const groups: SearchGroup[] = [];
    if (bots.length > 0) {
      groups.push({
        key: 'bots',
        heading: t('search.groupBots'),
        rows: bots.map((bot): Row => ({ kind: 'bot', key: `bot-${bot.id}`, bot })),
      });
    }
    if (conversations.length > 0) {
      groups.push({
        key: 'conversations',
        heading: t('search.groupConversations'),
        rows: conversations.map((conversation): Row => ({
          kind: 'conversation',
          key: `conversation-${conversation.id}`,
          conversation,
        })),
      });
    }
    if (messages.length > 0) {
      groups.push({ key: 'messages', heading: t('search.groupMessages'), rows: messages });
    }
    if (connectMembers.length > 0 || connectGroups.length > 0 || connectMessages.length > 0) {
      groups.push({
        key: 'connect',
        heading: t('search.groupConnect'),
        rows: [
          ...connectMembers.map((member): Row => ({
            kind: 'connect-member',
            key: `connect-member-${member.userId}`,
            member,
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
    return groups;
  });

  const searchRows = $derived(searchGroups.flatMap((group) => group.rows));

  /** 键盘/⌘N 定位的可激活行：搜索态是分组展开后的平铺结果，快捷态是两组入口串联。 */
  const rows = $derived(
    query.trim().length > 0 ? searchRows : [...quickBotRows, ...quickSettingRows],
  );

  const isSearching = $derived(query.trim().length > 0);

  // 查询变化：高亮回到第一条；消息内容检索按防抖发起（空查询立即清空）。
  $effect(() => {
    void query;
    activeIndex = 0;
  });
  $effect(() => {
    messageSearch.update(query);
  });
  $effect(() => () => messageSearch.dispose());
  $effect(() => {
    connectUserSearch.update(query);
  });
  $effect(() => () => connectUserSearch.dispose());
  $effect(() => {
    // Connect 状态变化（如 idle / loading / 未登录 → ready）时重跑当前查询：弹框已开且
    // 已有 query 时无需再改输入即可出真人消息命中；update 自带防抖与代次丢弃旧响应。
    void connectIm.status;
    connectMessageSearch.update(query);
  });
  $effect(() => () => connectMessageSearch.dispose());
  $effect(() => {
    if (!open) return;
    query = '';
    activeIndex = 0;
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

  function activate(row: Row): void {
    open = false;
    query = '';
    if (row.kind === 'bot') {
      void chat.openDirect(row.bot.id);
      return;
    }
    if (row.kind === 'conversation') {
      void chat.select(row.conversation.id);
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

  function moveActive(delta: number): void {
    if (rows.length === 0) return;
    activeIndex = (activeIndex + delta + rows.length) % rows.length;
    void tick().then(() => {
      listEl?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
    });
  }

  function shortcutHint(index: number): string {
    return `${isMac ? '⌘' : 'Ctrl+'}${index + 1}`;
  }

  function onWindowKeydown(event: KeyboardEvent): void {
    if (!open || event.isComposing) return;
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
      const row = rows[activeIndex];
      if (row) {
        event.preventDefault();
        activate(row);
      }
    }
  }
</script>

<svelte:window onkeydown={onWindowKeydown} />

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
          <!-- dm（T5）：对端成员头像 + 状态点；自我会话显示自己的显示名（2026-11）。
               text-base 与 Bot 条目首字母同规格。 -->
          {@const peer = teamContext.dmPeerView(row.conversation.peerPrincipalIds)}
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
            {#if conversationTitlePending(row.conversation)}
              <span
                class="inline-block h-3.5 w-24 animate-pulse rounded bg-muted align-middle"
                aria-hidden="true"
              ></span>
            {:else}
              {conversationTitle(row.conversation)}
            {/if}
          </span>
          {#if conversationPreview(row.conversation).length > 0}
            <span class="truncate text-xs text-muted-foreground">
              {conversationPreview(row.conversation)}
            </span>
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

  {#if isSearching && connectMessageErrorText.length > 0}
    <p
      class="px-2 py-1.5 text-xs text-destructive"
      role="alert"
      data-testid="global-search-connect-error"
    >
      {connectMessageErrorText}
    </p>
  {/if}
  {#if rows.length === 0}
    {#if isSearching && (messageSearchPending || connectSearchPending || connectMessageSearchPending)}
      <p class="p-6 text-center text-sm text-muted-foreground" data-testid="global-search-loading">
        {t('search.loading')}
      </p>
    {:else}
      <p class="p-6 text-center text-sm text-muted-foreground" data-testid="global-search-empty">
        {t('search.noResults')}
      </p>
    {/if}
  {:else if isSearching}
    {#if messageSearchPending || connectSearchPending || connectMessageSearchPending}
      <!-- 已有本地结果时也显示加载态（任一检索仍在途），不让「搜索中」只出现在空结果时。 -->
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
      {#each quickBotRows as row, index (row.key)}
        {@render rowButton(row, index)}
      {/each}
    {/if}
    <p class="px-2 pt-2 pb-1 text-[11px] font-medium text-muted-foreground">
      {t('search.quickSettings')}
    </p>
    {#each quickSettingRows as row, index (row.key)}
      {@render rowButton(row, quickBotRows.length + index)}
    {/each}
  {/if}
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
    <div class="shrink-0 border-b">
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
      </div>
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
      <div class="flex items-center gap-2.5 border-b px-4">
        <Search class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          bind:this={inputEl}
          bind:value={query}
          maxlength="200"
          placeholder={t('search.placeholder')}
          class="h-14 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          data-testid="global-search-input"
        />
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
