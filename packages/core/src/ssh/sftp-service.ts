/**
 * SSH SFTP 服务（D152 Phase 5B，docs/design/65-ssh-ops.md §8 / §9 / §15 P1 / §16.2）。
 *
 * 三个工具的唯一后端：
 *
 * - `ssh_sftp_list`：只读、**无审批**、仍审计；只列一层（不递归），不读文件内容。
 * - `ssh_sftp_read`：任务专用；`ssh_sftp` 审批 + verb `sftp_read` 的命令级 grant；
 *   下载到 `<workspace>/.ssh-transfers/<runId>/<safe basename>`（目录 0700、文件 0600），
 *   只写新文件（重名加序号，不覆盖）。
 * - `ssh_sftp_write`：任务专用；`ssh_sftp` 审批 + verb `sftp_write` 的命令级 grant；
 *   只接受当前任务 workspace 内的普通文件（realpath + 硬链接检查），
 *   `overwrite=false` 时远端已存在直接拒绝。
 *
 * 安全不变量（全部 fail closed，与 {@link SshExecService} 同源）：
 *
 * 1. **无授权不执行**：Bot active + 主机 live + 插件真正生效 + 绑定 + `verified_at`
 *    非空 + 网络策略不是 `none`；读 / 写另要求 `loopType === 'task'`。
 * 2. **密钥 / 内容不入审计**：reason / 远端路径先做 secret 扫描（已知 secret 值或
 *    私钥头）→ `SSH_SECRET_IN_COMMAND`，不建卡；审计只写路径（脱敏）、大小、稳定
 *    错误码，**绝不写文件内容**。
 * 3. **污点先于 grant**（§9.4）：污点期无视 SFTP grant，强制逐次卡；卡片只有 once。
 *    完全控制（bypass，非无人值守）档下 `ssh_sftp` 经审计层自动批准
 *    （`decision.via = 'bypass'`，`approvedBy: 'bypass'`），无人值守与其它档仍按
 *    决策模型 / 审批卡处理。
 * 4. **例行门**：root 用户永不给 grant；SFTP 没有命令可扫 sudo / 破坏性命令，因此
 *    只做 root 判定。未过门时卡片只有「仅这一次」。
 * 5. **决策后复检**：主机身份字段、跳板链（含每一跳地址 / 端口 / 用户）、绑定、
 *    插件、`verified_at`、网络策略任一变化 → `SSH_GRANT_INVALID`，不传输。
 * 6. **路径逃逸**：远端路径必须是绝对 POSIX（无控制字符、无 `..` 段）；本地上传
 *    路径必须 realpath 在 workspace 内，且不存在指向外部的硬链接；下载文件名去掉
 *    路径分隔符 / 控制字符 / Windows 保留名，永远落在 `.ssh-transfers/<runId>/` 下。
 * 7. **大小上限**：单文件 {@link SSH_SFTP_MAX_FILE_BYTES}；远端 / 本地 `stat` 先拒绝，
 *    流式传输期间再按字节计数，超限立即中止并删除部分文件（下载用 `SSH_OUTPUT_LIMIT`）。
 * 8. **SFTP 通道串行**：broker 的 lease 占住 `(botId, hostId)` 会话队列直到传输结束；
 *    exec 与其它 SFTP 调用不会交错。
 */

import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { chmod, mkdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Stats } from 'ssh2';
import {
  AppError,
  SSH_MAX_JUMP_DEPTH,
  SSH_SFTP_LIST_MAX_ENTRIES,
  SSH_SFTP_MAX_FILE_BYTES,
  SSH_SFTP_OP_TIMEOUT_MS,
  SSH_SFTP_TRANSFER_DIR,
  sshSftpApprovalPayloadSchema,
  type ApprovalDuration,
  type NetworkPolicyMode,
  type SshGrantVerb,
} from '@kepcup/shared';
import { sha256Hex } from '../agent/effects/key.js';
import type { RunIdentity } from '../agent/types.js';
import type { TaintService, TaintState } from '../apps/taint.js';
import type { BotsService } from '../domain/bots.js';
import type { SshHostRow, SshHostsService } from '../domain/ssh-hosts.js';
import type { SecretsService } from '../domain/secrets.js';
import { hasExternalHardlink, resolveStandingPath } from '../gateway/index.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { ApprovalOutcome, ApprovalsService } from '../permissions/approvals.js';
import { isInsidePath } from '../sandbox/sensitive-paths.js';
import type { SshBroker, SshSftpLease } from './broker.js';
import type { SshGrantRow, SshHostGrants } from './grants.js';
import type { SshExpectedChainHop } from './types.js';

/** `ssh_sftp_*` 的 `reason` 上限（与审批 payload 契约一致）。 */
export const SSH_SFTP_REASON_MAX_CHARS = 500;
/** `ssh_sftp_read/write` 的远端路径上限（审批 payload 契约）。 */
export const SSH_SFTP_REMOTE_PATH_MAX_CHARS = 4096;
/** grant 展示串上限（与 grants 表一致；不参与匹配）。 */
const ACTION_PREVIEW_MAX_CHARS = 512;
/** 下载文件名上限（本地文件系统 component 上限保守值）。 */
const DOWNLOAD_NAME_MAX_CHARS = 200;
/** 重名 / 打开竞态时的后缀尝试次数。 */
const DOWNLOAD_NAME_ATTEMPTS = 100;

/** 私钥头（与 exec-service 同一口径）：出现在 reason / 路径里即视为密钥材料。 */
const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
/** 绝对 POSIX 路径：以 `/` 开头、无控制字符（服务层还会拒绝 `..` 段）。 */
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const ABSOLUTE_POSIX_PATH = /^\/[^\u0000-\u001f\u007f]*$/;

/** SFTP STATUS：0 OK / 1 EOF / 2 NO_SUCH_FILE / 3 PERMISSION_DENIED / 4 FAILURE。 */
const SFTP_STATUS = { eof: 1, noSuchFile: 2, permissionDenied: 3, failure: 4 } as const;

/** Who produced the approval that let this transfer through. */
export type SshSftpApprovedBy = 'user' | 'grant' | 'decision' | 'bypass';

export interface SshSftpEntry {
  name: string;
  type: 'file' | 'dir' | 'other';
  size: number;
  mtime: number;
}

export interface SshSftpListOutput {
  path: string;
  /** 不递归；按 name 排序（最多 {@link SSH_SFTP_LIST_MAX_ENTRIES}）。 */
  entries: SshSftpEntry[];
  /** 条目数超过上限被截断（审计同样记录）。 */
  truncated: boolean;
}

export interface SshSftpReadOutput {
  /** 下载落盘位置（workspace 内绝对路径）。 */
  localPath: string;
  sizeBytes: number;
  /** 成功路径恒为 false；超限是失败（部分文件已删除）。 */
  truncated: false;
  approvedBy: SshSftpApprovedBy;
  approvalId?: string | undefined;
  grantId?: string | undefined;
  tainted: boolean;
}

export interface SshSftpWriteOutput {
  remotePath: string;
  sizeBytes: number;
  /** 是否允许 / 使用了覆盖（overwrite=true）。 */
  overwritten: boolean;
  approvedBy: SshSftpApprovedBy;
  approvalId?: string | undefined;
  grantId?: string | undefined;
  tainted: boolean;
}

export interface SshSftpServiceDeps {
  hosts: Pick<SshHostsService, 'get' | 'isBound' | 'listJumps'>;
  grants: Pick<SshHostGrants, 'find' | 'noteUsed' | 'create'>;
  approvals: Pick<ApprovalsService, 'request'>;
  broker: Pick<SshBroker, 'openSftp'>;
  /** `SecretsService.redact`：已知 secret 值的脱敏 + secret 扫描。 */
  secrets: Pick<SecretsService, 'redact'>;
  audit: { recordSystem(action: string, detail: Record<string, unknown>): unknown };
  clock: Clock;
  logger: CoreLogger;
  /** Bot 软删检查（`bots.get` 仍返回已删除行）：`status !== 'active'` = forbidden。 */
  bots: Pick<BotsService, 'get'>;
  /** SSH 插件对这次 (Bot, 对话) 是否生效（effective 集 + installed/enabled）。 */
  sshPluginActive(botId: string, conversationId: string | null): Promise<boolean>;
  /** Bot 的 `profile.runtime.network_policy`；未知 Bot 返回 `none`（fail closed）。 */
  networkPolicyOf(botId: string): Promise<NetworkPolicyMode>;
  /** D140-3 污点判定；缺省 = 不判污点（精简装配）。 */
  taint?: Pick<TaintService, 'guard'> | undefined;
  /**
   * 当前执行的 workspace（`ToolGateway.workspacePath`）。下载目录与上传来源都必须
   * 在它里面；null = 该执行没有 workspace（拒绝）。
   */
  workspacePath(identity: RunIdentity): string | null;
  /** SFTP 单次操作超时；缺省 {@link SSH_SFTP_OP_TIMEOUT_MS}（测试用短值）。 */
  timeoutMs?: number | undefined;
  /** 目录列表条目上限；缺省 {@link SSH_SFTP_LIST_MAX_ENTRIES}（测试用短值）。 */
  listMaxEntries?: number | undefined;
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
    case 'SSH_NETWORK_DISABLED':
      return '该员工的网络策略为「完全断网」，不能传输文件';
    case 'SSH_SECRET_IN_COMMAND':
      return '路径或原因里包含密钥材料，已拒绝（不要把私钥 / 密码 / 口令放进对话或参数）';
    case 'SSH_APPROVAL_TIMEOUT':
      return '等待用户批准文件传输超时（30 分钟），本次未传输';
    case 'SSH_GRANT_INVALID':
      return '主机或授权状态在批准后发生变化，本次未传输';
    case 'SSH_OUTPUT_LIMIT':
      return `文件超过单次传输上限（${SSH_SFTP_MAX_FILE_BYTES} 字节），本次未传输`;
    case 'SSH_TIMEOUT':
      return '文件传输超时或已取消';
    case 'SSH_AUTH_FAILED':
      return 'SSH 认证失败，请检查用户名与凭据';
    case 'SSH_CONNECT_FAILED':
      return '无法连接到 SSH 主机';
    default:
      return 'SSH 文件传输失败';
  }
}

function sshError(code: string): AppError {
  return new AppError(code, safeMessageOf(code));
}

/** `stat` / `readdir` 的 SFTP 状态码（ssh2 把 STATUS 码放在 `error.code`）。 */
function sftpStatusCodeOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : undefined;
}

/**
 * 规范化远端路径（grant 的 action hash 用）：合并重复 `/`、去掉尾部 `/`（root
 * 保留 `/`）。不做 `..` 解析——含 `..` 的路径在入参校验阶段就被拒绝。
 */
export function normalizeSshSftpRemotePath(remotePath: string): string {
  const collapsed = remotePath.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/**
 * grant 的 `action_hash`（§4.5 / §9.2）：read = `sftp_read\0` + 规范化远端路径；
 * write 额外绑定 `overwrite`（覆盖已有文件与新建是不同授权）。
 */
export function sshSftpGrantHash(
  verb: 'sftp_read' | 'sftp_write',
  remotePath: string,
  overwrite = false,
): string {
  const normalized = normalizeSshSftpRemotePath(remotePath);
  if (verb === 'sftp_read') return sha256Hex(`sftp_read\u0000${normalized}`);
  return sha256Hex(`sftp_write\u0000${normalized}\u0000${overwrite ? 'overwrite' : 'create'}`);
}

/** 远端路径入参校验：绝对 POSIX、无控制字符、无 `..` 段；文件目标不能以 `/` 结尾。 */
export function assertSshSftpRemotePath(remotePath: string, file: boolean): void {
  if (remotePath.length === 0 || remotePath.length > SSH_SFTP_REMOTE_PATH_MAX_CHARS) {
    throw new AppError(
      'INVALID_INPUT',
      `remote_path 必须是 1–${SSH_SFTP_REMOTE_PATH_MAX_CHARS} 个字符`,
    );
  }
  if (!ABSOLUTE_POSIX_PATH.test(remotePath)) {
    throw new AppError('INVALID_INPUT', 'remote_path 必须是绝对 POSIX 路径（以 / 开头）');
  }
  if (remotePath.split('/').includes('..')) {
    throw new AppError('INVALID_INPUT', 'remote_path 不能包含 .. 路径段');
  }
  if (file && (remotePath === '/' || remotePath.endsWith('/'))) {
    throw new AppError('INVALID_INPUT', 'remote_path 必须是文件路径（不能是目录或 /）');
  }
}

/** 大小写不敏感平台（macOS / Windows）的路径比较归一化（与网关同一口径）。 */
function normalizeForCompare(target: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? target.toLowerCase()
    : target;
}

/** Download directory run id segment: never a path separator / traversal. */
function safeRunSegment(runId: string): string {
  const cleaned = runId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
  return cleaned.length === 0 || cleaned === '.' || cleaned === '..' ? 'run' : cleaned;
}

/**
 * Local filename of a remote basename: strips path separators / control chars /
 * Windows-reserved characters and names, caps the length. Never returns `.` /
 * `..` / an empty string, so the final path always stays inside the run dir.
 */
export function safeDownloadBaseName(remotePath: string): string {
  const last = remotePath.replace(/\/+$/, '').split('/').pop() ?? '';
  let name = last
    // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (name.length === 0 || name === '.' || name === '..') name = 'download';
  if (name.length > DOWNLOAD_NAME_MAX_CHARS) {
    const suffix = path.extname(name).slice(0, 32);
    name = name.slice(0, DOWNLOAD_NAME_MAX_CHARS - suffix.length) + suffix;
  }
  const stem = name.split('.')[0]!.toUpperCase();
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) name = `_${name}`;
  return name;
}

/** `stem-1.ext` / `stem-2.ext` …（index 0 = 原名）。 */
function nameWithIndex(base: string, index: number): string {
  if (index === 0) return base;
  const ext = path.extname(base);
  const stem = ext.length > 0 ? base.slice(0, -ext.length) : base;
  return `${stem}-${index}${ext}`;
}

/** mtime 秒 → 毫秒（无 / 非法时 0）。 */
function mtimeMsOf(attrs: { mtime?: unknown }): number {
  const seconds = typeof attrs.mtime === 'number' ? attrs.mtime : 0;
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.floor(seconds * 1000);
}

/** `readdir` entry type from client `Stats` methods, falling back to mode bits. */
function entryTypeOf(attrs: {
  mode?: number;
  isDirectory?: () => boolean;
  isFile?: () => boolean;
}): SshSftpEntry['type'] {
  if (typeof attrs.isDirectory === 'function' && attrs.isDirectory()) return 'dir';
  if (typeof attrs.isFile === 'function' && attrs.isFile()) return 'file';
  const mode = typeof attrs.mode === 'number' ? attrs.mode : 0;
  if ((mode & 0o170000) === 0o040000) return 'dir';
  if ((mode & 0o170000) === 0o100000) return 'file';
  return 'other';
}

/** Same jump chain: order, ids and the identity fields that decide the route. */
function sameChain(a: readonly SshHostRow[], b: readonly SshHostRow[]): boolean {
  return (
    a.length === b.length &&
    a.every((hop, index) => {
      const other = b[index]!;
      return (
        hop.id === other.id &&
        hop.host === other.host &&
        hop.port === other.port &&
        hop.username === other.username &&
        hop.authMethod === other.authMethod
      );
    })
  );
}

function chainHopsOf(chain: readonly SshHostRow[]): SshExpectedChainHop[] {
  return chain.map((hop) => ({
    hostId: hop.id,
    host: hop.host,
    port: hop.port,
    username: hop.username,
  }));
}

/** SFTP op timeout: default 120 s; tests may pass a short positive value. */
function resolveTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return SSH_SFTP_OP_TIMEOUT_MS;
  }
  return Math.min(Math.floor(value), SSH_SFTP_OP_TIMEOUT_MS);
}

/** List cap: default 5000; tests may pass a short positive value. */
function resolveListMax(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return SSH_SFTP_LIST_MAX_ENTRIES;
  }
  return Math.min(Math.floor(value), SSH_SFTP_LIST_MAX_ENTRIES);
}

export class SshSftpService {
  readonly #deps: SshSftpServiceDeps;
  readonly #timeoutMs: number;
  readonly #listMaxEntries: number;

  constructor(deps: SshSftpServiceDeps) {
    this.#deps = deps;
    this.#timeoutMs = resolveTimeout(deps.timeoutMs);
    this.#listMaxEntries = resolveListMax(deps.listMaxEntries);
  }

  // --- list -----------------------------------------------------------------------

  /**
   * List one remote directory (non-recursive). Read-only: no approval, no grant;
   * still audited (`ssh_sftp_list`) with path + entry count only.
   */
  async list(
    identity: RunIdentity,
    input: { hostId: string; path: string },
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SshSftpListOutput> {
    assertSshSftpRemotePath(input.path, false);
    const { host, chain } = await this.#authorize(identity, input.hostId, { taskOnly: false });
    this.#assertNoSecret(input.path);
    const botId = identity.botId!;
    const auditPath = this.#deps.secrets.redact(input.path);
    const startedAt = this.#deps.clock.now();
    const lease = await this.#deps.broker.openSftp(botId, host.id, {
      expectedChain: chainHopsOf(chain),
      timeoutMs: this.#timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    try {
      const stats = await this.#remoteStat(lease, input.path, options.signal);
      if (!stats.isDirectory()) {
        throw new AppError('INVALID_INPUT', '列目录的 path 必须是远端目录');
      }
      const entries = await this.#readDir(lease, input.path, options.signal);
      const truncated = entries.length > this.#listMaxEntries;
      const visible = truncated ? entries.slice(0, this.#listMaxEntries) : entries;
      await this.#audit('ssh_sftp_list', {
        botId,
        hostId: host.id,
        conversationId: identity.conversationId,
        runId: identity.runId,
        path: auditPath,
        entryCount: visible.length,
        truncated,
        chainHostIds: chain.map((hop) => hop.id),
        durationMs: this.#deps.clock.now() - startedAt,
      });
      return { path: input.path, entries: visible, truncated };
    } catch (error) {
      const stable = this.#stableError(error);
      await this.#audit('ssh_sftp_list', {
        botId,
        hostId: host.id,
        conversationId: identity.conversationId,
        runId: identity.runId,
        path: auditPath,
        entryCount: 0,
        truncated: false,
        chainHostIds: chain.map((hop) => hop.id),
        durationMs: this.#deps.clock.now() - startedAt,
        errorCode: stable.code,
      });
      throw stable;
    } finally {
      lease.close();
    }
  }

  // --- read (download) ------------------------------------------------------------

  /**
   * Download one remote file into `<workspace>/.ssh-transfers/<runId>/`. Requires
   * the `ssh_sftp` approval or a `sftp_read` grant for the normalized path.
   */
  async read(
    identity: RunIdentity,
    input: { hostId: string; remotePath: string; reason: string },
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SshSftpReadOutput> {
    assertSshSftpRemotePath(input.remotePath, true);
    const reason = this.#reasonOf(input.reason);
    const { host, chain } = await this.#authorize(identity, input.hostId, { taskOnly: true });
    this.#assertNoSecret(input.remotePath);
    this.#assertNoSecret(reason);
    const botId = identity.botId!;
    const workspace = this.#workspaceOf(identity);
    const localPath = path.join(
      workspace,
      SSH_SFTP_TRANSFER_DIR,
      safeRunSegment(identity.runId),
      safeDownloadBaseName(input.remotePath),
    );

    // Remote metadata first: non-directory + size cap before a card is shown.
    const preLease = await this.#deps.broker.openSftp(botId, host.id, {
      expectedChain: chainHopsOf(chain),
      timeoutMs: this.#timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    let remoteSize: number | undefined;
    try {
      const stats = await this.#remoteStat(preLease, input.remotePath, options.signal);
      if (stats.isDirectory()) {
        throw new AppError('INVALID_INPUT', 'remote_path 必须是文件，不能是目录');
      }
      remoteSize = typeof stats.size === 'number' ? stats.size : undefined;
      if (remoteSize !== undefined && remoteSize > SSH_SFTP_MAX_FILE_BYTES) {
        throw sshError('SSH_OUTPUT_LIMIT');
      }
    } finally {
      preLease.close();
    }
    if (options.signal?.aborted === true) throw sshError('SSH_TIMEOUT');

    const actionHash = sshSftpGrantHash('sftp_read', input.remotePath);
    const taintBefore = await this.#taintOf(botId, identity.conversationId);
    const { approvedBy, approvalId, grantId, tainted } = await this.#authorizeTransfer({
      identity,
      botId,
      host,
      chain,
      taintBefore,
      routineEligible: this.#routineEligible(host),
      verb: 'sftp_read',
      actionHash,
      actionPreview: `下载 ${input.remotePath}`,
      payload: this.#approvalPayload({
        host,
        chain,
        operation: 'read',
        remotePath: input.remotePath,
        overwrite: false,
        localPath,
        ...(remoteSize !== undefined ? { sizeBytes: remoteSize } : {}),
        reason,
        taint: taintBefore,
      }),
      durations:
        !taintBefore && this.#routineEligible(host) ? ['once', 'conversation', 'bot'] : ['once'],
      signal: options.signal,
    });

    const startedAt = this.#deps.clock.now();
    let sizeBytes = 0;
    let lease: SshSftpLease | null = null;
    let downloadedPath: string | undefined;
    try {
      lease = await this.#deps.broker.openSftp(botId, host.id, {
        expectedChain: chainHopsOf(chain),
        timeoutMs: this.#timeoutMs,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      // A pre-existing `.ssh-transfers` / run dir that is a symlink must not move
      // the download outside the workspace (same rule as uploads).
      const transferRoot = path.join(workspace, SSH_SFTP_TRANSFER_DIR);
      const transferRootResolved = resolveStandingPath(transferRoot);
      if (!this.#insideWorkspace(identity, transferRootResolved)) {
        throw new AppError('INVALID_INPUT', '.ssh-transfers 指向 workspace 之外，已拒绝下载');
      }
      const runDir = path.join(transferRootResolved, safeRunSegment(identity.runId));
      await mkdir(runDir, { recursive: true, mode: 0o700 });
      const runDirResolved = resolveStandingPath(runDir);
      if (!this.#insideWorkspace(identity, runDirResolved)) {
        throw new AppError('INVALID_INPUT', '下载目录指向 workspace 之外，已拒绝下载');
      }
      await chmod(transferRootResolved, 0o700).catch(() => undefined);
      await chmod(runDirResolved, 0o700).catch(() => undefined);
      const target = await this.#openDownloadTarget(runDirResolved, path.basename(localPath));
      downloadedPath = target.path;
      try {
        const remote = lease.sftp.createReadStream(input.remotePath, { highWaterMark: 64 * 1024 });
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            sizeBytes += chunk.length;
            if (sizeBytes > SSH_SFTP_MAX_FILE_BYTES) {
              callback(new AppError('SSH_OUTPUT_LIMIT', safeMessageOf('SSH_OUTPUT_LIMIT')));
              return;
            }
            callback(null, chunk);
          },
        });
        const guard = this.#guardTransfer(options.signal, [remote, target.stream]);
        try {
          await pipeline(remote, limiter, target.stream);
        } catch (error) {
          target.stream.destroy();
          await unlink(target.path).catch(() => undefined);
          throw this.#transferFailure(
            error,
            options.signal,
            'SSH_CONNECT_FAILED',
            guard.timedOut(),
          );
        } finally {
          guard.remove();
        }
        await chmod(target.path, 0o600).catch(() => undefined);
      } catch (error) {
        target.stream.destroy();
        await unlink(target.path).catch(() => undefined);
        throw error;
      }
      const auditDetail = {
        botId,
        hostId: host.id,
        conversationId: identity.conversationId,
        runId: identity.runId,
        remotePath: this.#deps.secrets.redact(input.remotePath),
        localPath: target.path,
        sizeBytes,
        chainHostIds: chain.map((hop) => hop.id),
        durationMs: this.#deps.clock.now() - startedAt,
        approvedBy,
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(grantId !== undefined ? { grantId } : {}),
        tainted,
      };
      await this.#audit('ssh_sftp_read', auditDetail);
      return {
        localPath: target.path,
        sizeBytes,
        truncated: false,
        approvedBy,
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(grantId !== undefined ? { grantId } : {}),
        tainted,
      };
    } catch (error) {
      const stable = this.#stableError(error);
      await this.#audit('ssh_sftp_read', {
        botId,
        hostId: host.id,
        conversationId: identity.conversationId,
        runId: identity.runId,
        remotePath: this.#deps.secrets.redact(input.remotePath),
        localPath: downloadedPath ?? localPath,
        sizeBytes,
        chainHostIds: chain.map((hop) => hop.id),
        durationMs: this.#deps.clock.now() - startedAt,
        approvedBy,
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(grantId !== undefined ? { grantId } : {}),
        tainted,
        errorCode: stable.code,
      });
      throw stable;
    } finally {
      lease?.close();
    }
  }

  // --- write (upload) -------------------------------------------------------------

  /**
   * Upload one workspace file. The source must be a regular file whose realpath +
   * hard links stay inside the current run's workspace; `overwrite=false` refuses
   * an existing remote entry (checked before the card and again via `wx`).
   */
  async write(
    identity: RunIdentity,
    input: {
      hostId: string;
      localPath: string;
      remotePath: string;
      overwrite?: boolean | undefined;
      reason: string;
    },
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SshSftpWriteOutput> {
    assertSshSftpRemotePath(input.remotePath, true);
    const reason = this.#reasonOf(input.reason);
    const { host, chain } = await this.#authorize(identity, input.hostId, { taskOnly: true });
    this.#assertNoSecret(input.remotePath);
    this.#assertNoSecret(reason);
    const botId = identity.botId!;
    const overwrite = input.overwrite === true;
    const local = await this.#requireWorkspaceFile(identity, input.localPath);

    // Remote existence check before the card: an overwrite=false upload to an
    // existing path is a user error, not worth an approval round-trip.
    if (!overwrite) {
      const preLease = await this.#deps.broker.openSftp(botId, host.id, {
        expectedChain: chainHopsOf(chain),
        timeoutMs: this.#timeoutMs,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      try {
        if (await this.#remoteExists(preLease, input.remotePath, options.signal)) {
          throw new AppError('INVALID_INPUT', '远端文件已存在；需要覆盖时把 overwrite 设为 true');
        }
      } finally {
        preLease.close();
      }
    }
    if (options.signal?.aborted === true) throw sshError('SSH_TIMEOUT');

    const actionHash = sshSftpGrantHash('sftp_write', input.remotePath, overwrite);
    const taintBefore = await this.#taintOf(botId, identity.conversationId);
    const routineEligible = this.#routineEligible(host);
    const { approvedBy, approvalId, grantId, tainted } = await this.#authorizeTransfer({
      identity,
      botId,
      host,
      chain,
      taintBefore,
      routineEligible,
      verb: 'sftp_write',
      actionHash,
      // Overwrite vs create are different grants: the preview says which one.
      actionPreview: `${overwrite ? '覆盖上传' : '上传'} ${input.remotePath}`,
      payload: this.#approvalPayload({
        host,
        chain,
        operation: 'write',
        remotePath: input.remotePath,
        overwrite,
        localPath: local.path,
        sizeBytes: local.size,
        reason,
        taint: taintBefore,
      }),
      durations: !taintBefore && routineEligible ? ['once', 'conversation', 'bot'] : ['once'],
      signal: options.signal,
    });

    const startedAt = this.#deps.clock.now();
    let sizeBytes = 0;
    let lease: SshSftpLease | null = null;
    let freshLocal: { path: string; size: number } | null = null;
    let createdExclusive = false;
    try {
      // Re-resolve the source after the approval: a file replaced while the card
      // waited must not be uploaded under the old card.
      freshLocal = await this.#requireWorkspaceFile(identity, input.localPath);
      lease = await this.#deps.broker.openSftp(botId, host.id, {
        expectedChain: chainHopsOf(chain),
        timeoutMs: this.#timeoutMs,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      // overwrite=true never opens the target directly: write a sibling temp file
      // and rename it over the target only after the bytes are complete. A failed
      // upload can therefore never truncate / delete the original.
      const uploadPath = overwrite ? this.#sftpTempPath(input.remotePath) : input.remotePath;
      const remote = lease.sftp.createWriteStream(uploadPath, { flags: 'wx', mode: 0o600 });
      // Only a successful exclusive creation may be cleaned up on failure. An
      // EEXIST (remote file appeared while the card waited) leaves it untouched.
      remote.once('open', () => {
        createdExclusive = true;
      });
      const localStream = createReadStream(freshLocal.path);
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          sizeBytes += chunk.length;
          if (sizeBytes > SSH_SFTP_MAX_FILE_BYTES) {
            callback(
              new AppError(
                'INVALID_INPUT',
                `本地文件超过单次上传上限（${SSH_SFTP_MAX_FILE_BYTES} 字节）`,
              ),
            );
            return;
          }
          callback(null, chunk);
        },
      });
      const guard = this.#guardTransfer(options.signal, [localStream, remote]);
      try {
        await pipeline(localStream, limiter, remote);
      } catch (error) {
        const timedOut = guard.timedOut();
        // A timed-out transfer has already lost the channel; attempting an
        // unlink would just block again. The target original is never touched.
        if (createdExclusive && !timedOut) {
          await this.#remoteUnlink(lease, uploadPath);
        }
        throw this.#transferFailure(error, options.signal, 'SSH_CONNECT_FAILED', timedOut);
      } finally {
        guard.remove();
      }
      if (overwrite) {
        try {
          await this.#remoteRename(lease, uploadPath, input.remotePath, options.signal);
        } catch (error) {
          // Rename failed: delete only the temp file. The original target was
          // never opened / truncated, so it stays intact. A timeout already
          // closed the channel, so a cleanup attempt would just block again.
          const timedOut = error instanceof AppError && error.code === 'SSH_TIMEOUT';
          if (createdExclusive && !timedOut) await this.#remoteUnlink(lease, uploadPath);
          throw error;
        }
      }
      const auditDetail = {
        botId,
        hostId: host.id,
        conversationId: identity.conversationId,
        runId: identity.runId,
        remotePath: this.#deps.secrets.redact(input.remotePath),
        localPath: freshLocal.path,
        sizeBytes,
        overwrite,
        chainHostIds: chain.map((hop) => hop.id),
        durationMs: this.#deps.clock.now() - startedAt,
        approvedBy,
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(grantId !== undefined ? { grantId } : {}),
        tainted,
      };
      await this.#audit('ssh_sftp_write', auditDetail);
      return {
        remotePath: input.remotePath,
        sizeBytes,
        overwritten: overwrite,
        approvedBy,
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(grantId !== undefined ? { grantId } : {}),
        tainted,
      };
    } catch (error) {
      const stable = this.#stableError(error);
      await this.#audit('ssh_sftp_write', {
        botId,
        hostId: host.id,
        conversationId: identity.conversationId,
        runId: identity.runId,
        remotePath: this.#deps.secrets.redact(input.remotePath),
        localPath: freshLocal?.path ?? local.path,
        sizeBytes,
        overwrite,
        chainHostIds: chain.map((hop) => hop.id),
        durationMs: this.#deps.clock.now() - startedAt,
        approvedBy,
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(grantId !== undefined ? { grantId } : {}),
        tainted,
        errorCode: stable.code,
      });
      throw stable;
    } finally {
      lease?.close();
    }
  }

  // --- authorization --------------------------------------------------------------

  /**
   * Bot + host + plugin + binding + trust + network gate. `taskOnly` adds the
   * `loopType === 'task'` requirement (read / write; list stays usable in turns).
   */
  async #authorize(
    identity: RunIdentity,
    hostId: string,
    options: { taskOnly: boolean },
  ): Promise<{ host: SshHostRow; chain: SshHostRow[] }> {
    if (options.taskOnly && identity.loopType !== 'task') {
      throw new AppError('RUN_READ_ONLY', '当前执行是只读的（ssh_sftp 文件传输）');
    }
    const botId = identity.botId;
    if (botId === null) throw sshError('SSH_HOST_FORBIDDEN');
    const bot = await this.#deps.bots.get(botId);
    if (bot === null || bot.status !== 'active') throw sshError('SSH_HOST_FORBIDDEN');
    const host = await this.#deps.hosts.get(hostId);
    if (host === null) throw sshError('SSH_HOST_UNKNOWN');
    if (!(await this.#deps.sshPluginActive(botId, identity.conversationId))) {
      throw sshError('SSH_HOST_FORBIDDEN');
    }
    if (!(await this.#deps.hosts.isBound(botId, hostId))) {
      throw sshError('SSH_HOST_FORBIDDEN');
    }
    if (host.verifiedAt === null) throw sshError('SSH_HOST_UNVERIFIED');
    if ((await this.#deps.networkPolicyOf(botId)) === 'none') {
      throw sshError('SSH_NETWORK_DISABLED');
    }
    return { host, chain: await this.#jumpChainOf(host.id) };
  }

  /**
   * Approval / grant branch shared by read + write, in the same order as exec:
   *
   * 1. taint decided BEFORE the grant lookup;
   * 2. grant only consulted when the routine gate passed;
   * 3. user decision → post-decision re-check → `noteUsed` (grant) → grant creation.
   *
   * Returns the effective authorization source; the caller only transfers after
   * this resolves.
   */
  async #authorizeTransfer(input: {
    identity: RunIdentity;
    botId: string;
    host: SshHostRow;
    chain: SshHostRow[];
    taintBefore: TaintState | null;
    routineEligible: boolean;
    verb: SshGrantVerb;
    actionHash: string;
    actionPreview: string;
    payload: Record<string, unknown>;
    durations: ApprovalDuration[];
    signal: AbortSignal | undefined;
  }): Promise<{
    approvedBy: SshSftpApprovedBy;
    approvalId?: string;
    grantId?: string;
    tainted: boolean;
  }> {
    const tainted = input.taintBefore !== null;
    const eligible = !tainted && input.routineEligible;
    const grant: SshGrantRow | null = eligible
      ? await this.#deps.grants.find({
          botId: input.botId,
          hostId: input.host.id,
          verb: input.verb,
          actionHash: input.actionHash,
          conversationId: input.identity.conversationId,
        })
      : null;

    let approvedBy: SshSftpApprovedBy;
    let approvalId: string | undefined;
    let grantId: string | undefined;
    let decided: ApprovalOutcome | null = null;
    if (grant !== null) {
      approvedBy = 'grant';
      grantId = grant.id;
    } else {
      // Parse before the card: a strict-object drift is not a card.
      const payload = this.#validatedPayload(input.payload, input.durations);
      decided = await this.#deps.approvals.request(
        input.identity,
        'ssh_sftp',
        payload,
        input.signal !== undefined ? { signal: input.signal } : {},
      );
      if (decided.expired === true) throw sshError('SSH_APPROVAL_TIMEOUT');
      if (decided.decision !== 'approved') {
        throw new AppError('APPROVAL_DENIED', '用户拒绝或取消了该文件传输');
      }
      // 自动批准只接受决策模型的「无需弹卡」判定（via = 'decision'）或完全控制
      // （bypass）档的内置放行（via = 'bypass'）；其它来源的 autoApproved 仍按
      // fail closed 拒绝。
      const via = decided.approval.decision?.via;
      const decidedByModel = via === 'decision';
      const decidedByBypass = via === 'bypass';
      if (decided.approval.autoApproved === true && !decidedByModel && !decidedByBypass) {
        this.#deps.logger.warn(
          { botId: input.botId, hostId: input.host.id, approvalId: decided.approval.id },
          'ssh_sftp was auto-approved; refusing to transfer',
        );
        throw sshError('SSH_GRANT_INVALID');
      }
      approvedBy = decidedByModel ? 'decision' : decidedByBypass ? 'bypass' : 'user';
      approvalId = decided.approval.id;
    }

    // Decision aftermath: re-check the world (taint included), then record use /
    // create the grant.
    await this.#assertStillAuthorized(input.identity, input.host, input.chain, input.taintBefore);
    if (grant !== null) {
      const used = await this.#deps.grants.noteUsed(grant.id);
      if (!used) throw sshError('SSH_GRANT_INVALID');
    }
    if (decided !== null && eligible) {
      const chosen = decided.approval.decision?.duration;
      const conversationId = input.identity.conversationId;
      const persist = async (scope: string | null): Promise<void> => {
        const created = await this.#deps.grants.create({
          botId: input.botId,
          hostId: input.host.id,
          conversationId: scope,
          verb: input.verb,
          actionHash: input.actionHash,
          actionPreview: input.actionPreview.slice(0, ACTION_PREVIEW_MAX_CHARS),
          approvalId: approvalId ?? null,
        });
        grantId = created.id;
      };
      if (chosen === 'conversation' && conversationId !== null) await persist(conversationId);
      else if (chosen === 'bot') await persist(null);
    }
    return {
      approvedBy,
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(grantId !== undefined ? { grantId } : {}),
      tainted,
    };
  }

  /**
   * Post-decision re-check: the host identity the card showed, the same jump
   * chain (identities included), the binding / plugin / trust / network state
   * must all still hold. Anything else is `SSH_GRANT_INVALID`.
   */
  async #assertStillAuthorized(
    identity: RunIdentity,
    host: SshHostRow,
    chain: readonly SshHostRow[],
    taintBefore: TaintState | null,
  ): Promise<void> {
    const botId = identity.botId;
    if (botId === null) throw sshError('SSH_GRANT_INVALID');
    const bot = await this.#deps.bots.get(botId);
    if (bot === null || bot.status !== 'active') throw sshError('SSH_GRANT_INVALID');
    const fresh = await this.#deps.hosts.get(host.id);
    if (fresh === null) throw sshError('SSH_GRANT_INVALID');
    if (
      fresh.host !== host.host ||
      fresh.port !== host.port ||
      fresh.username !== host.username ||
      fresh.authMethod !== host.authMethod
    ) {
      throw sshError('SSH_GRANT_INVALID');
    }
    if (fresh.verifiedAt === null) throw sshError('SSH_GRANT_INVALID');
    let chainAfter: SshHostRow[];
    try {
      chainAfter = await this.#jumpChainOf(host.id);
    } catch {
      throw sshError('SSH_GRANT_INVALID');
    }
    if (!sameChain(chain, chainAfter)) throw sshError('SSH_GRANT_INVALID');
    if (!(await this.#deps.hosts.isBound(botId, host.id))) throw sshError('SSH_GRANT_INVALID');
    if (!(await this.#deps.sshPluginActive(botId, identity.conversationId))) {
      throw sshError('SSH_GRANT_INVALID');
    }
    if ((await this.#deps.networkPolicyOf(botId)) === 'none') {
      throw sshError('SSH_GRANT_INVALID');
    }
    // A conversation that became tainted while the card waited is an outgoing
    // channel change: the approval no longer covers it (D140-3 / §9.4).
    const taintAfter = await this.#taintOf(botId, identity.conversationId);
    if (taintBefore === null && taintAfter !== null) throw sshError('SSH_GRANT_INVALID');
  }

  // --- internals ------------------------------------------------------------------

  /** Jump hosts in connection order; every hop live + `verified_at` non-null. */
  async #jumpChainOf(hostId: string): Promise<SshHostRow[]> {
    const jumpIds = await this.#deps.hosts.listJumps(hostId);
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

  /** SFTP 的例行门：没有命令可扫，只拒绝 root（大小写不敏感）。 */
  #routineEligible(host: SshHostRow): boolean {
    return host.username.trim().toLowerCase() !== 'root';
  }

  async #taintOf(botId: string, conversationId: string | null): Promise<TaintState | null> {
    return (await this.#deps.taint?.guard(botId, conversationId)) ?? null;
  }

  #reasonOf(reason: string): string {
    const value = reason.trim();
    if (value.length === 0 || value.length > SSH_SFTP_REASON_MAX_CHARS) {
      throw new AppError('INVALID_INPUT', `reason 必须是 1–${SSH_SFTP_REASON_MAX_CHARS} 个字符`);
    }
    return value;
  }

  #workspaceOf(identity: RunIdentity): string {
    const workspace = this.#deps.workspacePath(identity);
    if (workspace === null) {
      throw new AppError('INVALID_INPUT', '当前执行没有可用的 workspace');
    }
    return workspace;
  }

  /** `target` (already resolved) must stay inside the identity's workspace. */
  #insideWorkspace(identity: RunIdentity, target: string): boolean {
    const workspace = this.#deps.workspacePath(identity);
    if (workspace === null) return false;
    return isInsidePath(
      normalizeForCompare(target),
      normalizeForCompare(resolveStandingPath(workspace)),
    );
  }

  /** Known secret value / private-key header in a path or reason → refuse. */
  #assertNoSecret(text: string): void {
    if (PRIVATE_KEY_HEADER.test(text) || this.#deps.secrets.redact(text) !== text) {
      throw sshError('SSH_SECRET_IN_COMMAND');
    }
  }

  #approvalPayload(input: {
    host: SshHostRow;
    chain: readonly SshHostRow[];
    operation: 'read' | 'write';
    remotePath: string;
    overwrite: boolean;
    localPath: string;
    sizeBytes?: number | undefined;
    reason: string;
    taint: TaintState | null;
  }): Record<string, unknown> {
    return {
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
      operation: input.operation,
      remotePath: input.remotePath,
      overwrite: input.overwrite,
      localPath: input.localPath,
      ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
      reason: input.reason,
      ...(input.taint !== null
        ? { tainted: true as const, taintedSince: input.taint.firstAt }
        : {}),
    };
  }

  /**
   * Sibling temp path for an overwrite upload: `<remote>.kepcup-tmp-<random>`.
   * Same directory, so the final `rename` is a same-filesystem metadata update.
   */
  #sftpTempPath(remotePath: string): string {
    const suffix = `.kepcup-tmp-${randomBytes(8).toString('hex')}`;
    if (remotePath.length + suffix.length > SSH_SFTP_REMOTE_PATH_MAX_CHARS) {
      throw new AppError('INVALID_INPUT', '远端路径太长，无法为覆盖上传创建临时文件');
    }
    return `${remotePath}${suffix}`;
  }

  /** Parse + stamp durations; a contract drift fails before the card is created. */
  #validatedPayload(
    payload: Record<string, unknown>,
    durations: ApprovalDuration[],
  ): Record<string, unknown> {
    const stamped = { ...payload, durations };
    const parsed = sshSftpApprovalPayloadSchema.safeParse(stamped);
    if (!parsed.success) {
      throw new AppError('INTERNAL', '文件传输审批载荷不合法，本次未传输');
    }
    return stamped;
  }

  /**
   * Resolves an upload source inside the current workspace. Symlinks are
   * resolved first (a link pointing outside resolves outside and is refused);
   * external hard links are refused by inode scan; non-regular files are refused.
   */
  async #requireWorkspaceFile(
    identity: RunIdentity,
    localPath: string,
  ): Promise<{ path: string; size: number }> {
    if (localPath.length === 0 || localPath.length > 4096) {
      throw new AppError('INVALID_INPUT', 'local_path 必须是 1–4096 个字符');
    }
    // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
    if (/[\u0000-\u001f\u007f]/.test(localPath)) {
      throw new AppError('INVALID_INPUT', 'local_path 不能包含控制字符');
    }
    const workspace = this.#workspaceOf(identity);
    const workspaceResolved = resolveStandingPath(workspace);
    const absolute = path.isAbsolute(localPath)
      ? path.resolve(localPath)
      : path.resolve(workspace, localPath);
    const resolved = resolveStandingPath(absolute);
    if (!isInsidePath(normalizeForCompare(resolved), normalizeForCompare(workspaceResolved))) {
      throw new AppError('INVALID_INPUT', 'local_path 必须在当前任务的 workspace 内');
    }
    if (hasExternalHardlink(resolved, workspaceResolved)) {
      throw new AppError('INVALID_INPUT', 'local_path 存在指向 workspace 之外的硬链接');
    }
    let stats;
    try {
      stats = await stat(resolved);
    } catch {
      throw new AppError('INVALID_INPUT', 'local_path 不存在或不可读');
    }
    if (!stats.isFile()) {
      throw new AppError('INVALID_INPUT', 'local_path 必须是普通文件（不能是目录 / 设备）');
    }
    if (stats.size > SSH_SFTP_MAX_FILE_BYTES) {
      throw new AppError(
        'INVALID_INPUT',
        `local_path 超过单次上传上限（${SSH_SFTP_MAX_FILE_BYTES} 字节）`,
      );
    }
    return { path: resolved, size: stats.size };
  }

  /**
   * Opens a new local download file with `wx` (never overwrite): a name collision
   * after the pre-approval check gets a numeric suffix instead.
   */
  async #openDownloadTarget(
    dir: string,
    base: string,
  ): Promise<{ stream: WriteStream; path: string }> {
    for (let index = 0; index < DOWNLOAD_NAME_ATTEMPTS; index += 1) {
      const candidate = path.join(dir, nameWithIndex(base, index));
      const stream = createWriteStream(candidate, { flags: 'wx', mode: 0o600 });
      try {
        await once(stream, 'open');
        return { stream, path: candidate };
      } catch (error) {
        stream.destroy();
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
    }
    throw new AppError('INVALID_INPUT', '下载目录里同名文件过多，无法分配新文件名');
  }

  /**
   * One SFTP request with an explicit deadline and run cancellation. On timeout /
   * abort the lease is closed (channel destroyed, session queue released) and
   * `SSH_TIMEOUT` is thrown; remote file names / messages never leak.
   */
  async #sftpOperation<T>(
    lease: SshSftpLease,
    signal: AbortSignal | undefined,
    start: (done: (error: unknown | undefined, value?: T) => void) => void,
  ): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: (() => void) | null = null;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (abortListener !== null && signal !== undefined) {
          signal.removeEventListener('abort', abortListener);
          abortListener = null;
        }
      };
      const fail = (error: AppError, closeLease = false): void => {
        if (settled) return;
        settled = true;
        cleanup();
        // Timeout / abort destroys the channel; a remote status error does not
        // (the caller may still need the channel for cleanup such as unlink).
        if (closeLease) lease.close();
        reject(error);
      };
      const succeed = (value: T): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      timer = setTimeout(() => fail(sshError('SSH_TIMEOUT'), true), this.#timeoutMs);
      if (signal !== undefined) {
        abortListener = () => fail(sshError('SSH_TIMEOUT'), true);
        if (signal.aborted) {
          abortListener();
        } else {
          signal.addEventListener('abort', abortListener, { once: true });
        }
      }
      if (settled) return;
      try {
        start((error, value) => {
          if (error !== undefined) {
            fail(this.#remoteError(error));
            return;
          }
          succeed(value as T);
        });
      } catch {
        fail(sshError('SSH_CONNECT_FAILED'));
      }
    });
  }

  async #readDir(
    lease: SshSftpLease,
    remotePath: string,
    signal: AbortSignal | undefined,
  ): Promise<SshSftpEntry[]> {
    const list = await this.#sftpOperation<Array<{ filename: string; attrs: Stats }>>(
      lease,
      signal,
      (done) => {
        lease.sftp.readdir(remotePath, (error, entries) => {
          if (error !== undefined) {
            done(error);
            return;
          }
          done(undefined, entries as unknown as Array<{ filename: string; attrs: Stats }>);
        });
      },
    );
    return list
      .map((entry) => {
        const attrs = entry.attrs;
        const raw = typeof entry.filename === 'string' ? entry.filename : '';
        return {
          // Remote names can contain local known secrets; redact before they
          // reach the model's context.
          name: this.#deps.secrets.redact(raw),
          type: entryTypeOf(attrs),
          size: typeof attrs.size === 'number' ? attrs.size : 0,
          mtime: mtimeMsOf(attrs),
        } satisfies SshSftpEntry;
      })
      .filter((entry) => entry.name.length > 0 && entry.name !== '.' && entry.name !== '..')
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async #remoteStat(
    lease: SshSftpLease,
    remotePath: string,
    signal: AbortSignal | undefined,
  ): Promise<Stats> {
    return await this.#sftpOperation<Stats>(lease, signal, (done) => {
      lease.sftp.stat(remotePath, (error, stats) => done(error, stats));
    });
  }

  async #remoteExists(
    lease: SshSftpLease,
    remotePath: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    return await this.#sftpOperation<boolean>(lease, signal, (done) => {
      lease.sftp.lstat(remotePath, (error) => {
        if (error === undefined) {
          done(undefined, true);
          return;
        }
        if (sftpStatusCodeOf(error) === SFTP_STATUS.noSuchFile) {
          done(undefined, false);
          return;
        }
        done(error);
      });
    });
  }

  async #remoteRename(
    lease: SshSftpLease,
    from: string,
    to: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.#sftpOperation<void>(lease, signal, (done) => {
      lease.sftp.rename(from, to, (error) => done(error));
    });
  }

  /**
   * Best-effort cleanup. A hung unlink must not wedge the failure path: it closes
   * the lease after the op timeout and resolves without surfacing an error.
   */
  async #remoteUnlink(lease: SshSftpLease, remotePath: string): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        lease.close();
        done();
      }, this.#timeoutMs);
      try {
        lease.sftp.unlink(remotePath, () => done());
      } catch {
        done();
      }
    });
  }

  /** Maps an SFTP status error to a stable code without exposing remote text. */
  #remoteError(error: unknown): AppError {
    const status = sftpStatusCodeOf(error);
    if (status === SFTP_STATUS.noSuchFile) {
      return new AppError('INVALID_INPUT', '远端路径不存在');
    }
    if (status === SFTP_STATUS.permissionDenied) {
      return new AppError('INVALID_INPUT', '远端路径没有访问权限');
    }
    if (status === SFTP_STATUS.failure) {
      return new AppError('INVALID_INPUT', '远端路径不可访问');
    }
    return sshError('SSH_CONNECT_FAILED');
  }

  /**
   * Transfer deadline + run cancellation: destroy all streams after the op
   * timeout (or on abort), and report whether the deadline fired.
   */
  #guardTransfer(
    signal: AbortSignal | undefined,
    streams: Array<{ destroy(error?: Error): void }>,
  ): { timedOut: () => boolean; remove: () => void } {
    let expired = false;
    let removed = false;
    const destroyAll = (): void => {
      for (const stream of streams) {
        try {
          stream.destroy(new Error('sftp transfer stopped'));
        } catch {
          // Already gone.
        }
      }
    };
    const timer = setTimeout(() => {
      expired = true;
      destroyAll();
    }, this.#timeoutMs);
    const onAbort = (): void => destroyAll();
    if (signal !== undefined) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
      timedOut: () => expired,
      remove: () => {
        if (removed) return;
        removed = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      },
    };
  }

  /** Only AppError survives with its code; everything else is a stable failure. */
  #transferFailure(
    error: unknown,
    signal: AbortSignal | undefined,
    fallback: string,
    timedOut = false,
  ): AppError {
    if (error instanceof AppError) return error;
    if (timedOut || signal?.aborted === true) return sshError('SSH_TIMEOUT');
    const name = error instanceof Error ? error.name : typeof error;
    this.#deps.logger.warn({ errName: name }, 'unexpected ssh sftp transfer error');
    return sshError(fallback);
  }

  #stableError(error: unknown): AppError {
    if (error instanceof AppError) return error;
    const name = error instanceof Error ? error.name : typeof error;
    this.#deps.logger.warn({ errName: name }, 'unexpected ssh sftp error');
    return sshError('SSH_CONNECT_FAILED');
  }

  async #audit(action: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.#deps.audit.recordSystem(action, detail);
    } catch {
      // Audit failures never break an SFTP operation (same rule as the broker).
    }
  }
}
