import type { Bot, Conversation, TeamMember, TeamMemberState } from '@kepcup/shared';
import { isArchivedConversation } from '@kepcup/shared';
import { t } from '$lib/i18n';
import { core } from '$lib/rpc/client.svelte';
import {
  connections,
  serverHashOf,
  teamSourceId,
  type SourceId,
} from '$lib/rpc/connections.svelte';
import { teamContext } from '$lib/features/team/team-context.svelte';
import { markTeamSectionSource } from '$lib/features/team/team-availability';
import {
  setTeamBotCapabilities,
  setTeamMemberId,
  type TeamBotCapabilities,
} from '$lib/features/team/team-bots.svelte';
import { memberProfiles } from '$lib/features/team/member-profiles.svelte';
import { friends } from '$lib/features/team/friends.svelte';
import { syncSelfProfileToSource } from '$lib/features/team/self-profile';
import {
  cachedMemberNameOf,
  forgetMemberNames,
  mergeMemberNames,
  rememberMemberNames,
} from '$lib/features/team/member-name-cache';
import { resolveDmPeerName } from '$lib/features/team/member-name';

const TEAM_ROSTER_FALLBACK_MS = 5_000;
const TEAM_ROSTER_THROTTLE_MS = 30_000;

/**
 * 一个已融合团队来源的通讯录切片（T7 步骤 3，62.04 §1 双源名册）：成员 / 可见
 * Bot / 会话名册与「我」。数据经该来源的 team.bootstrap、team.members.list、
 * bots.list、conversations.all 拉取；事件增量维护。断开时 `connected` 为 false，
 * UI 显示「未连接」占位、不伪造数据。
 */
export interface TeamSourceSlice {
  serverHash: string;
  serverName: string;
  connected: boolean;
  members: TeamMember[];
  /**
   * 成员名册是否已结算（成功加载含空名册，或请求失败）。`dmPeerViewOf` 据此
   * 区分「名册还在路上」与「成员确实没有 displayName」；未结算且无本地名字
   * 缓存时标题只做 pending 占位，左栏渲染骨架而不是先上屏主体 id（2026-11
   * 首帧闪烁修复）。失败也置位：无法再等时回退 id（旧行为），好过无限骨架。
   */
  membersResolved: boolean;
  bots: Bot[];
  conversations: Conversation[];
  self: TeamMember | null;
}

class ContactsState {
  bots = $state<Bot[]>([]);
  /** Bot 名册是否已成功拉取过（未拉取前通讯录 tab 不显示「员工 0」）。 */
  botsLoaded = $state(false);
  /**
   * 通讯录名册里的会话（含已从对话列表移除的归档会话）：项目组一栏用它，
   * Bot 一栏用它标出「这个 Bot 的对话已从列表移除」。
   */
  conversations = $state<Conversation[]>([]);
  /** 名册是否已结算过（成功，或失败按空名册处理；结算后项目组 tab 显示计数）。 */
  rosterLoaded = $state(false);
  #started = false;

  /**
   * 团队成员名册（T5，62.04 §1 融合名册）：数据源是团队上下文的
   * `team.members.list` + member.* 事件（在 team-context 统一拉取与刷新，
   * 通讯录 / @ 候选 / dm 会话头共用同一份）。非团队上下文恒为空数组——
   * 通讯录只有 Bot 与项目组两栏，与现状逐字节一致（休眠验收项）。
   */
  get members(): TeamMember[] {
    return teamContext.active ? teamContext.members : [];
  }

  /** 当前成员（「成员」栏顶部的「我」条目）；非团队上下文为 null。 */
  get self(): TeamMember | null {
    return teamContext.active ? teamContext.member : null;
  }

  /**
   * 团队来源切片（T7 融合视图）：serverHash → 名册。未融合 / 断开时无键或
   * `connected: false`——通讯录团队栏显示「未连接」占位，不伪造数据。
   */
  teamSources = $state<Record<string, TeamSourceSlice>>({});
  #teamStarted = false;
  /** 已接线的连接实例（按实例而非 serverHash：断开重连会换新连接对象）。 */
  readonly #teamWired = new Set<object>();
  readonly #teamUnsubscribers: Array<() => void> = [];
  /** 名册拉取的并发合并（按 serverHash+成员）：同一身份重复触发只打一次 RPC。 */
  readonly #teamRosterInflight = new Map<string, object>();
  /** 名册请求悬挂时的 pending 兜底（侧栏不无限骨架）。 */
  readonly #teamRosterFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 名册外对端触发的补拉节流（按 serverHash，30s）。 */
  readonly #teamRosterRefreshAt = new Map<string, number>();
  /** 被节流抑制后的到期重试（按 serverHash，一次）。 */
  readonly #teamRosterRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 名册成员 id 集合：渲染路径判断「名册外对端」时避免每次线性扫数组。 */
  readonly #teamMemberIds = new Map<string, Set<string>>();

  /** 某来源的团队切片（未融合返回 null）。 */
  teamSliceOf(source: SourceId): TeamSourceSlice | null {
    const hash = serverHashOf(source);
    return hash === null ? null : (this.teamSources[hash] ?? null);
  }

  /** 某来源的团队成员名册（web 团队端点 = teamContext 名册，行为不变）。 */
  teamMembersOf(source: SourceId): TeamMember[] {
    const hash = serverHashOf(source);
    if (hash === null) return teamContext.active ? teamContext.members : [];
    return this.teamSources[hash]?.members ?? [];
  }

  /**
   * 某来源的「我」（web = teamContext.member）。桌面切片在 bootstrap 前 / 失败后
   * 可能只有名册没有 self：按连接当前 memberId 从名册回退，dm 自我会话的标题
   * 与头像才能和侧栏一致。
   */
  teamSelfOf(source: SourceId): TeamMember | null {
    const hash = serverHashOf(source);
    if (hash === null) return teamContext.active ? teamContext.member : null;
    const slice = this.teamSources[hash];
    if (!slice) return null;
    if (slice.self !== null) return slice.self;
    const memberId = connections.get(source).memberId;
    return memberId === null
      ? null
      : (slice.members.find((member) => member.id === memberId) ?? null);
  }

  /**
   * 按来源 + 主体 id 找成员（dm 对端卡片 / 气泡头像）。
   *
   * 名册（team.members.list）可能还没到 / 请求失败；好友切片（team.friends.list）
   * 带同样的成员卡，dm 对端一定在好友栏里——两处数据合并解析，顶部药丸与会话
   * 行复用同一份，不要求药丸再单独拉一次服务端名册。web 团队端点（local）同样
   * 回退好友切片，避免名册未结算时药丸显示主体 id。
   */
  teamMemberById(source: SourceId, memberId: string): TeamMember | null {
    const hash = serverHashOf(source);
    if (hash === null) {
      const fromRoster = teamContext.memberById(memberId);
      if (fromRoster !== null) return fromRoster;
      return friends.slices.local?.friends.find((member) => member.id === memberId) ?? null;
    }
    const slice = this.teamSources[hash];
    const fromRoster = slice?.members.find((member) => member.id === memberId) ?? null;
    if (fromRoster !== null) return fromRoster;
    return friends.slices[hash]?.friends.find((member) => member.id === memberId) ?? null;
  }

  /** 是否已知成员（切片名册 Set / 自己 / 好友切片），渲染路径避免每次扫数组。 */
  #isKnownTeamMember(serverHash: string, memberId: string): boolean {
    const slice = this.teamSources[serverHash];
    const selfId = slice?.self?.id ?? connections.get(teamSourceId(serverHash)).memberId;
    if (memberId === selfId || this.#teamMemberIds.get(serverHash)?.has(memberId) === true) {
      return true;
    }
    return friends.slices[serverHash]?.friends.some((member) => member.id === memberId) ?? false;
  }

  /** 按来源 + Bot id 解析 Bot（团队条目的 Bot 解析按来源查，62.04 §7）。 */
  botAt(source: SourceId, botId: string): Bot | null {
    const hash = serverHashOf(source);
    if (hash === null) return this.bots.find((bot) => bot.id === botId) ?? null;
    return this.teamSources[hash]?.bots.find((bot) => bot.id === botId) ?? null;
  }

  /**
   * dm 会话的对端视图（按来源解析）：web 团队端点（'local'）沿用 teamContext
   * 的解析（T5 行为不变）；团队来源读该来源的名册切片。
   */
  dmPeerViewOf(
    source: SourceId,
    peerPrincipalIds: readonly string[] | null | undefined,
  ): {
    title: string;
    /** true = 名册未结算且无名字缓存，title 是主体 id 占位，不要上屏。 */
    pending: boolean;
    /** 自我会话（不是「对端还没解析出来」）。 */
    self: boolean;
    peerId: string | null;
    avatar: string | null;
    state: TeamMemberState;
    awayNote: string | null;
  } {
    const hash = serverHashOf(source);
    if (hash === null) {
      const view = teamContext.dmPeerView(peerPrincipalIds);
      return { ...view, awayNote: null };
    }
    const self = this.teamSelfOf(source);
    const ids = peerPrincipalIds ?? [];
    const connSelfId = connections.get(source).memberId;
    const membersResolved = this.teamSources[hash]?.membersResolved === true;
    // 切片里的 self 必须与连接当前身份一致才可信（换账号后旧切片可能还没被
    // bootstrap 替换）。identityConsistent 时信任 self；否则只有在连接已带
    // memberId 且它出现在 peer 集合里时才敢用它排除自己。
    // 无法确认自己是谁时不能猜哪个 id 是对端——否则可能把「自己的名字」当
    // 对端名字闪一下（比 id 更误导）。
    const identityConsistent = self === null || connSelfId === null || self.id === connSelfId;
    const consistentSelf = identityConsistent ? self : null;
    const selfId = connSelfId ?? consistentSelf?.id ?? null;
    const selfKnown =
      consistentSelf !== null || (selfId !== null && identityConsistent && ids.includes(selfId));
    if (ids.length > 0 && !selfKnown) {
      return {
        title: ids[0]!,
        // 名册尚未结算时骨架；已结算（bootstrap / 名册失败）则回退主体 id。
        pending: !membersResolved,
        self: false,
        peerId: null,
        avatar: null,
        state: 'offline',
        awayNote: null,
      };
    }
    const peerId = ids.find((id) => id !== selfId) ?? null;
    if (peerId === null) {
      // 自我会话：标题用「我」的当前 / 缓存显示名，都没有才回落「我」文案。
      // 空白 displayName 与解析器同口径，视为没有名字。
      return {
        title:
          (consistentSelf?.displayName ?? '').trim() ||
          (selfId !== null ? cachedMemberNameOf(source, selfId) : null) ||
          t('team.selfConversation'),
        pending: false,
        self: true,
        peerId: null,
        avatar: consistentSelf?.avatar ?? null,
        state: consistentSelf?.state ?? 'offline',
        awayNote: null,
      };
    }
    const peer = this.teamMemberById(source, peerId);
    // 名字优先级：别名 → 名册显示名 → 同步名字缓存 → 主体 id。名册未结算且无
    // 缓存时 pending=true，侧栏据此渲染骨架，不把 id 当名字上屏。
    const name = resolveDmPeerName({
      // 2026-11 dm 右栏：别名 / 替代头像优先（资料已加载时），否则对端显示名 / 头像。
      alias: memberProfiles.aliasOf(source, peerId),
      rosterName: peer?.displayName,
      cachedName: cachedMemberNameOf(source, peerId),
      memberId: peerId,
      rosterResolved: membersResolved,
    });
    return {
      title: name.title,
      pending: name.pending,
      self: false,
      peerId,
      avatar: memberProfiles.avatarOf(source, peerId, peer?.avatar ?? null),
      state: peer?.state ?? 'offline',
      awayNote:
        peer?.state === 'away'
          ? peer.avatarBotName !== undefined
            ? t('team.awayAvatarHandling', { bot: peer.avatarBotName })
            : t('team.dmAwayHint')
          : null,
    };
  }

  /**
   * 名册已结算但 dm 里出现名册外的对端（服务端静默新增成员、没有任何事件）：
   * 由左栏渲染层调用，节流补拉一次名册；新成员随后就能从名册解析出名字。
   */
  ensureRosterFresh(
    source: SourceId,
    peerPrincipalIds: readonly string[] | null | undefined,
  ): void {
    const hash = serverHashOf(source);
    if (hash === null) {
      teamContext.ensureMembersFresh(peerPrincipalIds);
      return;
    }
    const slice = this.teamSources[hash];
    if (slice?.connected !== true || slice.membersResolved !== true) return;
    const missing = (peerPrincipalIds ?? []).some((id) => !this.#isKnownTeamMember(hash, id));
    if (!missing) return;
    const now = Date.now();
    const wait = TEAM_ROSTER_THROTTLE_MS - (now - (this.#teamRosterRefreshAt.get(hash) ?? 0));
    if (wait > 0) {
      // 被节流抑制：登记一次到期重试，安静会话里也能自己收敛。
      if (!this.#teamRosterRetryTimers.has(hash)) {
        const timer = setTimeout(() => {
          this.#teamRosterRetryTimers.delete(hash);
          const current = this.teamSources[hash];
          if (current?.connected !== true || current.membersResolved !== true) return;
          this.#teamRosterRefreshAt.set(hash, Date.now());
          void this.#refreshTeamRoster(hash);
        }, wait);
        this.#teamRosterRetryTimers.set(hash, timer);
      }
      return;
    }
    this.#teamRosterRefreshAt.set(hash, now);
    void this.#refreshTeamRoster(hash);
  }

  /**
   * 打开与某成员的 dm（team.dm.open：既有会话复用，没有则新建），返回会话 id。
   * web 团队端点走 teamContext / core 单例（T5 不变）；团队来源经该来源连接。
   */
  async openDm(targetMemberId?: string): Promise<string | null> {
    if (!teamContext.active) return null;
    // 无参调用（自我会话）发空对象帧：birpc 零参调用在服务端收到 undefined，
    // strictObject 的 optional 字段不豁免整体 undefined（会 INVALID_INPUT）。
    const result = (await core.callTeam(
      'team.dm.open',
      targetMemberId === undefined ? {} : { targetMemberId },
    )) as { conversation: Conversation };
    return result.conversation.id;
  }

  /** 团队来源的 dm：返回带来源的会话引用（调用方 chat.select(ref)）。 */
  async openTeamDm(
    source: SourceId,
    targetMemberId?: string,
  ): Promise<{ source: SourceId; id: string } | null> {
    const hash = serverHashOf(source);
    if (hash === null) return null;
    const conn = connections.get(source);
    if (conn.status !== 'connected') return null;
    try {
      const result = (await conn.callTeam(
        'team.dm.open',
        targetMemberId === undefined ? {} : { targetMemberId },
      )) as { conversation: Conversation };
      return { source, id: result.conversation.id };
    } catch {
      return null;
    }
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#startTeamSources();
    core.onEvent('bot.updated', (payload) => {
      const data = payload as { bot: Bot };
      const index = this.bots.findIndex((b) => b.id === data.bot.id);
      if (index >= 0) {
        this.bots[index] = data.bot;
        this.bots = [...this.bots];
      } else {
        this.bots = [...this.bots, data.bot];
      }
    });
    core.onEvent('bot.deleted', (payload) => {
      const data = payload as { id: string };
      this.bots = this.bots.filter((b) => b.id !== data.id);
    });
    core.onEvent('conversation.updated', (payload) => {
      const data = payload as { conversation: Conversation };
      // Card chats stay out of the address book; bot_direct exchange
      // conversations too (v2.3 — pill detail only); 跨实例委派的隐藏会话
      // （remote_delegation）同样不进通讯录。The dialog session listens on its own.
      if (
        data.conversation.type === 'card' ||
        data.conversation.type === 'bot_direct' ||
        data.conversation.type === 'remote_delegation'
      ) {
        return;
      }
      this.#upsertConversation(data.conversation);
    });
    core.onEvent('conversation.deleted', (payload) => {
      const data = payload as { id: string };
      this.conversations = this.conversations.filter((c) => c.id !== data.id);
    });
  }

  async refresh(): Promise<void> {
    const result = (await core.call('bots.list')) as { bots: Bot[] };
    this.bots = result.bots;
    this.botsLoaded = true;
    try {
      const roster = (await core.call('conversations.all')) as { conversations: Conversation[] };
      this.conversations = roster.conversations;
      this.rosterLoaded = true;
    } catch {
      // 名册拿不到也不该拖垮通讯录：Bot 一栏照常显示，项目组名册按「暂无项目组」
      // 结算（rosterLoaded 置真 → 项目组 tab 显示 0，不无限隐藏计数）。
      this.rosterLoaded = true;
    }
  }

  /** 通讯录里的项目组（含已归档的）。 */
  get projects(): Conversation[] {
    return this.conversations.filter((c) => c.type === 'project');
  }

  /** 某个 Bot 的直聊是否已从对话列表移除（归档）。 */
  isChatArchived(botId: string): boolean {
    return this.archivedChatOf(botId) !== undefined;
  }

  /** 某个 Bot 已归档的直聊（恢复它用）。 */
  archivedChatOf(botId: string): Conversation | undefined {
    return this.conversations.find(
      (c) => c.type === 'direct' && c.directBotId === botId && isArchivedConversation(c),
    );
  }

  #upsertConversation(conversation: Conversation): void {
    const index = this.conversations.findIndex((c) => c.id === conversation.id);
    if (index >= 0) {
      this.conversations[index] = { ...this.conversations[index], ...conversation };
      this.conversations = [...this.conversations];
    } else {
      this.conversations = [conversation, ...this.conversations];
    }
  }

  async create(profile: Bot['profile']): Promise<Bot> {
    const result = (await core.call('bots.create', { profile })) as { bot: Bot };
    return result.bot;
  }

  /**
   * `base`：表单是从哪一版 Profile 改出来的。给了就由 core 与最新 Profile 三方合并，表单没碰的
   * 字段（如 Bot 刚直改的模型、设置卡刚收回的 MCP）不会被过期表单覆盖（D89 审查修复）。
   */
  async update(id: string, profile: Bot['profile'], base?: Bot['profile'] | null): Promise<Bot> {
    const result = (await core.call('bots.update', {
      id,
      profile,
      ...(base !== undefined && base !== null ? { base } : {}),
    })) as { bot: Bot };
    return result.bot;
  }

  /** Projects this bot currently leads (deleting it is blocked until replaced). */
  async deletionPreview(id: string): Promise<{
    conversations: number;
    messages: number;
    memoryItems: number;
    wikiPages: number;
    skills: number;
    ledProjects: Array<{ id: string; title: string | null }>;
    /** D154: Bot Home occupancy; `homeTruncated` marks an approximate scan. */
    homeBytes: number;
    homeFiles: number;
    homeTruncated: boolean;
  }> {
    return (await core.call('bots.deletionPreview', { id })) as {
      conversations: number;
      messages: number;
      memoryItems: number;
      wikiPages: number;
      skills: number;
      ledProjects: Array<{ id: string; title: string | null }>;
      homeBytes: number;
      homeFiles: number;
      homeTruncated: boolean;
    };
  }

  async remove(id: string): Promise<void> {
    await core.call('bots.delete', { id });
  }

  // --- 团队来源切片（T7 融合视图） ----------------------------------------------

  #startTeamSources(): void {
    if (this.#teamStarted) return;
    this.#teamStarted = true;
    this.#teamUnsubscribers.push(connections.onSourcesChanged(() => this.#wireTeamSources()));
    this.#wireTeamSources();
    // 回到前台时补一次各来源名册：静默新增成员没有任何事件，界面重新可见
    // 是天然的收敛点（断开的来源跳过，重连后 onConnected 会自己拉）。
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        for (const source of connections.sources()) {
          const hash = serverHashOf(source);
          if (hash !== null && this.teamSources[hash]?.connected === true) {
            void this.#refreshTeamRoster(hash);
          }
        }
      });
    }
  }

  #wireTeamSources(): void {
    for (const source of connections.sources()) {
      const hash = serverHashOf(source);
      if (hash === null) continue;
      const conn = connections.get(source);
      if (this.#teamWired.has(conn)) continue;
      this.#teamWired.add(conn);
      this.#teamUnsubscribers.push(
        conn.onConnected(() => {
          // 新连接：旧连接上可能悬挂的名册请求 / 兜底计时作废，允许立即重拉。
          for (const key of [...this.#teamRosterInflight.keys()]) {
            if (key.startsWith(`${hash}:`)) this.#teamRosterInflight.delete(key);
          }
          const fallbackTimer = this.#teamRosterFallbackTimers.get(hash);
          if (fallbackTimer !== undefined) {
            clearTimeout(fallbackTimer);
            this.#teamRosterFallbackTimers.delete(hash);
          }
          this.#teamRosterRefreshAt.delete(hash);
          void this.#refreshTeamSource(hash);
        }),
      );
      this.#teamUnsubscribers.push(
        conn.onTeamEvent('member.presenceChanged', (payload) => {
          const data = payload as { memberId: string; state: TeamMemberState; lastSeenAt?: number };
          this.#patchTeamPresence(hash, data.memberId, data.state, data.lastSeenAt);
        }),
      );
      // updated / disabled 只带 memberId：重拉名册收敛（同 teamContext 的约定）。
      this.#teamUnsubscribers.push(
        conn.onTeamEvent('member.updated', () => void this.#refreshTeamRoster(hash)),
      );
      this.#teamUnsubscribers.push(
        conn.onTeamEvent('member.disabled', () => void this.#refreshTeamRoster(hash)),
      );
      // 新成员的 dm 会话先于名册到达（服务端建成员不广播事件）：会话里出现
      // 切片名册外的对端时补拉一次名册，避免该行一直回退主体 id。
      this.#teamUnsubscribers.push(
        conn.onEvent('conversation.updated', (payload) => {
          const data = payload as { conversation: Conversation };
          if (data.conversation.type !== 'dm') return;
          const slice = this.teamSources[hash];
          if (slice?.connected !== true) return;
          const ids = data.conversation.peerPrincipalIds ?? [];
          // 只在新成员首次出现时补拉，并走 30s 节流；好友切片里已有的人
          // 不算缺失（团队药丸 / 左栏都复用好友数据）。
          this.ensureRosterFresh(source, ids);
        }),
      );
      if (conn.status === 'connected') void this.#refreshTeamSource(hash);
    }
    // 来源不再活跃（融合关闭 / 登出 / 服务器移除）：丢切片。名字缓存只在
    // 服务器条目确实被移除时删——启用开关关闭或登出后重新打开时，持久名字表
    // 还要用于首帧，不能白丢。
    for (const hash of Object.keys(this.teamSources)) {
      if (!connections.sources().includes(teamSourceId(hash))) {
        const next = { ...this.teamSources };
        delete next[hash];
        this.teamSources = next;
        markTeamSectionSource(hash, false);
        this.#teamMemberIds.delete(hash);
        const retryTimer = this.#teamRosterRetryTimers.get(hash);
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer);
          this.#teamRosterRetryTimers.delete(hash);
        }
        if (connections.serverOf(hash) === null) {
          forgetMemberNames(teamSourceId(hash));
          this.#teamRosterRefreshAt.delete(hash);
          const timer = this.#teamRosterFallbackTimers.get(hash);
          if (timer !== undefined) {
            clearTimeout(timer);
            this.#teamRosterFallbackTimers.delete(hash);
          }
        }
      }
    }
  }

  async #refreshTeamSource(serverHash: string): Promise<void> {
    const source = teamSourceId(serverHash);
    const conn = connections.get(source);
    // 新一次 bootstrap：上一身份 / 上一连接可能还挂着的兜底计时作废，
    // 避免它把新切片的 membersResolved 提前结算。
    const staleFallback = this.#teamRosterFallbackTimers.get(serverHash);
    if (staleFallback !== undefined) {
      clearTimeout(staleFallback);
      this.#teamRosterFallbackTimers.delete(serverHash);
    }
    try {
      const bootstrap = (await conn.callTeam('team.bootstrap')) as {
        member: TeamMember;
        server: { name: string };
        /** B1 契约的可选字段：旧服务端缺省 → null 降级（member-bots B4）。 */
        botCapabilities?: TeamBotCapabilities;
      };
      // 桌面融合来源的成员 Bot 能力面（B4 审查期合并校正：与 team-context 的
      // web 路径同款）——不写则桌面端建 Bot 对话框降级（无公共档 / 无配额）。
      setTeamBotCapabilities(source, bootstrap.botCapabilities ?? null);
      setTeamMemberId(source, bootstrap.member.id);
      // bootstrap 只带自己的卡：先合并进名字缓存（名册拉取失败时 dm 条目也不闪 id）。
      mergeMemberNames(source, [bootstrap.member]);
      const slice: TeamSourceSlice = {
        serverHash,
        serverName: bootstrap.server.name,
        connected: true,
        members: [bootstrap.member],
        membersResolved: false,
        bots: [],
        conversations: [],
        self: bootstrap.member,
      };
      this.teamSources = { ...this.teamSources, [serverHash]: slice };
      this.#teamMemberIds.set(serverHash, new Set([bootstrap.member.id]));
      markTeamSectionSource(serverHash, true);
      // 本机已设置的头像 / 显示名推到该服务器（服务端是成员卡的唯一真实源；
      // 只在有差异时写，避免每次重连都广播 member.updated）。
      void syncSelfProfileToSource(source, bootstrap.member).catch(() => undefined);
      await Promise.all([this.#refreshTeamRoster(serverHash), this.#refreshTeamBots(serverHash)]);
    } catch {
      // 断开 / 未认证：切片转「未连接」占位（保留空骨架，不伪造数据）。
      // 能力面一并撤空（team-context.reset 的同款语义）；成员 id 置空后
      // selfMemberIdOf 回落连接自带的 memberId（可能仍是上次登录的值）。
      setTeamBotCapabilities(source, null);
      setTeamMemberId(source, null);
      const existing = this.teamSources[serverHash];
      this.teamSources = {
        ...this.teamSources,
        [serverHash]: {
          serverHash,
          serverName: existing?.serverName ?? '',
          connected: false,
          members: [],
          // 名册已无法再等：结算 pending，dm 药丸 / 左栏回退缓存或主体 id，
          // 不能无限骨架（重连成功后 #refreshTeamRoster 会重新置 true）。
          membersResolved: true,
          bots: [],
          conversations: [],
          self: null,
        },
      };
      this.#teamMemberIds.delete(serverHash);
    }
  }

  async #refreshTeamRoster(serverHash: string): Promise<void> {
    if (this.teamSources[serverHash]?.connected !== true) return;
    const conn = connections.get(teamSourceId(serverHash));
    const memberId = conn.memberId;
    // 按「服务器 + 当前成员」合并：同一身份重复触发只打一次 RPC；换账号后
    // 新身份不会被旧请求的在途标记挡住（旧响应也不会回填到新身份）。
    const requestKey = `${serverHash}:${memberId ?? ''}`;
    if (this.#teamRosterInflight.has(requestKey)) return;
    const requestToken = {};
    this.#teamRosterInflight.set(requestKey, requestToken);
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingSlice = this.teamSources[serverHash];
    if (
      pendingSlice?.connected === true &&
      !pendingSlice.membersResolved &&
      !this.#teamRosterFallbackTimers.has(serverHash)
    ) {
      const timer = setTimeout(() => {
        if (this.#teamRosterFallbackTimers.get(serverHash) === timer) {
          this.#teamRosterFallbackTimers.delete(serverHash);
        }
        // 请求可能永远悬挂（传输层丢帧）：释放本次请求的槽位，后续
        // onConnected / visibility / 事件可以重新发起。
        if (this.#teamRosterInflight.get(requestKey) === requestToken) {
          this.#teamRosterInflight.delete(requestKey);
        }
        const current = this.teamSources[serverHash];
        if (current?.connected === true && !current.membersResolved) {
          this.teamSources[serverHash] = { ...current, membersResolved: true };
        }
      }, TEAM_ROSTER_FALLBACK_MS);
      fallbackTimer = timer;
      this.#teamRosterFallbackTimers.set(serverHash, timer);
    }
    try {
      const result = (await conn.callTeam('team.members.list')) as { members: TeamMember[] };
      if (connections.get(teamSourceId(serverHash)).memberId !== memberId) return;
      // 并行刷新（roster / bots）互不覆盖：合并基于当时的最新切片。
      const current = this.teamSources[serverHash];
      if (current?.connected === true) {
        // 先写同步名字缓存再翻 membersResolved：左栏首帧读到的就是这份名册，
        // 不会出现「名册已就绪但缓存还是旧表」的中间态。
        rememberMemberNames(teamSourceId(serverHash), result.members);
        this.#teamMemberIds.set(serverHash, new Set(result.members.map((member) => member.id)));
        // 自己的成员卡也随名册收敛（桌面融合来源的头像 / 显示名由本机身份推上
        // 服务端，member.updated 回来后 self 必须一起换，左栏「我」才不挂旧图）。
        const self =
          current.self === null
            ? null
            : (result.members.find((member) => member.id === current.self?.id) ?? current.self);
        this.teamSources[serverHash] = {
          ...current,
          members: result.members,
          membersResolved: true,
          self,
        };
      }
    } catch {
      // 名册拉取失败保留旧快照（重连后 onConnected 再收敛）；标记已结算，
      // 不让左栏 skeleton 无限等下去（回退主体 id 是旧行为）。
      const current = this.teamSources[serverHash];
      if (current?.connected === true && !current.membersResolved) {
        this.teamSources[serverHash] = { ...current, membersResolved: true };
      }
    } finally {
      if (this.#teamRosterInflight.get(requestKey) === requestToken) {
        this.#teamRosterInflight.delete(requestKey);
      }
      if (
        fallbackTimer !== null &&
        this.#teamRosterFallbackTimers.get(serverHash) === fallbackTimer
      ) {
        clearTimeout(fallbackTimer);
        this.#teamRosterFallbackTimers.delete(serverHash);
      }
    }
  }

  /**
   * 团队来源的 Bot / 会话名单即时刷新（成员面 Bot 删除后让通讯录团队栏同步收敛；
   * 断开 / 非团队来源为 no-op）。
   */
  async refreshTeamSlice(source: SourceId): Promise<void> {
    const hash = serverHashOf(source);
    if (hash === null || this.teamSources[hash]?.connected !== true) return;
    await this.#refreshTeamBots(hash);
  }

  async #refreshTeamBots(serverHash: string): Promise<void> {
    if (this.teamSources[serverHash]?.connected !== true) return;
    const conn = connections.get(teamSourceId(serverHash));
    try {
      const [botsResult, rosterResult] = (await Promise.all([
        conn.call('bots.list') as Promise<{ bots: Bot[] }>,
        conn.call('conversations.all') as Promise<{ conversations: Conversation[] }>,
      ])) as [{ bots: Bot[] }, { conversations: Conversation[] }];
      const current = this.teamSources[serverHash];
      if (current?.connected === true) {
        this.teamSources[serverHash] = {
          ...current,
          bots: botsResult.bots,
          conversations: rosterResult.conversations,
        };
      }
    } catch {
      // Bot 名册失败保留旧快照。
    }
  }

  #patchTeamPresence(
    serverHash: string,
    memberId: string,
    state: TeamMemberState,
    lastSeenAt?: number,
  ): void {
    const slice = this.teamSources[serverHash];
    if (!slice) return;
    // 名册里没有的成员（刚加入 / 上一次名册过期）：presence 事件是唯一能触发
    // 收敛的信号，走节流补拉，别让新 dm 对端一直显示主体 id（已知成员会被
    // ensureRosterFresh 直接短路）。
    this.ensureRosterFresh(teamSourceId(serverHash), [memberId]);
    const patch = (member: TeamMember): TeamMember =>
      member.id === memberId
        ? { ...member, state, ...(lastSeenAt === undefined ? {} : { lastSeenAt }) }
        : member;
    this.teamSources[serverHash] = {
      ...slice,
      members: slice.members.map(patch),
      self: slice.self !== null ? patch(slice.self) : null,
    };
  }
}

export const contacts = new ContactsState();
