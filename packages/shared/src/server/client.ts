/**
 * KepCup Server（C 端公共平台）瘦 fetch 客户端。
 *
 * 只做三件事：拼 URL / 附 Bearer 令牌、解 JSON、把契约错误
 * `{error: {code, message, requestId?, details?}}` 转成 `ServerApiError`。
 * 不做自动重试 / refresh——令牌刷新由调用方显式调用 `refreshToken()` 并自行处理
 * 重放吊销（refresh 轮换是服务端有状态语义，客户端隐式重试会触发家族吊销）。
 *
 * 契约权威源：`packages/shared/src/server/openapi.yaml`（由 openapi-typescript 生成
 * `./generated/openapi.ts`）。
 */
import type { components, paths } from './generated/openapi.js';

export type ServerSchemas = components['schemas'];
export type ServerSchema<K extends keyof ServerSchemas> = ServerSchemas[K];
export type ServerPaths = paths;

export const SERVER_API_VERSION = '1.0.0' as const;
export const SERVER_API_PREFIX = '/api/v1' as const;

/** 服务端契约错误（ErrorResponse）。 */
export class ServerApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: { requestId?: string; details?: unknown },
  ) {
    super(message);
    this.name = 'ServerApiError';
    this.status = status;
    this.code = code;
    if (extra?.requestId !== undefined) this.requestId = extra.requestId;
    if (extra?.details !== undefined) this.details = extra.details;
  }
}

/** 网络层失败（非 HTTP 响应）：fetch 抛错或超时中止。 */
export class ServerNetworkError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'ServerNetworkError';
    this.cause = cause;
  }
}

export type ServerTokenGetter = () =>
  string | null | undefined | Promise<string | null | undefined>;

export interface ServerClientOptions {
  /** 服务端基地址（如 `https://api.example.com` 或同源 `''`）。尾部斜杠会被去掉。 */
  baseUrl: string;
  /** 可注入的 fetch 实现（默认全局 fetch）。 */
  fetch?: typeof globalThis.fetch;
  /** 用户 access token（登录后返回的 15 分钟 EdDSA JWT）。 */
  getAccessToken?: ServerTokenGetter;
  /** 管理端 access token（与用户令牌互不通用）。 */
  getAdminToken?: ServerTokenGetter;
  /** 附加到每个请求的固定头（如 User-Agent / X-Client-Version）。 */
  headers?: Record<string, string>;
  /** 单请求超时（毫秒），默认 15_000；0 = 不设客户端超时。 */
  timeoutMs?: number;
}

type AuthMode = 'none' | 'bearer' | 'bearerOptional' | 'admin';

interface RequestOptions {
  auth?: AuthMode;
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

function buildQueryString(query: RequestOptions['query']): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

export class ServerClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly options: ServerClientOptions;

  constructor(options: ServerClientOptions) {
    this.options = options;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('ServerClient: no fetch implementation available');
    }
    this.fetchImpl = fetchImpl;
  }

  /** 底层请求方法（给契约之外的新端点 / 调试用；类型化封装见下方各方法）。 */
  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = `${this.baseUrl}${path}${buildQueryString(options.query)}`;
    const headers: Record<string, string> = { ...this.options.headers, ...options.headers };
    const auth = options.auth ?? 'none';
    if (auth !== 'none') {
      const getter = auth === 'admin' ? this.options.getAdminToken : this.options.getAccessToken;
      const token = await getter?.();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      } else if (auth === 'bearer' || auth === 'admin') {
        throw new ServerNetworkError(
          'ServerClient: missing access token for authenticated request',
        );
      }
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const signals: AbortSignal[] = [];
    if (options.signal) signals.push(options.signal);
    const timeoutMs = this.options.timeoutMs ?? 15_000;
    if (timeoutMs > 0 && typeof AbortSignal.timeout === 'function') {
      signals.push(AbortSignal.timeout(timeoutMs));
    }
    const signal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : typeof AbortSignal.any === 'function'
            ? AbortSignal.any(signals)
            : signals[0];

    let response: Response;
    try {
      response = await this.fetchImpl(url, { method, headers, body, signal });
    } catch (error) {
      throw new ServerNetworkError(
        `ServerClient: ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const contentType = response.headers.get('content-type') ?? '';
    const isJson = contentType.includes('application/json');
    if (!response.ok) {
      if (isJson) {
        const payload = (await response.json().catch(() => undefined)) as
          | { error?: { code?: string; message?: string; requestId?: string; details?: unknown } }
          | undefined;
        const err = payload?.error;
        throw new ServerApiError(
          response.status,
          err?.code ?? `HTTP_${response.status}`,
          err?.message ?? response.statusText ?? 'request failed',
          {
            requestId: err?.requestId ?? response.headers.get('x-request-id') ?? undefined,
            details: err?.details,
          },
        );
      }
      const text = await response.text().catch(() => '');
      throw new ServerApiError(
        response.status,
        `HTTP_${response.status}`,
        text || response.statusText || 'request failed',
      );
    }
    if (!isJson) {
      return (await response.text()) as unknown as T;
    }
    return (await response.json()) as T;
  }

  // ---- Meta ----------------------------------------------------------------

  healthz(signal?: AbortSignal): Promise<ServerSchema<'HealthResponse'>> {
    return this.request('GET', '/healthz', { signal });
  }

  getJwks(signal?: AbortSignal): Promise<ServerSchema<'JwksResponse'>> {
    return this.request('GET', '/.well-known/jwks.json', { signal });
  }

  // ---- Auth ----------------------------------------------------------------

  listOAuthProviders(
    query: { region?: string } = {},
    signal?: AbortSignal,
  ): Promise<ServerSchema<'OAuthProvidersResponse'>> {
    return this.request('GET', `${SERVER_API_PREFIX}/auth/oauth/providers`, {
      query,
      signal,
    });
  }

  createCaptcha(signal?: AbortSignal): Promise<ServerSchema<'CaptchaChallenge'>> {
    return this.request('POST', `${SERVER_API_PREFIX}/auth/captcha`, { signal });
  }

  sendSmsCode(
    body: ServerSchema<'SmsSendRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'SmsSendAccepted'>> {
    // purpose=bind 需要 Bearer（登录态）；登录验证码不带 token 也可正常发送。
    return this.request('POST', `${SERVER_API_PREFIX}/auth/sms/send`, {
      auth: 'bearerOptional',
      body,
      signal,
    });
  }

  verifySmsCode(
    body: ServerSchema<'SmsVerifyRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'TokenPairResponse'>> {
    return this.request('POST', `${SERVER_API_PREFIX}/auth/sms/verify`, {
      body,
      signal,
    });
  }

  startOAuth(
    provider: ServerSchema<'OAuthProvider'>,
    body: ServerSchema<'OAuthStartRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'OAuthStartResponse'>> {
    // intent=link（绑定第三方身份）需要 Bearer；intent=login 不要求。
    return this.request(
      'POST',
      `${SERVER_API_PREFIX}/auth/oauth/${encodeSegment(provider)}/start`,
      { auth: 'bearerOptional', body, signal },
    );
  }

  oauthCallback(
    provider: ServerSchema<'OAuthProvider'>,
    body: ServerSchema<'OAuthCallbackRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'OAuthCallbackResponse'>> {
    return this.request(
      'POST',
      `${SERVER_API_PREFIX}/auth/oauth/${encodeSegment(provider)}/callback`,
      { body, signal },
    );
  }

  exchangeAuthCode(
    body: ServerSchema<'ExchangeRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'TokenPairResponse'>> {
    return this.request('POST', `${SERVER_API_PREFIX}/auth/exchange`, {
      body,
      signal,
    });
  }

  /** Apple 令牌吊销 / 账号删除通知回调（Server-to-Server，payload 为 Apple 签名 JWT）。 */
  appleRevokeNotification(
    body: ServerSchema<'AppleRevokeRequest'>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request('POST', `${SERVER_API_PREFIX}/auth/oauth/apple/revoke`, {
      body,
      signal,
    });
  }

  refreshToken(
    body: ServerSchema<'RefreshRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'TokenPairResponse'>> {
    return this.request('POST', `${SERVER_API_PREFIX}/auth/refresh`, {
      body,
      signal,
    });
  }

  logout(body: ServerSchema<'LogoutRequest'>, signal?: AbortSignal): Promise<void> {
    return this.request('POST', `${SERVER_API_PREFIX}/auth/logout`, {
      auth: 'bearerOptional',
      body,
      signal,
    });
  }

  // ---- Account -------------------------------------------------------------

  getMe(signal?: AbortSignal): Promise<ServerSchema<'MeResponse'>> {
    return this.request('GET', `${SERVER_API_PREFIX}/me`, { auth: 'bearer', signal });
  }

  updateMe(
    body: ServerSchema<'UpdateMeRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'MeResponse'>> {
    return this.request('PATCH', `${SERVER_API_PREFIX}/me`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  listMyIdentities(signal?: AbortSignal): Promise<ServerSchema<'IdentityListResponse'>> {
    return this.request('GET', `${SERVER_API_PREFIX}/me/identities`, {
      auth: 'bearer',
      signal,
    });
  }

  unlinkIdentity(identityId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'DELETE',
      `${SERVER_API_PREFIX}/me/identities/${encodeSegment(identityId)}`,
      { auth: 'bearer', signal },
    );
  }

  /** 登录态下校验 purpose=bind 的短信验证码，把手机号绑定为当前账号的登录身份。 */
  bindPhoneIdentity(
    body: ServerSchema<'PhoneBindRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'MeResponse'>> {
    return this.request('POST', `${SERVER_API_PREFIX}/me/identities/phone`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  listMyDevices(signal?: AbortSignal): Promise<ServerSchema<'DeviceListResponse'>> {
    return this.request('GET', `${SERVER_API_PREFIX}/me/devices`, {
      auth: 'bearer',
      signal,
    });
  }

  revokeDevice(deviceId: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', `${SERVER_API_PREFIX}/me/devices/${encodeSegment(deviceId)}`, {
      auth: 'bearer',
      signal,
    });
  }

  listMySessions(signal?: AbortSignal): Promise<ServerSchema<'SessionListResponse'>> {
    return this.request('GET', `${SERVER_API_PREFIX}/me/sessions`, {
      auth: 'bearer',
      signal,
    });
  }

  revokeSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', `${SERVER_API_PREFIX}/me/sessions/${encodeSegment(sessionId)}`, {
      auth: 'bearer',
      signal,
    });
  }

  // ---- Realtime ------------------------------------------------------------

  issueRealtimeToken(
    body: ServerSchema<'RealtimeTokenRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'RealtimeTokenResponse'>> {
    return this.request('POST', `${SERVER_API_PREFIX}/realtime/token`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  // ---- Admin ---------------------------------------------------------------

  adminListUsers(
    query: {
      query?: string;
      status?: ServerSchema<'UserStatus'>;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ServerSchema<'AdminUserListResponse'>> {
    return this.request('GET', `${SERVER_API_PREFIX}/admin/users`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminGetUser(userId: string, signal?: AbortSignal): Promise<ServerSchema<'AdminUserDetail'>> {
    return this.request('GET', `${SERVER_API_PREFIX}/admin/users/${encodeSegment(userId)}`, {
      auth: 'admin',
      signal,
    });
  }

  adminUpdateUser(
    userId: string,
    body: ServerSchema<'AdminUpdateUserRequest'>,
    signal?: AbortSignal,
  ): Promise<ServerSchema<'AdminUserDetail'>> {
    return this.request('PATCH', `${SERVER_API_PREFIX}/admin/users/${encodeSegment(userId)}`, {
      auth: 'admin',
      body,
      signal,
    });
  }

  adminRevokeUserSessions(userId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'POST',
      `${SERVER_API_PREFIX}/admin/users/${encodeSegment(userId)}/revoke-sessions`,
      { auth: 'admin', signal },
    );
  }
}

/** 工厂函数（等价 `new ServerClient(options)`）。 */
export function createServerClient(options: ServerClientOptions): ServerClient {
  return new ServerClient(options);
}
