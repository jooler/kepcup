import ssh2 from 'ssh2';
import type { Client, ClientChannel, ConnectConfig, Prompt } from 'ssh2';
import {
  AppError,
  SSH_COMMAND_MAX_CHARS,
  SSH_CONNECT_TIMEOUT_MS,
  SSH_EXEC_DEFAULT_TIMEOUT_MS,
  SSH_EXEC_MAX_TIMEOUT_MS,
  SSH_IDLE_TIMEOUT_MS,
  SSH_KEEPALIVE_COUNT_MAX,
  SSH_KEEPALIVE_INTERVAL_MS,
  SSH_MAX_SESSIONS,
  SSH_OUTPUT_MAX_BYTES,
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
import type { SshExecOptions, SshExecResult, SshPresentedHostKey } from './types.js';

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
 * 审批 / grant / 围栏 / 工具在 Phase 3，本阶段只提供 `probe` / `exec` /
 * `disconnect*` / `statusOf` 与设置页信任所需的 `probePresentedKey`。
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
    case 'SSH_HOST_UNKNOWN':
      return 'SSH 主机不存在或已删除';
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
  client: Client | null;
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
   * `ssh.hosts.test`：握手收集 presented key，known_hosts 决定是否继续认证。
   *
   * - 未 pin / 不匹配 → `hostVerifier` 在认证前返回 false，**不发送任何凭据**；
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

    let credential: SshCredential | null = null;
    let credentialError: AppError | null = null;
    try {
      credential = await this.#credentialFor(host);
    } catch (error) {
      credentialError =
        error instanceof AppError
          ? error
          : new AppError('SSH_AUTH_FAILED', safeMessageFor('SSH_AUTH_FAILED'));
    }

    let lastVerify: SshKnownHostsVerifyResult | null = null;
    const client = new ssh2.Client();
    this.#bindPasswordKeyboard(client, credential);
    const outcome = await new Promise<{ ready: boolean; error?: unknown }>((resolve) => {
      let settled = false;
      const finish = (result: { ready: boolean; error?: unknown }): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      client.once('ready', () => finish({ ready: true }));
      client.once('error', (error) => finish({ ready: false, error }));
      client.once('close', () => finish({ ready: false, error: new Error('connection closed') }));
      try {
        client.connect(
          this.#connectOptions(host, credential, (keyBlob, cb) => {
            this.#setStatus(null, host.id, 'verifying_host_key');
            this.#deps.knownHosts.verify(host.id, keyBlob).then(
              (result) => {
                lastVerify = result;
                if (result.ok) {
                  this.#setStatus(null, host.id, 'authenticating');
                  cb(true);
                  return;
                }
                const unverified = result.reason === 'unverified';
                this.#setStatus(
                  null,
                  host.id,
                  unverified ? 'unverified' : 'host_key_mismatch',
                  unverified ? 'SSH_HOST_UNVERIFIED' : 'SSH_HOST_KEY_MISMATCH',
                );
                cb(false);
              },
              () => cb(false),
            );
          }),
        );
      } catch (error) {
        finish({ ready: false, error });
      }
    });
    this.#destroyClient(client);
    const durationMs = this.#deps.clock.now() - startedAt;
    // Read through a local: the verifier writes from an async callback, so the
    // declared `let` is the honest type here.
    const verify = lastVerify as SshKnownHostsVerifyResult | null;

    if (outcome.ready) {
      this.#setStatus(null, host.id, 'ready');
      await this.#audit('ssh_connect', {
        botId: null,
        hostId: host.id,
        status: 'ready',
        durationMs,
      });
      const presented =
        verify !== null && verify.ok
          ? [
              {
                keyType: verify.keyType,
                fingerprintSha256: verify.fingerprintSha256,
              },
            ]
          : [];
      return {
        hostId: host.id,
        status: 'ready',
        presentedKeys: presented,
        needsHostKey: false,
      };
    }

    if (verify !== null && !verify.ok) {
      const unverified = verify.reason === 'unverified';
      const errorCode: SshErrorCode = unverified ? 'SSH_HOST_UNVERIFIED' : 'SSH_HOST_KEY_MISMATCH';
      this.#setStatus(null, host.id, unverified ? 'unverified' : 'host_key_mismatch', errorCode);
      if (!unverified) {
        await this.#audit('ssh_host_key_mismatch', {
          hostId: host.id,
          hostPortKey: hostPortKey(host.host, host.port),
          expected: verify.expected,
          presented: verify.presented,
        });
      }
      await this.#audit('ssh_connect_failed', {
        botId: null,
        hostId: host.id,
        status: unverified ? 'unverified' : 'host_key_mismatch',
        errorCode,
        durationMs,
      });
      return {
        hostId: host.id,
        status: unverified ? 'unverified' : 'host_key_mismatch',
        presentedKeys: [verify.presented],
        needsHostKey: unverified,
        ...(unverified
          ? {}
          : {
              mismatch: {
                expected: verify.expected,
                presented: [verify.presented],
              },
            }),
        errorCode,
      };
    }

    // A missing credential only means `auth_failed` when the host key actually
    // verified (`verify.ok`). Without a completed verification (network / handshake
    // failure, `verify === null`) the connection never reached authentication, so the
    // failure is a connect-class error — otherwise the UI would show "host key
    // verified, auth failed" for a host we never verified.
    const code: SshErrorCode =
      credentialError !== null && verify !== null && verify.ok
        ? 'SSH_AUTH_FAILED'
        : sshErrorCodeFor(outcome.error);
    const status: SshHostStatus = code === 'SSH_AUTH_FAILED' ? 'auth_failed' : 'error';
    this.#setStatus(null, host.id, status, code);
    await this.#audit('ssh_connect_failed', {
      botId: null,
      hostId: host.id,
      status,
      errorCode: code,
      durationMs,
    });
    return {
      hostId: host.id,
      status,
      presentedKeys:
        verify !== null && verify.ok
          ? [
              {
                keyType: verify.keyType,
                fingerprintSha256: verify.fingerprintSha256,
              },
            ]
          : [],
      needsHostKey: false,
      errorCode: code,
    };
  }

  /**
   * 无认证握手：只拿 presented host key，`hostVerifier` 立即返回 false，ssh2 在
   * KEX 后终止，**不会发送任何凭据**。`SshKnownHostsService.trust` 用它做信任根。
   */
  async probePresentedKey(hostId: string): Promise<SshPresentedHostKey> {
    const host = await this.#requireLiveHost(hostId);
    let presented: SshPresentedHostKey | null = null;
    let lastError: unknown = null;
    const client = new ssh2.Client();
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        if (error !== undefined) lastError = error;
        resolve();
      };
      client.once('ready', () => finish(new Error('unexpected ready')));
      client.once('error', (error) => finish(error));
      client.once('close', () => finish());
      try {
        const options: ConnectConfig = {
          host: host.host,
          port: host.port,
          username: host.username,
          readyTimeout: SSH_CONNECT_TIMEOUT_MS,
          keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
          keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
          hostVerifier: (keyBlob: Buffer, cb: (valid: boolean) => void) => {
            try {
              presented = describePresentedHostKey(keyBlob);
            } catch {
              presented = null;
            }
            cb(false);
          },
        };
        client.connect(options);
      } catch (error) {
        finish(error);
      }
    });
    this.#destroyClient(client);
    if (presented === null) {
      const code = sshErrorCodeFor(lastError);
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
      const client = await this.#readyClient(session);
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

  // --- lifecycle ------------------------------------------------------------------

  /** 断开一个 `(botId, hostId)` 会话（凭据更新 / grant 撤销等入口调用）。 */
  async disconnect(botId: string, hostId: string): Promise<void> {
    const session = this.#sessions.get(sessionKeyOf(botId, hostId));
    if (session !== undefined) await this.#closeSession(session);
  }

  /** 断开该主机所有 Bot 的会话（主机身份变更 / 删除 / 凭据更新）。 */
  async disconnectHost(hostId: string): Promise<void> {
    const targets = [...this.#sessions.values()].filter((session) => session.hostId === hostId);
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
   * material in this config is never transmitted.
   */
  #connectOptions(
    host: SshHostRow,
    credential: SshCredential | null,
    hostVerifier: (key: Buffer, cb: (valid: boolean) => void) => void,
  ): ConnectConfig {
    const options: ConnectConfig = {
      host: host.host,
      port: host.port,
      username: host.username,
      readyTimeout: SSH_CONNECT_TIMEOUT_MS,
      keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
      hostVerifier,
    };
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
    if (client !== undefined) this.#destroyClient(client);
    throw new AppError('SSH_CONNECT_FAILED', 'SSH 会话已断开');
  }

  /**
   * Connect (or reuse) the session's client, re-checking host state and the host's
   * connection generation before and after the handshake. A disconnect / identity /
   * credential change during the (async) connect marks the session closed and / or
   * bumps the generation: the freshly opened client is destroyed and the command is
   * never run.
   */
  async #readyClient(session: SshSession): Promise<Client> {
    if (session.client !== null) {
      this.#assertSessionLive(session, session.client);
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
      // Generation captured before any credential read / network work; compared after
      // the handshake against the current value.
      const revision = this.#deps.hosts.revisionOf(session.hostId);
      const credential = await this.#credentialFor(host);
      this.#assertSessionLive(session);
      const client = await this.#openClient(session, host, credential);
      if (this.#deps.hosts.revisionOf(session.hostId) !== revision) {
        this.#destroyClient(client);
        throw new AppError('SSH_CONNECT_FAILED', 'SSH 主机配置已变更，连接已取消');
      }
      this.#assertSessionLive(session, client);
      session.client = client;
      session.status = 'ready';
      session.lastUsedAt = this.#deps.clock.now();
      this.#bindLifecycle(session, client);
      this.#resetIdle(session);
      this.#setStatus(session.botId, session.hostId, 'ready');
      await this.#audit('ssh_connect', {
        botId: session.botId,
        hostId: session.hostId,
        status: 'ready',
        durationMs: this.#deps.clock.now() - startedAt,
      });
      return client;
    } catch (error) {
      const failure = this.#classifyConnectFailure(error);
      this.#forgetSession(session, failure.status, failure.code);
      if (failure.code === 'SSH_HOST_KEY_MISMATCH') {
        // Details are key types / fingerprints only — never key content.
        await this.#audit('ssh_host_key_mismatch', {
          botId: session.botId,
          hostId: session.hostId,
          ...(typeof failure.details === 'object' && failure.details !== null
            ? failure.details
            : {}),
        });
      }
      await this.#audit('ssh_connect_failed', {
        botId: session.botId,
        hostId: session.hostId,
        status: failure.status,
        errorCode: failure.code,
        durationMs: this.#deps.clock.now() - startedAt,
      });
      this.#deps.logger.info(
        {
          botId: session.botId,
          hostId: session.hostId,
          status: failure.status,
          errorCode: failure.code,
        },
        'ssh connect failed',
      );
      throw failure.error;
    }
  }

  async #openClient(
    session: SshSession,
    host: SshHostRow,
    credential: SshCredential,
  ): Promise<Client> {
    const client = new ssh2.Client();
    let lastVerify: SshKnownHostsVerifyResult | null = null;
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
        client.connect(
          this.#connectOptions(host, credential, (keyBlob, cb) => {
            this.#setStatus(session.botId, session.hostId, 'verifying_host_key');
            this.#deps.knownHosts.verify(host.id, keyBlob).then(
              (result) => {
                lastVerify = result;
                if (result.ok) {
                  this.#setStatus(session.botId, session.hostId, 'authenticating');
                  cb(true);
                  return;
                }
                const unverified = result.reason === 'unverified';
                this.#setStatus(
                  session.botId,
                  session.hostId,
                  unverified ? 'unverified' : 'host_key_mismatch',
                  unverified ? 'SSH_HOST_UNVERIFIED' : 'SSH_HOST_KEY_MISMATCH',
                );
                cb(false);
              },
              () => cb(false),
            );
          }),
        );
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
      const verify = lastVerify as SshKnownHostsVerifyResult | null;
      if (verify !== null && !verify.ok) {
        const unverified = verify.reason === 'unverified';
        const code: SshErrorCode = unverified ? 'SSH_HOST_UNVERIFIED' : 'SSH_HOST_KEY_MISMATCH';
        throw new SshConnectPhaseError(
          unverified ? 'unverified' : 'host_key_mismatch',
          code,
          safeMessageFor(code),
          {
            hostPortKey: hostPortKey(host.host, host.port),
            expected: verify.expected,
            presented: verify.presented,
          },
        );
      }
      const code = sshErrorCodeFor(error);
      const status: SshHostStatus = code === 'SSH_AUTH_FAILED' ? 'auth_failed' : 'error';
      throw new SshConnectPhaseError(status, code, safeMessageFor(code));
    }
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
            : 'SSH_CONNECT_FAILED'
      ) as SshErrorCode;
      return {
        status: code === 'SSH_AUTH_FAILED' ? 'auth_failed' : 'error',
        code,
        error,
      };
    }
    const code = sshErrorCodeFor(error);
    const status: SshHostStatus = code === 'SSH_AUTH_FAILED' ? 'auth_failed' : 'error';
    return { status, code, error: new AppError(code, safeMessageFor(code)) };
  }

  #bindLifecycle(session: SshSession, client: Client): void {
    const onGone = (): void => {
      this.#dropIfCurrent(session, client, 'disconnected');
    };
    client.on('close', onGone);
    client.on('end', onGone);
    client.on('error', (error) => {
      // Log only the stable level / code: ssh2 errors can carry config objects.
      this.#deps.logger.warn(
        { botId: session.botId, hostId: session.hostId, level: errorLevelOf(error) },
        'ssh client error',
      );
      this.#dropIfCurrent(session, client, 'error');
    });
  }

  /** Removes the session entry when `client` is still its live connection. */
  #dropIfCurrent(session: SshSession, client: Client, status: SshHostStatus): void {
    if (session.client !== client) return;
    session.client = null;
    session.closed = true;
    this.#cancelIdle(session);
    if (this.#sessions.get(sessionKeyOf(session.botId, session.hostId)) === session) {
      this.#sessions.delete(sessionKeyOf(session.botId, session.hostId));
    }
    // Destroy even though the socket is usually already gone: an `error` / `end`
    // handler can fire while the client is still writable, and an abandoned but
    // authenticated client must never stay alive outside the session map.
    this.#destroyClient(client);
    this.#setStatus(session.botId, session.hostId, status);
  }

  /** Removes a session that never became usable (connect / auth / verification failure). */
  #forgetSession(session: SshSession, status: SshHostStatus, detail?: string): void {
    this.#cancelIdle(session);
    session.client = null;
    session.closed = true;
    const key = sessionKeyOf(session.botId, session.hostId);
    if (this.#sessions.get(key) === session) this.#sessions.delete(key);
    this.#setStatus(session.botId, session.hostId, status, detail);
  }

  async #closeSession(session: SshSession): Promise<void> {
    const key = sessionKeyOf(session.botId, session.hostId);
    if (this.#sessions.get(key) !== session) return;
    this.#sessions.delete(key);
    this.#cancelIdle(session);
    session.closed = true;
    const client = session.client;
    session.client = null;
    session.status = 'disconnected';
    this.#setStatus(session.botId, session.hostId, 'disconnected');
    // Audit only real teardowns; a session that never connected has nothing to record.
    if (client !== null) {
      this.#destroyClient(client);
      await this.#audit('ssh_disconnect', {
        botId: session.botId,
        hostId: session.hostId,
      });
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

  async #audit(action: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.#deps.audit?.recordSystem(action, detail);
    } catch {
      // Audit failures never break an SSH operation.
    }
  }
}
