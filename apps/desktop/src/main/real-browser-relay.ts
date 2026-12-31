import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  timingSafeEqual,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AppError,
  REAL_BROWSER_RELAY_NONCE_PATTERN,
  REAL_BROWSER_RELAY_PORTS,
  REAL_BROWSER_RELAY_SIGNING_PREFIX,
  type RealBrowserCreatePairingOutput,
  type RealBrowserRelayStatus,
} from '@kepcup/shared';
import { LocalWsServer, type LiteWsConnection } from './ws-server-lite.js';

/**
 * 真实浏览器本地 relay（docs/design/69-real-browser-driver.md）：
 * 桌面主进程只监听 127.0.0.1（优先上次端口，其次固定候选端口段），Chrome MV3 扩展
 * 用 WebSocket 连上来，由桌面端调用 CDP（扩展内 chrome.debugger 转发）驱动用户真实浏览器。
 *
 * 鉴权（免配对为主，手动配对码兜底）：
 * 0. 自动握手（方案 A，固定端口段 + 公钥签名）：扩展连上后发 `hello { nonce }`，
 *    relay 用 Ed25519 私钥对 `prefix + nonce` 签名回 `signed { signature }`；扩展用钉扎的
 *    公钥验签通过后发 `auth { mode: 'auto', nonce }`，relay 校验 nonce 曾在本连接握手且
 *    未重放后签发 / 复用持久 token。token 策略：内存里已有当前 token 明文时直接复用
 *    （不轮换、不写盘）；否则（首次配对或重启后只有哈希）按全局最小间隔 1 秒签发新
 *    token（轮换并写盘），间隔内再请求直接拒绝（4003）。
 * 1. 一次性配对码（兜底）：设置页「生成配对码」得到 `kepcup-<port>-<secret>`，5 分钟有效、
 *    用一次即作废；扩展在弹窗里粘贴后发送 `auth { code }`。
 * 2. 持久令牌：认证成功时服务器生成 32 字节随机 token 发给扩展（仅存哈希；内存缓存当前
 *    token 明文用于 auto 握手复用），磁盘只存 sha256(token) 与实际监听端口
 *    （`browser/real-extension.json`，0600 原子写），不落明文；之后扩展可发送
 *    `auth { token }`，服务器哈希常量时间比对。
 *
 * 限额（见 docs/design/69-real-browser-driver.md）：未认证并发连接 ≤ 16；auto 签发 token
 * 全局 ≤ 1 次/秒；已用 nonce 表 ≤ 256 条（先清 5 分钟过期项，仍满则拒绝新 hello / 4003）。
 * 威胁模型：Origin 白名单只拦网页 / 其它扩展；本机同用户进程可伪造 Origin、代理握手，
 * 整体视为可信边界（详见 shared 常量注释与设计文档）。
 *
 * 协议（JSON 文本帧，4 MiB 上限由 LocalWsServer 保证）：
 * - 扩展 → 桌面握手：`{ type: 'hello', nonce, name?, version? }` → `{ type: 'signed', signature }`
 * - 桌面 → 扩展：`{ type: 'req', id, method, params }`
 * - 扩展 → 桌面：`{ type: 'res', id, ok, value? , error? }`
 * - 扩展 → 桌面请求（如 `net.decide`）：同样的 `req`；桌面回 `res`
 * - 事件：`{ type: 'event', method, params }`；心跳：`{ type: 'ping' }` → `{ type: 'pong' }`
 *
 * 安全：状态接口只返回 paired / connected / 扩展名与版本，不回显 token 或配对码；
 * 所有日志由上层负责，不打印 token / 配对码明文。
 */

export const REAL_BROWSER_PAIRING_TTL_MS = 5 * 60 * 1000;
/** auto 握手签发 / 轮换 token 的最小全局间隔（毫秒）；间隔内超限直接 4003 拒绝。 */
export const REAL_BROWSER_AUTO_TOKEN_MIN_INTERVAL_MS = 1_000;
/** 未认证并发连接上限（超过直接 1013 关闭）。 */
export const REAL_BROWSER_MAX_PENDING_CONNECTIONS = 16;
/** 已用 nonce 表的最大条目数（5 分钟重放窗口内；超限先清过期，仍满拒新 hello）。 */
export const REAL_BROWSER_MAX_USED_NONCES = 256;
const AUTH_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PAIRING_CODE_PREFIX = 'kepcup';

/**
 * 扩展未上报 version 时的回退版本号：与 `infra/chrome-extension/manifest.json` 的
 * `version` 保持一致（`real-browser-extension.test.ts` 有静态守卫比对两者）。
 */
export const REAL_BROWSER_EXTENSION_FALLBACK_VERSION = '0.1.2';

interface PersistedRelayState {
  tokenHash?: string;
  /** 上次监听的 127.0.0.1 端口（下次启动优先复用）。 */
  port?: number;
}

/**
 * 固化在桌面端代码里的 Ed25519 私钥（PKCS#8 DER base64）；公钥在
 * `@kepcup/shared` 的 `REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY`，扩展内嵌同值。
 * 威胁模型见 shared 常量注释与 docs/design/69-real-browser-driver.md。
 */
const SIGNING_PRIVATE_KEY = createPrivateKey({
  key: Buffer.from('MC4CAQAwBQYDK2VwBCIEIPyRaOhUvTi9VKd+Xypb3wgxLgZKEmJgc6gnkZivQsWk', 'base64'),
  format: 'der',
  type: 'pkcs8',
});

/** 由固化私钥推导的 raw 公钥（base64）；单测断言与 shared / 扩展内嵌值一致。 */
export const REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY_RAW = createPublicKey(SIGNING_PRIVATE_KEY)
  .export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('base64');

/** 对 nonce 做域分隔签名（prefix + nonce），返回 base64 签名。 */
export function signRelayNonce(nonce: string): string {
  return sign(
    null,
    Buffer.from(`${REAL_BROWSER_RELAY_SIGNING_PREFIX}${nonce}`, 'utf8'),
    SIGNING_PRIVATE_KEY,
  ).toString('base64');
}

/** 已用 nonce 的重放窗口（毫秒）。 */
const NONCE_TTL_MS = 5 * 60 * 1000;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ExtensionInfo {
  name: string;
  version: string;
  connectedAt: number;
}

interface RequestEnvelope {
  type: 'req';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface RealBrowserRelayLimits {
  autoTokenMinIntervalMs?: number;
  maxPendingConnections?: number;
  maxUsedNonces?: number;
}

export interface RealBrowserRelayOptions {
  /** 数据目录（持久令牌哈希文件落在 `<dataDir>/real-extension.json`，即 browser 数据根）。 */
  dataDir: string;
  /** 可注入时钟（测试）。 */
  now?: () => number;
  /** 可注入限额（测试用；缺省取导出的上限常量）。 */
  limits?: RealBrowserRelayLimits;
  /** 扩展发起的请求（目前只有 `net.decide`）→ 返回结果；抛错则回 error。 */
  onRequest?: (method: string, params: unknown) => Promise<unknown>;
  /** 扩展事件（page.navigated / tab.state 等）。 */
  onEvent?: (method: string, params: unknown) => void;
}

/** 从配对码解析端口与一次性 secret；格式不对返回 null。 */
export function parsePairingCode(code: string): { port: number; secret: string } | null {
  const trimmed = code.trim();
  const match = /^kepcup-(\d{1,5})-([0-9a-f]{8,64})$/u.exec(trimmed);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { port, secret: match[2] ?? '' };
}

/** 生成给人复制的配对码（含本地 relay 端口）。 */
export function formatPairingCode(port: number, secret: string): string {
  return `${PAIRING_CODE_PREFIX}-${port}-${secret}`;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

export class RealBrowserRelay {
  readonly #server: LocalWsServer;
  readonly #now: () => number;
  readonly #tokenPath: string;
  readonly #options: RealBrowserRelayOptions;
  #tokenHash: string | null = null;
  /** 当前 token 明文（仅内存，不落盘）：auto 握手复用，避免每次轮换与反复写盘。 */
  #activeToken: string | null = null;
  #lastAutoTokenIssuedAt = Number.NEGATIVE_INFINITY;
  #persistedPort: number | null = null;
  #starting: Promise<number> | null = null;
  #usedNonces = new Map<string, number>();
  #pendingConnections = new Set<LiteWsConnection>();
  #maxPendingConnections: number;
  #maxUsedNonces: number;
  #autoTokenMinIntervalMs: number;
  #extension: LiteWsConnection | null = null;
  #extensionInfo: ExtensionInfo | null = null;
  #pairing: { secret: string; expiresAt: number } | null = null;
  #pending = new Map<string, PendingRequest>();
  #nextId = 1;
  #eventListeners = new Set<(method: string, params: unknown) => void>();
  #closed = false;

  constructor(options: RealBrowserRelayOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#maxPendingConnections =
      options.limits?.maxPendingConnections ?? REAL_BROWSER_MAX_PENDING_CONNECTIONS;
    this.#maxUsedNonces = options.limits?.maxUsedNonces ?? REAL_BROWSER_MAX_USED_NONCES;
    this.#autoTokenMinIntervalMs =
      options.limits?.autoTokenMinIntervalMs ?? REAL_BROWSER_AUTO_TOKEN_MIN_INTERVAL_MS;
    this.#tokenPath = path.join(options.dataDir, 'real-extension.json');
    this.#loadState();
    this.#server = new LocalWsServer({
      host: '127.0.0.1',
      onConnection: (connection) => this.#acceptConnection(connection),
    });
  }

  get port(): number {
    return this.#server.port;
  }

  get listening(): boolean {
    return this.#server.listening;
  }

  onEvent(listener: (method: string, params: unknown) => void): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  /** 是否已持久化扩展令牌（应用启动时据此自动监听）。 */
  get paired(): boolean {
    return this.#tokenHash !== null;
  }

  /** 上次持久化的监听端口（没有则为 null）。 */
  get persistedPort(): number | null {
    return this.#persistedPort;
  }

  /**
   * 启动本地 relay：优先复用上次持久化的端口，其次固定候选端口段；段内冲突顺延；
   * 全部不可用才退回系统随机端口（此时手动配对码仍可用）。实际端口会写回状态文件。
   */
  async ensureStarted(): Promise<number> {
    if (this.#server.listening) return this.#server.port;
    if (this.#starting !== null) return await this.#starting;
    this.#starting = this.#startOnFreePort();
    try {
      return await this.#starting;
    } finally {
      this.#starting = null;
    }
  }

  async #startOnFreePort(): Promise<number> {
    const candidates: number[] = [];
    if (this.#persistedPort !== null) candidates.push(this.#persistedPort);
    for (const port of REAL_BROWSER_RELAY_PORTS) {
      if (!candidates.includes(port)) candidates.push(port);
    }
    for (const port of candidates) {
      try {
        const actual = await this.#server.start(port);
        this.#persistedPort = actual;
        this.#persistState();
        return actual;
      } catch {
        // 端口被占用或不可绑定：顺延下一个候选端口。
      }
    }
    const actual = await this.#server.start(0);
    this.#persistedPort = actual;
    this.#persistState();
    return actual;
  }

  /** 生成一次性配对码（新的码使旧码作废；需要 relay 已开始监听）。 */
  async createPairing(): Promise<RealBrowserCreatePairingOutput> {
    const port = await this.ensureStarted();
    const secret = randomBytes(8).toString('hex');
    const expiresAt = this.#now() + REAL_BROWSER_PAIRING_TTL_MS;
    this.#pairing = { secret, expiresAt };
    return { code: formatPairingCode(port, secret), port, expiresAt };
  }

  /**
   * 撤销配对：删除持久化令牌与端口记录、断开扩展、清空挂起请求与配对码，并停止本地监听。
   * 停止监听后不会自动重连；需要重新使用时由用户重新开启开关（ensureStarted）或生成配对码。
   */
  async resetPairing(): Promise<{ ok: true }> {
    this.#tokenHash = null;
    this.#activeToken = null;
    this.#persistedPort = null;
    this.#pairing = null;
    this.#extensionInfo = null;
    try {
      if (existsSync(this.#tokenPath)) rmSync(this.#tokenPath, { force: true });
    } catch {
      // 删除失败不阻塞断开；下次写入会覆盖。
    }
    const connection = this.#extension;
    this.#extension = null;
    connection?.close(4001, 'pairing reset');
    this.#failPending(new AppError('BROWSER_UNAVAILABLE', '真实浏览器配对已重置'));
    await this.#server.stop();
    this.#pendingConnections.clear();
    return { ok: true };
  }

  async status(): Promise<RealBrowserRelayStatus> {
    // 不自动启动监听：由应用启动（已配对 / 开关开启）或首次配对 / ensurePage 时启动。
    const pairing = this.#pairing;
    return {
      listening: this.#server.listening,
      port: this.#server.port,
      paired: this.#tokenHash !== null,
      connected: this.#extension !== null && this.#extensionInfo !== null,
      extension: this.#extensionInfo === null ? null : { ...this.#extensionInfo },
      pairing:
        pairing !== null && pairing.expiresAt > this.#now()
          ? { expiresAt: pairing.expiresAt }
          : null,
    };
  }

  /** 向已连接扩展发请求；未连接 / 超时按 BROWSER_UNAVAILABLE 抛。 */
  async request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    const connection = this.#extension;
    if (connection === null) {
      throw new AppError(
        'BROWSER_UNAVAILABLE',
        '真实浏览器扩展未连接：请确认 KepCup 正在运行、已开启「真实浏览器」并安装了扩展（扩展会自动连接）；必要时在设置里生成配对码兜底',
      );
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const key = String(id);
    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(key);
        reject(new AppError('BROWSER_UNAVAILABLE', `真实浏览器扩展响应超时（${method}）`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(key, { resolve, reject, timer });
      if (!connection.sendText(JSON.stringify({ type: 'req', id, method, params }))) {
        clearTimeout(timer);
        this.#pending.delete(key);
        reject(new AppError('BROWSER_UNAVAILABLE', '真实浏览器扩展连接已断开'));
      }
    });
    return response;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#extension?.close(1001, 'desktop closing');
    this.#extension = null;
    this.#extensionInfo = null;
    this.#pairing = null;
    this.#activeToken = null;
    this.#failPending(new AppError('BROWSER_UNAVAILABLE', '真实浏览器宿主已关闭'));
    await this.#server.close();
    this.#pendingConnections.clear();
  }

  #failPending(error: unknown): void {
    for (const [key, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(key);
    }
  }

  #loadState(): void {
    try {
      if (!existsSync(this.#tokenPath)) return;
      const parsed = JSON.parse(readFileSync(this.#tokenPath, 'utf8')) as unknown;
      if (!isRecord(parsed)) return;
      const tokenHash = parsed['tokenHash'];
      if (tokenHash !== undefined) {
        if (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/u.test(tokenHash)) {
          throw new Error('invalid tokenHash');
        }
        this.#tokenHash = tokenHash;
      }
      const port = parsed['port'];
      if (typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535) {
        this.#persistedPort = port;
      }
    } catch {
      // 损坏的状态文件视为未配对、无持久端口（fail-closed）。
      this.#tokenHash = null;
      this.#persistedPort = null;
    }
  }

  /** 0600 原子写（临时文件 + rename）：只落 token 哈希与实际监听端口，不落明文 token。 */
  #persistState(): void {
    if (this.#tokenHash === null && this.#persistedPort === null) return;
    let tmpPath: string | null = null;
    try {
      mkdirSync(path.dirname(this.#tokenPath), { recursive: true, mode: 0o700 });
      const payload: PersistedRelayState = {};
      if (this.#tokenHash !== null) payload.tokenHash = this.#tokenHash;
      if (this.#persistedPort !== null) payload.port = this.#persistedPort;
      tmpPath = `${this.#tokenPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, this.#tokenPath);
      tmpPath = null;
    } catch {
      // 落盘失败不影响当前会话；仅影响桌面重启后的持久配对 / 端口复用。
    } finally {
      if (tmpPath !== null) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // 清理临时文件失败不阻塞主流程。
        }
      }
    }
  }

  #pruneNonces(now: number): void {
    for (const [used, expiresAt] of this.#usedNonces) {
      if (expiresAt <= now) this.#usedNonces.delete(used);
    }
  }

  #isNonceReplayed(nonce: string): boolean {
    this.#pruneNonces(this.#now());
    return this.#usedNonces.has(nonce);
  }

  /** 记录已用 nonce；表满（清理过期项后仍 ≥ 上限）返回 false，由调用方拒绝 hello。 */
  #rememberNonce(nonce: string): boolean {
    const now = this.#now();
    this.#pruneNonces(now);
    if (this.#usedNonces.size >= this.#maxUsedNonces) return false;
    this.#usedNonces.set(nonce, now + NONCE_TTL_MS);
    return true;
  }

  #acceptConnection(connection: LiteWsConnection): void {
    if (this.#closed) {
      connection.close(1001, 'closed');
      return;
    }
    if (this.#pendingConnections.size >= this.#maxPendingConnections) {
      connection.close(1013, 'too many pending connections');
      return;
    }
    this.#pendingConnections.add(connection);
    let authenticated = false;
    let handshakeNonce: string | null = null;
    let helloSeen = false;
    let authTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      if (!authenticated) connection.close(4000, 'auth timeout');
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    connection.onMessage((text) => {
      let payload: unknown;
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        connection.close(1002, 'bad json');
        return;
      }
      if (!isRecord(payload)) return;
      const type = payload['type'];
      if (type === 'ping') {
        connection.sendText(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (!authenticated) {
        if (type === 'hello') {
          // 每连接只允许一次 hello；nonce 必须合规且未在重放窗口内用过。
          if (helloSeen) {
            connection.close(4003, 'auth failed');
            return;
          }
          const nonce = payload['nonce'];
          if (
            typeof nonce !== 'string' ||
            !REAL_BROWSER_RELAY_NONCE_PATTERN.test(nonce) ||
            this.#isNonceReplayed(nonce) ||
            !this.#rememberNonce(nonce)
          ) {
            connection.close(4003, 'auth failed');
            return;
          }
          helloSeen = true;
          handshakeNonce = nonce;
          const signature = signRelayNonce(nonce);
          if (!connection.sendText(JSON.stringify({ type: 'signed', signature }))) {
            connection.close(1001, 'closed');
          }
          return;
        }
        if (type !== 'auth') return;
        const result = this.#authenticate(connection, payload, handshakeNonce);
        if (result === null) {
          connection.close(4003, 'auth failed');
          return;
        }
        authenticated = true;
        this.#pendingConnections.delete(connection);
        if (authTimer !== undefined) {
          clearTimeout(authTimer);
          authTimer = undefined;
        }
        connection.sendText(JSON.stringify({ type: 'auth_ok', token: result }));
        return;
      }
      this.#onAuthenticatedMessage(connection, payload);
    });

    connection.onClose((code) => {
      this.#pendingConnections.delete(connection);
      if (authTimer !== undefined) clearTimeout(authTimer);
      if (this.#extension === connection) {
        this.#extension = null;
        this.#extensionInfo = null;
        this.#failPending(new AppError('BROWSER_UNAVAILABLE', '真实浏览器扩展连接已断开'));
      }
      void code;
    });
  }

  /**
   * 校验 auth 消息：自动握手（需本连接已完成 hello 且 nonce 一致）、一次性配对码
   * （配对并签发持久 token）或既有 token。成功返回要发给扩展的 token（既有 token
   * 重连时不重复下发，返回空串标记成功）。
   */
  #authenticate(
    connection: LiteWsConnection,
    payload: Record<string, unknown>,
    handshakeNonce: string | null,
  ): string | null {
    const name =
      typeof payload['name'] === 'string' && payload['name'].length > 0
        ? payload['name'].slice(0, 120)
        : 'KepCup 真实浏览器桥接';
    const version =
      typeof payload['version'] === 'string' && payload['version'].length > 0
        ? payload['version'].slice(0, 40)
        : REAL_BROWSER_EXTENSION_FALLBACK_VERSION;
    const autoMode = payload['mode'] === 'auto';
    const code = typeof payload['code'] === 'string' ? payload['code'] : null;
    const token = typeof payload['token'] === 'string' ? payload['token'] : null;

    if (autoMode) {
      const nonce = payload['nonce'];
      if (handshakeNonce === null || typeof nonce !== 'string' || nonce !== handshakeNonce) {
        return null;
      }
      return this.#issueAutoToken(connection, name, version);
    }

    if (code !== null) {
      const pairing = this.#pairing;
      if (pairing === null || pairing.expiresAt <= this.#now()) return null;
      const parsed = parsePairingCode(code);
      if (parsed === null || parsed.port !== this.#server.port) return null;
      const expected = Buffer.from(pairing.secret, 'utf8');
      const provided = Buffer.from(parsed.secret, 'utf8');
      if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
        return null;
      }
      // 一次性：验证通过立即作废。
      this.#pairing = null;
      return this.#issueToken(connection, name, version);
    }

    if (token !== null && this.#tokenHash !== null) {
      if (!safeEqualHex(hashToken(token), this.#tokenHash)) return null;
      // 客户端证明了持有有效 token：记住明文供后续 auto 握手复用（不落盘）。
      this.#activeToken = token;
      this.#adoptExtension(connection, name, version);
      return '';
    }
    return null;
  }

  /**
   * auto 握手签发策略：
   * - 内存已有与 `#tokenHash` 匹配的 token 明文时直接复用（不轮换、不写盘）；
   * - 否则按全局最小间隔签发新 token（首次配对 / 重启或重置后的首次握手会轮换并写盘）；
   *   间隔内超限返回 null（调用方以 4003 拒绝，扩展会退避重试）。
   */
  #issueAutoToken(connection: LiteWsConnection, name: string, version: string): string | null {
    if (
      this.#tokenHash !== null &&
      this.#activeToken !== null &&
      hashToken(this.#activeToken) === this.#tokenHash
    ) {
      this.#adoptExtension(connection, name, version);
      return this.#activeToken;
    }
    const now = this.#now();
    if (now - this.#lastAutoTokenIssuedAt < this.#autoTokenMinIntervalMs) return null;
    this.#lastAutoTokenIssuedAt = now;
    return this.#issueToken(connection, name, version);
  }

  /** 签发新的持久 token：只存哈希（内存另存明文供 auto 复用），并连同实际监听端口原子落盘。 */
  #issueToken(connection: LiteWsConnection, name: string, version: string): string {
    const issued = randomBytes(32).toString('hex');
    const hash = hashToken(issued);
    this.#tokenHash = hash;
    this.#activeToken = issued;
    if (this.#server.port > 0) this.#persistedPort = this.#server.port;
    this.#persistState();
    this.#adoptExtension(connection, name, version);
    return issued;
  }

  #adoptExtension(connection: LiteWsConnection, name: string, version: string): void {
    const previous = this.#extension;
    this.#extension = connection;
    this.#extensionInfo = { name, version, connectedAt: this.#now() };
    if (previous !== null && previous !== connection) {
      // 旧连接的 onClose 会因为 this.#extension 已指向新连接而不再走 #failPending，
      // 必须在替换时立即失败它身上的挂起请求，避免调用方白等 30s 超时。
      this.#failPending(
        new AppError('BROWSER_UNAVAILABLE', '真实浏览器扩展连接已被新的扩展连接替换'),
      );
      previous.close(4001, 'replaced');
    }
  }

  #onAuthenticatedMessage(connection: LiteWsConnection, payload: Record<string, unknown>): void {
    // 被替换 / 已断开的旧连接不能再发请求、事件或伪造响应。
    if (connection !== this.#extension) return;
    const type = payload['type'];
    if (type === 'res') {
      const id = payload['id'];
      if (typeof id !== 'number' && typeof id !== 'string') return;
      const key = String(id);
      const pending = this.#pending.get(key);
      if (pending === undefined) return;
      this.#pending.delete(key);
      clearTimeout(pending.timer);
      if (payload['ok'] === true) {
        pending.resolve(payload['value']);
      } else {
        const error = isRecord(payload['error']) ? payload['error'] : {};
        const code = typeof error['code'] === 'string' ? error['code'] : 'INTERNAL';
        const message =
          typeof error['message'] === 'string' ? error['message'] : '真实浏览器操作失败';
        const details = isRecord(error['details'])
          ? (error['details'] as Record<string, unknown>)
          : undefined;
        pending.reject(new AppError(code, message, details));
      }
      return;
    }
    if (type === 'req') {
      const envelope = payload as unknown as RequestEnvelope;
      const id = envelope.id;
      if (typeof id !== 'number' && typeof id !== 'string') return;
      const respond = (value: unknown, error?: unknown): void => {
        if (error !== undefined) {
          const appError = error instanceof AppError ? error : null;
          connection.sendText(
            JSON.stringify({
              type: 'res',
              id,
              ok: false,
              error: appError
                ? { code: appError.code, message: appError.message, details: appError.details }
                : { code: 'INTERNAL', message: '真实浏览器请求处理失败' },
            }),
          );
          return;
        }
        connection.sendText(JSON.stringify({ type: 'res', id, ok: true, value }));
      };
      const handler = this.#options.onRequest;
      if (handler === undefined || envelope.method !== 'net.decide') {
        respond(undefined, new AppError('INVALID_INPUT', `不支持的扩展请求：${envelope.method}`));
        return;
      }
      void Promise.resolve()
        .then(() => handler(envelope.method, envelope.params))
        .then(
          (value) => respond(value),
          (error: unknown) => respond(undefined, error),
        );
      return;
    }
    if (type === 'event') {
      const method = payload['method'];
      if (typeof method !== 'string') return;
      const params = payload['params'];
      this.#options.onEvent?.(method, params);
      for (const listener of this.#eventListeners) {
        try {
          listener(method, params);
        } catch {
          // 监听器失败不影响连接。
        }
      }
    }
  }
}
