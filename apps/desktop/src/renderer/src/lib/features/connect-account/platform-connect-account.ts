/**
 * `window.kepcup.platform.connectAccount` 的渲染层访问口（主进程
 * `src/main/connect-account.ts` 实现）。token 永不出主进程：这里只拿到
 * userId / displayName / avatarUrl / phoneMasked 等展示信息。
 *
 * 错误约定同 teamServers：主进程 reject 的 Error.message 是
 * `JSON.stringify({ code, message, details?, retryAfterSec? })`；非 JSON 包装按
 * 普通错误文本透出。
 */

export interface ConnectAccountUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  /** 个人简介；未设置为 null，空串视为已清空。 */
  bio: string | null;
  /** 服务端返回的脱敏手机号（如 `+86 138****0000`）；没有手机号身份时为 null。 */
  phoneMasked: string | null;
}

export type ConnectAccountStatus =
  { authenticated: false; user: null } | { authenticated: true; user: ConnectAccountUser };

export interface ConnectSmsSendResult {
  requestId: string;
  expiresInSec: number;
  resendAfterSec: number;
}

export interface ConnectLoginResult {
  authenticated: true;
  user: ConnectAccountUser;
  isNewUser: boolean;
}

export type ConnectOAuthProvider = 'github' | 'microsoft' | 'google' | 'apple' | 'wechat';

export interface ConnectOAuthProviderInfo {
  provider: ConnectOAuthProvider;
  enabled: boolean;
  displayName: string | null;
  /** 服务端返回的不可用原因：`not_configured` / `region_restricted`。 */
  reason: string | null;
}

export interface ConnectOAuthProvidersResult {
  providers: ConnectOAuthProviderInfo[];
  smsEnabled: boolean;
}

const CONNECT_OAUTH_PROVIDER_FALLBACK_LABELS: Record<string, string> = {
  github: 'GitHub',
  microsoft: 'Microsoft',
  google: 'Google',
  apple: 'Apple',
  wechat: '微信',
};

/** 按钮展示名：优先服务端 `displayName`，缺省用各 provider 标准名。 */
export function connectOAuthProviderLabel(info: {
  provider: string;
  displayName?: string | null;
}): string {
  const explicit = typeof info.displayName === 'string' ? info.displayName.trim() : '';
  if (explicit !== '') return explicit;
  return CONNECT_OAUTH_PROVIDER_FALLBACK_LABELS[info.provider] ?? info.provider;
}

export interface ConnectAccountApi {
  status(): Promise<ConnectAccountStatus>;
  sendCode(input: { phone: string }): Promise<ConnectSmsSendResult>;
  login(input: { phone: string; code: string; requestId?: string }): Promise<ConnectLoginResult>;
  logout(): Promise<{ ok: true }>;
  getProfile(): Promise<ConnectAccountUser | null>;
  updateProfile(input: { displayName?: string; bio?: string }): Promise<ConnectAccountUser>;
  uploadAvatar(input: { mime: string; bytesBase64: string }): Promise<ConnectAccountUser>;
  /**
   * 第三方 OAuth 登录（后加能力）：preload 未重启 / 旧版本时可能没有这三个方法。
   * 不列入 `getConnectAccountApi` 的必备清单——否则入口会被误判为「平台不可用」
   * 而整块消失（手机验证码登录原本可用）。调用前用 `connectOAuthSupported()` 判断。
   */
  listOAuthProviders?(): Promise<ConnectOAuthProvidersResult>;
  oauthLogin?(input: { provider: string }): Promise<ConnectLoginResult>;
  cancelOAuth?(): Promise<{ cancelled: boolean }>;
}

/** 第三方 OAuth 登录能力是否可用（preload 的 connectAccount 提供完整三方法）。 */
export function connectOAuthSupported(api: ConnectAccountApi | null): boolean {
  return (
    api !== null &&
    typeof api.listOAuthProviders === 'function' &&
    typeof api.oauthLogin === 'function' &&
    typeof api.cancelOAuth === 'function'
  );
}

export interface ConnectAccountErrorInfo {
  code: string | null;
  message: string;
  /** 限流建议等待秒数（429 `retryAfterSec`）；无则为 null。 */
  retryAfterSec: number | null;
}

/** 平台方法是否可用（桌面 preload 提供；web 垫片没有）。 */
export function getConnectAccountApi(): ConnectAccountApi | null {
  if (typeof window === 'undefined') return null;
  const platform = (window as unknown as { kepcup?: { platform?: { connectAccount?: unknown } } })
    .kepcup?.platform;
  const api = platform?.connectAccount;
  if (api === null || api === undefined || typeof api !== 'object') return null;
  const candidate = api as Record<string, unknown>;
  const required = [
    'status',
    'sendCode',
    'login',
    'logout',
    'getProfile',
    'updateProfile',
    'uploadAvatar',
  ];
  return required.every((name) => typeof candidate[name] === 'function')
    ? (candidate as unknown as ConnectAccountApi)
    : null;
}

function asPositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.ceil(value);
  return null;
}

export function parseConnectAccountError(error: unknown): ConnectAccountErrorInfo {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && 'code' in parsed) {
      const data = parsed as {
        code?: unknown;
        message?: unknown;
        retryAfterSec?: unknown;
        details?: unknown;
      };
      const details = data.details;
      const detailRetry =
        details !== null && typeof details === 'object'
          ? asPositiveNumber((details as Record<string, unknown>).retryAfterSec)
          : null;
      return {
        code: typeof data.code === 'string' ? data.code : null,
        message: typeof data.message === 'string' && data.message !== '' ? data.message : raw,
        retryAfterSec: asPositiveNumber(data.retryAfterSec) ?? detailRetry,
      };
    }
  } catch {
    // 非 JSON 包装（本地垫片抛的普通 Error 等）：原样透出文本。
  }
  return { code: null, message: raw, retryAfterSec: null };
}
