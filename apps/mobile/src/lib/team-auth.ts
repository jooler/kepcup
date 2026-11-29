import { joinServerUrl, normalizeTeamServerUrl } from './connect';

/**
 * 团队服务器原生登录（D126 / D122 扩展）：首页的「团队服务器」入口用
 * CapacitorHttp 直连服务端认证面，不经过 WebView。Capacitor 的 Http 插件在
 * iOS（URLSession + HTTPCookieStorage→WKWebView 同步）与 Android（HttpURLConnection
 * + CapacitorCookieManager）都会把 `Set-Cookie` 落进原生 Cookie 存储，随后
 * WebView 导航到同一 origin 时 `probeServerAuth` 直接识别为已登录，Gate 不再
 * 展示登录页。本模块只做协议与状态判定，HTTP 实现由调用方注入（纯 Node 可测）。
 *
 * 认证面（与 apps/team-server / apps/server 同一契约）：
 * - GET  /api/auth/whoami  200 {member} = 团队已登录；200 {mode,username} = 个人版
 *                          已登录；401 = 未登录（团队 401 body 无 mode，个人版带
 *                          mode:'password'）；404 = 配对模式（不提供认证面）。
 * - POST /api/auth/login   {username,password} → Set-Cookie + body
 *                          {token,member,mustChangePassword}（团队）或
 *                          {ok,username,token}（个人版密码服务器）。
 * - POST /api/auth/password {currentPassword,newPassword} → 换发会话。
 * - POST /api/auth/logout  → 清 Cookie（原生 Cookie 存储另行清理兜底）。
 */

export interface ApiRequest {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  data?: unknown;
  timeoutMs?: number;
}

export interface ApiResponse {
  status: number;
  /** CapacitorHttp 的 data（JSON 响应通常是对象，也可能是字符串）。 */
  data: unknown;
  headers?: Record<string, string>;
}

export type ApiFetch = (request: ApiRequest) => Promise<ApiResponse>;

export interface TeamMember {
  id: string;
  displayName: string;
}

export type AuthProbe =
  | {
      kind: 'team';
      authenticated: true;
      member: TeamMember;
      mustChangePassword: boolean;
    }
  | { kind: 'personal'; authenticated: true; username: string | null }
  /**
   * 密码认证面存在但当前未登录。团队 / 个人版在 401 时无法仅凭状态码区分：
   * 个人版 body 带 `mode:'password'`，团队服务器只回 `{error}`——按这个既有
   * 契约给出提示用的 server 分类；登录响应才是最终判据。
   */
  | { kind: 'unauthenticated'; server: 'team' | 'personal' }
  | { kind: 'pairing' }
  | { kind: 'unknown'; status: number; detail: string }
  | { kind: 'unreachable'; detail: string };

export type LoginOutcome =
  | { ok: true; kind: 'team'; member: TeamMember; mustChangePassword: boolean }
  | { ok: true; kind: 'personal'; username: string | null }
  | {
      ok: false;
      reason: 'invalid' | 'rate-limited' | 'pairing' | 'unreachable' | 'bad-response';
      retryAfterSec?: number;
      detail?: string;
    };

export type ChangePasswordOutcome =
  | { ok: true }
  | {
      ok: false;
      reason: 'invalid' | 'weak' | 'rate-limited' | 'unreachable' | 'bad-response';
      retryAfterSec?: number;
      detail?: string;
    };

const DEFAULT_TIMEOUT_MS = 8_000;

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return record(JSON.parse(value) as unknown);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function memberOf(body: Record<string, unknown> | null): TeamMember | null {
  if (body === null) return null;
  const member = record(body.member);
  if (member === null) return null;
  const { id, displayName } = member;
  if (typeof id !== 'string' || id.length === 0 || typeof displayName !== 'string') return null;
  return { id, displayName };
}

function header(headers: Record<string, string> | undefined, name: string): string | null {
  if (headers === undefined) return null;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return null;
}

function retryAfter(headers: Record<string, string> | undefined): number | undefined {
  const raw = header(headers, 'retry-after');
  if (raw === null) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function errorDetail(body: Record<string, unknown> | null): string | undefined {
  const error = body?.error ?? body?.message;
  return typeof error === 'string' && error.length > 0 ? error : undefined;
}

function endpoint(url: string, path: string): string {
  return joinServerUrl(url, path);
}

/** 服务地址 → 团队服务器标准 URL；非法地址返回 null（与首页输入校验同口径）。 */
export { normalizeTeamServerUrl };

/**
 * 探测认证面。网络失败不抛错：登录页需要区分「用户名密码错」与「根本连不上」。
 */
export async function probeAuth(
  url: string,
  fetchApi: ApiFetch,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<AuthProbe> {
  let response: ApiResponse;
  try {
    response = await fetchApi({
      url: endpoint(url, '/api/auth/whoami'),
      method: 'GET',
      timeoutMs,
    });
  } catch (error) {
    return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) };
  }
  const body = record(response.data);
  if (response.status === 404) return { kind: 'pairing' };
  if (response.status === 200) {
    const member = memberOf(body);
    if (member !== null) {
      return {
        kind: 'team',
        authenticated: true,
        member,
        mustChangePassword: body?.mustChangePassword === true,
      };
    }
    if (body?.mode === 'password' || typeof body?.username === 'string') {
      return {
        kind: 'personal',
        authenticated: true,
        username: typeof body?.username === 'string' ? body.username : null,
      };
    }
    return { kind: 'unknown', status: 200, detail: '认证响应不是 KepCup 格式' };
  }
  if (response.status === 401) {
    // 团队服务器 401 只回 {error}；个人版回 {mode:'password',error}。
    return {
      kind: 'unauthenticated',
      server: body?.mode === 'password' ? 'personal' : 'team',
    };
  }
  return { kind: 'unknown', status: response.status, detail: `HTTP ${response.status}` };
}

/**
 * 成员 / 账号登录。成功后 Cookie 已由 CapacitorHttp 原生层写入；调用方应再用
 * probeAuth 验证一次会话（iOS 的 Cookie 同步是异步的，验证失败可提示重试）。
 */
export async function loginServer(
  url: string,
  username: string,
  password: string,
  fetchApi: ApiFetch,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<LoginOutcome> {
  let response: ApiResponse;
  try {
    response = await fetchApi({
      url: endpoint(url, '/api/auth/login'),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      data: { username, password },
      timeoutMs,
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'unreachable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const body = record(response.data);
  if (response.status === 200) {
    const member = memberOf(body);
    if (member !== null) {
      return {
        ok: true,
        kind: 'team',
        member,
        mustChangePassword: body?.mustChangePassword === true,
      };
    }
    if (body?.ok === true || body?.mode === 'password' || typeof body?.username === 'string') {
      return {
        ok: true,
        kind: 'personal',
        username: typeof body?.username === 'string' ? body.username : username,
      };
    }
    return { ok: false, reason: 'bad-response', detail: '登录响应不是 KepCup 格式' };
  }
  if (response.status === 401) return { ok: false, reason: 'invalid' };
  if (response.status === 429) {
    return {
      ok: false,
      reason: 'rate-limited',
      retryAfterSec: retryAfter(response.headers),
    };
  }
  if (response.status === 404) return { ok: false, reason: 'pairing' };
  return {
    ok: false,
    reason: 'bad-response',
    detail: errorDetail(body) ?? `HTTP ${response.status}`,
  };
}

/** 团队首登强制改密（个人版也可复用，服务端未实现时按 bad-response 提示）。 */
export async function changeServerPassword(
  url: string,
  currentPassword: string,
  newPassword: string,
  fetchApi: ApiFetch,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ChangePasswordOutcome> {
  let response: ApiResponse;
  try {
    response = await fetchApi({
      url: endpoint(url, '/api/auth/password'),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      data: { currentPassword, newPassword },
      timeoutMs,
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'unreachable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (response.status === 200) return { ok: true };
  if (response.status === 401) return { ok: false, reason: 'invalid' };
  if (response.status === 400) return { ok: false, reason: 'weak' };
  if (response.status === 429) {
    return { ok: false, reason: 'rate-limited', retryAfterSec: retryAfter(response.headers) };
  }
  return {
    ok: false,
    reason: 'bad-response',
    detail: errorDetail(record(response.data)) ?? `HTTP ${response.status}`,
  };
}

/** 登出：服务端清 Cookie；调用方随后还应清原生 Cookie（见 native-http.clearCookies）。 */
export async function logoutServer(
  url: string,
  fetchApi: ApiFetch,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; detail?: string }> {
  try {
    const response = await fetchApi({
      url: endpoint(url, '/api/auth/logout'),
      method: 'POST',
      timeoutMs,
    });
    return response.status >= 200 && response.status < 300
      ? { ok: true }
      : { ok: false, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export type WebClientProbe = 'ok' | 'missing' | 'unknown' | 'unreachable';

/**
 * 团队服务器必须同时托管渲染层 web 客户端（`--web-dir` 或包内 `web/`）。只登录
 * 认证面、没有 web 静态面的部署会让 WebView 落到纯文本提示页——登录前先探测根
 * 路径，给出明确修复指引而不是把用户丢进白屏。
 */
export async function probeWebClient(
  url: string,
  fetchApi: ApiFetch,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<WebClientProbe> {
  let response: ApiResponse;
  try {
    response = await fetchApi({ url: endpoint(url, '/'), method: 'GET', timeoutMs });
  } catch {
    return 'unreachable';
  }
  const contentType = header(response.headers, 'content-type') ?? '';
  if (response.status === 200 && contentType.includes('text/html')) return 'ok';
  if (response.status === 404) return 'missing';
  const text = typeof response.data === 'string' ? response.data : '';
  if (/Web UI not bundled/i.test(text) || /<html[\s>]/i.test(text)) {
    return /<html[\s>]/i.test(text) ? 'ok' : 'missing';
  }
  return 'unknown';
}
