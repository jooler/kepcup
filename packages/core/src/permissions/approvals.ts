import {
  accessApprovalPayloadSchema,
  agentToolApprovalPayloadSchema,
  approvalDurationSchema,
  botHandoverPayloadSchema,
  butlerProposalPayloadSchema,
  selectableHandoverKeys,
  egressApprovalPayloadSchema,
  environmentApprovalPayloadSchema,
  isEphemeralApprovalCardType,
  profileChangeApprovalPayloadSchema,
  groupLeaderActionApprovalPayloadSchema,
  skillImportApprovalPayloadSchema,
  mcpToolApprovalPayloadSchema,
  mcpToolRiskSchema,
  type McpToolRisk,
  skillPresetApprovalPayloadSchema,
  worktreeApplyApprovalPayloadSchema,
  type Approval,
  type ApprovalDecision,
  type ApprovalSourceConversation,
  type ApprovalDuration,
  type ApprovalKind,
  type ApprovalStatus,
  type ApprovalEffect,
  type ApprovalPriorEffect,
  type CollabClientRef,
  type PermissionMode,
  type PermissionModeSource,
  type Run,
  type ToolEffect,
  APPROVAL_TTL_MS,
} from '@kepcup/shared';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { AppError, newId } from '@kepcup/shared';
import {
  canonicalPath,
  botHomePath,
  expandTilde,
  workspacePathFor,
  type AppPaths,
} from '../infra/paths.js';
import { neutralizeUntrusted } from '../infra/data-boundary.js';
import { sshHostAddress } from '../tools/ssh-tools.js';
import { literalCommandSegments, optionValuePath } from './allowlist-match.js';
import { CHDIR_OPTION, CONTEXT_COMMANDS, DASH_C_COMMANDS } from './command-shape.js';
import { isInsidePath, sensitivePaths } from '../sandbox/sensitive-paths.js';
import type { Database } from '../data/types.js';
import { realTimerScheduler, type Clock, type TimerScheduler } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { MessagesService } from '../domain/messages.js';
import type { ConversationsService } from '../domain/conversations.js';
import { sqlJsonText } from '../domain/dialect.js';
import type { BotsService } from '../domain/bots.js';
import type { RunsService } from '../domain/runs.js';
import type { SecretsService } from '../domain/secrets.js';
import type { RunIdentity } from '../agent/types.js';
import { activeEffectHooks, currentToolCall, type EffectApprovalGate } from './tool-call-scope.js';
import { sanitizeClientName } from '../collab/client-name.js';
import { sha256Hex, stableJson } from '../agent/effects/key.js';
import { tierAutoDecides } from './tiers.js';
import {
  blacklistCommandVerdict,
  blacklistSshFenceVerdict,
  type BlacklistVerdict,
} from './blacklist.js';
import { createGitRemoteResolver } from '../ssh/git-remote-config.js';
import type {
  PermissionDecisionContext,
  PermissionDecisionRequest,
  PermissionDecisionResult,
} from '../decision/types.js';

interface ApprovalRow {
  id: string;
  kind: ApprovalKind;
  bot_id: string | null;
  conversation_id: string | null;
  run_id: string | null;
  payload_json: string;
  status: ApprovalStatus;
  decision_json: string | null;
  auto_approved: number;
  message_id: string | null;
  created_at: number;
  decided_at: number | null;
}

/**
 * W4: the hash a decision is bound to — sha256 of the canonical payload JSON
 * (key order never matters). Computed on read, never stored.
 */
export function approvalPayloadHash(payload: Record<string, unknown>): string {
  return sha256Hex(stableJson(payload));
}

function rowToApproval(row: ApprovalRow): Approval {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  return {
    id: row.id,
    kind: row.kind,
    botId: row.bot_id,
    conversationId: row.conversation_id,
    runId: row.run_id,
    payload,
    payloadHash: approvalPayloadHash(payload),
    status: row.status,
    decision: row.decision_json ? (JSON.parse(row.decision_json) as ApprovalDecision) : null,
    autoApproved: row.auto_approved === 1,
    messageId: row.message_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

/**
 * D154 补充 2: a home may join the unattended / auto-approval data-directory
 * exemption only when it is a safe existing directory — `canonicalPath(home)`
 * equals the lexical `botHomePath` (no home / parent-chain symlink) and
 * `lstat` says it is a real directory. An absent or replaced home never joins
 * `exemptDirs` (fail-closed).
 */
function isSafeExistingHome(home: string): boolean {
  if (canonicalPath(home) !== home) return false;
  try {
    const stats = lstatSync(home);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

export interface ApprovalOutcome {
  approval: Approval;
  decision: 'approved' | 'denied' | 'cancelled';
  /**
   * W4: the dedupe gate answered without a card (decision 'denied'): the same
   * effect already completed / was denied in the task chain. The tool result
   * is replaced by the gate's (executeToolSafely).
   */
  duplicate?: 'completed' | 'denied';
  /** The waiting window elapsed (APPROVAL_TTL_MS): cancelled, not user-refused. */
  expired?: true;
  /**
   * 委托第二轮机（2027-01-02）：本裁决由发起方 A（配对会话的另一方 Bot）的
   * 完全控制档作出时，记发起方 Bot id（调用方审计 / 标注用）。
   */
  delegatedByBotId?: string;
}

/**
 * 审批读取投影：可见会话 id（委派链路扩出的受众）+ 可选的 Bot 间来源对话
 * （见 approval-audience.ts 的 approvalAudienceProjectionOf）。
 */
export interface ApprovalAudienceResult {
  conversationIds: string[];
  sourceConversation?: ApprovalSourceConversation;
}

export interface ApprovalsDeps {
  db: Database;
  clock: Clock;
  /** Test hook: virtual timers (the approval TTL). Defaults to real timers. */
  timers?: TimerScheduler | undefined;
  logger: CoreLogger;
  paths: AppPaths;
  /** The real user home, for home-variable detection in the unattended floor. */
  homeDir: string;
  messages: MessagesService;
  conversations: ConversationsService;
  bots: BotsService;
  runs: RunsService;
  /**
   * D154: the non-terminal writing task behind a run (a task, or the task a
   * subagent belongs to). Drives the Bot Home exemption of the unattended
   * data-directory floor: only a task whose `task_cwd` IS the home may touch
   * it with an unsandboxed command. Absent = no home exemption (fail-closed).
   */
  owningTask?(identity: RunIdentity): Promise<Run | null>;
  /**
   * D154 补充 2「Bot Home 信任模式」（全局设置 `botHomeTrusted`，默认开启）：
   * 开启时本 Bot 的 home 无条件加入无人值守 / 自动批准的数据目录豁免（命令与
   * `agent_tool` 都适用），不再要求 owning task 的 cwd 是 home；关闭 / 未装配 /
   * 读取失败 = false（fail-closed，保持 D154 §5.3 语义）。
   */
  botHomeTrusted?: (() => Promise<boolean>) | undefined;
  secrets: SecretsService;
  /**
   * 对话级权限级别（manual / auto / bypass）。`bypass` 自动决定无人值守决定
   * 的全部类别；`auto` 只决定常规类别；`unattended` 来源时按无人值守措辞。
   * In-memory.
   */
  permissionMode?: {
    effective(
      conversationId: string | null,
      context?: { runId?: string | null; botId?: string | null },
    ): Promise<{
      mode: PermissionMode;
      source: PermissionModeSource;
    }>;
  };
  /**
   * D152/2026-12-31: SSH 围栏谓词（ssh-ops Bot 生效时为 true）。bypass（完全控制）档
   * 黑名单在放行前对 command / unsandboxed 逐条过 ssh 围栏硬拒绝；缺省 = 不判围栏
   * （网关已在更早的入口硬拒）。
   */
  sshFence?: { activeFor(identity: RunIdentity): Promise<boolean> };
  /**
   * 委托第二轮机（2027-01-02）：Bot 间配对会话（bot_direct）里没有委派行的
   * bot_chat 轮 / 其派出的任务，执行方 B 按自身档位要弹卡时，回看发起方 A
   * （配对的另一方 Bot）的权限档位。返回非 null 且 mode 为 bypass → 按完全控制
   * 黑名单口径直接裁决（命中直接拒绝、其余放行，不出卡）；null / manual → 原流程。
   * 有委派行的 run 由 `permissionMode` 的 resolveScope 直接继承发起对话的档位，
   * 不经过这里。缺省 = 不启用第二轮机（单测 / 未装配）。
   */
  delegatorPermission?: (
    identity: RunIdentity,
  ) => Promise<{ mode: PermissionMode; botId: string } | null>;
  /**
   * 决策模型（D155 后续，决策模型的第一个场景）：仅在现有工具鉴权已经判定
   * 「需要弹卡」之后调用；返回 `safe` 才免卡，其余结论（needs_approval /
   * catastrophic / unknown）一律继续弹卡。未配置 / 缺省 = 完全沿用静态规则。
   */
  permissionDecision?: {
    decide(request: PermissionDecisionRequest): Promise<PermissionDecisionResult | null>;
    isConfigured?(): Promise<boolean>;
  };
  /**
   * Bound workdir path for decision-model context. Optional; absent = workdir
   * omitted from the decision prompt (the policy still treats it as non-home).
   */
  workdirPath?: (identity: RunIdentity) => Promise<string | null>;
  /** Core event bus (approval.created / approval.resolved / run.status ...). */
  publish: (event: string, payload: unknown) => void;
  /** Port-B notification request; the main process filters by window focus. */
  notify: (approval: Approval, description: string) => void;
  /** Audit sink (writes approval_auto / approval_refused entries). */
  audit: (identity: RunIdentity, action: string, detail: Record<string, unknown>) => void;
  /**
   * W4 receipts: the effect-ledger rows (runs.db tool_effects) linked to
   * approvals, batched (ToolEffectsStore.forApprovals). Optional: without it
   * approvals carry no `effect`.
   */
  effects?: { forApprovals(approvalIds: readonly string[]): Promise<Map<string, ToolEffect>> };
}

type Resolver = (outcome: ApprovalOutcome) => void;

/**
 * Kinds the `auto` level never decides on its own（2026-12-31 全局无人值守模式已移除，
 * 完全控制 `bypass` 档改为黑名单模式：这些类别在 `bypass` 下按黑名单直接放行 / 拒绝，
 * 只有 `auto` 档仍由本集合挡回建卡等用户）：
 * - butler_proposal (D70): creates contacts / groups — waits for the user in `auto`.
 * - mail_send (D84): outbound email to arbitrary recipients — always a human click in `auto`
 *   (defence in depth with requireHuman on the request).
 * - bot_handover (D88): changes who owns mailboxes / apps / schedules — waits in `auto`.
 * - profile_change: the bot's persona is its identity asset — a silent write while
 *   the user is away must never happen; the card stays pending and waits for the
 *   user to come back in `auto`. This floor is also the premise for the proactive-propose
 *   rule (the cards only appear when the user corrected the bot): each one still
 *   needs a human decision.
 * - computer_control (D105): drives the user's keyboard and mouse — the most
 *   physical side-effect a bot can have; auto-level auto-approval is forbidden
 *   outright (docs/design/52 §5, hard constraint).
 * - ssh_exec / ssh_sftp (D152): remote execution on the user's hosts — a human
 *   decides every time in `manual` / `auto` (docs/design/65 §9.1 / §16.1-1).
 *   完全控制（`bypass`）档是黑名单模式：不在黑名单里的 SSH 请求免卡自动放行（见 `request`）。
 * - group_leader_action: 分组负责人建 / 删本组成员、改成员工作目录 / 插件 — 跨 Bot 写操作，
 *   在 `auto` 档建卡等用户确认。
 */
const NEVER_AUTO_DECIDED: ReadonlySet<ApprovalKind> = new Set([
  'butler_proposal',
  'mail_send',
  // D88: moves mailboxes / apps / schedules between bots — waits for the user in auto.
  'bot_handover',
  'profile_change',
  // D105: 键鼠操控在自动授权档不自动批准（硬约束；bypass 为黑名单模式）。
  'computer_control',
  // D140-4: applies a task's tree to the user's main workdir — auto-level must
  // never merge into it silently.
  'worktree_apply',
  // D152: 远程执行 / 传文件等于在用户的目标主机上以该 SSH 用户身份操作；
  // manual / auto 恒建卡（bypass 按黑名单模式，见 `request`）。
  'ssh_exec',
  'ssh_sftp',
  // 分组负责人跳 Bot 写操作（建删成员 / 改工作目录 / 改插件）：
  'group_leader_action',
]);

/** Which level produced an automatic decision (audit / folded-record wording). */
type AutoVia = 'auto' | 'bypass' | 'decision';

/**
 * Approval kinds whose card is a **tool-call permission** the decision model
 * may suppress. Workflow / human-only cards (mail, handover, profile, computer
 * control, worktree apply, installs …) stay untouched — the decision model is
 * not a substitute for their hard human-confirmation floors.
 */
export const DECISION_ELIGIBLE_KINDS: ReadonlySet<ApprovalKind> = new Set([
  'access',
  'command',
  'unsandboxed',
  'ssh_exec',
  'ssh_sftp',
  'git_remote',
  'mcp_tool',
  'agent_tool',
]);

function viaOf(tier: { mode: PermissionMode }): AutoVia {
  return tier.mode === 'bypass' ? 'bypass' : 'auto';
}

/**
 * 完全控制（bypass）档仍需人工点击的请求：界面发起的 MCP App 写操作
 * （D73 P3忶 `origin: 'app_ui'` + `requireHuman`）——非员工流程，保留现规则。
 */
function bypassKeepsHumanCard(
  payload: Record<string, unknown>,
  options: { requireHuman?: boolean },
): boolean {
  return options.requireHuman === true && payload['origin'] === 'app_ui';
}

/**
 * Non-blocking kinds whose card must outlive the requesting run: the tool
 * returned immediately and the run usually settles long before the user
 * decides (`environment` P06, `butler_proposal` D70, `bot_handover` D88,
 * `worktree_apply` D140-4 — the card is created at settlement).
 */
const SURVIVES_RUN: ApprovalKind[] = [
  'environment',
  'butler_proposal',
  'bot_handover',
  'worktree_apply',
];

/**
 * The approval mechanism (docs/dev/phases/P03-permissions.md "审批框架").
 * Requests persist the approvals row before anything else happens: approvals
 * row → card notification → waiting_approval → user decision → resolved
 * promise. The promise only bridges the in-memory wait; the row is the source
 * of truth (a restart cancels pending approvals). The card notification of a
 * mid-turn permission kind (access, command, MCP, egress, …) is an in-memory
 * message for the open UI only (cardsAppend goes through
 * `messages.appendEphemeralCard`): nothing is persisted, so switching
 * conversations / restarting drops the record lines, and the bot's context
 * never contains them. Other kinds (environment, skill import, proposals,
 * mail, handover) keep a persisted card message as their folded record.
 */
export class ApprovalsService {
  readonly #deps: ApprovalsDeps;
  readonly #timers: TimerScheduler;
  readonly #waiters = new Map<string, Resolver>();
  /**
   * D145 M2（Phase B）：per-run 审批卡队列尾（`#queuedCard`）。键 = runId；
   * 值 = 该 run 上一张卡的等待链（永不 reject）。
   */
  readonly #cardQueues = new Map<string, Promise<void>>();
  /**
   * Non-blocking decisions (P06 `request_environment`): the caller submitted
   * and moved on; the callback runs when the user (or unattended mode)
   * decides. Never holds a run.
   */
  readonly #decisionCallbacks = new Map<string, (outcome: ApprovalOutcome) => void>();
  /** Grants already credited to a run (audit dedupe). */
  readonly #grantUsedLogged = new Set<string>();
  /**
   * v2.3 (D71 v2) §3.7 执行归属映射：委派执行中的审批卡（含中途权限弹窗）落
   * 在发起方 A 与用户的私聊——谁发出委派，用户就在谁的对话里操作。orchestrator
   * 在构建委派宿主后注册；未注册时保持 run 自己的会话（所有既有调用方不受影响）。
   */
  #userConversationResolver: ((identity: RunIdentity) => Promise<string | null>) | null = null;
  /**
   * 读取时给审批附上「还应在哪些会话里显示」（委派链路：发起方 A、执行方 B、
   * 交换会话）与来源对话（Bot 间对话的双方 + 会话 id）。orchestrator 在构建
   * 委派宿主后注册；未注册时审批仍只在 `conversation_id` 里出现（既有行为）。
   * 解析器可返回纯 id 数组（旧接线 / 测试替身）或含来源的结构化投影。
   */
  #conversationAudienceResolver:
    | ((input: {
        runId: string | null;
        conversationId: string | null;
      }) => Promise<string[] | ApprovalAudienceResult>)
    | null = null;

  constructor(deps: ApprovalsDeps) {
    this.#deps = deps;
    this.#timers = deps.timers ?? realTimerScheduler;
  }

  /** Registers the execution-home resolver (see the field comment). */
  async setUserConversationResolver(
    resolver: (identity: RunIdentity) => Promise<string | null>,
  ): Promise<void> {
    this.#userConversationResolver = resolver;
  }

  /** Registers the audience resolver (see the field comment). */
  async setConversationAudienceResolver(
    resolver: (input: {
      runId: string | null;
      conversationId: string | null;
    }) => Promise<string[] | ApprovalAudienceResult>,
  ): Promise<void> {
    this.#conversationAudienceResolver = resolver;
  }

  get #db(): Database {
    return this.#deps.db;
  }

  /**
   * The level this run's conversation runs at. A delegation exchange or a
   * board-card chat resolves to the conversation that holds the setting, so
   * delegated work never widens (or narrows) its origin's level.
   */
  async #tier(
    identity: RunIdentity,
  ): Promise<{ mode: PermissionMode; source: PermissionModeSource }> {
    return (
      (await this.#deps.permissionMode?.effective(identity.conversationId, {
        runId: identity.runId,
        botId: identity.botId,
      })) ?? {
        mode: 'manual',
        source: 'conversation',
      }
    );
  }

  // --- requesting -----------------------------------------------------------

  /**
   * Creates an approval and blocks the caller until the user decides (manual /
   * auto). 完全控制（bypass）档是黑名单模式：不建卡——不在黑名单的请求直接
   * 免卡放行，命中黑名单的直接报错并把拒绝原因交给调用方（工具结果里看得到）。
   * The `signal` hooks run cancellation: an aborted signal cancels the approval
   * instead of leaving it pending.
   */
  async request(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      /**
       * A human must click: 界面发起的 MCP App 写操作（D73 P3）在完全控制档下仍
       * 保留人工确认（非员工流程）；其它如 mail_send 的 requireHuman 在 bypass 档
       * 随黑名单模式一起放行。
       */
      requireHuman?: boolean;
    } = {},
  ): Promise<ApprovalOutcome> {
    if (options.signal?.aborted) {
      return this.#cancelledOutcome(identity, kind, payload, 'run already aborted');
    }
    const tier = await this.#tier(identity);
    // 完全控制（bypass）：黑名单模式，不弹任何需要人点的卡（界面发起的 MCP
    // 写操作 origin='app_ui' 是例外，仍走人工确认）。W4 去重门在 bypass 下仍生效：
    // 已完成的重复操作直接拒绝（不建卡），结果未知的旧尝试也直接拒绝——不自动
    // 重放未知结果（§5 护栏 7）。
    const bypass = tier.mode === 'bypass' && !bypassKeepsHumanCard(payload, options);
    // W4 dedupe gate（todo/borrowings-from-personal-agents.md W4 设计 2）：the
    // calling tool call's effect hooks (tool-call scope, filled by the effect
    // recorder) compare this external call with the earlier rows of the same
    // effect in the task chain — before any card.
    // D73 P2: an `egress` card is a per-call confirmation of an outbound action, never a
    // repeat of an earlier effect — browser clicks / Enter are ledger-recorded calls whose
    // identical args ({ref:'e5'} / {key:'Enter'}) recur across snapshots, and a spurious
    // "prior effect" flag would also stop the auto level from auto-approving. Only the
    // MCP-tool channels keep the gate (duplicate-effect protection, judged as `mcp_tool`).
    // D152: `ssh_exec` / `ssh_sftp` 与 `egress` 同一理由跳过 effect-ledger 去重——
    // 远程命令不幂等，被去重直接回答会跳过执行（设计 65 §8.4 / §16.1-11）。
    const gateKind: ApprovalKind | null =
      kind === 'ssh_exec' || kind === 'ssh_sftp'
        ? null
        : kind !== 'egress'
          ? kind
          : payload['channel'] === 'app_tool' || payload['channel'] === 'mcp_tool'
            ? 'mcp_tool'
            : null;
    const gate =
      gateKind === null
        ? null
        : ((await activeEffectHooks()?.approvalGate?.(identity.runId, gateKind)) ?? null);
    if (gate !== null && (gate.verdict === 'completed' || gate.verdict === 'denied')) {
      return this.#dedupedOutcome(identity, kind, payload, gate);
    }
    if (bypass) {
      this.#refuseBypassRepeat(identity, kind, gate);
      return this.#bypassDecide(identity, kind, payload);
    }
    const flagged = gate !== null ? { ...payload, priorEffect: priorEffectOf(gate) } : payload;
    // A flagged repeat (uncertain earlier attempt, or a non-MCP operation
    // that already completed) is never decided automatically (§5 护栏 7
    // 「任何结果未知都不得自动重放」; a completed duplicate is never auto-approved
    // again): the auto level waits for the user too（bypass 已在上面按黑名单直接裁决）。
    //
    // 自动授权档（auto）的敏感信息读写按标准仍要弹卡：`access` 的 payload
    // `sensitive: true` 不在这里静态免卡，而是交给后续的决策模型 / 用户卡片。
    const sensitiveAccessHeld =
      tier.mode === 'auto' && kind === 'access' && flagged['sensitive'] === true;
    if (
      tierAutoDecides(tier.mode, kind) &&
      !NEVER_AUTO_DECIDED.has(kind) &&
      gate === null &&
      options.requireHuman !== true &&
      !sensitiveAccessHeld
    ) {
      return this.#autoDecide(identity, kind, payload, viaOf(tier));
    }
    // 委托第二轮机（2027-01-02）：执行方 B 按自身档位要弹卡时，若发起方 A（配对
    // 会话的另一方 Bot）是完全控制，再按 A 的档位裁决一次——不在黑名单 → 直接
    // 放行；命中黑名单 → 直接拒绝并给出原因（都不出卡）。A 非完全控制（manual /
    // auto）/ 无发起方归属 → 维持原流程。界面发起的 MCP 写操作（app_ui +
    // requireHuman）在完全控制档下仍保留人工确认，第二轮机同样不越过。
    // 顺序在决策模型之前（审查 L2）：A 是完全可以控制时由第二轮机直接裁决，不先
    // 调模型（否则模型 safe 会把这次裁决记成 via:'decision'），也不因模型未知而降级。
    const delegatorBotId = bypassKeepsHumanCard(payload, options)
      ? null
      : await this.#delegatorBypass(identity);
    if (delegatorBotId !== null) {
      this.#refuseBypassRepeat(identity, kind, gate, delegatorBotId);
      return this.#bypassDecide(identity, kind, payload, delegatorBotId);
    }
    // 决策模型（第一个场景）：现有静态鉴权已经确定「需要弹卡」之后，再交给
    // 用户配置的决策模型判断是否真的需要弹卡。只有 safe 才免卡；其余（包括
    // unknown / 超时 / 未配置）都走下面的原有弹卡路径。去重标记 / 要求人工 /
    // 污点外发等硬路径不交给模型。
    const modelDecision = await this.#decideWithModel(identity, kind, flagged, tier, options);
    if (options.signal?.aborted === true) {
      return this.#cancelledOutcome(identity, kind, flagged, 'run aborted during decision');
    }
    if (modelDecision !== null && modelDecision.verdict === 'safe') {
      return this.#autoDecide(identity, kind, flagged, 'decision', modelDecision);
    }
    // W4 `intended`: the ledger row waits on the user (nothing ran yet) and
    // goes back to `executing` once approved.
    activeEffectHooks()?.approvalWaiting?.(identity.runId);
    // D145 M2（Phase B，§5 B.1 并发审批二选一）：同一 run 的审批卡按 run 排队，
    // 一次只出一张——codemode 脚本 Promise.all 并发调用需审批的工具（以及顶层
    // 批内的并发审批调用）不再同时弹出一排卡。选择按 run 排队而不是给工具标
    // `executionMode: 'sequential'`：dist 实证 sequential 对嵌套调用生效
    // （nested-tool-calls.js），但它同时会把**整批**顶层调用改为串行执行
    // （agent-loop.js:374），与审批无关的读操作也要等审批完成——按 run 排队只
    // 串卡片的出现时机，dedupe / 无人值守自动裁决不经过队列，执行并发度不变。
    // 排队**只作用于 run**：宿主 / 应用界面发起的调用（`runId: ''`，loopType
    // 'host'，apps/ui/service.ts）不是 run，不排队——它们的并发 pending 上限
    // （D73 P3 `tryAcquireConversationSlot`，fail fast `APP_UI_RATE_LIMITED`）
    // 是限流语义，不能被队列吸收成等待。
    const outcome = await this.#queuedCard(identity.runId, () =>
      this.#requestAndWait(identity, kind, flagged, options),
    );
    if (outcome.decision === 'approved') activeEffectHooks()?.approvalGranted?.(identity.runId);
    return outcome;
  }

  /**
   * D145 M2：per-run 审批卡队列。同一 run 的卡片等待串行（前一张 resolve /
   * cancel / 超时后才出下一张）；不同 run 互不影响。**空 runId（宿主 / 应用界面
   * 调用，`apps/ui/service.ts` 的 `runId: ''`）不排队**：它们不是 run，且其并发
   * pending 上限（`tryAcquireConversationSlot`，超限 fail fast）是限流语义——
   * 队列若吸收之，3 张并发卡会变串行、fail-fast 变等待（收口全量发现的回归）。
   * dedupe 与 auto-decide 在调用方提前返回，不入队。本 run 的第一张卡不走队列
   * 微任务——`run()` 同步开跑，卡片插入保持同步可见（fire-and-forget 调用方
   * 随后读账本 / 列表仍立刻看到卡，既有测试契约）。
   */
  async #queuedCard<T>(runId: string | null, run: () => Promise<T>): Promise<T> {
    if (runId === null || runId.length === 0) return await run();
    const previous = this.#cardQueues.get(runId);
    if (previous === undefined) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // 先登记尾巴，并发的第二张卡才会排在本卡之后；本卡仍同步插入。
      const tail = gate.then(
        () => {},
        () => {},
      );
      this.#cardQueues.set(runId, tail);
      try {
        return await run();
      } finally {
        release();
        if (this.#cardQueues.get(runId) === tail) this.#cardQueues.delete(runId);
      }
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 尾巴永不 reject（前面等待被 cancel / 超时是正常路径）——后续排队者不被毒化。
    const tail = previous.then(
      () => gate,
      () => gate,
    );
    this.#cardQueues.set(runId, tail);
    await previous.catch(() => {});
    try {
      return await run();
    } finally {
      release();
      // 没有后来者时清掉尾巴（有的话由最后离开的调用清）。
      if (this.#cardQueues.get(runId) === tail) this.#cardQueues.delete(runId);
    }
  }

  /**
   * W4: the dedupe gate answers without a card — a denial the tool handles
   * like any other (nothing runs); executeToolSafely then gives the model the
   * gate's text (DUPLICATE_EFFECT / 用户已拒绝相同操作). Audited.
   */
  #dedupedOutcome(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    gate: EffectApprovalGate,
  ): ApprovalOutcome {
    const duplicate = gate.verdict === 'completed' ? 'completed' : 'denied';
    this.#deps.audit(identity, 'approval_deduped', {
      kind,
      verdict: duplicate,
      priorEffectId: gate.prior.id,
      ...(kind === 'mcp_tool' ? { toolName: String(payload['toolName'] ?? '') } : {}),
    });
    this.#deps.logger.info(
      { kind, verdict: duplicate, priorEffectId: gate.prior.id },
      'approval deduplicated by the effect ledger',
    );
    const stub = this.#cancelledOutcome(identity, kind, payload, 'duplicate').approval;
    return { approval: { ...stub, status: 'denied' }, decision: 'denied', duplicate };
  }

  async #requestAndWait(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    options: { signal?: AbortSignal },
  ): Promise<ApprovalOutcome> {
    const approval = await this.#insert(identity, kind, payload, { status: 'pending' });
    const card = await this.#insertCard(approval);
    const withCard = await this.#linkCard(approval, card);
    await this.#publishApproval('approval.created', withCard);
    await this.#publishConversation(approval.conversationId);
    this.#deps.notify(withCard, await this.describe(withCard));

    if (approval.runId !== null) {
      await this.#setRunStatus(approval.runId, 'waiting_approval');
    }

    return new Promise<ApprovalOutcome>((resolve) => {
      let cancelTtl: (() => void) | null = null;
      const onAbort = async () => {
        options.signal?.removeEventListener('abort', onAbort);
        cancelTtl?.();
        let cancelled: Approval;
        try {
          cancelled = await this.#markCancelled(approval.id);
        } catch (error) {
          // A run released during shutdown aborts after the database closed:
          // nothing is left to cancel, and an abort listener has no caller to
          // receive the rejection.
          this.#deps.logger.warn(
            {
              approvalId: approval.id,
              err: error instanceof Error ? error.message : String(error),
            },
            'approval abort cancel failed',
          );
          return;
        }
        this.#resolvePending(approval.id, { approval: cancelled, decision: 'cancelled' });
      };
      if (options.signal !== undefined) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      this.#waiters.set(approval.id, (outcome) => {
        options.signal?.removeEventListener('abort', onAbort);
        cancelTtl?.();
        // The wait must end even when the post-resolution work fails (a closed
        // database during shutdown): otherwise the awaiting run hangs and the
        // rejection has no caller to receive it.
        void (async () => {
          try {
            await this.#afterResolution(outcome);
          } catch (error) {
            this.#deps.logger.warn(
              {
                approvalId: approval.id,
                err: error instanceof Error ? error.message : String(error),
              },
              'approval post-resolution work failed',
            );
          }
          resolve(outcome);
        })();
      });
      // A card the user never sees must not hang the run (or burn a task's
      // wall clock): expire it into a normal cancelled outcome whose tool
      // result says the wait timed out.
      cancelTtl = this.#timers.setTimer(APPROVAL_TTL_MS, async () => {
        cancelTtl = null;
        let current: Approval | null;
        try {
          current = await this.get(approval.id);
        } catch (error) {
          // The database closed during shutdown: nothing left to expire.
          this.#deps.logger.warn(
            {
              approvalId: approval.id,
              err: error instanceof Error ? error.message : String(error),
            },
            'approval TTL lookup failed',
          );
          return;
        }
        if (current === null || current.status !== 'pending') return;
        let cancelled: Approval;
        try {
          cancelled = await this.#markCancelled(approval.id);
        } catch (error) {
          this.#deps.logger.warn(
            {
              approvalId: approval.id,
              err: error instanceof Error ? error.message : String(error),
            },
            'approval TTL cancel failed',
          );
          return;
        }
        this.#deps.audit(identity, 'approval_timeout', {
          approvalId: approval.id,
          kind,
          ttlMs: APPROVAL_TTL_MS,
        });
        this.#deps.logger.info(
          { approvalId: approval.id, kind, ttlMs: APPROVAL_TTL_MS },
          'approval expired while waiting for the user',
        );
        this.#resolvePending(approval.id, {
          approval: cancelled,
          decision: 'cancelled',
          expired: true,
        });
      });
    });
  }

  /**
   * 完全控制（bypass）档黑名单模式：先过黑名单（命中：不建卡、审计、抛错——
   * 错误文案就是拒绝原因，直接进工具结果），不在黑名单的按 bypass 免卡放行
   * （不看去重标记 / 污点 / NEVER_AUTO_DECIDED / requireHuman）。
   *
   * `delegatedByBotId`：本裁决来自委托第二轮机（执行方 B 的档位要弹卡、发起方 A
   * 是完全控制）时填发起方 Bot id，只用于审计与日志标注，裁决口径与直接完全控制
   * 完全一致。
   */
  async #bypassDecide(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    delegatedByBotId?: string,
  ): Promise<ApprovalOutcome> {
    const via = delegatedByBotId !== undefined ? { delegatedByBotId } : {};
    const blocked = await this.#bypassBlacklistVerdict(identity, kind, payload);
    if (blocked !== null) {
      this.#deps.audit(identity, 'approval_auto', {
        kind,
        via: 'bypass',
        approved: false,
        refused: true,
        category: blocked.category,
        reason: blocked.reason,
        ...via,
      });
      this.#deps.logger.info(
        {
          kind,
          via: 'bypass',
          refused: true,
          category: blocked.category,
          reason: blocked.reason,
          ...via,
        },
        'bypass request refused by blacklist',
      );
      throw new AppError(
        blocked.code,
        blocked.reason,
        delegatedByBotId !== undefined ? { delegatedByBotId } : undefined,
      );
    }
    return this.#autoDecide(identity, kind, payload, 'bypass', undefined, delegatedByBotId);
  }

  /**
   * 委托第二轮机（2027-01-02）：发起方（delegator）为完全控制时返回其 Bot id
   * （`start.ts` 装配的 `delegatorPermission`：bot_direct 配对会话中无委派行的
   * bot_chat 轮 / 其派出的任务 → 配对的另一方 Bot 的私聊档位）。未装配 / 查询
   * 失败 / 非完全控制 → null，走原流程。
   */
  async #delegatorBypass(identity: RunIdentity): Promise<string | null> {
    const lookup = this.#deps.delegatorPermission;
    if (lookup === undefined) return null;
    try {
      const tier = await lookup(identity);
      return tier !== null && tier.mode === 'bypass' ? tier.botId : null;
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'delegator permission lookup failed; keeping the card',
      );
      return null;
    }
  }

  /**
   * 完全控制（及委托第二轮机）下 W4 去重门的拒绝：同一效果此前已完成或结果
   * 未知时既不放行也不重放，直接报错（不建卡）。
   */
  #refuseBypassRepeat(
    identity: RunIdentity,
    kind: ApprovalKind,
    gate: EffectApprovalGate | null,
    delegatedByBotId?: string,
  ): void {
    if (gate === null) return;
    // 非 MCP 类别的「已完成重复」是 `repeat`（结果已知，上次已执行成功），与
    // `uncertain`（上次结果未知）分开：前者不重复执行、原因写明已完成，后者不
    // 自动重放、原因写明结果未知。第二轮机（B 并非完全控制）文案写明是委托发起方
    // 的完全控制档裁决，不冒充执行方自己的档位。
    const repeat = gate.verdict === 'repeat';
    const actor = delegatedByBotId !== undefined ? '委托发起方（完全控制档）' : '完全控制档';
    const reason = repeat
      ? `上一次相同操作已完成，${actor}不会重复执行，请先核实结果或换一种方式`
      : `上一次相同操作的结果未知，${actor}不会自动重放，请先核实结果`;
    this.#deps.audit(identity, 'approval_auto', {
      kind,
      via: 'bypass',
      approved: false,
      refused: true,
      category: repeat ? 'completed-prior-effect' : 'uncertain-prior-effect',
      reason,
      ...(delegatedByBotId !== undefined ? { delegatedByBotId } : {}),
    });
    throw new AppError(
      'DUPLICATE_EFFECT',
      reason,
      delegatedByBotId !== undefined ? { delegatedByBotId } : undefined,
    );
  }

  /**
   * P06 non-blocking submit (docs/dev/phases/P06-environment.md 任务 3):
   * creates the approval + card and registers `onDecided`, but never parks a
   * run — the tool returns "已提交申请" immediately. 完全控制（bypass）档走
   * 黑名单模式（与 `request` 同一口径）：不建卡，命中黑名单报错，其余自动批准。
   */
  async submitNonBlocking(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    onDecided: (outcome: ApprovalOutcome) => void | Promise<void>,
    options: { requireHuman?: boolean } = {},
  ): Promise<Approval> {
    const tier = await this.#tier(identity);
    const keepHuman = bypassKeepsHumanCard(payload, options);
    if (tier.mode === 'bypass' && !keepHuman) {
      const outcome = await this.#bypassDecide(identity, kind, payload);
      await onDecided(outcome);
      return outcome.approval;
    }
    if (
      tier.mode !== 'bypass' &&
      tierAutoDecides(tier.mode, kind) &&
      !NEVER_AUTO_DECIDED.has(kind)
    ) {
      const outcome = await this.#autoDecideSync(identity, kind, payload, viaOf(tier));
      await onDecided(outcome);
      return outcome.approval;
    }
    // 委托第二轮机（审查 M2，与 `request` 同一口径）：执行方 B 按自身档位要弹卡
    //（含 bypass 档保留人工确认的 app_ui + requireHuman），发起方 A 为完全控制时
    // 按同一黑名单规则直接裁决（未命中放行 / 命中抛错拒绝，都不建卡）。
    const delegatorBotId = keepHuman ? null : await this.#delegatorBypass(identity);
    if (delegatorBotId !== null) {
      const outcome = await this.#bypassDecide(identity, kind, payload, delegatorBotId);
      await onDecided(outcome);
      return outcome.approval;
    }
    const approval = await this.#insert(identity, kind, payload, { status: 'pending' });
    const card = await this.#insertCard(approval);
    const withCard = await this.#linkCard(approval, card);
    await this.#publishApproval('approval.created', withCard);
    await this.#publishConversation(approval.conversationId);
    this.#deps.notify(withCard, await this.describe(withCard));
    this.#decisionCallbacks.set(approval.id, (outcome) => {
      // Best effort, like the waiter above: the decision is already persisted
      // and the follow-up must not turn into an unhandled rejection.
      void (async () => {
        try {
          await this.#afterResolution(outcome);
          await onDecided(outcome);
        } catch (error) {
          this.#deps.logger.warn(
            {
              approvalId: approval.id,
              err: error instanceof Error ? error.message : String(error),
            },
            'approval decision follow-up failed',
          );
        }
      })();
    });
    return withCard;
  }

  /**
   * 决策模型（第一个场景）：只在现有鉴权已判定需要弹卡时调用。返回 null =
   * 未配置 / 不适用 / 调用失败（保留卡片）；返回结果由调用方检查 verdict。
   */
  async #decideWithModel(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    tier: { mode: PermissionMode; source: PermissionModeSource },
    options: { signal?: AbortSignal; requireHuman?: boolean },
  ): Promise<PermissionDecisionResult | null> {
    const service = this.#deps.permissionDecision;
    if (service === undefined) return null;
    if (!DECISION_ELIGIBLE_KINDS.has(kind)) return null;
    if (options.requireHuman === true) return null;
    if (payload['tainted'] === true) return null;
    // 去重标记卡（存在 priorEffect：上次结果未知 / 已执行过）必须等用户，
    // 不得由决策模型放行（§5 护栏 7）。
    if (payload['priorEffect'] !== undefined) return null;
    // NEVER_AUTO_DECIDED 在自动授权档（auto）下只建卡等用户：静态分支已经跳过
    // 自动决定，这里同样不交给模型。完全控制（bypass）档是黑名单模式，不走
    // 决策模型（已在 `request` 里提前裁决）。manual 档仍按 manual 标准交给模型。
    if (tierAutoDecides(tier.mode, kind) && NEVER_AUTO_DECIDED.has(kind)) return null;
    // 自动授权档（auto）只复核敏感 access（静态未自动批准的那部分）；命令 /
    // 沙箱外 / git 远程 / MCP / 外部智能体仍按静态规则弹卡（tiers.ts AUTO_APPROVED_KINDS）。
    if (tier.mode === 'auto' && kind !== 'access') return null;
    if (options.signal?.aborted === true) return null;
    if (service.isConfigured !== undefined) {
      try {
        if (!(await service.isConfigured())) return null;
      } catch {
        return null;
      }
    }
    const context: PermissionDecisionContext = {
      platform: process.platform,
      sensitivePaths: sensitivePaths(process.platform),
    };
    try {
      const toolName = currentToolCall()?.toolName ?? null;
      const botHome =
        identity.botId !== null ? botHomePath(this.#deps.paths, identity.botId) : null;
      const workspace =
        identity.botId !== null && identity.conversationId !== null
          ? workspacePathFor(this.#deps.paths, identity.botId, identity.conversationId)
          : null;
      let taskCwd: string | null = null;
      try {
        taskCwd = (await this.#deps.owningTask?.(identity))?.taskCwd ?? null;
      } catch {
        taskCwd = null;
      }
      let workdir: string | null = null;
      try {
        workdir = (await this.#deps.workdirPath?.(identity)) ?? null;
      } catch {
        workdir = null;
      }
      context.toolName = toolName;
      context.botHome = botHome;
      context.workspace = workspace;
      context.workdir = workdir;
      context.taskCwd = taskCwd;
    } catch {
      // Context assembly is best-effort; the model still gets the mode/payload.
    }
    try {
      const result = await service.decide({
        mode: tier.mode,
        modeSource: tier.source,
        kind,
        payload,
        context,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (result === null) return null;
      // 硬底线（D155 §5.4）：硬灾难性命令与关键应用数据破坏不可被决策模型
      // 覆盖。本地命令在网关已先被守卫拦截；SSH 远程命令在这里兜底复核。
      if (
        result.verdict === 'safe' &&
        (await this.#hardCommandGuardBlocks(identity, kind, payload))
      ) {
        this.#deps.logger.warn(
          { kind, provider: result.provider, model: result.model },
          'decision model safe verdict overridden by hard command guard',
        );
        return {
          ...result,
          verdict: 'catastrophic',
          reason: '硬灾难性或关键应用数据破坏不可被决策模型放行',
        };
      }
      this.#deps.logger.info(
        {
          kind,
          verdict: result.verdict,
          provider: result.provider,
          model: result.model,
          latencyMs: result.latencyMs,
          cached: result.cached,
        },
        'permission decision model result',
      );
      return result;
    } catch (error) {
      this.#deps.logger.warn(
        { kind, error: error instanceof Error ? error.message : String(error) },
        'permission decision model failed; keeping the card',
      );
      return null;
    }
  }

  /**
   * D155 / D154: workspace + Bot Home exemption dirs for the command guard —
   * the single source shared by the unattended auto-decision floor and the
   * decision model's hard floor. The Bot Home joins only when it is a safe
   * existing directory AND (trusted via `botHomeTrusted`, fail-closed) or the
   * owning task's `task_cwd` IS the home (canonical comparison).
   */
  async #commandExemptionDirs(identity: RunIdentity): Promise<{
    workspace: string | null;
    homeExempt: string[];
    exemptDirs: string[];
  }> {
    const workspace =
      identity.botId !== null && identity.conversationId !== null
        ? workspacePathFor(this.#deps.paths, identity.botId, identity.conversationId)
        : null;
    const homeExempt: string[] = [];
    if (identity.botId !== null) {
      let trustedHome = false;
      if (this.#deps.botHomeTrusted !== undefined) {
        try {
          trustedHome = (await this.#deps.botHomeTrusted()) === true;
        } catch {
          trustedHome = false;
        }
      }
      if (trustedHome) {
        const home = botHomePath(this.#deps.paths, identity.botId);
        if (isSafeExistingHome(home)) homeExempt.push(home);
      } else if (this.#deps.owningTask !== undefined) {
        let task: Run | null;
        try {
          task = await this.#deps.owningTask(identity);
        } catch {
          task = null;
        }
        if (task !== null && task.taskCwd !== null) {
          const home = botHomePath(this.#deps.paths, identity.botId);
          if (canonicalPath(task.taskCwd) === canonicalPath(home) && isSafeExistingHome(home)) {
            homeExempt.push(home);
          }
        }
      }
    }
    const exemptDirs: string[] = [...(workspace !== null ? [workspace] : []), ...homeExempt];
    return { workspace, homeExempt, exemptDirs };
  }

  /**
   * git_remote (P04): the command text and the cwd (the workdir path) both go
   * through the data-directory floor — a data-directory reference in a remote
   * URL or argument must not auto-approve (nor be cleared by the decision model).
   */
  #gitRemoteTouchesDataDir(payload: Record<string, unknown>): boolean {
    return (
      commandTouchesDataDir(
        `git ${String(payload['operation'] ?? '')} ${(Array.isArray(payload['args']) ? (payload['args'] as string[]).join(' ') : '').trim()}`,
        this.#deps.paths.home,
        this.#deps.homeDir,
      ) ||
      commandTouchesDataDir(String(payload['cwd'] ?? ''), this.#deps.paths.home, this.#deps.homeDir)
    );
  }

  /**
   * D155 hard floor shared by the decision model and the bypass
   * auto-approval: a command payload blocked by the static command guard as
   * catastrophic / critical-app-data (hard = not the ambiguous category) is
   * never auto-approved. `git_remote` shares the auto-decision data-directory
   * floor. `access` / `mcp_tool` / `ssh_sftp` cannot be judged from command
   * text: their critical-app-data protection relies on the decision prompt's
   * conservative standard and the static rules, with no text floor here.
   *
   * Returns the user-readable refusal (code + category + reason) or null.
   */
  async #hardCommandGuardVerdict(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
  ): Promise<BlacklistVerdict | null> {
    if (kind === 'git_remote') {
      return this.#gitRemoteTouchesDataDir(payload)
        ? {
            code: 'COMMAND_GUARD_BLOCKED',
            category: 'critical-data',
            reason: '该 git 远程操作触及应用数据目录，已被安全策略拒绝',
          }
        : null;
    }
    if (
      kind !== 'command' &&
      kind !== 'unsandboxed' &&
      kind !== 'ssh_exec' &&
      kind !== 'agent_tool'
    ) {
      return null;
    }
    const command = payload['command'];
    if (typeof command !== 'string' || command.trim().length === 0) return null;
    const { workspace, exemptDirs } = await this.#commandExemptionDirs(identity);
    const cwd =
      typeof payload['cwd'] === 'string' && payload['cwd'].length > 0
        ? payload['cwd']
        : (workspace ?? this.#deps.homeDir);
    return blacklistCommandVerdict(command, {
      cwd,
      homeDir: this.#deps.homeDir,
      dataHome: this.#deps.paths.home,
      exemptDirs,
      platform: process.platform,
    });
  }

  async #hardCommandGuardBlocks(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    return (await this.#hardCommandGuardVerdict(identity, kind, payload)) !== null;
  }

  /**
   * 完全控制（bypass）档的黑名单判定（docs/design/13-permissions.md）：只复用
   * 现有硬规则——命令守卫（硬灾难性 / 关键应用数据破坏）、SSH 围栏、数据目录
   * 底线，不新增条目。返回非 null = 命中黑名单，直接拒绝并给出原因；null = 放行。
   */
  async #bypassBlacklistVerdict(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
  ): Promise<BlacklistVerdict | null> {
    const hard = await this.#hardCommandGuardVerdict(identity, kind, payload);
    if (hard !== null) return hard;
    if (kind === 'agent_tool') {
      const { exemptDirs, homeExempt } = await this.#commandExemptionDirs(identity);
      if (
        agentToolFloorRefusal(payload) ||
        agentToolTouchesDataDir(
          payload,
          this.#deps.paths.home,
          this.#deps.homeDir,
          process.platform,
          exemptDirs,
          homeExempt,
        )
      ) {
        return {
          code: 'COMMAND_GUARD_BLOCKED',
          category: 'critical-data',
          reason: '外部智能体的请求目标无法确认或触及应用数据目录，已被安全策略拒绝',
        };
      }
      return null;
    }
    // SSH 围栏（D152）：ssh-ops Bot 的本地命令（command / unsandboxed）直连 ssh /
    // 触及 ~/.ssh 在 bypass 下同样硬拒绝；ssh_exec 本身是允许的远程通道。
    if ((kind === 'command' || kind === 'unsandboxed') && this.#deps.sshFence !== undefined) {
      const command = payload['command'];
      if (typeof command === 'string' && command.trim().length > 0) {
        let active: boolean;
        try {
          active = (await this.#deps.sshFence.activeFor(identity)) === true;
        } catch (error) {
          // fail-closed：围栏谓词异常时按「围栏生效」处理（与 gateway 的 #sshFenceActive
          // 同语义——那里直接抛错、命令不会被执行），不放行 ssh-ops Bot 的命令。
          active = true;
          this.#deps.logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'ssh fence activeFor failed — treating as active (fail-closed)',
          );
        }
        if (active) {
          // Same git policy as the gateway: configured remote names resolve against
          // the command cwd's repository config (GitHub SSH allowed, others fenced).
          const cwd = typeof payload['cwd'] === 'string' ? payload['cwd'] : undefined;
          const resolver = createGitRemoteResolver(cwd);
          const fenced = blacklistSshFenceVerdict(
            command,
            process.platform,
            this.#deps.homeDir,
            resolver,
          );
          if (fenced !== null) return fenced;
        }
      }
    }
    return null;
  }

  /**
   * Auto / bypass / decision-model mode: decide without a card. D155: command /
   * unsandboxed have no data-directory floor here — only git_remote and
   * agent_tool keep one.
   */
  async #autoDecide(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    via: AutoVia,
    modelDecision?: PermissionDecisionResult,
    delegatedByBotId?: string,
  ): Promise<ApprovalOutcome> {
    return Promise.resolve(
      await this.#autoDecideSync(identity, kind, payload, via, modelDecision, delegatedByBotId),
    );
  }

  async #autoDecideSync(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    via: AutoVia,
    modelDecision?: PermissionDecisionResult,
    delegatedByBotId?: string,
  ): Promise<ApprovalOutcome> {
    // D155: command / unsandboxed are no longer denied by a data-directory
    // text floor here — the execution guard is the single floor for them
    // (hard catastrophes and critical app state only; reads pass). The floor
    // below is kept for git_remote / agent_tool, which are other channels.
    // D154 §5.3 / 补充 2: the Bot Home joins the agent_tool exemption only via
    // the shared helper (trusted home, or owning task's `task_cwd` IS the home).
    const { exemptDirs, homeExempt } = await this.#commandExemptionDirs(identity);
    const gitRemoteTouchesDataDir = kind === 'git_remote' && this.#gitRemoteTouchesDataDir(payload);
    // environment (P06): installs land inside the app's own toolchains dir by
    // construction (catalog-pinned URLs, checksums verified) — nothing to floor.
    // skill_import (P08): design/13 lists it among the auto-approved kinds;
    // the content lands in the app-owned library (deny the data-dir floor is
    // meaningless here — the target IS the data dir), and the scan result is
    // recorded on the card. Nothing escapes the data directory.
    // agent_tool (D72)：外部智能体自己的工具在 KepCup 沙箱之外运行，与沙箱外命令
    // 同一数据目录底线（命令文本 + 解析后的 locations，run 的 workspace 与技能目录
    // 豁免，`exemptDirs` 由权限桥填）。底线只能按**展示的** locations 判断，因此
    // 无法判断的请求（未识别的 kind、无 locations 的写入、真实目标可能与展示路径
    // 不同的 targetUncertain——如 Codex 的 move）在无人值守 / 完全控制下仍然自动
    // 拒绝，不自动批准（安全复核 M1，fail-closed）。
    const agentToolTouches =
      kind === 'agent_tool' &&
      (agentToolFloorRefusal(payload) ||
        agentToolTouchesDataDir(
          payload,
          this.#deps.paths.home,
          this.#deps.homeDir,
          process.platform,
          exemptDirs,
          homeExempt,
        ));
    // mcp_tool（W5，D65 修订；todo/borrowings-from-personal-agents.md W5
    // 设计 4，已定「自动豁免」）：无人值守下 MCP 工具调用**所有风险档**
    // （read / write / destructive）都自动批准——无人值守是用户开关（D53），
    // 开了即接受自动批准；不拒绝、不排队、不设逐工具无人值守白名单。收紧手段
    // 只有 Bot 详情 MCP 区的常驻风险提示与审计：payload 带 risk（网关写入），
    // approval_auto 审计记风险档，网关的 mcp_tool_call 审计记
    // unattendedAutoApproved（§5 护栏 7）。MCP 工具不经宿主文件系统，数据目录
    // 底线不适用；这一豁免只属于 mcp_tool，不外溢到其他 kind（§5 护栏 2）。
    const mcpToolUnattended = kind === 'mcp_tool';
    const touches = mcpToolUnattended ? false : gitRemoteTouchesDataDir || agentToolTouches;
    const status: ApprovalStatus = touches ? 'denied' : 'approved';
    const approval = await this.#insert(identity, kind, payload, {
      status,
      autoApproved: true,
      // Auto-approved access is「仅这一次」(design 13): no grant outlives the mode.
      // `via` records the level-driven decision (`auto` / `bypass`) or the decision
      // model verdict (`decision`).
      decision:
        status === 'approved'
          ? {
              ...(kind === 'access' || kind === 'agent_tool' ? { duration: 'once' as const } : {}),
              via,
            }
          : null,
    });
    const card = await this.#insertCard(approval);
    const withCard = await this.#linkCard(approval, card);
    await this.#publishApproval('approval.created', withCard);
    await this.#publishApproval('approval.resolved', withCard);
    this.#deps.audit(identity, 'approval_auto', {
      approvalId: approval.id,
      kind,
      via,
      approved: status === 'approved',
      refused: touches,
      ...(delegatedByBotId !== undefined ? { delegatedByBotId } : {}),
      ...(modelDecision !== undefined
        ? {
            decisionModel: {
              verdict: modelDecision.verdict,
              confidence: modelDecision.confidence,
              provider: modelDecision.provider,
              model: modelDecision.model,
              latencyMs: modelDecision.latencyMs,
              cached: modelDecision.cached,
            },
          }
        : {}),
      ...(mcpToolUnattended
        ? {
            risk: mcpRiskOf(payload) ?? 'unknown',
            // D73: third-party account identity of an app tool (absent for plain MCP servers).
            ...mcpConnectionAudit(payload),
          }
        : {}),
    });
    // D73 P2 (design 29 §8.3): an automatic approval of an egress raised while the
    // (bot, conversation) is tainted by connected-app data — approved per D41, but marked
    // so the Bot detail can summarise it. `command` / `git_remote` carry the flag too.
    // `via` is recorded for every source: the Bot-detail summary / clear count only
    // `unattended` rows (plus legacy rows without `via`); `auto` / `bypass` rows stay
    // in the audit trail for auditability but are excluded from that summary.
    const delegatedVia = delegatedByBotId !== undefined ? { delegatedByBotId } : {};
    if (kind === 'egress' || payload['tainted'] === true) {
      this.#deps.audit(identity, 'egress_tainted', {
        approvalId: approval.id,
        kind,
        channel: egressChannelOf(kind, payload),
        target: egressTargetOf(kind, payload).slice(0, EGRESS_AUDIT_TARGET_MAX_CHARS),
        approved: status === 'approved',
        via,
        ...delegatedVia,
      });
    }
    this.#deps.logger.info(
      { approvalId: approval.id, kind, via, approved: status === 'approved', ...delegatedVia },
      'automatic approval decision',
    );
    await this.#publishConversation(approval.conversationId);
    if (status === 'denied') {
      return { approval: withCard, decision: 'denied', ...delegatedVia };
    }
    return { approval: withCard, decision: 'approved', ...delegatedVia };
  }

  // --- deciding -------------------------------------------------------------

  /** RPC entry: the user's decision on a pending approval. */
  async decide(
    id: string,
    approveInput: boolean,
    duration?: ApprovalDuration,
    selection?: number[],
    /** W4: the hash of the payload the renderer showed; a mismatch → APPROVAL_STALE. */
    payloadHash?: string,
    routineSelection?: string[],
    /** D88 `bot_handover`: item keys the user kept (incl. `resp:to` / `resp:from`). */
    handoverSelection?: string[],
    /** D92 T1a WP4: the lead the user picked on a project proposal card (must be a payload member). */
    leadBotId?: string,
    /** D121: the client (device) that made this decision; null for host-side decisions. */
    client?: CollabClientRef,
  ): Promise<Approval> {
    const approval = await this.get(id);
    if (!approval) throw new AppError('APPROVAL_NOT_FOUND', `审批 ${id} 不存在`);
    if (approval.status !== 'pending') {
      throw new AppError(
        'INVALID_INPUT',
        '该审批已经处理过了',
        approval.decision?.decidedBy !== undefined
          ? { decidedBy: approval.decision.decidedBy }
          : undefined,
      );
    }
    if (payloadHash !== undefined && payloadHash !== approval.payloadHash) {
      throw new AppError('APPROVAL_STALE', '审批内容与界面显示的不一致，请重新查看后再决定');
    }
    let approve = approveInput;
    let keptSelection: number[] | undefined;
    if (selection !== undefined) {
      if (approval.kind !== 'butler_proposal') {
        throw new AppError('INVALID_INPUT', '只有管家提议卡支持勾选条目');
      }
      if (approve) {
        keptSelection = validateButlerSelection(approval.payload, selection);
        // 一项都不留 = 拒绝（D70）。
        if (keptSelection.length === 0) approve = false;
      }
    }
    // D80: routines the user kept ("{bot}:{routine}"); only meaningful with approve.
    let keptRoutines: string[] | undefined;
    if (routineSelection !== undefined) {
      if (approval.kind !== 'butler_proposal') {
        throw new AppError('INVALID_INPUT', '只有管家提议卡支持勾选例行事项');
      }
      if (approve) {
        keptRoutines = validateRoutineSelection(approval.payload, routineSelection);
        // Routines without a bot selection keep every bot (validated above: not a project).
        keptSelection ??= (approval.payload['bots'] as unknown[]).map((_, index) => index);
      }
    }
    // D88: handover items the user kept; keys outside the card are rejected. Nothing kept
    // and no new bot to create = a denial (like an empty butler selection).
    let keptHandover: string[] | undefined;
    if (handoverSelection !== undefined) {
      if (approval.kind !== 'bot_handover') {
        throw new AppError('INVALID_INPUT', '只有移交卡支持勾选移交条目');
      }
      if (approve) {
        const checked = validateHandoverSelection(approval.payload, handoverSelection);
        keptHandover = checked.kept;
        if (checked.kept.length === 0 && !checked.createsBot) approve = false;
      }
    }
    // D92 T1a WP4: the lead the user picked on a project proposal card; only a project
    // proposal accepts it and it must stay one of the payload's members.
    let keptLead: string | undefined;
    if (leadBotId !== undefined) {
      if (approval.kind !== 'butler_proposal') {
        throw new AppError('INVALID_INPUT', '只有管家提议卡支持改选负责人');
      }
      const parsed = butlerProposalPayloadSchema.safeParse(approval.payload);
      const data = parsed.success ? parsed.data : null;
      if (
        data === null ||
        data.proposalType !== 'project' ||
        !data.memberBotIds.includes(leadBotId)
      ) {
        throw new AppError(
          'INVALID_INPUT',
          '改选的负责人必须是提议的成员之一（仅建项目组提议支持）',
        );
      }
      keptLead = leadBotId;
    }
    // D73 duration degradation + D140 §3.5: a wider choice is honoured only
    // for kinds that support it **and** only where the card offered it
    // (`payload.durations`). `bot` ("always for this bot") exists for
    // `mcp_tool` / `git_remote` / `computer_control`; `command` (egress: the
    // same bash command again) only for `egress`; `task` (D140 §1.2「本任务内
    // 允许」) for `access` / `agent_tool` / `egress`. An unavailable choice
    // degrades to「仅这一次」— never an error (the card is gone either way).
    if (duration !== undefined && duration !== 'once') {
      const allowed = DURATION_ALLOWED_FOR[approval.kind];
      if (allowed === undefined || !allowed.includes(duration)) {
        duration = 'once';
      } else if (approval.kind === 'access') {
        // Legacy single-path access cards (and historical rows) never carried
        // `payload.durations`: their「本对话内」stays valid. `task` is new
        // (D140): only a card that offered it may record it.
        if (duration === 'task' && !offeredDurations(approval.payload).includes('task')) {
          duration = 'once';
        }
      } else if (!offeredDurations(approval.payload).includes(duration)) {
        duration = 'once';
      }
    }
    // D152：conversation 作用域的 SSH grant 必须有 conversationId 可挂；没有对话
    // 上下文的 ssh 卡（approval.conversationId null）不能记录「本对话内」，降级
    // 为「仅这一次」（bot 档不依赖对话，保留）。
    if (
      (approval.kind === 'ssh_exec' || approval.kind === 'ssh_sftp') &&
      duration === 'conversation' &&
      approval.conversationId === null
    ) {
      duration = 'once';
    }
    const now = this.#deps.clock.now();
    let decision: ApprovalDecision | null =
      approve && keptHandover !== undefined
        ? { handoverSelection: keptHandover }
        : approve && duration !== undefined
          ? { duration }
          : approve && keptSelection !== undefined
            ? {
                selection: keptSelection,
                ...(keptRoutines !== undefined ? { routineSelection: keptRoutines } : {}),
              }
            : null;
    // D92 T1a WP4: a changed lead is recorded alongside the rest of the decision (a
    // plain approval otherwise writes null).
    if (approve && keptLead !== undefined) {
      decision = decision === null ? { leadBotId: keptLead } : { ...decision, leadBotId: keptLead };
    }
    // D121：记录做决定的客户端（纯展示元数据；自动决定不传）。
    if (client !== undefined) {
      const attributed = { ...client, name: sanitizeClientName(client.name) };
      decision =
        decision === null ? { decidedBy: attributed } : { ...decision, decidedBy: attributed };
    }
    await this.#db
      .prepare('update approvals set status = ?, decision_json = ?, decided_at = ? where id = ?')
      .run(approve ? 'approved' : 'denied', decision ? JSON.stringify(decision) : null, now, id);
    const updated = await this.getOrThrow(id);
    const waiter = this.#waiters.get(id);
    if (waiter) {
      this.#waiters.delete(id);
      waiter({ approval: updated, decision: approve ? 'approved' : 'denied' });
    } else {
      const callback = this.#decisionCallbacks.get(id);
      if (callback) {
        this.#decisionCallbacks.delete(id);
        callback({ approval: updated, decision: approve ? 'approved' : 'denied' });
      } else {
        // Nobody waits (e.g. a decision arriving after the run died): finish the
        // lifecycle inline so events and conversation marks stay correct.
        await this.#afterResolution({
          approval: updated,
          decision: approve ? 'approved' : 'denied',
        });
      }
    }
    const settled = await this.getOrThrow(id);
    return (await this.#project([settled]))[0] ?? settled;
  }

  /**
   * W4: the ledger row linked to the approval settled (the effect recorder's
   * `onSettled`): the card's receipt line changed — the approval goes out
   * again on `approval.resolved` (the renderer upserts by id).
   */
  async publishEffect(approvalId: string): Promise<void> {
    const approval = await this.get(approvalId);
    if (approval === null || approval.status === 'pending') return;
    await this.#publishApproval('approval.resolved', approval);
  }

  /**
   * Marks a resolved approval as failed because its post-approval action
   * errored (BR-P08-004: a skill import whose finalize threw). The row was
   * already flipped to `approved` by decide() before the callback ran; an
   * honest terminal state beats a card that reads as successfully approved.
   * Not valid for pending rows (those are cancelled, not failed).
   */
  async fail(id: string, reason: string): Promise<Approval> {
    const approval = await this.get(id);
    if (!approval) throw new AppError('APPROVAL_NOT_FOUND', `审批 ${id} 不存在`);
    if (approval.status === 'pending') {
      throw new AppError('INVALID_INPUT', '待处理的审批不能标记为失败（应走取消）');
    }
    await this.#db
      .prepare(
        "update approvals set status = 'failed', decision_json = ?, decided_at = ? where id = ?",
      )
      .run(JSON.stringify({ error: reason.slice(0, 500) }), this.#deps.clock.now(), id);
    const updated = await this.getOrThrow(id);
    await this.#publishApproval('approval.resolved', updated);
    await this.#publishConversation(updated.conversationId);
    return updated;
  }

  /** Runs after the promise resolves (or inline when no one is waiting). */
  async #afterResolution(outcome: ApprovalOutcome): Promise<void> {
    await this.#publishApproval('approval.resolved', outcome.approval);
    await this.#publishConversation(outcome.approval.conversationId);
    if (
      outcome.approval.runId !== null &&
      (outcome.approval.status !== 'cancelled' || outcome.expired === true) &&
      (await this.#deps.runs.get(outcome.approval.runId))?.status === 'waiting_approval'
    ) {
      await this.#setRunStatus(outcome.approval.runId, 'running');
    }
  }

  // --- cancellation ---------------------------------------------------------

  /**
   * Run ended (cancel/interrupt/…): its pending approvals become cancelled.
   * `environment` approvals (P06) are excluded on purpose: the tool returned
   * immediately and the run usually settles long before the user decides —
   * the request must survive the run (conversation/bot cancellation still
   * applies).
   */
  /** Returns the ids of the approvals it cancelled (W3: their calls never ran). */
  async cancelPendingForRun(runId: string): Promise<string[]> {
    // Non-blocking submissions (`submitNonBlocking`, e.g. a supervisor turn's
    // propose_profile_change, D75 审查 M4) never hold the run: the tool
    // returned at once, so the card outlives the run whatever its kind.
    const rows = (await this.#listPending({ runId }, { excludeKinds: SURVIVES_RUN })).filter(
      (row) => !this.#decisionCallbacks.has(row.id),
    );
    for (const row of rows)
      this.#resolvePending(row.id, {
        approval: await this.#markCancelled(row.id),
        decision: 'cancelled',
      });
    return rows.map((row) => row.id);
  }

  async cancelPendingForConversation(conversationId: string): Promise<void> {
    for (const row of await this.#listPending({ conversationId })) {
      this.#resolvePending(row.id, {
        approval: await this.#markCancelled(row.id),
        decision: 'cancelled',
      });
    }
  }

  async cancelPendingForBot(botId: string): Promise<void> {
    for (const row of await this.#listPending({ botId })) {
      this.#resolvePending(row.id, {
        approval: await this.#markCancelled(row.id),
        decision: 'cancelled',
      });
    }
  }

  /**
   * D152 Phase 4A: cancel the pending SSH cards of one host — `ssh_exec` /
   * `ssh_sftp` rows whose payload carries that `hostId`, optionally only for
   * one Bot (binding removal / handover). A revoked host must not keep a card
   * whose approval could still run the command (design 65 §9.2 / §16.1-8);
   * other kinds (and other hosts' cards) are untouched. Returns the cancelled
   * approval ids.
   */
  async cancelPendingForSshHost(hostId: string, botId?: string): Promise<string[]> {
    const rows = (await this.#listPending(botId !== undefined ? { botId } : {})).filter((row) => {
      if (row.kind !== 'ssh_exec' && row.kind !== 'ssh_sftp') return false;
      try {
        const payload = JSON.parse(row.payload_json) as { hostId?: unknown };
        return payload.hostId === hostId;
      } catch {
        return false;
      }
    });
    for (const row of rows) {
      this.#resolvePending(row.id, {
        approval: await this.#markCancelled(row.id),
        decision: 'cancelled',
      });
    }
    return rows.map((row) => row.id);
  }

  /**
   * D152 4B review: cancel every pending ssh card of one Bot (its ssh-ops
   * capability was withdrawn). Unlike the host variant this needs no payload
   * parsing — the kind and bot columns are enough. Returns the ids.
   */
  async cancelPendingForSshBot(botId: string): Promise<string[]> {
    const rows = (await this.#listPending({ botId })).filter(
      (row) => row.kind === 'ssh_exec' || row.kind === 'ssh_sftp',
    );
    for (const row of rows) {
      this.#resolvePending(row.id, {
        approval: await this.#markCancelled(row.id),
        decision: 'cancelled',
      });
    }
    return rows.map((row) => row.id);
  }

  /**
   * D152 4B review: project overlay lost ssh-ops — cancel the pending ssh cards of
   * that conversation (their execution is now forbidden by the plugin gate anyway;
   * cancelling removes a card the user could still approve). `botId` narrows it to
   * the members that actually lost the capability. Returns the ids.
   */
  async cancelPendingForSshConversation(conversationId: string, botId?: string): Promise<string[]> {
    const rows = (await this.#listPending({ conversationId })).filter(
      (row) =>
        (row.kind === 'ssh_exec' || row.kind === 'ssh_sftp') &&
        (botId === undefined || row.bot_id === botId),
    );
    for (const row of rows) {
      this.#resolvePending(row.id, {
        approval: await this.#markCancelled(row.id),
        decision: 'cancelled',
      });
    }
    return rows.map((row) => row.id);
  }

  /** Bot removed from one conversation (P05): cancel that pair's pendings only. */
  async cancelPendingForBotInConversation(botId: string, conversationId: string): Promise<void> {
    for (const row of await this.#listPending({ botId, conversationId })) {
      this.#resolvePending(row.id, {
        approval: await this.#markCancelled(row.id),
        decision: 'cancelled',
      });
    }
  }

  /** Startup recovery: nothing survives a restart (docs: 待确认审批 → cancelled). */
  async cancelAllPending(): Promise<number> {
    const rows = await this.#listPending({});
    for (const row of rows) {
      await this.#markCancelled(row.id);
      if (row.conversation_id !== null) await this.#publishConversation(row.conversation_id);
    }
    return rows.length;
  }

  // --- queries --------------------------------------------------------------

  async get(id: string): Promise<Approval | null> {
    const row = (await this.#db.prepare('select * from approvals where id = ?').get(id)) as
      ApprovalRow | undefined;
    return row ? rowToApproval(row) : null;
  }

  async getOrThrow(id: string): Promise<Approval> {
    const approval = await this.get(id);
    if (!approval) throw new AppError('APPROVAL_NOT_FOUND', `审批 ${id} 不存在`);
    return approval;
  }

  async list(conversationId?: string): Promise<Approval[]> {
    const rows = (
      conversationId !== undefined
        ? await this.#db
            .prepare(
              'select * from approvals where conversation_id = ? order by created_at desc limit 200',
            )
            .all(conversationId)
        : await this.#db.prepare('select * from approvals order by created_at desc limit 200').all()
    ) as ApprovalRow[];
    return await this.#project(rows.map(rowToApproval));
  }

  /**
   * 某会话里应看到的审批（界面 dock / 任务详情的数据源）：自己的行 + 委派链路
   * 的相关行——同一条审批、同一个 id，不复制请求。`list` 保持严格按
   * `conversation_id` 过滤（内部去重 / 归属判断依赖它）。
   *
   * 候选集不能是「全局最新 200 条再过滤」：审批行永不清理，别的会话积累 200
   * 条之后，本会话里更早的 pending 卡会凭空消失、任务一直等下去。自己会话的
   * 历史仍按 200 条取；pending 单独全取（有 approvals_pending 索引，且阻塞中
   * 的审批数量受并发额度约束），保证任何一张待处理的卡都不会被历史挤掉。
   */
  async listVisibleIn(conversationId: string): Promise<Approval[]> {
    const own = (await this.#db
      .prepare(
        'select * from approvals where conversation_id = ? order by created_at desc limit 200',
      )
      .all(conversationId)) as ApprovalRow[];
    const pending = (await this.#db
      .prepare("select * from approvals where status = 'pending' order by created_at desc")
      .all()) as ApprovalRow[];
    // 最近结束的行也要带上：事件丢失 / 另一端已处理时，reload 靠它把待处理
    // 卡片更新成终态；只取最近 200 次结束，避免把历史全量拉进来。
    const settled = (await this.#db
      .prepare(
        "select * from approvals where status <> 'pending' order by coalesce(decided_at, created_at) desc limit 200",
      )
      .all()) as ApprovalRow[];
    const byId = new Map<string, ApprovalRow>();
    for (const row of [...pending, ...settled, ...own]) byId.set(row.id, row);
    const rows = [...byId.values()].sort((a, b) => b.created_at - a.created_at);
    return (await this.#project(rows.map(rowToApproval))).filter(
      (approval) =>
        approval.conversationId === conversationId ||
        (approval.visibleConversationIds?.includes(conversationId) ?? false),
    );
  }

  /** W4 receipts + v2.3 可见会话投影（读取时计算，不落库）。 */
  async #project(approvals: Approval[]): Promise<Approval[]> {
    const withEffects = await this.#withEffects(approvals);
    const resolver = this.#conversationAudienceResolver;
    if (resolver === null) return withEffects;
    // 同一批读取里多个审批共享同一 run / 会话时复用同一次投影（参与者 Bot 名
    // 等查询不按审批条数重复调用）；单个失败只记日志并保留原审批。
    const projectionCache = new Map<string, ReturnType<typeof resolver>>();
    // 投影是读路径；逐个 await（与原来同步 map 的调用顺序一致），单个失败只
    // 记日志并保留原审批。
    return await Promise.all(
      withEffects.map(async (approval) => {
        let visible: string[];
        let sourceConversation: ApprovalSourceConversation | undefined;
        try {
          const key = `${approval.runId ?? ''}\u0000${approval.conversationId ?? ''}`;
          let pending = projectionCache.get(key);
          if (pending === undefined) {
            pending = resolver({
              runId: approval.runId,
              conversationId: approval.conversationId,
            });
            projectionCache.set(key, pending);
          }
          const projection = await pending;
          const ids = Array.isArray(projection) ? projection : projection.conversationIds;
          sourceConversation = Array.isArray(projection)
            ? undefined
            : projection.sourceConversation;
          visible = ids.filter((id) => id !== approval.conversationId);
        } catch (error) {
          this.#deps.logger.warn(
            {
              approvalId: approval.id,
              error: error instanceof Error ? error.message : String(error),
            },
            'approval audience lookup failed',
          );
          return approval;
        }
        if (visible.length === 0 && sourceConversation === undefined) return approval;
        return {
          ...approval,
          ...(visible.length > 0 ? { visibleConversationIds: visible } : {}),
          ...(sourceConversation !== undefined ? { sourceConversation } : {}),
        };
      }),
    );
  }

  /**
   * W4 receipts: approvals with the effect-ledger outcome of their tool call
   * (`effect`), one batched cross-database lookup for the whole list. Old
   * approvals / non-external calls have no row and stay as they are.
   */
  async #withEffects(approvals: Approval[]): Promise<Approval[]> {
    const lookup = this.#deps.effects;
    if (lookup === undefined || approvals.length === 0) return approvals;
    let effects: Map<string, ToolEffect>;
    try {
      effects = await lookup.forApprovals(approvals.map((approval) => approval.id));
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'approval receipts lookup failed',
      );
      return approvals;
    }
    return approvals.map((approval) => {
      const effect = effects.get(approval.id);
      return effect !== undefined ? { ...approval, effect: approvalEffectOf(effect) } : approval;
    });
  }

  /** approval.created / approval.resolved with the receipt attached (W4). */
  async #publishApproval(
    event: 'approval.created' | 'approval.resolved',
    approval: Approval,
  ): Promise<void> {
    this.#deps.publish(event, {
      conversationId: approval.conversationId,
      approval: (await this.#project([approval]))[0] ?? approval,
      ...(approval.decision?.decidedBy !== undefined
        ? { decidedBy: approval.decision.decidedBy }
        : {}),
    });
  }

  /**
   * W4 复查 S4: a pending card of these runs flagged「上次同样的操作结果未知」
   * (payload.priorEffect.status = 'uncertain').
   */
  async hasPendingUncertainRepeat(runIds: readonly string[]): Promise<boolean> {
    if (runIds.length === 0) return false;
    const dialect = this.#db.dialect;
    const row = await this.#db
      .prepare(
        `select 1 from approvals
          where status = 'pending'
            and ${sqlJsonText(dialect, 'payload_json', '$.priorEffect.status')} = 'uncertain'
            and run_id in (${runIds.map(() => '?').join(', ')})
          limit 1`,
      )
      .get(...runIds);
    return row !== undefined;
  }

  /**
   * W4 复查 B1: the approvals among `ids` the **user** refused — status
   * 'denied', decided by hand (not unattended's floor, not cancelled). Only
   * such rows make the dedupe gate answer「用户已拒绝相同操作」.
   */
  async userDeniedIds(ids: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const unique = [...new Set(ids.filter((id) => id.length > 0))];
    for (let start = 0; start < unique.length; start += 200) {
      const chunk = unique.slice(start, start + 200);
      const rows = (await this.#db
        .prepare(
          `select id from approvals
            where status = 'denied' and auto_approved = 0 and decided_at is not null
              and id in (${chunk.map(() => '?').join(', ')})`,
        )
        .all(...chunk)) as Array<{ id: string }>;
      for (const row of rows) out.add(row.id);
    }
    return out;
  }

  async pendingCount(conversationId: string): Promise<number> {
    return (
      (await this.#db
        .prepare(
          "select count(*) as n from approvals where conversation_id = ? and status = 'pending'",
        )
        .get(conversationId)) as { n: number }
    ).n;
  }

  /** Pending approvals of one kind in one conversation (butler proposal dedupe, D70). */
  async pendingOfKind(conversationId: string, kind: ApprovalKind): Promise<Approval[]> {
    return (
      (await this.#db
        .prepare(
          "select * from approvals where status = 'pending' and conversation_id = ? and kind = ? order by created_at",
        )
        .all(conversationId, kind)) as ApprovalRow[]
    ).map(rowToApproval);
  }

  /**
   * D72 workdir-side agent config confirmations the user approved for one
   * bot in one conversation (`agent_tool` subtype `config`), newest first.
   * Targeted by subtype (not capped by other approvals, review L6);
   * unattended auto-approvals never count as remembered (review M2).
   */
  async approvedAgentConfigs(conversationId: string, botId: string): Promise<Approval[]> {
    const dialect = this.#db.dialect;
    return (
      (await this.#db
        .prepare(
          `select * from approvals where kind = 'agent_tool' and status = 'approved' and auto_approved = 0 and conversation_id = ? and bot_id = ? and ${sqlJsonText(dialect, 'payload_json', '$.kind')} = 'config' order by created_at desc limit 50`,
        )
        .all(conversationId, botId)) as ApprovalRow[]
    ).map(rowToApproval);
  }

  /**
   * P06 dedupe: the still-pending environment approval for one catalog item,
   * or null. A second request for the same item while the first card is
   * undecided must reuse it instead of stacking cards.
   */
  async pendingEnvironmentFor(item: string): Promise<Approval | null> {
    const rows = (await this.#db
      .prepare(
        "select * from approvals where status = 'pending' and kind = 'environment' order by created_at desc",
      )
      .all()) as ApprovalRow[];
    for (const row of rows) {
      const approval = rowToApproval(row);
      if (String(approval.payload['item'] ?? '') === item) return approval;
    }
    return null;
  }

  /** One-line description for context rendering, notifications and summaries. */
  async describe(approval: Approval): Promise<string> {
    const botName =
      approval.botId !== null
        ? ((await this.#deps.bots.get(approval.botId))?.name ?? approval.botId)
        : '';
    switch (approval.kind) {
      case 'access': {
        const payload = accessApprovalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return '访问授权请求';
        const target = accessTargetText(payload.data);
        const verb = accessVerbText(payload.data);
        return `${botName} 申请${verb} ${target}`;
      }
      case 'unsandboxed':
        return `${botName} 申请在沙箱外执行命令：${String(approval.payload['command'] ?? '')}`;
      case 'command':
        return `${botName} 申请执行命令（逐条确认模式）：${String(approval.payload['command'] ?? '')}`;
      case 'git_remote': {
        const op = String(approval.payload['operation'] ?? '');
        const args = Array.isArray(approval.payload['args'])
          ? (approval.payload['args'] as string[]).join(' ')
          : '';
        return `${botName} 申请执行 git ${op}${args.length > 0 ? ` ${args}` : ''}（沙箱外，需确认）`;
      }
      case 'environment': {
        const payload = environmentApprovalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return `${botName} 申请安装环境`;
        const data = payload.data;
        const size =
          data.sizeBytes > 0
            ? `，约 ${Math.max(1, Math.round(data.sizeBytes / 1024 / 1024))}MB`
            : '';
        return `${botName} 申请安装 ${data.displayName || data.item} ${data.version}${size}（${data.reason || '未说明原因'}）`;
      }
      case 'profile_change': {
        const payload = profileChangeApprovalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return `${botName} 建议修改自己的 Profile`;
        const fields = payload.data.changes.map((change) => change.field).join('、');
        const targetName = payload.data.botName ?? payload.data.botId;
        const target =
          targetName !== undefined
            ? `${botName} 建议修改成员「${targetName}」的 Profile`
            : `${botName} 建议修改自己的 Profile`;
        return `${target}（${fields}）：${payload.data.reason || '未说明原因'}`;
      }
      case 'group_leader_action': {
        const payload = groupLeaderActionApprovalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return `${botName} 申请管理本组成员`;
        return `${botName}（分组负责人）申请${payload.data.summary}`;
      }
      case 'skill_import': {
        const payload = skillImportApprovalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return '技能导入请求';
        const data = payload.data;
        const compat =
          data.scan.compatibility === 'compatible'
            ? '兼容'
            : data.scan.compatibility === 'partial'
              ? '部分兼容'
              : '不兼容';
        return `导入技能 ${data.name}（来源 ${data.sourceUrl}，commit ${data.commitOid.slice(0, 10)}；${compat}${data.missingDeps.length > 0 ? `，缺少依赖 ${data.missingDeps.join('、')}` : ''}）`;
      }
      case 'skill_preset': {
        const payload = skillPresetApprovalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return '技能安装请求';
        const data = payload.data;
        return `安装技能 ${data.displayName}（应用内置推荐，v${data.version}${data.missingDeps.length > 0 ? `，缺少依赖 ${data.missingDeps.join('、')}` : ''}）：${data.summary}`;
      }
      case 'butler_proposal':
        return `${botName} ${describeButlerProposal(approval.payload)}`;
      case 'bot_handover':
        return `${botName} ${describeBotHandover(approval.payload)}`;
      case 'mcp_tool': {
        const payload = mcpToolApprovalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return 'MCP 工具调用请求';
        const data = payload.data;
        const args = data.argsSummary.length > 0 ? `，参数 ${data.argsSummary}` : '';
        const risk = data.risk !== undefined ? `，${MCP_RISK_LABELS[data.risk]}` : '';
        // Notifications / the unattended summary: recipients capped (the
        // card itself lists them in full).
        const recipientText =
          data.recipients !== undefined && data.recipients.length > 0
            ? data.recipients.map((r) => `${r.key}=${r.value}`).join('；')
            : '';
        const recipients =
          recipientText.length > 0
            ? `，收件方 ${recipientText.length > DESCRIBE_RECIPIENTS_MAX_CHARS ? `${recipientText.slice(0, DESCRIBE_RECIPIENTS_MAX_CHARS)}…` : recipientText}`
            : '';
        if (data.connectionId !== undefined) {
          return `${appToolLabel(data)}（${data.risk !== undefined ? MCP_RISK_LABELS[data.risk] : '未分级'}${recipients}${args}）`;
        }
        return `调用 MCP 工具 ${data.toolName}（服务器「${data.serverName}」${risk}${recipients}${args}）`;
      }
      case 'agent_tool':
        return `${botName} ${describeAgentTool(approval.payload)}`;
      case 'egress':
        return `${botName} ${describeEgress(approval.payload)}`;
      case 'mail_send': {
        const to = Array.isArray(approval.payload['to'])
          ? (approval.payload['to'] as string[]).join(', ')
          : '';
        const subject = String(approval.payload['subject'] ?? '');
        return `${botName} 申请发送邮件${to.length > 0 ? `给 ${to}` : ''}${subject.length > 0 ? `：${subject}` : ''}`;
      }
      case 'computer_control':
        // D105：动作摘要只含方法名与目标应用；文本参数（type / paste / set_value）
        // 走 sensitiveParams，不进审批卡明文（docs/design/52 §5）。
        return `${botName} 申请操控本机桌面应用${approval.payload['app'] ? `：${String(approval.payload['app'])}` : ''}`;
      case 'ssh_exec': {
        // D152：主机 + 命令（截断 200）；payload 不含任何密钥材料。
        const target = sshTargetText(approval.payload);
        const command = truncateForApproval(String(approval.payload['command'] ?? ''));
        return `${botName} 申请在 ${target} 执行远程命令：${command}`;
      }
      case 'ssh_sftp': {
        // D152 Phase 5B：payload 是 remotePath + operation（没有 `path`）。
        const target = sshTargetText(approval.payload);
        const operation =
          approval.payload['operation'] === 'write'
            ? '上传'
            : approval.payload['operation'] === 'read'
              ? '下载'
              : '传输';
        const remotePath = truncateForApproval(
          String(approval.payload['remotePath'] ?? approval.payload['actionPreview'] ?? ''),
        );
        return `${botName} 申请在 ${target} ${operation}文件${remotePath.length > 0 ? `：${remotePath}` : ''}`;
      }
      default:
        return `${botName} 请求确认（${approval.kind}）`;
    }
  }

  /** Renders the folded card line shown in the conversation context. */
  async renderContextLine(approval: Approval): Promise<string> {
    const botName =
      approval.botId !== null
        ? ((await this.#deps.bots.get(approval.botId))?.name ?? approval.botId)
        : '';
    if (approval.kind === 'access') {
      const parsed = accessApprovalPayloadSchema.safeParse(approval.payload);
      const verb = parsed.success ? accessVerbText(parsed.data) : '访问';
      const target = parsed.success
        ? accessTargetText(parsed.data)
        : String(approval.payload['path'] ?? '');
      const actor = botName.length > 0 ? `${botName} ` : '';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${actor}申请${verb} ${target}`;
        case 'approved': {
          const duration = approval.decision?.duration;
          const suffix =
            approval.autoApproved === true
              ? `（${autoModeWord(approval)}自动批准，仅这一次）`
              : duration === 'conversation'
                ? '（本对话内一直允许）'
                : duration === 'task'
                  ? '（本任务内一直允许）'
                  : '（仅这一次）';
          return `[系统] 用户允许${actor}${verb} ${target}${suffix}`;
        }
        case 'denied':
          return `[系统] 用户拒绝${actor}${verb} ${target}`;
        case 'cancelled':
          return `[系统] 已取消：${actor}申请${verb} ${target}`;
        case 'failed':
          return `[系统] 处理失败：${actor}申请${verb} ${target}${failureSuffix(approval)}`;
      }
    }
    const command = String(approval.payload['command'] ?? '');
    if (approval.kind === 'environment') {
      const parsed = environmentApprovalPayloadSchema.safeParse(approval.payload);
      const target = parsed.success
        ? parsed.data.displayName || parsed.data.item
        : String(approval.payload['item'] ?? '环境');
      const label = `安装 ${target}`;
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${botName} 申请${label}`;
        case 'approved':
          return approval.autoApproved
            ? `[系统] 用户批准${label}（${autoModeWord(approval)}自动批准）`
            : `[系统] 用户批准${label}`;
        case 'denied':
          return `[系统] 用户拒绝${label}`;
        case 'cancelled':
          return `[系统] 已取消：${botName} 申请${label}`;
        case 'failed':
          return `[系统] 处理失败：${botName} 申请${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'profile_change') {
      const parsed = profileChangeApprovalPayloadSchema.safeParse(approval.payload);
      const fields = parsed.success
        ? parsed.data.changes.map((c) => c.field).join('、')
        : 'Profile';
      const targetName =
        parsed.success && parsed.data.botId !== undefined
          ? (parsed.data.botName ?? parsed.data.botId)
          : null;
      const label =
        targetName !== null
          ? `修改成员「${targetName}」的 Profile（${fields}）`
          : `修改自己的 Profile（${fields}）`;
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${botName} 建议${label}`;
        case 'approved':
          return approval.autoApproved
            ? `[系统] 用户批准${label}（${autoModeWord(approval)}自动批准）`
            : `[系统] 用户批准${label}`;
        case 'denied':
          return `[系统] 用户拒绝${label}`;
        case 'cancelled':
          return `[系统] 已取消：${botName} 建议${label}`;
        case 'failed':
          return `[系统] 处理失败：${botName} 建议${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'group_leader_action') {
      const parsed = groupLeaderActionApprovalPayloadSchema.safeParse(approval.payload);
      const label = parsed.success ? parsed.data.summary : '管理本组成员';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${botName} 申请${label}`;
        case 'approved':
          return `[系统] 用户批准：${botName} 申请${label}`;
        case 'denied':
          return `[系统] 用户拒绝：${botName} 申请${label}`;
        case 'cancelled':
          return `[系统] 已取消：${botName} 申请${label}`;
        case 'failed':
          return `[系统] 处理失败：${botName} 申请${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'skill_import') {
      const parsed = skillImportApprovalPayloadSchema.safeParse(approval.payload);
      const name = parsed.success ? parsed.data.name : String(approval.payload['name'] ?? '技能');
      const label = `导入技能 ${name}`;
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${label}`;
        case 'approved':
          return approval.autoApproved
            ? `[系统] 用户批准${label}（${autoModeWord(approval)}自动批准）`
            : `[系统] 用户批准${label}，技能已入技能库并启用`;
        case 'denied':
          return `[系统] 用户拒绝${label}`;
        case 'cancelled':
          return `[系统] 已取消：${label}`;
        case 'failed':
          return `[系统] 处理失败：${label}${failureSuffix(approval)}（内容未安装）`;
      }
    }
    if (approval.kind === 'butler_proposal') {
      const label = describeButlerProposal(approval.payload);
      const kept = approval.decision?.selection;
      const keptNote =
        kept !== undefined ? `（用户保留了第 ${kept.map((i) => i + 1).join('、')} 项）` : '';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${botName} ${label}`;
        case 'approved':
          return `[系统] 用户确认了${label}${keptNote}`;
        case 'denied':
          return `[系统] 用户拒绝了${label}`;
        case 'cancelled':
          return `[系统] 已取消：${botName} ${label}`;
        case 'failed':
          return `[系统] 处理失败：${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'bot_handover') {
      const label = describeBotHandover(approval.payload);
      const kept = approval.decision?.handoverSelection;
      const keptNote = kept !== undefined ? `（用户保留了 ${kept.length} 项）` : '';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${botName} ${label}`;
        case 'approved':
          return `[系统] 用户确认了${label}${keptNote}（由宿主按清单执行，结果以移交结果通知为准）`;
        case 'denied':
          return `[系统] 用户拒绝了${label}`;
        case 'cancelled':
          return `[系统] 已取消：${botName} ${label}`;
        case 'failed':
          return `[系统] 已执行但未全部成功：${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'ssh_exec' || approval.kind === 'ssh_sftp') {
      const target = sshTargetText(approval.payload);
      const sftpOperation =
        approval.payload['operation'] === 'write'
          ? '上传'
          : approval.payload['operation'] === 'read'
            ? '下载'
            : '传输';
      const detail = truncateForApproval(
        String(
          approval.kind === 'ssh_sftp'
            ? (approval.payload['remotePath'] ?? approval.payload['actionPreview'] ?? '')
            : (approval.payload['command'] ?? ''),
        ),
      );
      const label =
        approval.kind === 'ssh_sftp'
          ? `在 ${target} ${sftpOperation}文件${detail.length > 0 ? `：${detail}` : ''}`
          : `在 ${target} 执行远程命令${detail.length > 0 ? `：${detail}` : ''}`;
      const scopeWord = approval.kind === 'ssh_sftp' ? '这条路径' : '这条命令';
      const actor = botName.length > 0 ? `${botName} ` : '';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${actor}申请${label}`;
        case 'approved': {
          const suffix =
            approval.autoApproved === true
              ? `（${autoModeWord(approval)}自动批准，仅这一次）`
              : approval.decision?.duration === 'conversation'
                ? `（本对话内${scopeWord}一直允许）`
                : approval.decision?.duration === 'bot'
                  ? `（对该员工总是允许${scopeWord}）`
                  : '（仅这一次）';
          return `[系统] 用户允许${actor}${label}${suffix}`;
        }
        case 'denied':
          return `[系统] 用户拒绝${actor}${label}`;
        case 'cancelled':
          return `[系统] 已取消：${actor}${label}`;
        case 'failed':
          return `[系统] 处理失败：${actor}${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'egress') {
      const label = describeEgress(approval.payload, true);
      const actor = botName.length > 0 ? `${botName} ` : '';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${actor}${label}`;
        case 'approved': {
          const suffix =
            approval.autoApproved === true
              ? `（${autoShortWord(approval)}自动批准）`
              : approval.decision?.duration === 'conversation'
                ? '（本对话内一直允许）'
                : approval.decision?.duration === 'task'
                  ? '（本任务内一直允许）'
                  : approval.decision?.duration === 'command'
                    ? '（本对话内相同命令）'
                    : '（仅这一次）';
          return `[系统] 用户允许${actor}${label}${suffix}`;
        }
        case 'denied':
          return `[系统] 用户拒绝${actor}${label}`;
        case 'cancelled':
          return `[系统] 已取消：${actor}${label}`;
        case 'failed':
          return `[系统] 处理失败：${actor}${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'agent_tool') {
      const label = describeAgentTool(approval.payload, true);
      const actor = botName.length > 0 ? `${botName} ` : '';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${actor}${label}`;
        case 'approved': {
          const suffix =
            approval.autoApproved === true
              ? `（${autoModeWord(approval)}自动批准，仅这一次）`
              : approval.decision?.duration === 'conversation'
                ? '（本对话内一直允许）'
                : approval.decision?.duration === 'task'
                  ? '（本任务内一直允许）'
                  : '（仅这一次）';
          return `[系统] 用户允许${actor}${label}${suffix}`;
        }
        case 'denied':
          return approval.autoApproved === true
            ? `[系统] 已拒绝${actor}${label}（${autoModeWord(approval)}：触及应用数据目录）`
            : `[系统] 用户拒绝${actor}${label}`;
        case 'cancelled':
          return `[系统] 已取消：${actor}${label}`;
        case 'failed':
          return `[系统] 处理失败：${actor}${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'mcp_tool') {
      const parsed = mcpToolApprovalPayloadSchema.safeParse(approval.payload);
      const toolName = parsed.success
        ? parsed.data.toolName
        : String(approval.payload['toolName'] ?? '');
      const serverName = parsed.success ? parsed.data.serverName : '';
      const risk = parsed.success && parsed.data.risk !== undefined ? parsed.data.risk : null;
      const label =
        parsed.success && parsed.data.connectionId !== undefined
          ? appToolLabel(parsed.data)
          : `调用 MCP 工具 ${toolName}${serverName.length > 0 ? `（服务器「${serverName}」）` : ''}`;
      const riskNote = risk !== null ? MCP_RISK_LABELS[risk] : null;
      const actor = botName.length > 0 ? `${botName} ` : '';
      // D73: how long an app-tool approval holds (grant duration of the user's choice).
      const durationNote =
        approval.autoApproved !== true && approval.decision?.duration === 'conversation'
          ? '，本对话内一直允许'
          : approval.autoApproved !== true && approval.decision?.duration === 'bot'
            ? '，对该员工总是允许'
            : '';
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${actor}${label}${riskNote !== null ? `（${riskNote}）` : ''}`;
        case 'approved':
          return approval.autoApproved === true
            ? `[系统] ${autoShortWord(approval)}自动批准${riskNote !== null ? `（${riskNote}）` : ''}：${actor}${label}`
            : `[系统] 用户允许${actor}${label}${riskNote !== null ? `（${riskNote}${durationNote}）` : durationNote.length > 0 ? `（${durationNote.slice(1)}）` : ''}`;
        case 'denied':
          return `[系统] 用户拒绝${actor}${label}`;
        case 'cancelled':
          return `[系统] 已取消：${actor}${label}`;
        case 'failed':
          return `[系统] 处理失败：${actor}${label}${failureSuffix(approval)}`;
      }
    }
    if (approval.kind === 'skill_preset') {
      const parsed = skillPresetApprovalPayloadSchema.safeParse(approval.payload);
      const name = parsed.success
        ? parsed.data.displayName || parsed.data.name
        : String(approval.payload['name'] ?? '技能');
      const label = `安装技能 ${name}`;
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${label}`;
        case 'approved':
          return approval.autoApproved
            ? `[系统] 用户批准${label}（${autoModeWord(approval)}自动批准）`
            : `[系统] 用户批准${label}，技能已安装并启用`;
        case 'denied':
          return `[系统] 用户拒绝${label}`;
        case 'cancelled':
          return `[系统] 已取消：${label}`;
        case 'failed':
          return `[系统] 处理失败：${label}${failureSuffix(approval)}（未安装）`;
      }
    }
    if (approval.kind === 'worktree_apply') {
      const parsed = worktreeApplyApprovalPayloadSchema.safeParse(approval.payload);
      const title =
        parsed.success && parsed.data.taskTitle.length > 0
          ? parsed.data.taskTitle
          : parsed.success
            ? parsed.data.worktreePath
            : '隔离目录';
      const label = `应用隔离目录的改动（${title}）`;
      switch (approval.status) {
        case 'pending':
          return `[系统] 等待用户确认：${label}`;
        case 'approved':
          return approval.autoApproved
            ? `[系统] 用户批准${label}（${autoModeWord(approval)}自动批准）`
            : `[系统] 用户批准${label}`;
        case 'denied':
          return `[系统] 用户拒绝${label}，隔离目录保留`;
        case 'cancelled':
          return `[系统] 已取消：${label}，隔离目录保留`;
        case 'failed':
          return `[系统] 处理失败：${label}${failureSuffix(approval)}`;
      }
    }
    const label =
      approval.kind === 'unsandboxed'
        ? '在沙箱外执行'
        : approval.kind === 'git_remote'
          ? `执行 git ${String(approval.payload['operation'] ?? '')}`
          : '执行';
    const display =
      approval.kind === 'git_remote' && Array.isArray(approval.payload['args'])
        ? (approval.payload['args'] as string[]).join(' ')
        : command;
    switch (approval.status) {
      case 'pending':
        return `[系统] 等待用户确认：${label} ${display}`;
      case 'approved':
        return `[系统] 用户批准${label}：${display}`;
      case 'denied':
        return `[系统] 用户拒绝${label}：${display}`;
      case 'cancelled':
        return `[系统] 已取消${label}：${display}`;
      case 'failed':
        return `[系统] 处理失败${label}：${display}${failureSuffix(approval)}`;
    }
  }

  /** Auto-approvals for the unattended summary dialog. */
  async summary(since?: number): Promise<
    Array<{
      approvalId: string;
      kind: string;
      conversationId: string | null;
      botId: string | null;
      detail: string;
      createdAt: number;
      effectStatus?: ToolEffect['status'];
    }>
  > {
    const rows = (
      since !== undefined
        ? await this.#db
            .prepare(
              'select * from approvals where auto_approved = 1 and created_at > ? order by created_at desc limit 500',
            )
            .all(since)
        : await this.#db
            .prepare(
              'select * from approvals where auto_approved = 1 order by created_at desc limit 500',
            )
            .all()
    ) as ApprovalRow[];
    const withEffects = await this.#withEffects(rows.map(rowToApproval));
    return await Promise.all(
      withEffects.map(async (approval) => ({
        approvalId: approval.id,
        kind: approval.kind,
        conversationId: approval.conversationId,
        botId: approval.botId,
        detail: await this.describe(approval),
        createdAt: approval.createdAt,
        ...(approval.effect !== undefined ? { effectStatus: approval.effect.status } : {}),
      })),
    );
  }

  /** Called by the gateway when a file access was satisfied by a grant. */
  noteGrantUsed(grantId: string, identity: RunIdentity): void {
    const key = `${identity.runId}:${grantId}`;
    if (this.#grantUsedLogged.has(key)) return;
    this.#grantUsedLogged.add(key);
    this.#deps.audit(identity, 'grant_used', { grantId });
  }

  /** Generic event emission for permission-adjacent core events. */
  publishEvent(event: string, payload: unknown): void {
    this.#deps.publish(event, payload);
  }

  // --- internals ------------------------------------------------------------

  #resolvePending(id: string, outcome: ApprovalOutcome): void {
    const waiter = this.#waiters.get(id);
    if (waiter) {
      this.#waiters.delete(id);
      waiter(outcome);
      return;
    }
    const callback = this.#decisionCallbacks.get(id);
    if (callback) {
      this.#decisionCallbacks.delete(id);
      callback(outcome);
    }
  }

  async #markCancelled(id: string): Promise<Approval> {
    const current = await this.get(id);
    if (!current || current.status !== 'pending') return current ?? (await this.getOrThrow(id));
    await this.#db
      .prepare("update approvals set status = 'cancelled', decided_at = ? where id = ?")
      .run(this.#deps.clock.now(), id);
    const updated = await this.getOrThrow(id);
    await this.#publishApproval('approval.resolved', updated);
    return updated;
  }

  #cancelledOutcome(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    _why: string,
  ): ApprovalOutcome {
    void _why;
    const stub = {
      id: '',
      kind,
      botId: identity.botId,
      conversationId: identity.conversationId,
      runId: identity.runId,
      payload,
      status: 'cancelled' as ApprovalStatus,
      decision: null,
      autoApproved: false,
      messageId: null,
      createdAt: this.#deps.clock.now(),
      decidedAt: this.#deps.clock.now(),
    } satisfies Approval;
    return { approval: stub, decision: 'cancelled' };
  }

  async #insert(
    identity: RunIdentity,
    kind: ApprovalKind,
    payload: Record<string, unknown>,
    opts: { status: ApprovalStatus; autoApproved?: boolean; decision?: ApprovalDecision | null },
  ): Promise<Approval> {
    const id = newId('apr');
    // v2.3 §3.7: a delegated execution's cards go to the issuer's chat, not
    // the exchange conversation the run occupies.
    const conversationId =
      this.#userConversationResolver !== null
        ? await this.#userConversationResolver(identity)
        : identity.conversationId;
    await this.#db
      .prepare(
        'insert into approvals (id, kind, bot_id, conversation_id, run_id, payload_json, status, decision_json, auto_approved, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        kind,
        identity.botId,
        conversationId,
        identity.runId,
        JSON.stringify(payload),
        opts.status,
        opts.decision ? JSON.stringify(opts.decision) : null,
        opts.autoApproved === true ? 1 : 0,
        this.#deps.clock.now(),
      );
    // W2: the effect ledger links the calling tool call's row to its approval.
    activeEffectHooks()?.noteApproval(id, identity.runId);
    return await this.getOrThrow(id);
  }

  async #updateRow(id: string, patch: { messageId?: string | null }): Promise<Approval> {
    const current = await this.getOrThrow(id);
    await this.#db
      .prepare('update approvals set message_id = ? where id = ?')
      .run(patch.messageId ?? current.messageId, id);
    return await this.getOrThrow(id);
  }

  /** Card notification: content links to the approval; payload stays on the row. */
  async #insertCard(approval: Approval) {
    // Mid-turn permission cards never become conversation content. While the
    // decision waits the dock is the popup; afterwards an automatic decision
    // (unattended — it never reached the dock) or an egress / taint-flagged
    // card (D73 trail) keeps a folded record line — in the current session
    // only: notifyEphemeral sends an in-memory message that is never persisted
    // and never enters the bot's context. Other kinds ignore the flag and keep
    // their persisted card (import / install / handover folded records).
    const record =
      approval.autoApproved === true ||
      approval.kind === 'egress' ||
      approval.payload['tainted'] === true;
    const input = {
      conversationId: approval.conversationId ?? '',
      senderType: 'system' as const,
      kind: 'card' as const,
      event: 'approval',
      text: '',
      runId: approval.runId,
      approvalId: approval.id,
      cardType: approval.kind,
      ...(approval.botId !== null ? { cardOwnerBotId: approval.botId } : {}),
      ...(record ? { cardRecord: true } : {}),
    };
    const ephemeral = isEphemeralApprovalCardType(approval.kind);
    const card = ephemeral
      ? await this.#deps.messages.appendEphemeralCard(input)
      : await this.#deps.messages.append(input);
    this.#deps.publish('message.created', {
      conversationId: card.conversationId,
      message: card,
    });
    return card;
  }

  /** Stores the persisted card's message id (in-memory cards stay unlinkable). */
  async #linkCard(approval: Approval, card: { id: string }): Promise<Approval> {
    if (isEphemeralApprovalCardType(approval.kind)) return approval;
    return await this.#updateRow(approval.id, { messageId: card.id });
  }

  async #setRunStatus(runId: string, status: Run['status']): Promise<void> {
    const run = await this.#deps.runs.get(runId);
    if (!run) return;
    if (status === 'waiting_approval' && run.status !== 'running') return;
    if (status === 'running' && run.status !== 'waiting_approval') return;
    const updated = await this.#deps.runs.update(runId, { status });
    this.#deps.publish('run.status', { run: updated });
  }

  async #publishConversation(conversationId: string | null): Promise<void> {
    if (conversationId === null) return;
    const conversation = await this.#deps.conversations.get(conversationId);
    if (conversation) this.#deps.publish('conversation.updated', { conversation });
  }

  async #listPending(
    filter: { runId?: string; conversationId?: string; botId?: string },
    options: { excludeKinds?: ApprovalKind[] } = {},
  ): Promise<ApprovalRow[]> {
    const clauses = ["status = 'pending'"];
    const params: string[] = [];
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.conversationId !== undefined) {
      clauses.push('conversation_id = ?');
      params.push(filter.conversationId);
    }
    if (filter.botId !== undefined) {
      clauses.push('bot_id = ?');
      params.push(filter.botId);
    }
    for (const kind of options.excludeKinds ?? []) {
      clauses.push('kind != ?');
      params.push(kind);
    }
    return (await this.#db
      .prepare(`select * from approvals where ${clauses.join(' and ')}`)
      .all(...params)) as ApprovalRow[];
  }
}

/** Audit cap for the outbound content of an `egress_tainted` entry (the card keeps it in full). */
const EGRESS_AUDIT_TARGET_MAX_CHARS = 1_000;
/** The conversation-context / notification line caps the outbound content. */
const EGRESS_DESCRIBE_TARGET_MAX_CHARS = 200;

const EGRESS_CHANNEL_LABELS: Record<string, string> = {
  web_fetch: '抓取网页',
  web_search: '联网搜索',
  browser: '浏览器操作',
  app_tool: '应用工具',
  mcp_tool: 'MCP 工具',
  bash: '执行命令',
  git_remote: 'git 远程操作',
  watch: '网页监看',
  /** D140-3：request_network 的网络授权卡（折叠记录 / 审计摘要一行）。 */
  network: '外部网络',
};

/** Channel of a tainted approval for the audit: egress cards carry it, `command` / `git_remote` are fixed. */
function egressChannelOf(kind: ApprovalKind, payload: Record<string, unknown>): string {
  if (kind === 'egress') return String(payload['channel'] ?? '');
  if (kind === 'mcp_tool') {
    return typeof payload['connectionId'] === 'string' && payload['connectionId'].length > 0
      ? 'app_tool'
      : 'mcp_tool';
  }
  return kind === 'git_remote' ? 'git_remote' : 'bash';
}

function egressTargetOf(kind: ApprovalKind, payload: Record<string, unknown>): string {
  if (kind === 'egress') return String(payload['target'] ?? '');
  if (kind === 'mcp_tool') {
    // Tainted mcp_tool cards carry the full (already redacted) arguments.
    const full = payload['argsFull'];
    const tool = String(payload['toolName'] ?? '');
    return typeof full === 'string' && full.length > 0
      ? `${tool} ${full}`
      : `${tool} ${String(payload['argsSummary'] ?? '')}`.trim();
  }
  if (kind === 'git_remote') {
    const args = Array.isArray(payload['args']) ? (payload['args'] as string[]).join(' ') : '';
    return `git ${String(payload['operation'] ?? '')} ${args}`.trim();
  }
  return String(payload['command'] ?? '');
}

/**
 * Target text of an access payload (D140 §1.2): a multi-path card summarizes
 * as「N 个路径（首路径…）」; single-path rows (and historical ones) keep the
 * bare path.
 */
function accessTargetText(data: {
  path?: string | undefined;
  paths?: Array<{ path: string; access: 'read' | 'write' }> | undefined;
}): string {
  const paths = data.paths ?? [];
  if (paths.length > 1) return `${paths.length} 个路径（${paths[0]!.path}…）`;
  if (paths.length === 1) return paths[0]!.path;
  return data.path ?? '';
}

/** Verb of an access payload: a multi-path card mixes modes, so「访问」. */
function accessVerbText(data: {
  access?: 'read' | 'write' | undefined;
  paths?: Array<{ path: string; access: 'read' | 'write' }> | undefined;
}): string {
  const accesses = new Set<'read' | 'write' | undefined>([
    ...(data.paths ?? []).map((entry) => entry.access),
    data.access,
  ]);
  return accesses.size > 1 || accesses.has(undefined)
    ? '访问'
    : accesses.has('write')
      ? '写入'
      : '读取';
}

/**
 * One-line summary of an egress payload (D73 P2): the channel + what goes out. With `untrusted`
 * (conversation context) the model-chosen target is wrapped in `<untrusted>` like other cards.
 */
function describeEgress(payload: Record<string, unknown>, untrusted = false): string {
  const parsed = egressApprovalPayloadSchema.safeParse(payload);
  if (!parsed.success) return '外发操作确认（读取过应用数据）';
  const data = parsed.data;
  const target =
    data.target.length > EGRESS_DESCRIBE_TARGET_MAX_CHARS
      ? `${data.target.slice(0, EGRESS_DESCRIBE_TARGET_MAX_CHARS)}…`
      : data.target;
  const shown = untrusted ? `<untrusted>${neutralizeUntrusted(target)}</untrusted>` : target;
  return `外发确认（已读取应用数据）· ${EGRESS_CHANNEL_LABELS[data.channel] ?? data.channel}：${shown}`;
}

/** One-line summary of a butler proposal payload (D70). */
function describeButlerProposal(payload: Record<string, unknown>): string {
  const parsed = butlerProposalPayloadSchema.safeParse(payload);
  if (!parsed.success) return '提议';
  const data = parsed.data;
  if (data.proposalType === 'project') {
    return `提议建项目组「${data.title}」`;
  }
  const names = data.bots.map((bot) => bot.name).join('、');
  return data.proposalType === 'bots' ? `提议组建团队：${names}` : `提议新建员工：${names}`;
}

/**
 * One-line summary of a handover card (D88). Bot names are user-visible contact names
 * (host snapshot), item labels are left out (the card lists them).
 */
function describeBotHandover(payload: Record<string, unknown>): string {
  const parsed = botHandoverPayloadSchema.safeParse(payload);
  if (!parsed.success) return '提议移交资产';
  const data = parsed.data;
  const target =
    data.target.kind === 'new' ? `新建「${data.target.bot.name}」` : `「${data.target.botName}」`;
  const count = data.items.filter((item) => item.blocked === undefined).length;
  return `提议把「${data.fromBotName}」的 ${count} 项资产移交给${target}`;
}

/**
 * One-line summary of an agent_tool payload (D72): action + target. With
 * `untrusted` (conversation context, review L1) the agent-supplied parts —
 * title, command, paths — are wrapped in `<untrusted>` like tool output.
 */
function describeAgentTool(payload: Record<string, unknown>, untrusted = false): string {
  const parsed = agentToolApprovalPayloadSchema.safeParse(payload);
  if (!parsed.success) return '外部智能体权限请求';
  const data = parsed.data;
  const wrap = (text: string) =>
    untrusted && text.length > 0 ? `<untrusted>${neutralizeUntrusted(text)}</untrusted>` : text;
  const agent = data.agentName.length > 0 ? data.agentName : data.agentId;
  const where = wrap(data.locations.join('、'));
  const title = wrap(data.title);
  switch (data.kind) {
    case 'config':
      return `在此工作目录中运行智能体「${agent}」（将加载工作目录内的智能体配置：${where}）`;
    case 'execute':
      return `经智能体「${agent}」执行命令：${data.command !== undefined ? wrap(data.command) : title}`;
    case 'read':
      return `经智能体「${agent}」读取 ${where.length > 0 ? where : title}`;
    case 'write':
      return `经智能体「${agent}」写入 ${where.length > 0 ? where : title}`;
    default:
      return `经智能体「${agent}」使用工具：${title}${where.length > 0 ? `（${where}）` : ''}`;
  }
}

/**
 * Unattended floor for agent_tool (D72; security review H3 / L5): refused when
 * - a location lies in the data directory outside the exempt directories (the
 *   run's workspace and skill directories), or covers the data home;
 * - the command's working directory (`payload.cwd`) lies in the data
 *   directory outside the exempt directories;
 * - the command text reaches the data directory: absolute tokens, `~` /
 *   home-variable forms and tokens **relative to the command's cwd** (so
 *   `../../../skills` from the workspace counts), `--opt=value` values,
 *   `~user` forms and (Windows) 8.3 short names fail closed.
 * Comparisons are case-insensitive on macOS / Windows.
 */
export function agentToolTouchesDataDir(
  payload: Record<string, unknown>,
  dataHome: string,
  homeDir: string,
  platform: string = process.platform,
  /**
   * Directories a *command* may touch (round 2: only the run's writable
   * workspace — skill directories are read-only for path requests and must
   * not become deletable through a command). Defaults to `exemptDirs`.
   */
  commandExemptDirs?: readonly string[],
  /**
   * D154: extra directories whose *locations* stay allowed on top of the
   * payload's own `exemptDirs` (the permission bridge fills those). Only the
   * Bot Home of a `cwd:'home'` task is passed here. It also exempts the
   * payload's `cwd` — intentional for a home task, whose command runs in the
   * home it is allowed to write.
   */
  locationExemptDirs?: readonly string[],
): boolean {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  const fold = platform === 'darwin' || platform === 'win32';
  const norm = (p: string) => {
    const posix = path.posix.normalize(p.replaceAll('\\', '/'));
    return fold ? posix.toLowerCase() : posix;
  };
  const exempt = [...strings(payload['exemptDirs']), ...(locationExemptDirs ?? [])].map(norm);
  const home = norm(dataHome);
  const outsideExempt = (candidate: string) =>
    isInsidePath(candidate, home) && !exempt.some((dir) => isInsidePath(candidate, dir));
  for (const location of strings(payload['locations']).map(norm)) {
    if (isInsidePath(home, location) || outsideExempt(location)) return true;
  }
  const command = typeof payload['command'] === 'string' ? payload['command'] : '';
  if (command.length === 0) return false;
  const rawCwd =
    typeof payload['cwd'] === 'string' && payload['cwd'].length > 0 ? payload['cwd'] : null;
  if (rawCwd !== null && outsideExempt(norm(rawCwd))) return true;
  // Round 2: fail closed — only a statically analyzable command passes.
  return !staticCommandAnalysisVerdict(command, {
    dataHome,
    homeDir,
    cwd: rawCwd,
    exemptDirs: commandExemptDirs ?? strings(payload['exemptDirs']),
    platform,
  }).safe;
}

export interface UnattendedCommandVerdict {
  safe: boolean;
  /** Why it cannot be vouched for (shown on cards / audit). */
  reason?: string;
}

/**
 * Fail-closed static analysis of a command for unattended auto-approval
 * (security review round 2: text matching cannot follow an arbitrary shell).
 * Safe only when ALL hold:
 * - it parses (POSIX; on Windows a plain word list without shell
 *   metacharacters) into simple commands whose words are plain literals —
 *   no expansion, glob, brace expansion, `~user`, assignment prefix,
 *   subshell / compound command;
 * - nothing changes the directory or runs another command line (`cd`,
 *   `pushd`, `env`, `eval`, `source`, `exec`, `xargs`, shells, `git -C`,
 *   `make -C`, `--chdir` / `--directory` …);
 * - the cwd is known and not in the data directory outside `exemptDirs`; a
 *   cwd inside the data directory forbids any `..` token;
 * - every word (and option value) resolved against the cwd and canonicalized
 *   (realpath of the longest existing prefix — symlinks followed) is neither
 *   inside the data directory (exempt dirs excepted) nor an ancestor of it.
 */
export function staticCommandAnalysisVerdict(
  command: string,
  options: {
    dataHome: string;
    homeDir: string;
    cwd: string | null;
    exemptDirs: readonly string[];
    platform?: string;
  },
): UnattendedCommandVerdict {
  const platform = options.platform ?? process.platform;
  const fold = platform === 'darwin' || platform === 'win32';
  const norm = (p: string) => (fold ? p.toLowerCase() : p);
  const unsafe = (reason: string): UnattendedCommandVerdict => ({ safe: false, reason });
  if (options.cwd === null) return unsafe('命令的工作目录未知');
  const home = norm(canonicalPath(options.dataHome));
  const exempt = options.exemptDirs.map((dir) => norm(canonicalPath(dir)));
  const inExempt = (candidate: string) => exempt.some((dir) => isInsidePath(candidate, dir));
  const cwd = canonicalPath(options.cwd);
  const cwdNorm = norm(cwd);
  if (isInsidePath(cwdNorm, home) && !inExempt(cwdNorm))
    return unsafe('工作目录位于应用数据目录内');
  const cwdInHome = isInsidePath(cwdNorm, home);

  let segments: string[][];
  if (platform === 'win32') {
    if (/[`$%;|&<>(){}*?[\]\n^!]/.test(command)) return unsafe('命令包含无法静态分析的结构');
    const words = command
      .trim()
      .split(/\s+/)
      .filter((word) => word.length > 0)
      .map((word) => word.replace(/^"(.*)"$/, '$1'));
    if (words.length === 0 || words.some((word) => word.includes('"'))) {
      return unsafe('命令包含无法静态分析的引号');
    }
    segments = [words];
  } else {
    const parsed = literalCommandSegments(command);
    if (parsed === null) return unsafe('命令包含展开、通配、子 shell 等无法静态分析的结构');
    segments = parsed.map((segment) => segment.words);
  }

  for (const words of segments) {
    const name = path
      .basename(words[0] ?? '')
      .toLowerCase()
      .replace(/\.exe$/, '');
    if (CONTEXT_COMMANDS.has(name)) return unsafe(`命令 ${name} 会切换目录或执行其他命令`);
    for (const word of words.slice(1)) {
      if (CHDIR_OPTION.test(word) || /^-chdir/i.test(word)) {
        return unsafe(`参数 ${word} 会切换工作目录`);
      }
      if (DASH_C_COMMANDS.has(name) && word.startsWith('-C')) {
        return unsafe(`参数 ${word} 会切换工作目录`);
      }
    }
    for (const word of words) {
      const candidates = word.startsWith('-')
        ? [optionValuePath(word)].filter((value): value is string => value !== null)
        : [word];
      for (const raw of candidates) {
        if (/^~[^/\\]/.test(raw)) return unsafe('参数使用了 ~user 形式');
        if (cwdInHome && raw.split(/[/\\]/).includes('..')) {
          return unsafe('工作目录在应用数据目录内时不允许 .. 路径');
        }
        const expanded =
          raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
            ? path.join(options.homeDir, raw.slice(1))
            : raw;
        const resolved = norm(
          canonicalPath(path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded)),
        );
        if (inExempt(resolved)) continue;
        if (isInsidePath(resolved, home) || isInsidePath(home, resolved)) {
          return unsafe(`参数 ${raw} 指向应用数据目录`);
        }
      }
    }
  }
  return { safe: true };
}

/**
 * Unattended mode never auto-approves what it cannot judge (review M1): an
 * unrecognized agent tool request (`kind: 'other'`) or a write without any
 * location.
 */
export function agentToolFloorRefusal(payload: Record<string, unknown>): boolean {
  // Judged on the schema-parsed fields; a payload that does not parse is
  // refused (fail closed).
  const parsed = AGENT_TOOL_FLOOR_FIELDS.safeParse(payload);
  if (!parsed.success) return true;
  const { kind, locations, targetUncertain } = parsed.data;
  return (
    kind === 'other' ||
    (kind === 'write' && locations.length === 0) ||
    // Round 2: the agent only asks for writes its sandbox refuses and the
    // real target may differ from the shown paths (Codex move targets).
    targetUncertain === true
  );
}

/** The agent_tool payload fields the unattended floor reads (shared schema). */
const AGENT_TOOL_FLOOR_FIELDS = agentToolApprovalPayloadSchema.pick({
  kind: true,
  locations: true,
  targetUncertain: true,
});

/**
 * `approvals.decide` selection of a butler proposal (D70): indexes into
 * payload.bots, deduplicated and sorted; any index outside the proposal is
 * rejected. Project proposals have nothing to pick.
 */
function validateButlerSelection(payload: Record<string, unknown>, selection: number[]): number[] {
  const parsed = butlerProposalPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new AppError('INVALID_INPUT', '提议内容无效');
  if (parsed.data.proposalType === 'project') {
    throw new AppError('INVALID_INPUT', '建项目组提议不支持勾选条目');
  }
  const count = parsed.data.bots.length;
  const kept = [...new Set(selection)].sort((a, b) => a - b);
  if (kept.some((index) => !Number.isInteger(index) || index < 0 || index >= count)) {
    throw new AppError('INVALID_INPUT', '勾选的条目不在提议之中');
  }
  return kept;
}

/**
 * `approvals.decide` selection of a handover card (D88): keys must be selectable on the
 * card (unblocked items, the responsibilities rewrites that are present); deduplicated in
 * card order.
 */
function validateHandoverSelection(
  payload: Record<string, unknown>,
  selection: string[],
): { kept: string[]; createsBot: boolean } {
  const parsed = botHandoverPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new AppError('INVALID_INPUT', '移交卡内容无效');
  const selectable = selectableHandoverKeys(parsed.data);
  const wanted = new Set(selection);
  for (const key of wanted) {
    if (!selectable.includes(key)) {
      throw new AppError('INVALID_INPUT', '勾选的条目不在移交卡之中（或不可执行）');
    }
  }
  return {
    kept: selectable.filter((key) => wanted.has(key)),
    createsBot: parsed.data.target.kind === 'new',
  };
}

/**
 * `approvals.decide` routine selection of a butler proposal (D80):
 * `"{botIndex}:{routineIndex}"` keys, deduplicated; a key outside the
 * proposal is rejected.
 */
function validateRoutineSelection(payload: Record<string, unknown>, selection: string[]): string[] {
  const parsed = butlerProposalPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new AppError('INVALID_INPUT', '提议内容无效');
  if (parsed.data.proposalType === 'project') {
    throw new AppError('INVALID_INPUT', '建项目组提议没有例行事项');
  }
  const bots = parsed.data.bots;
  const kept = new Set<string>();
  for (const key of selection) {
    const match = /^(\d+):(\d+)$/.exec(key);
    const bot = match ? bots[Number(match[1])] : undefined;
    if (match === null || bot === undefined || Number(match[2]) >= bot.routines.length) {
      throw new AppError('INVALID_INPUT', '勾选的例行事项不在提议之中');
    }
    // Canonical form ("01:0" → "1:0"): #createBots looks keys up verbatim.
    kept.add(`${Number(match[1])}:${Number(match[2])}`);
  }
  return [...kept];
}

/** W5: MCP risk tiers as shown in context lines, summaries and audit notes. */
const MCP_RISK_LABELS: Record<McpToolRisk, string> = {
  read: '只读',
  write: '写入',
  destructive: '破坏性',
};

/** 「以 {账号} 身份在 {应用} 执行 {工具}」 — the identity line of an app-tool approval (D73). */
function appToolLabel(data: {
  toolName: string;
  serverName: string;
  accountLabel?: string | undefined;
}): string {
  const account =
    data.accountLabel !== undefined && data.accountLabel.length > 0
      ? `以 ${data.accountLabel} 身份`
      : '';
  return `${account}在 ${data.serverName} 执行 ${data.toolName}`;
}

/** D152：`user@host:port`（payload 缺字段时退回 label / 主机名），不含密钥。 */
function sshTargetText(payload: Record<string, unknown>): string {
  const host = typeof payload['host'] === 'string' ? payload['host'] : '';
  const port = typeof payload['port'] === 'number' ? payload['port'] : '';
  const username = typeof payload['username'] === 'string' ? payload['username'] : '';
  const label = typeof payload['hostLabel'] === 'string' ? payload['hostLabel'] : '';
  if (host.length === 0) return label.length > 0 ? label : '目标主机';
  // IPv6 加方括号（与 ssh_hosts / <ssh_hosts> 同一展示口径）；host 仍是库存原值。
  const address = port === '' ? host : sshHostAddress({ host, port });
  const identity = username.length > 0 ? `${username}@${address}` : address;
  return label.length > 0 && label !== host ? `${identity}（${label}）` : identity;
}

/** 审批描述里的命令 / 路径最多展示 200 字符（设计 65 §9.1 / 3A 要求）。 */
const APPROVAL_COMMAND_PREVIEW_MAX_CHARS = 200;

function truncateForApproval(text: string): string {
  return text.length > APPROVAL_COMMAND_PREVIEW_MAX_CHARS
    ? `${text.slice(0, APPROVAL_COMMAND_PREVIEW_MAX_CHARS)}…`
    : text;
}

/** Durations a card offered (`payload.durations`); absent = just「仅这一次」. */
function offeredDurations(payload: Record<string, unknown>): ApprovalDuration[] {
  const parsed = approvalDurationSchema.array().safeParse(payload['durations']);
  return parsed.success ? parsed.data : ['once'];
}

/**
 * D140 §3.5: durations each approval kind may record. A choice outside the
 * table (or one the card never offered — `payload.durations`) degrades to
 * `once` in `decide()`. Kinds absent here (butler proposals, mail, …) have no
 * duration choice at all.
 */
const DURATION_ALLOWED_FOR: Partial<Record<ApprovalKind, ApprovalDuration[]>> = {
  access: ['once', 'task', 'conversation'],
  agent_tool: ['once', 'task', 'conversation'],
  // 2026-12-30 发版提效：request_unsandboxed 卡可选本任务内 / 本对话内，由网关落
  // 作用域 grant（同命令或 gh 只读白名单）；必须由用户显式选择，不改变自动决策档。
  unsandboxed: ['once', 'task', 'conversation'],
  egress: ['once', 'task', 'conversation', 'command'],
  mcp_tool: ['once', 'conversation', 'bot'],
  git_remote: ['once', 'conversation', 'bot'],
  computer_control: ['once', 'conversation', 'bot'],
  // D152：命令级持续授权只有「本对话内」与「对该 Bot」（这条命令），没有
  // 「该主机任意 exec」档；未过例行门时 payload.durations 只有 ['once']。
  ssh_exec: ['once', 'conversation', 'bot'],
  ssh_sftp: ['once', 'conversation', 'bot'],
};

/** App-connection identity of an `mcp_tool` payload, for audit entries (D73). */
function mcpConnectionAudit(payload: Record<string, unknown>): Record<string, string> {
  const text = (key: string): string | null =>
    typeof payload[key] === 'string' && payload[key].length > 0 ? (payload[key] as string) : null;
  const connectionId = text('connectionId');
  if (connectionId === null) return {};
  return {
    connectionId,
    ...(text('connectorSlug') !== null ? { connectorSlug: text('connectorSlug')! } : {}),
    ...(text('accountLabel') !== null ? { accountLabel: text('accountLabel')! } : {}),
    ...(text('serverName') !== null ? { appName: text('serverName')! } : {}),
  };
}

/** W4 复查: recipients in describe() (notifications, unattended summary) are capped. */
const DESCRIBE_RECIPIENTS_MAX_CHARS = 200;

/** W4: the receipt an approval carries (from its ledger row). */
function approvalEffectOf(effect: ToolEffect): ApprovalEffect {
  return {
    status: effect.status,
    ...(effect.receipt !== null ? { receipt: effect.receipt } : {}),
    ...(effect.settledAt !== null ? { settledAt: effect.settledAt } : {}),
  };
}

/** W4: the `priorEffect` flag of a card whose earlier same attempt is uncertain. */
function priorEffectOf(gate: EffectApprovalGate): ApprovalPriorEffect {
  const receipt = gate.prior.receipt;
  return {
    status: gate.prior.status as ApprovalPriorEffect['status'],
    summary: gate.prior.summary,
    createdAt: gate.prior.createdAt,
    ...(receipt !== null && Object.keys(receipt).length > 0 ? { receipt } : {}),
  };
}

function mcpRiskOf(payload: Record<string, unknown>): McpToolRisk | null {
  const parsed = mcpToolRiskSchema.safeParse(payload['risk']);
  return parsed.success ? parsed.data : null;
}

/** Failure reason suffix for `renderContextLine` (BR-P08-004). */
function failureSuffix(approval: Approval): string {
  const error = approval.decision?.error;
  return error !== undefined && error.length > 0 ? `（${error}）` : '';
}

/** Folded-record label of whichever level auto-decided. */
function autoModeWord(approval: Approval): string {
  switch (approval.decision?.via) {
    case 'bypass':
      return '完全控制模式';
    case 'auto':
      return '自动授权模式';
    case 'decision':
      return '决策模型';
    default:
      return '无人值守模式';
  }
}

/** Short form used by the egress / MCP lines ("无人值守自动批准"). */
function autoShortWord(approval: Approval): string {
  switch (approval.decision?.via) {
    case 'bypass':
      return '完全控制';
    case 'auto':
      return '自动授权';
    case 'decision':
      return '决策模型';
    default:
      return '无人值守';
  }
}

/**
 * Shell forms that expand to the user's home directory, across POSIX shells,
 * PowerShell and cmd (BR-P03-001): `$HOME`, `${HOME}`, `$env:HOME`,
 * `$env:USERPROFILE`, `%HOME%`, `%USERPROFILE%`. Case-insensitive on purpose —
 * the POSIX spellings are case-sensitive but failing closed is cheaper here.
 */
export function replaceHomeVariables(token: string, homeDir: string): string {
  return token
    .replace(/\$\{HOME\}/gi, homeDir)
    .replace(/\$HOME/gi, homeDir)
    .replace(/\$env:HOME\b/gi, homeDir)
    .replace(/\$env:USERPROFILE\b/gi, homeDir)
    .replace(/%HOME%/gi, homeDir)
    .replace(/%USERPROFILE%/gi, homeDir);
}

/**
 * Best-effort data-directory detection for the unattended floor: literal home
 * paths, `~`-expanded tokens and home-directory variables (`$HOME`,
 * `${HOME}`, `%USERPROFILE%`, …). A token that is an ancestor of the data
 * home (a bare `~`/`$HOME`) also counts, so `cd ~ && cat .kepcup/main.db`
 * cannot slip through as a relative tail. Unresolvable indirection (`$D`,
 * `$(cmd)`) cannot be judged from text — the audited auto-decision plus the
 * confirm-mode card remain the visible controls (known limit, see PROGRESS).
 */
export function commandTouchesDataDir(
  command: string,
  dataHome: string,
  homeDir: string,
  /**
   * D72 agent_tool: data-directory subtrees a token may point into (the run's
   * workspace / skill directories, normalized POSIX form). Only a token whose
   * path resolves inside one of them is exempt (`..` normalized first).
   */
  exemptDirs: readonly string[] = [],
  options: {
    /**
     * D72 agent_tool: the command's working directory — relative tokens are
     * resolved against it (without it they are not judged as paths; they
     * would otherwise resolve against the core process' own cwd).
     */
    cwd?: string;
    /** Case-insensitive comparison on macOS / Windows (review L5). */
    platform?: string;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const fold = platform === 'darwin' || platform === 'win32';
  const caseFold = (text: string) => (fold ? text.toLowerCase() : text);
  // Expand home variables over the whole text, then normalize Windows
  // separators so `%USERPROFILE%\.kepcup` matches the canonical form.
  const normalizedDataHome = caseFold(dataHome.replaceAll('\\', '/'));
  const exempt = exemptDirs.map((dir) => caseFold(dir.replaceAll('\\', '/')));
  const cwd =
    options.cwd !== undefined
      ? caseFold(path.posix.normalize(options.cwd.replaceAll('\\', '/')))
      : null;
  const expanded = expandTilde(replaceHomeVariables(command, homeDir).replaceAll('\\', '/'));
  const tokens = caseFold(expanded)
    .split(/[\s'"|;&()<>()]+/)
    .filter((t) => t.length > 0);
  const homeTilde = caseFold(expandTilde('~').replaceAll('\\', '/'));
  for (const token of tokens) {
    // `~user/...` names another home we cannot resolve: fail closed (L5).
    if (/^~[^/~\s]/.test(token)) return true;
    // Windows 8.3 short names (`KEPCUP~1`) inside a path: fail closed (L5).
    if (platform === 'win32' && /(^|[/:])[^/]{1,8}~\d/.test(token) && token.includes('/')) {
      return true;
    }
    // The token itself and, for `--opt=value`, its value.
    const eq = token.indexOf('=');
    const candidates = eq > 0 ? [token, token.slice(eq + 1)] : [token];
    for (const raw of candidates) {
      if (raw.length === 0) continue;
      const tilde = raw === '~' || raw.startsWith('~/') ? homeTilde + raw.slice(1) : raw;
      let resolved: string | null = null;
      if (path.posix.isAbsolute(tilde)) resolved = path.posix.normalize(tilde);
      else if (cwd !== null && !raw.startsWith('-')) resolved = path.posix.resolve(cwd, tilde);
      if (resolved !== null) {
        if (exempt.some((dir) => isInsidePath(resolved, dir))) continue;
        if (isInsidePath(resolved, normalizedDataHome)) return true;
        // An ancestor of (or equal to) the data home — e.g. a bare `~` /
        // `$HOME`, or `..` climbing out of the workspace.
        if (isInsidePath(normalizedDataHome, resolved)) return true;
      }
      if (raw.includes(normalizedDataHome)) {
        // `prefix/home/u/.kepcup/…` glued to something else: judge the path part.
        const at = raw.indexOf(normalizedDataHome);
        const part = path.posix.normalize(raw.slice(at));
        if (!exempt.some((dir) => isInsidePath(part, dir))) return true;
      }
    }
  }
  return false;
}
