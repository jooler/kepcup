import type {
  Approval,
  ApprovalDuration,
  EffectStatus,
  Grant,
  Run,
  SandboxStatusOutput,
  UnattendedState,
  PermissionMode,
  PermissionModeState,
} from '@kepcup/shared';
import { errorText, t } from '$lib/i18n';
import { teamContext } from '$lib/features/team/team-context.svelte';
import { core } from '$lib/rpc/client.svelte';
import { connections, refKey, type SourceId } from '$lib/rpc/connections.svelte';
import { clientIdentity, clientIdentityFor } from '$lib/features/collab/client-identity';
import { toast } from 'svelte-sonner';
import { mergeApprovalUpdate } from '$lib/features/approvals/approval-effect';

export type { Approval, Grant };

/** One auto-approval in the unattended summary (W4: with its ledger outcome). */
export interface UnattendedSummaryEntry {
  approvalId: string;
  kind: string;
  conversationId: string | null;
  botId: string | null;
  detail: string;
  createdAt: number;
  effectStatus?: EffectStatus;
}

/**
 * P03 client state: approvals (cards), grants (right panel), unattended mode
 * (banner / settings), sandbox status (confirm-mode banner). Updated purely
 * from core events; lists refetch on conversation switch.
 */
class PermissionsState {
  /** All known approvals by id (cards render from this). */
  approvals = $state<Record<string, Approval>>({});
  /** Pending approval count per conversation (sidebar marker). */
  pendingByConversation = $state<Record<string, number>>({});
  /**
   * Active grants mirrored for the foreground (main) conversation. The right
   * panel reads this. Other open sessions keep their own lists in
   * {@link grantsOf}.
   */
  grants = $state<Grant[]>([]);
  unattended = $state<UnattendedState>({ enabled: false, until: null, enabledAt: null });
  /** 对话级权限级别；只含已加载 / 已切换过的会话。 */
  #modesByConversation = $state<Record<string, PermissionModeState>>({});
  /**
   * 对话级数据的来源（T7 融合视图）：团队会话的权限级别 / 审批 / 授权读写必须
   * 走团队连接。落到本机 core 时，本机没有该会话行，`permission_modes` 的
   * conversation_id 外键会直接失败（生产 2026-12：FOREIGN KEY constraint failed）。
   */
  readonly #conversationSource = new Map<string, SourceId>();
  sandbox = $state<SandboxStatusOutput | null>(null);
  /** Auto-approval summary of the last unattended period (dialog content). */
  summaryOpen = $state(false);
  summaryItems = $state<Array<UnattendedSummaryEntry>>([]);
  /** Auto-approvals already surfaced to the user (focus reminder). */
  #seenAutoApprovals = 0;
  /** Grants loaded per conversation, so a dialog and the main view can both be open. */
  #grantsByConversation = $state<Record<string, Grant[]>>({});
  /**
   * 审批卡所属来源（T7 融合视图）：`apv_*` ULID 全局唯一，这里只记「在哪条
   * 连接上见到它」，decide 时按来源路由（团队会话的审批经团队连接裁决）。
   */
  readonly #approvalSource = new Map<string, SourceId>();
  /** 授权行所属来源（grnt_* 全局唯一；撤销按它路由）。 */
  readonly #grantSource = new Map<string, SourceId>();
  /** Whose grants `this.grants` mirrors (the main view). */
  #foregroundConversationId: string | null = null;
  /** Loaded once per boot for the banner; refreshed on unattended.changed. */
  #started = false;

  pendingOf(conversationId: string | null | undefined): Approval[] {
    if (!conversationId) return [];
    return Object.values(this.approvals).filter(
      (a) => a.status === 'pending' && this.#visibleIn(a, conversationId),
    );
  }

  /** Pending-approval badge count for `(source, conversationId)`. */
  pendingCountOf(conversationId: string, source: SourceId = 'local'): number {
    return this.pendingByConversation[this.#conversationKey(conversationId, source)] ?? 0;
  }

  /**
   * 审批是否属于这个会话：自己的行 + core 读时附上的「可见会话」（委派执行的
   * 同一条审批同时出现在发起方 / 执行方 / 交换会话，见 approval-audience.ts）。
   */
  #visibleIn(approval: Approval, conversationId: string): boolean {
    return (
      approval.conversationId === conversationId ||
      (approval.visibleConversationIds?.includes(conversationId) ?? false)
    );
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('approval.created', (payload) => {
      const data = payload as { conversationId: string | null; approval: Approval };
      this.#recountApproval(this.#upsert(data.approval));
    });
    core.onEvent('approval.resolved', (payload) => {
      const data = payload as { conversationId: string | null; approval: Approval };
      this.#recountApproval(this.#upsert(data.approval));
    });
    core.onEvent('grant.changed', (payload) => {
      const data = payload as { conversationId: string; grants: Grant[] };
      this.#grantsByConversation = {
        ...this.#grantsByConversation,
        [refKey({ source: 'local', id: data.conversationId })]: data.grants,
      };
      for (const grant of data.grants) this.#grantSource.set(grant.id, 'local');
      if (data.conversationId === this.#foregroundConversationId) this.grants = data.grants;
    });
    core.onEvent('unattended.changed', (payload) => {
      const data = payload as { state: UnattendedState };
      this.unattended = data.state;
    });
    core.onEvent('permissions.mode.changed', (payload) => {
      const data = payload as { state: PermissionModeState };
      this.#modesByConversation = {
        ...this.#modesByConversation,
        [refKey({ source: 'local', id: data.state.conversationId })]: data.state,
      };
    });
    // W3（D78）: a revocation (grants list, MCP settings, a bot's MCP selection)
    // interrupted running tasks — said right where the user just revoked.
    core.onEvent('tasks.interrupted', (payload) => {
      const data = payload as { count: number };
      if (data.count > 0) toast.warning(t('task.interruptedByRevoke', { count: data.count }));
    });
  }

  /** Grants last loaded for one conversation. Empty until `loadForConversation`. */
  grantsOf(conversationId: string, source?: SourceId): Grant[] {
    return this.#grantsByConversation[this.#conversationKey(conversationId, source)] ?? [];
  }

  /**
   * The RPC channel that owns one conversation's data. `source` (when given)
   * records the owner; later loads / writes reuse it. Team conversations MUST go
   * through their team connection: the local core has no row for that
   * conversation, and per-conversation writes (e.g. `permission_modes`) fail
   * against their foreign keys.
   */
  #conversationCall(
    conversationId: string,
    source?: SourceId,
  ): (method: string, input?: unknown) => Promise<unknown> {
    if (source !== undefined) this.#rememberConversationSource(conversationId, source);
    const resolved = source ?? this.#sourceOfConversation(conversationId);
    return resolved === 'local'
      ? (method, input) => core.call(method, input)
      : (method, input) => connections.get(resolved).call(method, input);
  }

  /** Record an owner keyed by `(source, conversationId)` (ids can collide). */
  #rememberConversationSource(conversationId: string, source: SourceId): void {
    this.#conversationSource.set(refKey({ source, id: conversationId }), source);
  }

  /**
   * Source recorded for one conversation. Ambiguous ids (same id on two
   * sources) fall back to local — callers that know the source pass it
   * explicitly (the permission menu / task detail view always do).
   */
  #sourceOfConversation(conversationId: string): SourceId {
    const suffix = `::${conversationId}`;
    let found: SourceId | null = null;
    for (const [key, source] of this.#conversationSource) {
      if (!key.endsWith(suffix)) continue;
      if (found !== null && found !== source) return 'local';
      found = source;
    }
    return found ?? 'local';
  }

  /** Cache key for per-conversation data: `(source, conversationId)`. */
  #conversationKey(conversationId: string, source?: SourceId): string {
    return refKey({
      source: source ?? this.#sourceOfConversation(conversationId),
      id: conversationId,
    });
  }

  /**
   * Loads pending approvals + grants for a conversation. `foreground` (the
   * main view) also updates {@link grants}, which the right panel reads.
   * A second session passes `foreground: false` so it does not steal that list.
   *
   * T7 融合视图：团队来源的会话经 `options.call` 走该团队连接（审批卡 / 授权
   * 面板按会话来源）；缺省仍是本机 core 单例（既有调用点零改动）。
   */
  async loadForConversation(
    conversationId: string,
    options: {
      foreground?: boolean;
      call?: (method: string, input?: unknown) => Promise<unknown>;
      source?: SourceId;
    } = {},
  ): Promise<void> {
    const foreground = options.foreground !== false;
    // Record the owner synchronously: the menu's mount effect may run before
    // this method's awaits finish.
    const source = options.source ?? 'local';
    this.#rememberConversationSource(conversationId, source);
    const key = this.#conversationKey(conversationId, source);
    const call = options.call ?? ((method: string, input?: unknown) => core.call(method, input));
    if (foreground) this.#foregroundConversationId = conversationId;
    const [approvalsResult, grantsResult, modeResult] = await Promise.all([
      call('approvals.list', { conversationId }) as Promise<{ approvals: Approval[] }>,
      call('grants.list', { conversationId }) as Promise<{ grants: Grant[] }>,
      call('permissions.mode.get', { conversationId }) as Promise<PermissionModeState>,
    ]);
    this.#modesByConversation = {
      ...this.#modesByConversation,
      [key]: modeResult,
    };
    // 走 #upsert 合并：旧 core / 团队来源的列表可能不带 visibleConversationIds，
    // 直接覆盖会让已知道的可见范围丢失；recount 也用合并后的行，角标才与卡片一致。
    for (const approval of approvalsResult.approvals) {
      this.#recountApproval(this.#upsert(approval));
    }
    this.#grantsByConversation = {
      ...this.#grantsByConversation,
      [key]: grantsResult.grants,
    };
    for (const grant of grantsResult.grants) this.#grantSource.set(grant.id, source);
    if (foreground) this.grants = grantsResult.grants;
    // 记录本批审批的来源（decide / recount 按它路由）。
    for (const approval of approvalsResult.approvals) {
      this.#approvalSource.set(approval.id, source);
    }
    this.#recount(conversationId, source);
  }

  /**
   * 团队连接的审批 / 授权事件转发（T7）：chat-team 切片把团队来源的
   * approval.* / grant.changed / permissions.mode.changed 事件投进来——同一份
   * 状态（卡片渲染 / 角标），事件流按来源分开。
   */
  ingestSourceEvent(
    source: SourceId,
    event: 'approval.created' | 'approval.resolved' | 'grant.changed' | 'permissions.mode.changed',
    payload: unknown,
  ): void {
    if (event === 'approval.created' || event === 'approval.resolved') {
      const data = payload as { approval: Approval };
      this.#approvalSource.set(data.approval.id, source);
      this.#recountApproval(this.#upsert(data.approval));
      return;
    }
    if (event === 'grant.changed') {
      const data = payload as { conversationId: string; grants: Grant[] };
      this.#rememberConversationSource(data.conversationId, source);
      this.#grantsByConversation = {
        ...this.#grantsByConversation,
        [this.#conversationKey(data.conversationId, source)]: data.grants,
      };
      for (const grant of data.grants) this.#grantSource.set(grant.id, source);
      if (data.conversationId === this.#foregroundConversationId) this.grants = data.grants;
      return;
    }
    const data = payload as { state: PermissionModeState };
    // 该会话的权限级别来自哪条连接（弹层后续 loadMode / setMode 按它路由）。
    this.#rememberConversationSource(data.state.conversationId, source);
    this.#modesByConversation = {
      ...this.#modesByConversation,
      [this.#conversationKey(data.state.conversationId, source)]: data.state,
    };
  }

  /**
   * Refetches one conversation's approvals, merging into the global record
   * without touching grants or the mirrored conversation (W4: after an
   * APPROVAL_STALE refusal; the task-run view's approval strip on open).
   * `source` follows the owning connection (team conversations must not query
   * the local core).
   */
  async reloadApprovals(conversationId: string, source?: SourceId): Promise<void> {
    try {
      const result = (await this.#conversationCall(conversationId, source)('approvals.list', {
        conversationId,
      })) as {
        approvals: Approval[];
      };
      for (const approval of result.approvals) {
        const resolved = source ?? this.#sourceOfConversation(conversationId);
        if (resolved !== 'local') this.#approvalSource.set(approval.id, resolved);
        this.#recountApproval(this.#upsert(approval));
      }
      this.#recount(conversationId, source);
    } catch {
      // The toast already said it; the next event / conversation switch refreshes.
    }
  }

  async refreshSandbox(probe = false): Promise<void> {
    try {
      this.sandbox = (await core.call('sandbox.status', { probe })) as SandboxStatusOutput;
    } catch {
      // Leave the last known state; the settings page shows its own errors.
    }
  }

  async refreshUnattended(): Promise<void> {
    // 团队端点：unattended 模式对成员整体拒绝（C14，T4 方法策略拒掉
    // `unattended.get`）——不发调用，保持初始未启用态（boot 期裸调用会把
    // 403 变成 unhandled rejection）。用 endpointIsTeam（同步置位）而非
    // active（等 bootstrap 才翻转，boot 期竞速漏判）。本地恢复后事件
    // `unattended.changed` 照常接管。
    if (teamContext.endpointIsTeam) return;
    this.unattended = (await core.call('unattended.get')) as UnattendedState;
  }

  /**
   * 该审批当前路由来源是否「离线」（T8 离线只读）：团队来源断线 → 决定按钮置灰
   * （离线发不了 decide——写操作在断线时不可用）。本机来源恒 false。
   */
  approvalSourceOffline(approvalId: string): boolean {
    const source = this.#approvalSource.get(approvalId) ?? 'local';
    if (source === 'local') return false;
    return connections.get(source).status !== 'connected';
  }

  async decide(
    approvalId: string,
    approve: boolean,
    /** 'bot'（对该 Bot 总是允许）只有 mcp_tool 卡的 payload.durations 提供时才有效（D73）。 */
    duration?: ApprovalDuration,
    /** butler_proposal only (D70): indexes of the proposed bots the user kept. */
    selection?: number[],
    /**
     * W4: the payloadHash of the approval the card rendered — core refuses the
     * decision (APPROVAL_STALE) when the approval no longer matches it.
     */
    payloadHash?: string,
    /** butler_proposal only (D80): kept routines as "{botIndex}:{routineIndex}". */
    routineSelection?: string[],
    /** bot_handover only (D88): kept item keys (incl. "resp:to" / "resp:from"). */
    handoverSelection?: string[],
    /** butler_proposal `project` only (D92 T1a WP4): the lead the user picked on the card. */
    leadBotId?: string,
  ): Promise<void> {
    // T7 融合视图：团队来源会话里的审批卡经该团队连接裁决（D121 的决定者
    // 标记用该来源自己的协作身份）；本机 / 未知来源仍是 core 单例。
    const source = this.#approvalSource.get(approvalId) ?? 'local';
    const identity =
      source === 'local'
        ? clientIdentity
        : clientIdentityFor({
            serverHash: source.slice('team:'.length),
            memberId: connections.get(source).memberId,
          });
    const call =
      source === 'local'
        ? (method: string, input?: unknown) => core.call(method, input)
        : (method: string, input?: unknown) => connections.get(source).call(method, input);
    try {
      const result = (await call('approvals.decide', {
        id: approvalId,
        approve,
        ...(duration !== undefined ? { duration } : {}),
        ...(selection !== undefined ? { selection } : {}),
        ...(payloadHash !== undefined ? { payloadHash } : {}),
        ...(routineSelection !== undefined ? { routineSelection } : {}),
        ...(handoverSelection !== undefined ? { handoverSelection } : {}),
        ...(leadBotId !== undefined ? { leadBotId } : {}),
        // D121：多端审批首胜；记录是谁做的决定。
        client: { id: identity.id, name: identity.name },
      })) as { approval: Approval };
      this.#recountApproval(this.#upsert(result.approval));
    } catch (error) {
      const code = codeOf(error);
      const decidedBy = (error as { details?: { decidedBy?: { name?: string } } } | undefined)
        ?.details?.decidedBy;
      if (code === 'INVALID_INPUT' && typeof decidedBy?.name === 'string') {
        toast.error(t('collab.approvalAlreadyDecided', { name: decidedBy.name }));
      } else {
        toast.error(errorText(code, t('chats.errorCode.INTERNAL')));
      }
      // W4: a stale card — reload the conversation's approvals so the card
      // shows what the user is actually deciding on.
      const conversationId = this.approvals[approvalId]?.conversationId ?? null;
      if (code === 'APPROVAL_STALE' && conversationId !== null) {
        void this.reloadApprovals(conversationId, source);
      }
      // 已被别人处理：拉一次最新审批，卡片即时转终态。
      if (
        code === 'INVALID_INPUT' &&
        typeof decidedBy?.name === 'string' &&
        conversationId !== null
      ) {
        void this.reloadApprovals(conversationId, source);
      }
    }
  }

  async revokeGrant(grantId: string, source?: SourceId): Promise<void> {
    // 授权行属于哪个会话，就经哪条连接撤销（团队来源不能打本机 core）。
    const all = [...this.grants, ...Object.values(this.#grantsByConversation).flat()];
    const grant = all.find((row) => row.id === grantId);
    const conversationId = grant?.conversationId ?? '';
    const resolved = source ?? this.#grantSource.get(grantId);
    const call =
      conversationId.length > 0
        ? this.#conversationCall(conversationId, resolved)
        : (method: string, input?: unknown) => core.call(method, input);
    try {
      await call('grants.revoke', { id: grantId });
      this.#grantSource.delete(grantId);
      this.grants = this.grants.filter((g) => g.id !== grantId);
      for (const [id, rows] of Object.entries(this.#grantsByConversation)) {
        if (rows.some((row) => row.id === grantId)) {
          this.#grantsByConversation = {
            ...this.#grantsByConversation,
            [id]: rows.filter((row) => row.id !== grantId),
          };
        }
      }
    } catch (error) {
      toast.error(errorText(codeOf(error), t('chats.errorCode.INTERNAL')));
    }
  }

  /** 当前权限级别的生效状态；无人值守开启时统一显示为完全控制。 */
  modeOf(conversationId: string | null | undefined, source?: SourceId): PermissionModeState {
    const cached = conversationId
      ? this.#modesByConversation[this.#conversationKey(conversationId, source)]
      : undefined;
    const base: PermissionModeState = cached ?? {
      conversationId: conversationId ?? '',
      mode: 'manual',
      source: 'conversation',
      inheritedFrom: null,
      enabledAt: null,
      until: null,
    };
    if (!this.unattended.enabled) return base;
    return { ...base, mode: 'bypass', source: 'unattended' };
  }

  /** Loads one conversation's mode (conversation switch / banner mount). */
  async loadMode(conversationId: string, source?: SourceId): Promise<void> {
    try {
      const state = (await this.#conversationCall(conversationId, source)('permissions.mode.get', {
        conversationId,
      })) as PermissionModeState;
      this.#modesByConversation = {
        ...this.#modesByConversation,
        [this.#conversationKey(conversationId, source)]: state,
      };
    } catch {
      // Leave the last known state; the next event / switch refreshes.
    }
  }

  /**
   * Switches the conversation's permission level. `auto` / `bypass` need the
   * explicit acknowledgement from the enable dialog (core refuses without it)。
   * 提升档位的入口只有 PermissionModeMenu 的确认弹框——勾选风险是弹框交互的
   * 一部分，本方法不单独校验：renderer 侧本来就运行在用户自己的进程里。
   *
   * 团队会话必须经团队连接写入（`source`）：本机 core 没有该会话行，写
   * `permission_modes` 会撞 conversation_id 外键。
   */
  async setMode(
    conversationId: string,
    mode: PermissionMode,
    hours: number | null = null,
    source?: SourceId,
  ): Promise<boolean> {
    try {
      const state = (await this.#conversationCall(conversationId, source)('permissions.mode.set', {
        conversationId,
        mode,
        ...(mode === 'manual' ? {} : { hours, acknowledgeRisk: true as const }),
      })) as PermissionModeState;
      this.#modesByConversation = {
        ...this.#modesByConversation,
        [this.#conversationKey(conversationId, source)]: state,
      };
      return true;
    } catch (error) {
      toast.error(errorText(codeOf(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  async enableUnattended(hours: number | null): Promise<boolean> {
    try {
      this.unattended = (await core.call('unattended.enable', {
        hours,
        acknowledgeRisk: true,
      })) as UnattendedState;
      return true;
    } catch (error) {
      toast.error(errorText(codeOf(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  async disableUnattended(): Promise<void> {
    const enabledAt = this.unattended.enabledAt;
    try {
      this.unattended = (await core.call('unattended.disable')) as UnattendedState;
    } catch (error) {
      toast.error(errorText(codeOf(error), t('chats.errorCode.INTERNAL')));
      return;
    }
    // 关闭时弹出自动批准汇总（docs/dev/phases/P03-permissions.md 任务 8）。
    await this.#showSummary(enabledAt);
  }

  /**
   * 用户回到窗口且模式期间有新的自动批准记录时提醒（任务 8）。模式关闭后
   * 不再提示（关闭时已经弹过一次）。
   */
  async remindOnFocus(): Promise<void> {
    if (!this.unattended.enabled || this.unattended.enabledAt === null) return;
    await this.#showSummary(this.unattended.enabledAt);
  }

  async #showSummary(since: number | null): Promise<void> {
    try {
      this.summaryItems = since !== null ? await this.unattendedSummary(since) : [];
    } catch {
      this.summaryItems = [];
    }
    this.#seenAutoApprovals = this.summaryItems.length;
    this.summaryOpen = true;
  }

  /** Focus hook entry: true when unseen auto-approvals exist. */
  async hasUnseenAutoApprovals(): Promise<boolean> {
    if (!this.unattended.enabled || this.unattended.enabledAt === null) return false;
    const items = await this.unattendedSummary(this.unattended.enabledAt);
    return items.length > this.#seenAutoApprovals;
  }

  async unattendedSummary(since?: number): Promise<Array<UnattendedSummaryEntry>> {
    const result = (await core.call(
      'unattended.summary',
      since !== undefined ? { since } : {},
    )) as {
      items: Array<UnattendedSummaryEntry>;
    };
    return result.items;
  }

  /**
   * W4 复查: an older copy (decide result) never downgrades a settled receipt.
   * 返回实际存下来的行——事件可能不带可见会话，recount 必须用保留后的那份，
   * 否则卡片已从其它会话收起、角标还留在原计数上。
   */
  #upsert(approval: Approval): Approval {
    const prev = this.approvals[approval.id];
    const merged = mergeApprovalUpdate(prev, approval);
    // 旧 core / 团队来源的事件可能不带可见会话：保留已知道的那一份，避免
    // 卡片从其它会话里“消失”。
    const keptVisible =
      merged.visibleConversationIds === undefined && prev?.visibleConversationIds !== undefined
        ? { visibleConversationIds: prev.visibleConversationIds }
        : {};
    // 来源对话同理：decide 返回值 / 旧 core 事件可能不带，保留已知的一份，
    // 避免卡片上的「来自 X 和 Y 的对话」标注闪烁或消失。
    const keptSource =
      merged.sourceConversation === undefined && prev?.sourceConversation !== undefined
        ? { sourceConversation: prev.sourceConversation }
        : {};
    const stored = { ...merged, ...keptVisible, ...keptSource };
    this.approvals = {
      ...this.approvals,
      [approval.id]: stored,
    };
    return stored;
  }

  /** Recounts every conversation the approval is visible in (own + audience). */
  #recountApproval(approval: Approval): void {
    const ids = [approval.conversationId, ...(approval.visibleConversationIds ?? [])].filter(
      (id): id is string => id !== null,
    );
    const source = this.#approvalSource.get(approval.id) ?? 'local';
    for (const id of ids.filter((value, index) => ids.indexOf(value) === index)) {
      this.#recount(id, source);
    }
  }

  #recount(conversationId: string | null, source?: SourceId): void {
    if (conversationId === null) return;
    const resolved = source ?? this.#sourceOfConversation(conversationId);
    const count = Object.values(this.approvals).filter(
      (a) =>
        a.status === 'pending' &&
        this.#visibleIn(a, conversationId) &&
        (this.#approvalSource.get(a.id) ?? 'local') === resolved,
    ).length;
    this.pendingByConversation = {
      ...this.pendingByConversation,
      [this.#conversationKey(conversationId, resolved)]: count,
    };
  }
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

export const permissions = new PermissionsState();

/** True for run statuses that count as "active" for sidebar markers. */
export function isActiveStatus(status: Run['status']): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'waiting_approval' ||
    status === 'waiting_lease'
  );
}
