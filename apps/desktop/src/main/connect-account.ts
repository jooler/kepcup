import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmod as fsChmod,
  rename as fsRename,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import type { SafeStorageLike } from './team-servers';
import { isOpenableExternalUrl } from './shell-methods';
import {
  CONNECT_OAUTH_CALLBACK_PATH,
  CONNECT_OAUTH_PORT,
  CONNECT_OAUTH_REDIRECT_URI,
  createHttpLoopbackServer,
  type ConnectOAuthCallbackParams,
  type ConnectOAuthLoopbackFactory,
  type ConnectOAuthLoopbackServer,
} from './connect-oauth-loopback';

/**
 * KepCup Connect 账号（设置 → 个人资料 → KepCup Connect）：手机验证码登录 /
 * 已有账号登录、首次手机号自动注册（由 Connect 后端 `POST /api/v1/auth/sms/verify`
 * 完成），会话令牌只在主进程持有。
 *
 * - 网络请求由主进程代持（渲染层 CSP 不放宽 connect-src）。
 * - token 经 safeStorage.encryptString 加密落 `<userData>/connect-account.json`
 *   （0600 + 原子替换）；safeStorage 不可用时只在内存持有、不落盘，不做明文 / 自制
 *   加密兜底。
 * - token 永不出主进程：IPC 返回值只有 userId / displayName / avatarUrl /
 *   phoneMasked 等展示信息，日志也只记录说明文本，绝不记录 token。
 * - 错误约定同 team-servers：ipc invoke 失败 reject 的 `Error.message` 是
 *   `JSON.stringify({ code, message, details?, retryAfterSec? })`；网络失败 /
 *   超时分别映射为 `NETWORK_ERROR` / `NETWORK_TIMEOUT`。
 *
 * 本模块不 import electron：safeStorage / fetch / 设备信息 / 文件读写均经构造注入
 * （测试用 fake），便于单测。
 */

export const DEFAULT_CONNECT_API_URL = 'https://connect.yihu.team';
export const CONNECT_REQUEST_TIMEOUT_MS = 15_000;
/** 第三方登录 loopback 等待回调超时：5 分钟。 */
export const CONNECT_OAUTH_TIMEOUT_MS = 5 * 60_000;
const CONNECT_STATE_VERSION = 1;

/** 第三方登录服务商枚举（桌面端按此顺序展示：GitHub → Microsoft → Google → Apple → 微信）。 */
export type ConnectOAuthProvider = 'github' | 'microsoft' | 'google' | 'apple' | 'wechat';
export const CONNECT_OAUTH_PROVIDER_ORDER: readonly ConnectOAuthProvider[] = [
  'github',
  'microsoft',
  'google',
  'apple',
  'wechat',
];

export interface ConnectOAuthProviderInfo {
  provider: ConnectOAuthProvider;
  enabled: boolean;
  displayName: string | null;
  /** 不可用原因（服务端字段）：`not_configured` / `region_restricted`。 */
  reason: string | null;
}

export interface ConnectOAuthProvidersResult {
  providers: ConnectOAuthProviderInfo[];
  smsEnabled: boolean;
}

/** 错误码 → 主进程可读中文兜底文案（渲染层仍按 code 映射本地化文案）。 */
const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  PROVIDER_NOT_AVAILABLE: '该第三方登录方式暂不可用（服务端未启用）',
  OAUTH_RATE_LIMITED: '第三方登录操作过于频繁，请稍后再试',
  INVALID_STATE: '登录请求已失效或已使用，请重新发起登录',
  OAUTH_EXCHANGE_FAILED: '第三方授权校验失败，请重试',
  OAUTH_ID_TOKEN_INVALID: '第三方登录凭据校验失败，请重试',
  INVALID_EXCHANGE_CODE: '登录凭据不存在或已使用，请重新登录',
  EXCHANGE_CODE_EXPIRED: '登录凭据已过期，请重新登录',
  PKCE_VERIFICATION_FAILED: '登录安全校验失败，请重新登录',
  ACCOUNT_SUSPENDED: '账号已被停用',
  ACCOUNT_UNAVAILABLE: '账号当前不可用',
  SERVICE_UNAVAILABLE: 'KepCup Connect 服务暂不可用，请稍后再试',
  INVALID_REQUEST: '第三方登录请求参数不合法',
};

export interface ConnectAccountDeps {
  /** 状态文件完整路径（`<userData>/connect-account.json`）。 */
  statePath(): string;
  /** 读取状态文件；文件不存在返回 null（不抛）。 */
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, contents: string): Promise<void>;
  /** 删除状态文件（不存在不抛）。 */
  removeFile(path: string): Promise<void>;
  safeStorage: SafeStorageLike;
  fetch: typeof fetch;
  /**
   * 设备信息（`POST /api/v1/auth/sms/verify` 的 `device` 字段）：主进程用
   * `process.platform` / `os.hostname()` / `os.release()` / `app.getVersion()` 生成。
   */
  deviceInfo(): ConnectDeviceInfo;
  /** 环境变量来源（默认 `process.env`）：`KEPCUP_CONNECT_API_URL` 覆盖 API base URL。 */
  env?: Record<string, string | undefined>;
  /** 主进程只允许 console.warn / console.error（BR-P13-008：无文案进程）。 */
  log?(message: string, error?: unknown): void;
  /** 请求超时（毫秒），默认 15s（测试可缩短）。 */
  requestTimeoutMs?: number;
  /**
   * 第三方登录：用系统浏览器打开服务端返回的 authorizeUrl（主进程注入
   * `shell.openExternal`；打开前已按外部 URL 白名单校验）。
   */
  openExternal?(url: string): Promise<void>;
  /**
   * 客户端地区（ISO 3166-1 alpha-2，如 `CN` / `US`）：作为可选 `region` 查询参数
   * 传给 `/api/v1/auth/oauth/providers` 以裁剪展示；拿不到时不传。
   */
  region?(): string | undefined;
  /** loopback 回调服务工厂；缺省使用真实 HTTP 服务（监听固定端口 53682）。 */
  loopback?: ConnectOAuthLoopbackFactory;
  /** 第三方登录等待回调的超时（毫秒），默认 5 分钟（测试可缩短）。 */
  oauthTimeoutMs?: number;
}

/** ipcMain.handle 的最小结构面（测试注入用）。 */
export type IpcRegistrar = (
  channel: string,
  handler: (event: unknown, input: unknown) => unknown,
) => void;

export type ConnectDevicePlatform = 'macos' | 'windows' | 'linux' | 'unknown';

export interface ConnectDeviceInfo {
  platform: ConnectDevicePlatform;
  deviceName: string;
  deviceModel?: string | null;
  osVersion?: string | null;
  appVersion?: string | null;
}

/** 渲染层可见的 Connect 账号信息（不含任何令牌）。 */
export interface ConnectPublicUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  bio: string | null;
  /** 服务端返回的脱敏手机号（如 `+86 138****0000`）。 */
  phoneMasked: string | null;
}

export function isConnectOAuthProvider(value: unknown): value is ConnectOAuthProvider {
  return typeof value === 'string' && CONNECT_OAUTH_PROVIDER_ORDER.includes(value as ConnectOAuthProvider);
}

/** 生成 PKCE code_verifier（43~128 位，base64url 无 padding，32 字节随机数 → 43 位）。 */
export function generatePkceVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/** PKCE S256 code_challenge = base64url(sha256(code_verifier))。 */
export function pkceChallengeS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = generatePkceVerifier();
  return { codeVerifier, codeChallenge: pkceChallengeS256(codeVerifier) };
}

/**
 * 从客户端 locale 推断地区码（ISO 3166-1 alpha-2，如 `zh-CN` → `CN`）；无法确定时返回
 * undefined（调用方不传 `region` 查询参数）。
 */
export function inferConnectRegion(locale: string | undefined | null): string | undefined {
  if (typeof locale !== 'string') return undefined;
  const normalized = locale.trim().replace(/_/g, '-');
  if (normalized === '') return undefined;
  const parts = normalized.split('-');
  for (let index = 1; index < parts.length; index += 1) {
    const candidate = parts[index]?.toUpperCase() ?? '';
    if (/^[A-Z]{2}$/.test(candidate)) return candidate;
  }
  return undefined;
}

/** region 查询参数归一：接受两字母地区码（cn / CN）或 locale（zh-CN）→ `CN`。 */
function resolveConnectRegionParameter(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return inferConnectRegion(trimmed);
}

function parseOAuthProvidersResponse(body: unknown): ConnectOAuthProvidersResult {
  const obj = asRecord(body);
  const rawProviders = obj?.providers;
  if (!Array.isArray(rawProviders)) {
    throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了不完整的第三方登录方式列表');
  }
  const providers: ConnectOAuthProviderInfo[] = [];
  for (const entry of rawProviders) {
    const row = asRecord(entry);
    if (row === null) continue;
    const provider = row.provider;
    if (!isConnectOAuthProvider(provider)) continue;
    if (typeof row.enabled !== 'boolean') continue;
    const displayName =
      typeof row.displayName === 'string' && row.displayName.trim() !== ''
        ? row.displayName.trim()
        : null;
    const reason =
      typeof row.reason === 'string' && row.reason.trim() !== '' ? row.reason.trim() : null;
    providers.push({ provider, enabled: row.enabled, displayName, reason });
  }
  const rank = new Map(CONNECT_OAUTH_PROVIDER_ORDER.map((provider, index) => [provider, index]));
  providers.sort((a, b) => (rank.get(a.provider) ?? 99) - (rank.get(b.provider) ?? 99));
  return {
    providers,
    smsEnabled: typeof obj?.smsEnabled === 'boolean' ? obj.smsEnabled : true,
  };
}

function parseOAuthStartResponse(body: unknown): {
  flowId: string;
  state: string;
  authorizeUrl: string;
  expiresAt: string;
} {
  const obj = asRecord(body);
  const flowId = obj?.flowId;
  const state = obj?.state;
  const authorizeUrl = obj?.authorizeUrl;
  const expiresAt = obj?.expiresAt;
  if (
    typeof flowId !== 'string' ||
    flowId === '' ||
    typeof state !== 'string' ||
    state === '' ||
    typeof authorizeUrl !== 'string' ||
    authorizeUrl === '' ||
    typeof expiresAt !== 'string'
  ) {
    throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了不完整的第三方登录响应');
  }
  return { flowId, state, authorizeUrl, expiresAt };
}

function parseOAuthCallbackResponse(body: unknown): {
  flowId: string;
  isNewUser: boolean;
  exchangeCode: string;
} {
  const obj = asRecord(body);
  const exchangeCode = obj?.exchangeCode;
  if (typeof exchangeCode !== 'string' || exchangeCode === '' || typeof obj?.isNewUser !== 'boolean') {
    throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了不完整的登录响应');
  }
  return {
    flowId: typeof obj.flowId === 'string' ? obj.flowId : '',
    isNewUser: obj.isNewUser,
    exchangeCode,
  };
}

export type ConnectAccountStatus =
  { authenticated: false; user: null } | { authenticated: true; user: ConnectPublicUser };

export interface ConnectSmsSendResult {
  requestId: string;
  expiresInSec: number;
  resendAfterSec: number;
}

export interface ConnectLoginResult {
  authenticated: true;
  user: ConnectPublicUser;
  /** 手机号首次登录时服务端自动创建账号并返回 true。 */
  isNewUser: boolean;
}

interface ConnectSession {
  accessToken: string;
  refreshToken: string;
  deviceId?: string;
  sessionId?: string;
  /** 当前登录 Connect 账号 userId（落盘以便冷启动后 IPC 账号绑定校验）；旧文件可能没有。 */
  userId?: string;
}

type RefreshResult =
  { kind: 'ok' } | { kind: 'invalid' } | { kind: 'superseded' } | { kind: 'error'; error: Error };

interface ConnectTokenPair {
  accessToken: string;
  refreshToken: string;
  isNewUser: boolean;
  deviceId: string | null;
  sessionId: string | null;
  user: {
    id: string;
    displayName: string;
    avatarUrl: string | null;
    bio: string | null;
  };
}

/** 主进程内部模块（聊天实时提示）用于连接 Centrifugo 的连接令牌响应。 */
export interface ConnectRealtimeToken {
  token: string;
  wsUrl: string;
  expiresAt: string;
  channels: string[];
}

/** 错误约定（见文件头）：message 就是 JSON 载荷，渲染层直接 JSON.parse。 */
export function connectRpcError(
  code: string,
  message: string,
  extra?: { details?: unknown; retryAfterSec?: number },
): Error {
  const payload: Record<string, unknown> = { code, message };
  if (extra?.details !== undefined && extra.details !== null) payload.details = extra.details;
  if (extra?.retryAfterSec !== undefined) payload.retryAfterSec = extra.retryAfterSec;
  const error = new Error(JSON.stringify(payload));
  error.name = 'ConnectAccountError';
  return error;
}

/** `process.platform` → Connect DeviceInfo.platform 枚举。 */
export function mapConnectDevicePlatform(platform: string): ConnectDevicePlatform {
  switch (platform) {
    case 'darwin':
      return 'macos';
    case 'win32':
      return 'windows';
    case 'linux':
      return 'linux';
    default:
      return 'unknown';
  }
}

/**
 * Connect API base URL 规范化：未设置 / 空串 → 默认 `https://connect.yihu.team`；
 * 只允许 http / https（非法值抛可读错误）；去掉尾部斜杠。
 */
export function normalizeConnectApiUrl(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (value === '') return DEFAULT_CONNECT_API_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`KEPCUP_CONNECT_API_URL 不是合法 URL：${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`KEPCUP_CONNECT_API_URL 只支持 http / https：${value}`);
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

/** 与 Connect 后端 `sms.MaskPhone` 一致的手机号脱敏（如 `+86 138****0000`）。 */
export function maskConnectPhone(phone: string): string {
  const p = phone.trim();
  if (p.length < 5) return '****';
  if (p.startsWith('+86') && p.length === 14) {
    return `+86 ${p.slice(3, 6)}****${p.slice(10)}`;
  }
  const keep = p.length < 8 ? 1 : 3;
  return `${p.slice(0, keep)}****${p.slice(-4)}`;
}

/**
 * 状态文件落盘（0600 + 原子替换），与 `writeTeamServersState` 同一做法：内容
 * 是 safeStorage 密文，权限面仍最小化为 owner-only。
 */
export async function writeConnectAccountState(path: string, contents: string): Promise<void> {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsWriteFile(temp, contents, { encoding: 'utf8', mode: 0o600 });
    await fsChmod(temp, 0o600);
    await fsRename(temp, path);
  } catch (error) {
    await fsUnlink(temp).catch(() => undefined);
    throw error;
  }
}

/** 删除状态文件（不存在视为成功）。 */
export async function removeConnectAccountState(path: string): Promise<void> {
  try {
    await fsUnlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

const E164_PATTERN = /^\+[1-9][0-9]{6,14}$/;
const OTP_PATTERN = /^[0-9]{4,8}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 从已保存的 access token（Connect 签发的 EdDSA JWT）payload 读取 `sub`，用于旧会话文件
 * 缺少 `userId` 字段时的离线账号绑定（只用于本地聊天库归属校验，不作为身份认证依据；
 * 在线时仍以服务端验签与 `/me` 为准）。非 JWT / 无法解析 / sub 非 UUID 时返回 undefined。
 */
function userIdFromAccessToken(accessToken: string): string | undefined {
  const parts = accessToken.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = asRecord(JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')));
    const sub = payload?.sub;
    return typeof sub === 'string' && UUID_PATTERN.test(sub) ? sub : undefined;
  } catch {
    return undefined;
  }
}

function requireObject(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw connectRpcError('INVALID_INPUT', '参数不合法');
  }
  return input as Record<string, unknown>;
}

function parsePhone(input: unknown): string {
  const obj = requireObject(input);
  const raw = obj.phone;
  if (typeof raw !== 'string') throw connectRpcError('INVALID_INPUT', '手机号不能为空');
  const phone = raw.trim();
  if (!E164_PATTERN.test(phone)) {
    throw connectRpcError('INVALID_INPUT', '手机号格式不正确（需为 E.164，如 +8613800000000）');
  }
  return phone;
}

function parseLoginInput(input: unknown): { phone: string; code: string; requestId?: string } {
  const obj = requireObject(input);
  const phone = parsePhone(obj);
  const rawCode = obj.code;
  if (typeof rawCode !== 'string' || !OTP_PATTERN.test(rawCode.trim())) {
    throw connectRpcError('INVALID_INPUT', '验证码格式不正确');
  }
  const code = rawCode.trim();
  let requestId: string | undefined;
  if (obj.requestId !== undefined && obj.requestId !== null) {
    if (typeof obj.requestId !== 'string') {
      throw connectRpcError('INVALID_INPUT', 'requestId 不合法');
    }
    const trimmed = obj.requestId.trim();
    if (trimmed !== '') requestId = trimmed;
  }
  return requestId === undefined ? { phone, code } : { phone, code, requestId };
}

function parseRetryAfterHeader(headers: Headers | undefined): number | null {
  if (headers === undefined) return null;
  const raw = headers.get('retry-after');
  if (raw === null) return null;
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function extractRetryAfterSec(details: unknown, headers: Headers | undefined): number | null {
  if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
    const candidate = (details as Record<string, unknown>).retryAfterSec;
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return Math.ceil(candidate);
    }
  }
  return parseRetryAfterHeader(headers);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * 解析 Connect 的 `TokenPairResponse`；字段不齐视为无效响应（不把残缺令牌当成功）。
 */
function parseTokenPair(body: unknown): ConnectTokenPair {
  const obj = asRecord(body);
  const user = asRecord(obj?.user);
  const accessToken = obj?.accessToken;
  const refreshToken = obj?.refreshToken;
  const id = user?.id;
  const displayName = user?.displayName;
  if (
    typeof accessToken !== 'string' ||
    accessToken === '' ||
    typeof refreshToken !== 'string' ||
    refreshToken === '' ||
    typeof id !== 'string' ||
    id === '' ||
    typeof displayName !== 'string'
  ) {
    throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了不完整的登录响应');
  }
  const avatarUrl = typeof user?.avatarUrl === 'string' ? user.avatarUrl : null;
  const bio = typeof user?.bio === 'string' ? user.bio : null;
  return {
    accessToken,
    refreshToken,
    isNewUser: obj?.isNewUser === true,
    deviceId: typeof obj?.deviceId === 'string' && obj.deviceId !== '' ? obj.deviceId : null,
    sessionId: typeof obj?.sessionId === 'string' && obj.sessionId !== '' ? obj.sessionId : null,
    user: { id, displayName, avatarUrl, bio },
  };
}

/** 解析 `/api/v1/me`：user + identities（取手机号身份上的 phoneMasked）。 */
function parseMeResponse(body: unknown): ConnectPublicUser {
  const obj = asRecord(body);
  const user = asRecord(obj?.user);
  const id = user?.id;
  const displayName = user?.displayName;
  if (typeof id !== 'string' || id === '' || typeof displayName !== 'string') {
    throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了不完整的账号信息');
  }
  let phoneMasked: string | null = null;
  const identities = obj?.identities;
  if (Array.isArray(identities)) {
    for (const entry of identities) {
      const identity = asRecord(entry);
      if (
        identity !== null &&
        identity.provider === 'phone' &&
        typeof identity.phoneMasked === 'string' &&
        identity.phoneMasked !== ''
      ) {
        phoneMasked = identity.phoneMasked;
        break;
      }
    }
  }
  return {
    userId: id,
    displayName,
    avatarUrl: typeof user?.avatarUrl === 'string' ? user.avatarUrl : null,
    bio: typeof user?.bio === 'string' ? user.bio : null,
    phoneMasked,
  };
}

export class ConnectAccount {
  readonly #deps: ConnectAccountDeps;
  #session: ConnectSession | null = null;
  /** 会话代数：登录 / 登出 / 刷新替换会话时递增，用于丢弃并发 refresh 的过期结果。 */
  #sessionEpoch = 0;
  #loaded = false;
  #loadPromise: Promise<void> | null = null;
  #refreshInFlight: Promise<RefreshResult> | null = null;
  #persistChain: Promise<void> = Promise.resolve();
  /** 当前进行中的第三方登录流程（并发点击只允许一个流程；取消用 abort 通知 loopback）。 */
  #oauthFlow: { abort: AbortController; provider: ConnectOAuthProvider } | null = null;

  constructor(deps: ConnectAccountDeps) {
    this.#deps = deps;
  }

  /** 注册 ipcMain handlers（channel：`platform:connectAccount:<verb>`）。 */
  registerIpc(register: IpcRegistrar): void {
    register('platform:connectAccount:status', () => this.status());
    register('platform:connectAccount:sendCode', (_event, input) => this.sendCode(input));
    register('platform:connectAccount:login', (_event, input) => this.login(input));
    register('platform:connectAccount:logout', () => this.logout());
    register('platform:connectAccount:getProfile', () => this.getProfile());
    register('platform:connectAccount:updateProfile', (_event, input) => this.updateProfile(input));
    register('platform:connectAccount:uploadAvatar', (_event, input) => this.uploadAvatar(input));
    register('platform:connectAccount:listOAuthProviders', () => this.listOAuthProviders());
    register('platform:connectAccount:oauthLogin', (_event, input) => this.oauthLogin(input));
    register('platform:connectAccount:cancelOAuth', () => this.cancelOAuth());
  }

  #baseUrl(): string {
    const env = this.#deps.env ?? process.env;
    try {
      return normalizeConnectApiUrl(env.KEPCUP_CONNECT_API_URL);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? '');
      throw connectRpcError('INVALID_CONFIG', message);
    }
  }

  #timeoutMs(): number {
    return this.#deps.requestTimeoutMs ?? CONNECT_REQUEST_TIMEOUT_MS;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    // 冷启动单飞：并发的首次调用（status / mainProcessAccessToken / mainProcessRealtimeToken）
    // 共用同一次读盘 Promise，避免先置 loaded 再 await 时其它调用看到 #session === null。
    if (this.#loadPromise === null) {
      this.#loadPromise = this.#loadSession().finally(() => {
        this.#loadPromise = null;
      });
    }
    await this.#loadPromise;
  }

  async #loadSession(): Promise<void> {
    let backfillUserId = false;
    try {
      let raw: string | null;
      try {
        raw = await this.#deps.readFile(this.#deps.statePath());
      } catch (error) {
        this.#deps.log?.('读取 Connect 会话文件失败，按未登录处理', error);
        return;
      }
      if (raw === null || raw.trim() === '') return;
      let parsed: Record<string, unknown> | null;
      try {
        parsed = asRecord(JSON.parse(raw));
      } catch (error) {
        this.#deps.log?.('Connect 会话文件内容无效，按未登录处理', error);
        return;
      }
      const accessVault = parsed?.accessTokenVault;
      const refreshVault = parsed?.refreshTokenVault;
      if (typeof accessVault !== 'string' || typeof refreshVault !== 'string') return;
      if (!this.#deps.safeStorage.isEncryptionAvailable()) {
        this.#deps.log?.('safeStorage 不可用，忽略已落盘的 Connect 会话');
        return;
      }
      try {
        const accessToken = this.#deps.safeStorage.decryptString(
          Buffer.from(accessVault, 'base64'),
        );
        const refreshToken = this.#deps.safeStorage.decryptString(
          Buffer.from(refreshVault, 'base64'),
        );
        if (accessToken !== '' && refreshToken !== '') {
          const deviceId = typeof parsed?.deviceId === 'string' ? parsed.deviceId : undefined;
          const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId : undefined;
          const storedUserId =
            typeof parsed?.userId === 'string' && parsed.userId !== '' ? parsed.userId : undefined;
          // 旧会话文件没有 userId：先从 access token 的 sub 回填，避免离线首启无法绑定本地聊天库。
          const userId = storedUserId ?? userIdFromAccessToken(accessToken);
          this.#replaceSession({
            accessToken,
            refreshToken,
            ...(deviceId === undefined || deviceId === '' ? {} : { deviceId }),
            ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
            ...(userId === undefined ? {} : { userId }),
          });
          backfillUserId = storedUserId === undefined && userId !== undefined;
        }
      } catch (error) {
        this.#deps.log?.('解密 Connect 会话失败，按未登录处理', error);
      }
      if (backfillUserId) {
        await this.#persistSession();
      }
    } finally {
      this.#loaded = true;
    }
  }

  /** 持久化串行化：并发刷新 / 登录 / 补全设备信息按顺序写盘，后写覆盖先写。 */
  async #persistSession(): Promise<void> {
    const run = this.#persistChain.then(() => this.#writeSessionFile());
    this.#persistChain = run.catch(() => undefined);
    return run;
  }

  async #writeSessionFile(): Promise<void> {
    const session = this.#session;
    if (session === null) return;
    if (!this.#deps.safeStorage.isEncryptionAvailable()) {
      // DEV-143 口径：safeStorage 不可用时不落盘、仅内存持有，不写明文。
      this.#deps.log?.('safeStorage 不可用，Connect 会话仅在内存持有');
      return;
    }
    try {
      const contents = JSON.stringify({
        version: CONNECT_STATE_VERSION,
        accessTokenVault: this.#deps.safeStorage
          .encryptString(session.accessToken)
          .toString('base64'),
        refreshTokenVault: this.#deps.safeStorage
          .encryptString(session.refreshToken)
          .toString('base64'),
        ...(session.deviceId === undefined ? {} : { deviceId: session.deviceId }),
        ...(session.sessionId === undefined ? {} : { sessionId: session.sessionId }),
        ...(session.userId === undefined ? {} : { userId: session.userId }),
      });
      await this.#deps.writeFile(this.#deps.statePath(), contents);
    } catch (error) {
      this.#deps.log?.('保存 Connect 会话失败（本次仍在内存中有效）', error);
    }
  }

  #replaceSession(next: ConnectSession | null): void {
    this.#session = next;
    this.#sessionEpoch += 1;
  }

  async #clearSession(): Promise<void> {
    this.#replaceSession(null);
    await this.#removeSessionFile(this.#sessionEpoch);
  }

  /**
   * 删除会话文件：与写盘共用 #persistChain 串行化，并在链内复核会话仍为空且代数未变。
   * 等待期间若完成新登录，其写盘会排在本任务之后，新会话文件不会被误删；若登录发生在
   * 任务运行前，则直接跳过删除。
   */
  async #removeSessionFile(expectedEpoch: number): Promise<void> {
    const run = this.#persistChain.then(async () => {
      if (this.#sessionEpoch !== expectedEpoch || this.#session !== null) return;
      try {
        await this.#deps.removeFile(this.#deps.statePath());
      } catch (error) {
        this.#deps.log?.('删除 Connect 会话文件失败', error);
      }
    });
    this.#persistChain = run.catch(() => undefined);
    return run;
  }

  async #rawFetch(baseUrl: string, path: string, init: RequestInit): Promise<Response> {
    const url = `${baseUrl}${path}`;
    try {
      return await this.#deps.fetch(url, {
        ...init,
        signal: AbortSignal.timeout(this.#timeoutMs()),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw connectRpcError(
          'NETWORK_TIMEOUT',
          `连接 KepCup Connect 服务超时（${baseUrl}，${Math.round(this.#timeoutMs() / 1000)} 秒）`,
        );
      }
      const detail = error instanceof Error ? error.message : String(error ?? '');
      this.#deps.log?.('Connect 请求失败', detail === '' ? undefined : detail);
      throw connectRpcError(
        'NETWORK_ERROR',
        `无法连接 KepCup Connect 服务（${baseUrl}）${detail === '' ? '' : `：${detail}`}`,
      );
    }
  }

  async #readJson(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了无法解析的响应');
    }
  }

  /** 把 Connect 错误体 `{ error: { code, message, requestId?, details? } }` 映射成 IPC 错误。 */
  async #errorFromResponse(res: Response): Promise<Error> {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // 响应体不是 JSON：按空对象处理（body 保持 null）。
    }
    const errorBody = asRecord(asRecord(body)?.error);
    const code = errorBody?.code;
    const message = errorBody?.message;
    if (typeof code === 'string' && code !== '' && typeof message === 'string') {
      const details = errorBody?.details;
      const extra: { details?: unknown; retryAfterSec?: number } = {};
      if (details !== undefined && details !== null) extra.details = details;
      const retryAfterSec =
        res.status === 429 || code === 'SMS_RESEND_TOO_SOON' || code === 'SMS_RATE_LIMITED'
          ? extractRetryAfterSec(details, res.headers)
          : null;
      if (retryAfterSec !== null) extra.retryAfterSec = retryAfterSec;
      return connectRpcError(code, message, extra);
    }
    return connectRpcError(`HTTP_${res.status}`, `KepCup Connect 服务返回 HTTP ${res.status}`);
  }

  /**
   * 第三方登录错误映射：把服务端错误体 `{ error: { code, message, details? } }` 映射成
   * IPC 错误，并把已知错误码替换成用户可读中文文案（details / retryAfterSec 保留）。
   */
  async #oauthErrorFromResponse(res: Response): Promise<Error> {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // 响应体不是 JSON：按空对象处理。
    }
    const errorBody = asRecord(asRecord(body)?.error);
    const rawCode = errorBody?.code;
    const code =
      typeof rawCode === 'string' && rawCode !== '' ? rawCode : `HTTP_${res.status}`;
    const serverMessage =
      typeof errorBody?.message === 'string' && errorBody.message !== ''
        ? errorBody.message
        : `KepCup Connect 服务返回 HTTP ${res.status}`;
    const message = OAUTH_ERROR_MESSAGES[code] ?? serverMessage;
    const details = errorBody?.details;
    const extra: { details?: unknown; retryAfterSec?: number } = {};
    if (details !== undefined && details !== null) extra.details = details;
    if (res.status === 429 || code === 'OAUTH_RATE_LIMITED') {
      const retryAfterSec = extractRetryAfterSec(details, res.headers);
      if (retryAfterSec !== null) extra.retryAfterSec = retryAfterSec;
    }
    return connectRpcError(code, message, extra);
  }

  #jsonHeaders(bearer?: string): Record<string, string> {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
    };
  }

  /**
   * 查询当前登录态（进入条目时调用）：有令牌先 `GET /api/v1/me`；401 时用
   * refresh token 轮换（保存新令牌对）后再取 me；刷新失败 / 仍 401 清除会话回到
   * 未登录。网络失败抛出可读错误（`NETWORK_ERROR` / `NETWORK_TIMEOUT`），保留
   * 本地会话供下次重试。
   */
  async status(): Promise<ConnectAccountStatus> {
    await this.#ensureLoaded();
    const initial = this.#session;
    if (initial === null) return { authenticated: false, user: null };
    const base = this.#baseUrl();
    const me = await this.#fetchMe(base, initial.accessToken);
    // 请求在途期间会话被登录 / 登出替换：丢弃旧结果，按当前会话重新求值。
    if (this.#session !== initial) return this.status();
    if (me.ok) {
      await this.#rememberUserId(me.user.userId, initial);
      if (this.#session !== initial) return this.status();
      return { authenticated: true, user: me.user };
    }
    // #fetchMe 只把 401 作为结果返回，其余非 2xx 直接抛出。
    const refreshed = await this.#refreshSession(base, initial.accessToken);
    if (refreshed.kind === 'error') {
      // 408 / 425 / 429 / 5xx：暂时无法刷新，保留本地会话与令牌供下次重试（不把用户登出）。
      throw refreshed.error;
    }
    // 刷新期间会话被登录 / 登出 / 其它路径替换：按当前会话重新检查（不覆盖 / 不清新会话）。
    if (this.#session !== initial) return this.status();
    if (refreshed.kind === 'invalid') {
      await this.#clearSession();
      // 清理期间若完成了新登录，按当前会话重新求值。
      if (this.#session !== null) return this.status();
      return { authenticated: false, user: null };
    }
    if (refreshed.kind === 'superseded') return this.status();
    const session = this.#session;
    if (session === null) {
      await this.#clearSession();
      if (this.#session !== null) return this.status();
      return { authenticated: false, user: null };
    }
    const meAfterRefresh = await this.#fetchMe(base, session.accessToken);
    // 刷新 / 校验期间会话被新登录替换或登出：丢弃旧结果，按当前会话重新求值。
    if (this.#session !== session) return this.status();
    if (meAfterRefresh.ok) {
      await this.#rememberUserId(meAfterRefresh.user.userId, session);
      if (this.#session !== session) return this.status();
      return { authenticated: true, user: meAfterRefresh.user };
    }
    await this.#clearSession();
    if (this.#session !== null) return this.status();
    return { authenticated: false, user: null };
  }

  /** 仅当发起请求时的会话仍是当前会话时写入 userId 并持久化，避免旧账号结果污染新会话。 */
  async #rememberUserId(userId: string, expected: ConnectSession): Promise<void> {
    if (this.#session !== expected || expected.userId === userId) return;
    expected.userId = userId;
    await this.#persistSession();
  }

  async #fetchMe(
    baseUrl: string,
    accessToken: string,
  ): Promise<{ ok: true; user: ConnectPublicUser } | { ok: false; unauthorized: true }> {
    const res = await this.#rawFetch(baseUrl, '/api/v1/me', {
      method: 'GET',
      headers: this.#jsonHeaders(accessToken),
    });
    if (res.status === 401) return { ok: false, unauthorized: true };
    if (res.status !== 200) throw await this.#errorFromResponse(res);
    const body = await this.#readJson(res);
    return { ok: true, user: parseMeResponse(body) };
  }

  /**
   * 用 refresh token 换新令牌对（Connect 每次轮换，旧 refresh token 重放会吊销
   * 整个会话家族）。单飞：并发调用共用同一个刷新 Promise，绝不并发提交同一个
   * refresh token；刷新已完成且 access token 已换代时直接用新令牌（staleAccessToken
   * 与当前不同即跳过）。
   * 结果三态：ok / invalid（400/401/403 及其它 4xx 终态，调用方清会话）/ error（429/5xx
   * 可重试，保留会话）；fetch 层网络 / 超时错误以异常向上抛（保留本地会话）。
   */
  async #refreshSession(baseUrl: string, staleAccessToken?: string): Promise<RefreshResult> {
    await this.#ensureLoaded();
    if (
      staleAccessToken !== undefined &&
      this.#session !== null &&
      this.#session.accessToken !== staleAccessToken
    ) {
      // 调用方持有的 access token 已被其它路径刷新 / 新登录替换：直接复用，不再提交 refresh token。
      return { kind: 'ok' };
    }
    const inFlight = this.#refreshInFlight;
    if (inFlight !== null) {
      const result = await inFlight;
      if (
        staleAccessToken !== undefined &&
        this.#session !== null &&
        this.#session.accessToken !== staleAccessToken
      ) {
        return { kind: 'ok' };
      }
      return result;
    }
    const run = this.#doRefresh(baseUrl);
    this.#refreshInFlight = run;
    try {
      return await run;
    } finally {
      if (this.#refreshInFlight === run) this.#refreshInFlight = null;
    }
  }

  async #doRefresh(baseUrl: string): Promise<RefreshResult> {
    const session = this.#session;
    if (session === null) return { kind: 'invalid' };
    const epoch = this.#sessionEpoch;
    const refreshToken = session.refreshToken;
    let res: Response;
    try {
      res = await this.#rawFetch(baseUrl, '/api/v1/auth/refresh', {
        method: 'POST',
        headers: this.#jsonHeaders(),
        body: JSON.stringify({ refreshToken }),
      });
    } catch (error) {
      if (this.#sessionEpoch !== epoch) return { kind: 'superseded' };
      throw error;
    }
    // 请求期间会话被登录 / 登出 / 其它路径替换：丢弃结果，不覆盖新会话。
    if (
      this.#sessionEpoch !== epoch ||
      this.#session === null ||
      this.#session.refreshToken !== refreshToken
    ) {
      return { kind: 'superseded' };
    }
    if (res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500) {
      // 408 / 425 / 429 / 5xx：可重试的临时错误，必须保留本地会话与 refresh token。
      return { kind: 'error', error: await this.#errorFromResponse(res) };
    }
    if (res.status !== 200) return { kind: 'invalid' };
    let pair: ConnectTokenPair;
    try {
      pair = parseTokenPair(await this.#readJson(res));
    } catch (error) {
      this.#deps.log?.('刷新 Connect 会话响应无效', error instanceof Error ? error.message : error);
      return { kind: 'invalid' };
    }
    if (
      this.#sessionEpoch !== epoch ||
      this.#session === null ||
      this.#session.refreshToken !== refreshToken
    ) {
      return { kind: 'superseded' };
    }
    this.#replaceSession({
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      userId: pair.user.id,
      ...(pair.deviceId === null ? {} : { deviceId: pair.deviceId }),
      ...(pair.sessionId === null ? {} : { sessionId: pair.sessionId }),
    });
    await this.#persistSession();
    return { kind: 'ok' };
  }

  /** 发送登录验证码（`POST /api/v1/auth/sms/send`，clientType=desktop，purpose=login）。 */
  async sendCode(input: unknown): Promise<ConnectSmsSendResult> {
    const phone = parsePhone(input);
    const base = this.#baseUrl();
    const res = await this.#rawFetch(base, '/api/v1/auth/sms/send', {
      method: 'POST',
      headers: this.#jsonHeaders(),
      body: JSON.stringify({ phone, clientType: 'desktop', purpose: 'login' }),
    });
    if (res.status !== 200 && res.status !== 202) {
      throw await this.#errorFromResponse(res);
    }
    const body = asRecord(await this.#readJson(res));
    const requestId = body?.requestId;
    const expiresInSec = body?.expiresInSec;
    const resendAfterSec = body?.resendAfterSec;
    if (
      typeof requestId !== 'string' ||
      requestId === '' ||
      typeof expiresInSec !== 'number' ||
      typeof resendAfterSec !== 'number'
    ) {
      throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了不完整的验证码响应');
    }
    return { requestId, expiresInSec, resendAfterSec };
  }

  /**
   * 校验验证码并登录（不存在则创建账号后登录）：保存轮换得到的令牌对后取
   * `/api/v1/me` 组装展示信息；`/me` 失败不影响已完成的登录（用手机号脱敏兜底）。
   */
  async login(input: unknown): Promise<ConnectLoginResult> {
    const { phone, code, requestId } = parseLoginInput(input);
    const base = this.#baseUrl();
    const payload: Record<string, unknown> = {
      phone,
      code,
      device: this.#deps.deviceInfo(),
    };
    if (requestId !== undefined) payload.requestId = requestId;
    const res = await this.#rawFetch(base, '/api/v1/auth/sms/verify', {
      method: 'POST',
      headers: this.#jsonHeaders(),
      body: JSON.stringify(payload),
    });
    if (res.status !== 200) throw await this.#errorFromResponse(res);
    const pair = parseTokenPair(await this.#readJson(res));
    return await this.#finishLogin(base, pair, {
      isNewUser: pair.isNewUser,
      fallbackPhoneMasked: maskConnectPhone(phone),
    });
  }

  /**
   * 登录收尾（短信登录与第三方登录共用）：保存轮换得到的令牌对后取 `/api/v1/me`
   * 组装展示信息；`/me` 失败不影响已完成的登录，用登录响应兜底。
   */
  async #finishLogin(
    base: string,
    pair: ConnectTokenPair,
    options: { isNewUser: boolean; fallbackPhoneMasked: string | null },
  ): Promise<ConnectLoginResult> {
    this.#replaceSession({
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      userId: pair.user.id,
      ...(pair.deviceId === null ? {} : { deviceId: pair.deviceId }),
      ...(pair.sessionId === null ? {} : { sessionId: pair.sessionId }),
    });
    // 本次登录建立的会话引用：await 后若会话已被登出 / 另一账号登录替换，不得拿旧账号数据当结果。
    const loginSession = this.#session;
    await this.#persistSession();
    await this.#persistChain;

    let user: ConnectPublicUser = {
      userId: pair.user.id,
      displayName: pair.user.displayName,
      avatarUrl: pair.user.avatarUrl,
      bio: pair.user.bio,
      phoneMasked: options.fallbackPhoneMasked,
    };
    if (this.#session === loginSession) {
      try {
        const me = await this.#fetchMe(base, pair.accessToken);
        if (this.#session === loginSession && me.ok) user = me.user;
      } catch (error) {
        // 登录已成功（令牌已保存），/me 只用于补全脱敏手机号等展示信息。
        this.#deps.log?.(
          '登录后获取 Connect 账号信息失败，使用登录响应兜底',
          error instanceof Error ? error.message : error,
        );
      }
    }
    // 登录在途期间会话被登出 / 其它登录替换：丢弃本次登录的展示数据，按当前会话重新求值。
    if (this.#session !== loginSession) {
      const current = await this.status();
      if (!current.authenticated) {
        throw connectRpcError(
          'LOGIN_SESSION_CHANGED',
          '登录期间 Connect 会话已登出或变更，请重新登录',
        );
      }
      return { authenticated: true, user: current.user, isNewUser: options.isNewUser };
    }
    return { authenticated: true, user, isNewUser: options.isNewUser };
  }

  /** 查询可用的第三方登录方式（`GET /api/v1/auth/oauth/providers`，region 可选）。 */
  async listOAuthProviders(): Promise<ConnectOAuthProvidersResult> {
    const base = this.#baseUrl();
    const rawRegion = this.#deps.region?.();
    const region = resolveConnectRegionParameter(rawRegion);
    const query = region === undefined ? '' : `?region=${region}`;
    const res = await this.#rawFetch(base, `/api/v1/auth/oauth/providers${query}`, {
      method: 'GET',
      headers: this.#jsonHeaders(),
    });
    if (res.status !== 200) throw await this.#oauthErrorFromResponse(res);
    return parseOAuthProvidersResponse(await this.#readJson(res));
  }

  /**
   * 第三方 OAuth 登录（主进程完成全流程）：
   * PKCE（S256）→ start → 本地 loopback 回调服务（127.0.0.1:53682/callback）→
   * 系统浏览器打开 authorizeUrl → 收 code/state → callback 换 exchangeCode →
   * exchange 换令牌对 → 写入同一套会话存储并刷新 `/me`。
   *
   * 错误：state 不匹配 / 用户取消（第三方返回 error 或调 `cancelOAuth`）/ 超时（5 分钟）
   * / 端口被占用 / provider 未启用 / 限流 等都映射为带 code 的 IPC 错误；并发点击只允许
   * 一个流程（`OAUTH_IN_PROGRESS`），重试时重新生成 PKCE。
   */
  async oauthLogin(input: unknown): Promise<ConnectLoginResult> {
    const obj = requireObject(input);
    const provider = obj.provider;
    if (!isConnectOAuthProvider(provider)) {
      throw connectRpcError('INVALID_INPUT', '不支持的第三方登录方式');
    }
    if (this.#oauthFlow !== null) {
      throw connectRpcError(
        'OAUTH_IN_PROGRESS',
        '已有第三方登录流程正在进行中，请先在浏览器完成授权或取消当前流程',
      );
    }
    const controller = new AbortController();
    const flow = { abort: controller, provider };
    this.#oauthFlow = flow;
    let loopback: ConnectOAuthLoopbackServer | null = null;
    try {
      const base = this.#baseUrl();
      // 每次重试都重新生成 PKCE（不复用上一次的 verifier / challenge）。
      const { codeVerifier, codeChallenge } = generatePkcePair();
      const startRes = await this.#rawFetch(base, `/api/v1/auth/oauth/${provider}/start`, {
        method: 'POST',
        headers: this.#jsonHeaders(),
        body: JSON.stringify({
          clientType: 'desktop',
          redirectUri: CONNECT_OAUTH_REDIRECT_URI,
          codeChallenge,
          codeChallengeMethod: 'S256',
          intent: 'login',
        }),
      });
      if (startRes.status !== 200) throw await this.#oauthErrorFromResponse(startRes);
      const start = parseOAuthStartResponse(await this.#readJson(startRes));
      if (!isOpenableExternalUrl(start.authorizeUrl)) {
        throw connectRpcError('OAUTH_BLOCKED_URL', '第三方登录授权地址不被允许打开');
      }
      const factory = this.#deps.loopback ?? createHttpLoopbackServer;
      try {
        loopback = await factory({
          port: CONNECT_OAUTH_PORT,
          callbackPath: CONNECT_OAUTH_CALLBACK_PATH,
          log: this.#deps.log,
        });
      } catch (error) {
        const errorCode = (error as NodeJS.ErrnoException | null)?.code;
        if (errorCode === 'EADDRINUSE') {
          throw connectRpcError(
            'OAUTH_PORT_IN_USE',
            `本地登录回调端口 ${CONNECT_OAUTH_PORT} 已被占用，请关闭占用该端口的程序后重试`,
          );
        }
        const detail = error instanceof Error ? error.message : String(error ?? '');
        throw connectRpcError(
          'OAUTH_LOOPBACK_FAILED',
          `无法启动本地登录回调服务${detail === '' ? '' : `：${detail}`}`,
        );
      }
      const outcomePromise = loopback.wait({
        timeoutMs: this.#deps.oauthTimeoutMs ?? CONNECT_OAUTH_TIMEOUT_MS,
        signal: controller.signal,
      });
      const openExternal = this.#deps.openExternal;
      if (openExternal === undefined) {
        controller.abort();
        throw connectRpcError('OAUTH_OPEN_BROWSER_FAILED', '无法打开系统浏览器');
      }
      try {
        await openExternal(start.authorizeUrl);
      } catch (error) {
        controller.abort();
        const detail = error instanceof Error ? error.message : String(error ?? '');
        throw connectRpcError(
          'OAUTH_OPEN_BROWSER_FAILED',
          `无法打开系统浏览器${detail === '' ? '' : `：${detail}`}`,
        );
      }
      const outcome = await outcomePromise;
      // 回调已到（或失败 / 超时 / 取消）：先关掉 loopback，释放固定端口后再继续网络请求。
      await this.#closeOAuthLoopback(loopback);
      loopback = null;
      if (outcome.kind === 'timeout') {
        throw connectRpcError('OAUTH_TIMEOUT', '第三方登录超时（5 分钟），请重试');
      }
      if (outcome.kind === 'cancelled' || controller.signal.aborted) {
        throw connectRpcError('OAUTH_CANCELLED', '已取消第三方登录');
      }
      const params: ConnectOAuthCallbackParams = outcome.params;
      if (params.state !== start.state) {
        throw connectRpcError(
          'OAUTH_STATE_MISMATCH',
          '第三方登录状态校验失败（state 不匹配），请重新发起登录',
        );
      }
      if (params.error !== undefined && params.error !== '') {
        if (params.error === 'access_denied') {
          throw connectRpcError('OAUTH_CANCELLED', '已取消第三方登录');
        }
        const summary =
          params.errorDescription !== undefined && params.errorDescription !== ''
            ? `${params.error}：${params.errorDescription}`
            : params.error;
        throw connectRpcError('OAUTH_PROVIDER_ERROR', `第三方授权失败（${summary}）`);
      }
      const code = params.code;
      if (typeof code !== 'string' || code === '') {
        throw connectRpcError('OAUTH_CALLBACK_INVALID', '第三方登录回调缺少授权码');
      }
      const device = this.#deps.deviceInfo();
      const callbackRes = await this.#rawFetch(base, `/api/v1/auth/oauth/${provider}/callback`, {
        method: 'POST',
        headers: this.#jsonHeaders(),
        body: JSON.stringify({ state: params.state, code, device }),
      });
      if (callbackRes.status !== 200) throw await this.#oauthErrorFromResponse(callbackRes);
      const callbackBody = parseOAuthCallbackResponse(await this.#readJson(callbackRes));
      const exchangeRes = await this.#rawFetch(base, '/api/v1/auth/exchange', {
        method: 'POST',
        headers: this.#jsonHeaders(),
        body: JSON.stringify({ exchangeCode: callbackBody.exchangeCode, codeVerifier, device }),
      });
      if (exchangeRes.status !== 200) throw await this.#oauthErrorFromResponse(exchangeRes);
      const pair = parseTokenPair(await this.#readJson(exchangeRes));
      return await this.#finishLogin(base, pair, {
        isNewUser: callbackBody.isNewUser,
        fallbackPhoneMasked: null,
      });
    } finally {
      await this.#closeOAuthLoopback(loopback);
      if (this.#oauthFlow === flow) this.#oauthFlow = null;
    }
  }

  /** 取消当前进行中的第三方登录（关闭 loopback 并给调用方 `OAUTH_CANCELLED`）。 */
  async cancelOAuth(): Promise<{ cancelled: boolean }> {
    const flow = this.#oauthFlow;
    if (flow === null) return { cancelled: false };
    flow.abort.abort();
    return { cancelled: true };
  }

  async #closeOAuthLoopback(loopback: ConnectOAuthLoopbackServer | null): Promise<void> {
    if (loopback === null) return;
    try {
      await loopback.close();
    } catch (error) {
      this.#deps.log?.(
        '关闭 Connect OAuth 本地回调服务失败',
        error instanceof Error ? error.message : error,
      );
    }
  }

  /**
   * 带鉴权的请求：用当前会话 access token 发请求；401 时轮换令牌重试一次。
   * 刷新不可恢复时将当前会话清理并抛出 `UNAUTHORIZED`（不把原始响应交给调用方）。
   */
  async #withAuthRetry(
    buildRequest: (baseUrl: string, accessToken: string) => Promise<Response>,
  ): Promise<Response> {
    await this.#ensureLoaded();
    const base = this.#baseUrl();
    const initial = this.#session;
    if (initial === null) {
      throw connectRpcError('UNAUTHORIZED', '未登录 KepCup Connect');
    }
    let res = await buildRequest(base, initial.accessToken);
    if (res.status !== 401) return res;

    const refreshed = await this.#refreshSession(base, initial.accessToken);
    if (refreshed.kind === 'error') throw refreshed.error;
    if (refreshed.kind === 'invalid') {
      if (this.#session === initial) await this.#clearSession();
      throw connectRpcError('UNAUTHORIZED', '登录状态已失效，请重新登录');
    }
    const current = this.#session;
    if (current === null) {
      throw connectRpcError('UNAUTHORIZED', '登录状态已失效，请重新登录');
    }
    res = await buildRequest(base, current.accessToken);
    if (res.status === 401) {
      if (this.#session === current) await this.#clearSession();
      throw connectRpcError('UNAUTHORIZED', '登录状态已失效，请重新登录');
    }
    return res;
  }

  /** 读取当前用户资料（未登录返回 null；与 status 共用 GET /api/v1/me 与刷新逻辑）。 */
  async getProfile(): Promise<ConnectPublicUser | null> {
    const current = await this.status();
    return current.authenticated ? current.user : null;
  }

  /**
   * 更新当前用户资料（昵称 / 简介）：`displayName` 1-60 字符；`bio` 最多 500 字符，
   * 空串表示清空，未传表示不改。返回服务端最新用户资料。
   */
  async updateProfile(input: unknown): Promise<ConnectPublicUser> {
    const obj = requireObject(input);
    const body: Record<string, unknown> = {};
    if (obj.displayName !== undefined) {
      if (typeof obj.displayName !== 'string') {
        throw connectRpcError('INVALID_INPUT', '昵称不合法');
      }
      const displayName = obj.displayName.trim();
      const length = Array.from(displayName).length;
      if (length < 1 || length > 60) {
        throw connectRpcError('INVALID_INPUT', '昵称需为 1-60 个字符');
      }
      body.displayName = displayName;
    }
    if (obj.bio !== undefined && obj.bio !== null) {
      if (typeof obj.bio !== 'string') {
        throw connectRpcError('INVALID_INPUT', '简介不合法');
      }
      const bio = obj.bio.trim();
      if (Array.from(bio).length > 500) {
        throw connectRpcError('INVALID_INPUT', '简介最多 500 个字符');
      }
      body.bio = bio;
    }
    if (Object.keys(body).length === 0) {
      throw connectRpcError('INVALID_INPUT', '没有需要更新的资料');
    }
    const res = await this.#withAuthRetry((base, accessToken) =>
      this.#rawFetch(base, '/api/v1/me', {
        method: 'PATCH',
        headers: this.#jsonHeaders(accessToken),
        body: JSON.stringify(body),
      }),
    );
    if (res.status !== 200) throw await this.#errorFromResponse(res);
    return parseMeResponse(await this.#readJson(res));
  }

  /**
   * 上传裁切后的头像（PNG / JPEG，≤2 MiB）：以 multipart/form-data 字段 `file` 上传，
   * 服务端存入对象存储并返回最新用户资料（含 avatarUrl）。
   */
  async uploadAvatar(input: unknown): Promise<ConnectPublicUser> {
    const obj = requireObject(input);
    const mime = obj.mime;
    const bytesBase64 = obj.bytesBase64;
    if (mime !== 'image/png' && mime !== 'image/jpeg') {
      throw connectRpcError('INVALID_INPUT', '头像仅支持 PNG 或 JPEG');
    }
    if (typeof bytesBase64 !== 'string' || bytesBase64.trim() === '') {
      throw connectRpcError('INVALID_INPUT', '头像数据不能为空');
    }
    if (bytesBase64.length > 4 * 1024 * 1024) {
      throw connectRpcError('AVATAR_TOO_LARGE', '头像不能超过 2 MiB');
    }
    const bytes = Buffer.from(bytesBase64, 'base64');
    if (bytes.length === 0) {
      throw connectRpcError('INVALID_INPUT', '头像数据不能为空');
    }
    if (bytes.length > 2 * 1024 * 1024) {
      throw connectRpcError('AVATAR_TOO_LARGE', '头像不能超过 2 MiB');
    }
    const form = new FormData();
    form.append(
      'file',
      new Blob([bytes], { type: mime }),
      mime === 'image/png' ? 'avatar.png' : 'avatar.jpg',
    );
    const res = await this.#withAuthRetry((base, accessToken) =>
      this.#rawFetch(base, '/api/v1/me/avatar', {
        method: 'POST',
        headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
        body: form,
      }),
    );
    if (res.status !== 200) throw await this.#errorFromResponse(res);
    return parseMeResponse(await this.#readJson(res));
  }

  /**
   * 主进程内部模块（聊天仓储 IPC / ConnectClient 适配）专用：当前账号 access token。
   * 未登录返回 null；绝不暴露给渲染层 IPC 返回值。
   */
  async mainProcessAccessToken(): Promise<string | null> {
    await this.#ensureLoaded();
    return this.#session?.accessToken ?? null;
  }

  /** 主进程内部模块：Connect API base URL（配置非法时抛可读错误）。 */
  mainProcessApiBaseUrl(): string {
    return this.#baseUrl();
  }

  /**
   * 主进程内部模块：当前登录的 Connect 账号 userId（未登录 / 旧会话尚未补全返回 null）。
   * 用于把 `platform:chat:*` IPC 的账号绑定到当前登录账号，防止跨账号读写本地聊天库。
   */
  async mainProcessCurrentUserId(): Promise<string | null> {
    await this.#ensureLoaded();
    return this.#session?.userId ?? null;
  }

  /**
   * 主进程内部模块（聊天实时提示）：签发 Centrifugo 连接令牌。
   * 未登录返回 null；401 时刷新一次令牌后重试；缺少 deviceId / sessionId 的旧会话
   * 文件会先查询当前登录会话补全（订阅校验 fail-closed 要求 token 带 device_id）。
   * 令牌只留在主进程用于建立 WebSocket，不返回给渲染层。
   */
  async mainProcessRealtimeToken(): Promise<ConnectRealtimeToken | null> {
    await this.#ensureLoaded();
    const base = this.#baseUrl();
    // 每次 await 后都校验发起请求时的会话未变；登出 / 切号在途时不得把旧账号令牌交给
    // ConnectRealtime，按当前会话重试（有限次），仍不稳定则返回 null。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const initial = this.#session;
      if (initial === null) return null;
      await this.#ensureDeviceContext(base);
      if (this.#session !== initial) continue;
      let result = await this.#issueRealtimeToken(base, initial);
      if (this.#session !== initial) continue;
      if (result === 'unauthorized') {
        const refreshed = await this.#refreshSession(base, initial.accessToken);
        if (refreshed.kind === 'error') throw refreshed.error;
        if (refreshed.kind === 'invalid') {
          if (this.#session !== null && this.#session !== initial) continue;
          return null;
        }
        if (this.#session === null) return null;
        if (refreshed.kind === 'superseded') continue;
        // 记录刷新后的会话引用：await 期间切号 / 登出则丢弃结果并按当前会话重试。
        const refreshedSession = this.#session;
        await this.#ensureDeviceContext(base);
        if (this.#session !== refreshedSession) continue;
        result = await this.#issueRealtimeToken(base, refreshedSession);
        if (this.#session !== refreshedSession) continue;
        if (result === 'unauthorized') return null;
      }
      return result;
    }
    return null;
  }

  async #ensureDeviceContext(base: string): Promise<void> {
    const session = this.#session;
    if (session === null) return;
    if (session.deviceId !== undefined && session.sessionId !== undefined) return;
    try {
      const res = await this.#rawFetch(base, '/api/v1/me/sessions', {
        method: 'GET',
        headers: this.#jsonHeaders(session.accessToken),
      });
      if (res.status !== 200) return;
      const body = asRecord(await this.#readJson(res));
      const sessions = body?.sessions;
      if (!Array.isArray(sessions)) return;
      for (const entry of sessions) {
        const row = asRecord(entry);
        if (row?.current !== true) continue;
        if (typeof row.id === 'string' && row.id !== '') session.sessionId = row.id;
        if (typeof row.deviceId === 'string' && row.deviceId !== '')
          session.deviceId = row.deviceId;
        break;
      }
      if (this.#session !== session) return;
      await this.#persistSession();
    } catch (error) {
      this.#deps.log?.(
        '补全 Connect 设备会话信息失败',
        error instanceof Error ? error.message : error,
      );
    }
  }

  async #issueRealtimeToken(
    base: string,
    session: ConnectSession,
  ): Promise<ConnectRealtimeToken | 'unauthorized'> {
    const payload: Record<string, unknown> = { clientType: 'desktop' };
    if (session.deviceId !== undefined) payload.deviceId = session.deviceId;
    const res = await this.#rawFetch(base, '/api/v1/realtime/token', {
      method: 'POST',
      headers: this.#jsonHeaders(session.accessToken),
      body: JSON.stringify(payload),
    });
    if (res.status === 401) return 'unauthorized';
    if (res.status !== 200) throw await this.#errorFromResponse(res);
    const body = asRecord(await this.#readJson(res));
    const token = body?.token;
    const wsUrl = body?.wsUrl;
    const expiresAt = body?.expiresAt;
    const channels = body?.channels;
    if (
      typeof token !== 'string' ||
      token === '' ||
      typeof wsUrl !== 'string' ||
      wsUrl === '' ||
      typeof expiresAt !== 'string' ||
      !Array.isArray(channels) ||
      !channels.every((value): value is string => typeof value === 'string')
    ) {
      throw connectRpcError('INVALID_RESPONSE', 'KepCup Connect 返回了不完整的实时令牌响应');
    }
    return { token, wsUrl, expiresAt, channels };
  }

  /** 主进程内部模块：401 时轮换令牌对并持久化（与其它路径共用单飞）；失败返回 false。 */
  async mainProcessRefreshAccessToken(): Promise<boolean> {
    await this.#ensureLoaded();
    const session = this.#session;
    if (session === null) return false;
    try {
      const result = await this.#refreshSession(this.#baseUrl(), session.accessToken);
      if (result.kind === 'ok') return true;
      // 刷新期间会话被新登录替换：当前已有新 token，可继续重试。
      if (result.kind === 'superseded') return this.#session !== null;
      return false;
    } catch (error) {
      this.#deps.log?.('刷新 Connect 会话失败', error instanceof Error ? error.message : error);
      return false;
    }
  }

  /**
   * 退出登录：通知服务端吊销令牌（`POST /api/v1/auth/logout`，带 refreshToken /
   * Bearer），无论服务端结果如何都清本地会话与落盘文件。
   */
  async logout(): Promise<{ ok: true }> {
    await this.#ensureLoaded();
    const session = this.#session;
    // 立即作废当前会话并递增代数：在途 refresh 返回后不会把旧令牌回写；
    // 登出期间完成的新登录（代数再次递增）也不会被本流程清掉。
    const logoutEpoch = ++this.#sessionEpoch;
    this.#session = null;
    await this.#persistChain;
    if (session !== null) {
      try {
        const base = this.#baseUrl();
        await this.#rawFetch(base, '/api/v1/auth/logout', {
          method: 'POST',
          headers: this.#jsonHeaders(session.accessToken),
          body: JSON.stringify({ refreshToken: session.refreshToken }),
        });
      } catch (error) {
        this.#deps.log?.(
          'Connect 服务端登出请求失败（仍清理本地会话）',
          error instanceof Error ? error.message : error,
        );
      }
    }
    if (this.#sessionEpoch === logoutEpoch) {
      await this.#removeSessionFile(logoutEpoch);
    }
    return { ok: true };
  }
}
