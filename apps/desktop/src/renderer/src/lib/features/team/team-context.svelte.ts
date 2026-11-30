import type { TeamMember, TeamMemberState } from '@kepcup/shared';
import { teamBootstrapSchema } from '@kepcup/shared';
import { t } from '$lib/i18n';
import { core } from '$lib/rpc/client.svelte';
import { isTeamHidden, setTeamHiddenSurfaces } from './surface-gate';
import { markTeamSectionSource } from './team-availability';
import { setTeamBotCapabilities, setTeamMemberId } from './team-bots.svelte';
import { memberProfiles } from './member-profiles.svelte';
import { friends } from './friends.svelte';
import {
  cachedLocalViewerId,
  cachedMemberNameOf,
  clearMemberNameMemory,
  mergeMemberNames,
  rememberLocalViewerId,
  rememberMemberNames,
} from './member-name-cache';
import { resolveDmPeerName } from './member-name';

const MEMBERS_FALLBACK_MS = 5_000;
const MEMBERS_REFRESH_THROTTLE_MS = 30_000;

/**
 * 团队上下文（T5 步骤 2，62.08 §3 / 62.04 §7）：渲染层与团队服务器会话的
 * 响应式视图——我是谁（成员）、服务器信息、被隐藏的入口（surfaces）、成员
 * 名册与在线状态。
 *
 * 休眠铁律（逐 PR 验收项）：`begin()` 只在团队端点被识别后调用（whoami 探测
 * 或登录响应携带 `member`，见 gate.svelte.ts）。非团队上下文里 `active` 恒为
 * false、名册恒为空数组、`isTeamHidden` 恒为 false——所有消费点（设置分区
 * 过滤、endpointSupports、通讯录成员栏、气泡分侧）的行为与未接团队服务器时
 * 完全一致。
 *
 * bootstrap 失败（权限被拒 / 断线 / 非 P0 服务器）时保持休眠不报错：体验层
 * 门控只是增强，真正的边界在团队服务器的成员方法策略（未归类即拒绝）。
 * 连接恢复（core.onConnected）后自动重试，事件（member.*）驱动增量刷新。
 */
class TeamContextState {
  /** 团队会话已建立（bootstrap 成功）。非团队端点恒 false。 */
  #active = $state(false);
  /**
   * 团队端点已确认（探测 / 登录响应带 member）——与 begin() 同步置位，不等
   * bootstrap。`active` 要等 team.bootstrap RPC 成功才翻转，App 首屏 bootstrap
   * 与之并行竞速：settings / permissions 等 store 需要在首屏就拿到「这是团队
   * 服务器」的确定答案（跳过 admin-plane 方法），用这个。
   */
  #endpointIsTeam = $state(false);
  /** 当前成员（团队身份）；自我会话、气泡分侧、@ 候选排除都用它。 */
  #member = $state<TeamMember | null>(null);
  /** 团队服务器显示名（通讯录「成员」栏标题等展示用）。 */
  serverName = $state('');
  /** 授权上限（C14，P0 仅记录，P1 权限菜单消费）。 */
  permissionCeiling = $state<string | null>(null);
  /**
   * 成员名册（`team.members.list` + member.* 事件增量维护，含自己）。
   * 通讯录「成员」栏与 @ 候选的数据源；非团队上下文恒空数组。
   */
  members = $state<TeamMember[]>([]);
  /**
   * 名册是否已结算（成功加载含空名册，或请求失败）。dm 标题解析据此区分
   * 「名册还在路上」与「成员确实没有 displayName」；未结算且无本地名字缓存时
   * 标题只做 pending 占位，左栏渲染骨架而不是先上屏主体 id（2026-11 首帧闪烁
   * 修复）。失败也置位：无法再等时回退 id（旧行为），好过无限骨架。
   */
  membersResolved = $state(false);

  get active(): boolean {
    return this.#active;
  }

  set active(value: boolean) {
    this.#active = value;
    this.#notifyIdentityChanged();
  }

  get endpointIsTeam(): boolean {
    return this.#endpointIsTeam;
  }

  set endpointIsTeam(value: boolean) {
    this.#endpointIsTeam = value;
    this.#notifyIdentityChanged();
  }

  get member(): TeamMember | null {
    return this.#member;
  }

  set member(value: TeamMember | null) {
    this.#member = value;
    this.#notifyIdentityChanged();
  }

  // Plain Set: listener registry, not UI state.
  readonly #identityListeners = new Set<() => void>();
  #lastIdentitySignature = this.#identitySignature();

  #started = false;
  #bound = false;
  #refreshing = false;
  /** 名册拉取的并发合并：会话 / presence 事件可能在同一窗口触发多次。 */
  #membersInflight: Promise<void> | null = null;
  /** 名册外对端触发的补拉节流（30s），避免渲染路径反复打 RPC。 */
  #lastMembersRefreshAt = 0;
  /** 被节流抑制后的到期重试（一次），避免安静会话里永远等下一次无关事件。 */
  #membersRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** 名册成员 id 集合：渲染路径判断「名册外对端」时避免每次线性扫数组。 */
  #memberIds = new Set<string>();
  /** 节流窗口内仍缺失的对端 id，到期重试时复查（避免无谓 RPC）。 */
  #pendingMissingPeerIds = new Set<string>();
  /** 连接代际：reset() / onConnected 递增，丢弃旧连接上发出的回填。 */
  #generation = 0;
  /** 名册请求悬挂时的 pending 兜底（避免侧栏 / 药丸无限骨架）。 */
  #membersFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  /** Subscribe to endpoint/member identity changes, including pending bootstrap transitions. */
  onIdentityChanged(listener: () => void): () => void {
    this.#identityListeners.add(listener);
    return () => this.#identityListeners.delete(listener);
  }

  #identitySignature(): string {
    if (!this.#endpointIsTeam && !this.#active) return 'personal';
    const memberId = this.#active ? (this.#member?.id ?? null) : null;
    return memberId === null ? 'team:pending' : `team:${memberId}`;
  }

  #notifyIdentityChanged(): void {
    const signature = this.#identitySignature();
    if (signature === this.#lastIdentitySignature) return;
    this.#lastIdentitySignature = signature;
    for (const listener of [...this.#identityListeners]) listener();
  }

  /**
   * 团队端点已确认（探测 / 登录响应带 member）。幂等；此后每次连接建立都会
   * 自动拉取 bootstrap。仅由登录门（gate.svelte.ts）调用。
   *
   * `memberId` 是探测 / 登录响应已经给出的当前成员：先同步记下，首帧解析 dm
   * 对端时就能区分「自己」与「对方」，不必等 bootstrap（换账号登录时也立即
   * 覆盖旧 viewer id，避免拿上一个账号的 id 猜自己）。
   */
  begin(memberId?: string): void {
    if (memberId !== undefined && memberId.length > 0) rememberLocalViewerId(memberId);
    if (this.#started) return;
    this.#started = true;
    // 同步确认端点身份（不等 bootstrap，见 endpointIsTeam 注释）。
    this.endpointIsTeam = true;
    // T7：「团队」设置分区在 web 团队端点出现（离开态 / 免打扰 / 用量）。
    markTeamSectionSource('local', true);
    this.#bind();
    // 已连接的会话（登录前 Cookie 就在）不会再触发 onConnected：直接试一次。
    void this.#refresh();
  }

  /**
   * 会话失效 / 登出：回到休眠态（团队面全部消失，同非团队上下文）。`#started`
   * 一并复位——同一页面内重新登录（不刷新）后 `begin()` 要能再次拉起团队上下文。
   */
  reset(): void {
    this.endpointIsTeam = false;
    this.active = false;
    this.member = null;
    this.serverName = '';
    this.permissionCeiling = null;
    // 成员 Bot 面（B4 子域 B）：会话失效即撤空 store 里的能力面与成员 id。
    setTeamBotCapabilities('local', null);
    setTeamMemberId('local', null);
    setTeamHiddenSurfaces([]);
    this.members = [];
    this.membersResolved = false;
    markTeamSectionSource('local', false);
    // 成员资料 / 私有备注的内存缓存随会话失效；持久缓存按 viewer 分区保留。
    memberProfiles.reset();
    // 名字缓存只丢进程内快照（持久缓存下次读取时再懒加载，重新登录仍可首帧命中）；
    // 身份 id 一并清掉：登出后换账号登录时不能拿旧账号的 id 猜「自己」。
    clearMemberNameMemory('local');
    rememberLocalViewerId(null);
    this.#started = false;
    this.#refreshing = false;
    this.#membersInflight = null;
    this.#lastMembersRefreshAt = 0;
    this.#memberIds.clear();
    this.#pendingMissingPeerIds.clear();
    this.#generation += 1;
    if (this.#membersRetryTimer !== null) {
      clearTimeout(this.#membersRetryTimer);
      this.#membersRetryTimer = null;
    }
    if (this.#membersFallbackTimer !== null) {
      clearTimeout(this.#membersFallbackTimer);
      this.#membersFallbackTimer = null;
    }
  }

  #bind(): void {
    if (this.#bound) return;
    this.#bound = true;
    core.onConnected(() => {
      // 新连接代际：旧连接上可能悬挂的 bootstrap / 名册请求作废，且允许立即
      // 重试（登录页 begin 早于 WS 建立时，首帧会被 post 静默丢弃）。
      this.#generation += 1;
      this.#refreshing = false;
      this.#membersInflight = null;
      this.#lastMembersRefreshAt = 0;
      if (this.#membersRetryTimer !== null) {
        clearTimeout(this.#membersRetryTimer);
        this.#membersRetryTimer = null;
      }
      if (this.#membersFallbackTimer !== null) {
        clearTimeout(this.#membersFallbackTimer);
        this.#membersFallbackTimer = null;
      }
      void this.#refresh();
    });
    core.onTeamEvent('member.presenceChanged', (payload) => {
      const data = payload as { memberId: string; state: TeamMemberState; lastSeenAt?: number };
      this.#patchPresence(data.memberId, data.state, data.lastSeenAt);
    });
    // updated / disabled 都只带 memberId：按设计约定直接重拉名册收敛。
    core.onTeamEvent('member.updated', () => void this.#refreshMembers());
    core.onTeamEvent('member.disabled', () => void this.#refreshMembers());
    // 新成员的 dm 会话先于名册到达（服务端建成员不广播事件）：会话里出现
    // 名册外的对端时补拉一次名册，避免该行一直回退主体 id。
    core.onEvent('conversation.updated', (payload) => {
      if (!this.active) return;
      const data = payload as {
        conversation: { type?: string; peerPrincipalIds?: readonly string[] | null };
      };
      if (data.conversation.type !== 'dm') return;
      const ids = data.conversation.peerPrincipalIds ?? [];
      // 走节流补拉（30s），不要把每条消息 / 运行状态更新都变成一次
      // team.members.list；好友切片里已有的人也不算缺失。
      this.ensureMembersFresh(ids);
    });
    // 回到前台时补一次：静默新增成员没有任何事件，界面重新可见是天然的收敛点。
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (this.active) void this.#refreshMembers();
        else void this.#refresh();
      });
    }
  }

  /** 拉取 bootstrap 并填充上下文；失败保持现状（休眠或上次成功的快照）。 */
  async #refresh(): Promise<void> {
    // 登出 reset 后 onConnected / visibility 仍会回调：没有 begin 就不复活。
    if (!this.#started) return;
    // 登录门在 WS 建立前就会 begin()：此时传输层会静默丢弃帧、调用悬挂到
    // birpc 超时。没连上就不进入刷新（也不占用 #refreshing），等 onConnected
    // 或回到前台再拉。
    if (core.connection !== 'connected') return;
    if (this.#refreshing) return;
    this.#refreshing = true;
    const generation = this.#generation;
    const fallback = this.#armMembersFallback(generation);
    try {
      const bootstrap = teamBootstrapSchema.parse(
        (await core.callTeam('team.bootstrap')) as unknown,
      );
      // reset() 之后才回来的旧响应：丢弃，不能把休眠态重新置活。
      if (generation !== this.#generation) return;
      this.active = true;
      this.member = bootstrap.member;
      // bootstrap 只带自己的卡：先合并进名字缓存，名册拉取失败时 dm 条目也不闪 id。
      mergeMemberNames('local', [bootstrap.member]);
      // 记下自己的成员 id：下次启动首帧据此区分 dm 的自我会话与对端。
      rememberLocalViewerId(bootstrap.member.id);
      // 2026-11 dm 右栏：备注缓存的持久分区按 viewer 隔离；bootstrap 后补拉
      // 一次全部备注（连接可能早于登录门完成，memberProfiles.start 的首拉会失败）。
      memberProfiles.setLocalViewer(bootstrap.member.id);
      void memberProfiles.loadAnnotations('local');
      this.serverName = bootstrap.server.name;
      this.permissionCeiling = bootstrap.permissionCeiling;
      // 成员 Bot 面（B4 子域 B，B1 契约）：bootstrap 带 botCapabilities 才有
      // 能力值，旧服务端缺省字段按 null 降级（无公共 Bot 入口、不显配额）；
      // 成员 id 一并写入 store（web 端点 source='local'，连接层拿不到）。
      setTeamBotCapabilities('local', bootstrap.botCapabilities ?? null);
      setTeamMemberId('local', bootstrap.member.id);
      setTeamHiddenSurfaces(bootstrap.surfaces.hidden);
      // bootstrap 里的 conversations 是会话视图快照：左栏/通讯录统一走既有
      // conversations.list 路径，这里不落 store。
      await this.#refreshMembers();
    } catch {
      // 服务器拒绝 / 断线：体验层保持现状。首次失败即保持休眠（active=false）。
      // 只有真正连上后的失败才结算名册（无法再等，dm 回退缓存 / 主体 id）；
      // 连接建立前的 `not connected` 是登录门的预期试探，若也结算，冷启动首帧
      // 就会在名册到达前直接上屏主体 id，把本次要修的 id→名字闪烁重新引回来。
      if (generation === this.#generation && core.connection === 'connected') {
        this.membersResolved = true;
      }
    } finally {
      if (generation === this.#generation) this.#refreshing = false;
      this.#clearMembersFallback(fallback);
    }
  }

  /** 名册拉取（并发合并：同一窗口的会话 / presence 事件只打一次 RPC）。 */
  #refreshMembers(): Promise<void> {
    const inFlight = this.#membersInflight;
    if (inFlight !== null) return inFlight;
    const generation = this.#generation;
    const fallback = this.#armMembersFallback(generation);
    const run = this.#loadMembers();
    this.#membersInflight = run;
    void run.finally(() => {
      if (this.#membersInflight === run) this.#membersInflight = null;
      this.#clearMembersFallback(fallback);
    });
    return run;
  }

  /**
   * 名册请求 / bootstrap 悬挂时的 pending 兜底。每个 run 只清自己的 timer id，
   * 旧代 run 的 finally 不会误清新代刚武装的兜底。
   */
  #armMembersFallback(generation: number): ReturnType<typeof setTimeout> | null {
    if (this.membersResolved || this.#membersFallbackTimer !== null) return null;
    const timer = setTimeout(() => {
      if (this.#membersFallbackTimer !== timer) return;
      this.#membersFallbackTimer = null;
      if (generation !== this.#generation) return;
      // 无法再等：结算 pending，并释放可能永远悬挂的请求槽位；后续
      // onConnected / visibility 可以重新发起，不会一直被旧 promise 挡住。
      this.membersResolved = true;
      this.#membersInflight = null;
      this.#refreshing = false;
    }, MEMBERS_FALLBACK_MS);
    this.#membersFallbackTimer = timer;
    return timer;
  }

  #clearMembersFallback(timer: ReturnType<typeof setTimeout> | null): void {
    if (timer === null || this.#membersFallbackTimer !== timer) return;
    clearTimeout(timer);
    this.#membersFallbackTimer = null;
  }

  async #loadMembers(): Promise<void> {
    const generation = this.#generation;
    try {
      const result = (await core.callTeam('team.members.list')) as { members: TeamMember[] };
      if (generation !== this.#generation || !this.active) return;
      // 先写同步名字缓存再翻 membersResolved：首帧读到的就是这份名册，不会出现
      // 「名册已就绪但缓存还是旧表」的中间态。
      rememberMemberNames('local', result.members);
      this.#memberIds = new Set(result.members.map((member) => member.id));
      this.#pendingMissingPeerIds.clear();
      this.members = result.members;
      this.membersResolved = true;
      // 自己的成员卡一并收敛（updateSelf 改显示名 / 头像后 member.updated 只带
      // id，名册重拉是唯一事实源；bootstrap 之外不再原地旧值）。
      const self =
        this.member?.id !== undefined
          ? (result.members.find((entry) => entry.id === this.member?.id) ?? null)
          : null;
      if (self !== null) this.member = self;
    } catch {
      // 名册拉取失败保留旧快照（断线重连后 onConnected 会再收敛）；标记已结算，
      // 不让首帧 skeleton 无限等下去（回退主体 id 是旧行为）。
      if (generation === this.#generation && this.active) this.membersResolved = true;
    }
  }

  #patchPresence(memberId: string, state: TeamMemberState, lastSeenAt?: number): void {
    // 名册里没有的成员（刚加入 / 上一次名册过期）：presence 事件是唯一能触发
    // 收敛的信号，走节流补拉，别让新 dm 对端一直显示主体 id。
    if (!this.#isKnownMember(memberId)) this.ensureMembersFresh([memberId]);
    const patch = (entry: TeamMember): TeamMember =>
      entry.id === memberId
        ? { ...entry, state, ...(lastSeenAt === undefined ? {} : { lastSeenAt }) }
        : entry;
    this.members = this.members.map(patch);
    if (this.member?.id === memberId) {
      this.member = { ...this.member, state, ...(lastSeenAt === undefined ? {} : { lastSeenAt }) };
    }
  }

  /**
   * 入口门控判定（T5 步骤 3）：代理到共享的 surface-gate（被隐藏 id 集合）。
   * 非团队上下文（集合为空）恒 false——所有调用点在休眠时零行为变化。
   */
  isTeamHidden(id: string): boolean {
    return isTeamHidden(id);
  }

  /**
   * 按主体 id 找成员（气泡头像 / dm 对端卡片）；找不到（已禁用等）返回 null。
   * 名册（team.members.list）未到 / 失败时回退好友切片（team.friends.list）：
   * 顶部药丸与侧栏复用同一份成员卡，不靠药丸单独再拉服务端名册。
   */
  memberById(id: string): TeamMember | null {
    if (this.member?.id === id) return this.member;
    const fromRoster = this.members.find((member) => member.id === id) ?? null;
    if (fromRoster !== null) return fromRoster;
    return friends.slices.local?.friends.find((member) => member.id === id) ?? null;
  }

  /** 成员在线状态；非团队上下文（无成员）恒 offline。 */
  memberState(id: string): TeamMemberState {
    return this.memberById(id)?.state ?? 'offline';
  }

  /** 是否已知成员（名册 / 自己 / 好友切片），渲染路径用 Set 避免每次扫数组。 */
  #isKnownMember(id: string): boolean {
    if (this.member?.id === id || this.#memberIds.has(id)) return true;
    return friends.slices.local?.friends.some((member) => member.id === id) ?? false;
  }

  /**
   * 名册已结算但 dm 里出现名册外的对端（服务端静默新增成员、没有任何事件）：
   * 由左栏渲染层调用，节流补拉一次名册；新成员随后就能从名册解析出名字。
   * 被节流抑制时登记一次到期重试，避免安静会话里永远等下一次无关事件。
   */
  ensureMembersFresh(peerPrincipalIds: readonly string[] | null | undefined): void {
    if (!this.active || !this.membersResolved) return;
    const missing = (peerPrincipalIds ?? []).filter((id) => !this.#isKnownMember(id));
    if (missing.length === 0) return;
    for (const id of missing) this.#pendingMissingPeerIds.add(id);
    const now = Date.now();
    const wait = MEMBERS_REFRESH_THROTTLE_MS - (now - this.#lastMembersRefreshAt);
    if (wait > 0) {
      if (this.#membersRetryTimer === null) {
        this.#membersRetryTimer = setTimeout(() => {
          this.#membersRetryTimer = null;
          if (!this.active || !this.membersResolved) return;
          const stillMissing = [...this.#pendingMissingPeerIds].some(
            (id) => !this.#isKnownMember(id),
          );
          if (!stillMissing) {
            this.#pendingMissingPeerIds.clear();
            return;
          }
          this.#lastMembersRefreshAt = Date.now();
          void this.#refreshMembers();
        }, wait);
      }
      return;
    }
    this.#lastMembersRefreshAt = now;
    this.#pendingMissingPeerIds.clear();
    void this.#refreshMembers();
  }

  /**
   * dm 会话的对端视图（T5 步骤 3，侧栏 / 全局搜索 / 会话头共用一份解析）：
   * `peerPrincipalIds` 排除自己后取名册成员；没有对端 = 自我会话——标题用
   * 自己的服务端显示名（2026-11：与真人条目一致，不再写死「我」；没有成员卡
   * 时才回落「我」文案）。
   *
   * 对端名字的优先级：私有别名 → 名册显示名 → 本机同步名字缓存（上次成功
   * 名册的 id→名，首帧即可用）→ 主体 id。名册未结算且无别名 / 缓存时
   * `pending=true`——`title` 只是主体 id 占位，左栏等首帧界面必须渲染骨架、
   * 不得把 id 上屏（2026-11 首帧 id→名字闪烁修复）。名册已结算而成员确实
   * 没有 displayName 时才回退 id（pending=false）。
   */
  dmPeerView(peerPrincipalIds: readonly string[] | null | undefined): {
    /** 标题：对端成员显示名（快照回落名册 / 名字缓存 / 主体 id）。 */
    title: string;
    /** true = 名册未结算且无名字缓存，title 是主体 id 占位，不要上屏。 */
    pending: boolean;
    /** 自我会话（不是「对端还没解析出来」）。 */
    self: boolean;
    /** 对端主体 id；自我会话为 null。 */
    peerId: string | null;
    avatar: string | null;
    state: TeamMemberState;
  } {
    const ids = peerPrincipalIds ?? [];
    // 自己是谁：当前成员卡优先，否则用上次 bootstrap 记下的成员 id（同步）。
    const selfId = this.member?.id ?? cachedLocalViewerId();
    // 身份未到时不能猜哪个 id 是自己——否则可能把「自己的名字」当对端名字
    // 闪一下（比 id 更误导）。名册尚未结算时 pending；已结算（bootstrap /
    // 名册失败）则回退主体 id，不能无限骨架。
    const selfKnown = this.member !== null || (selfId !== null && ids.includes(selfId));
    if (ids.length > 0 && !selfKnown) {
      return {
        title: ids[0]!,
        pending: !this.membersResolved,
        self: false,
        peerId: null,
        avatar: null,
        state: 'offline',
      };
    }
    const peerId = ids.find((id) => id !== selfId) ?? null;
    if (peerId === null) {
      // 自我会话（或还没有 peer 数据）：标题用自己当前 / 缓存的名字；都没有
      // 才回落「我」文案。空白 displayName 与解析器同口径，视为没有名字。
      const selfName =
        (this.member?.displayName ?? '').trim() ||
        (selfId !== null ? cachedMemberNameOf('local', selfId) : null) ||
        t('team.selfConversation');
      return {
        title: selfName,
        pending: false,
        self: true,
        peerId: null,
        avatar: this.member?.avatar ?? null,
        state: this.member?.state ?? 'offline',
      };
    }
    const peer = this.memberById(peerId);
    const name = resolveDmPeerName({
      // 2026-11 dm 右栏：用户给对端设置的别名 / 替代头像优先（资料已加载时）；
      // 否则用对端自己的显示名 / 头像，再回退（缓存）主体 id。
      alias: memberProfiles.aliasOf('local', peerId),
      rosterName: peer?.displayName,
      cachedName: cachedMemberNameOf('local', peerId),
      memberId: peerId,
      rosterResolved: this.membersResolved,
    });
    return {
      title: name.title,
      pending: name.pending,
      self: false,
      peerId,
      avatar: memberProfiles.avatarOf('local', peerId, peer?.avatar ?? null),
      state: peer?.state ?? 'offline',
    };
  }
}

export const teamContext = new TeamContextState();
