/**
 * SSH 远程执行服务（D152 Phase 3B，docs/design/65-ssh-ops.md §8 / §9 / §11）。
 *
 * 工具 / RPC 之外唯一的「候选执行」路径：把「主机授权 → 命令级 grant / 审批 →
 * 决策后复检 → broker.exec → 脱敏 / 截断 → 审计」收在一个地方。工具层只负责
 * 参数 schema、只读拒绝与输出包装；broker 只负责「连上并执行」。
 *
 * 安全不变量（全部 fail closed）：
 *
 * 1. **任务专用**：`loopType !== 'task'` 直接 `RUN_READ_ONLY`（工具层也拦，双保险）。
 * 2. **无授权不执行**：Bot 存在且 `status='active'`（软删行拒绝）+ 主机 live + SSH
 *    插件真正生效（effective 集含 `io.kepcup/ssh-ops` **且** 插件行 `installed` +
 *    `enabled`）+ Bot 绑定 + `verified_at` 非空 + 网络策略不是 `none`，缺一失败。
 * 3. **密钥不进命令 / 审批卡 / 审计**：命令与 reason 先做 secret 扫描（已知 secret
 *    值或私钥头，含 `BEGIN SSH2 PRIVATE KEY`）；命中即 `SSH_SECRET_IN_COMMAND`，
 *    **不建卡、不执行、不落明文**。
 * 4. **污点优先于 grant**（D140-3 / §9.4）：污点期在 grant 查找**之前**判定，
 *    无视已有 grant，卡片只给「仅这一次」。`git_remote` 的「先 claim grant 再查
 *    taint」顺序不能复制。
 * 5. **例行门**（§9.3）：root / sudo… / 破坏性命令 / 长脚本只给 `once`，永不落 grant。
 * 6. **决策后复检**（§9.1）：主机 live、`updated_at` 未变、绑定仍在、插件仍生效、
 *    `verified_at` 仍非空、网络策略仍不是 `none`、未新增污点、命令 / cwd 未变；任一
 *    变化 `SSH_GRANT_INVALID`，不执行。复检通过后才写 grant 使用记录（`noteUsed`
 *    返回 false = 撤销 / 过期竞态 → 不执行）。
 * 7. **审批只由用户 / 只读分级 / 完全控制档 / 决策模型判定决定**：`ssh_exec` ∈
 *    `NEVER_AUTO_DECIDED`，无人值守 / 自动授权不会静态自动批准；决策模型判定
 *    `safe`（`decision.via = 'decision'`）或完全控制（bypass）档的内置判定
 *    （`decision.via = 'bypass'`，已过硬命令守卫）可免卡，其它来源的
 *    `autoApproved === true` 一律按失败处理（fail closed）。
 *    静态可证明的纯只读命令在所有权限档（含 manual）且未污点时直接免卡执行
 *    （`approvedBy: 'auto'`），不创建 grant；写操作、变更 / 未知 / 歧义命令仍走
 *    上面的自动批准 / 审批卡（污点期一律逐次卡）。
 * 8. **grant 只由用户亲手决定创建**：duration ∈ payload 的 durations、未污点、
 *    例行门通过；`conversation` 需要非空 conversationId（否则降级为 `once`，
 *    不落库）；`bot` 写 `conversation_id = NULL`。`action_hash` 绑定**精确命令 +
 *    cwd**（同命令不同目录是不同授权；timeout 不绑定）。
 * 9. **输出顺序固定**：先 `secrets.redact`，再 `truncateToBudget`（§8.5，顺序不能反）；
 *    stdout + stderr 共享一个回模型预算。
 * 10. **失败也审计**：broker 抛错时写 `ssh_exec`（稳定码 / 授权来源 / 耗时），不含
 *     输出；错误只保留稳定码 + 安全文案，不序列化 ssh2 错误对象 / client config。
 *
 * 返回值里的 stdout / stderr 已脱敏 + 截断；工具层只做 `<untrusted>` 包装，不再
 * 二次处理。审计只记 id / 状态 / 错误码 / 脱敏后的命令，不含密钥材料。
 */

import {
  AppError,
  SSH_COMMAND_MAX_CHARS,
  SSH_EXEC_MAX_TIMEOUT_MS,
  SSH_MAX_JUMP_DEPTH,
  TOOL_OUTPUT_MAX_CHARS,
  sshExecApprovalPayloadSchema,
  type ApprovalDuration,
  type NetworkPolicyMode,
} from '@kepcup/shared';
import { sha256Hex } from '../agent/effects/key.js';
import { estimateTokens, truncateToBudget } from '../agent/tokens.js';
import type { RunIdentity } from '../agent/types.js';
import type { TaintService, TaintState } from '../apps/taint.js';
import type { BotsService } from '../domain/bots.js';
import type { SshHostRow, SshHostsService } from '../domain/ssh-hosts.js';
import type { SecretsService } from '../domain/secrets.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { ApprovalOutcome, ApprovalsService } from '../permissions/approvals.js';
import type { PermissionModeService } from '../permissions/mode.js';
import type { SshBroker } from './broker.js';
import { assertSshExecCwd } from './command.js';
import type { SshGrantRow, SshHostGrants } from './grants.js';
import { sshReadOnlyCommandVerdict } from './read-only-command.js';
import type { SshRoutineGateVerdict, sshRoutineGate } from './routine-gate.js';
import type { SshExecResult } from './types.js';

/** `ssh_exec` 的 `reason` 上限（设计 §8.2 / §9.1）。 */
export const SSH_EXEC_REASON_MAX_CHARS = 500;
/** `ssh_host_grants.action_preview` 上限（设计 §4.5；不参与匹配）。 */
const ACTION_PREVIEW_MAX_CHARS = 512;
/**
 * `truncateToBudget` 截断时追加的 `\n[已截断]` 标记本身的 token 估算余量：stderr
 * 的预算要预留它，`stdout + stderr` 合计才真正 ≤ `TOOL_OUTPUT_MAX_CHARS`。
 */
const TRUNCATION_MARKER_RESERVE_TOKENS = 8;
/**
 * 私钥头（OpenSSH / PEM PKCS#1 / PKCS#8 等）：命令里出现即视为密钥材料。
 * 与设计 §8.2 / §11.2 的「`-----BEGIN … PRIVATE KEY-----`」同一口径。
 */
const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * grant 的 `action_hash`（设计 §4.5 / §9.2）：精确命令 + `cwd`。命令空格不归一化
 * （保守）；`cwd` 参与绑定，避免「同命令、不同目录」借一条授权（P2 审查 4）。
 * `cwd` 只做无害规范化（合并重复 `/`、去掉尾部 `/`）——`/tmp` 与 `/tmp/`
 * 是同一目录，不应产生两条授权；`timeout_ms` 不绑定（超时不影响命令语义）。
 */
export function sshExecGrantHash(command: string, cwd: string | undefined): string {
  return sha256Hex(`${command}\u0000${normalizeGrantCwd(cwd)}`);
}

function normalizeGrantCwd(cwd: string | undefined): string {
  if (cwd === undefined || cwd.length === 0) return '';
  const collapsed = cwd.replace(/\/{2,}/g, '/');
  if (collapsed.length > 1) return collapsed.replace(/\/+$/, '');
  return collapsed;
}

/**
 * Who produced the approval that let this execution through: a human decision
 * on a card, a command-scoped grant, the read-only auto pathway (any
 * permission level, including manual; never tainted), the decision model
 * (`safe` verdict), or the bypass (完全控制) level's built-in auto-approval.
 */
export type SshExecApprovedBy = 'user' | 'grant' | 'auto' | 'decision' | 'bypass';

/**
 * Did the jump chain stay exactly the one the card showed? Ids and connection
 * identity fields must match in order; a label-only edit keeps the card valid
 * (it does not change where the command runs).
 */
function sameJumpChain(a: readonly SshHostRow[], b: readonly SshHostRow[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((hop, index) => {
    const other = b[index]!;
    return (
      hop.id === other.id &&
      hop.host === other.host &&
      hop.port === other.port &&
      hop.username === other.username &&
      hop.authMethod === other.authMethod
    );
  });
}

export interface SshExecInput {
  hostId: string;
  /** 原样执行的命令串（grant 的 action hash 来源；不做空白归一化）。 */
  command: string;
  /** 进审批卡的原因（已过 secret 扫描）。 */
  reason: string;
  /** 1000–600000；缺省由 broker 用 `SSH_EXEC_DEFAULT_TIMEOUT_MS`。 */
  timeoutMs?: number | undefined;
  /** 绝对 POSIX 路径；缺省 = 远程用户默认目录。 */
  cwd?: string | undefined;
}

export interface SshExecOutput {
  /** 已脱敏 + 截断。 */
  stdout: string;
  /** 已脱敏 + 截断。 */
  stderr: string;
  code: number | null;
  signal: string | null;
  durationMs: number;
  /** broker 输出上限或回模型预算截断（任一为真）。 */
  truncated: boolean;
  approvedBy: SshExecApprovedBy;
  approvalId?: string | undefined;
  grantId?: string | undefined;
  /** 本对话此刻是否处于污点状态（强制逐次卡）。 */
  tainted: boolean;
}

export interface SshExecServiceDeps {
  hosts: Pick<SshHostsService, 'get' | 'isBound' | 'listJumps'>;
  grants: Pick<SshHostGrants, 'find' | 'noteUsed' | 'create'>;
  approvals: Pick<ApprovalsService, 'request'>;
  broker: Pick<SshBroker, 'exec'>;
  /** 例行门纯函数（测试可替换；生产恒为 {@link sshRoutineGate}）。 */
  routineGate: typeof sshRoutineGate;
  /** `SecretsService.redact`：已知 secret 值的脱敏 + 命令 secret 扫描。 */
  secrets: Pick<SecretsService, 'redact'>;
  audit: { recordSystem(action: string, detail: Record<string, unknown>): unknown };
  clock: Clock;
  logger: CoreLogger;
  /** Bot 软删检查（`bots.get` 仍返回已删除行）：`status !== 'active'` = forbidden。 */
  bots: Pick<BotsService, 'get'>;
  /**
   * SSH 插件对这次 (Bot, 对话) 是否**生效**：effective 插件集含
   * `io.kepcup/ssh-ops` **且** 插件行 `installed + enabled`（全局停用也拒绝）。
   */
  sshPluginActive(botId: string, conversationId: string | null): Promise<boolean>;
  /** Bot 的 `profile.runtime.network_policy`；未知 Bot 返回 `none`（fail closed）。 */
  networkPolicyOf(botId: string): Promise<NetworkPolicyMode>;
  /** D140-3 污点判定；缺省 = 不判污点（精简装配）。 */
  taint?: Pick<TaintService, 'guard'> | undefined;
  /**
   * 权限级别（auto / bypass / manual）：只用于审计字段 `permissionMode`，不影响
   * 只读分级——所有权限档（含 manual）对静态可证明的纯只读命令都自动放行。
   * 缺省 / 读取失败按 manual 记入审计。
   */
  permissionMode?: Pick<PermissionModeService, 'effective'> | undefined;
}

function safeMessageOf(code: string): string {
  switch (code) {
    case 'SSH_HOST_UNKNOWN':
      return 'SSH 主机不存在或已删除';
    case 'SSH_HOST_FORBIDDEN':
      return '这个员工未获授权使用该 SSH 主机（检查插件启用与主机绑定）';
    case 'SSH_HOST_UNVERIFIED':
      return '主机密钥尚未验证，请先在扩展中心测试连接并信任指纹';
    case 'SSH_HOST_KEY_MISMATCH':
      return '主机密钥与已信任的指纹不一致，请先在扩展中心重新确认';
    case 'SSH_JUMP_INVALID':
      return '跳板链无效：跳板主机不存在、未验证或链路已变更';
    case 'SSH_NETWORK_DISABLED':
      return '该员工的网络策略为「完全断网」，不能执行远程命令';
    case 'SSH_SECRET_IN_COMMAND':
      return '命令或原因里包含密钥材料，已拒绝（不要把私钥 / 密码 / 口令放进对话或命令）';
    case 'SSH_COMMAND_TOO_LONG':
      return '远程命令为空或超过长度上限';
    case 'SSH_APPROVAL_TIMEOUT':
      return '等待用户批准远程命令超时（30 分钟），本次未执行';
    case 'SSH_GRANT_INVALID':
      return '主机或授权状态在批准后发生变化，本次未执行';
    case 'SSH_FENCE':
      return 'SSH 运维围栏：受支持的远程执行只能经 ssh_exec 进行';
    case 'SSH_TIMEOUT':
      return '远程命令执行超时或已取消';
    case 'SSH_OUTPUT_LIMIT':
      return '远程命令输出超过上限，执行已中断';
    case 'SSH_AUTH_FAILED':
      return 'SSH 认证失败，请检查用户名与凭据';
    case 'SSH_CONNECT_FAILED':
      return '无法连接到 SSH 主机';
    default:
      return 'SSH 远程执行失败';
  }
}

function sshError(code: string): AppError {
  return new AppError(code, safeMessageOf(code));
}

export class SshExecService {
  readonly #deps: SshExecServiceDeps;

  constructor(deps: SshExecServiceDeps) {
    this.#deps = deps;
  }

  /**
   * 授权 + 审批 / grant + 复检 + 执行。失败抛 `AppError`（稳定 `SSH_*` 码，或
   * `RUN_READ_ONLY` / `APPROVAL_DENIED`）；成功返回已脱敏 + 截断的结果。
   */
  async exec(
    identity: RunIdentity,
    input: SshExecInput,
    options: {
      signal?: AbortSignal | undefined;
      /**
       * Phase 5C：stdout / stderr 实时片段（已 `SecretsService.redact`，未截断）。
       * 只用于活动行 / 进度展示；最终结果仍按 §8.5 的「收集 → redact → 截断」返回。
       * 回调抛错不影响执行。
       *
       * Best-effort（P2）：逐 chunk redact 无法覆盖恰好跨 chunk 边界的已知 secret；
       * 回调按同步处理（返回的 Promise 不被等待或捕获）。活动行仅是本地临时展示，
       * 最终工具结果始终对整段输出 redact。
       */
      onOutput?: ((chunk: string) => void) | undefined;
    } = {},
  ): Promise<SshExecOutput> {
    // 1. 仅任务：对话轮 / 宿主身份 / 只读子链一律拒绝（工具层还有 readOnlyRefusal）。
    if (identity.loopType !== 'task') {
      throw new AppError('RUN_READ_ONLY', '当前执行是只读的（ssh_exec 远程执行）');
    }
    const botId = identity.botId;
    if (botId === null) throw sshError('SSH_HOST_FORBIDDEN');
    // Bot 软删：`bots.get` 仍返回已删除行（status='deleted'），显式拒绝。
    const bot = await this.#deps.bots.get(botId);
    if (bot === null || bot.status !== 'active') throw sshError('SSH_HOST_FORBIDDEN');

    // 入参兜底（工具 schema 之外：服务是最后一道门）。
    if (input.command.length === 0 || input.command.length > SSH_COMMAND_MAX_CHARS) {
      throw sshError('SSH_COMMAND_TOO_LONG');
    }
    const reason = input.reason.trim();
    if (reason.length === 0 || reason.length > SSH_EXEC_REASON_MAX_CHARS) {
      throw new AppError('INVALID_INPUT', `reason 必须是 1–${SSH_EXEC_REASON_MAX_CHARS} 个字符`);
    }
    if (input.cwd !== undefined) assertSshExecCwd(input.cwd);
    // 审批 payload 的 timeoutMs 是 1000..600000 的整数（schema 契约）；服务层先拒绝，
    // 不让非法值在出卡前才以 INTERNAL 失败。
    if (
      input.timeoutMs !== undefined &&
      (!Number.isInteger(input.timeoutMs) ||
        input.timeoutMs < 1_000 ||
        input.timeoutMs > SSH_EXEC_MAX_TIMEOUT_MS)
    ) {
      throw new AppError(
        'INVALID_INPUT',
        `timeout_ms 必须是 1000–${SSH_EXEC_MAX_TIMEOUT_MS} 的整数`,
      );
    }

    // 2. 授权门：live → 插件生效（effective 集 + installed/enabled）→ 绑定 → 已验证 →
    //    网络策略。
    const host = await this.#deps.hosts.get(input.hostId);
    if (host === null) throw sshError('SSH_HOST_UNKNOWN');
    if (!(await this.#deps.sshPluginActive(botId, identity.conversationId))) {
      throw sshError('SSH_HOST_FORBIDDEN');
    }
    if (!(await this.#deps.hosts.isBound(botId, input.hostId))) {
      throw sshError('SSH_HOST_FORBIDDEN');
    }
    if (host.verifiedAt === null) throw sshError('SSH_HOST_UNVERIFIED');
    if ((await this.#deps.networkPolicyOf(botId)) === 'none') {
      throw sshError('SSH_NETWORK_DISABLED');
    }

    // 3. secret 扫描：命中即拒绝——不建卡、不执行、不把明文写进任何地方。
    this.#assertNoSecret(input.command);
    this.#assertNoSecret(reason);

    // 3b. 跳板链（§7.3）：每一跳都必须 live + verified_at；跳板**不要求**绑定给
    //     这个 Bot（授权只落在最终主机上），但未 pin 的跳板会让整链失败（broker
    //     还会按每一跳自己的 known_hosts 校验）。链内容进审批卡与审计。
    const chain = await this.#jumpChainOf(host.id);

    // 4. 命令快照：审批 payload / 审计用命令本身的 hash；grant 的 action hash 额外
    //    绑定 cwd（同命令不同目录不能命中同一条授权）。
    const commandSha256 = sha256Hex(input.command);
    const actionHash = sshExecGrantHash(input.command, input.cwd);

    // 5. 污点**先于** grant 查找：污点期无视已有 grant，强制逐次卡。
    const taint = (await this.#deps.taint?.guard(botId, identity.conversationId)) ?? null;
    const tainted = taint !== null;

    // 6. 例行门：未过门 / 污点期只给「仅这一次」。
    const routine = this.#deps.routineGate({ username: host.username, command: input.command });
    const durations = this.#durationsFor(tainted, routine);

    // 7. 命令级 grant：只在「未污点 + 过例行门」时查找；命中仍要过执行前复检，
    //    复检通过后才写使用记录（复检失败不记 used）。
    const grant: SshGrantRow | null =
      !tainted && routine.eligible
        ? await this.#deps.grants.find({
            botId,
            hostId: host.id,
            verb: 'exec',
            actionHash,
            conversationId: identity.conversationId,
          })
        : null;

    let approvedBy: SshExecApprovedBy;
    let approvalId: string | undefined;
    let grantId: string | undefined;
    let decided: ApprovalOutcome | null = null;
    let autoReadOnly = false;
    let autoPermissionMode: string | undefined;

    if (grant !== null) {
      approvedBy = 'grant';
      grantId = grant.id;
    } else {
      // 7b. 只读分级：与本地只读白名单同口径（fail closed）。所有权限档（含
      //     manual）、未污点时自动放行静态可证明的纯只读命令；不建审批行、不创建
      //     grant。权限档只记入审计字段，解析失败 / 缺省按 manual 记。
      let mode: 'manual' | 'auto' | 'bypass' = 'manual';
      try {
        mode =
          (
            await this.#deps.permissionMode?.effective(identity.conversationId, {
              runId: identity.runId,
              botId: identity.botId,
            })
          )?.mode ?? 'manual';
      } catch (error) {
        // 读权限档失败按 manual 记入审计（不影响只读分级本身；写命令照常出审批卡）。
        this.#deps.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'failed to resolve permission mode for ssh audit; falling back to manual',
        );
      }
      const readOnlyVerdict = sshReadOnlyCommandVerdict(input.command);
      if (!tainted && readOnlyVerdict.readOnly) {
        approvedBy = 'auto';
        autoReadOnly = true;
        autoPermissionMode = mode;
        this.#deps.logger.info(
          { botId, hostId: host.id, mode },
          'ssh read-only command auto-approved',
        );
      } else {
        // 8. 审批卡（阻塞；30 分钟 TTL；`ssh_exec` ∈ NEVER_AUTO_DECIDED）。
        const payload = this.#approvalPayload({
          host,
          chain,
          input,
          reason,
          commandSha256,
          durations,
          taint,
        });
        decided = await this.#deps.approvals.request(
          identity,
          'ssh_exec',
          payload,
          options.signal !== undefined ? { signal: options.signal } : {},
        );
        if (decided.expired === true) throw sshError('SSH_APPROVAL_TIMEOUT');
        if (decided.decision !== 'approved') {
          throw new AppError('APPROVAL_DENIED', '用户拒绝或取消了该远程命令');
        }
        // 自动批准只接受决策模型的「无需弹卡」判定（via = 'decision'）或完全控制
        // （bypass）档的内置放行（via = 'bypass'）；其它来源的 autoApproved 仍按
        // fail closed 拒绝。
        const via = decided.approval.decision?.via;
        const decidedByModel = via === 'decision';
        const decidedByBypass = via === 'bypass';
        if (decided.approval.autoApproved === true && !decidedByModel && !decidedByBypass) {
          this.#deps.logger.warn(
            { botId, hostId: host.id, approvalId: decided.approval.id },
            'ssh_exec was auto-approved; refusing to execute',
          );
          throw sshError('SSH_GRANT_INVALID');
        }
        approvedBy = decidedByModel ? 'decision' : decidedByBypass ? 'bypass' : 'user';
        approvalId = decided.approval.id;
      }
    }

    // 9. 决策后复检：主机 / 绑定 / 插件 / 网络策略 / 污点 / 命令与 cwd 任一变化 →
    //    SSH_GRANT_INVALID，不执行。
    await this.#assertStillAuthorized({
      identity,
      botId,
      host,
      chain,
      command: input.command,
      cwd: input.cwd,
      commandSha256,
      actionHash,
      taintBefore: taint,
    });

    // 10. grant 使用记录：复检之后、执行之前写；行已被撤销 / 过期（或已删除）时
    //     `noteUsed` 返回 false → 不执行（关掉 find 与执行之间的撤销竞态）。
    if (grant !== null) {
      const used = await this.#deps.grants.noteUsed(grant.id);
      if (!used) throw sshError('SSH_GRANT_INVALID');
    }

    // 11. grant 创建：只由用户亲手决定，且只落「精确命令 + cwd」的持续授权。
    if (decided !== null && !tainted && routine.eligible) {
      const created = await this.#maybeCreateGrant({
        identity,
        botId,
        host,
        command: input.command,
        actionHash,
        cwd: input.cwd,
        approvalId,
        decision: decided,
      });
      if (created !== null) grantId = created.id;
    }

    // 12. 执行。
    const startedAt = this.#deps.clock.now();
    let result: SshExecResult;
    try {
      result = await this.#deps.broker.exec(botId, host.id, input.command, {
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        // Phase 5C：活动行流式。先 redact 再回调（§8.5 顺序），不改变收集 / 截断。
        ...(options.onOutput !== undefined
          ? {
              onOutput: (chunk: string): void => {
                try {
                  options.onOutput?.(this.#deps.secrets.redact(chunk));
                } catch {
                  // A progress consumer must never break execution.
                }
              },
            }
          : {}),
        // 卡片 / 复检时的链（含每一跳的 host / port / username）：broker 在复用
        // 会话与建连前后都与 DB 链比对，避免在等待批准 / 握手期间链被改写或跳板
        // 被换地址后按旧路线执行（5A 复审 P1/P2）。
        expectedChain: chain.map((hop) => ({
          hostId: hop.id,
          host: hop.host,
          port: hop.port,
          username: hop.username,
        })),
      });
    } catch (error) {
      const stable = this.#stableError(error);
      // 失败也留审计：只记稳定码与授权来源，不含输出 / 错误对象序列化。
      await this.#audit('ssh_exec', {
        botId,
        hostId: host.id,
        conversationId: identity.conversationId,
        runId: identity.runId,
        command: this.#deps.secrets.redact(input.command).slice(0, SSH_COMMAND_MAX_CHARS),
        commandSha256,
        chainHostIds: chain.map((hop) => hop.id),
        exitCode: null,
        signal: null,
        durationMs: this.#deps.clock.now() - startedAt,
        outputBytes: 0,
        truncated: false,
        approvedBy,
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(grantId !== undefined ? { grantId } : {}),
        ...(autoReadOnly ? { autoReadOnly, permissionMode: autoPermissionMode } : {}),
        tainted,
        errorCode: stable.code,
      });
      throw stable;
    }

    // 13. 输出：先 redact，再按回模型预算合并截断（stdout + stderr 共享一个预算；
    //     两个流各自的 `\n[已截断]` 标记也计入预算余量）。
    const stdoutBudget = truncateToBudget(
      this.#deps.secrets.redact(result.stdout),
      TOOL_OUTPUT_MAX_CHARS - TRUNCATION_MARKER_RESERVE_TOKENS,
    );
    const remainingBudget = Math.max(0, TOOL_OUTPUT_MAX_CHARS - estimateTokens(stdoutBudget.text));
    const stderrText = this.#deps.secrets.redact(result.stderr);
    const stderrBudget =
      stderrText.length === 0
        ? { text: '', truncated: false }
        : remainingBudget <= TRUNCATION_MARKER_RESERVE_TOKENS
          ? { text: '', truncated: true }
          : truncateToBudget(stderrText, remainingBudget - TRUNCATION_MARKER_RESERVE_TOKENS);
    const truncated = result.truncated || stdoutBudget.truncated || stderrBudget.truncated;

    // 14. 审计：只写 id / 脱敏命令 / hash / 退出信息 / 授权来源；不含密钥材料。
    const outputBytes =
      Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.stderr, 'utf8');
    await this.#audit('ssh_exec', {
      botId,
      hostId: host.id,
      conversationId: identity.conversationId,
      runId: identity.runId,
      command: this.#deps.secrets.redact(input.command).slice(0, SSH_COMMAND_MAX_CHARS),
      commandSha256,
      chainHostIds: chain.map((hop) => hop.id),
      exitCode: result.code,
      signal: result.signal,
      durationMs: result.durationMs,
      outputBytes,
      truncated,
      approvedBy,
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(grantId !== undefined ? { grantId } : {}),
      ...(autoReadOnly ? { autoReadOnly, permissionMode: autoPermissionMode } : {}),
      tainted,
    });

    return {
      stdout: stdoutBudget.text,
      stderr: stderrBudget.text,
      code: result.code,
      signal: result.signal,
      durationMs: result.durationMs,
      truncated,
      approvedBy,
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(grantId !== undefined ? { grantId } : {}),
      tainted,
    };
  }

  // --- internals ------------------------------------------------------------------

  /**
   * Jump hosts of one final host in connection order (§7.3). Every hop must be
   * live and `verified_at` non-null; the per-hop known-host pin is re-checked by
   * the broker's verifier at connect time. Jump hosts do NOT need a Bot binding:
   * the grant / approval is scoped to the final host + command.
   */
  async #jumpChainOf(hostId: string): Promise<SshHostRow[]> {
    const jumpIds = await this.#deps.hosts.listJumps(hostId);
    // Defence in depth for a corrupted DB: the approval payload schema also caps
    // `chain` at SSH_MAX_JUMP_DEPTH (shared contract).
    if (jumpIds.length > SSH_MAX_JUMP_DEPTH) throw sshError('SSH_JUMP_INVALID');
    const chain: SshHostRow[] = [];
    for (const jumpId of jumpIds) {
      const jump = await this.#deps.hosts.get(jumpId);
      if (jump === null) throw sshError('SSH_JUMP_INVALID');
      if (jump.verifiedAt === null) throw sshError('SSH_HOST_UNVERIFIED');
      chain.push(jump);
    }
    return chain;
  }

  #durationsFor(tainted: boolean, routine: SshRoutineGateVerdict): ApprovalDuration[] {
    return !tainted && routine.eligible ? ['once', 'conversation', 'bot'] : ['once'];
  }

  /** 已知 secret 值（`redact` 会改写）或私钥头 → 拒绝；调用方只传命令 / reason。 */
  #assertNoSecret(text: string): void {
    if (PRIVATE_KEY_HEADER.test(text) || this.#deps.secrets.redact(text) !== text) {
      throw sshError('SSH_SECRET_IN_COMMAND');
    }
  }

  #approvalPayload(input: {
    host: SshHostRow;
    /** Jump hosts in connection order (position 0 = first hop); final host excluded. */
    chain: readonly SshHostRow[];
    input: SshExecInput;
    reason: string;
    commandSha256: string;
    durations: ApprovalDuration[];
    taint: TaintState | null;
  }): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      hostId: input.host.id,
      hostLabel: input.host.label,
      host: input.host.host,
      port: input.host.port,
      username: input.host.username,
      hostUpdatedAt: input.host.updatedAt,
      chain: input.chain.map((hop) => ({
        hostId: hop.id,
        label: hop.label,
        host: hop.host,
        port: hop.port,
        username: hop.username,
      })),
      command: input.input.command,
      commandSha256: input.commandSha256,
      reason: input.reason,
      ...(input.input.cwd !== undefined ? { cwd: input.input.cwd } : {}),
      ...(input.input.timeoutMs !== undefined ? { timeoutMs: input.input.timeoutMs } : {}),
      durations: input.durations,
      ...(input.taint !== null
        ? { tainted: true as const, taintedSince: input.taint.firstAt }
        : {}),
    };
    // 契约漂移在出卡前就拒绝（payload 会被渲染层原样展示）。
    const parsed = sshExecApprovalPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError('INTERNAL', '远程执行审批载荷不合法，本次未执行');
    }
    return payload;
  }

  /**
   * 决策后复检（§9.1）：Bot 仍 active、主机 live、`updated_at` 与身份字段未变、
   * 绑定仍在、插件仍生效、`verified_at` 仍非空、网络策略仍不是 `none`、未新增污点、
   * 命令 / cwd 未变、跳板链仍是卡片上展示的那一条且每一跳仍 live + verified。
   * 任一失败 `SSH_GRANT_INVALID`。
   */
  async #assertStillAuthorized(input: {
    identity: RunIdentity;
    botId: string;
    host: SshHostRow;
    chain: readonly SshHostRow[];
    command: string;
    cwd: string | undefined;
    commandSha256: string;
    actionHash: string;
    taintBefore: TaintState | null;
  }): Promise<void> {
    const { identity, botId, host } = input;
    // 卡片等待期间 Bot 被软删：即使授权 / 主机都还在，也不再执行。
    const bot = await this.#deps.bots.get(botId);
    if (bot === null || bot.status !== 'active') throw sshError('SSH_GRANT_INVALID');
    const fresh = await this.#deps.hosts.get(host.id);
    if (fresh === null) throw sshError('SSH_GRANT_INVALID');
    // D152 4B 复审：`updatedAt` 只是「主机行被改过」的提示，不是拒绝理由。凭据
    // （private_key / password / passphrase）、label、tags、notes 的修改不会改变
    // 命令的落点，卡片应继续有效（凭据变更只断会话，执行时用新凭据重连）。只有
    // 身份字段（host / port / username / auth_method）变了才作废这张卡——它绑定
    // 的是另一台机器 / 另一个账号。
    if (
      fresh.host !== host.host ||
      fresh.port !== host.port ||
      fresh.username !== host.username ||
      fresh.authMethod !== host.authMethod
    ) {
      throw sshError('SSH_GRANT_INVALID');
    }
    if (fresh.verifiedAt === null) throw sshError('SSH_GRANT_INVALID');
    // 跳板链变化同样是授权变化：卡片展示过的链路与实际要走的链路不同（或某跳被
    // 删除 / 失去信任）时不能执行。`setJumps` 已撤销该主机的 grants，这里是卡片
    // 等待期间的竞态兜底。
    const chainAfter = await this.#jumpChainOf(host.id).catch(() => null);
    if (chainAfter === null || !sameJumpChain(input.chain, chainAfter)) {
      throw sshError('SSH_GRANT_INVALID');
    }
    if (!(await this.#deps.hosts.isBound(botId, host.id))) throw sshError('SSH_GRANT_INVALID');
    if (!(await this.#deps.sshPluginActive(botId, identity.conversationId))) {
      throw sshError('SSH_GRANT_INVALID');
    }
    // 等待期间用户把 Bot 改成断网：远程执行不应继续（fail closed）。
    if ((await this.#deps.networkPolicyOf(botId)) === 'none') {
      throw sshError('SSH_GRANT_INVALID');
    }
    // 等待期间对话新进入污点：远程执行是外发通道，必须重新确认。
    const taintAfter = (await this.#deps.taint?.guard(botId, identity.conversationId)) ?? null;
    if (input.taintBefore === null && taintAfter !== null) throw sshError('SSH_GRANT_INVALID');
    if (sha256Hex(input.command) !== input.commandSha256) throw sshError('SSH_GRANT_INVALID');
    if (sshExecGrantHash(input.command, input.cwd) !== input.actionHash) {
      throw sshError('SSH_GRANT_INVALID');
    }
  }

  /**
   * 用户亲手决定后的 grant 落库。`conversation` 需要非空 conversationId，否则降级
   * 为 `once`（不落库）；`bot` 写 `conversation_id = NULL`。重复插入由 grants 幂等
   * 复用 live 行，`ssh_grant_created` 审计由 grants.create 写。`actionHash` 绑定
   * 命令 + `cwd`（同命令不同目录是不同授权）；`actionPreview` 也带 cwd（展示 /
   * 审计可区分），仍先 redact 再截断 512。
   */
  async #maybeCreateGrant(input: {
    identity: RunIdentity;
    botId: string;
    host: SshHostRow;
    command: string;
    actionHash: string;
    cwd: string | undefined;
    approvalId: string | undefined;
    decision: ApprovalOutcome;
  }): Promise<SshGrantRow | null> {
    const chosen = input.decision.approval.decision?.duration;
    if (chosen !== 'conversation' && chosen !== 'bot') return null;
    const conversationId = input.identity.conversationId;
    if (chosen === 'conversation' && conversationId === null) return null;
    // 展示串带 cwd：授权列表里能区分「同命令、不同目录」的两条授权（不参与匹配）。
    const command = this.#deps.secrets.redact(input.command);
    const cwd = input.cwd !== undefined ? this.#deps.secrets.redact(input.cwd) : null;
    const actionPreview = (cwd !== null ? `${command} (cwd: ${cwd})` : command).slice(
      0,
      ACTION_PREVIEW_MAX_CHARS,
    );
    const created = await this.#deps.grants.create({
      botId: input.botId,
      hostId: input.host.id,
      conversationId: chosen === 'conversation' ? conversationId : null,
      verb: 'exec',
      actionHash: input.actionHash,
      actionPreview,
      approvalId: input.approvalId ?? null,
    });
    return created;
  }

  /** 只把 AppError 原样抛出；其它（含 ssh2 错误对象）折叠成稳定码，绝不序列化。 */
  #stableError(error: unknown): AppError {
    if (error instanceof AppError) return error;
    const name = error instanceof Error ? error.name : typeof error;
    this.#deps.logger.warn({ errName: name }, 'unexpected ssh execution error');
    return sshError('SSH_CONNECT_FAILED');
  }

  async #audit(action: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.#deps.audit.recordSystem(action, detail);
    } catch {
      // Audit failures never break an SSH operation (same rule as the broker).
    }
  }
}
