<script lang="ts">
  import type { Bot, Conversation, TeamMember } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import type { ConversationView } from '$lib/stores/chat-session.svelte';
  import type { TeamConversationRow } from '$lib/stores/chat-team.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { messageVisibility } from '$lib/stores/message-visibility.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { friends } from '$lib/features/team/friends.svelte';
  import { memberProfiles } from '$lib/features/team/member-profiles.svelte';
  import {
    connections,
    serverHashOf,
    teamSourceId,
    type SourceId,
  } from '$lib/rpc/connections.svelte';
  import { teamRosterOf } from '$lib/features/team/team-roster';
  import { openTeamBotChat, openTeamMemberChat } from '$lib/features/team/team-open';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import ProjectAvatarStack from '$lib/avatars/ProjectAvatarStack.svelte';
  import { SIDEBAR_ROW_ACTIVE_CLASS } from '$lib/features/sidebar/sidebar-active-class';
  import { resolveSidebarSelection } from '$lib/features/sidebar/sidebar-selection';
  import { sidebarHidden } from '$lib/features/sidebar/sidebar-hidden.svelte';
  import {
    visibleTeamConversations,
    visibleTeamRosterEntries,
    type TeamSidebarMenuTarget,
  } from '$lib/features/sidebar/sidebar-hidden';
  import { safeConversationPreview } from '$lib/features/search/conversation-search';
  import { stripMarkdown } from '$lib/strip-markdown';
  import { parseConversationPreview } from '$lib/conversation-preview';
  import { ChevronDown, ChevronRight, ListTodo } from '@lucide/svelte';
  import {
    isTeamServerConnected,
    isTeamServerFolded,
    pruneTeamServerFold,
    teamServerFoldHeader,
    toggleTeamServerFold,
    type TeamServerFoldMap,
  } from './team-server-fold';

  /**
   * 侧栏的团队分组（T7 步骤 3，62.04 §1「会话列表合并显示」）：本机分组
   * 之下按服务器列出已启用的团队会话（条目带「团队」徽标）；断开的服务器
   * 显示「未连接」占位（不伪造数据）；停用的服务器整组不渲染（与未配置同构）。
   * 行点击走 `chat.select({source, id})`。
   *
   * 连接成功但还没有会话时，分组补出服务端名册（可见 Bot / 好友 / 项目组，
   * 2026-11 连接流程验收）：点击即开直聊 / dm / 项目组，产生会话后自动切换成
   * 普通会话行（teamRosterOf 去重）。这让「登录后左栏出现服务端内容」不必先
   * 进设置里的通讯录。
   *
   * 休眠：没有已配置的服务器时整个分组不渲染（客户端与现状一致）。
   */
  let {
    collapsed = false,
    onRowContextMenu = undefined,
  }: {
    collapsed?: boolean;
    /** 行右键（由 AppSidebar 统一渲染菜单）；未接线时不提供右键操作。 */
    onRowContextMenu?: (event: MouseEvent, target: TeamSidebarMenuTarget, label: string) => void;
  } = $props();

  interface TeamServerGroup {
    serverHash: string;
    serverName: string;
    status: 'connecting' | 'connected' | 'reconnecting' | 'unreachable' | 'offline';
    rows: Array<{ source: SourceId; row: TeamConversationRow }>;
    roster: {
      bots: Bot[];
      members: TeamMember[];
      projects: Conversation[];
    };
  }

  const groups = $derived.by(() => {
    const result: TeamServerGroup[] = [];
    for (const server of connections.servers) {
      if (!server.enabled) continue;
      if (server.accounts.length === 0) continue;
      const source = teamSourceId(server.serverHash);
      const status = connections.get(source).status;
      const slice = chat.team.slices[server.serverHash];
      // 全部会话（含已从对话列表移除的隐藏行）：名册去重以它为准，隐藏的会话
      // 不会以「名册行」形态复活。
      const allRows = (slice?.conversations ?? []).map((row) => ({ source, row }));
      const rows = visibleTeamConversations(
        server.serverHash,
        allRows.map((entry) => entry.row),
        (key) => sidebarHidden.isHidden(key),
      ).map((row) => ({ source, row }));
      let roster: TeamServerGroup['roster'] = { bots: [], members: [], projects: [] };
      if (status === 'connected') {
        const sourceSlice = contacts.teamSources[server.serverHash];
        const friendSlice = friends.slices[server.serverHash];
        const isHidden = (key: string): boolean => sidebarHidden.isHidden(key);
        roster = teamRosterOf({
          bots: visibleTeamRosterEntries(
            server.serverHash,
            'bot',
            sourceSlice?.bots ?? [],
            isHidden,
          ),
          members: visibleTeamRosterEntries(
            server.serverHash,
            'member',
            friendSlice?.friends ?? [],
            isHidden,
          ),
          projects: (sourceSlice?.conversations ?? []).filter(
            (conversation) => conversation.type === 'project',
          ),
          conversations: allRows.map((entry) => entry.row),
        });
      }
      result.push({
        serverHash: server.serverHash,
        // 设置里本机命名的服务器名称优先；未命名回退显示地址。
        serverName: server.name || server.url,
        status,
        rows,
        roster,
      });
    }
    return result;
  });

  // 主区被设置页 / Connect 聊天页 / 工作台占用时不高亮团队行（与本地行共用同一份
  // 左栏选中态判定，见 sidebar-selection.ts）。
  const sidebarSelection = $derived(
    resolveSidebarSelection({
      settingsOpen: shell.settingsOpen,
      imOpen: shell.imOpen,
      workbenchShown: shell.workbenchShown,
      chatActiveId: chat.activeId,
      connectConversationId: null,
    }),
  );
  const activeTeamRef = $derived.by(() => {
    if (sidebarSelection?.kind !== 'conversation') return null;
    const ref = chat.currentRef;
    return ref !== null && serverHashOf(ref.source) !== null ? ref : null;
  });

  // 服务端分组折叠（形态对齐「Bot 对话」分组）：每个服务端独立记录，默认展开，
  // 只在本次会话内记住（与 BotPairsSection 的 sectionOpen 同口径）。
  let foldedServers = $state<TeamServerFoldMap>({});

  function toggleServerFold(serverHash: string): void {
    foldedServers = toggleTeamServerFold(foldedServers, serverHash);
  }

  // 服务端被移除 / 登出后清掉它的折叠记录，不留陈旧 id。返回原对象时不写回。
  $effect(() => {
    const present = groups.map((group) => group.serverHash);
    const pruned = pruneTeamServerFold(foldedServers, present);
    if (pruned !== foldedServers) foldedServers = pruned;
  });

  // 名册外的 dm 对端（服务端静默新增成员）会触发一次节流补拉，名字随名册收敛。
  $effect(() => {
    for (const group of groups) {
      for (const entry of group.rows) {
        if (entry.row.type === 'dm') {
          contacts.ensureRosterFresh(entry.source, entry.row.peerPrincipalIds);
        }
      }
    }
  });

  function isActive(source: SourceId, id: string): boolean {
    return activeTeamRef?.source === source && activeTeamRef.id === id;
  }

  /** team-server 会话行右键：只给 Bot（direct）/ 真人（dm）条目提供「从对话列表移除」。 */
  function openConversationMenu(
    event: MouseEvent,
    serverHash: string,
    source: SourceId,
    conversation: ConversationView,
  ): void {
    if (onRowContextMenu === undefined) return;
    if (conversation.type !== 'dm' && conversation.type !== 'direct') return;
    event.preventDefault();
    onRowContextMenu(
      event,
      { kind: 'conversation', serverHash, conversationId: conversation.id },
      isNamePending(source, conversation) ? '' : nameOf(source, conversation),
    );
  }

  /** team-server 名册行（尚无会话的 Bot / 真人）右键：同样可「从对话列表移除」。 */
  function openRosterMenu(event: MouseEvent, target: TeamSidebarMenuTarget, label: string): void {
    if (onRowContextMenu === undefined) return;
    event.preventDefault();
    onRowContextMenu(event, target, label);
  }

  function select(source: SourceId, id: string): void {
    void chat.select({ source, id });
  }

  function nameOf(source: SourceId, conversation: ConversationView): string {
    if (conversation.type === 'dm')
      return contacts.dmPeerViewOf(source, conversation.peerPrincipalIds).title;
    return conversation.type === 'project'
      ? (conversation.title ?? conversation.id)
      : (conversation.bot?.name ?? conversation.directBotId ?? conversation.id);
  }

  /**
   * dm 名字尚未就绪（名册未到且无本地名字缓存）：左栏渲染骨架而不是把主体 id
   * 当名字上屏（2026-11 首帧 id→名字闪烁修复）。
   */
  function isNamePending(source: SourceId, conversation: ConversationView): boolean {
    return (
      conversation.type === 'dm' &&
      contacts.dmPeerViewOf(source, conversation.peerPrincipalIds).pending
    );
  }

  /** 好友名册行的显示名 / 头像：用户私有备注（别名 / 替代头像）优先。 */
  function rosterNameOf(source: SourceId, member: TeamMember): string {
    return memberProfiles.aliasOf(source, member.id) ?? member.displayName;
  }

  function rosterAvatarOf(source: SourceId, member: TeamMember): string | null {
    return memberProfiles.avatarOf(source, member.id, member.avatar ?? null);
  }

  /** 团队条目预览：有隐藏消息时摘要可能含被隐藏的原文，必须留空、不回退；
   *  消息正文是 markdown 渲染的，这里剥掉语法标记只留可读文本（与本地会话同源）。 */
  function previewOf(serverHash: string, conversation: ConversationView): string {
    const source = `team:${serverHash}` as SourceId;
    const raw = messageVisibility.previewHidden(
      source,
      conversation.id,
      conversation.lastPreviewSeq,
    )
      ? t('messages.hidden')
      : safeConversationPreview({
          preview: chat.team.slices[serverHash]?.lastMessageText[conversation.id] ?? '',
          summary: conversation.summary ?? '',
          hasHiddenMessages: messageVisibility.hasHiddenMessages(source, conversation.id),
        });
    return stripMarkdown(raw);
  }

  function statusLabel(status: TeamServerGroup['status']): string {
    if (status === 'connected') return '';
    if (status === 'unreachable') return t('team.serverUnavailable');
    return status === 'connecting' || status === 'reconnecting'
      ? t('team.serverConnecting')
      : t('team.serverOffline');
  }

  function hasRoster(group: TeamServerGroup): boolean {
    return (
      group.roster.bots.length > 0 ||
      group.roster.members.length > 0 ||
      group.roster.projects.length > 0
    );
  }

  async function openRosterBot(source: SourceId, botId: string): Promise<void> {
    if (!(await openTeamBotChat(source, botId))) toast.error(t('team.rosterOpenFailed'));
  }

  async function openRosterMember(source: SourceId, memberId: string): Promise<void> {
    if (!(await openTeamMemberChat(source, memberId))) toast.error(t('team.rosterOpenFailed'));
  }

  // 名册行（展开 / 图标两种形态）：点击直接开对应会话，成功后该行由 teamRosterOf
  // 去重消失、换成普通会话行。
  const rosterRowClass =
    'flex h-auto min-w-0 w-full cursor-pointer items-center gap-2 rounded-lg p-1 text-left transition-colors hover:bg-sidebar-accent';
</script>

{#snippet rosterBotRow(bot: Bot, source: SourceId, serverHash: string)}
  {#if collapsed}
    <li>
      <button
        type="button"
        class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-sidebar-accent"
        title={bot.name}
        onclick={() => void openRosterBot(source, bot.id)}
        oncontextmenu={(event) =>
          openRosterMenu(event, { kind: 'bot', serverHash, botId: bot.id }, bot.name)}
        data-testid={`team-roster-bot-${bot.id}`}
      >
        <BotAvatar
          botId={bot.id}
          name={bot.name}
          avatar={bot.avatar}
          accentColor={bot.accentColor ?? null}
          mask={bot.avatarMask ?? null}
          padding={bot.avatarPadding ?? null}
          class="size-12"
          fallbackClass="text-base"
        />
      </button>
    </li>
  {:else}
    <li>
      <button
        type="button"
        class={rosterRowClass}
        title={t('contacts.openChat')}
        onclick={() => void openRosterBot(source, bot.id)}
        oncontextmenu={(event) =>
          openRosterMenu(event, { kind: 'bot', serverHash, botId: bot.id }, bot.name)}
        data-testid={`team-roster-bot-${bot.id}`}
      >
        <BotAvatar
          botId={bot.id}
          name={bot.name}
          avatar={bot.avatar}
          accentColor={bot.accentColor ?? null}
          mask={bot.avatarMask ?? null}
          padding={bot.avatarPadding ?? null}
          class="size-10"
          fallbackClass="text-sm"
        />
        <span class="flex min-w-0 flex-1 items-center gap-1">
          <span class="truncate text-sm">{bot.name}</span>
          <span
            class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
            title={t('team.teamBadge')}
            data-testid="team-badge">{t('team.teamBadge')}</span
          >
        </span>
      </button>
    </li>
  {/if}
{/snippet}

{#snippet rosterMemberRow(member: TeamMember, source: SourceId, serverHash: string)}
  {@const displayName = rosterNameOf(source, member)}
  {@const displayAvatar = rosterAvatarOf(source, member)}
  {#if collapsed}
    <li>
      <button
        type="button"
        class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-sidebar-accent"
        title={displayName}
        onclick={() => void openRosterMember(source, member.id)}
        oncontextmenu={(event) =>
          openRosterMenu(event, { kind: 'member', serverHash, memberId: member.id }, displayName)}
        data-testid={`team-roster-member-${member.id}`}
      >
        <MemberAvatar
          name={displayName}
          avatar={displayAvatar}
          state={member.state}
          class="size-12 text-base"
        />
      </button>
    </li>
  {:else}
    <li>
      <button
        type="button"
        class={rosterRowClass}
        title={t('contacts.openChat')}
        onclick={() => void openRosterMember(source, member.id)}
        oncontextmenu={(event) =>
          openRosterMenu(event, { kind: 'member', serverHash, memberId: member.id }, displayName)}
        data-testid={`team-roster-member-${member.id}`}
      >
        <MemberAvatar
          name={displayName}
          avatar={displayAvatar}
          state={member.state}
          class="size-10 text-sm"
        />
        <span class="flex min-w-0 flex-1 items-center gap-1">
          <span class="truncate text-sm">{displayName}</span>
          <span
            class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
            title={t('team.teamBadge')}
            data-testid="team-badge">{t('team.teamBadge')}</span
          >
        </span>
      </button>
    </li>
  {/if}
{/snippet}

{#snippet rosterProjectRow(project: Conversation, source: SourceId)}
  {#if collapsed}
    <li>
      <button
        type="button"
        class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-sidebar-accent"
        title={project.title ?? t('project.untitled')}
        onclick={() => select(source, project.id)}
        data-testid={`team-roster-project-${project.id}`}
      >
        <ProjectAvatarStack
          members={project.memberPreviews ?? []}
          leadBotId={project.leadBotId ?? null}
          class="size-11"
        />
      </button>
    </li>
  {:else}
    <li>
      <button
        type="button"
        class={rosterRowClass}
        title={t('contacts.openProject')}
        onclick={() => select(source, project.id)}
        data-testid={`team-roster-project-${project.id}`}
      >
        <ProjectAvatarStack
          members={project.memberPreviews ?? []}
          leadBotId={project.leadBotId ?? null}
          class="size-10"
        />
        <span class="flex min-w-0 flex-1 items-center gap-1">
          <span class="truncate text-sm">{project.title ?? t('project.untitled')}</span>
          <span
            class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
            title={t('team.teamBadge')}
            data-testid="team-badge">{t('team.teamBadge')}</span
          >
        </span>
      </button>
    </li>
  {/if}
{/snippet}

{#if groups.length > 0}
  <div role="separator" class="mx-1 my-2 h-px shrink-0 bg-foreground/10"></div>
  {#each groups as group (group.serverHash)}
    {@const connected = isTeamServerConnected(group.status)}
    {@const serverFolded = !collapsed && isTeamServerFolded(foldedServers, group.serverHash)}
    {@const foldHeader = teamServerFoldHeader({
      status: group.status,
      folded: serverFolded,
      rows: group.rows.map((entry) => entry.row),
      roster: {
        bots: group.roster.bots.length,
        members: group.roster.members.length,
        projects: group.roster.projects.length,
      },
      isViewing: (row) => chat.isViewingRef({ source: teamSourceId(group.serverHash), id: row.id }),
    })}
    <div
      class="mt-1"
      data-testid={`team-server-group-${group.serverHash}`}
      data-status={group.status}
    >
      {#if !collapsed}
        <!-- 服务端标题即折叠开关（形态对齐「Bot 对话」分组标题）：折叠时整组收起，
             右侧显示折叠条目数汇总；有未读时在标题上挂 @ / 未读角标，不丢提醒。
             计数与未读只对已连接的服务端生效（断线 / 空态不显示）。 -->
        <button
          type="button"
          class="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 pb-1 text-left text-xs text-muted-foreground select-none"
          aria-expanded={!serverFolded}
          onclick={() => toggleServerFold(group.serverHash)}
          data-testid={`team-server-toggle-${group.serverHash}`}
        >
          {#if serverFolded}
            <ChevronRight size={12} class="shrink-0" aria-hidden="true" />
          {:else}
            <ChevronDown size={12} class="shrink-0" aria-hidden="true" />
          {/if}
          <span
            class="size-1.5 shrink-0 rounded-full {connected ? 'bg-emerald-500' : 'bg-zinc-400'}"
            data-testid={`team-server-dot-${group.serverHash}`}
          ></span>
          <span class="min-w-0 flex-1 truncate">{group.serverName}</span>
          {#if statusLabel(group.status) !== ''}
            <span class="shrink-0" data-testid={`team-server-status-${group.serverHash}`}>
              {statusLabel(group.status)}
            </span>
          {/if}
          {#if foldHeader.unread !== null}
            {#if foldHeader.unread.mentions > 0}
              <!-- 裸 span 上的 aria-label 在 Chromium 不暴露：无障碍名称由 sr-only 文案承载，
                   数字 span 对读屏隐藏（避免重复朗读），title 保留鼠标悬停提示。 -->
              <span class="sr-only"
                >{t('team.foldedMentions', { count: foldHeader.unread.mentions })}</span
              >
              <span
                class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground"
                title={t('team.foldedMentions', { count: foldHeader.unread.mentions })}
                aria-hidden="true"
                data-testid={`team-server-mention-${group.serverHash}`}
                >@{foldHeader.unread.mentions}</span
              >
            {:else if foldHeader.unread.unread > 0}
              <span class="sr-only"
                >{t('team.foldedUnread', { count: foldHeader.unread.unread })}</span
              >
              <span
                class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] text-primary-foreground"
                title={t('team.foldedUnread', { count: foldHeader.unread.unread })}
                aria-hidden="true"
                data-testid={`team-server-unread-${group.serverHash}`}
                >{foldHeader.unread.unread}</span
              >
            {/if}
          {/if}
          {#if foldHeader.entryCount !== null}
            <span class="sr-only"
              >{t('team.foldedEntryCount', { count: foldHeader.entryCount })}</span
            >
            <span
              class="shrink-0 tabular-nums"
              title={t('team.foldedEntryCount', { count: foldHeader.entryCount })}
              aria-hidden="true"
              data-testid={`team-server-count-${group.serverHash}`}>{foldHeader.entryCount}</span
            >
          {/if}
        </button>
      {/if}
      {#if serverFolded}
        <!-- 折叠中：整组收起，仅保留上面的标题行。 -->
      {:else if !connected}
        {#if !collapsed}
          <p
            class="px-3 py-1.5 text-xs text-muted-foreground"
            data-testid={`team-server-placeholder-${group.serverHash}`}
          >
            {t('team.serverDisconnectedRows')}
          </p>
        {/if}
      {:else if group.rows.length === 0 && !hasRoster(group)}
        {#if !collapsed}
          <p
            class="px-3 py-1.5 text-xs text-muted-foreground"
            data-testid={`team-server-empty-${group.serverHash}`}
          >
            {t('team.serverNoConversations')}
          </p>
        {/if}
      {:else}
        {#if group.rows.length > 0}
          <ul class={collapsed ? 'flex flex-col items-center gap-1' : 'space-y-0.5'}>
            {#each group.rows as entry (entry.source + entry.row.id)}
              {@const view = entry.row}
              {#if collapsed}
                <li>
                  <button
                    type="button"
                    class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-sidebar-accent {SIDEBAR_ROW_ACTIVE_CLASS}"
                    data-active={isActive(entry.source, view.id) ? 'true' : undefined}
                    onclick={() => select(entry.source, view.id)}
                    oncontextmenu={(event) =>
                      openConversationMenu(event, group.serverHash, entry.source, view)}
                    data-testid={`conversation-item-${view.id}`}
                    title={isNamePending(entry.source, view) ? '' : nameOf(entry.source, view)}
                  >
                    {#if view.type === 'dm'}
                      {@const peer = contacts.dmPeerViewOf(entry.source, view.peerPrincipalIds)}
                      <!-- 头像圆缩到 40px，但外层保持 48px 占位：行高与 Bot / 项目组
                           条目一致，不因真人头像变小而塌行。 -->
                      <span class="flex size-12 items-center justify-center">
                        <MemberAvatar
                          name={peer.pending ? '' : peer.title}
                          avatar={peer.avatar}
                          state={peer.state}
                          class="size-10 text-base"
                        />
                      </span>
                    {:else if view.type === 'project'}
                      <ProjectAvatarStack
                        members={view.memberPreviews ?? []}
                        leadBotId={view.leadBotId ?? null}
                        class="size-11"
                      />
                    {:else}
                      <BotAvatar
                        botId={view.directBotId ?? view.id}
                        name={view.bot?.name ?? view.directBotId ?? '?'}
                        avatar={view.bot?.avatar ?? null}
                        accentColor={view.bot?.accentColor ?? null}
                        class="size-12"
                        fallbackClass="text-base"
                      />
                    {/if}
                    {#if view.mentionCount > 0}
                      <span
                        class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground"
                        title={t('team.mentionBadge')}
                        data-testid="mention-badge">@{view.mentionCount}</span
                      >
                    {:else if (view.unreadCount ?? 0) > 0 && !chat.isViewingRef( { source: entry.source, id: view.id } )}
                      <span
                        class="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] text-primary-foreground"
                        data-testid="unread-badge">{view.unreadCount}</span
                      >
                    {/if}
                  </button>
                </li>
              {:else}
                <li>
                  <button
                    type="button"
                    class="flex h-auto w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg p-1 text-left transition-colors
                      hover:bg-sidebar-accent {SIDEBAR_ROW_ACTIVE_CLASS}"
                    data-active={isActive(entry.source, view.id) ? 'true' : undefined}
                    onclick={() => select(entry.source, view.id)}
                    oncontextmenu={(event) =>
                      openConversationMenu(event, group.serverHash, entry.source, view)}
                    data-testid={`conversation-row-${view.id}`}
                  >
                    <span class="relative shrink-0">
                      {#if view.type === 'dm'}
                        {@const peer = contacts.dmPeerViewOf(entry.source, view.peerPrincipalIds)}
                        <!-- 外层 48px 占位 + 内层 40px 头像：行高与其它条目一致。 -->
                        <span class="flex size-12 items-center justify-center">
                          <MemberAvatar
                            name={peer.pending ? '' : peer.title}
                            avatar={peer.avatar}
                            state={peer.state}
                            class="size-10 text-base"
                          />
                        </span>
                      {:else if view.type === 'project'}
                        <ProjectAvatarStack
                          members={view.memberPreviews ?? []}
                          leadBotId={view.leadBotId ?? null}
                          class="size-11"
                        />
                      {:else}
                        <BotAvatar
                          botId={view.directBotId ?? view.id}
                          name={view.bot?.name ?? view.directBotId ?? '?'}
                          avatar={view.bot?.avatar ?? null}
                          accentColor={view.bot?.accentColor ?? null}
                          mask={view.bot?.avatarMask ?? null}
                          padding={view.bot?.avatarPadding ?? null}
                          class="size-12"
                          fallbackClass="text-base"
                        />
                      {/if}
                    </span>
                    <span class="grid min-w-0 flex-1 gap-0.5 text-left leading-tight">
                      <span class="flex items-center justify-between gap-1">
                        <span class="flex min-w-0 items-center gap-1">
                          <span class="truncate text-sm">
                            {#if isNamePending(entry.source, view)}
                              <span
                                class="inline-block h-3.5 w-24 animate-pulse rounded bg-muted align-middle"
                                aria-hidden="true"
                                data-testid="conversation-name-loading"
                              ></span>
                            {:else}
                              {nameOf(entry.source, view)}
                            {/if}
                          </span>
                          <span
                            class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
                            title={t('team.teamBadge')}
                            data-testid="team-badge">{t('team.teamBadge')}</span
                          >
                        </span>
                        {#if view.mentionCount > 0}
                          <span
                            class="shrink-0 rounded-full bg-primary px-1.5 text-[10px] font-medium text-primary-foreground"
                            title={t('team.mentionBadge')}
                            data-testid="mention-badge">@{view.mentionCount}</span
                          >
                        {/if}
                      </span>
                      {#if previewOf(group.serverHash, view).length > 0}
                        {@const teamPreview = parseConversationPreview(
                          previewOf(group.serverHash, view),
                        )}
                        {#if teamPreview.kind === 'task'}
                          <span
                            class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
                          >
                            <ListTodo size={12} class="shrink-0" aria-hidden="true" />
                            <span class="truncate">{teamPreview.text}</span>
                          </span>
                        {:else}
                          <span class="truncate text-xs text-muted-foreground">
                            {teamPreview.text}
                          </span>
                        {/if}
                      {/if}
                    </span>
                    {#if (view.unreadCount ?? 0) > 0 && !chat.isViewingRef( { source: entry.source, id: view.id } )}
                      <span
                        class="shrink-0 rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground"
                        data-testid="unread-badge">{view.unreadCount}</span
                      >
                    {/if}
                  </button>
                </li>
              {/if}
            {/each}
          </ul>
        {/if}

        {#if hasRoster(group)}
          <div class="mt-1 space-y-1" data-testid={`team-roster-${group.serverHash}`}>
            {#if group.roster.bots.length > 0}
              {#if !collapsed}
                <p
                  class="px-2 text-[10px] text-muted-foreground"
                  data-testid={`team-roster-label-bots-${group.serverHash}`}
                >
                  {t('team.rosterBots')}
                </p>
              {/if}
              <ul class={collapsed ? 'flex flex-col items-center gap-1' : 'space-y-0.5'}>
                {#each group.roster.bots as bot (bot.id)}
                  {@render rosterBotRow(bot, teamSourceId(group.serverHash), group.serverHash)}
                {/each}
              </ul>
            {/if}
            {#if group.roster.members.length > 0}
              {#if !collapsed}
                <p
                  class="px-2 text-[10px] text-muted-foreground"
                  data-testid={`team-roster-label-members-${group.serverHash}`}
                >
                  {t('team.rosterMembers')}
                </p>
              {/if}
              <ul class={collapsed ? 'flex flex-col items-center gap-1' : 'space-y-0.5'}>
                {#each group.roster.members as member (member.id)}
                  {@render rosterMemberRow(
                    member,
                    teamSourceId(group.serverHash),
                    group.serverHash,
                  )}
                {/each}
              </ul>
            {/if}
            {#if group.roster.projects.length > 0}
              {#if !collapsed}
                <p
                  class="px-2 text-[10px] text-muted-foreground"
                  data-testid={`team-roster-label-projects-${group.serverHash}`}
                >
                  {t('team.rosterProjects')}
                </p>
              {/if}
              <ul class={collapsed ? 'flex flex-col items-center gap-1' : 'space-y-0.5'}>
                {#each group.roster.projects as project (project.id)}
                  {@render rosterProjectRow(project, teamSourceId(group.serverHash))}
                {/each}
              </ul>
            {/if}
          </div>
        {/if}
      {/if}
    </div>
  {/each}
{/if}
