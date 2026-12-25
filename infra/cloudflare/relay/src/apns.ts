/**
 * Cloudflare Worker 版的 APNs 发送器（可选配置；与 Node 版协议/行为一致）：
 *  - Worker 没有 `node:http2` / `node:crypto`：用 WebCrypto 签发 ES256 JWT，
 *    用 `fetch`（Workers 对外请求走 HTTP/2）POST Apple 推送服务；
 *  - 与 Node 版共用 `push-protocol.ts` 的请求构造 / 响应映射 / JWT 输入 / 并发闸门；
 *  - 环境变量（Worker secrets / vars）：APNS_ENABLED / APNS_KEY_ID / APNS_TEAM_ID /
 *    APNS_KEY_P8（PEM 或 base64 PEM）/ APNS_BUNDLE_ID；未配置时返回 undefined，
 *    `RelaySessionLogic` 降级回 push.result disabled，不影响普通转发。
 */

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
} from './push-protocol';

export interface WorkerApnsEnv {
  APNS_ENABLED?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_KEY_P8?: string;
  APNS_BUNDLE_ID?: string;
}

export interface WorkerApnsConfig {
  keyId: string;
  teamId: string;
  keyP8: string;
  bundleId: string;
}

const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function decodeWorkerPem(raw: string): string | null {
  const value = raw.trim();
  if (value === '') return null;
  let pem: string;
  if (value.includes('-----BEGIN')) {
    pem = value.replace(/\\n/g, '\n');
  } else {
    try {
      pem = atob(value.replace(/\s+/g, ''));
    } catch {
      return null;
    }
  }
  return pem.includes('-----BEGIN') ? pem.trim() : null;
}

/** 解析 Worker 环境变量；未配置 / 不完整 / 非法时返回 null（降级 disabled）。 */
export function loadWorkerApnsConfig(
  env: WorkerApnsEnv,
): { config: WorkerApnsConfig } | { error: string } {
  const enabledRaw = (env.APNS_ENABLED ?? '').trim().toLowerCase();
  if (FALSE_VALUES.has(enabledRaw)) return { error: 'APNS_ENABLED is off' };
  if (enabledRaw !== '' && !TRUE_VALUES.has(enabledRaw)) {
    return { error: `invalid APNS_ENABLED "${env.APNS_ENABLED ?? ''}"` };
  }
  const keyId = (env.APNS_KEY_ID ?? '').trim();
  const teamId = (env.APNS_TEAM_ID ?? '').trim();
  const bundleId = (env.APNS_BUNDLE_ID ?? '').trim();
  const rawKey = (env.APNS_KEY_P8 ?? '').trim();
  const missing: string[] = [];
  if (keyId === '') missing.push('APNS_KEY_ID');
  if (teamId === '') missing.push('APNS_TEAM_ID');
  if (rawKey === '') missing.push('APNS_KEY_P8');
  if (bundleId === '') missing.push('APNS_BUNDLE_ID');
  if (missing.length > 0) return { error: `missing ${missing.join(', ')}` };
  const pem = decodeWorkerPem(rawKey);
  if (pem === null) return { error: 'invalid APNS_KEY_P8' };
  return { config: { keyId, teamId, keyP8: pem, bundleId } };
}

export interface WorkerApnsSenderOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  jwtRefreshMs?: number;
  onError?: (message: string) => void;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createWorkerApnsSender(
  config: WorkerApnsConfig,
  options: WorkerApnsSenderOptions = {},
): RelayPushSender {
  const fetchImpl =
    options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const gate = new PushConcurrencyGate(options.maxConcurrent ?? 4, options.maxQueue ?? 32);
  const jwtRefreshMs = options.jwtRefreshMs ?? APNS_JWT_REFRESH_MS;
  const logError =
    options.onError ??
    ((message: string) => {
      console.warn(`[relay] ${message}`);
    });
  const encoder = new TextEncoder();
  let signingKey: Promise<CryptoKey> | null = null;
  let cachedJwt: { token: string; issuedAtMs: number } | null = null;

  function getKey(): Promise<CryptoKey> {
    signingKey ??= crypto.subtle.importKey(
      'pkcs8',
      pemToDer(config.keyP8),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    return signingKey;
  }

  async function getJwt(forceRefresh: boolean): Promise<string> {
    const nowMs = now();
    if (!forceRefresh && cachedJwt !== null && nowMs - cachedJwt.issuedAtMs < jwtRefreshMs) {
      return cachedJwt.token;
    }
    const issuedAtSec = Math.floor(nowMs / 1000);
    const { signingInput } = buildApnsJwtSigningInput({
      keyId: config.keyId,
      teamId: config.teamId,
      issuedAtSec,
    });
    const key = await getKey();
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      encoder.encode(signingInput),
    );
    const token = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
    cachedJwt = { token, issuedAtMs: nowMs };
    return token;
  }

  async function postWithTimeout(
    request: RelayPushRequest,
    jwt: string,
  ): Promise<{ status: number; body: string }> {
    const spec = buildApnsRequest(request, { bundleId: config.bundleId, jwt });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`https://${spec.host}${spec.path}`, {
        method: 'POST',
        headers: spec.headers,
        body: spec.body,
        redirect: 'manual',
        signal: controller.signal,
      });
      return { status: response.status, body: await response.text() };
    } finally {
      clearTimeout(timer);
    }
  }

  async function attempt(request: RelayPushRequest): Promise<RelayPushDelivery> {
    let response: { status: number; body: string };
    try {
      response = await postWithTimeout(request, await getJwt(false));
      if (isExpiredProviderToken(response.status, response.body)) {
        response = await postWithTimeout(request, await getJwt(true));
      }
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      const reason = name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'network_error';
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
        logError('apns push failed reason=sender_error');
        return { status: 'failed', reason: 'sender_error', retryable: true };
      }
    },
  };
}

/** 从 Worker env 构建发送器；未配置 / 配置非法时返回 undefined（降级 disabled）。 */
export function createWorkerApnsSenderFromEnv(
  env: WorkerApnsEnv,
  options: WorkerApnsSenderOptions = {},
): RelayPushSender | undefined {
  const loaded = loadWorkerApnsConfig(env);
  if ('error' in loaded) return undefined;
  return createWorkerApnsSender(loaded.config, options);
}
