import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AppError,
  type RealBrowserCreatePairingOutput,
  type RealBrowserRelayStatus,
} from '@kepcup/shared';
import { LocalWsServer, type LiteWsConnection } from './ws-server-lite.js';

/**
 * 真实浏览器本地 relay（docs/design/69-real-browser-driver.md）：
 * 桌面主进程只监听 127.0.0.1 的随机端口，Chrome MV3 扩展用 WebSocket 连上来，
 * 由桌面端调用 CDP（扩展内 chrome.debugger 转发）驱动用户真实浏览器。
 *
 * 鉴权（两层）：
 * 1. 一次性配对码：设置页「生成配对码」得到 `kepcup-<port>-<secret>`，5 分钟有效、
 *    用一次即作废；扩展在弹窗里粘贴后发送 `auth { code }`。
 * 2. 持久令牌：配对成功时服务器生成 32 字节随机 token 发给扩展（只此一次），
 *    磁盘只存 sha256(token)（`browser/real-extension.json`，0600），不落明文；
 *    之后扩展重连发送 `auth { token }`，服务器哈希常量时间比对。
 *
 * 协议（JSON 文本帧，4 MiB 上限由 LocalWsServer 保证）：
 * - 桌面 → 扩展：`{ type: 'req', id, method, params }`
 * - 扩展 → 桌面：`{ type: 'res', id, ok, value? , error? }`
 * - 扩展 → 桌面请求（如 `net.decide`）：同样的 `req`；桌面回 `res`
 * - 事件：`{ type: 'event', method, params }`；心跳：`{ type: 'ping' }` → `{ type: 'pong' }`
 *
 * 安全：状态接口只返回 paired / connected / 扩展名与版本，不回显 token 或配对码；
 * 所有日志由上层负责，不打印 token / 配对码明文。
 */

export const REAL_BROWSER_PAIRING_TTL_MS = 5 * 60 * 1000;
const AUTH_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PAIRING_CODE_PREFIX = 'kepcup';

/**
 * 扩展未上报 version 时的回退版本号：与 `infra/chrome-extension/manifest.json` 的
 * `version` 保持一致（`real-browser-extension.test.ts` 有静态守卫比对两者）。
 */
export const REAL_BROWSER_EXTENSION_FALLBACK_VERSION = '0.1.1';

interface PersistedToken {
  tokenHash: string;
}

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

export interface RealBrowserRelayOptions {
  /** 数据目录（持久令牌哈希文件落在 `<dataDir>/real-extension.json`，即 browser 数据根）。 */
  dataDir: string;
  /** 可注入时钟（测试）。 */
  now?: () => number;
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
    this.#tokenPath = path.join(options.dataDir, 'real-extension.json');
    this.#loadToken();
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

  async ensureStarted(): Promise<number> {
    return await this.#server.start();
  }

  /** 生成一次性配对码（新的码使旧码作废；需要 relay 已开始监听）。 */
  async createPairing(): Promise<RealBrowserCreatePairingOutput> {
    const port = await this.ensureStarted();
    const secret = randomBytes(8).toString('hex');
    const expiresAt = this.#now() + REAL_BROWSER_PAIRING_TTL_MS;
    this.#pairing = { secret, expiresAt };
    return { code: formatPairingCode(port, secret), port, expiresAt };
  }

  /** 撤销配对：删除持久化令牌、断开扩展、清空挂起请求与配对码。 */
  async resetPairing(): Promise<{ ok: true }> {
    this.#tokenHash = null;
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
    return { ok: true };
  }

  async status(): Promise<RealBrowserRelayStatus> {
    // 不自动启动监听：只在首次配对 / ensurePage 时才在 127.0.0.1 随机端口监听。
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
        '真实浏览器扩展未连接：请在 Chrome 扩展弹窗中粘贴设置里的配对码完成配对，并保持 KepCup 在运行',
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
    this.#failPending(new AppError('BROWSER_UNAVAILABLE', '真实浏览器宿主已关闭'));
    await this.#server.close();
  }

  #failPending(error: unknown): void {
    for (const [key, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(key);
    }
  }

  #loadToken(): void {
    try {
      if (!existsSync(this.#tokenPath)) return;
      const parsed = JSON.parse(readFileSync(this.#tokenPath, 'utf8')) as unknown;
      if (
        isRecord(parsed) &&
        typeof parsed['tokenHash'] === 'string' &&
        /^[0-9a-f]{64}$/u.test(parsed['tokenHash'])
      ) {
        this.#tokenHash = parsed['tokenHash'];
      }
    } catch {
      // 损坏的令牌文件视为未配对（fail-closed）。
      this.#tokenHash = null;
    }
  }

  #persistTokenHash(hash: string): void {
    try {
      mkdirSync(path.dirname(this.#tokenPath), { recursive: true, mode: 0o700 });
      const payload: PersistedToken = { tokenHash: hash };
      writeFileSync(this.#tokenPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    } catch {
      // 落盘失败不影响当前会话；仅影响桌面重启后的持久配对。
    }
  }

  #acceptConnection(connection: LiteWsConnection): void {
    if (this.#closed) {
      connection.close(1001, 'closed');
      return;
    }
    let authenticated = false;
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
        if (type !== 'auth') return;
        const result = this.#authenticate(connection, payload);
        if (result === null) {
          connection.close(4003, 'auth failed');
          return;
        }
        authenticated = true;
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
   * 校验 auth 消息：一次性配对码（配对并签发持久 token）或既有 token。
   * 成功返回要发给扩展的 token（已有 token 重连时不重复下发，返回 undefined 对应的
   * `null` 由调用方区分？这里返回新增 token 或空串标记成功）。
   */
  #authenticate(connection: LiteWsConnection, payload: Record<string, unknown>): string | null {
    const name =
      typeof payload['name'] === 'string' && payload['name'].length > 0
        ? payload['name'].slice(0, 120)
        : 'KepCup 真实浏览器桥接';
    const version =
      typeof payload['version'] === 'string' && payload['version'].length > 0
        ? payload['version'].slice(0, 40)
        : REAL_BROWSER_EXTENSION_FALLBACK_VERSION;
    const code = typeof payload['code'] === 'string' ? payload['code'] : null;
    const token = typeof payload['token'] === 'string' ? payload['token'] : null;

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
      const issued = randomBytes(32).toString('hex');
      const hash = hashToken(issued);
      this.#tokenHash = hash;
      this.#persistTokenHash(hash);
      this.#adoptExtension(connection, name, version);
      return issued;
    }

    if (token !== null && this.#tokenHash !== null) {
      if (!safeEqualHex(hashToken(token), this.#tokenHash)) return null;
      this.#adoptExtension(connection, name, version);
      return '';
    }
    return null;
  }

  #adoptExtension(connection: LiteWsConnection, name: string, version: string): void {
    const previous = this.#extension;
    this.#extension = connection;
    this.#extensionInfo = { name, version, connectedAt: this.#now() };
    if (previous !== null && previous !== connection) {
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
