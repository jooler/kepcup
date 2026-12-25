/**
 * 官方中转的 APNs 发送器（Node 运行层）：
 *  - `node:crypto` 签发 ES256 JWT（P-256，header `{alg,kid}` / claims `{iss,iat}`），
 *    缓存 50 分钟（< APNs 1 小时上限，且不高于每 20 分钟刷新一次的建议上限）；
 *  - `node:http2` POST `api.push.apple.com` / `api.sandbox.push.apple.com`；
 *  - 200 → sent；410 Unregistered → unregistered（token 失效）；403 ExpiredProviderToken
 *    自动刷新 JWT 重试一次；其它状态 / 网络 / 超时 → failed（本地日志只记状态与 reason，
 *    绝不记录 device token、通知内容、会话 id 或客户端 IP）；
 *  - 并发闸门：默认最多 4 并发、队列 32，超出返回 throttled。
 *
 * 无新增依赖（Node 内置 http2 / crypto）。
 */

import { createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { connect as http2Connect, type ClientHttp2Session } from 'node:http2';
import {
  APNS_JWT_REFRESH_MS,
  PushConcurrencyGate,
  PushThrottledError,
  base64UrlEncode,
  buildApnsJwtSigningInput,
  buildApnsRequest,
  isExpiredProviderToken,
  mapApnsResponse,
  type RelayPushDelivery,
  type RelayPushRequest,
  type RelayPushSender,
} from '../../cloudflare/relay/src/push-protocol';

export interface ApnsHttpResult {
  status: number;
  body: string;
}

export interface ApnsHttpPostArgs {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

/** HTTP/2 传输抽象（测试注入 mock，不发起真实网络请求）。 */
export type ApnsHttpPost = (args: ApnsHttpPostArgs) => Promise<ApnsHttpResult>;

export class ApnsTimeoutError extends Error {
  constructor() {
    super('apns request timeout');
    this.name = 'ApnsTimeoutError';
  }
}

export interface NodeApnsHttpPostOptions {
  /** 测试注入：把 APNs host 映射为连接 URL；默认 `https://${host}:443`。 */
  connectUrl?: (host: string) => string;
}

/** 默认 HTTP/2 传输：每次请求一条连接（低频推送场景），带超时销毁。 */
export function createNodeApnsHttpPost(options: NodeApnsHttpPostOptions = {}): ApnsHttpPost {
  const connectUrl = options.connectUrl ?? ((host: string) => `https://${host}:443`);
  return ({ host, path, headers, body, timeoutMs }) =>
    new Promise<ApnsHttpResult>((resolve, reject) => {
      let session: ClientHttp2Session;
      try {
        session = http2Connect(connectUrl(host));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      let settled = false;
      const timerRef: { handle?: ReturnType<typeof setTimeout> } = {};
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timerRef.handle !== undefined) clearTimeout(timerRef.handle);
        try {
          session.close();
        } catch {
          // 已关闭 / 已销毁
        }
        fn();
      };
      timerRef.handle = setTimeout(() => {
        finish(() => {
          try {
            session.destroy();
          } catch {
            // 已销毁
          }
          reject(new ApnsTimeoutError());
        });
      }, timeoutMs);

      session.on('error', (error) => finish(() => reject(error)));
      let request: ReturnType<ClientHttp2Session['request']>;
      try {
        request = session.request({
          ':method': 'POST',
          ':path': path,
          ...headers,
          'content-length': String(Buffer.byteLength(body)),
        });
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
        return;
      }
      let status = 0;
      let responseBody = '';
      request.setEncoding('utf8');
      request.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status'] ?? 0);
      });
      request.on('data', (chunk: string) => {
        // APNs 错误体很小（JSON reason），限长防止异常响应占内存。
        if (responseBody.length < 8192) responseBody += chunk;
      });
      request.on('end', () => {
        finish(() => {
          if (status === 0) reject(new Error('apns response missing status'));
          else resolve({ status, body: responseBody });
        });
      });
      request.on('error', (error) => finish(() => reject(error)));
      try {
        request.end(body);
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
}

export interface NodeApnsSenderOptions {
  keyId: string;
  teamId: string;
  keyP8: string;
  bundleId: string;
  now?: () => number;
  timeoutMs?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  /** 测试注入：替换 HTTP/2 传输。 */
  post?: ApnsHttpPost;
  /** 错误日志（只含状态 / reason，不含 token / 通知内容）。 */
  onError?: (message: string) => void;
  /** 测试注入：JWT 刷新周期，默认 50 分钟。 */
  jwtRefreshMs?: number;
}

export const DEFAULT_APNS_TIMEOUT_MS = 10_000;
export const DEFAULT_APNS_MAX_CONCURRENT = 4;
export const DEFAULT_APNS_MAX_QUEUE = 32;

export function createNodeApnsSender(options: NodeApnsSenderOptions): RelayPushSender {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_APNS_TIMEOUT_MS;
  const post = options.post ?? createNodeApnsHttpPost();
  const gate = new PushConcurrencyGate(
    options.maxConcurrent ?? DEFAULT_APNS_MAX_CONCURRENT,
    options.maxQueue ?? DEFAULT_APNS_MAX_QUEUE,
  );
  const jwtRefreshMs = options.jwtRefreshMs ?? APNS_JWT_REFRESH_MS;
  const logError =
    options.onError ?? ((message: string) => process.stderr.write(`[relay-node] ${message}\n`));
  const key = createPrivateKey(options.keyP8);
  let cachedJwt: { token: string; issuedAtMs: number } | null = null;

  function getJwt(forceRefresh: boolean): string {
    const nowMs = now();
    if (!forceRefresh && cachedJwt !== null && nowMs - cachedJwt.issuedAtMs < jwtRefreshMs) {
      return cachedJwt.token;
    }
    const issuedAtSec = Math.floor(nowMs / 1000);
    const { signingInput } = buildApnsJwtSigningInput({
      keyId: options.keyId,
      teamId: options.teamId,
      issuedAtSec,
    });
    // APNs JWT 的 ES256 签名要求 IEEE P1363（r‖s 64 字节），不是默认 DER。
    const signature = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
      key,
      dsaEncoding: 'ieee-p1363',
    });
    const token = `${signingInput}.${base64UrlEncode(signature)}`;
    cachedJwt = { token, issuedAtMs: nowMs };
    return token;
  }

  async function postWithTimeout(request: RelayPushRequest, jwt: string): Promise<ApnsHttpResult> {
    const spec = buildApnsRequest(request, { bundleId: options.bundleId, jwt });
    const timer: { handle?: ReturnType<typeof setTimeout> } = {};
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer.handle = setTimeout(() => reject(new ApnsTimeoutError()), timeoutMs);
    });
    try {
      return await Promise.race([post({ ...spec, timeoutMs }), timeoutPromise]);
    } finally {
      if (timer.handle !== undefined) clearTimeout(timer.handle);
    }
  }

  async function attempt(request: RelayPushRequest): Promise<RelayPushDelivery> {
    let response: ApnsHttpResult;
    try {
      response = await postWithTimeout(request, getJwt(false));
      if (isExpiredProviderToken(response.status, response.body)) {
        // JWT 过期：刷新后重试一次（APNs 建议 <1h 轮换）。
        response = await postWithTimeout(request, getJwt(true));
      }
    } catch (error) {
      const timedOut =
        error instanceof ApnsTimeoutError ||
        (error as { name?: string } | null)?.name === 'ApnsTimeoutError' ||
        (error as { code?: string } | null)?.code === 'ETIMEDOUT';
      const reason = timedOut ? 'timeout' : 'network_error';
      logError(`apns push failed reason=${reason}`);
      return { status: 'failed', reason, retryable: true };
    }
    const delivery = mapApnsResponse(response.status, response.body);
    if (delivery.status !== 'sent') {
      logError(
        `apns push ${delivery.status} http=${delivery.httpStatus ?? 0} reason=${delivery.reason ?? 'unknown'}`,
      );
    }
    return delivery;
  }

  return {
    async send(request: RelayPushRequest): Promise<RelayPushDelivery> {
      try {
        return await gate.run(() => attempt(request));
      } catch (error) {
        if (error instanceof PushThrottledError) {
          logError('apns push throttled: concurrency queue full');
          return { status: 'throttled', reason: 'push_concurrency_limit', retryable: true };
        }
        // 发送器异常不外抛（不能影响中转转发）。
        logError(`apns push failed reason=sender_error`);
        return { status: 'failed', reason: 'sender_error', retryable: true };
      }
    },
  };
}
