/**
 * 中继推送协议（APNs，官方中转）的中转侧自包含实现：
 * 与 `packages/shared/src/domain/remote.ts` 的 `relayPush*` 契约手工同步——
 * 中转不 import `@kepcup/shared`（Worker 独立构建、Node 中转不装 zod），
 * 两边一致性由 `test/envelope-sync.test.ts` 钉住。
 *
 * 职责：
 *  - `parsePushRequest`：校验 anchor 发来的 `push.request.data`（mirror zod schema）；
 *  - `buildPushResultFrame`：构造 `push.result` 明文结果帧；
 *  - `buildApnsRequest` / `mapApnsResponse`：APNs HTTP/2 请求与响应映射（Node / Worker 共用）；
 *  - ES256 JWT 签名输入的构造（签名本身分别在 Node `node:crypto` 与 Worker WebCrypto）；
 *  - 并发闸门（简单限流）与默认通用文案。
 *
 * 隐私：本模块不持久化 token / payload，不把 token 或通知内容写进日志。
 */

import { RELAY_PROTOCOL_VERSION } from './envelope';

// --- 与 shared 同步的常量 / 类型 -----------------------------------------------

export const RELAY_PUSH_DEFAULT_TITLE = 'KepCup';
export const RELAY_PUSH_DEFAULT_BODY = '有新的授权请求';
export const RELAY_PUSH_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const RELAY_PUSH_TOKEN_PATTERN = /^[0-9a-fA-F]{32,256}$/;
const PUSH_FIELD_PATTERN = /^[A-Za-z0-9._-]+$/;
const PUSH_PLATFORMS = ['ios'] as const;
const PUSH_ENVIRONMENTS = ['production', 'sandbox'] as const;
const PUSH_TYPES = ['alert', 'background'] as const;

export type RelayPushPlatform = (typeof PUSH_PLATFORMS)[number];
export type RelayPushEnvironment = (typeof PUSH_ENVIRONMENTS)[number];
export type RelayPushType = (typeof PUSH_TYPES)[number];

export interface RelayPushPayload {
  title?: string;
  body?: string;
  collapseId?: string;
  threadId?: string;
  pushType?: RelayPushType;
}

export interface RelayPushRequest {
  requestId: string;
  token: string;
  platform: RelayPushPlatform;
  environment: RelayPushEnvironment;
  payload?: RelayPushPayload;
}

export type RelayPushResultStatus =
  'sent' | 'unregistered' | 'failed' | 'disabled' | 'invalid' | 'throttled';

export interface RelayPushResult {
  requestId: string;
  status: RelayPushResultStatus;
  httpStatus?: number;
  reason?: string;
  retryable?: boolean;
}

/** 发送器返回的投递结果（requestId 由 RelaySessionLogic 回填）。 */
export type RelayPushDelivery = Omit<RelayPushResult, 'requestId'>;

/** 中转侧 APNs 发送器接口（Node 用 http2，Worker 用 fetch）。 */
export interface RelayPushSender {
  send(request: RelayPushRequest): Promise<RelayPushDelivery>;
}

// --- 请求校验（mirror shared relayPushRequestSchema） ---------------------------

export type PushRequestParseResult =
  { ok: true; request: RelayPushRequest } | { ok: false; requestId: string; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(requestId: string, reason: string): PushRequestParseResult {
  return { ok: false, requestId, reason };
}

/** 与 zod v4 的字符串 length 语义对齐：按 Unicode 码点计数（emoji 记 1）。 */
function codePointLength(value: string): number {
  return [...value].length;
}

function parsePushPayload(value: unknown): RelayPushPayload | null {
  if (!isPlainObject(value)) return null;
  const payload: RelayPushPayload = {};
  if (value.title !== undefined) {
    if (
      typeof value.title !== 'string' ||
      codePointLength(value.title) < 1 ||
      codePointLength(value.title) > 120
    ) {
      return null;
    }
    payload.title = value.title;
  }
  if (value.body !== undefined) {
    if (
      typeof value.body !== 'string' ||
      codePointLength(value.body) < 1 ||
      codePointLength(value.body) > 500
    ) {
      return null;
    }
    payload.body = value.body;
  }
  for (const key of ['collapseId', 'threadId'] as const) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (
      typeof raw !== 'string' ||
      raw.length < 1 ||
      raw.length > 64 ||
      !PUSH_FIELD_PATTERN.test(raw)
    ) {
      return null;
    }
    payload[key] = raw;
  }
  if (value.pushType !== undefined) {
    if (
      typeof value.pushType !== 'string' ||
      !(PUSH_TYPES as readonly string[]).includes(value.pushType)
    ) {
      return null;
    }
    payload.pushType = value.pushType as RelayPushType;
  }
  return payload;
}

/**
 * 校验 `push.request` 帧的 `data`；未知字段按 zod 默认 strip 语义丢弃
 *（不会转发给 APNs）。校验失败时尽力回显 requestId 供桌面关联结果。
 */
export function parsePushRequest(data: unknown): PushRequestParseResult {
  if (!isPlainObject(data)) return invalid('', 'push request must be an object');
  const echoedId =
    typeof data.requestId === 'string' && codePointLength(data.requestId) <= 64
      ? data.requestId
      : '';
  if (typeof data.requestId !== 'string' || !RELAY_PUSH_REQUEST_ID_PATTERN.test(data.requestId)) {
    return invalid(echoedId, 'invalid requestId');
  }
  if (typeof data.token !== 'string' || !RELAY_PUSH_TOKEN_PATTERN.test(data.token)) {
    return invalid(data.requestId, 'invalid token');
  }
  if (
    typeof data.platform !== 'string' ||
    !(PUSH_PLATFORMS as readonly string[]).includes(data.platform)
  ) {
    return invalid(data.requestId, 'invalid platform');
  }
  if (
    typeof data.environment !== 'string' ||
    !(PUSH_ENVIRONMENTS as readonly string[]).includes(data.environment)
  ) {
    return invalid(data.requestId, 'invalid environment');
  }
  let payload: RelayPushPayload | undefined;
  if (data.payload !== undefined) {
    const parsed = parsePushPayload(data.payload);
    if (parsed === null) return invalid(data.requestId, 'invalid payload');
    payload = parsed;
  }
  return {
    ok: true,
    request: {
      requestId: data.requestId,
      token: data.token,
      platform: data.platform as RelayPushPlatform,
      environment: data.environment as RelayPushEnvironment,
      ...(payload === undefined ? {} : { payload }),
    },
  };
}

/** 构造 `push.result` 帧（中转自产明文，`n` 恒 0，结果走 `data`）。 */
export function buildPushResultFrame(
  sid: string,
  did: string | undefined,
  result: RelayPushResult,
): string {
  return JSON.stringify({
    v: RELAY_PROTOCOL_VERSION,
    sid,
    type: 'push.result',
    ...(did === undefined ? {} : { did }),
    n: 0,
    data: result,
  });
}

// --- APNs 请求构造（Node / Worker 共用） ----------------------------------------

export const APNS_HOSTS: Record<RelayPushEnvironment, string> = {
  production: 'api.push.apple.com',
  sandbox: 'api.sandbox.push.apple.com',
};

export interface ApnsHttpRequestSpec {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

/** 组装发往 APNs 的 HTTP/2 请求（不含 `:method` 等伪头）。 */
export function buildApnsRequest(
  request: RelayPushRequest,
  auth: { bundleId: string; jwt: string },
): ApnsHttpRequestSpec {
  const payload = request.payload ?? {};
  const pushType = payload.pushType ?? 'alert';
  const aps =
    pushType === 'background'
      ? { 'content-available': 1 }
      : {
          alert: {
            title: payload.title ?? RELAY_PUSH_DEFAULT_TITLE,
            body: payload.body ?? RELAY_PUSH_DEFAULT_BODY,
          },
          sound: 'default',
          ...(payload.threadId === undefined ? {} : { 'thread-id': payload.threadId }),
        };
  const headers: Record<string, string> = {
    authorization: `bearer ${auth.jwt}`,
    'apns-topic': auth.bundleId,
    'apns-push-type': pushType,
    'apns-priority': pushType === 'background' ? '5' : '10',
    'content-type': 'application/json',
  };
  if (payload.collapseId !== undefined) headers['apns-collapse-id'] = payload.collapseId;
  return {
    host: APNS_HOSTS[request.environment],
    path: `/3/device/${request.token}`,
    headers,
    body: JSON.stringify({ aps }),
  };
}

/** 从 APNs 错误响应体解析 `reason`（非 JSON / 无字段返回 undefined）。 */
export function parseApnsReason(bodyText: string): string | undefined {
  try {
    const value: unknown = JSON.parse(bodyText);
    if (isPlainObject(value)) {
      const reason = value.reason;
      if (typeof reason === 'string' && reason.length > 0) return reason.slice(0, 200);
    }
  } catch {
    // 非 JSON 响应体：忽略。
  }
  return undefined;
}

/** 映射 APNs HTTP 响应到中转结果（200 / 410 Unregistered / 其它错误）。 */
export function mapApnsResponse(status: number, bodyText: string): RelayPushDelivery {
  const reason = parseApnsReason(bodyText);
  if (status === 200) return { status: 'sent', httpStatus: 200 };
  if (status === 410) {
    return {
      status: 'unregistered',
      httpStatus: 410,
      reason: reason ?? 'Unregistered',
      retryable: false,
    };
  }
  return {
    status: 'failed',
    httpStatus: status,
    reason: reason ?? `http_${status}`,
    retryable: status === 429 || status >= 500,
  };
}

/** 403 ExpiredProviderToken：JWT 过期，发送器应刷新后重试一次。 */
export function isExpiredProviderToken(status: number, bodyText: string): boolean {
  return status === 403 && parseApnsReason(bodyText) === 'ExpiredProviderToken';
}

// --- ES256 JWT 构造（签名由运行层完成）------------------------------------------

/** JWT 缓存刷新周期：APNs 要求 <1 小时且不要高于每 20 分钟一次，取 50 分钟。 */
export const APNS_JWT_REFRESH_MS = 50 * 60 * 1000;

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** 无依赖的 base64url（无填充）编码：Node 与 Worker 共用。 */
export function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64URL_ALPHABET[a >> 2];
    out += B64URL_ALPHABET[((a & 0x03) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) out += B64URL_ALPHABET[((b & 0x0f) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) out += B64URL_ALPHABET[c & 0x3f];
  }
  return out;
}

const textEncoder = new TextEncoder();

export interface ApnsJwtSigningInput {
  /** base64url(header) + '.' + base64url(claims)。 */
  signingInput: string;
  issuedAtSec: number;
}

/** 构造 ES256 JWT 的签名输入（header `{alg,kid}` + claims `{iss,iat}`）。 */
export function buildApnsJwtSigningInput(args: {
  keyId: string;
  teamId: string;
  issuedAtSec: number;
}): ApnsJwtSigningInput {
  const header = base64UrlEncode(
    textEncoder.encode(JSON.stringify({ alg: 'ES256', kid: args.keyId })),
  );
  const claims = base64UrlEncode(
    textEncoder.encode(JSON.stringify({ iss: args.teamId, iat: args.issuedAtSec })),
  );
  return { signingInput: `${header}.${claims}`, issuedAtSec: args.issuedAtSec };
}

// --- 并发闸门（发送器共用） -----------------------------------------------------

export class PushThrottledError extends Error {
  constructor() {
    super('push concurrency queue is full');
    this.name = 'PushThrottledError';
  }
}

/** 简单并发闸门：active ≤ maxConcurrent，等待队列 ≤ maxQueue，超出直接抛 throttled。 */
export class PushConcurrencyGate {
  #active = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue: number,
  ) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('maxConcurrent must be a positive integer');
    }
    if (!Number.isInteger(maxQueue) || maxQueue < 0) {
      throw new Error('maxQueue must be a non-negative integer');
    }
  }

  get active(): number {
    return this.#active;
  }

  get queued(): number {
    return this.#waiters.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.#acquire();
    try {
      return await task();
    } finally {
      this.#release();
    }
  }

  #acquire(): Promise<void> {
    if (this.#active < this.maxConcurrent) {
      this.#active += 1;
      return Promise.resolve();
    }
    if (this.#waiters.length >= this.maxQueue) {
      return Promise.reject(new PushThrottledError());
    }
    return new Promise<void>((resolve) => {
      this.#waiters.push(() => {
        // 槽位直接移交：active 保持不变。
        resolve();
      });
    });
  }

  #release(): void {
    const next = this.#waiters.shift();
    if (next !== undefined) {
      next();
      return;
    }
    this.#active -= 1;
  }
}
