import ssh2 from 'ssh2';
import type { Client, ClientChannel, ConnectConfig, Prompt, SFTPWrapper } from 'ssh2';
import {
  AppError,
  SSH_COMMAND_MAX_CHARS,
  SSH_CONNECT_TIMEOUT_MS,
  SSH_EXEC_DEFAULT_TIMEOUT_MS,
  SSH_EXEC_MAX_TIMEOUT_MS,
  SSH_IDLE_TIMEOUT_MS,
  SSH_KEEPALIVE_COUNT_MAX,
  SSH_KEEPALIVE_INTERVAL_MS,
  SSH_MAX_JUMP_DEPTH,
  SSH_MAX_SESSIONS,
  SSH_OUTPUT_MAX_BYTES,
  SSH_SFTP_OP_TIMEOUT_MS,
  type SshErrorCode,
  type SshHostStatus,
  type SshHostStatusPayload,
  type SshHostTestOutput,
} from '@kepcup/shared';
import type { SshHostRow, SshHostsService } from '../domain/ssh-hosts.js';
import type { Clock, TimerScheduler } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import { pluginInstanceSecretName } from '../plugins/instances.js';
import { assertSshExecCwd, buildRemoteCommand } from './command.js';
import {
  describePresentedHostKey,
  hostPortKey,
  type SshKnownHostsService,
  type SshKnownHostsVerifyResult,
} from './known-hosts.js';
import type {
  SshExecOptions,
  SshExecResult,
  SshExpectedChainHop,
  SshPresentedHostKey,
} from './types.js';

/**
 * SSH broker（D152，docs/design/65-ssh-ops.md §6 / §7）。
 *
 * 宿主进程内的唯一建连路径：
 * - 会话按 `(botId, hostId)` 隔离；同一会话内 exec 串行，不同主机并行；
 * - 连接懒建、keepalive、空闲 15 分钟断开；上限 {@link SSH_MAX_SESSIONS}；
 * - host key 在**认证前**校验：未 pin / 不匹配时 `hostVerifier` 返回 false，ssh2
 *   在 KEX 阶段终止连接，任何凭据都不会发送；
 * - 密钥只在建连路径短时从 `SecretsService` 取出，不缓存、不进日志 / 事件 / 错误
 *   details；错误只保留稳定码 + 安全文案；
 * - 超时 / 取消 / 输出超限都会销毁 channel；**不保证远端进程终止**（没有 PTY，
 *   远端进程可能继续运行）。
 *
 * 审批 / grant / 围栏 / 工具在工具层；broker 只提供 `probe` / `exec` /
 * `openSftp`（D152 Phase 5B：与会话共用链路，lease 期间串行）/ `disconnect*` /
 * `statusOf` 与设置页信任所需的 `probePresentedKey`。
 */

// --- errors / classification -------------------------------------------------------

/** Connect-phase failure carrying the status the event / test output must show. */
class SshConnectPhaseError extends AppError {
  readonly status: SshHostStatus;
  /** Audit-only details (key types / fingerprints, never key content). */
  readonly auditDetails: unknown;

  constructor(status: SshHostStatus, code: SshErrorCode, message: string, auditDetails?: unknown) {
    // The thrown error keeps only code + safe message (design §8.5); mismatch
    // expectations go to the audit log via `auditDetails`.
    super(code, message);
    this.status = status;
    this.auditDetails = auditDetails;
  }
}

function errorLevelOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('level' in error)) return undefined;
  const level = (error as { level?: unknown }).level;
  return typeof level === 'string' ? level : undefined;
}

function sshErrorCodeFor(error: unknown): SshErrorCode {
  switch (errorLevelOf(error)) {
    case 'client-authentication':
      return 'SSH_AUTH_FAILED';
    case 'client-timeout':
      return 'SSH_TIMEOUT';
    default:
      return 'SSH_CONNECT_FAILED';
  }
}

/**
 * Status-event detail for a failed chain open: the stable code plus the failing
 * jump's user-visible label (never a host key / command). The final host's own
 * failures keep just the code.
 */
function failureDetailOf(code: string, details?: { jumpLabel?: string }): string {
  return details?.jumpLabel !== undefined ? `${code}: 跳板 ${details.jumpLabel}` : code;
}

/** The identity fields that decide where one jump hop tunnels to. */
function hopIdentityOf(host: SshHostRow): SshExpectedChainHop {
  return { hostId: host.id, host: host.host, port: host.port, username: host.username };
}

/** SFTP open timeout: default host budget, clamped to 1 ms … 120 s (tests use short). */
function clampSftpTimeout(value: number | undefined): number {
  const requested = value ?? SSH_SFTP_OP_TIMEOUT_MS;
  if (!Number.isFinite(requested)) return SSH_SFTP_OP_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(requested), 1), SSH_SFTP_OP_TIMEOUT_MS);
}

/**
 * Whether the TCP connection behind an ssh2 client is still usable. Used to
 * distinguish "server refused the SFTP subsystem" (keep the SSH session) from
 * "the connection died" (drop it).
 */
function clientConnectionUsable(client: Client): boolean {
  const sock = (client as unknown as { _sock?: { writable?: boolean; destroyed?: boolean } })
    ._sock;
  return sock !== undefined && sock.writable === true && sock.destroyed !== true;
}

/**
 * Same chain, same order AND same connection identity (host / port / username).
 * Comparing ids only would let an edit of a jump's address or user slip past a
 * live session or a handshake that started under the old values.
 */
function sameChainHops(
  a: readonly SshExpectedChainHop[],
  b: readonly SshExpectedChainHop[],
): boolean {
  return (
    a.length === b.length &&
    a.every((hop, index) => {
      const other = b[index]!;
      return (
        hop.hostId === other.hostId &&
        hop.host === other.host &&
        hop.port === other.port &&
        hop.username === other.username
      );
    })
  );
}

function safeMessageFor(code: SshErrorCode): string {
  switch (code) {
    case 'SSH_AUTH_FAILED':
      return 'SSH 认证失败，请检查用户名与凭据';
    case 'SSH_TIMEOUT':
      return 'SSH 连接超时';
    case 'SSH_HOST_UNVERIFIED':
      return '主机密钥尚未验证，请先在设置页测试连接并信任指纹';
    case 'SSH_HOST_KEY_MISMATCH':
      return '主机密钥与已信任的指纹不一致，请先在设置页重新确认';
    case 'SSH_GRANT_INVALID':
      return '跳板链或授权状态已变更，本次未执行';
    case 'SSH_HOST_UNKNOWN':
      return 'SSH 主机不存在或已删除';
    case 'SSH_JUMP_INVALID':
      return '跳板链无效或跳板主机不可用';
    case 'SSH_OUTPUT_LIMIT':
      return '远程命令输出超过上限，执行已中断';
    case 'SSH_COMMAND_TOO_LONG':
      return '远程命令过长';
    default:
      return '无法连接到 SSH 主机';
  }
}

// --- sessions ----------------------------------------------------------------------

type SshCredential =
  | { kind: 'private_key'; privateKey: Buffer; passphrase: Buffer | null }
  | { kind: 'password'; password: string };

/**
 * ssh2 keeps the `connect()` config (password / private key / passphrase) for the
 * lifetime of the client. Once the session is ready we no longer need them: drop the
 * references so the broker does not keep credential material alive longer than the
 * authentication path. (JS/Buffers cannot be reliably zeroized; this only minimizes
 * the copies the broker itself controls.)
 */
function scrubSensitiveClientConfig(client: Client): void {
  const config = (client as Client & { config?: Record<string, unknown> }).config;
  if (config === undefined) return;
  delete config.password;
  delete config.privateKey;
  delete config.passphrase;
}

/**
 * Password auth must also answer keyboard-interactive prompts (many servers only
 * enable that method). `tryKeyboard: true` only advertises the method; without this
 * listener ssh2 would wait forever for prompt answers.
 *
 * The password lives in a clearable holder (not a closure-captured string) and the
 * listener is removed as soon as the handshake ends, so a ready session does not keep
 * the credential reachable through its event listeners.
 */

interface SshSession {
  botId: string;
  hostId: string;
  /** The FINAL hop's client (commands run here). */
  client: Client | null;
  /**
   * Every client of the connection, in connect order: jumps first, final host
   * last. Teardown is reverse order (final → closest jump → … → first jump).
   */
  clients: Client[];
  /**
   * Jump host ids of the live route (empty for a direct connection). A host
   * whose key / identity changes must drop sessions that go THROUGH it, not
   * only sessions where it is the final host.
   */
  chainHostIds: string[];
  /** Identity of the chain the live tunnel was opened with (empty = direct). */
  chainHops: SshExpectedChainHop[];
  status: SshHostStatus;
  /**
   * Once set, this session object must never connect or run a command again. Used to
   * close the connect-time revocation race: `#readyClient` awaits a handshake, and a
   * disconnect / identity change may remove the session while that await is pending.
   */
  closed: boolean;
  /** Serializes exec on this `(botId, hostId)`; connection attempts ride the queue too. */
  queue: Promise<void>;
  cancelIdle: (() => void) | null;
  lastUsedAt: number;
}

function sessionKeyOf(botId: string, hostId: string): string {
  // The bot id is `bot_…` and never empty, so a plain separator is unambiguous.
  return `${botId}\u0000${hostId}`;
}

/** Status sink shared by probe (botId null) and sessions (botId + hostId). */
type SshChainStatusReporter = (status: SshHostStatus, detail?: string) => void;

type SshHostVerifier = (keyBlob: Buffer, cb: (valid: boolean) => void) => void;

/**
 * Builds the ssh2 `hostVerifier` for one hop. `isFinal` distinguishes the
 * destination (reported as the host's own status) from a jump (failures name
 * the hop in `detail` / audit details, never key material).
 */
type SshHopVerifierFactory = (hop: SshHostRow, isFinal: boolean) => SshHostVerifier;

interface SshOpenChainResult {
  /** Connect order: jumps first, final host last (never empty). */
  clients: Client[];
  final: Client;
  /** The FINAL hop's known-hosts verify result (null = never presented a key). */
  finalVerify: SshKnownHostsVerifyResult | null;
}

// --- deps --------------------------------------------------------------------------

export interface SshBrokerDeps {
  hosts: SshHostsService;
  knownHosts: SshKnownHostsService;
  secrets: { getValue(name: string): Promise<string | null> };
  instances: {
    ownerOf(instanceId: string): Promise<{ pluginId: string; kind: string } | null>;
  };
  clock: Clock;
  logger: CoreLogger;
  timers: TimerScheduler;
  events: { emit(name: 'ssh.host_status', payload: SshHostStatusPayload): void };
  audit?: { recordSystem(action: string, detail: Record<string, unknown>): unknown } | undefined;
}

/**
 * One open SFTP subsystem channel leased from a broker session. The lease keeps
 * `(botId, hostId)` serialized until `close()`; closing the channel does not
 * close the SSH session (a later exec / SFTP call reuses it).
 */
export interface SshSftpLease {
  readonly sftp: SFTPWrapper;
  close(): void;
}

export class SshBroker {
  readonly #deps: SshBrokerDeps;
  readonly #sessions = new Map<string, SshSession>();
  /** keyboard-interactive listener cleanup per client (removed at ready / teardown). */
  readonly #keyboardCleanups = new WeakMap<Client, () => void>();

  constructor(deps: SshBrokerDeps) {
    this.#deps = deps;
  }

  // --- settings-page probing -------------------------------------------------------

  /**
   * `ssh.hosts.test`：沿该主机**自己的**跳板链探测 / 认证。
   *
   * - 每一跳按自己的 `host_id` + `host_port_key` 校验（§6.3 rule 5）；跳板未
   *   pin / 不匹配 / 已被删除时整链在认证前终止，返回稳定错误码；
   * - 已 pin 且匹配 → 正常认证（private_key / password + keyboard-interactive）；
   * - 不因 `verified_at` 为空而拒绝认证：`ssh_known_hosts` 才是 pin 的事实来源，
   *   设置页重新测试必须能走到认证结果。
   *
   * 只用于设置页（botId = null），不创建可复用的会话。
   */
  async probe(hostId: string): Promise<SshHostTestOutput> {
    const host = await this.#requireLiveHost(hostId);
    const startedAt = this.#deps.clock.now();
    this.#setStatus(null, host.id, 'connecting');

    // Read the final hop's credential up-front but keep connecting when it is
    // missing: only a completed host-key verification may turn "no credential"
    // into `auth_failed` (a closed port stays a connect error).
    let finalCredential: SshCredential | null | undefined;
    try {
      finalCredential = await this.#credentialFor(host);
    } catch {
      finalCredential = null;
    }

    let hops: SshHostRow[];
    try {
      hops = await this.#chainFor(host);
    } catch (error) {
      return await this.#probeFailure(host, error, startedAt);
    }

    let chain: SshOpenChainResult;
    try {
      chain = await this.#openChain(
        host,
        hops,
        (status, detail) => this.#setStatus(null, host.id, status, detail),
        { finalCredential },
      );
    } catch (error) {
      return await this.#probeFailure(host, error, startedAt);
    }

    this.#destroyChain(chain.clients);
    const durationMs = this.#deps.clock.now() - startedAt;
    this.#setStatus(null, host.id, 'ready');
    await this.#audit('ssh_connect', {
      botId: null,
      hostId: host.id,
      status: 'ready',
      durationMs,
      chainHostIds: hops.map((hop) => hop.id),
    });
    const verify = chain.finalVerify;
    return {
      hostId: host.id,
      status: 'ready',
      presentedKeys:
        verify !== null && verify.ok
          ? [{ keyType: verify.keyType, fingerprintSha256: verify.fingerprintSha256 }]
          : [],
      needsHostKey: false,
    };
  }

  /**
   * Maps a failed chain open to `ssh.hosts.test` output + status / audit.
   * Mismatch details (key types + fingerprints only) come from the failing hop;
   * `needsHostKey` is only true when the FINAL host presented an unpinned key
   * (an unpinned jump must first be trusted on its own host row).
   */
  async #probeFailure(
    host: SshHostRow,
    error: unknown,
    startedAt: number,
  ): Promise<SshHostTestOutput> {
    const durationMs = this.#deps.clock.now() - startedAt;
    const failure = this.#classifyConnectFailure(error);
    const details = failure.details as
      | {
          presented?: { keyType: string; fingerprintSha256: string };
          expected?: Array<{ keyType: string; fingerprintSha256: string }>;
          jumpHostId?: string;
          jumpLabel?: string;
        }
      | undefined;
    const presented = details?.presented;
    const isJump = details?.jumpHostId !== undefined;
    const code = failure.code;
    const status = failure.status;
    this.#setStatus(null, host.id, status, failureDetailOf(code, details));
    if (code === 'SSH_HOST_KEY_MISMATCH') {
      await this.#audit('ssh_host_key_mismatch', {
        hostId: host.id,
        ...(details?.jumpHostId !== undefined ? { jumpHostId: details.jumpHostId } : {}),
        ...(details?.jumpLabel !== undefined ? { jumpLabel: details.jumpLabel } : {}),
        ...(details?.expected !== undefined ? { expected: details.expected } : {}),
        ...(presented !== undefined ? { presented } : {}),
      });
    }
    await this.#audit('ssh_connect_failed', {
      botId: null,
      hostId: host.id,
      status,
      errorCode: code,
      durationMs,
      ...(details?.jumpHostId !== undefined ? { jumpHostId: details.jumpHostId } : {}),
      ...(details?.jumpLabel !== undefined ? { jumpLabel: details.jumpLabel } : {}),
    });
    return {
      hostId: host.id,
      status,
      presentedKeys: presented !== undefined ? [presented] : [],
      needsHostKey: code === 'SSH_HOST_UNVERIFIED' && !isJump && presented !== undefined,
      ...(code === 'SSH_HOST_KEY_MISMATCH' && presented !== undefined
        ? {
            mismatch: {
              expected: details?.expected ?? [],
              presented: [presented],
            },
          }
        : {}),
      errorCode: code,
    };
  }

  /**
   * 无认证握手：只拿 presented host key，`hostVerifier` 立即返回 false，ssh2 在
   * KEX 后终止，**不会发送任何凭据**。`SshKnownHostsService.trust` 用它做信任根。
   *
   * 目标主机自己的跳板链同样生效：跳板各自按自己的 pin 校验，最终主机只收集
   * presented key（不认证、不读最终主机凭据）。
   */
  async probePresentedKey(hostId: string): Promise<SshPresentedHostKey> {
    const host = await this.#requireLiveHost(hostId);
    const hops = await this.#chainFor(host);
    let presented: SshPresentedHostKey | null = null;
    let lastError: unknown = null;
    try {
      const chain = await this.#openChain(host, hops, () => undefined, {
        readFinalCredential: false,
        verifierFactory: (hop, isFinal) => {
          if (!isFinal) {
            return this.#knownHostsVerifier(
              hop,
              false,
              () => undefined,
              () => undefined,
            );
          }
          return (keyBlob: Buffer, cb: (valid: boolean) => void) => {
            try {
              presented = describePresentedHostKey(keyBlob);
            } catch {
              presented = null;
            }
            cb(false);
          };
        },
      });
      // Defensive: the final verifier always rejects, so a ready chain should not
      // happen. Never leave an authenticated client behind if it does.
      this.#destroyChain(chain.clients);
    } catch (error) {
      lastError = error;
    }
    if (presented === null) {
      const code = this.#classifyConnectFailure(lastError).code;
      throw new SshConnectPhaseError('error', code, safeMessageFor(code));
    }
    return presented;
  }

  // --- exec -----------------------------------------------------------------------

  /**
   * 在已授权主机上执行一条命令（Phase 3 的工具网关负责绑定 / 审批 / 围栏，本方法
   * 只负责“连上并执行”）。同一 `(botId, hostId)` 串行；不同主机并行。
   */
  async exec(
    botId: string,
    hostId: string,
    command: string,
    options: SshExecOptions = {},
  ): Promise<SshExecResult> {
    if (command.length === 0) {
      throw new AppError('INVALID_INPUT', '远程命令不能为空');
    }
    if (command.length > SSH_COMMAND_MAX_CHARS) {
      throw new AppError('SSH_COMMAND_TOO_LONG', safeMessageFor('SSH_COMMAND_TOO_LONG'), {
        maxChars: SSH_COMMAND_MAX_CHARS,
      });
    }
    // Non-finite / garbage values fall back to the default; the host floor and ceiling
    // are authoritative (tool schema also clamps, but the broker is the last line).
    const requestedTimeout = options.timeoutMs ?? SSH_EXEC_DEFAULT_TIMEOUT_MS;
    const finiteTimeout = Number.isFinite(requestedTimeout)
      ? Math.floor(requestedTimeout)
      : SSH_EXEC_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.min(Math.max(finiteTimeout, 1_000), SSH_EXEC_MAX_TIMEOUT_MS);
    if (options.cwd !== undefined) assertSshExecCwd(options.cwd);
    if (options.signal?.aborted === true) {
      throw new AppError('SSH_TIMEOUT', '远程命令已取消', { cancelled: true });
    }

    const session = this.#sessionFor(botId, hostId);
    return await this.#enqueue(session, async () => {
      // A queued call may have been aborted while waiting: never connect for it.
      if (options.signal?.aborted === true) {
        throw new AppError('SSH_TIMEOUT', '远程命令已取消', { cancelled: true });
      }
      // A disconnect / revocation removed the session while this task waited: fail
      // closed instead of silently reconnecting behind the user's back.
      this.#assertSessionLive(session);
      const client = await this.#readyClient(session, options.expectedChain);
      this.#resetIdle(session);
      try {
        return await this.#runCommand(session, client, command, timeoutMs, options);
      } catch (error) {
        // Channel-level connection failures invalidate the session; the next call
        // reconnects (auth failures are not retried automatically).
        if (error instanceof AppError && error.code === 'SSH_CONNECT_FAILED') {
          this.#dropIfCurrent(session, client, 'error');
        }
        throw error;
      } finally {
        session.lastUsedAt = this.#deps.clock.now();
        if (this.#sessions.get(sessionKeyOf(botId, hostId)) === session) {
          this.#resetIdle(session);
        }
      }
    });
  }

  // --- SFTP -----------------------------------------------------------------------

  /**
   * 在 `(botId, hostId)` 的既建 SSH 会话上打开 SFTP 子系统（D152 Phase 5B）。
   *
   * 与 {@link exec} 共用同一会话 / 建链 / host key 校验 / revision 竞态防护：
   * `#readyClient` 先按 `expectedChain` 比对 DB 链与 live 会话链，再复用或新建
   * 连接；连接失败只抛稳定 `SSH_*` 码。
   *
   * **串行**：返回的 lease 在整个使用期间占住该会话的执行队列（`#enqueue`），
   * 同 `(botId, hostId)` 的 exec / 其它 SFTP 调用要等 `close()` 之后才继续；
   * 不同主机互不影响。调用方必须在 `finally` 里 `close()`；通道被远端关闭时
   * 也会自动释放队列。
   */
  async openSftp(
    botId: string,
    hostId: string,
    options: {
      expectedChain?: readonly SshExpectedChainHop[];
      /** Opening / subsystem timeout; default {@link SSH_SFTP_OP_TIMEOUT_MS}. */
      timeoutMs?: number;
      /** Run cancellation: abort while queued / connecting / opening. */
      signal?: AbortSignal;
    } = {},
  ): Promise<SshSftpLease> {
    const timeoutMs = clampSftpTimeout(options.timeoutMs);
    const session = this.#sessionFor(botId, hostId);
    let releaseHold: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let deadlineWon = false;
    const opening = this.#enqueue(session, async () => {
      // Same fail-closed rule as exec: a queued call never reconnects behind a
      // disconnect / revocation that happened while it waited.
      if (options.signal?.aborted === true) {
        throw new AppError('SSH_TIMEOUT', '文件传输已取消', { cancelled: true });
      }
      this.#assertSessionLive(session);
      let openedClient: Client | null = null;
      const attempt = (async () => {
        const client = await this.#readyClient(session, options.expectedChain);
        openedClient = client;
        // A transfer may legitimately run longer than the idle window: keep the
        // session alive until the lease is released.
        this.#cancelIdle(session);
        return await this.#openSftpChannel(session, client, {
          timeoutMs,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
      })();
      // The loser of the race may settle later; never leave an unhandled
      // rejection or a leaked channel behind.
      attempt.catch(() => undefined);
      attempt.then(
        (sftp) => {
          if (!deadlineWon) return;
          try {
            sftp.end();
          } catch {
            // Already gone.
          }
        },
        () => undefined,
      );
      let timer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: (() => void) | null = null;
      const deadline = new Promise<never>((_resolve, reject) => {
        const fail = (cancelled: boolean): void => {
          if (deadlineWon) return;
          deadlineWon = true;
          // A hung handshake / subsystem must not keep the session (or its queue)
          // alive: drop the whole connection as errored and release the waiter.
          if (openedClient !== null) this.#dropIfCurrent(session, openedClient, 'error');
          else void this.#closeSession(session).catch(() => undefined);
          reject(
            cancelled
              ? new AppError('SSH_TIMEOUT', '文件传输已取消', { cancelled: true })
              : new AppError('SSH_TIMEOUT', '打开 SSH 文件传输通道超时'),
          );
        };
        timer = setTimeout(() => fail(false), timeoutMs);
        if (options.signal !== undefined) {
          abortListener = () => fail(true);
          if (options.signal.aborted) abortListener();
          else options.signal.addEventListener('abort', abortListener, { once: true });
        }
      });
      try {
        return await Promise.race([attempt, deadline]);
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (abortListener !== null && options.signal !== undefined) {
          options.signal.removeEventListener('abort', abortListener);
        }
      }
    });
    // Append the hold AFTER the opening task: every later exec / openSftp on this
    // session waits for `close()`.
    session.queue = session.queue.then(
      () => hold,
      () => hold,
    );
    let sftp: SFTPWrapper;
    try {
      sftp = await opening;
    } catch (error) {
      releaseHold();
      const timedOut =
        deadlineWon || (error instanceof AppError && error.code === 'SSH_TIMEOUT');
      // A broken / hung subsystem drops the session; other failures keep a usable
      // session and restore the idle timer.
      if (timedOut) await this.#closeSession(session).catch(() => undefined);
      else if (this.#sessions.get(sessionKeyOf(botId, hostId)) === session) {
        this.#resetIdle(session);
      }
      throw this.#sftpFailure(error);
    }

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      try {
        sftp.end();
      } catch {
        // Already gone.
      }
      session.lastUsedAt = this.#deps.clock.now();
      if (this.#sessions.get(sessionKeyOf(botId, hostId)) === session) {
        this.#resetIdle(session);
      }
      releaseHold();
    };
    // A channel that dies on its own must not wedge the session queue forever.
    sftp.once('close', release);
    return { sftp, close: release };
  }

  // --- lifecycle ------------------------------------------------------------------

  /** 断开一个 `(botId, hostId)` 会话（凭据更新 / grant 撤销等入口调用）。 */
  async disconnect(botId: string, hostId: string): Promise<void> {
    const session = this.#sessions.get(sessionKeyOf(botId, hostId));
    if (session !== undefined) await this.#closeSession(session);
  }

  /**
   * 断开经过该主机的全部会话：它是最终主机的会话，以及把它当作跳板的会话
   * （`chainHostIds`）。主机身份 / 凭据 / host key 变更时，旧隧道不再可信。
   */
  async disconnectHost(hostId: string): Promise<void> {
    const targets = [...this.#sessions.values()].filter(
      (session) => session.hostId === hostId || session.chainHostIds.includes(hostId),
    );
    await Promise.all(targets.map((session) => this.#closeSession(session)));
  }

  /** 应用退出：销毁全部 client / channel。 */
  async disconnectAll(): Promise<void> {
    await Promise.all([...this.#sessions.values()].map((session) => this.#closeSession(session)));
  }

  /**
   * `ssh.hosts.list` 的初始快照：只反映**会话**状态——有 ready 会话 → ready，否则
   * disconnected。probe（设置页测试连接）是一次性连接，结果由 `ssh.hosts.test`
   * 返回、UI 自己保存；它仍发 `ssh.host_status` 事件，但不改变库存状态。
   */
  statusOf(hostId: string): SshHostStatus {
    for (const session of this.#sessions.values()) {
      if (
        session.hostId === hostId &&
        !session.closed &&
        session.client !== null &&
        session.status === 'ready'
      ) {
        return 'ready';
      }
    }
    return 'disconnected';
  }

  // --- internals ------------------------------------------------------------------

  #requireLiveHost(hostId: string): Promise<SshHostRow> {
    return this.#deps.hosts.get(hostId).then((host) => {
      if (host === null) throw new AppError('SSH_HOST_UNKNOWN', safeMessageFor('SSH_HOST_UNKNOWN'));
      return host;
    });
  }

  /**
   * Resolves the final host's jump chain (position order) and validates every
   * hop before any credential is read or socket is opened (design §6.3 rule 5 /
   * §7.3):
   *
   * - a missing / soft-deleted jump → `SSH_JUMP_INVALID` (names the hop);
   * - a jump with `verified_at NULL` → `SSH_HOST_UNVERIFIED` (names the hop);
   * - more than `SSH_MAX_JUMP_DEPTH` rows (corrupt DB) → `SSH_JUMP_INVALID`.
   *
   * The actual host-key match is still decided per hop by its own `hostVerifier`
   * (`SshKnownHostsService.verify(jumpHost.id, key)`).
   */
  async #chainFor(host: SshHostRow): Promise<SshHostRow[]> {
    const jumpIds = await this.#deps.hosts.listJumps(host.id);
    if (jumpIds.length > SSH_MAX_JUMP_DEPTH) {
      throw new SshConnectPhaseError(
        'error',
        'SSH_JUMP_INVALID',
        safeMessageFor('SSH_JUMP_INVALID'),
      );
    }
    const hops: SshHostRow[] = [];
    for (const jumpId of jumpIds) {
      const jump = await this.#deps.hosts.get(jumpId);
      if (jump === null) {
        throw new SshConnectPhaseError(
          'error',
          'SSH_JUMP_INVALID',
          safeMessageFor('SSH_JUMP_INVALID'),
          { jumpHostId: jumpId },
        );
      }
      if (jump.verifiedAt === null) {
        throw new SshConnectPhaseError(
          'unverified',
          'SSH_HOST_UNVERIFIED',
          safeMessageFor('SSH_HOST_UNVERIFIED'),
          { jumpHostId: jump.id, jumpLabel: jump.label },
        );
      }
      hops.push(jump);
    }
    return hops;
  }

  /**
   * ssh2 `hostVerifier` for one hop: verify against THAT hop's own pinned keys.
   * `onResult` receives the same result for the chain's audit / test output.
   */
  #knownHostsVerifier(
    hop: SshHostRow,
    isFinal: boolean,
    report: SshChainStatusReporter,
    onResult: (result: SshKnownHostsVerifyResult) => void,
  ): SshHostVerifier {
    return (keyBlob, cb) => {
      report('verifying_host_key', isFinal ? undefined : hop.label);
      this.#deps.knownHosts.verify(hop.id, keyBlob).then(
        (result) => {
          onResult(result);
          if (result.ok) {
            report('authenticating', isFinal ? undefined : hop.label);
            cb(true);
            return;
          }
          const unverified = result.reason === 'unverified';
          report(unverified ? 'unverified' : 'host_key_mismatch', isFinal ? undefined : hop.label);
          cb(false);
        },
        () => cb(false),
      );
    };
  }

  /**
   * Opens the whole connection chain (65 号文档 §7.3):
   *
   * ```
   * local ─connect→ hop1 ─forwardOut→ hop2 ─forwardOut→ … ─forwardOut→ final
   * ```
   *
   * `hops` are the final host's jump hosts in position order; the final host is
   * appended. Every hop authenticates with its OWN instance credentials and
   * verifies its OWN host key before any credential is sent. Failures destroy
   * every client opened so far (reverse order) and carry the failing hop's
   * label / id in the audit details — never key material.
   */
  async #openChain(
    host: SshHostRow,
    hops: readonly SshHostRow[],
    report: SshChainStatusReporter,
    options: {
      /** Pre-read final credential; `null` = connect without auth (probe). */
      finalCredential?: SshCredential | null;
      /** `false` = never read the final host's secret (key probe). */
      readFinalCredential?: boolean;
      verifierFactory?: SshHopVerifierFactory;
    } = {},
  ): Promise<SshOpenChainResult> {
    const chain = [...hops, host];
    const clients: Client[] = [];
    let sock: ClientChannel | undefined;
    let finalVerify: SshKnownHostsVerifyResult | null = null;
    try {
      for (const [index, hop] of chain.entries()) {
        const isFinal = index === chain.length - 1;
        let credential: SshCredential | null;
        if (isFinal && options.readFinalCredential === false) {
          credential = null;
        } else if (isFinal && options.finalCredential !== undefined) {
          credential = options.finalCredential;
        } else {
          try {
            credential = await this.#credentialFor(hop);
          } catch (error) {
            throw this.#hopFailure(error, hop, isFinal);
          }
        }
        let verify: SshKnownHostsVerifyResult | null = null;
        const verifier =
          options.verifierFactory !== undefined
            ? options.verifierFactory(hop, isFinal)
            : this.#knownHostsVerifier(hop, isFinal, report, (result) => {
                verify = result;
              });
        const client = await this.#connectHop(
          hop,
          credential,
          sock,
          verifier,
          () => verify,
          isFinal,
        );
        clients.push(client);
        if (isFinal) finalVerify = verify;
        if (!isFinal) {
          const next = chain[index + 1]!;
          sock = await this.#forwardOut(client, hop, next);
        }
      }
      return { clients, final: clients[clients.length - 1]!, finalVerify };
    } catch (error) {
      this.#destroyChain(clients);
      throw error;
    }
  }

  /** Annotates a credential-read failure with the hop it belongs to. */
  #hopFailure(error: unknown, hop: SshHostRow, isFinal: boolean): unknown {
    if (isFinal) return error;
    const code =
      error instanceof AppError && error.code === 'SSH_AUTH_FAILED'
        ? 'SSH_AUTH_FAILED'
        : 'SSH_CONNECT_FAILED';
    return new SshConnectPhaseError(
      code === 'SSH_AUTH_FAILED' ? 'auth_failed' : 'error',
      code,
      safeMessageFor(code),
      { jumpHostId: hop.id, jumpLabel: hop.label },
    );
  }

  /**
   * Connects and authenticates ONE hop, returning its ready client. `sock` (when
   * present) is the `forwardOut` stream from the previous hop; ssh2 then tunnels
   * SSH through it. All failures destroy this hop's client; the caller closes the
   * hops already opened.
   */
  async #connectHop(
    hop: SshHostRow,
    credential: SshCredential | null,
    sock: ClientChannel | undefined,
    hostVerifier: SshHostVerifier,
    getVerify: () => SshKnownHostsVerifyResult | null,
    isFinal: boolean,
  ): Promise<Client> {
    const client = new ssh2.Client();
    this.#bindPasswordKeyboard(client, credential);
    const ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        if (error === undefined) resolve();
        else reject(error);
      };
      client.once('ready', () => finish());
      client.once('error', (error) => finish(error));
      client.once('close', () => finish(new Error('connection closed before ready')));
      try {
        client.connect(this.#connectOptions(hop, credential, hostVerifier, sock));
      } catch (error) {
        finish(error);
      }
    });
    try {
      await ready;
      this.#cleanupKeyboard(client);
      scrubSensitiveClientConfig(client);
      return client;
    } catch (error) {
      this.#destroyClient(client);
      const verify = getVerify();
      if (verify !== null && !verify.ok) {
        const unverified = verify.reason === 'unverified';
        const code: SshErrorCode = unverified ? 'SSH_HOST_UNVERIFIED' : 'SSH_HOST_KEY_MISMATCH';
        throw new SshConnectPhaseError(
          unverified ? 'unverified' : 'host_key_mismatch',
          code,
          safeMessageFor(code),
          {
            hostPortKey: hostPortKey(hop.host, hop.port),
            expected: verify.expected,
            presented: verify.presented,
            ...(isFinal ? {} : { jumpHostId: hop.id, jumpLabel: hop.label }),
          },
        );
      }
      const code = sshErrorCodeFor(error);
      const status: SshHostStatus = code === 'SSH_AUTH_FAILED' ? 'auth_failed' : 'error';
      throw new SshConnectPhaseError(
        status,
        code,
        safeMessageFor(code),
        isFinal ? undefined : { jumpHostId: hop.id, jumpLabel: hop.label },
      );
    }
  }

  /** Opens a direct-tcpip channel from `fromClient` to `next`'s address. */
  async #forwardOut(
    fromClient: Client,
    fromHop: SshHostRow,
    next: SshHostRow,
  ): Promise<ClientChannel> {
    return await new Promise<ClientChannel>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        finish(
          new SshConnectPhaseError(
            'error',
            'SSH_CONNECT_FAILED',
            safeMessageFor('SSH_CONNECT_FAILED'),
            { jumpHostId: next.id, jumpLabel: next.label, fromHopId: fromHop.id },
          ),
        );
      }, SSH_CONNECT_TIMEOUT_MS);
      const finish = (error: SshConnectPhaseError | null, stream?: ClientChannel): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(stream!);
      };
      try {
        fromClient.forwardOut('127.0.0.1', 0, next.host, next.port, (error, stream) => {
          if (settled) {
            // Timed out while the channel open was in flight: never leak it.
            try {
              stream?.destroy();
            } catch {
              // Already gone.
            }
            return;
          }
          if (error !== undefined) {
            finish(
              new SshConnectPhaseError(
                'error',
                'SSH_CONNECT_FAILED',
                safeMessageFor('SSH_CONNECT_FAILED'),
                { jumpHostId: next.id, jumpLabel: next.label, fromHopId: fromHop.id },
              ),
            );
            return;
          }
          finish(null, stream);
        });
      } catch {
        finish(
          new SshConnectPhaseError(
            'error',
            'SSH_CONNECT_FAILED',
            safeMessageFor('SSH_CONNECT_FAILED'),
            { jumpHostId: next.id, jumpLabel: next.label, fromHopId: fromHop.id },
          ),
        );
      }
    });
  }

  /** Reads the instance credentials for one host; missing owner / secret = auth failure. */
  async #credentialFor(host: SshHostRow): Promise<SshCredential> {
    const instanceId = host.instanceId;
    if (instanceId === null) {
      throw new AppError('SSH_AUTH_FAILED', safeMessageFor('SSH_AUTH_FAILED'));
    }
    const owner = await this.#deps.instances.ownerOf(instanceId);
    if (owner === null) {
      throw new AppError('SSH_AUTH_FAILED', safeMessageFor('SSH_AUTH_FAILED'));
    }
    const read = async (key: string): Promise<string | null> => {
      try {
        return await this.#deps.secrets.getValue(
          pluginInstanceSecretName(owner.pluginId, instanceId, key),
        );
      } catch {
        return null;
      }
    };
    if (host.authMethod === 'password') {
      const password = await read('password');
      if (password === null || password.length === 0) {
        throw new AppError('SSH_AUTH_FAILED', safeMessageFor('SSH_AUTH_FAILED'));
      }
      return { kind: 'password', password };
    }
    const privateKey = await read('private_key');
    if (privateKey === null || privateKey.trim().length === 0) {
      throw new AppError('SSH_AUTH_FAILED', safeMessageFor('SSH_AUTH_FAILED'));
    }
    const passphrase = await read('passphrase');
    return {
      kind: 'private_key',
      privateKey: Buffer.from(privateKey, 'utf8'),
      passphrase:
        passphrase !== null && passphrase.length > 0 ? Buffer.from(passphrase, 'utf8') : null,
    };
  }

  /**
   * Builds the ssh2 connect config. `hostVerifier` is always present: no verifier /
   * no match means the connection dies before `ssh-userauth`, so password / key
   * material in this config is never transmitted. With `sock` the client tunnels
   * SSH over the previous hop's `direct-tcpip` channel instead of opening a TCP
   * connection (ProxyJump); `host` / `port` are then not used for dialing.
   */
  #connectOptions(
    host: SshHostRow,
    credential: SshCredential | null,
    hostVerifier: SshHostVerifier,
    sock?: ClientChannel,
  ): ConnectConfig {
    const options: ConnectConfig = {
      username: host.username,
      readyTimeout: SSH_CONNECT_TIMEOUT_MS,
      keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
      hostVerifier,
    };
    if (sock !== undefined) options.sock = sock;
    else {
      options.host = host.host;
      options.port = host.port;
    }
    if (credential?.kind === 'private_key') {
      options.privateKey = credential.privateKey;
      if (credential.passphrase !== null) options.passphrase = credential.passphrase;
    } else if (credential?.kind === 'password') {
      options.password = credential.password;
      // 很多服务器只开 keyboard-interactive；密码作为唯一答案回填。
      options.tryKeyboard = true;
    }
    return options;
  }

  #sessionFor(botId: string, hostId: string): SshSession {
    const key = sessionKeyOf(botId, hostId);
    const existing = this.#sessions.get(key);
    if (existing !== undefined) return existing;
    if (this.#sessions.size >= SSH_MAX_SESSIONS) {
      throw new AppError('SSH_CONNECT_FAILED', `SSH 会话数已达上限（${SSH_MAX_SESSIONS}）`, {
        maxSessions: SSH_MAX_SESSIONS,
      });
    }
    const session: SshSession = {
      botId,
      hostId,
      client: null,
      clients: [],
      chainHostIds: [],
      chainHops: [],
      status: 'disconnected',
      closed: false,
      queue: Promise.resolve(),
      cancelIdle: null,
      lastUsedAt: this.#deps.clock.now(),
    };
    this.#sessions.set(key, session);
    return session;
  }

  #enqueue<T>(session: SshSession, task: () => Promise<T>): Promise<T> {
    const run = session.queue.then(task, task);
    session.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Fails closed when the session was closed / replaced while an await was pending.
   * With a `client`, that client is destroyed first so a connection opened after the
   * revocation cannot be reused or leak.
   */
  #assertSessionLive(session: SshSession, client?: Client): void {
    const current = this.#sessions.get(sessionKeyOf(session.botId, session.hostId));
    if (current === session && !session.closed) return;
    if (session.clients.length > 0) this.#destroyChain(session.clients);
    else if (client !== undefined) this.#destroyClient(client);
    throw new AppError('SSH_CONNECT_FAILED', 'SSH 会话已断开');
  }

  /**
   * Connect (or reuse) the session's client chain, re-checking host state and the
   * connection generations (final host + every jump) before and after the
   * handshake. A disconnect / identity / credential / jump-chain change during the
   * (async) connect marks the session closed and / or bumps a generation: the
   * freshly opened chain is destroyed and the command is never run.
   *
   * D152 5A 复审 P1/P2: `expectedChain` (from the approval / recheck) carries
   * the hop identities, not just ids. It is compared with the DB chain BEFORE
   * reusing a live session and before / after opening a new one, and with the
   * live session's own chain. Any mismatch fails `SSH_GRANT_INVALID` and
   * invalidates the stale session, so a chain rewritten — or a jump re-addressed
   * under the same id — mid-flight can never execute on a stale route.
   */
  async #readyClient(
    session: SshSession,
    expectedChain?: readonly SshExpectedChainHop[],
  ): Promise<Client> {
    if (session.client !== null) {
      this.#assertSessionLive(session, session.client);
      if (expectedChain !== undefined) {
        const current = await this.#currentChainHops(session.hostId);
        if (
          current === null ||
          !sameChainHops(current, expectedChain) ||
          !sameChainHops(session.chainHops, expectedChain)
        ) {
          this.#dropIfCurrent(session, session.client, 'disconnected');
          throw new AppError('SSH_GRANT_INVALID', safeMessageFor('SSH_GRANT_INVALID'));
        }
      }
      return session.client;
    }
    const startedAt = this.#deps.clock.now();
    try {
      this.#assertSessionLive(session);
      this.#setStatus(session.botId, session.hostId, 'connecting');
      const host = await this.#requireLiveHost(session.hostId);
      this.#assertSessionLive(session);
      if (host.verifiedAt === null) {
        throw new SshConnectPhaseError(
          'unverified',
          'SSH_HOST_UNVERIFIED',
          safeMessageFor('SSH_HOST_UNVERIFIED'),
        );
      }
      const hops = await this.#chainFor(host);
      if (expectedChain !== undefined && !sameChainHops(hops.map(hopIdentityOf), expectedChain)) {
        throw new AppError('SSH_GRANT_INVALID', safeMessageFor('SSH_GRANT_INVALID'));
      }
      this.#assertSessionLive(session);
      // Generations are captured for the FINAL host and every jump before any
      // credential read / network work; a chain rewrite bumps the final host's
      // generation, an identity / credential edit bumps that host's own.
      const chainHostIds = [...hops.map((hop) => hop.id), host.id];
      const revisions = chainHostIds.map((hostId) => this.#deps.hosts.revisionOf(hostId));
      const opened = await this.#openChain(host, hops, (status, detail) =>
        this.#setStatus(session.botId, session.hostId, status, detail),
      );
      const current =
        expectedChain === undefined ? null : await this.#currentChainHops(session.hostId);
      if (
        expectedChain !== undefined &&
        (current === null || !sameChainHops(current, expectedChain))
      ) {
        this.#destroyChain(opened.clients);
        throw new AppError('SSH_GRANT_INVALID', safeMessageFor('SSH_GRANT_INVALID'));
      }
      const changedSinceStart = chainHostIds.some(
        (hostId, index) => this.#deps.hosts.revisionOf(hostId) !== revisions[index],
      );
      if (changedSinceStart) {
        this.#destroyChain(opened.clients);
        throw new AppError('SSH_CONNECT_FAILED', 'SSH 主机配置已变更，连接已取消');
      }
      try {
        this.#assertSessionLive(session);
      } catch (error) {
        this.#destroyChain(opened.clients);
        throw error;
      }
      session.clients = opened.clients;
      session.chainHostIds = hops.map((hop) => hop.id);
      session.chainHops = hops.map(hopIdentityOf);
      session.client = opened.final;
      session.status = 'ready';
      session.lastUsedAt = this.#deps.clock.now();
      // Every hop stays monitored after ready: a jump that dies must take the
      // whole chain (and its session) down, not just the final client.
      for (const chainClient of opened.clients) this.#bindLifecycle(session, chainClient);
      this.#resetIdle(session);
      this.#setStatus(session.botId, session.hostId, 'ready');
      await this.#audit('ssh_connect', {
        botId: session.botId,
        hostId: session.hostId,
        status: 'ready',
        durationMs: this.#deps.clock.now() - startedAt,
        chainHostIds: hops.map((hop) => hop.id),
      });
      return opened.final;
    } catch (error) {
      const failure = this.#classifyConnectFailure(error);
      const details =
        typeof failure.details === 'object' && failure.details !== null
          ? (failure.details as { jumpHostId?: string; jumpLabel?: string })
          : {};
      this.#forgetSession(session, failure.status, failureDetailOf(failure.code, details));
      if (failure.code === 'SSH_HOST_KEY_MISMATCH') {
        // Details are key types / fingerprints only — never key content.
        await this.#audit('ssh_host_key_mismatch', {
          botId: session.botId,
          hostId: session.hostId,
          ...(failure.details as Record<string, unknown>),
        });
      }
      await this.#audit('ssh_connect_failed', {
        botId: session.botId,
        hostId: session.hostId,
        status: failure.status,
        errorCode: failure.code,
        durationMs: this.#deps.clock.now() - startedAt,
        ...(details.jumpHostId !== undefined ? { jumpHostId: details.jumpHostId } : {}),
        ...(details.jumpLabel !== undefined ? { jumpLabel: details.jumpLabel } : {}),
      });
      this.#deps.logger.info(
        {
          botId: session.botId,
          hostId: session.hostId,
          status: failure.status,
          errorCode: failure.code,
          ...(details.jumpHostId !== undefined ? { jumpHostId: details.jumpHostId } : {}),
        },
        'ssh connect failed',
      );
      // A revocation (setJumps / identity edit) may have closed this session and
      // changed the route while the handshake was in flight. That is an
      // authorization failure, not a connect failure.
      if (expectedChain !== undefined) {
        const current = await this.#currentChainHops(session.hostId).catch(() => null);
        if (current === null || !sameChainHops(current, expectedChain)) {
          throw new AppError('SSH_GRANT_INVALID', safeMessageFor('SSH_GRANT_INVALID'));
        }
      }
      throw failure.error;
    }
  }

  /**
   * Current DB chain identities of a live host (null = host or a jump gone).
   * Order-sensitive; a jump whose row vanished fails the comparison.
   */
  async #currentChainHops(hostId: string): Promise<SshExpectedChainHop[] | null> {
    const host = await this.#deps.hosts.get(hostId);
    if (host === null) return null;
    const jumpIds = await this.#deps.hosts.listJumps(host.id);
    const hops: SshExpectedChainHop[] = [];
    for (const jumpId of jumpIds) {
      const jump = await this.#deps.hosts.get(jumpId);
      if (jump === null) return null;
      hops.push(hopIdentityOf(jump));
    }
    return hops;
  }

  #classifyConnectFailure(error: unknown): {
    status: SshHostStatus;
    code: SshErrorCode;
    details?: unknown;
    error: AppError;
  } {
    if (error instanceof SshConnectPhaseError) {
      return {
        status: error.status,
        code: error.code as SshErrorCode,
        ...(error.auditDetails === undefined ? {} : { details: error.auditDetails }),
        error,
      };
    }
    if (error instanceof AppError) {
      const code = (
        error.code === 'SSH_AUTH_FAILED'
          ? 'SSH_AUTH_FAILED'
          : error.code === 'SSH_HOST_UNKNOWN'
            ? 'SSH_HOST_UNKNOWN'
            : error.code === 'SSH_JUMP_INVALID'
              ? 'SSH_JUMP_INVALID'
              : error.code === 'SSH_HOST_UNVERIFIED'
                ? 'SSH_HOST_UNVERIFIED'
                : 'SSH_CONNECT_FAILED'
      ) as SshErrorCode;
      return {
        status:
          code === 'SSH_AUTH_FAILED'
            ? 'auth_failed'
            : code === 'SSH_HOST_UNVERIFIED'
              ? 'unverified'
              : 'error',
        code,
        error,
      };
    }
    const code = sshErrorCodeFor(error);
    const status: SshHostStatus = code === 'SSH_AUTH_FAILED' ? 'auth_failed' : 'error';
    return { status, code, error: new AppError(code, safeMessageFor(code)) };
  }

  /**
   * Keeps one chain client under observation for its whole life (not just the
   * handshake). Any close / end / error — including on an intermediate jump —
   * invalidates the whole chain and drops the session: a half-dead tunnel must
   * never be reused.
   */
  #bindLifecycle(session: SshSession, client: Client): void {
    const onGone = (status: SshHostStatus): void => {
      if (session.closed) return;
      const currentFinal = session.client;
      if (currentFinal === null) return;
      this.#dropIfCurrent(session, currentFinal, status);
    };
    client.on('close', () => onGone('disconnected'));
    client.on('end', () => onGone('disconnected'));
    client.on('error', (error) => {
      // Log only the stable level / code: ssh2 errors can carry config objects.
      this.#deps.logger.warn(
        { botId: session.botId, hostId: session.hostId, level: errorLevelOf(error) },
        'ssh client error',
      );
      onGone('error');
    });
  }

  /** Removes the session entry when `client` is still its live connection. */
  #dropIfCurrent(session: SshSession, client: Client, status: SshHostStatus): void {
    if (session.client !== client) return;
    session.client = null;
    const chain = session.clients;
    session.clients = [];
    session.chainHostIds = [];
    session.chainHops = [];
    session.closed = true;
    this.#cancelIdle(session);
    if (this.#sessions.get(sessionKeyOf(session.botId, session.hostId)) === session) {
      this.#sessions.delete(sessionKeyOf(session.botId, session.hostId));
    }
    // Destroy even though the socket is usually already gone: an `error` / `end`
    // handler can fire while the client is still writable, and an abandoned but
    // authenticated client must never stay alive outside the session map.
    if (chain.length > 0) this.#destroyChain(chain);
    else this.#destroyClient(client);
    this.#setStatus(session.botId, session.hostId, status);
  }

  /** Removes a session that never became usable (connect / auth / verification failure). */
  #forgetSession(session: SshSession, status: SshHostStatus, detail?: string): void {
    this.#cancelIdle(session);
    const chain = session.clients;
    session.clients = [];
    session.chainHostIds = [];
    session.chainHops = [];
    session.client = null;
    session.closed = true;
    const key = sessionKeyOf(session.botId, session.hostId);
    if (this.#sessions.get(key) === session) this.#sessions.delete(key);
    // A failed chain open already destroys its clients; this is defensive for
    // failures after the clients were handed to the session.
    if (chain.length > 0) this.#destroyChain(chain);
    this.#setStatus(session.botId, session.hostId, status, detail);
  }

  async #closeSession(session: SshSession): Promise<void> {
    const key = sessionKeyOf(session.botId, session.hostId);
    if (this.#sessions.get(key) !== session) return;
    this.#sessions.delete(key);
    this.#cancelIdle(session);
    session.closed = true;
    const chain = session.clients;
    session.clients = [];
    session.chainHostIds = [];
    session.chainHops = [];
    session.client = null;
    session.status = 'disconnected';
    this.#setStatus(session.botId, session.hostId, 'disconnected');
    // Audit only real teardowns; a session that never connected has nothing to record.
    if (chain.length > 0) {
      this.#destroyChain(chain);
      await this.#audit('ssh_disconnect', {
        botId: session.botId,
        hostId: session.hostId,
      });
    }
  }

  /**
   * Destroys a whole connection chain in reverse connect order: final host
   * first, then trips back through the jumps (the first jump's socket last).
   */
  #destroyChain(clients: readonly Client[]): void {
    for (let index = clients.length - 1; index >= 0; index -= 1) {
      this.#destroyClient(clients[index]!);
    }
  }

  #destroyClient(client: Client): void {
    this.#cleanupKeyboard(client);
    scrubSensitiveClientConfig(client);
    // Late socket errors after a deliberate teardown must not become unhandled.
    client.on('error', () => {});
    try {
      client.end();
    } catch {
      // Already closed.
    }
    try {
      client.destroy();
    } catch {
      // Already destroyed.
    }
  }

  /** Binds a keyboard-interactive listener whose password holder can be cleared. */
  #bindPasswordKeyboard(client: Client, credential: SshCredential | null): void {
    if (credential?.kind !== 'password') return;
    const holder: { password: string | null } = { password: credential.password };
    const listener = (
      _name: string,
      _instructions: string,
      _lang: string,
      prompts: Prompt[],
      finish: (answers: string[]) => void,
    ): void => {
      finish(prompts.map(() => holder.password ?? ''));
    };
    client.on('keyboard-interactive', listener);
    this.#keyboardCleanups.set(client, () => {
      client.off('keyboard-interactive', listener);
      holder.password = null;
    });
  }

  #cleanupKeyboard(client: Client): void {
    const cleanup = this.#keyboardCleanups.get(client);
    if (cleanup === undefined) return;
    this.#keyboardCleanups.delete(client);
    cleanup();
  }

  #setStatus(botId: string | null, hostId: string, status: SshHostStatus, detail?: string): void {
    const payload: SshHostStatusPayload = {
      botId,
      hostId,
      status,
      ...(detail === undefined ? {} : { detail: detail.slice(0, 500) }),
      at: this.#deps.clock.now(),
    };
    try {
      this.#deps.events.emit('ssh.host_status', payload);
    } catch {
      // A listener bug must never break the session path.
    }
  }

  #resetIdle(session: SshSession): void {
    this.#cancelIdle(session);
    const key = sessionKeyOf(session.botId, session.hostId);
    session.cancelIdle = this.#deps.timers.setTimer(SSH_IDLE_TIMEOUT_MS, () => {
      if (this.#sessions.get(key) !== session) return;
      void this.#closeSession(session).catch(() => undefined);
    });
  }

  #cancelIdle(session: SshSession): void {
    if (session.cancelIdle === null) return;
    session.cancelIdle();
    session.cancelIdle = null;
  }

  // --- SFTP channel ---------------------------------------------------------------

  /**
   * Opens the SFTP subsystem on an authenticated client. Errors are collapsed to
   * a stable code here: ssh2 error objects can carry the connect config.
   *
   * - timeout / cancellation: the connection is treated as broken, dropped as
   *   errored via {@link #dropIfCurrent} and rejects `SSH_TIMEOUT`;
   * - server refuses the subsystem but the SSH connection is still writable:
   *   **keep** the client for future exec, release the lease and return a stable
   *   `SSH_CONNECT_FAILED` ("SFTP 不可用");
   * - the connection itself is gone: drop it.
   */
  async #openSftpChannel(
    session: SshSession,
    client: Client,
    options: { timeoutMs: number; signal?: AbortSignal | undefined },
  ): Promise<SFTPWrapper> {
    return await new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: (() => void) | null = null;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (abortListener !== null && options.signal !== undefined) {
          options.signal.removeEventListener('abort', abortListener);
          abortListener = null;
        }
      };
      const fail = (error: AppError, mode: 'keep' | 'drop'): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (mode === 'drop') this.#dropIfCurrent(session, client, 'error');
        reject(error);
      };
      timer = setTimeout(
        () => fail(new AppError('SSH_TIMEOUT', '打开 SSH 文件传输通道超时'), 'drop'),
        options.timeoutMs,
      );
      if (options.signal !== undefined) {
        abortListener = () =>
          fail(new AppError('SSH_TIMEOUT', '文件传输已取消', { cancelled: true }), 'drop');
        if (options.signal.aborted) {
          abortListener();
        } else {
          options.signal.addEventListener('abort', abortListener, { once: true });
        }
      }
      if (settled) return;
      try {
        client.sftp((error, sftp) => {
          if (settled) {
            // Timed out / aborted while the channel open was in flight: never
            // leak the channel.
            try {
              sftp?.end();
            } catch {
              // Already gone.
            }
            return;
          }
          if (error !== undefined) {
            const usable = clientConnectionUsable(client);
            fail(
              new AppError(
                'SSH_CONNECT_FAILED',
                usable ? 'SSH 服务器未启用 SFTP 子系统' : 'SSH 连接已断开',
              ),
              usable ? 'keep' : 'drop',
            );
            return;
          }
          settled = true;
          cleanup();
          resolve(sftp);
        });
      } catch {
        // `client.sftp` throws only when the socket is no longer writable.
        fail(new AppError('SSH_CONNECT_FAILED', 'SSH 连接已断开'), 'drop');
      }
    });
  }

  /** Maps an SFTP-open failure to a stable `AppError` (never serializes ssh2 errors). */
  #sftpFailure(error: unknown): AppError {
    if (error instanceof AppError) return error;
    const name = error instanceof Error ? error.name : typeof error;
    this.#deps.logger.warn({ errName: name }, 'unexpected ssh sftp open error');
    return new AppError('SSH_CONNECT_FAILED', '无法打开 SSH 文件传输通道');
  }

  // --- command execution ----------------------------------------------------------

  async #runCommand(
    session: SshSession,
    client: Client,
    command: string,
    timeoutMs: number,
    options: SshExecOptions,
  ): Promise<SshExecResult> {
    const host = await this.#requireLiveHost(session.hostId);
    const remoteCommand = buildRemoteCommand(host, command, options.cwd);
    const startedAt = this.#deps.clock.now();
    const abortSignal = options.signal;

    return await new Promise<SshExecResult>((resolve, reject) => {
      // Last gate before any long-lived resource exists: a disconnect during the host
      // re-read above must abort without leaving a timer / abort listener behind.
      this.#assertSessionLive(session, client);
      let settled = false;
      let channel: ClientChannel | null = null;
      let code: number | null = null;
      let signal: string | null = null;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: (() => void) | null = null;

      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (abortListener !== null && abortSignal !== undefined) {
          abortSignal.removeEventListener('abort', abortListener);
          abortListener = null;
        }
      };
      const destroyChannel = (): void => {
        try {
          channel?.destroy();
        } catch {
          // Already gone.
        }
      };
      const durationMs = (): number => this.#deps.clock.now() - startedAt;
      const finishOk = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          code,
          signal,
          durationMs: durationMs(),
          truncated: false,
        });
      };
      const finishError = (error: AppError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const collect = (chunks: Buffer[], chunk: Buffer): void => {
        if (settled) return;
        chunks.push(chunk);
        this.#emitOutput(options, chunk, () => settled);
        totalBytes += chunk.length;
        if (totalBytes >= SSH_OUTPUT_MAX_BYTES) {
          // Never put remote output into the error object: it is untrusted and may
          // contain remote secrets. The tool layer can surface (redacted) output later.
          const error = new AppError('SSH_OUTPUT_LIMIT', safeMessageFor('SSH_OUTPUT_LIMIT'), {
            code,
            signal,
            durationMs: durationMs(),
            truncated: true,
            outputBytes: totalBytes,
          });
          destroyChannel();
          finishError(error);
        }
      };

      // Timeout / cancellation destroy the channel. The remote process is NOT
      // guaranteed to be terminated (no PTY); it may keep running remotely.
      timer = setTimeout(() => {
        destroyChannel();
        finishError(
          new AppError('SSH_TIMEOUT', '远程命令执行超时', {
            timedOut: true,
            durationMs: durationMs(),
          }),
        );
      }, timeoutMs);

      const onAbort = (): void => {
        destroyChannel();
        finishError(
          new AppError('SSH_TIMEOUT', '远程命令已取消', {
            cancelled: true,
            durationMs: durationMs(),
          }),
        );
      };
      if (abortSignal !== undefined) {
        abortListener = onAbort;
        if (abortSignal.aborted) {
          onAbort();
          return;
        }
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        client.exec(remoteCommand, (error, stream) => {
          if (settled) {
            stream.destroy();
            return;
          }
          if (error !== undefined) {
            finishError(new AppError('SSH_CONNECT_FAILED', safeMessageFor('SSH_CONNECT_FAILED')));
            return;
          }
          channel = stream;
          stream.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk));
          stream.stderr.on('data', (chunk: Buffer) => collect(stderrChunks, chunk));
          stream.on('exit', (exitCode: number | null, exitSignal?: string) => {
            code = exitCode;
            if (exitSignal !== undefined) signal = exitSignal;
          });
          stream.on('close', () => {
            if (settled) return;
            // A disconnect / revocation while the command ran: never report the
            // truncated channel as a clean success.
            if (
              this.#sessions.get(sessionKeyOf(session.botId, session.hostId)) !== session ||
              session.client !== client
            ) {
              finishError(new AppError('SSH_CONNECT_FAILED', 'SSH 会话已断开'));
              return;
            }
            finishOk();
          });
          stream.on('error', () => {
            finishError(new AppError('SSH_CONNECT_FAILED', safeMessageFor('SSH_CONNECT_FAILED')));
          });
        });
      } catch {
        finishError(new AppError('SSH_CONNECT_FAILED', safeMessageFor('SSH_CONNECT_FAILED')));
      }
    });
  }

  /**
   * Phase 5C activity-line streaming: hand each raw chunk to the caller. The broker
   * never redacts (it only has `secrets.getValue`); `SshExecService` wraps the callback
   * with `SecretsService.redact`. A throwing / slow consumer must never break the
   * command, so failures are swallowed and the callback is invoked synchronously only.
   */
  #emitOutput(options: SshExecOptions, chunk: Buffer, settled: () => boolean): void {
    if (settled() || options.onOutput === undefined) return;
    try {
      options.onOutput(chunk.toString('utf8'));
    } catch {
      // Progress consumers are best-effort; the collected result is authoritative.
    }
  }

  async #audit(action: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.#deps.audit?.recordSystem(action, detail);
    } catch {
      // Audit failures never break an SSH operation.
    }
  }
}
