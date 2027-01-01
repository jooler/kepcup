import { mkdirSync, readdirSync, realpathSync, lstatSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  APPROVAL_TTL_MS,
  AppError,
  BASH_TIMEOUT_DEFAULT_MS,
  EGRESS_TARGET_MAX_CHARS,
  TASK_AUTO_CLAIM_MAX,
  WORKDIR_DEFAULT_PROTECT_RULES,
  type ApprovalDuration,
  type EgressChannel,
  type GrantDuration,
} from '@kepcup/shared';

import { isInsidePath, readOnlyRoots, sensitivePaths } from '../sandbox/sensitive-paths.js';
import { buildSandboxPolicy } from '../sandbox/policy.js';
import { executeUnsandboxed, exemptCommandEnv } from '../sandbox/confirm-executor.js';
import { catastrophicCommandVerdict } from '../permissions/command-guard.js';
import { confinedCommandVerdict } from '../permissions/confined-command.js';
import { childEnvFor } from '../sandbox/backend-srt.js';
import { gitExemptionRisk } from '../permissions/git-config-risk.js';
import type { SandboxBackend, SandboxExecResult, SandboxNetworkPolicy } from '../sandbox/types.js';
import {
  botHomePath,
  canonicalPath,
  expandTilde,
  workspacePathFor,
  type AppPaths,
} from '../infra/paths.js';
import type { AuditService } from '../domain/audit.js';
import type { SecretsService } from '../domain/secrets.js';
import type { RunIdentity } from '../agent/types.js';
import type { CoreLogger } from '../infra/logger.js';
import type { ApprovalsService, ApprovalOutcome } from '../permissions/approvals.js';
import type { GrantsService } from '../permissions/grants.js';
import type { AllowlistService } from '../permissions/allowlist.js';
import { gitRemoteGrantTarget, type GitRemoteGrants } from '../permissions/git-remote-grants.js';
import {
  UnsandboxedGrants,
  unsandboxedScopeFor,
  type UnsandboxedGrantDuration,
} from '../permissions/unsandboxed-grants.js';
import { matchProtectRule, type WorkdirRuntime } from '../workdir/service.js';
import { gitRemoteArgv } from '../workdir/git-remote.js';
import { worktreeDirFor } from '../workdir/worktree.js';
import type { TaskClaimRegistry } from '../workdir/claims.js';
import type { McpToolDecision } from '../mcp/policy.js';
import type { AppToolGrants } from '../apps/grants.js';
import type { AppToolContext } from '../apps/exposure.js';
import {
  appToolDurations,
  tierAllowsBotLevelGrant,
  tierAllowsStandingGrants,
} from '../apps/tier.js';
import type { TaintService, TaintState } from '../apps/taint.js';
import { recipientFields } from '../mcp/recipients.js';
import { activeEffectHooks } from '../permissions/tool-call-scope.js';
import {
  expandPathForFence,
  gitRemoteFenceVerdict,
  sshCommandFence,
  sshFenceContainsSshDir,
  sshFenceDeniedMessage,
  sshFencePathVerdict,
} from '../ssh/fence.js';
import { createGitRemoteResolver } from '../ssh/git-remote-config.js';

export interface GatewayDeps {
  paths: AppPaths;
  sandbox: SandboxBackend;
  /**
   * P12 enhanced-level backend (macOS: Lima, Linux: Podman; null on Windows
   * where the WSL distro serves both levels). Used only when
   * `enhancedRouting.requiredForBot` is true and its probe is available.
   */
  enhanced?: SandboxBackend | undefined;
  /**
   * P12 routing predicate: an active skill of this bot declares `sandbox:
   * enhanced` (and is usable) → route its commands through the enhanced
   * backend. The default backend stays the fallback when the enhanced one is
   * unavailable (skills are gated incompatible in that case — belt and
   * braces, never a silent downgrade to no sandbox).
   */
  enhancedRouting?: { requiredForBot(botId: string): Promise<boolean> } | undefined;
  audit: AuditService;
  secrets: SecretsService;
  logger: CoreLogger;
  approvals: ApprovalsService;
  grants: GrantsService;
  allowlist: AllowlistService;
  /** 对话级权限级别（docs/design/13-permissions.md）。缺省 = 始终 manual。 */
  permissionMode?: {
    isBypass(
      conversationId: string | null,
      context?: { runId?: string | null; botId?: string | null },
    ): Promise<boolean>;
  };
  /** Workdir runtime (P04): binding lookups, write leases, policy input. */
  workdirs: WorkdirRuntime;
  /**
   * D154 Bot Home: path guard / lazy creation. Structurally typed (not the
   * domain class) so the gateway never imports the domain layer; absent means
   * every Bot Home path is refused fail-closed (unit harnesses predate it).
   */
  botHome?:
    { assertPath(botId: string): { exists: boolean }; ensure(botId: string): string } | undefined;
  /**
   * D154 补充 2「Bot Home 信任模式」（全局设置 `botHomeTrusted`，默认开启）：
   * 本 Bot 的 home 对所有 run 放开读写，文件工具不再弹授权卡，home 内的敏感
   * 文件名与 `.git` 控制文件也放行。缺省 / 未装配 = false（fail-closed，保持
   * D154 §5 的严格语义）。只在路径确实落在 home 内时才读设置（checkPath 很热）。
   */
  botHomeTrusted?: (() => Promise<boolean>) | undefined;
  /** D123 §5: task runtime claims (shared registry; absent = no claim checks). */
  claims?: TaskClaimRegistry | undefined;
  /**
   * P06 installed toolchains: PATH prefix for sandbox + confirm mode, the
   * read-only toolchains root, and use tracking. Optional so the gateway
   * stays testable without the env manager.
   */
  environment?: {
    toolchainPathPrefix(platform: string): Promise<string | null>;
    toolchainsRoot(): string;
    noteToolchainUse(): void | Promise<void>;
    /**
     * 插件命令环境（`config.fields[].env`）：Bot 启用插件声明注入的配置值（非敏感
     * config_json / 敏感 secrets 解密），宿主逐命令现读现注；实现侧负责把值登记进
     * secrets redact 名单（回显打码）。缺省 / 未声明 = 空对象，命令 env 不变。
     */
    commandEnv?(identity: RunIdentity): Promise<Record<string, string>>;
  };
  /**
   * P08 skills: directories this bot's active skills live in. They are
   * inside the data directory (otherwise forbidden) and become readable —
   * never writable — for the file tools, and read-only inside the sandbox.
   * P2 注入模型：`conversationId` 用于项目会话的叠加授权（与 <skills> 段同源过滤）。
   */
  skills?: {
    readableDirs(botId: string, conversationId?: string | null): Promise<string[]>;
  };
  /**
   * D65 / W5: call-time decision for an MCP tool — risk re-resolved from the
   * server's current annotations + the saved tool policy / server autoApprove
   * (settings-driven, re-read on every call). Absent = destructive + ask
   * (default-deny).
   */
  mcpToolDecision?:
    | ((input: {
        botId: string | null;
        /**
         * P2 注入模型：run 所在会话 id——项目会话的插件叠加授权按 run 身份现读
         * （start.ts 的 effectivePluginSetFor），与注入侧（能力目录 / <skills>）同源。
         */
        conversationId: string | null;
        serverId: string;
        toolName: string;
        signal?: AbortSignal | undefined;
      }) => Promise<McpToolDecision>)
    | undefined;
  /**
   * D73 P1: persistent grants for app tools (write risk — 「本对话内一直允许」/「对该 Bot 总是
   * 允许」). An `ask` decision first looks here; a hit needs no card. Absent = no grants
   * (every `ask` shows a card).
   */
  appGrants?: Pick<AppToolGrants, 'find' | 'create'> | undefined;
  /**
   * git 远程操作的持续授权（「本对话内一直允许」/「对该 Bot 总是允许」，push / pull /
   * fetch 且参数不带选项）。命中即免卡；用户批准时选了时长才落新授权。缺省 = 每次弹卡。
   */
  gitRemoteGrants?: Pick<GitRemoteGrants, 'find' | 'create'> | undefined;
  /**
   * D73 P2 污点外发控制（design 29 §8.3）：应用数据读取后置位；外发通道（web_fetch / web_search /
   * 浏览器 / 非只读 MCP 工具 / git_remote）据此降级为逐次确认；沙箱 bash 的外网被**切断**
   * （D140-3：断网模型，`request_network` 批准后经 `allowNetwork` / `networkAllowed` 放开）。
   * 缺省 = 不做污点控制。
   */
  taint?:
    | Pick<
        TaintService,
        | 'mark'
        | 'guard'
        | 'egressAllowed'
        | 'allowEgress'
        | 'allowNetwork'
        | 'networkAllowed'
        | 'consumeOnceNetwork'
      >
    | undefined;
  platform?: string;
  homeDir?: string;
  /**
   * D152 SSH 围栏（docs/design/65-ssh-ops.md §10）：effective 插件集含
   * `io.kepcup/ssh-ops` 的 Bot，`~/.ssh` 与直连 `ssh` / `scp` / `sftp` / 远端
   * `rsync` 在网关层硬拒绝——bypass / 无人值守同样生效，不可授权、不进审批卡。
   * 缺省 = 不做 SSH 围栏（测试宿主 / 未装配 SSH 运维）。
   */
  sshFence?: { activeFor(identity: RunIdentity): Promise<boolean> } | undefined;
  /** DI overrides for tests / future policy evolution. */
  readOnlyRootsOverride?: string[];
  sensitiveOverride?: string[];
}

export type PathDecision =
  | { kind: 'allowed'; resolvedPath: string }
  | { kind: 'needs_grant'; resolvedPath: string; reason: string; sensitive: boolean }
  | { kind: 'needs_lease'; resolvedPath: string; reason: string }
  /** `readOnlyRun`: refused because the run may not write at all (D75, RUN_READ_ONLY). */
  | {
      kind: 'forbidden';
      resolvedPath: string;
      reason: string;
      readOnlyRun?: true;
      /** D123: refused because the path is outside the task's declared write domain. */
      outOfDomain?: true;
      /** D123: refused because another task claimed the path (WRITE_CLAIMED). */
      claimed?: true;
      /**
       * D152: refused by the SSH fence (`~/.ssh` for an ssh-ops bot) — hard,
       * never grantable, never raised as a card (`SSH_FENCE`).
       */
      sshFence?: true;
      /**
       * D154: the target lies in this bot's home and the home failed its path
       * guard (symlink / realpath mismatch) — `BOT_HOME_INVALID`, never
       * grantable, never falls through to the data-directory exception.
       */
      botHomeInvalid?: true;
      /**
       * D154: only a `cwd:'home'` write task may modify the Bot Home; this
       * run (turn / read-only task / other cwd / its subagent) may not —
       * `BOT_HOME_READ_ONLY`.
       */
      botHomeReadOnly?: true;
    };

/**
 * Repository control files whose content git executes or obeys: `.git/config`
 * (and `config.worktree`, submodule configs under `.git/modules/`), anything
 * under a `.git/hooks` directory, `info/attributes` (selects filter / diff
 * drivers), and the files that re-point git at another repository — a `.git`
 * pointer file, `commondir`, `worktrees/<name>/gitdir`, `objects/info/alternates`
 * (review P1-3). Review P1: allowlisted git commands run unsandboxed in confirm
 * mode and follow this config, so a Bot write here needs the user's grant —
 * never silently (the external-agent bridge already cards any `.git` write).
 * `p` is the resolved, compare-normalized path.
 */
export function isGitControlPath(p: string): boolean {
  const segments = p.split(/[\\/]+/);
  // A `.git` entry itself: the gitdir pointer FILE of a worktree / submodule
  // (`gitdir: /elsewhere`) re-points every git command — review P1-3.
  if (segments[segments.length - 1] === '.git') return true;
  const dotGit = segments.lastIndexOf('.git');
  if (dotGit < 0) return false;
  const tail = segments.slice(dotGit + 1);
  if (tail.includes('hooks')) return true;
  const last = tail[tail.length - 1] ?? '';
  // config (also .git/modules/*/config), worktree config, and the files that
  // re-point a repository: commondir, worktrees/*/gitdir.
  if (['config', 'config.worktree', 'commondir', 'gitdir'].includes(last)) return true;
  const beforeLast = tail[tail.length - 2] ?? '';
  // info/attributes selects drivers (also .git/modules/*/info/attributes);
  // objects/info/alternates borrows objects from another repository.
  return beforeLast === 'info' && (last === 'attributes' || last === 'alternates');
}

/** Upper bound for the workspace link scan in `hasExternalHardlink`. */
const HARDLINK_SCAN_ENTRY_CAP = 20_000;

/**
 * D154 §5.3: the Bot Home applies the workdir's default deny-read globs to
 * reads **and** writes (a home must not hold credentials in either direction),
 * and unlike a workdir it grants no template allowance: `.env.example` is
 * denied too (the bot configures through non-sensitive names or the keystore).
 */
const BOT_HOME_PROTECT_RULES = {
  denyRead: [...WORKDIR_DEFAULT_PROTECT_RULES.denyRead],
  denyWrite: [...WORKDIR_DEFAULT_PROTECT_RULES.denyRead],
};

/** D154 §3.5: a non-home run may never write the Bot Home. */
const BOT_HOME_READ_ONLY_TEXT =
  "员工文件夹只允许在 cwd:'home' 的写任务里修改；要写请另派一个 home 任务";

/** D154 §3.5: every unsafe path shape (guard failure) uses this text. */
const BOT_HOME_INVALID_TEXT = '员工文件夹路径不安全，拒绝操作';

/** Run statuses after which an owning task no longer authorizes home writes. */
const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

/**
 * True when `resolved` is a file with more directory entries referencing its
 * inode than the workspace itself contains — i.e. at least one hard link
 * lives outside the workspace. A hard link's realpath is the link's own
 * path, so the symlink check cannot see it; writing through it would mutate
 * an external file and reading it would expose one. Directories cannot be
 * hard linked and single-link files are always safe. The scan is capped and
 * fails closed.
 */
export function hasExternalHardlink(resolved: string, workspace: string): boolean {
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch {
    return false; // vanished or not created yet; the later IO reports the truth
  }
  if (stats.isDirectory() || stats.nlink <= 1) return false;
  const wanted = `${stats.dev}:${stats.ino}`;
  let found = 0;
  let visited = 0;
  const stack = [workspace];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > HARDLINK_SCAN_ENTRY_CAP) return true; // fail closed
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      if (!entry.isFile()) continue;
      try {
        if (`${statSync(full).dev}:${statSync(full).ino}` === wanted) found += 1;
      } catch {
        // raced away; not a link we can count
      }
    }
  }
  return found < stats.nlink;
}

export interface GatewayExecRequest {
  command: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Merged stdout/stderr chunks, forwarded to the run status line. */
  onOutput?: (chunk: string) => void;
  /** Network policy for this command (from the bot's Profile). */
  network: SandboxNetworkPolicy;
}

export type GatewayExecResult = SandboxExecResult & { policyApplied: boolean };

/** D140-3: host cap of one `request_network` application (card + allowlist stay legible). */
const NETWORK_HOSTS_MAX = 16;

/**
 * D140-3: normalize / validate `request_network` hosts — bare domain names only
 * (lowercase letters, digits, `-`, `.`, leading `*.`), no scheme / path / port and
 * none of the `,` / `|` used by the `egress_allows.scope` encoding. Invalid input
 * throws `INVALID_INPUT` (the model fixes the list and retries).
 */
function normalizeNetworkHosts(hosts: readonly string[] | undefined): string[] {
  if (hosts === undefined) return [];
  const normalized: string[] = [];
  for (const raw of hosts.slice(0, NETWORK_HOSTS_MAX)) {
    const host = raw.trim().toLowerCase();
    if (host.length === 0) continue;
    if (host.length > 253 || !/^[a-z0-9*.-]+$/.test(host) || host.includes('..')) {
      throw new AppError(
        'INVALID_INPUT',
        `hosts 里包含非法主机名：${raw}（只允许域名，可含 *. 前缀；不要带协议、路径或端口）`,
      );
    }
    if (!normalized.includes(host)) normalized.push(host);
  }
  return normalized;
}

/** Case-insensitive comparison on filesystems that need it. */
function normalizeForCompare(p: string, platform: string): string {
  const lowered = platform === 'darwin' || platform === 'win32';
  return lowered ? p.toLowerCase() : p;
}

/**
 * Maps a non-approved approval outcome: an explicit user refusal stays
 * APPROVAL_DENIED, while an approval cancelled/interrupted (steer, run abort,
 * TTL) is a retryable APPROVAL_CANCELLED instead of being reported as a user
 * denial.
 */
function approvalNotApprovedError(outcome: ApprovalOutcome, deniedMessage: string): AppError {
  if (outcome.decision === 'cancelled') {
    const expired = outcome.expired === true;
    return new AppError(
      'APPROVAL_CANCELLED',
      expired
        ? `${deniedMessage}（等待审批超时，审批已取消，可重试）`
        : `${deniedMessage}（审批被新消息或取消中断，可重试）`,
      { retryable: true, expired, approvalId: outcome.approval.id },
    );
  }
  return new AppError('APPROVAL_DENIED', deniedMessage, {
    ...(outcome.expired === true ? { expired: true } : {}),
    approvalId: outcome.approval.id,
  });
}

/** D152: the audit copy of a fenced command is redacted first, then capped. */
const SSH_FENCE_AUDIT_COMMAND_MAX_CHARS = 2_000;
function truncateFencedCommand(text: string): string {
  return text.length > SSH_FENCE_AUDIT_COMMAND_MAX_CHARS
    ? `${text.slice(0, SSH_FENCE_AUDIT_COMMAND_MAX_CHARS)}…（已截断）`
    : text;
}

/**
 * Resolves a path to its realpath; when the target does not exist the deepest
 * existing ancestor is resolved and the remaining segments appended. This is
 * what keeps symlink escapes out: a link pointing outside resolves outside.
 */
export function resolveStandingPath(target: string): string {
  let current = target;
  let rest = '';
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length === 0 ? real : path.join(real, rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      rest = path.join(path.basename(current), rest);
      current = parent;
    }
  }
}

/** 破坏性应用工具审批卡展示的完整参数上限（字符；超出截断）。 */
const MCP_APPROVAL_ARGS_FULL_MAX = 20_000;

/** 可持续授权的 git 远程操作卡上提供的时长（与 mcp_tool 写入档同形；D73 P1）。 */
const GIT_REMOTE_DURATIONS: ApprovalDuration[] = ['once', 'conversation', 'bot'];

const MCP_RISK_LABELS: Record<McpToolDecision['risk'], string> = {
  read: '只读',
  write: '写入',
  destructive: '破坏性',
};

/**
 * Tool gateway (docs/dev/02-architecture.md "工具网关"). Every tool side
 * effect goes through here; the model-supplied ids are never trusted, only
 * the RunIdentity of the executing loop.
 *
 * Writes of a read-only run (D75: supervisor turn, `writes: false` task) are
 * refused first, at execution time — not just by leaving tools unregistered:
 * file writes get RUN_READ_ONLY, commands run with a read-only policy.
 *
 * Access order in checkPath: workspace → data directory (never grantable) →
 * bound workdir (read per protect rules; write needs the lease) → active
 * grants → sensitive locations (needs_grant, prominent warning) →
 * system/toolchain roots (read allowed, write needs a grant) → everything
 * else needs_grant.
 */
export class ToolGateway {
  readonly #deps: GatewayDeps;
  readonly #platform: string;
  readonly #readOnlyRoots: string[];
  readonly #sensitive: string[];
  /** 用户显式授予的 request_unsandboxed 授权（本任务内 / 本对话内）。 */
  readonly #unsandboxedGrants = new UnsandboxedGrants();

  constructor(deps: GatewayDeps) {
    this.#deps = deps;
    this.#platform = deps.platform ?? process.platform;
    // Canonicalize roots so comparisons survive symlinked temp dirs.
    this.#readOnlyRoots = (deps.readOnlyRootsOverride ?? readOnlyRoots(this.#platform)).map(
      resolveStandingPath,
    );
    this.#sensitive = (deps.sensitiveOverride ?? sensitivePaths(this.#platform)).map(
      resolveStandingPath,
    );
    // Once grants the grants service revokes on its own (consumed by their
    // tool call, TTL, run end) must reach the right panel too (D75).
    // Stubbed grants in unit tests may not implement it.
    if (typeof deps.grants.onAutoRevoke === 'function') {
      deps.grants.onAutoRevoke(async (conversationId) => {
        deps.approvals.publishEvent('grant.changed', {
          conversationId,
          grants: await deps.grants.listActive(conversationId),
        });
      });
    }
  }

  /**
   * Canonical skill directories of one bot (library + authored). P2: the
   * conversation scopes the project plugin overlay (same effective set as the
   * prompt section, BR-P08-003 keeps the two listings in sync).
   */
  async #skillDirs(botId: string, conversationId?: string | null): Promise<string[]> {
    const dirs = await this.#deps.skills?.readableDirs(botId, conversationId ?? null);
    return dirs?.map(resolveStandingPath) ?? [];
  }

  /** The executing identity's workspace; the only writable data location. */
  workspacePath(identity: RunIdentity): string | null {
    if (identity.botId === null || identity.conversationId === null) return null;
    return workspacePathFor(this.#deps.paths, identity.botId, identity.conversationId);
  }

  /** The bound workdir of the identity's conversation (null when none). */
  async boundWorkdir(identity: RunIdentity) {
    return await this.#deps.workdirs.boundWorkdir(identity.conversationId, identity.botId);
  }

  /** All bound workdirs; legacy unit-test stubs only provide `boundWorkdir`. */
  async #boundWorkdirs(conversationId: string | null, botId: string | null = null) {
    const workdirs = this.#deps.workdirs;
    if (typeof workdirs.boundBindings === 'function') {
      return await workdirs.boundBindings(conversationId, botId);
    }
    const primary = await workdirs.boundWorkdir(conversationId, botId);
    return primary === null
      ? []
      : [{ workdir: primary, isPrimary: true, boundAt: primary.createdAt }];
  }

  /**
   * D152: whether the SSH fence is active for this identity. Used by the
   * grep / find front gate for checks that are not path-shaped (an explicit
   * `.ssh` glob) so a bot without ssh-ops is not falsely fenced.
   */
  async sshFenceActiveFor(identity: RunIdentity): Promise<boolean> {
    return await this.#sshFenceActive(identity);
  }

  /**
   * D152 tree fence for search / traversal roots (`grep` path, `find` root): a
   * root that is an ancestor of `~/.ssh` (e.g. `~`, `/`, `/home`) would reach
   * the keys below the exact-path check in `checkPath`, because ripgrep / glob
   * walk into every descendant. Resolves the input like `checkPath` (relative
   * to the task worktree / workdir / workspace) and audits a denial.
   */
  async sshFenceTreeVerdict(
    identity: RunIdentity,
    inputPath: string,
  ): Promise<{ blocked: boolean; resolvedPath: string; reason: string }> {
    const workspace = this.workspacePath(identity);
    if (workspace === null) {
      return { blocked: false, resolvedPath: inputPath, reason: '' };
    }
    const home = this.homeDir();
    const expanded = expandPathForFence(inputPath, home);
    const base =
      (await this.#deps.workdirs.taskWorktreePath?.(identity)) ??
      (await this.#deps.workdirs.boundWorkdir(identity.conversationId, identity.botId))?.path ??
      workspace;
    const absolute = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(base, expanded);
    const resolved = resolveStandingPath(absolute);
    if (!sshFenceContainsSshDir(resolved, home)) {
      return { blocked: false, resolvedPath: resolved, reason: '' };
    }
    if ((await this.#sshFenceActive(identity)) !== true) {
      return { blocked: false, resolvedPath: resolved, reason: '' };
    }
    const reason =
      'SSH 运维围栏：搜索 / 遍历范围包含 ~/.ssh（SSH 密钥目录；启用 SSH 运维时硬拒绝，不可授权）';
    await this.audit(identity, 'ssh_fence_denied', {
      program: 'path',
      reason: '~/.ssh ancestor',
      mode: 'read',
      path: resolved,
    });
    return { blocked: true, resolvedPath: resolved, reason };
  }

  /** Creates the workspace on first use ("首次执行时创建"). */
  ensureWorkspace(identity: RunIdentity): string {
    const workspace = this.workspacePath(identity);
    if (workspace === null) {
      throw new AppError('PATH_OUT_OF_SCOPE', '当前执行没有 workspace');
    }
    mkdirSync(workspace, { recursive: true });
    return workspace;
  }

  /**
   * D154: creates this bot's home (0700) for a run that resolved `cwd = home`
   * (read or write task — the sandbox needs a cwd). Phase-2 TaskHost calls it;
   * `checkPath` / `resolveCwd` / turn runs never do, so a turn reading the home
   * or `bots.home.info` does not create it. Guard failures keep their code.
   */
  ensureBotHome(identity: RunIdentity): string {
    const botId = identity.botId;
    if (botId === null) {
      throw new AppError('PATH_OUT_OF_SCOPE', '当前执行没有员工文件夹');
    }
    const botHome = this.#deps.botHome;
    if (botHome === undefined) {
      throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_TEXT);
    }
    return botHome.ensure(botId);
  }

  /**
   * D154 补充 2「Bot Home 信任模式」：用户是否允许本 Bot 在自己的文件夹内
   * 自由操作（全局设置 `botHomeTrusted`，默认开启）。未装配 getter 或读取失败
   * 一律 false（fail-closed），回到 D154 §5 的严格语义。
   */
  async botHomeTrusted(): Promise<boolean> {
    if (this.#deps.botHomeTrusted === undefined) return false;
    try {
      return (await this.#deps.botHomeTrusted()) === true;
    } catch {
      return false;
    }
  }

  /**
   * D154 §5.3: path-aware home write rule. Only the owning task may write its
   * home, and only when it is a non-terminal `task` with `taskWrites === true`
   * and `task_cwd` exactly the home (subagents resolve to their owning task).
   * Every other run — turn, read-only task, a workdir / workspace task, any
   * subagent of those — gets the refusal text (`BOT_HOME_READ_ONLY`).
   *
   * This is deliberately not part of `writeDenial`: that check is run-level
   * (no path) and runs before every path branch; adding a cwd comparison there
   * would refuse every workdir / workspace write.
   */
  async homeWriteDenial(identity: RunIdentity, resolvedPath: string): Promise<string | null> {
    const botId = identity.botId;
    if (botId === null) return BOT_HOME_READ_ONLY_TEXT;
    const norm = (p: string) => normalizeForCompare(canonicalPath(p), this.#platform);
    const home = norm(botHomePath(this.#deps.paths, botId));
    if (!isInsidePath(norm(resolvedPath), home)) return BOT_HOME_READ_ONLY_TEXT;
    const task =
      typeof this.#deps.workdirs.owningTask === 'function'
        ? await this.#deps.workdirs.owningTask(identity)
        : null;
    if (
      task === null ||
      task.loopType !== 'task' ||
      task.taskWrites !== true ||
      typeof task.taskCwd !== 'string' ||
      TERMINAL_TASK_STATUSES.has(task.status)
    ) {
      return BOT_HOME_READ_ONLY_TEXT;
    }
    return norm(task.taskCwd) === home ? null : BOT_HOME_READ_ONLY_TEXT;
  }

  /**
   * D75 §2.1 / §5.1: null when the identity may write, else the readable
   * reason. Only turns, tasks and the sub runs they own (`subagent`, resolved
   * to the owning run) can be read-only; the run lookup lives with the
   * write-lease authority (WorkdirRuntime.writeDenial).
   */
  async writeDenial(identity: RunIdentity): Promise<string | null> {
    const { loopType } = identity;
    if (loopType !== 'turn' && loopType !== 'task' && loopType !== 'subagent') return null;
    return await this.#deps.workdirs.writeDenial(identity);
  }

  /**
   * D123: throws WRITE_OUT_OF_DOMAIN when the writing task's declared domain
   * excludes `inputPath`. Front-gate for tools that write without going
   * through `ensurePathAccess` (media artifacts); read-only denials are left
   * to the caller's existing check.
   */
  async assertWriteDomain(identity: RunIdentity, inputPath: string): Promise<void> {
    const decision = await this.checkPath(identity, inputPath, 'write');
    if (decision.kind === 'forbidden' && decision.outOfDomain === true) {
      throw new AppError('WRITE_OUT_OF_DOMAIN', `${decision.reason}：${inputPath}`);
    }
  }

  /**
   * D123: front gate for a host-saved artifact (generated media, attachment
   * copies): the write-domain and claim verdicts apply before the host creates
   * any directory or file. A read-only run keeps the D75 exemption for
   * host-owned artifacts. Every other denial (needs_grant / needs_lease /
   * app-data / skill dirs / a hard link with entries outside the workspace /
   * protect rules) is fail-closed: the artifact target was resolved by the
   * gateway, so a pre-existing symlink or hard link must not turn the host's
   * write into an out-of-scope write.
   */
  async assertWritableArtifact(identity: RunIdentity, inputPath: string): Promise<void> {
    const decision = await this.checkPath(identity, inputPath, 'write');
    if (decision.kind === 'allowed') return;
    if (decision.kind === 'forbidden') {
      if (decision.outOfDomain === true) {
        throw new AppError('WRITE_OUT_OF_DOMAIN', `${decision.reason}：${inputPath}`);
      }
      if (decision.claimed === true) {
        throw new AppError('WRITE_CLAIMED', `${decision.reason}：${inputPath}`);
      }
      // Read-only runs keep the D75 exemption for host-saved artifacts.
      if (decision.readOnlyRun === true) return;
    }
    throw new AppError('PATH_OUT_OF_SCOPE', `${decision.reason}：${inputPath}`);
  }

  /**
   * D125 补丁：resolve a user-specified generated-artifact target
   * (`generate_image` / `generate_speech` / `generate_video` 的 `output_dir`)
   * BEFORE paying for the generation — a relative path resolves against the
   * bound workdir or the workspace exactly like every other tool path
   * (`checkPath`). D123 / D75 verdicts keep their codes: an out-of-domain
   * target is `WRITE_OUT_OF_DOMAIN`, a peer claim `WRITE_CLAIMED`; everything
   * else (needs a grant / a write lease, app data, skill dirs, …) is
   * `PATH_OUT_OF_SCOPE` with the gateway's own reason: generation tools never
   * raise access approvals mid-run.
   *
   * A read-only run gets no exemption here: `output_dir` is model-chosen, so
   * the D75 host-saved-artifact exemption (which stays on the fixed
   * `<workspace>/.generated` path via `assertWritableArtifact`) must not turn
   * into an arbitrary write. The generation tools already refuse a read-only
   * run before reaching this resolver (`readOnlyRefusal`).
   */
  async resolveArtifactTarget(identity: RunIdentity, inputPath: string): Promise<string> {
    const decision = await this.checkPath(identity, inputPath, 'write');
    if (decision.kind === 'allowed') return decision.resolvedPath;
    if (decision.kind === 'forbidden') {
      if (decision.outOfDomain === true) {
        throw new AppError('WRITE_OUT_OF_DOMAIN', `${decision.reason}：${inputPath}`);
      }
      if (decision.claimed === true) {
        throw new AppError('WRITE_CLAIMED', `${decision.reason}：${inputPath}`);
      }
    }
    throw new AppError('PATH_OUT_OF_SCOPE', `${decision.reason}：${inputPath}`);
  }

  /**
   * D123: the task's write-domain refusal for an already-resolved path, or
   * null. External agents have no per-path enforcement — the permission
   * bridge uses this only to annotate its 'ask' cards.
   */
  async writeDomainDenial(identity: RunIdentity, resolvedPath: string): Promise<string | null> {
    return (await this.#deps.workdirs.writeOutOfDomain?.(identity, resolvedPath)) ?? null;
  }

  /**
   * D123 §5 / D140-1: the WRITE_CLAIMED reason when another task claimed this
   * resolved path. Claims reach every task on an overlapping root — parallel
   * write tasks of one workdir may belong to different conversations — while
   * claims held by the writing task itself (subagents included) never block
   * it. The path match stays anchored to the claiming task's root.
   *
   * D154 补充 2: on a trusted home, only `cwd:'home'` WRITE tasks take part
   * in claims. A turn / read-only task / other-cwd run (and a `writes:false`
   * home task) is a trust-added writer: it holds no home lease and does not
   * participate in claims — last-writer-wins (docs 67 §6.3). Home write tasks
   * still enforce WRITE_CLAIMED among themselves.
   */
  async writeClaimDenial(
    identity: RunIdentity,
    resolvedPath: string,
    trustedHome = false,
  ): Promise<string | null> {
    const claims = this.#deps.claims;
    if (claims === undefined) return null;
    const task = (await this.#deps.workdirs.owningTask?.(identity)) ?? null;
    if (task === null) return null;
    if (trustedHome && task.taskWrites !== true) return null;
    return claims.denial(task.id, resolvedPath, task.taskCwd);
  }

  /**
   * D140-1 auto-claim: registers `resolvedPath` on the writing task's claim
   * after a successful gateway-mediated write (write / edit / mkdir /
   * generated artifacts). First writer wins — another task writing the same
   * path afterwards gets WRITE_CLAIMED. Read-only runs, turns and writes
   * outside the task's root never register; bash / browser downloads /
   * external-agent writes do not pass through here (known limitation, task
   * detail and docs say so). Capped at TASK_AUTO_CLAIM_MAX paths per task.
   */
  async noteFileWritten(identity: RunIdentity, resolvedPath: string): Promise<void> {
    const claims = this.#deps.claims;
    if (claims === undefined) return;
    const task = (await this.#deps.workdirs.owningTask?.(identity)) ?? null;
    if (task === null || task.taskWrites !== true || typeof task.taskCwd !== 'string') return;
    const relative = path.relative(task.taskCwd, resolvedPath).replaceAll('\\', '/');
    if (relative.length === 0 || relative.startsWith('../')) return;
    const outcome = claims.autoClaim({
      taskId: task.id,
      botId: task.botId ?? '',
      conversationId: task.conversationId ?? '',
      title: task.taskTitle ?? '',
      root: task.taskCwd,
      path: relative,
    });
    if (outcome === 'capped' && claims.consumeCapNotice(task.id)) {
      this.#deps.logger.warn(
        { taskId: task.id, max: TASK_AUTO_CLAIM_MAX },
        'task auto-claim cap reached; further paths are not claimed',
      );
    }
  }

  /**
   * Download directory of a read-only run's browser page (D75): a host-owned   * directory in the app cache — outside every workspace and never readable
   * by the model (the data home is off limits) — instead of the workspace's
   * `downloads/`, which a page click would otherwise write to behind the
   * gateway's back. The page is shared per bot + conversation; every browser
   * tool call re-sends its own run's directory before acting.
   */
  readOnlyDownloadsDir(identity: RunIdentity): string {
    return path.join(
      this.#deps.paths.cacheDir,
      'readonly-downloads',
      identity.botId ?? '_',
      identity.conversationId ?? '_',
    );
  }

  async checkPath(
    identity: RunIdentity,
    inputPath: string,
    mode: 'read' | 'write',
  ): Promise<PathDecision> {
    const workspace = this.workspacePath(identity);
    if (workspace === null) {
      return {
        kind: 'forbidden',
        resolvedPath: inputPath,
        reason: '当前执行没有可访问的 workspace',
      };
    }
    const paths = this.#deps.paths;
    const expanded = expandTilde(inputPath);
    // D154 §6.1: relative paths and command cwd follow the task's cwd. Order:
    // a worktree task's own tree (D140-4) → the task's resolved `task_cwd`
    // (workdir / home / workspace) → the bound workdir → the workspace (turn).
    // `owningTask` is absent on older harness stubs; guard at runtime.
    const taskWorktreePath = (await this.#deps.workdirs.taskWorktreePath?.(identity)) ?? null;
    const owningTaskCwd =
      taskWorktreePath === null && typeof this.#deps.workdirs.owningTask === 'function'
        ? ((await this.#deps.workdirs.owningTask(identity))?.taskCwd ?? null)
        : null;
    const base =
      taskWorktreePath ??
      owningTaskCwd ??
      (await this.#deps.workdirs.boundWorkdir(identity.conversationId, identity.botId))?.path ??
      workspace;
    const absolute = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(base, expanded);

    const norm = (p: string) => normalizeForCompare(p, this.#platform);
    // D154 §5.3: lexical Bot Home guard BEFORE realpath. When the home itself
    // is a symlink to wiki/ / another bot's home / outside the data home, the
    // lexical path still names the home, so the guard fires instead of letting
    // the resolved target take another branch. Only paths lexically inside
    // this identity's home run the guard — never unrelated paths.
    const botId = identity.botId;
    const homePath = botId === null ? null : botHomePath(paths, botId);
    // D154 补充 2: the guard result's `exists` decides whether a trusted write
    // must create the home first (0700 + parent-chain guard via `ensure`).
    let botHomeExists: boolean | null = null;
    if (botId !== null && homePath !== null && isInsidePath(norm(absolute), norm(homePath))) {
      const botHome = this.#deps.botHome;
      if (botHome === undefined) {
        return {
          kind: 'forbidden',
          resolvedPath: absolute,
          reason: BOT_HOME_INVALID_TEXT,
          botHomeInvalid: true,
        };
      }
      try {
        botHomeExists = botHome.assertPath(botId).exists;
      } catch (error) {
        return {
          kind: 'forbidden',
          resolvedPath: absolute,
          reason: error instanceof AppError ? error.message : BOT_HOME_INVALID_TEXT,
          botHomeInvalid: true,
        };
      }
    }
    const resolved = resolveStandingPath(absolute);

    const resolvedNorm = norm(resolved);
    const workspaceNorm = norm(workspace);

    // D154 补充 2: the home trust verdict. The lexical path must be inside the
    // home and the RESOLVED path must be inside it too: a symlink inside the
    // home pointing outside resolves elsewhere and keeps the ordinary
    // run-level rules (never a trust bypass). An ABSENT home is the one
    // exception (there is no link inside it yet): a trusted write enters the
    // home branch and `ensure` performs the parent-chain guard / 0700 create.
    // On non-Windows the resolved comparison is byte-exact (case-sensitive
    // APFS can hold a sibling like `bots/ABC/home` next to `bots/abc/home`; it
    // must not inherit trust). The settings getter is only read when the path
    // is lexically in the home — `checkPath` is hot and unrelated paths must
    // not pay for it.
    const resolvedInHome =
      homePath !== null &&
      (this.#platform === 'win32'
        ? isInsidePath(resolvedNorm, norm(homePath))
        : isInsidePath(resolved, homePath));
    const trustedHome =
      botId !== null &&
      homePath !== null &&
      isInsidePath(norm(absolute), norm(homePath)) &&
      (resolvedInHome || botHomeExists === false) &&
      (await this.botHomeTrusted());

    // 0a. D152 SSH fence: for a bot whose effective plugin set includes
    //     `io.kepcup/ssh-ops`, `~/.ssh` is a hard, non-grantable denial —
    //     checked before the workspace / data-home / grant branches so no
    //     approval, grant or workspace layout can reopen it.
    if (
      this.#deps.sshFence !== undefined &&
      sshFencePathVerdict(resolved, this.homeDir()) &&
      (await this.#sshFenceActive(identity)) === true
    ) {
      await this.audit(identity, 'ssh_fence_denied', {
        program: 'path',
        reason: '~/.ssh',
        mode,
        path: resolved,
      });
      return {
        kind: 'forbidden',
        resolvedPath: resolved,
        reason:
          'SSH 运维围栏：员工不能访问 ~/.ssh（SSH 密钥目录；启用 SSH 运维时硬拒绝，不可授权）',
        sshFence: true,
      };
    }

    // 0. Read-only runs never write, wherever the path is (D75). D123: a write
    //    task may only write inside its declared domain — checked before any
    //    workspace / workdir / grant allowance, fail-closed. D154 补充 2: the
    //    trusted home is the one exception — every run (turn, read-only task,
    //    workdir / workspace task, subagent) may write its own home. The
    //    write-claim check still runs: parallel tasks keep WRITE_CLAIMED.
    if (mode === 'write') {
      const denial = trustedHome ? null : await this.writeDenial(identity);
      if (denial !== null) {
        // D154 §12-3: a turn / read-only task writing the Bot Home surfaces
        // BOT_HOME_READ_ONLY (the home semantics must not be swallowed by the
        // generic RUN_READ_ONLY flag); the reason keeps the read-only text.
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason: denial,
          readOnlyRun: true,
          ...(homePath !== null && isInsidePath(resolvedNorm, norm(homePath))
            ? { botHomeReadOnly: true as const }
            : {}),
        };
      }
      const outOfDomain = trustedHome
        ? null
        : ((await this.#deps.workdirs.writeOutOfDomain?.(identity, resolved)) ?? null);
      if (outOfDomain !== null) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason: outOfDomain,
          outOfDomain: true,
        };
      }
      const claimed = await this.writeClaimDenial(identity, resolved, trustedHome);
      if (claimed !== null) {
        return { kind: 'forbidden', resolvedPath: resolved, reason: claimed, claimed: true };
      }
    }

    // 1. The current workspace (read and write). Hard links with entries
    //    outside the workspace are rejected here: their realpath stays inside
    //    the workspace, so the symlink resolution above cannot catch them.
    if (isInsidePath(resolvedNorm, workspaceNorm)) {
      if (hasExternalHardlink(resolved, workspace)) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason: '目标文件存在 workspace 之外的硬链接',
        };
      }
      if (mode === 'write' && isGitControlPath(resolvedNorm)) {
        return await this.#gitControlDecision(identity, resolved);
      }
      return { kind: 'allowed', resolvedPath: resolved };
    }

    // 1a. D154: this bot's home. Reads are open (the protect rules still
    //     apply); writes only for a cwd:'home' write task and its subagents
    //     (homeWriteDenial). Other bots' homes never reach this branch — the
    //     path is not this identity's home, so it falls into the data-directory
    //     red line below.
    if (
      botId !== null &&
      homePath !== null &&
      (isInsidePath(resolvedNorm, norm(homePath)) || trustedHome)
    ) {
      // D154 补充 2: with the home trusted, every run may read and write the
      // whole home — the sensitive-name protect rules, `homeWriteDenial` and
      // the git-control approval are skipped. The external-hard-link refusal
      // stays (other boundaries are unchanged). A trusted WRITE to a missing
      // home creates it through `ensure` first (0700 + parent-chain guard);
      // reads never create. A guard failure keeps `BOT_HOME_INVALID`.
      if (trustedHome) {
        if (botHomeExists === false) {
          // The home is absent. A read never creates anything: with intact
          // parents (resolved inside the home) it is simply allowed; an
          // unsafe parent chain (resolved elsewhere) is BOT_HOME_INVALID.
          // A write runs `ensure`, whose parent-chain guard rejects symlinks
          // / non-directories and creates the home 0700.
          if (mode !== 'write') {
            if (!resolvedInHome) {
              return {
                kind: 'forbidden',
                resolvedPath: resolved,
                reason: BOT_HOME_INVALID_TEXT,
                botHomeInvalid: true,
              };
            }
          } else {
            try {
              this.#deps.botHome?.ensure(botId!);
              botHomeExists = true;
            } catch (error) {
              return {
                kind: 'forbidden',
                resolvedPath: resolved,
                reason: error instanceof AppError ? error.message : BOT_HOME_INVALID_TEXT,
                botHomeInvalid: true,
              };
            }
            if (!isInsidePath(resolved, homePath)) {
              return {
                kind: 'forbidden',
                resolvedPath: resolved,
                reason: BOT_HOME_INVALID_TEXT,
                botHomeInvalid: true,
              };
            }
          }
        }
        if (hasExternalHardlink(resolved, homePath)) {
          return {
            kind: 'forbidden',
            resolvedPath: resolved,
            reason: '目标文件存在员工文件夹之外的硬链接',
          };
        }
        return { kind: 'allowed', resolvedPath: resolved };
      }
      // The workdir template allowance does not apply to a home: re-testing in
      // write mode catches `.env.example` & co. (the read pass re-opens them).
      if (
        matchProtectRule(BOT_HOME_PROTECT_RULES, homePath, resolved, mode) ||
        matchProtectRule(BOT_HOME_PROTECT_RULES, homePath, resolved, 'write')
      ) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason:
            mode === 'read'
              ? '员工文件夹的敏感文件名保护禁止读取（凭据只放设置与 keystore）'
              : '员工文件夹的敏感文件名保护禁止写入（凭据只放设置与 keystore）',
        };
      }
      if (mode === 'read') {
        if (hasExternalHardlink(resolved, homePath)) {
          return {
            kind: 'forbidden',
            resolvedPath: resolved,
            reason: '目标文件存在员工文件夹之外的硬链接',
          };
        }
        return { kind: 'allowed', resolvedPath: resolved };
      }
      const homeDenial = await this.homeWriteDenial(identity, resolved);
      if (homeDenial !== null) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason: homeDenial,
          botHomeReadOnly: true,
        };
      }
      if (hasExternalHardlink(resolved, homePath)) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason: '目标文件存在员工文件夹之外的硬链接',
        };
      }
      if (isGitControlPath(resolvedNorm)) {
        return await this.#gitControlDecision(identity, resolved);
      }
      return { kind: 'allowed', resolvedPath: resolved };
    }

    // 1b. D140-4: the task's isolated worktree (a sibling of the workdir).
    //     Reads follow the workdir's protect rules anchored at the tree root;
    //     writes need the task's own lease on the tree root. The workdir's
    //     step below never sees the tree, so this branch is the only door.
    const taskWorktree = (await this.#deps.workdirs.taskWorktree?.(identity)) ?? null;
    if (taskWorktree !== null && isInsidePath(resolvedNorm, norm(taskWorktree.path))) {
      // The data home is the red line in every branch: a tree that somehow
      // lives inside it (a bound workdir cannot, but fail closed anyway) must
      // not re-open it just because this branch precedes step 2.
      if (isInsidePath(resolvedNorm, norm(paths.home))) {
        return { kind: 'forbidden', resolvedPath: resolved, reason: '应用数据目录不可访问' };
      }
      const bound = await this.#deps.workdirs.boundWorkdir(identity.conversationId, identity.botId);
      if (
        bound !== null &&
        this.#deps.workdirs.matchesProtectRule(bound, resolved, mode, taskWorktree.path)
      ) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason:
            mode === 'read'
              ? '被工作目录保护规则禁止读取（可在目录设置中调整）'
              : '被工作目录保护规则禁止写入（可在目录设置中调整）',
        };
      }
      if (mode === 'read') return { kind: 'allowed', resolvedPath: resolved };
      if (this.#deps.workdirs.holdsLease(identity, taskWorktree.path)) {
        // A hard link whose other entries live outside the tree would mutate
        // an external file through the tree lease (same hazard as the workdir
        // branch; realpaths stay inside, so only the link count can see it).
        if (mode === 'write' && hasExternalHardlink(resolved, taskWorktree.path)) {
          return {
            kind: 'forbidden',
            resolvedPath: resolved,
            reason: '目标文件存在隔离目录之外的硬链接',
          };
        }
        if (isGitControlPath(resolvedNorm))
          return await this.#gitControlDecision(identity, resolved);
        return { kind: 'allowed', resolvedPath: resolved };
      }
      return {
        kind: 'needs_lease',
        resolvedPath: resolved,
        reason: '隔离目录写入需要先取得写入租约',
      };
    }

    // 1c. D140-4: the `.worktree/` home next to any bound workdir is
    //     KepCup-internal. Another task's tree may hold `.worktreeinclude`
    //     copies of the very files the protect rules deny, so no identity
    //     reaches it by path — a worktree task's own tree returned above.
    const bindings = await this.#boundWorkdirs(identity.conversationId, identity.botId);
    for (const binding of bindings) {
      const home = worktreeDirFor(binding.workdir.path);
      if (isInsidePath(resolvedNorm, norm(home))) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason: '隔离目录属于其他任务，不可访问',
        };
      }
    }

    // 2. The data directory: everything except the current workspace (above)
    //    and this bot's skill directories (below). Never grantable — checked
    //    before grants on purpose.
    const skillDirs =
      identity.botId !== null ? await this.#skillDirs(identity.botId, identity.conversationId) : [];
    for (const dir of skillDirs) {
      if (isInsidePath(resolvedNorm, norm(dir))) {
        if (mode === 'read') return { kind: 'allowed', resolvedPath: resolved };
        // 技能目录只读（docs/dev/phases/P08-skills.md 范围）；数据目录不可授权，
        // 写入直接拒绝而不是发起审批。
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason: '技能目录只读，不能写入',
        };
      }
    }
    if (isInsidePath(resolvedNorm, norm(paths.home))) {
      return { kind: 'forbidden', resolvedPath: resolved, reason: '应用数据目录不可访问' };
    }

    // 3. Every bound workdir (多工作目录): reads follow that workdir's own
    //    protect rules; writes require this run to hold the write lease of
    //    that specific workdir (P04). Nested bindings match the innermost
    //    (longest) directory.
    const workdirCandidates = bindings
      .map((binding) => binding.workdir)
      .filter((candidate) => isInsidePath(resolvedNorm, norm(candidate.path)))
      .sort((a, b) => b.path.length - a.path.length);
    const workdir = workdirCandidates[0] ?? null;
    if (workdir !== null) {
      // D140-4: a worktree task never writes any bound workdir directly — its
      // changes live in the tree and come back through the「应用到工作目录」
      // card. The tree's lease is keyed on the tree, so the automatic
      // needs_lease path below could otherwise release it and take the
      // workdir lease (one lease per run), letting a second task into the tree.
      if (mode === 'write' && ((await this.#deps.workdirs.isWorktreeTask?.(identity)) ?? false)) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason:
            'worktree 任务不能直接写入绑定的工作目录：改动请写在隔离目录，任务结束后应用到工作目录',
        };
      }
      if (this.#deps.workdirs.matchesProtectRule(workdir, resolved, mode)) {
        return {
          kind: 'forbidden',
          resolvedPath: resolved,
          reason:
            mode === 'read'
              ? '被工作目录保护规则禁止读取（可在目录设置中调整）'
              : '被工作目录保护规则禁止写入（可在目录设置中调整）',
        };
      }
      if (mode === 'read') return { kind: 'allowed', resolvedPath: resolved };
      if (this.#deps.workdirs.holdsLease(identity, workdir.path)) {
        // D123: a domain-scoped write must not reach an inode outside the
        // domain through a hard link (realpath stays inside, so step 3 alone
        // would allow it — same reason as the workspace check in step 1).
        if (
          mode === 'write' &&
          (await this.#deps.workdirs.writeDomain?.(identity)) != null &&
          hasExternalHardlink(resolved, workdir.path)
        ) {
          return {
            kind: 'forbidden',
            resolvedPath: resolved,
            reason: '目标文件存在工作目录写域之外的硬链接',
          };
        }
        // Lease first (a grant never replaces it), then the git control files.
        if (isGitControlPath(resolvedNorm))
          return await this.#gitControlDecision(identity, resolved);
        return { kind: 'allowed', resolvedPath: resolved };
      }
      return {
        kind: 'needs_lease',
        resolvedPath: resolved,
        reason: 'workdir 写入需要先取得写入租约',
      };
    }

    // 4. An active grant of this bot in this conversation.
    const grant = await this.#deps.grants.hasEffectiveGrant(
      identity,
      resolved,
      mode,
      (grantPath, candidate) => isInsidePath(norm(candidate), norm(grantPath)),
    );
    if (grant !== null) {
      this.#deps.approvals.noteGrantUsed(grant.id, identity);
      // D75：「仅这一次」随使用它的这次工具调用结束而失效。
      await this.#deps.grants.noteOnceUse(grant);
      return { kind: 'allowed', resolvedPath: resolved };
    }

    // 5. Sensitive locations: grantable, but the card warns prominently.
    for (const sensitive of this.#sensitive) {
      if (isInsidePath(resolvedNorm, norm(sensitive))) {
        return {
          kind: 'needs_grant',
          resolvedPath: resolved,
          reason: '敏感位置需要授权',
          sensitive: true,
        };
      }
    }

    // 6. System and toolchain directories: read-only without a grant.
    for (const root of this.#readOnlyRoots) {
      if (isInsidePath(resolvedNorm, norm(root))) {
        if (mode === 'read') return { kind: 'allowed', resolvedPath: resolved };
        return {
          kind: 'needs_grant',
          resolvedPath: resolved,
          reason: '系统目录与工具链目录默认只读，写入需要授权',
          sensitive: false,
        };
      }
    }

    // 7. Everything else: outside the default range. Reads are allowed — a
    //    coding agent needs to inspect the machine (other checkouts, home
    //    files, mounted drives); sensitive locations above and the app data
    //    directory still stand in the way. Writes remain grantable.
    if (mode === 'read') return { kind: 'allowed', resolvedPath: resolved };
    return {
      kind: 'needs_grant',
      resolvedPath: resolved,
      reason: '位于当前 workspace 与系统目录之外',
      sensitive: false,
    };
  }

  /**
   * A write to a repository control file (`isGitControlPath`) inside the
   * workspace / the leased workdir: allowed only under a write grant the user
   * gave for it (or a parent), else a sensitive access card.
   */
  async #gitControlDecision(identity: RunIdentity, resolved: string): Promise<PathDecision> {
    const norm = (p: string) => normalizeForCompare(p, this.#platform);
    const grant = await this.#deps.grants.hasEffectiveGrant(
      identity,
      resolved,
      'write',
      (grantPath, candidate) => isInsidePath(norm(candidate), norm(grantPath)),
    );
    if (grant !== null) {
      this.#deps.approvals.noteGrantUsed(grant.id, identity);
      await this.#deps.grants.noteOnceUse(grant);
      return { kind: 'allowed', resolvedPath: resolved };
    }
    return {
      kind: 'needs_grant',
      resolvedPath: resolved,
      reason: '写入仓库的 git 配置或 hooks（git 会按它执行程序）需要授权',
      sensitive: true,
    };
  }

  /**
   * Write check for a copy the host itself makes into a fixed directory of
   * the identity's workspace (`get_attachment` → `.attachments/`): the bytes
   * and the file name come from the host, not the model, so the D75 read-only
   * rule does not apply — a read-only run must still be able to read a PDF or
   * image attachment by id. The exemption is confined: the resolved target
   * must stay inside `<workspace>/<hostDir>/` (a symlinked `hostDir` or file
   * resolving elsewhere is refused) and must not be a hard link with entries
   * outside the workspace. Runs that may write get the ordinary write check.
   */
  async checkHostCopyPath(
    identity: RunIdentity,
    inputPath: string,
    hostDir: string,
  ): Promise<PathDecision> {
    const decision = await this.checkPath(identity, inputPath, 'write');
    // Only the D75 read-only rule is exempt: a declared write domain and a
    // peer claim still apply to host-made copies (D123 §3.6 / §5).
    if (decision.kind !== 'forbidden' || decision.readOnlyRun !== true) {
      return decision;
    }
    const workspace = this.workspacePath(identity);
    if (workspace === null) return decision;
    const norm = (p: string) => normalizeForCompare(p, this.#platform);
    const dir = path.join(workspace, hostDir);
    if (
      norm(decision.resolvedPath) !== norm(dir) &&
      isInsidePath(norm(decision.resolvedPath), norm(dir)) &&
      !hasExternalHardlink(decision.resolvedPath, workspace)
    ) {
      return { kind: 'allowed', resolvedPath: decision.resolvedPath };
    }
    return {
      ...decision,
      kind: 'forbidden',
      reason: `${decision.reason}（宿主只能把文件复制到 workspace 的 ${hostDir} 目录）`,
    };
  }

  /**
   * Gateway verdict as a path the caller may touch: allowed paths pass
   * through, grantable paths raise an access approval (blocking until the
   * user decides), forbidden paths throw PATH_OUT_OF_SCOPE (RUN_READ_ONLY for
   * writes of a read-only run). Denials surface as APPROVAL_DENIED so the bot
   * can adjust.
   *
   * Single-path wrapper around `ensurePathAccessBatch` (D140 §3.5): the
   * semantics are the historical ones.
   *
   * A「仅这一次」grant created here is consumed by the current tool call
   * (D75); `preauthorize` (request_access) leaves it for the next tool call
   * that uses it instead — still bounded by GRANT_ABSOLUTE_TTL_MS.
   */
  async ensurePathAccess(
    identity: RunIdentity,
    inputPath: string,
    mode: 'read' | 'write',
    reason: string,
    options: { signal?: AbortSignal; preauthorize?: boolean } = {},
  ): Promise<string> {
    const outcome = await this.ensurePathAccessBatch(
      identity,
      [{ path: inputPath, mode, reason }],
      options,
    );
    if (outcome.resolved.length > 0) return outcome.resolved[0]!;
    const first = outcome.denied[0]!;
    throw new AppError('APPROVAL_DENIED', first.reason, {
      expired: first.expired,
      approvalId: outcome.approvalId,
    });
  }

  /**
   * Batch variant of `ensurePathAccess` (D140 §3.5): every grantable item of
   * one command shares **one** access card — `paths` lists each
   * `{path, access}` pair and one decision grants them all with the same
   * duration. `forbidden` items keep the per-item semantics (throw —
   * RUN_READ_ONLY / WRITE_OUT_OF_DOMAIN / WRITE_CLAIMED / PATH_OUT_OF_SCOPE)
   * and `needs_lease` items still take the write lease one by one (never a
   * card). Resolved paths come back as they may now be touched; a refused or
   * cancelled card denies every requested path (its `reason` is the
   * APPROVAL_DENIED message naming the path), so the tool can tell the model
   * per path.
   */
  async ensurePathAccessBatch(
    identity: RunIdentity,
    items: Array<{ path: string; mode: 'read' | 'write'; reason: string }>,
    options: { signal?: AbortSignal; preauthorize?: boolean } = {},
  ): Promise<{
    resolved: string[];
    denied: Array<{ path: string; reason: string; expired: boolean }>;
    /** The approval that decided the card (set once one was raised). */
    approvalId?: string;
    /** The duration the user picked (once / task / conversation). */
    duration?: GrantDuration;
  }> {
    const resolved: string[] = [];
    const grantable: Array<{
      resolvedPath: string;
      mode: 'read' | 'write';
      sensitive: boolean;
    }> = [];
    const reasons: string[] = [];
    for (const item of items) {
      const decision = await this.checkPath(identity, item.path, item.mode);
      if (decision.kind === 'allowed') {
        resolved.push(decision.resolvedPath);
        continue;
      }
      if (decision.kind === 'forbidden') {
        // D152: the SSH fence is a hard, non-grantable denial with its own code
        // (never PATH_OUT_OF_SCOPE, so the model does not try request_access).
        if (decision.sshFence === true) throw new AppError('SSH_FENCE', decision.reason);
        // D154: the home verdicts keep their own codes (never grantable); they
        // win over the generic run-level / domain / claim flags.
        if (decision.botHomeInvalid === true) {
          throw new AppError('BOT_HOME_INVALID', `${decision.reason}：${item.path}`);
        }
        if (decision.botHomeReadOnly === true) {
          throw new AppError('BOT_HOME_READ_ONLY', `${decision.reason}：${item.path}`);
        }
        throw new AppError(
          decision.claimed === true
            ? 'WRITE_CLAIMED'
            : decision.outOfDomain === true
              ? 'WRITE_OUT_OF_DOMAIN'
              : decision.readOnlyRun === true
                ? 'RUN_READ_ONLY'
                : 'PATH_OUT_OF_SCOPE',
          `${decision.reason}：${item.path}`,
        );
      }
      // Workdir writes go through the write lease, not an access approval
      // (docs/design/08-workdir.md "并发：写入租约") — acquire, then re-check.
      if (decision.kind === 'needs_lease') {
        await this.#deps.workdirs.ensureWriteLease(identity, decision.resolvedPath, {
          signal: options.signal,
          reason: item.reason,
        });
        const after = await this.checkPath(identity, decision.resolvedPath, item.mode);
        if (after.kind === 'allowed') {
          resolved.push(after.resolvedPath);
          continue;
        }
        throw new AppError('PATH_OUT_OF_SCOPE', `写入仍被拒绝：${item.path}`);
      }
      // D75 §2.1 / §7.3 (审查 M4): a supervisor turn never waits for an access
      // approval — that would hold the (bot, conversation) mailbox until the
      // user decides. It fails fast; reading outside the authorized range is a
      // task's work (request_access inside the task).
      if (identity.loopType === 'turn') {
        throw new AppError(
          'PATH_OUT_OF_SCOPE',
          `${decision.reason}：${item.path}。对话轮不申请访问授权：需要读取它请用 start_task 派一个任务，在任务里读取（必要时先用 request_access 申请）。`,
        );
      }
      grantable.push({
        resolvedPath: decision.resolvedPath,
        mode: item.mode,
        sensitive: decision.sensitive,
      });
      if (!reasons.includes(item.reason)) reasons.push(item.reason);
    }
    if (grantable.length === 0) return { resolved, denied: [] };
    // BR-P03-002: a broad grant (e.g. the user home) would silently cover
    // sensitive locations downstream, so the card must warn whenever a
    // requested path is or covers one — the user approves them knowingly.
    const norm = (p: string) => normalizeForCompare(p, this.#platform);
    const sensitive = grantable.some(
      (item) =>
        item.sensitive ||
        this.#sensitive.some((dir) => isInsidePath(norm(dir), norm(item.resolvedPath))),
    );
    const outcome = await this.#deps.approvals.request(
      identity,
      'access',
      {
        paths: grantable.map((item) => ({ path: item.resolvedPath, access: item.mode })),
        reason: reasons.join('；'),
        sensitive,
        durations: ['once', 'task', 'conversation'],
      },
      { ...(options.signal !== undefined ? { signal: options.signal } : {}) },
    );
    if (outcome.decision !== 'approved') {
      const expired = outcome.expired === true;
      const denial = expired
        ? `等待用户授权超时（${Math.round(APPROVAL_TTL_MS / 60_000)} 分钟），无法访问该路径；任务未被阻塞，请调整做法或稍后重试`
        : '用户拒绝或审批已取消，无法访问该路径';
      return {
        resolved,
        denied: grantable.map((item) => ({
          path: item.resolvedPath,
          reason: `${denial}：${item.resolvedPath}`,
          expired,
        })),
        approvalId: outcome.approval.id,
      };
    }
    // decide() confines access cards to once | task | conversation.
    const picked = outcome.approval.decision?.duration;
    const duration: GrantDuration =
      picked === 'conversation' || picked === 'task' ? picked : 'once';
    for (const item of grantable) {
      const grant = await this.#deps.grants.create({
        botId: identity.botId ?? '',
        conversationId: identity.conversationId ?? '',
        path: item.resolvedPath,
        access: item.mode,
        duration,
        runId: identity.runId,
        approvalId: outcome.approval.id,
      });
      this.#deps.logger.info(
        { grantId: grant.id, path: item.resolvedPath, duration },
        'grant created',
      );
      if (options.preauthorize !== true) await this.#deps.grants.noteOnceUse(grant);
    }
    const conversationId = identity.conversationId ?? '';
    this.#deps.approvals.publishEvent('grant.changed', {
      conversationId,
      grants: await this.#deps.grants.listActive(conversationId),
    });
    return {
      resolved: [...resolved, ...grantable.map((item) => item.resolvedPath)],
      denied: [],
      approvalId: outcome.approval.id,
      duration,
    };
  }

  /**
   * D73 P2：目录应用工具成功返回内容 → 置位 / 续期该 (Bot, 对话) 的污点。自定义 MCP 工具不是
   * 来源（见 `apps/taint.ts`）。
   */
  async markAppTaint(identity: RunIdentity): Promise<void> {
    if (identity.botId === null || identity.conversationId === null) return;
    await this.#deps.taint?.mark(identity.botId, identity.conversationId);
  }

  /** 此刻生效的污点状态（开关关闭 / 未污点 / 未接入 = null）。 */
  async taintOf(identity: RunIdentity): Promise<TaintState | null> {
    return (await this.#deps.taint?.guard(identity.botId, identity.conversationId)) ?? null;
  }

  /** 该身份所在对话是否运行在完全控制（bypass）档（继承后的生效档）。 */
  async #bypassMode(identity: RunIdentity): Promise<boolean> {
    return (
      (await this.#deps.permissionMode?.isBypass(identity.conversationId, {
        runId: identity.runId,
        botId: identity.botId,
      })) === true
    );
  }

  /**
   * D73 P2 外发闸门：污点期间，外发通道（`web_fetch` / `web_search` / 浏览器 / 沙箱 bash /
   * 非只读工具……）在执行前调用它。没有污点（或开关关闭）→ 返回 null，调用方照原规则继续。
   * 有污点时先看对话级放行（用户在 `egress` 卡上选过「本对话内一直允许」或 bash 的
   * 「本对话内相同命令」，且仍处批准时的污点窗口内）→ 命中则直接放行。
   * 否则弹 `egress` 卡（外发内容全文；payload 带时长选项：bash 三档、其余两档——选中的时长
   * 在批准后由这里写入放行表；自动批准档按 D41 自动放行，审计 `egress_tainted`），拒绝抛
   * `APPROVAL_DENIED`。对话轮 / 子代理不等审批（D75：不占住 mailbox）：非完全控制档时直接失败
   * 并引导用 `start_task` 在任务里做（已有对话级放行时不受此限）。
   */
  async egressCheck(
    identity: RunIdentity,
    input: { channel: EgressChannel; target: string; summary: string },
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<{ approvedBy: 'user' | 'auto' | 'bypass' | 'decision' } | null> {
    const taint = await this.taintOf(identity);
    if (taint === null) return null;
    const conversationId = identity.conversationId;
    if (
      conversationId !== null &&
      ((await this.#deps.taint?.egressAllowed(conversationId, input.channel, input.target)) ??
        false)
    ) {
      return { approvedBy: 'user' };
    }
    const bypassOn = await this.#bypassMode(identity);
    if ((identity.loopType === 'turn' || identity.loopType === 'subagent') && !bypassOn) {
      throw new AppError(
        'RUN_READ_ONLY',
        '本对话读取过连接应用的数据，外发通道（联网、浏览器、写入类工具等）需要用户逐次确认；对话轮不等待确认，这次调用在对话轮里不会成功，不要重试——请用 start_task 派一个任务，在任务里执行（届时会逐次向用户确认）',
      );
    }
    const redacted = this.#deps.secrets.redact(input.target);
    const target =
      redacted.length > EGRESS_TARGET_MAX_CHARS
        ? `${redacted.slice(0, EGRESS_TARGET_MAX_CHARS)}…（已截断）`
        : redacted;
    const durations: ApprovalDuration[] =
      input.channel === 'bash' ? ['once', 'command', 'conversation'] : ['once', 'conversation'];
    const outcome = await this.#deps.approvals.request(
      identity,
      'egress',
      {
        channel: input.channel,
        target,
        summary: input.summary,
        taintedSince: taint.firstAt,
        durations,
      },
      { ...(options.signal !== undefined ? { signal: options.signal } : {}) },
    );
    if (outcome.decision !== 'approved') {
      throw new AppError('APPROVAL_DENIED', '用户拒绝或取消了该外发操作');
    }
    // 用户选了更长时长 → 写对话级放行（有效期不超过批准时刻的污点窗口）。无人值守自动
    // 批准没有用户时长（decision 为 null），不写。
    const duration = outcome.approval.decision?.duration;
    if (conversationId !== null && duration === 'conversation') {
      await this.#deps.taint?.allowEgress(conversationId, 'all', taint.expiresAt);
    } else if (conversationId !== null && duration === 'command' && input.channel === 'bash') {
      await this.#deps.taint?.allowEgress(
        conversationId,
        { command: input.target },
        taint.expiresAt,
      );
    }
    return {
      approvedBy:
        outcome.approval.autoApproved === true
          ? outcome.approval.decision?.via === 'bypass'
            ? 'bypass'
            : outcome.approval.decision?.via === 'decision'
              ? 'decision'
              : 'auto'
          : 'user',
    };
  }

  /**
   * D140-3 `request_network`：污点期断网后申请放开外网（`tools/index.ts` 的同名工具是
   * 唯一调用方）。无污点，或已有放行（`all` / `task:<runId>` / `once:<runId>`，且放行的
   * 主机覆盖本次申请的主机）→ `already`，不弹卡。否则弹**一张** `egress` 卡（channel
   * `network`、时长 once / task / conversation），批准按所选时长写放行行（有效期夹紧在
   * 批准时刻的污点窗口内；`mark()` 仍会清空），拒绝抛 `APPROVAL_DENIED`。对话轮 / 子
   * 代理 / 只读 run 不等待审批（`RUN_READ_ONLY`，与 `egressCheck` 现状一致）。无人值守
   * 按现状 `egress` 语义自动批准：没有用户时长，按 `once` 写入（只放开一条命令），审计
   * 走 `egress_tainted`（`approval_auto` 路径已带 channel `network`）。
   */
  async requestNetworkAccess(
    identity: RunIdentity,
    input: { hosts?: string[] | undefined; reason: string },
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<{
    already: boolean;
    duration: ApprovalDuration | null;
    hosts: string[];
    autoApproved: boolean;
  }> {
    const taint = await this.taintOf(identity);
    const taintService = this.#deps.taint;
    if (taint === null || taintService === undefined) {
      return { already: true, duration: null, hosts: [], autoApproved: false };
    }
    const hosts = normalizeNetworkHosts(input.hosts);
    const existing = await taintService.networkAllowed(identity);
    if (existing !== null) {
      const covered =
        existing.hosts === undefined || hosts.every((host) => existing.hosts!.includes(host));
      if (covered) {
        return {
          already: true,
          duration: null,
          hosts: existing.hosts ?? [],
          autoApproved: false,
        };
      }
    }
    // D75：对话轮 / 子代理不占住 mailbox 等卡；只读 run（对话轮、writes:false 任务、
    // 只读子代理）不放开外网——需要联网由对话轮派一个写任务。对话轮 / 子代理的专用
    // 拒绝放在只读分支**之前**（`writeDenial` 对轮恒非空，后置会让轮拿到带 ask_user
    // 指引的通用只读文案；与 `egressCheck` 的轮 / 子代理分支同序）。
    const readOnlyReason = await this.writeDenial(identity);
    const bypassOn = await this.#bypassMode(identity);
    if ((identity.loopType === 'turn' || identity.loopType === 'subagent') && !bypassOn) {
      throw new AppError(
        'RUN_READ_ONLY',
        '本对话读取过连接应用的数据，沙箱命令的外部网络已被切断；对话轮不等待网络授权确认，请用 start_task 派一个任务，在任务里调用 request_network 申请',
      );
    }
    if (readOnlyReason !== null) {
      throw new AppError(
        'RUN_READ_ONLY',
        `${readOnlyReason}。只读执行不能申请网络授权：需要联网请用 ask_user 说明缘由，由对话轮派一个写任务，在任务里调用 request_network`,
      );
    }
    const joined =
      hosts.length > 0
        ? hosts.map((host) => this.#deps.secrets.redact(host)).join('、')
        : '任意外部主机';
    const target =
      joined.length > EGRESS_TARGET_MAX_CHARS
        ? `${joined.slice(0, EGRESS_TARGET_MAX_CHARS)}…（已截断）`
        : joined;
    const outcome = await this.#deps.approvals.request(
      identity,
      'egress',
      {
        channel: 'network',
        target,
        summary:
          input.reason.length > 0
            ? `网络授权：${input.reason}`
            : '网络授权申请（污点期外网已被切断）',
        taintedSince: taint.firstAt,
        durations: ['once', 'task', 'conversation'],
      },
      { ...(options.signal !== undefined ? { signal: options.signal } : {}) },
    );
    if (outcome.decision !== 'approved') {
      throw approvalNotApprovedError(outcome, '用户拒绝或取消了网络授权请求');
    }
    // decide() 把不在卡片时长里的选择降级为 once；无人值守自动批准没有用户时长
    // （decision 为 null），同样按 once 写——只放开一条命令。
    const picked = outcome.approval.decision?.duration;
    const duration: ApprovalDuration =
      picked === 'task' || picked === 'conversation' ? picked : 'once';
    await taintService.allowNetwork(identity, duration, hosts, taint.expiresAt);
    this.#deps.logger.info(
      {
        conversationId: identity.conversationId,
        runId: identity.runId,
        duration,
        hostCount: hosts.length,
      },
      'network allow created',
    );
    return {
      already: false,
      duration,
      hosts,
      autoApproved: outcome.approval.autoApproved === true,
    };
  }

  /**
   * Runs a command. Sandbox available: per-command policy (with the effective
   * grants) and sandboxed execution. Sandbox unavailable: confirm mode —
   * allowlisted read-only commands run directly, everything else needs a
   * `command` approval and then runs unsandboxed.
   */
  async exec(identity: RunIdentity, req: GatewayExecRequest): Promise<GatewayExecResult> {
    const workspace = this.ensureWorkspace(identity);
    // D75: a read-only run's commands get a read-only policy (sandbox) or are
    // limited to the read-only allowlist (confirm mode).
    const readOnlyReason = await this.writeDenial(identity);
    // D154 §6.1: the writing task behind this run (a task, or the task a
    // subagent belongs to). One read drives both the command cwd below and the
    // Bot Home's sandbox writability (no second lookup).
    const task =
      typeof this.#deps.workdirs.owningTask === 'function'
        ? await this.#deps.workdirs.owningTask(identity)
        : null;
    // P12 routing: a bot with an active enhanced-sandbox skill runs through
    // the enhanced backend; its probe decides availability (the default
    // backend takes over when the enhanced one reports unavailable — the
    // sandbox gate below applies to whichever backend runs).
    let backend = this.#deps.sandbox;
    // D140-4: worktree isolation is supported by srt only (Lima shares the
    // srt rule layer; the mount-based Podman/WSL backends would need the tree
    // registered as a mount). A worktree task always takes the default
    // backend instead of the enhanced one.
    const isolated = ((await this.#deps.workdirs.taskWorktree?.(identity)) ?? null) !== null;
    if (
      !isolated &&
      this.#deps.enhanced !== undefined &&
      identity.botId !== null &&
      ((await this.#deps.enhancedRouting?.requiredForBot(identity.botId)) ?? false)
    ) {
      const enhancedAvailability = await this.#deps.enhanced.probe();
      if (enhancedAvailability.available) backend = this.#deps.enhanced;
    }
    const availability = await backend.probe();
    const workdir = await this.#deps.workdirs.policyInfo(identity);
    // D123: declared write domain (null when undeclared / whole cwd).
    const writeDomain = (await this.#deps.workdirs.writeDomain?.(identity)) ?? null;
    // D154 §6.1: commands run in the task's resolved cwd (workdir / home /
    // workspace; a worktree task's `task_cwd` is already its tree root). Turns
    // and task rows without a cwd keep the historical workdir / workspace base.
    const cwd = task?.taskCwd ?? (workdir !== null ? (workdir.cwd ?? workdir.path) : workspace);
    // D152: before every branch (bypass / sandbox / confirm / allowlist) — an
    // ssh-ops bot cannot run ssh / scp / sftp / remote rsync directly, even
    // when unattended auto-approval would otherwise let it through. Runs once
    // the command cwd is known: a configured git remote name (`git push origin`)
    // is resolved against that repository's config (GitHub SSH allowed).
    await this.#enforceSshCommandFence(identity, req.command, cwd);
    // D154 §5.3: the policy's Bot Home is read-write only for a non-read-only
    // write task whose cwd is the home (subagents resolve to their task); every
    // other run sees it read-only. The policy itself skips a missing directory.
    const botId = identity.botId;
    const homePath = botId !== null ? botHomePath(this.#deps.paths, botId) : null;
    const taskCwdIsHome =
      homePath !== null &&
      task !== null &&
      typeof task.taskCwd === 'string' &&
      normalizeForCompare(canonicalPath(task.taskCwd), this.#platform) ===
        normalizeForCompare(canonicalPath(homePath), this.#platform);
    const homeWritable = taskCwdIsHome && readOnlyReason === null && task?.taskWrites === true;
    // D154 补充 2: with the home trusted the policy makes the home read-write
    // for every run (turns / read-only tasks / workdir / workspace tasks) and
    // skips its protect globs. Read once per command; absent = false.
    const homeTrusted = homePath !== null && (await this.botHomeTrusted());
    // Every run that puts the home into the sandbox policy must pass the path
    // guard first: a home replaced by a symlink (to wiki/ / another bot's home /
    // outside the data home) would otherwise be mounted as its target. A home
    // task gets BOT_HOME_INVALID; any other run (turn / workdir / workspace
    // task) keeps running with the home left under the data-directory deny —
    // fail closed, never mount the link target — and records a warning. Without
    // a BotHomeService (older harness stubs) the home is never mounted.
    let policyBotHome: { path: string; writable: boolean; trusted?: boolean } | undefined =
      homePath !== null
        ? { path: homePath, writable: homeWritable || homeTrusted, trusted: homeTrusted }
        : undefined;
    if (policyBotHome !== undefined && botId !== null) {
      if (this.#deps.botHome === undefined) {
        policyBotHome = undefined;
      } else {
        try {
          this.#deps.botHome.assertPath(botId);
        } catch (error) {
          if (taskCwdIsHome) throw error;
          this.#deps.logger.warn(
            { botId },
            'Bot home path guard failed; command policy runs without the home',
          );
          policyBotHome = undefined;
        }
      }
    }
    // P06: installed toolchains join every command — sandbox policy env and
    // confirm-mode overlay use the same childEnvFor allowlist + overlay.
    const toolchainPrefix =
      (await this.#deps.environment?.toolchainPathPrefix(this.#platform)) ?? null;
    // 插件命令环境（config.fields[].env）：Bot 启用插件声明的配置值逐命令现读现注，
    // 与 grants 同节奏——用户在设置卡改值即刻生效。值由实现侧登记进 redact 名单；
    // 装配失败不阻断命令（降级为无插件 env 继续执行）。
    // 独立快照（pluginEnv）：沙箱主路径经 buildSandboxPolicy 的 commandEnv 入参进入
    // policy.env（缓存 / PATH 等宿主变量优先、不可被插件覆盖）；policyEnv 是 confirm
    // 与 bypass 两条非沙箱路径的 overlay（其上 PATH 由 toolchain 前缀覆盖）。
    const pluginEnv: Record<string, string> = {};
    const policyEnv: Record<string, string> = {};
    try {
      Object.assign(pluginEnv, (await this.#deps.environment?.commandEnv?.(identity)) ?? {});
      Object.assign(policyEnv, pluginEnv);
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'plugin command env assembly failed; continuing without it',
      );
    }
    if (toolchainPrefix !== null) {
      policyEnv.PATH = `${toolchainPrefix}${this.#platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`;
      await this.#deps.environment?.noteToolchainUse();
    }
    // D140-3（污点 = 断网）：对话处于污点期时，沙箱命令的外网被切断（保留 localhost /
    // 开发服务器），不再逐命令弹 `egress` 卡。模型需要联网时调用 `request_network`，
    // 批准后这里按放行行放开：不限主机 → 恢复 Bot 自己的网络策略；限定主机 →
    // `allowlist`（主机白名单）。Bot 策略为 `none` 时即使批准了也不放开（用户在 Bot
    // 配置里的显式收紧不被授权卡覆盖）。已知限制：srt 的网络配置是全局单例，不同
    // 网络策略的命令不能并发（切换会先 drain 在途命令）。
    const taint = await this.taintOf(identity);
    const taintService = this.#deps.taint;
    const networkAllow =
      taint !== null && taintService !== undefined
        ? await taintService.networkAllowed(identity)
        : null;
    // 多工作目录：命令 cwd 落在哪个已绑定目录就用哪个目录的 allowedPorts（未命中
    // 则沿用主工作目录）。不在任何绑定目录内的 cwd 不因此新增权限。
    const cwdWorkdir =
      workdir?.workdirs
        ?.filter((entry) => isInsidePath(cwd, entry.path))
        .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
    const allowedPorts = cwdWorkdir?.allowedPorts ?? workdir?.allowedPorts ?? undefined;
    let effectiveNetwork: SandboxNetworkPolicy;
    if (taint === null || networkAllow !== null) {
      effectiveNetwork = {
        ...req.network,
        allowLocalhost: workdir !== null,
        allowedPorts,
      };
      if (
        networkAllow !== null &&
        networkAllow.hosts !== undefined &&
        networkAllow.hosts.length > 0 &&
        req.network.mode !== 'none'
      ) {
        effectiveNetwork = {
          mode: 'allowlist',
          allowDomains: [...networkAllow.hosts],
          allowLocalhost: workdir !== null,
          allowedPorts,
        };
      }
    } else {
      effectiveNetwork = {
        mode: 'none',
        allowDomains: [],
        allowLocalhost: workdir !== null,
        allowedPorts,
      };
    }
    // `once` 的网络放行只对一条命令有效：命中即在此消费（安全侧——与 once 授权并入
    // 沙箱策略即消费同口径，即使这条命令本身不联网也不保留）。
    if (taint !== null && networkAllow !== null) await taintService?.consumeOnceNetwork(identity);
    // 完全控制（docs/design/13-permissions.md「权限级别」）：跳过审批并脱离沙箱。
    // 三条不变量不受影响：只读 run 仍只读；Bot 的网络策略不是 open 时保留沙箱
    // （否则 allowlist / none 会失效）；污点期不得脱离沙箱联网（D140-3：断网只能由
    // `request_network` 的放行解开，沙箱外执行绕不开它）——污点期一律不进 bypass，
    // 沙箱可用走沙箱断网，沙箱不可用降级到逐条确认（每条命令仍有确认卡）。硬灾难性
    // 命令与关键应用数据破坏由下面的执行入口守卫硬拒（D155：读取与普通数据写入放行）。
    if (
      (await this.#deps.permissionMode?.isBypass(identity.conversationId, {
        runId: identity.runId,
        botId: identity.botId,
      })) === true &&
      readOnlyReason === null &&
      taint === null &&
      (!availability.available || req.network.mode === 'open')
    ) {
      return this.#executeUnsandboxedApproved(
        identity,
        req,
        cwd,
        'bypass',
        Object.keys(policyEnv).length > 0 ? policyEnv : undefined,
      );
    }
    if (availability.available) {
      // Effective = conversation grants + once grants this tool call owns or
      // may claim (unclaimed request_access pre-authorizations); once grants
      // owned by a parallel call of the same run are not visible here (D75).
      const grants = await this.#deps.grants.listEffective(identity);
      // Every grant in the policy is usable by this command, so every once
      // grant in it is consumed by this tool call. Which mounts a command
      // actually touches is not observable (and parsing the command for paths
      // would miss scripts, cd and variables), so a claimable pre-authorization
      // for an unrelated path is consumed too: the safe side — a mounted grant
      // must never stay usable for further commands.
      for (const grant of grants) await this.#deps.grants.noteOnceUse(grant);
      const policy = buildSandboxPolicy({
        platform: this.#platform,
        paths: this.#deps.paths,
        workspacePath: workspace,
        network: effectiveNetwork,
        // D154 §5.3: the Bot Home joins the policy as read-only or read-write
        // depending on the run (the policy skips it when the directory is absent).
        ...(policyBotHome !== undefined ? { botHome: policyBotHome } : {}),
        grants,
        workdir:
          workdir !== null
            ? {
                path: workdir.path,
                hasLease: workdir.hasLease,
                denyReadGlobs: workdir.denyReadGlobs,
                allowReadGlobs: workdir.allowReadGlobs,
              }
            : undefined,
        workdirs: workdir?.workdirs ?? [],
        taskWorktree:
          workdir !== null && workdir.worktree !== null
            ? {
                path: workdir.worktree.path,
                gitWorktreeMeta: workdir.worktree.gitWorktreeMeta,
                gitObjectsDir: workdir.worktree.gitObjectsDir,
                denyReadGlobs: workdir.worktree.denyReadGlobs,
                allowReadGlobs: workdir.worktree.allowReadGlobs,
              }
            : undefined,
        ...(toolchainPrefix !== null ? { toolchainPathPrefix: toolchainPrefix } : {}),
        ...(Object.keys(pluginEnv).length > 0 ? { commandEnv: pluginEnv } : {}),
        toolchainsRoot: this.#deps.environment?.toolchainsRoot() ?? this.#deps.paths.toolchainsDir,
        skillReadOnlyDirs:
          identity.botId !== null
            ? await this.#skillDirs(identity.botId, identity.conversationId)
            : [],
        ...(readOnlyReason !== null ? { readOnlyRun: true } : {}),
        ...(writeDomain !== null ? { writeDomain } : {}),
      });
      const result = await backend.exec({
        command: req.command,
        cwd,
        policy,
        timeoutMs: req.timeoutMs ?? BASH_TIMEOUT_DEFAULT_MS,
        signal: req.signal,
        onOutput: req.onOutput,
      });
      await this.audit(identity, 'exec', {
        command: req.command,
        cwd,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        violations: result.violations.length,
        network: req.network.mode,
        grants: grants.length,
        workdir: workdir !== null,
        lease: workdir !== null ? workdir.hasLease : null,
        backend: backend.kind,
        ...(readOnlyReason !== null ? { readOnlyRun: true } : {}),
      });
      return { ...result, policyApplied: true };
    }

    // Confirm mode: every command is confirmed (allowlist) or approved.
    // A user-added entry is not proven read-only: it never exempts a read-only
    // run's command (D75) nor a tainted conversation's (D73) — review P1.
    const verdict = await this.#exemptVerdict(identity, req.command, cwd, policyEnv);
    const taintNow = await this.taintOf(identity);
    const customBlocked = verdict.custom && (readOnlyReason !== null || taintNow !== null);
    if (verdict.exempt && !customBlocked) {
      // The allowlist only vouches for read-only intent; it is still an
      // unsandboxed execution and must pass the same static floor (D155).
      await this.#assertStaticCommandGuard(identity, req.command, cwd, 'allowlist');
      const result = await executeUnsandboxed({
        command: req.command,
        cwd,
        timeoutMs: req.timeoutMs ?? BASH_TIMEOUT_DEFAULT_MS,
        signal: req.signal,
        onOutput: req.onOutput,
        envOverlay: exemptCommandEnv(
          policyEnv,
          this.#platform,
          await this.#untrustedRoots(identity),
        ),
      });
      await this.audit(identity, 'exec_confirm_allowlist', {
        command: req.command,
        cwd,
        exitCode: result.exitCode,
        sandboxUnavailable: availability.reason ?? '',
        ...(verdict.custom ? { customEntry: true } : {}),
      });
      return { ...result, policyApplied: false };
    }
    // No-sandbox fallback (docs/design/13-permissions.md「沙箱不可用时」):
    // a literal command whose every statically visible path operand stays
    // inside the run's working roots runs without a card. Tainted
    // conversations keep the per-command card (a write must not silently
    // become an exfiltration path), and read-only runs never take this route.
    if (readOnlyReason === null && taintNow === null && verdict.withdrawn !== true) {
      const worktreeRoot = (await this.#deps.workdirs.taskWorktreePath?.(identity)) ?? null;
      // D154: a `cwd:'home'` task may run confined commands in its home; with
      // the home trusted (补充 2) every run may. Otherwise the run keeps the
      // data-home floor.
      const roots = [
        workspace,
        workdir?.path ?? null,
        worktreeRoot,
        ...((taskCwdIsHome || homeTrusted) && homePath !== null ? [homePath] : []),
      ].filter((root): root is string => root !== null);
      const confined = await this.#confinedVerdict(identity, req.command, cwd, roots, policyEnv);
      if (confined !== null) {
        const result = await this.#executeUnsandboxedApproved(
          identity,
          req,
          cwd,
          'confirm-mode-confined',
          exemptCommandEnv(policyEnv, this.#platform, await this.#untrustedRoots(identity)),
        );
        await this.audit(identity, 'exec_confirm_confined', {
          command: req.command,
          cwd,
          exitCode: result.exitCode,
          sandboxUnavailable: availability.reason ?? '',
          paths: confined.length,
        });
        return { ...result, policyApplied: false };
      }
    }
    // Without a sandbox nothing keeps an approved command from writing.
    if (readOnlyReason !== null) {
      throw new AppError(
        'RUN_READ_ONLY',
        `${readOnlyReason}。当前沙箱不可用，只能执行内置只读白名单内的命令${verdict.exempt ? '（自定义白名单条目不算只读）' : ''}：${req.command}`,
      );
    }

    const outcome = await this.#deps.approvals.request(
      identity,
      'command',
      {
        command: req.command,
        cwd,
        reason: '',
        confirmModeReason: availability.reason ?? '',
        // D73 P2: confirm mode already asks per command — the card just carries the taint hint.
        ...(await this.#taintedFlag(identity)),
      },
      { signal: req.signal },
    );
    if (outcome.decision !== 'approved') {
      throw approvalNotApprovedError(outcome, '用户未确认该命令');
    }
    return this.#executeUnsandboxedApproved(
      identity,
      req,
      cwd,
      'confirm-mode',
      Object.keys(policyEnv).length > 0 ? policyEnv : undefined,
    );
  }

  /**
   * Allowlist verdict for running `command` in `cwd` without a card. On top of
   * the matcher: an exempt verdict that runs git is withdrawn when the
   * repository git would use lies outside the readable range (gitdir /
   * commondir / alternates indirection) or its own config would make git
   * execute a program (`gitExemptionRisk`, review P1 / P1-3). `custom` = a
   * user-added entry matched.
   */
  async #exemptVerdict(
    identity: RunIdentity,
    command: string,
    cwd: string,
    policyEnv: Record<string, string>,
  ): Promise<{ exempt: boolean; custom: boolean; reason?: string; withdrawn?: boolean }> {
    const verdict = await this.#deps.allowlist.match(command, {
      isPathAllowed: async (p) => (await this.checkPath(identity, p, 'read')).kind === 'allowed',
    });
    const custom = (verdict as { custom?: boolean }).custom === true;
    if (!verdict.exempt) {
      return {
        exempt: false,
        custom,
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
      };
    }
    if ((verdict.programs ?? []).includes('git')) {
      // The checks see the repository exactly as the exempt git command will:
      // same hardened environment, git resolved from the same cleaned PATH.
      const env = childEnvFor(
        process.env,
        exemptCommandEnv(policyEnv, this.#platform, await this.#untrustedRoots(identity)),
      );
      const risk = await gitExemptionRisk({
        cwd,
        env,
        platform: this.#platform,
        isReadable: async (p) => (await this.checkPath(identity, p, 'read')).kind === 'allowed',
      });
      // `withdrawn` also keeps the no-sandbox fallback away: the risk is in the
      // repository's config / gitdir indirection, which a command-level path
      // scan cannot see.
      if (risk !== null) return { exempt: false, custom, reason: risk, withdrawn: true };
    }
    return { exempt: true, custom };
  }

  /**
   * No-sandbox fallback verdict (docs/design/13-permissions.md「沙箱不可用时」):
   * every statically visible path operand of a literal command stays inside
   * `roots`, and each path passes BOTH the read and write gates. The read gate
   * keeps workdir `denyRead` protect rules (`.env`, keys) effective; the write
   * gate keeps write domains / claims / git control paths effective. A
   * `needs_lease` result falls back to the confirmation card instead of
   * taking a write lease for what may be a read-only command. Null = card.
   */
  async #confinedVerdict(
    identity: RunIdentity,
    command: string,
    cwd: string,
    roots: readonly string[],
    policyEnv: Record<string, string>,
  ): Promise<string[] | null> {
    if (roots.length === 0) return null;
    const verdict = confinedCommandVerdict({ command, cwd, roots, platform: this.#platform });
    if (!verdict.confined) return null;

    // The allowlist's git guard covers repository config / gitdir indirection
    // that a path scan cannot see. The fallback must not become a way around it
    // just because the command is not on the read-only allowlist.
    if (verdict.programs.includes('git')) {
      const env = childEnvFor(
        process.env,
        exemptCommandEnv(policyEnv, this.#platform, await this.#untrustedRoots(identity)),
      );
      const risk = await gitExemptionRisk({
        cwd,
        env,
        platform: this.#platform,
        isReadable: async (p) => (await this.checkPath(identity, p, 'read')).kind === 'allowed',
      });
      if (risk !== null) return null;
    }

    for (const candidate of verdict.paths) {
      const read = await this.checkPath(identity, candidate, 'read');
      if (read.kind !== 'allowed') return null;
      const write = await this.checkPath(identity, candidate, 'write');
      if (write.kind !== 'allowed') return null;
    }
    return verdict.paths;
  }

  /** Directories the Bot can write: their PATH entries never serve exempt commands. */
  async #untrustedRoots(identity: RunIdentity): Promise<string[]> {
    const roots: string[] = [];
    const workspace = this.workspacePath(identity);
    if (workspace !== null) roots.push(workspace, resolveStandingPath(workspace));
    for (const binding of await this.#boundWorkdirs(identity.conversationId, identity.botId)) {
      roots.push(binding.workdir.path, resolveStandingPath(binding.workdir.path));
    }
    // D140-4: the task's isolated tree is Bot-writable too.
    const worktree = (await this.#deps.workdirs.taskWorktreePath?.(identity)) ?? null;
    if (worktree !== null) roots.push(worktree, resolveStandingPath(worktree));
    // D154: the Bot Home is writable by a `cwd:'home'` write task, so its
    // PATH entries must never serve an exempt (confirm-mode) command either.
    if (identity.botId !== null) {
      const home = botHomePath(this.#deps.paths, identity.botId);
      roots.push(home, resolveStandingPath(home));
    }
    return [...new Set(roots)];
  }

  /**
   * `request_unsandboxed`: runs one command outside the sandbox after an
   * explicit per-command approval. The card offers「仅这一次 / 本任务内 / 本对话内」;
   * a user-selected task/conversation duration becomes a scoped grant (same
   * command, or any gh read-only query) that skips later cards within that
   * scope with an `approval_auto` audit entry. Never defaults to auto-approve.
   * `cwd` must already be validated inside the run's working directory
   * (workdir / home / workspace) by the caller.
   */
  async requestUnsandboxed(
    identity: RunIdentity,
    command: string,
    reason: string,
    options: { signal?: AbortSignal; cwd?: string } = {},
  ): Promise<SandboxExecResult> {
    const readOnlyReason = await this.writeDenial(identity);
    if (readOnlyReason !== null) {
      throw new AppError('RUN_READ_ONLY', `${readOnlyReason}（不能申请沙箱外执行）`);
    }
    const workspace = options.cwd ?? this.ensureWorkspace(identity);
    // D152: the same hard fence as `exec` — no approval card can lift it.
    await this.#enforceSshCommandFence(identity, command, workspace);
    const standingGrant = this.#unsandboxedGrants.find(identity, command);
    if (standingGrant !== null) {
      await this.audit(identity, 'approval_auto', {
        kind: 'unsandboxed',
        via: 'grant',
        approved: true,
        grantId: standingGrant.id,
        grantDuration: standingGrant.duration,
        grantScope: standingGrant.scope.kind,
        command,
      });
      this.#deps.logger.info(
        {
          grantId: standingGrant.id,
          grantDuration: standingGrant.duration,
          scope: standingGrant.scope.kind,
        },
        'unsandboxed grant matched; skipping approval card',
      );
    } else {
      const outcome = await this.#deps.approvals.request(
        identity,
        'unsandboxed',
        {
          command,
          cwd: workspace,
          reason,
          confirmModeReason: '',
          ...(identity.conversationId !== null
            ? { durations: ['once', 'task', 'conversation'] as ApprovalDuration[] }
            : {}),
          ...(await this.#taintedFlag(identity)),
        },
        options,
      );
      if (outcome.decision !== 'approved') {
        throw approvalNotApprovedError(outcome, '用户未批准沙箱外执行');
      }
      // Only a user's explicit duration choice creates a grant; auto-approved
      // outcomes (unattended / bypass / decision model) never mint one.
      const chosen = outcome.approval.decision?.duration;
      if (
        outcome.approval.autoApproved !== true &&
        (chosen === 'task' || chosen === 'conversation') &&
        identity.botId !== null &&
        identity.conversationId !== null
      ) {
        const created = this.#unsandboxedGrants.record({
          botId: identity.botId,
          conversationId: identity.conversationId,
          runId: identity.runId,
          duration: chosen as UnsandboxedGrantDuration,
          scope: unsandboxedScopeFor(command),
          approvalId: outcome.approval.id,
        });
        this.#deps.logger.info(
          {
            grantId: created.id,
            grantDuration: created.duration,
            scope: created.scope.kind,
            approvalId: outcome.approval.id,
          },
          'unsandboxed grant created',
        );
      }
    }
    const prefix = (await this.#deps.environment?.toolchainPathPrefix(this.#platform)) ?? null;
    // 插件命令环境与沙箱 / exempt 路径同源（commandEnvFor 已做保留名过滤 + redact 登记）：
    // 否则模型在网络被拦时走 request_unsandboxed 跑 curl 会拿不到 $MINERU_TOKEN。
    let pluginEnv: Record<string, string> = {};
    try {
      pluginEnv = (await this.#deps.environment?.commandEnv?.(identity)) ?? {};
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'plugin command env assembly failed; continuing without it',
      );
    }
    const envOverlay =
      prefix !== null || Object.keys(pluginEnv).length > 0
        ? {
            ...pluginEnv,
            ...(prefix !== null
              ? {
                  PATH: `${prefix}${this.#platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
                }
              : {}),
          }
        : undefined;
    return this.#executeUnsandboxedApproved(
      identity,
      {
        command,
        signal: options.signal,
        onOutput: undefined,
      },
      workspace,
      standingGrant !== null ? 'request_unsandboxed_grant' : 'request_unsandboxed',
      envOverlay,
    );
  }

  /**
   * `git_remote` (P04): an approval card per operation, then the system git CLI
   * runs outside the sandbox with the user's own credentials environment. A
   * standing grant (「本对话内一直允许」/「对该 Bot 总是允许」, for push / pull /
   * fetch with option-free args) skips the card; unattended mode auto-approves
   * subject to the data-directory floor. Neither mints a grant — only a user
   * decision with a duration does.
   */
  async gitRemote(
    identity: RunIdentity,
    input: {
      operation: 'push' | 'pull' | 'fetch' | 'clone' | 'remote_add' | 'init';
      args: string[];
      reason: string;
    },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ exitCode: number | null; output: string }> {
    // Every git remote operation mutates the repository or the remote.
    const readOnlyReason = await this.writeDenial(identity);
    if (readOnlyReason !== null) {
      throw new AppError('RUN_READ_ONLY', `${readOnlyReason}（不能执行 git 远程操作）`);
    }
    // D152 SSH fence: git_remote runs the system git outside the sandbox with the
    // user's full environment (ssh agent / ~/.ssh). A bot with ssh-ops must not use
    // that as a direct SSH channel — reject explicit SSH transports / config overrides
    // here and tell workdirs to disable SSH/ext transport for configured remotes too.
    const sshFenced = (await this.#sshFenceActive(identity)) === true;
    // Same policy as the bash command fence: github.com SSH transports are allowed
    // (an explicit URL, or a configured remote name such as `origin` resolved
    // against the workdir repository's config); HTTPS / local paths are allowed;
    // anything else (other SSH hosts, ext::, config overrides, upload-pack hooks,
    // unresolvable remote names) stays fenced. The operation runs on the host
    // with the user's own git credentials behind an approval anyway.
    let githubSsh = false;
    if (sshFenced) {
      const bound = await this.#deps.workdirs.boundWorkdir(
        identity.conversationId,
        identity.botId,
      );
      const resolver = createGitRemoteResolver(bound?.path ?? null);
      const verdict = gitRemoteFenceVerdict(gitRemoteArgv(input.operation, input.args), {
        allowGithub: true,
        ...(resolver !== undefined ? { resolveRemote: resolver } : {}),
      });
      if (verdict.blocked) {
        await this.audit(identity, 'ssh_fence_denied', {
          program: 'git_remote',
          reason: verdict.reason,
          command: truncateFencedCommand(
            this.#deps.secrets.redact(`git ${input.operation} ${input.args.join(' ')}`),
          ),
        });
        throw new AppError(
          'SSH_FENCE',
          `SSH 运维围栏：git 远程操作不能使用非 GitHub 的 SSH 传输、覆盖 git 配置或无法解析的远端（${verdict.reason}）。git 只放行 github.com 的 SSH 远端；其它主机的远程执行请使用 ssh_exec 工具（经宿主连接已授权主机）。`,
        );
      }
      githubSsh = verdict.githubSsh === true;
    }
    const target = gitRemoteGrantTarget(input.operation, input.args);
    const standingGrant =
      target !== null && identity.botId !== null
        ? ((await this.#deps.gitRemoteGrants?.find({
            botId: identity.botId,
            conversationId: identity.conversationId,
            operation: target.operation,
            remote: target.remote,
          })) ?? null)
        : null;
    // The closure below writes it; an array defeats the null-flow narrowing.
    const decided: ApprovalOutcome[] = [];
    const result = await this.#deps.workdirs.gitRemote(identity, input, {
      signal: options.signal,
      // An explicitly allowed github.com SSH transport must keep SSH enabled;
      // every other fenced case passes the block-ssh transport flag through.
      ...(sshFenced && !githubSsh ? { sshFenceActive: true } : {}),
      requestApproval: async (payload) => {
        if (standingGrant !== null) return 'approved';
        // D73 P2: git_remote asks every time unless a standing grant covers it —
        // while tainted the card says so. Grantable operations offer durations.
        const taint = await this.taintOf(identity);
        const withDurations =
          target !== null && identity.conversationId !== null
            ? { ...payload, durations: GIT_REMOTE_DURATIONS }
            : payload;
        const decision = await this.#deps.approvals.request(
          identity,
          'git_remote',
          taint !== null
            ? { ...withDurations, tainted: true, taintedSince: taint.firstAt }
            : withDurations,
          { signal: options.signal },
        );
        decided.push(decision);
        if (decision.decision === 'cancelled') {
          throw approvalNotApprovedError(decision, '用户未批准该 git 远程操作');
        }
        return decision.decision;
      },
    });
    const approvedOutcome = decided[0] ?? null;
    const chosen = approvedOutcome?.approval.decision?.duration;
    if (
      standingGrant === null &&
      approvedOutcome !== null &&
      approvedOutcome.decision === 'approved' &&
      approvedOutcome.approval.autoApproved !== true &&
      target !== null &&
      identity.botId !== null &&
      (chosen === 'conversation' || chosen === 'bot')
    ) {
      const grant = await this.#deps.gitRemoteGrants?.create({
        botId: identity.botId,
        conversationId: chosen === 'conversation' ? identity.conversationId : null,
        operation: target.operation,
        remote: target.remote,
        approvalId: approvedOutcome.approval.id,
      });
      if (grant !== undefined) {
        this.#deps.logger.info(
          { grantId: grant.id, operation: target.operation, remote: target.remote },
          'git remote standing grant created',
        );
      }
    }
    // S1: an automatic approval is attributed to its real source — the
    // approval's `decision.via` (decision model / bypass / auto); absent via = the
    // legacy `unattended` wording (rows written before 2026-12-31; the global
    // unattended mode has been removed and `'unattended'` is kept only as a
    // compatibility fallback for old rows).
    const approvedBy: 'grant' | 'user' | 'unattended' | 'auto' | 'bypass' | 'decision' =
      standingGrant !== null
        ? 'grant'
        : approvedOutcome?.approval.autoApproved === true
          ? (approvedOutcome.approval.decision?.via ?? 'unattended')
          : 'user';
    await this.audit(identity, 'git_remote_call', {
      operation: input.operation,
      args: this.#deps.secrets.redact(input.args.join(' ')),
      approvedBy,
      ...(standingGrant !== null ? { grantId: standingGrant.id } : {}),
    });
    return { exitCode: result.exitCode, output: result.output };
  }

  /** `{ tainted: true }` for approval payloads raised while the identity is tainted. */
  async #taintedFlag(identity: RunIdentity): Promise<{ tainted?: true }> {
    return (await this.taintOf(identity)) !== null ? { tainted: true } : {};
  }

  /**
   * D154: the Bot Home is exempt from the static command guard only when it is
   * an existing, shape-safe directory and either the home is trusted (D154
   * 补充 2: every run, any cwd) or the owning task's cwd IS the home (and the
   * command cwd is inside it). D155: this is now the only home exemption on
   * the command path, so the shape check is mandatory (a symlinked / missing
   * home must not exempt the wiki it points at).
   */
  async #homeExemptFor(identity: RunIdentity, commandCwd: string): Promise<string | null> {
    if (identity.botId === null) return null;
    const botHome = this.#deps.botHome;
    if (botHome === undefined) return null;
    let exists = false;
    try {
      exists = botHome.assertPath(identity.botId).exists;
    } catch {
      // A missing / symlinked / otherwise unsafe home is never exempt.
    }
    if (!exists) return null;
    const home = botHomePath(this.#deps.paths, identity.botId);
    if (await this.botHomeTrusted()) return home;
    const norm = (p: string) => normalizeForCompare(canonicalPath(p), this.#platform);
    if (!isInsidePath(norm(commandCwd), norm(home))) return null;
    // `taskWrites` is the conservative half: only a home write task needs its
    // commands to read/write the home; a read-only task never takes these paths.
    const task =
      typeof this.#deps.workdirs.owningTask === 'function'
        ? await this.#deps.workdirs.owningTask(identity)
        : null;
    if (task === null || typeof task.taskCwd !== 'string' || task.taskWrites !== true) return null;
    if (norm(task.taskCwd) !== norm(home)) return null;
    return home;
  }

  /**
   * The static command floor shared by every unsandboxed entry (bypass,
   * confirm-mode approval, request_unsandboxed, the allowlist fast path).
   * D155: hard catastrophes keep CATASTROPHIC_COMMAND; critical app-state
   * destruction and ambiguous targets get COMMAND_GUARD_BLOCKED.
   */
  async #assertStaticCommandGuard(
    identity: RunIdentity,
    command: string,
    cwd: string,
    via: string,
  ): Promise<void> {
    const homeExempt = await this.#homeExemptFor(identity, cwd);
    const guard = catastrophicCommandVerdict(command, {
      cwd,
      homeDir: this.homeDir(),
      dataHome: this.#deps.paths.home,
      // The run's workspace lives inside the data home and stays usable.
      exemptDirs: [
        this.workspacePath(identity) ?? cwd,
        ...(homeExempt !== null ? [homeExempt] : []),
      ],
      platform: this.#platform,
    });
    if (!guard.blocked) return;
    const category = guard.category ?? 'catastrophic';
    await this.audit(identity, 'exec_blocked', {
      command,
      cwd,
      via,
      reason: guard.reason ?? 'catastrophic command',
      category,
      hard: guard.hard ?? true,
      guard: 'static',
    });
    throw category === 'catastrophic'
      ? new AppError('CATASTROPHIC_COMMAND', guard.reason ?? '该命令已被安全策略拒绝')
      : new AppError('COMMAND_GUARD_BLOCKED', guard.reason ?? '该命令已被安全策略拒绝');
  }

  async #executeUnsandboxedApproved(
    identity: RunIdentity,
    req: {
      command: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      onOutput?: (chunk: string) => void;
    },
    workspace: string,
    via: string,
    envOverlay?: Record<string, string>,
  ): Promise<GatewayExecResult> {
    // D152 defense in depth: every unsandboxed path re-checks the SSH fence
    // (confirm allowlist, confined fallback, bypass, request_unsandboxed), so a
    // future caller that forgets the entry check still cannot run `ssh`.
    await this.#enforceSshCommandFence(identity, req.command, workspace);
    // Hard floor for every unsandboxed path (confirm mode, request_unsandboxed,
    // bypass level, allowlist fast path): disastrous commands and destructive
    // writes to critical app state are refused regardless of who approved them
    // (D155: reads and ordinary data-home writes pass). D154: a home write
    // task's command in its home is exempt exactly like the run's workspace.
    await this.#assertStaticCommandGuard(identity, req.command, workspace, via);
    // W2: an approved command leaves the sandbox — the calling tool (bash in
    // confirm mode) now has an external effect; the ledger records it from here.
    activeEffectHooks()?.escalate('unsandboxed', identity.runId);
    const result = await executeUnsandboxed({
      command: req.command,
      cwd: workspace,
      timeoutMs: req.timeoutMs ?? BASH_TIMEOUT_DEFAULT_MS,
      signal: req.signal,
      onOutput: req.onOutput,
      ...(envOverlay !== undefined && Object.keys(envOverlay).length > 0 ? { envOverlay } : {}),
    });
    await this.audit(identity, 'exec_unsandboxed', {
      command: req.command,
      cwd: workspace,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      via,
    });
    return { ...result, policyApplied: false };
  }

  /**
   * MCP 工具调用（D65 / W5）：与内置工具同管道的审批 + 审计。
   *
   * 每次调用都重新解析风险与策略（工具列表刷新后注解可能变、设置可能改）：
   * 停用的工具拒绝（MCP_TOOL_NOT_FOUND）；只读工具面（对话轮 / 子代理）上只能
   * 调「只读 + 有效审批 auto」的工具，否则 RUN_READ_ONLY（该去任务里做）。
   * 决定顺序 tool policy > server autoApprove > 风险档默认（read→auto，其余→ask）；
   * 需要审批时 payload 带 risk，无人值守模式由 approvals 的 mcp_tool 显式分支
   * 自动批准（所有风险档，§5 护栏 7：审计写风险档）。args 在审计里经 redact。
   */
  async mcpToolCall(
    identity: RunIdentity,
    server: { id: string; name: string },
    toolName: string,
    args: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      /**
       * D73: connection context of a catalog app's tool (its identity goes onto the
       * card and into the audit; absent for plain MCP servers).
       */
      connection?: AppToolContext;
      /**
       * D73 P2: the tool's `openWorldHint` annotation (absent = unknown, treated as open
       * world). With a non-read-only tool this decides whether it is an egress channel.
       */
      openWorldHint?: boolean | undefined;
      /**
       * D73 P3: the call was initiated by an MCP App's UI, not by the model. Write / destructive
       * tools then ALWAYS raise a card that only a human can decide (never auto-decided by
       * unattended mode or by `auto` policies), standing grants are ignored and only「仅这一次」is
       * offered — an app can neither act unattended nor mint grants the model later inherits.
       */
      origin?: 'app_ui';
    } = {},
  ): Promise<{
    decision: McpToolDecision;
    approvedBy: 'auto' | 'user' | 'unattended' | 'bypass' | 'decision' | 'grant';
    grantId?: string;
  }> {
    const appUi = options.origin === 'app_ui';
    let decision: McpToolDecision = (await this.#deps.mcpToolDecision?.({
      botId: identity.botId,
      conversationId: identity.conversationId,
      serverId: server.id,
      toolName,
      signal: options.signal,
    })) ?? {
      risk: 'destructive',
      riskSource: 'default',
      approval: 'ask',
      approvalSource: 'default',
      enabled: true,
    };
    if (!decision.enabled) {
      throw new AppError(
        'MCP_TOOL_NOT_FOUND',
        `MCP 工具 ${toolName} 已被用户停用（或其服务器已停用 / 不再分配给该员工），不能调用`,
      );
    }
    if (
      (identity.loopType === 'turn' || identity.loopType === 'subagent') &&
      !(decision.risk === 'read' && decision.approval === 'auto')
    ) {
      throw new AppError(
        'RUN_READ_ONLY',
        identity.loopType === 'turn'
          ? '该工具需要在任务中执行，请用 start_task'
          : '该工具需要在任务中执行（子代理只能调用只读且免审批的 MCP 工具），请在结论中说明，由任务本身调用',
      );
    }
    // D73 P3: a UI-initiated non-read call always asks, whatever the policy says.
    if (appUi && decision.risk !== 'read' && decision.approval !== 'ask') {
      decision = { ...decision, approval: 'ask' };
    }
    const connection = options.connection;
    // D73 identity of the third-party account this call acts as (card, audit).
    const connectionAudit =
      connection !== undefined
        ? {
            connectionId: connection.connectionId,
            connectorSlug: connection.connectorSlug,
            accountLabel: connection.accountLabel,
            appName: connection.appName,
          }
        : {};
    let approvedBy: 'auto' | 'user' | 'unattended' | 'bypass' | 'decision' | 'grant' = 'auto';
    /** S1: source of an approvals-service auto-approval (null = not auto-decided there). */
    let approvalAutoVia: 'unattended' | 'auto' | 'bypass' | 'decision' | null = null;
    let grantId: string | undefined;
    // D73: a standing grant (this conversation / this bot) for a WRITE app tool
    // needs no card. Destructive calls always ask (grants are never created for
    // them, and a tool whose risk was raised since the grant must ask again).
    // An explicit per-tool「每次确认」policy (approvalSource 'policy') overrides both
    // standing grants and the longer durations on the card.
    // `developer` 分级（本机连接）没有持续授权：每次调用都确认（apps/tier.ts）。
    const grantable =
      !appUi &&
      connection !== undefined &&
      tierAllowsStandingGrants(connection.tier) &&
      decision.risk === 'write' &&
      decision.approvalSource !== 'policy' &&
      identity.botId !== null;
    const grant =
      !appUi &&
      decision.approval === 'ask' &&
      connection !== undefined &&
      grantable &&
      identity.botId !== null
        ? ((await this.#deps.appGrants?.find({
            botId: identity.botId,
            connectionId: connection.connectionId,
            toolName,
            conversationId: identity.conversationId,
            // 目录降级后（verified → community）此前留下的 Bot 级授权不再生效。
            excludeBotLevel: !tierAllowsBotLevelGrant(connection.tier),
          })) ?? null)
        : null;
    // D73 P2 (design 29 §8.3): while tainted, a non-read-only tool that may reach the open
    // world (`openWorldHint !== false`) is an egress channel and is confirmed on every call.
    // Where the call would run without a card (a standing grant, an `auto` policy / server
    // autoApprove) an `egress` card is raised instead; where it asks anyway (no grant) the
    // ordinary `mcp_tool` card is that per-call confirmation — flagged `tainted`, with the
    // full (redacted) arguments — so the user never gets two cards for one call.
    // A custom MCP tool classified read but explicitly `openWorldHint: true` (fetch / search
    // servers) is the same channel as web_fetch / web_search; the catalog apps' own read
    // tools are the taint SOURCE and stay out of it.
    const isEgressChannel =
      (decision.risk !== 'read' && options.openWorldHint !== false) ||
      (decision.risk === 'read' && connection === undefined && options.openWorldHint === true);
    const taint = isEgressChannel ? await this.taintOf(identity) : null;
    let egressHandled = false;
    if (taint !== null && (decision.approval !== 'ask' || grant !== null)) {
      const egress = await this.egressCheck(
        identity,
        {
          channel: connection !== undefined ? 'app_tool' : 'mcp_tool',
          target: JSON.stringify({ tool: toolName, arguments: args }, null, 2),
          summary:
            connection !== undefined
              ? `以 ${connection.accountLabel} 身份在「${connection.appName}」执行 ${toolName}（${MCP_RISK_LABELS[decision.risk]}）`
              : `调用 MCP 工具 ${toolName}（服务器「${server.name}」，${MCP_RISK_LABELS[decision.risk]}）`,
        },
        { signal: options.signal },
      );
      if (egress !== null) {
        egressHandled = true;
        approvedBy = egress.approvedBy;
      }
    }
    if (!egressHandled && decision.approval === 'ask') {
      if (grant !== null) {
        approvedBy = 'grant';
        grantId = grant.id;
      } else {
        // 卡片与落库 payload 都经脱敏：参数里可能出现模型误带入的密钥值。
        const argsRedacted = this.#deps.secrets.redact(JSON.stringify(args));
        // W4 精确卡片：发送类（写入 / 破坏性）工具的收件方字段完整列出，不参与
        // argsSummary 的截断（同样脱敏）。
        const recipients =
          decision.risk !== 'read'
            ? recipientFields(args, (text) => this.#deps.secrets.redact(text))
            : [];
        // 应用工具：写入档可选「本对话内 / 对该 Bot 总是允许」，破坏性档只有「仅这一次」；
        // 社区分级的写入档没有「总是允许」（apps/tier.ts，D73 P3 §7.2）。
        const durations: ApprovalDuration[] | undefined = appUi
          ? ['once']
          : connection === undefined
            ? undefined
            : appToolDurations({ tier: connection.tier, risk: decision.risk, grantable });
        const outcome = await this.#deps.approvals.request(
          identity,
          'mcp_tool',
          {
            serverId: server.id,
            serverName: connection?.appName ?? server.name,
            ...(appUi
              ? { origin: 'app_ui' as const, appName: connection?.appName ?? server.name }
              : {}),
            toolName,
            argsSummary:
              argsRedacted.length > 400 ? `${argsRedacted.slice(0, 400)}…（已截断）` : argsRedacted,
            risk: decision.risk,
            ...(taint !== null ? { tainted: true, taintedSince: taint.firstAt } : {}),
            ...(recipients.length > 0 ? { recipients } : {}),
            ...(connection !== undefined
              ? {
                  connectionId: connection.connectionId,
                  connectorSlug: connection.connectorSlug,
                  accountLabel: connection.accountLabel,
                  ...(durations !== undefined ? { durations } : {}),
                }
              : appUi
                ? { durations: ['once'] }
                : {}),
            // 不可撤销的应用操作（以及污点期间的外发）：卡片展示完整参数（脱敏、设上限），
            // 而不只是摘要。
            ...((connection !== undefined && decision.risk === 'destructive') || taint !== null
              ? {
                  argsFull: this.#deps.secrets
                    .redact(JSON.stringify(args, null, 2))
                    .slice(0, MCP_APPROVAL_ARGS_FULL_MAX),
                }
              : {}),
          },
          appUi ? { ...options, requireHuman: true } : options,
        );
        if (outcome.decision !== 'approved') {
          throw new AppError('APPROVAL_DENIED', '用户拒绝或取消了该 MCP 工具调用');
        }
        approvalAutoVia =
          outcome.approval.autoApproved === true
            ? // 缺省回退 'unattended' 仅兼容 2026-12-31 全局无人值守模式移除前的旧行。
              (outcome.approval.decision?.via ?? 'unattended')
            : null;
        approvedBy = approvalAutoVia ?? 'user';
        // 审批通过且选了「本对话内 / 对该 Bot 总是允许」→ 写持续授权（decide() 已按卡片
        // 提供的时长降级，这里再核一次：只有写入档的应用工具、卡片确实提供了该时长才建）。
        const chosen = outcome.approval.decision?.duration;
        if (
          approvedBy === 'user' &&
          connection !== undefined &&
          grantable &&
          identity.botId !== null &&
          (chosen === 'conversation' || chosen === 'bot') &&
          durations?.includes(chosen) === true &&
          (chosen === 'bot' || identity.conversationId !== null)
        ) {
          const grant = await this.#deps.appGrants?.create({
            botId: identity.botId,
            connectionId: connection.connectionId,
            toolName,
            conversationId: chosen === 'conversation' ? identity.conversationId : null,
            approvalId: outcome.approval.id,
            connectionTier: connection.tier,
          });
          grantId = grant?.id;
        }
      }
    }
    await this.audit(identity, 'mcp_tool_call', {
      serverId: server.id,
      serverName: server.name,
      toolName,
      args,
      risk: decision.risk,
      riskSource: decision.riskSource,
      approval: approvedBy,
      approvalSource: decision.approvalSource,
      unattendedAutoApproved: approvedBy === 'unattended',
      ...(approvedBy === 'unattended'
        ? { note: `无人值守自动批准（${MCP_RISK_LABELS[decision.risk]}）` }
        : approvalAutoVia === 'decision'
          ? { note: `决策模型判定无需弹卡（${MCP_RISK_LABELS[decision.risk]}）` }
          : approvalAutoVia === 'bypass'
            ? { note: `完全控制档自动批准（${MCP_RISK_LABELS[decision.risk]}）` }
            : approvalAutoVia === 'auto'
              ? { note: `自动授权档自动批准（${MCP_RISK_LABELS[decision.risk]}）` }
              : {}),
      ...connectionAudit,
      ...(appUi ? { origin: 'app_ui', appName: connection?.appName ?? server.name } : {}),
      ...(grantId !== undefined ? { grantId } : {}),
      ...(egressHandled ? { egress: true } : {}),
    });
    return { decision, approvedBy, ...(grantId !== undefined ? { grantId } : {}) };
  }

  /** Append-only audit write; details are redacted like any tool payload. */
  async audit(
    identity: RunIdentity,
    action: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    const redacted = JSON.parse(this.#deps.secrets.redact(JSON.stringify(detail))) as Record<
      string,
      unknown
    >;
    await this.#deps.audit.record(identity, action, redacted);
  }

  /**
   * D152: whether this identity's effective plugin set enables the SSH fence.
   * The predicate is supplied by the assembly (`start.ts` reads the effective
   * plugin set per run identity); absent = no fence.
   */
  async #sshFenceActive(identity: RunIdentity): Promise<boolean> {
    return (await this.#deps.sshFence?.activeFor(identity)) === true;
  }

  /**
   * D152 command fence. Runs **before** every exec branch — bypass, sandbox,
   * confirm / allowlist and `request_unsandboxed` — so unattended mode cannot
   * auto-approve its way around an SSH program. A blocked command is audited
   * (redacted + truncated) and refused with `SSH_FENCE`.
   */
  async #enforceSshCommandFence(
    identity: RunIdentity,
    command: string,
    cwd?: string,
  ): Promise<void> {
    if (this.#deps.sshFence === undefined) return;
    if ((await this.#sshFenceActive(identity)) !== true) return;
    // Configured git remote names (`git push origin`) resolve against the repo of
    // the command cwd; absent / unresolvable stays fail-closed.
    const resolver = createGitRemoteResolver(cwd);
    const verdict = sshCommandFence(
      command,
      this.#platform,
      this.homeDir(),
      resolver !== undefined ? { resolveGitRemote: resolver } : undefined,
    );
    if (!verdict.blocked) return;
    await this.audit(identity, 'ssh_fence_denied', {
      program: verdict.program,
      reason: verdict.reason,
      command: truncateFencedCommand(this.#deps.secrets.redact(command)),
    });
    throw new AppError('SSH_FENCE', sshFenceDeniedMessage(verdict));
  }

  /** Top-level workspace entries for the system prompt. */
  workspaceTopLevel(workspace: string, limit = 50): string[] {
    try {
      return readdirSync(workspace, { withFileTypes: true })
        .slice(0, limit)
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    } catch {
      return [];
    }
  }

  /** Home directory of the process (tilde expansion base). */
  homeDir(): string {
    return this.#deps.homeDir ?? os.homedir();
  }
}
