/**
 * KepCup Connect（注册用户与官方服务的服务后台 + 运维控制台后端）瘦 fetch 客户端。
 *
 * 只做三件事：拼 URL / 附 Bearer 令牌、解 JSON、把契约错误
 * `{error: {code, message, requestId?, details?}}` 转成 `ConnectApiError`。
 * 不做自动重试 / refresh——令牌刷新由调用方显式调用 `refreshToken()` 并自行处理
 * 重放吊销（refresh 轮换是服务端有状态语义，客户端隐式重试会触发家族吊销）。
 *
 * 契约权威源：`packages/shared/src/connect/openapi.yaml`（由 openapi-typescript 生成
 * `./generated/openapi.ts`）。
 */
import type { components, paths } from './generated/openapi.js';

export type ConnectSchemas = components['schemas'];
export type ConnectSchema<K extends keyof ConnectSchemas> = ConnectSchemas[K];
export type ConnectPaths = paths;

export const CONNECT_API_VERSION = '1.0.0' as const;
export const CONNECT_API_PREFIX = '/api/v1' as const;

/** 服务端契约错误（ErrorResponse）。 */
export class ConnectApiError extends Error {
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
    this.name = 'ConnectApiError';
    this.status = status;
    this.code = code;
    if (extra?.requestId !== undefined) this.requestId = extra.requestId;
    if (extra?.details !== undefined) this.details = extra.details;
  }
}

/** 网络层失败（非 HTTP 响应）：fetch 抛错或超时中止。 */
export class ConnectNetworkError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'ConnectNetworkError';
    this.cause = cause;
  }
}

export type ConnectTokenGetter = () =>
  string | null | undefined | Promise<string | null | undefined>;

export interface ConnectClientOptions {
  /** 服务端基地址（如 `https://api.example.com` 或同源 `''`）。尾部斜杠会被去掉。 */
  baseUrl: string;
  /** 可注入的 fetch 实现（默认全局 fetch）。 */
  fetch?: typeof globalThis.fetch;
  /** 用户 access token（登录后返回的 15 分钟 EdDSA JWT）。 */
  getAccessToken?: ConnectTokenGetter;
  /** 管理端 access token（与用户令牌互不通用）。 */
  getAdminToken?: ConnectTokenGetter;
  /** 附加到每个请求的固定头（如 User-Agent / X-Client-Version）。 */
  headers?: Record<string, string>;
  /** 单请求超时（毫秒），默认 15_000；0 = 不设客户端超时。 */
  timeoutMs?: number;
}

type AuthMode = 'none' | 'bearer' | 'bearerOptional' | 'admin';

interface RequestOptions {
  auth?: AuthMode;
  body?: unknown;
  /** multipart/form-data 请求体（与 body 互斥；不自动设置 Content-Type，由 fetch 补 boundary）。 */
  formData?: FormData;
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

export class ConnectClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly options: ConnectClientOptions;

  constructor(options: ConnectClientOptions) {
    this.options = options;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    // 原生 fetch 必须以 Window / globalThis 为 this 调用；包一层箭头函数作为默认值，
    // 避免后续把它当实例方法调用时在浏览器中抛 TypeError: Illegal invocation。
    const fetchImpl: typeof globalThis.fetch =
      options.fetch ??
      (typeof globalThis.fetch === 'function'
        ? (input, init) => globalThis.fetch(input, init)
        : globalThis.fetch);
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('ConnectClient: no fetch implementation available');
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
        throw new ConnectNetworkError(
          'ConnectClient: missing access token for authenticated request',
        );
      }
    }
    let body: string | FormData | undefined;
    if (options.formData !== undefined) {
      body = options.formData;
    } else if (options.body !== undefined) {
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
      // 即使注入的是原生 fetch，也以普通函数（而非实例方法）方式调用，避免 this 被绑成客户端对象。
      const fetchImpl = this.fetchImpl;
      response = await fetchImpl(url, { method, headers, body, signal });
    } catch (error) {
      throw new ConnectNetworkError(
        `ConnectClient: ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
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
        throw new ConnectApiError(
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
      throw new ConnectApiError(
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

  healthz(signal?: AbortSignal): Promise<ConnectSchema<'HealthResponse'>> {
    return this.request('GET', '/healthz', { signal });
  }

  getJwks(signal?: AbortSignal): Promise<ConnectSchema<'JwksResponse'>> {
    return this.request('GET', '/.well-known/jwks.json', { signal });
  }

  // ---- Auth ----------------------------------------------------------------

  listOAuthProviders(
    query: { region?: string } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'OAuthProvidersResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/auth/oauth/providers`, {
      query,
      signal,
    });
  }

  sendSmsCode(
    body: ConnectSchema<'SmsSendRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'SmsSendAccepted'>> {
    // purpose=bind 需要 Bearer（登录态）；登录验证码不带 token 也可正常发送。
    return this.request('POST', `${CONNECT_API_PREFIX}/auth/sms/send`, {
      auth: 'bearerOptional',
      body,
      signal,
    });
  }

  verifySmsCode(
    body: ConnectSchema<'SmsVerifyRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'TokenPairResponse'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/auth/sms/verify`, {
      body,
      signal,
    });
  }

  startOAuth(
    provider: ConnectSchema<'OAuthProvider'>,
    body: ConnectSchema<'OAuthStartRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'OAuthStartResponse'>> {
    // intent=link（绑定第三方身份）需要 Bearer；intent=login 不要求。
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/auth/oauth/${encodeSegment(provider)}/start`,
      { auth: 'bearerOptional', body, signal },
    );
  }

  oauthCallback(
    provider: ConnectSchema<'OAuthProvider'>,
    body: ConnectSchema<'OAuthCallbackRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'OAuthCallbackResponse'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/auth/oauth/${encodeSegment(provider)}/callback`,
      { body, signal },
    );
  }

  exchangeAuthCode(
    body: ConnectSchema<'ExchangeRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'TokenPairResponse'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/auth/exchange`, {
      body,
      signal,
    });
  }

  /** Apple 令牌吊销 / 账号删除通知回调（Server-to-Server，payload 为 Apple 签名 JWT）。 */
  appleRevokeNotification(
    body: ConnectSchema<'AppleRevokeRequest'>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request('POST', `${CONNECT_API_PREFIX}/auth/oauth/apple/revoke`, {
      body,
      signal,
    });
  }

  refreshToken(
    body: ConnectSchema<'RefreshRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'TokenPairResponse'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/auth/refresh`, {
      body,
      signal,
    });
  }

  logout(body: ConnectSchema<'LogoutRequest'>, signal?: AbortSignal): Promise<void> {
    return this.request('POST', `${CONNECT_API_PREFIX}/auth/logout`, {
      auth: 'bearerOptional',
      body,
      signal,
    });
  }

  // ---- Account -------------------------------------------------------------

  getMe(signal?: AbortSignal): Promise<ConnectSchema<'MeResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/me`, { auth: 'bearer', signal });
  }

  updateMe(
    body: ConnectSchema<'UpdateMeRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'MeResponse'>> {
    return this.request('PATCH', `${CONNECT_API_PREFIX}/me`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  /** 上传当前用户头像（multipart/form-data 字段 `file`，PNG / JPEG，≤2 MiB），返回最新用户资料。 */
  uploadMyAvatar(
    file: Blob,
    options: { fileName?: string; signal?: AbortSignal } = {},
  ): Promise<ConnectSchema<'MeResponse'>> {
    const form = new FormData();
    if (options.fileName !== undefined) {
      form.append('file', file, options.fileName);
    } else {
      form.append('file', file);
    }
    return this.request('POST', `${CONNECT_API_PREFIX}/me/avatar`, {
      auth: 'bearer',
      formData: form,
      signal: options.signal,
    });
  }

  listMyIdentities(signal?: AbortSignal): Promise<ConnectSchema<'IdentityListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/me/identities`, {
      auth: 'bearer',
      signal,
    });
  }

  unlinkIdentity(identityId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/me/identities/${encodeSegment(identityId)}`,
      { auth: 'bearer', signal },
    );
  }

  /** 登录态下校验 purpose=bind 的短信验证码，把手机号绑定为当前账号的登录身份。 */
  bindPhoneIdentity(
    body: ConnectSchema<'PhoneBindRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'MeResponse'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/me/identities/phone`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  listMyDevices(signal?: AbortSignal): Promise<ConnectSchema<'DeviceListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/me/devices`, {
      auth: 'bearer',
      signal,
    });
  }

  revokeDevice(deviceId: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', `${CONNECT_API_PREFIX}/me/devices/${encodeSegment(deviceId)}`, {
      auth: 'bearer',
      signal,
    });
  }

  listMySessions(signal?: AbortSignal): Promise<ConnectSchema<'SessionListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/me/sessions`, {
      auth: 'bearer',
      signal,
    });
  }

  revokeSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', `${CONNECT_API_PREFIX}/me/sessions/${encodeSegment(sessionId)}`, {
      auth: 'bearer',
      signal,
    });
  }

  // ---- IM ----------------------------------------------------------------

  /** 上传会话附件（multipart/form-data 字段 `file`，经 connect 中转写对象存储）。 */
  uploadImAttachment(
    conversationId: string,
    file: Blob,
    options: { fileName?: string; signal?: AbortSignal } = {},
  ): Promise<ConnectSchema<'ImAttachment'>> {
    const form = new FormData();
    if (options.fileName !== undefined) {
      form.append('file', file, options.fileName);
    } else {
      form.append('file', file);
    }
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/attachments`,
      { auth: 'bearer', formData: form, signal: options.signal },
    );
  }

  /** 换取附件短时效预签名下载 URL（客户端凭 URL 直连对象存储；可指定变体 thumb / preview / original）。 */
  downloadImAttachment(
    attachmentId: string,
    options: {
      variant?: ConnectSchema<'ImAttachmentVariantName'>;
      signal?: AbortSignal;
    } = {},
  ): Promise<ConnectSchema<'ImAttachmentDownloadUrl'>> {
    return this.request(
      'GET',
      `${CONNECT_API_PREFIX}/im/attachments/${encodeSegment(attachmentId)}`,
      {
        auth: 'bearer',
        ...(options.variant === undefined ? {} : { query: { variant: options.variant } }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  }

  createConversation(
    body: ConnectSchema<'CreateConversationRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'CreateConversationResponse'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/im/conversations`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  listConversations(
    query: { cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImConversationListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/conversations`, {
      auth: 'bearer',
      query,
      signal,
    });
  }

  getConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImConversation'>> {
    return this.request(
      'GET',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}`,
      { auth: 'bearer', signal },
    );
  }

  updateConversation(
    conversationId: string,
    body: ConnectSchema<'UpdateConversationRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImConversation'>> {
    return this.request(
      'PATCH',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}`,
      { auth: 'bearer', body, signal },
    );
  }

  /** 上传 / 更换群会话头像（multipart/form-data 字段 `file`，PNG / JPEG，仅群聊 owner / admin）。 */
  uploadConversationAvatar(
    conversationId: string,
    file: Blob,
    options: { fileName?: string; signal?: AbortSignal } = {},
  ): Promise<ConnectSchema<'ImConversation'>> {
    const form = new FormData();
    if (options.fileName !== undefined) {
      form.append('file', file, options.fileName);
    } else {
      form.append('file', file);
    }
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/avatar`,
      { auth: 'bearer', formData: form, signal: options.signal },
    );
  }

  leaveConversation(conversationId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}`,
      { auth: 'bearer', signal },
    );
  }

  addConversationMembers(
    conversationId: string,
    body: ConnectSchema<'AddConversationMembersRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImConversation'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/members`,
      { auth: 'bearer', body, signal },
    );
  }

  removeConversationMember(
    conversationId: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/members/${encodeSegment(userId)}`,
      { auth: 'bearer', signal },
    );
  }

  updateConversationMemberRole(
    conversationId: string,
    userId: string,
    body: ConnectSchema<'UpdateConversationMemberRoleRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImConversation'>> {
    return this.request(
      'PUT',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/members/${encodeSegment(userId)}/role`,
      { auth: 'bearer', body, signal },
    );
  }

  sendMessage(
    conversationId: string,
    body: ConnectSchema<'SendMessageRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImMessage'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/messages`,
      { auth: 'bearer', body, signal },
    );
  }

  listMessages(
    conversationId: string,
    query: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImMessageListResponse'>> {
    return this.request(
      'GET',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/messages`,
      { auth: 'bearer', query, signal },
    );
  }

  recallMessage(conversationId: string, messageId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/messages/${encodeSegment(messageId)}/recall`,
      { auth: 'bearer', signal },
    );
  }

  markConversationRead(
    conversationId: string,
    body: ConnectSchema<'MarkConversationReadRequest'>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/conversations/${encodeSegment(conversationId)}/read`,
      { auth: 'bearer', body, signal },
    );
  }

  syncImEvents(
    query: { cursor?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImSyncResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/sync`, {
      auth: 'bearer',
      query,
      signal,
    });
  }

  /** 按昵称（子串）或手机号（E.164 精确 / 至少 4 位后缀）搜索可开聊用户（公开资料 + 脱敏手机号）。 */
  searchImUsers(
    query: { q: string; limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImUserSearchResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/users/search`, {
      auth: 'bearer',
      query,
      signal,
    });
  }

  /** 搜索本人可见真人消息内容（`q` trim 后 1–100 字符；键集游标分页；超限 429）。 */
  searchImMessages(
    query: { q: string; limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImMessageSearchResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/messages/search`, {
      auth: 'bearer',
      query,
      signal,
    });
  }

  /** 查看用户公开名片（精确 userId）。 */
  getImUserProfile(userId: string, signal?: AbortSignal): Promise<ConnectSchema<'ImUserSummary'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/users/${encodeSegment(userId)}`, {
      auth: 'bearer',
      signal,
    });
  }

  // ---- IM 通讯录（联系人 / 备注标签 / 拉黑 / 删除） -------------------------

  /** 通讯录：第一项恒为自己（isSelf），其后为联系人（含仅本人可见的 remark / tags / blocked）。 */
  listImContacts(signal?: AbortSignal): Promise<ConnectSchema<'ImContactListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/contacts`, { auth: 'bearer', signal });
  }

  /** 设置 / 更新联系人备注与标签（PUT 全量替换；省略的字段视为清空）。 */
  updateImContactMeta(
    userId: string,
    body: ConnectSchema<'UpdateImContactMetaRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImContact'>> {
    return this.request('PUT', `${CONNECT_API_PREFIX}/im/contacts/${encodeSegment(userId)}/meta`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  /** 清空联系人备注与标签（保留联系人与拉黑状态）。 */
  clearImContactMeta(userId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/im/contacts/${encodeSegment(userId)}/meta`,
      { auth: 'bearer', signal },
    );
  }

  /** 删除联系人（软删；1:1 会话与历史消息保留；不能删除自己）。 */
  deleteImContact(userId: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', `${CONNECT_API_PREFIX}/im/contacts/${encodeSegment(userId)}`, {
      auth: 'bearer',
      signal,
    });
  }

  /** 拉黑联系人（幂等；返回 blocked=true 的联系人条目）。 */
  blockImContact(userId: string, signal?: AbortSignal): Promise<ConnectSchema<'ImContact'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/contacts/${encodeSegment(userId)}/block`,
      { auth: 'bearer', signal },
    );
  }

  /** 解除拉黑联系人（幂等；联系人不存在 / 已删除返回 404 CONTACT_NOT_FOUND）。 */
  unblockImContact(userId: string, signal?: AbortSignal): Promise<ConnectSchema<'ImContact'>> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/im/contacts/${encodeSegment(userId)}/block`,
      { auth: 'bearer', signal },
    );
  }

  // ---- IM 好友请求（添加好友） -----------------------------------------------

  /** 待处理好友请求列表（仅 pending：我收到的 / 我发出的 / 收到待处理数）。 */
  listImFriendRequests(
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImFriendRequestListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/friend-requests`, {
      auth: 'bearer',
      signal,
    });
  }

  /**
   * 发送好友请求：201 新建待处理；200 同向已存在（幂等返回 pending）；
   * 200 对方已向我发过时自动互相同意（返回 status=accepted 的对方那条请求）。
   */
  createImFriendRequest(
    body: ConnectSchema<'CreateImFriendRequestRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImFriendRequest'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/im/friend-requests`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  /** 同意收到的好友请求（仅接收方；幂等返回已 accepted 的请求）。 */
  acceptImFriendRequest(
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImFriendRequest'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/friend-requests/${encodeSegment(requestId)}/accept`,
      { auth: 'bearer', signal },
    );
  }

  /** 拒绝收到的好友请求（仅接收方；拒绝后可重新发送）。 */
  rejectImFriendRequest(
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImFriendRequest'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/im/friend-requests/${encodeSegment(requestId)}/reject`,
      { auth: 'bearer', signal },
    );
  }

  /** 获取或创建自己的自我会话（幂等；首次 201，已存在 200）。 */
  getOrCreateSelfConversation(signal?: AbortSignal): Promise<ConnectSchema<'ImConversation'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/im/conversations/self`, {
      auth: 'bearer',
      signal,
    });
  }

  createReport(
    body: ConnectSchema<'CreateReportRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImReport'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/im/reports`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  getMyReport(reportId: string, signal?: AbortSignal): Promise<ConnectSchema<'ImReport'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/im/reports/${encodeSegment(reportId)}`, {
      auth: 'bearer',
      signal,
    });
  }

  updatePushToken(
    deviceId: string,
    body: ConnectSchema<'UpdatePushTokenRequest'>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request(
      'PUT',
      `${CONNECT_API_PREFIX}/me/devices/${encodeSegment(deviceId)}/push-token`,
      { auth: 'bearer', body, signal },
    );
  }

  // ---- Realtime ------------------------------------------------------------

  issueRealtimeToken(
    body: ConnectSchema<'RealtimeTokenRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'RealtimeTokenResponse'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/realtime/token`, {
      auth: 'bearer',
      body,
      signal,
    });
  }

  // ---- Admin ---------------------------------------------------------------

  /** 管理员用户名密码登录，换取管理端 access token（免 Bearer）。 */
  adminLogin(
    body: ConnectSchema<'AdminLoginRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminSessionResponse'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/admin/session`, {
      body,
      signal,
    });
  }

  /** 退出当前管理端会话（仅吊销当前会话）。 */
  adminLogout(signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', `${CONNECT_API_PREFIX}/admin/session`, {
      auth: 'admin',
      signal,
    });
  }

  adminGetMe(signal?: AbortSignal): Promise<ConnectSchema<'AdminAccount'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/me`, {
      auth: 'admin',
      signal,
    });
  }

  adminListAuditLogs(
    query: {
      limit?: number;
      cursor?: string;
      action?: string;
      actorType?: ConnectSchema<'AuditActorType'>;
      targetType?: string;
      targetId?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminAuditLogListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/audit-logs`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminListAdmins(signal?: AbortSignal): Promise<ConnectSchema<'AdminListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/admins`, {
      auth: 'admin',
      signal,
    });
  }

  adminCreateAdmin(
    body: ConnectSchema<'AdminCreateRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'Admin'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/admin/admins`, {
      auth: 'admin',
      body,
      signal,
    });
  }

  adminDisableAdmin(username: string, signal?: AbortSignal): Promise<ConnectSchema<'Admin'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/admins/${encodeSegment(username)}/disable`,
      { auth: 'admin', signal },
    );
  }

  adminEnableAdmin(username: string, signal?: AbortSignal): Promise<ConnectSchema<'Admin'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/admins/${encodeSegment(username)}/enable`,
      { auth: 'admin', signal },
    );
  }

  adminResetAdminPassword(
    username: string,
    body: ConnectSchema<'AdminResetPasswordRequest'>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/admins/${encodeSegment(username)}/reset-password`,
      { auth: 'admin', body, signal },
    );
  }

  adminRevokeAdminSessions(username: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/admins/${encodeSegment(username)}/revoke-sessions`,
      { auth: 'admin', signal },
    );
  }

  adminListUsers(
    query: {
      query?: string;
      status?: ConnectSchema<'UserStatus'>;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminUserListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/users`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminGetUser(userId: string, signal?: AbortSignal): Promise<ConnectSchema<'AdminUserDetail'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/users/${encodeSegment(userId)}`, {
      auth: 'admin',
      signal,
    });
  }

  adminUpdateUser(
    userId: string,
    body: ConnectSchema<'AdminUpdateUserRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminUserDetail'>> {
    return this.request('PATCH', `${CONNECT_API_PREFIX}/admin/users/${encodeSegment(userId)}`, {
      auth: 'admin',
      body,
      signal,
    });
  }

  adminRevokeUserSessions(userId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/users/${encodeSegment(userId)}/revoke-sessions`,
      { auth: 'admin', signal },
    );
  }

  // ---- Admin · IM 运营 ----------------------------------------------------

  adminListImConversations(
    query: {
      query?: string;
      type?: ConnectSchema<'ImConversationType'>;
      status?: ConnectSchema<'ImConversationStatus'>;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImConversationListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/im/conversations`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminGetImConversation(
    conversationId: string,
    query: { limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImConversationDetail'>> {
    return this.request(
      'GET',
      `${CONNECT_API_PREFIX}/admin/im/conversations/${encodeSegment(conversationId)}`,
      { auth: 'admin', query, signal },
    );
  }

  adminListImMessages(
    query: {
      conversationId?: string;
      senderUserId?: string;
      auditStatus?: ConnectSchema<'ImAuditStatus'>;
      messageType?: ConnectSchema<'ImMessageType'>;
      query?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImMessageListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/im/messages`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminGetImMessage(
    messageId: string,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImMessageDetail'>> {
    return this.request(
      'GET',
      `${CONNECT_API_PREFIX}/admin/im/messages/${encodeSegment(messageId)}`,
      { auth: 'admin', signal },
    );
  }

  adminDeleteImMessage(
    messageId: string,
    body: ConnectSchema<'AdminDeleteImMessageRequest'>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/admin/im/messages/${encodeSegment(messageId)}`,
      { auth: 'admin', body, signal },
    );
  }

  adminDownloadImAttachment(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'ImAttachmentDownloadUrl'>> {
    return this.request(
      'GET',
      `${CONNECT_API_PREFIX}/admin/im/attachments/${encodeSegment(attachmentId)}`,
      { auth: 'admin', signal },
    );
  }

  adminListImReports(
    query: {
      status?: ConnectSchema<'ImReportStatus'>;
      category?: ConnectSchema<'ImReportCategory'>;
      targetUserId?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImReportListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/im/reports`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminGetImReport(
    reportId: string,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImReportDetail'>> {
    return this.request(
      'GET',
      `${CONNECT_API_PREFIX}/admin/im/reports/${encodeSegment(reportId)}`,
      { auth: 'admin', signal },
    );
  }

  adminClaimImReport(
    reportId: string,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImReportDetail'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/im/reports/${encodeSegment(reportId)}/claim`,
      { auth: 'admin', signal },
    );
  }

  adminResolveImReport(
    reportId: string,
    body: ConnectSchema<'AdminResolveImReportRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImReportDetail'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/im/reports/${encodeSegment(reportId)}/resolve`,
      { auth: 'admin', body, signal },
    );
  }

  adminListImModerationRecords(
    query: {
      decision?: ConnectSchema<'ImModerationDecision'>;
      provider?: string;
      messageId?: string;
      conversationId?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImModerationRecordListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/im/moderation-records`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminListImRestrictions(
    query: {
      active?: boolean;
      userId?: string;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImRestrictionListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/im/restrictions`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminMuteImUser(
    userId: string,
    body: ConnectSchema<'AdminMuteImUserRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImRestriction'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/im/users/${encodeSegment(userId)}/mute`,
      { auth: 'admin', body, signal },
    );
  }

  adminUnmuteImUser(userId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/admin/im/users/${encodeSegment(userId)}/mute`,
      { auth: 'admin', signal },
    );
  }

  adminBanImUser(
    userId: string,
    body: ConnectSchema<'AdminBanImUserRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImRestriction'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/im/users/${encodeSegment(userId)}/ban`,
      { auth: 'admin', body, signal },
    );
  }

  adminUnbanImUser(userId: string, signal?: AbortSignal): Promise<void> {
    return this.request(
      'DELETE',
      `${CONNECT_API_PREFIX}/admin/im/users/${encodeSegment(userId)}/ban`,
      { auth: 'admin', signal },
    );
  }

  adminListImOfficialAccounts(
    query: { cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImOfficialAccountListResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/im/official-accounts`, {
      auth: 'admin',
      query,
      signal,
    });
  }

  adminCreateImOfficialAccount(
    body: ConnectSchema<'AdminCreateImOfficialAccountRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImOfficialAccount'>> {
    return this.request('POST', `${CONNECT_API_PREFIX}/admin/im/official-accounts`, {
      auth: 'admin',
      body,
      signal,
    });
  }

  adminUpdateImOfficialAccount(
    officialAccountId: string,
    body: ConnectSchema<'AdminUpdateImOfficialAccountRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImOfficialAccount'>> {
    return this.request(
      'PATCH',
      `${CONNECT_API_PREFIX}/admin/im/official-accounts/${encodeSegment(officialAccountId)}`,
      { auth: 'admin', body, signal },
    );
  }

  adminSendImOfficialMessage(
    officialAccountId: string,
    body: ConnectSchema<'AdminSendImOfficialMessageRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImOfficialSendResponse'>> {
    return this.request(
      'POST',
      `${CONNECT_API_PREFIX}/admin/im/official-accounts/${encodeSegment(officialAccountId)}/messages`,
      { auth: 'admin', body, signal },
    );
  }

  adminGetImSettings(signal?: AbortSignal): Promise<ConnectSchema<'AdminImSettingsResponse'>> {
    return this.request('GET', `${CONNECT_API_PREFIX}/admin/im/settings`, {
      auth: 'admin',
      signal,
    });
  }

  adminUpdateImSettings(
    body: ConnectSchema<'AdminUpdateImSettingsRequest'>,
    signal?: AbortSignal,
  ): Promise<ConnectSchema<'AdminImSettingsResponse'>> {
    return this.request('PATCH', `${CONNECT_API_PREFIX}/admin/im/settings`, {
      auth: 'admin',
      body,
      signal,
    });
  }
}

/** 工厂函数（等价 `new ConnectClient(options)`）。 */
export function createConnectClient(options: ConnectClientOptions): ConnectClient {
  return new ConnectClient(options);
}
