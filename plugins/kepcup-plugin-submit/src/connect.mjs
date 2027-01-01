/**
 * KepCup Connect 用户端点客户端（/api/v1）：
 * - 账号：短信验证码发送 / 校验、令牌刷新（refresh 轮换 + 重放吊销 → 串行刷新）、登出、/me；
 * - 投稿：申请预签名直传票据、PUT 直传 .kepcup、提交新插件 / 新版本、我的插件列表、
 *   修改信息、撤回待审、自主下架、上传 README 图片（multipart）；
 * - 所有 Bearer 请求在 token 临近过期时自动刷新（跨进程文件锁内串行），401 时刷新重试一次。
 * 错误统一为 ToolError：code = Connect 错误码，message 带可操作提示，绝不回显 token / 密码。
 */
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  isValidPluginId,
  isValidVersion,
  MEDIA_MAX_BYTES,
  PACKAGE_MAX_BYTES,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_BYTES,
  README_MAX_BYTES,
  RELEASE_NOTES_MAX_CHARS,
  sniffImageMime,
  text,
  ToolError,
} from './lib.mjs';

export const DEFAULT_BASE_URL = 'https://connect.yihu.team';
const API_PREFIX = '/api/v1';
/** access token 有效期 15 分钟；提前 60 秒刷新，避免临界过期。 */
const ACCESS_SKEW_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 55_000;

export const LOGIN_HINT =
  '当前条目尚未登录 Connect。先调用 get_login_command 获取终端登录命令，让用户在终端运行并输入短信验证码完成登录（验证码不要发到对话里），登录成功后再重试。';

function runeLength(value) {
  return [...value].length;
}

function parseRetryAfter(headers, envelope) {
  const detail = envelope?.details?.retryAfterSec;
  if (Number.isFinite(Number(detail)) && Number(detail) >= 1) return Math.ceil(Number(detail));
  const header = headers?.get?.('retry-after');
  if (header !== undefined && header !== null && String(header).trim() !== '') {
    const value = Number(header);
    if (Number.isFinite(value) && value >= 1) return Math.ceil(value);
  }
  return undefined;
}

/** 在服务端消息后面补一条可操作提示（只基于稳定错误码与消息关键字）。 */
export function enhanceErrorMessage(code, message, status) {
  const base = text(message) || (status ? `请求失败（HTTP ${status}）` : '请求失败');
  const lower = base.toLowerCase();
  const hints = [];
  switch (code) {
    case 'PLUGIN_STATE_CONFLICT':
      if (lower.includes('is not available')) {
        hints.push(
          '该插件 id 不可用：可能已被官方条目、其他账号占用或已销毁；存量官方条目（owner 为空）不能由个人账号投稿升版，需要联系维护者由 Connect 侧处理，不要改用新 id 绕过。',
        );
      } else if (lower.includes('already pending review')) {
        hints.push(
          '该插件已有待审核的投稿，审核结束前不能提交新版本（等待审核结果，或先用 withdraw_plugin_submission 撤回）。',
        );
      } else if (lower.includes('already exists')) {
        hints.push('插件已存在，请改用 submit_plugin_version 提交新版本。');
      } else if (lower.includes('only published')) {
        hints.push('只有已上架状态的插件才能自主下架。');
      } else if (lower.includes('no pending submission')) {
        hints.push('当前没有待审核的投稿可撤回。');
      } else if (lower.includes('destroyed')) {
        hints.push('插件已销毁，不能再操作。');
      }
      break;
    case 'PLUGIN_VERSION_EXISTS':
      hints.push(
        '该版本号已存在（被拒绝的版本也占用版本号）；请提升版本号（例如 0.2.1 → 0.2.2）后重新打包投稿。',
      );
      break;
    case 'PLUGIN_FORBIDDEN':
      hints.push('你不是该插件的投稿人（存量官方条目 owner 为空，无法用个人账号升版或修改）。');
      break;
    case 'PLUGIN_UPLOAD_NOT_FOUND':
      hints.push(
        '上传会话不存在、已过期（uploadId 24 小时有效）或已被使用；请重新调用 create_plugin_upload 申请新的直传票据。',
      );
      break;
    case 'INVALID_REQUEST':
      if (lower.includes('version') && lower.includes('must be greater')) {
        hints.push('新版本号必须严格大于当前最高版本（被拒版本也计入最高版本）。');
      } else if (lower.includes('upload ticket does not belong')) {
        hints.push('直传票据的插件 id 与目标插件不一致，请重新申请票据。');
      }
      break;
    case 'PLUGIN_RATE_LIMITED':
      hints.push('请求过于频繁，请稍等后重试。');
      break;
    case 'INVALID_CODE':
      hints.push('请检查短信验证码是否正确。');
      break;
    case 'CODE_EXPIRED':
      hints.push('验证码已过期或已使用，请重新发送验证码。');
      break;
    case 'TOO_MANY_ATTEMPTS':
      hints.push('这条验证码的尝试次数已用尽，请重新发送验证码。');
      break;
    case 'ACCOUNT_SUSPENDED':
      hints.push('该账号已被冻结，无法登录。');
      break;
    case 'REFRESH_TOKEN_REUSED':
    case 'REFRESH_TOKEN_REVOKED':
    case 'INVALID_REFRESH_TOKEN':
    case 'REFRESH_TOKEN_EXPIRED':
      hints.push('登录已失效，请重新运行终端登录命令（用 get_login_command 获取）。');
      break;
    default:
      break;
  }
  return hints.length > 0 ? `${base}（${[...new Set(hints)].join(' ')}）` : base;
}

/** 由 Login 的 TokenPairResponse 构造本地凭据对象。 */
export function credentialsFromTokenPair(pair, now = Date.now()) {
  const accessToken = text(pair?.accessToken);
  const refreshToken = text(pair?.refreshToken);
  if (accessToken === '' || refreshToken === '') {
    throw new ToolError('INVALID_RESPONSE', '登录响应缺少 accessToken / refreshToken。');
  }
  return {
    accessToken,
    refreshToken,
    accessExpiresAt: now + (Number(pair.expiresIn) || 900) * 1000,
    refreshExpiresAt: now + (Number(pair.refreshExpiresIn) || 0) * 1000,
    sessionId: text(pair.sessionId),
    deviceId: text(pair.deviceId),
    user: pair.user ? { id: text(pair.user.id), displayName: text(pair.user.displayName) } : null,
    savedAt: now,
  };
}

function hasUnsafeFileNameChars(value) {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (char === '/' || char === '\\' || code < 0x20) return true;
  }
  return false;
}

function validateUploadTicket(ticket) {
  if (ticket === null || typeof ticket !== 'object') {
    throw new ToolError('INVALID_RESPONSE', '上传票据响应格式错误。');
  }
  const uploadId = text(ticket.uploadId);
  const uploadUrl = text(ticket.uploadUrl);
  if (uploadId === '' || uploadUrl === '') {
    throw new ToolError('INVALID_RESPONSE', '上传票据缺少 uploadId / uploadUrl。');
  }
  if (ticket.uploadMethod !== undefined && ticket.uploadMethod !== 'PUT') {
    throw new ToolError('INVALID_RESPONSE', `不支持的上传方式：${String(ticket.uploadMethod)}`);
  }
  if (ticket.uploadHeaders !== undefined) {
    if (
      ticket.uploadHeaders === null ||
      typeof ticket.uploadHeaders !== 'object' ||
      Array.isArray(ticket.uploadHeaders)
    ) {
      throw new ToolError('INVALID_RESPONSE', '上传票据的 uploadHeaders 格式错误。');
    }
    for (const value of Object.values(ticket.uploadHeaders)) {
      if (typeof value !== 'string') {
        throw new ToolError('INVALID_RESPONSE', '上传票据的 uploadHeaders 格式错误。');
      }
    }
  }
  return {
    uploadId,
    pluginId: text(ticket.pluginId),
    version: text(ticket.version),
    uploadUrl,
    uploadMethod: 'PUT',
    uploadHeaders: ticket.uploadHeaders ?? {},
    expiresAt: text(ticket.expiresAt),
    encrypted: ticket.encrypted === true,
  };
}

export class ConnectApi {
  /**
   * @param {{ baseUrl?: string, fetchImpl?: typeof fetch, store: import('./session.mjs').CredentialStore, phone?: string, log?: (line: string) => void, timeoutMs?: number, uploadTimeoutMs?: number }} options
   */
  constructor(options) {
    this.baseUrl = (text(options.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
    let parsed;
    try {
      parsed = new URL(this.baseUrl);
    } catch {
      throw new Error('Connect base URL 不合法');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Connect base URL 必须是 http(s) 地址');
    }
    // 生产地址固定为 https（DEFAULT_BASE_URL）；http 仅用于本地回环集成测试
    // （KEPCUP_PLUGIN_SUBMIT_API_BASE 不经 manifest 注入、只有本机能设，非 loopback 实际应使用 https）。
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('当前环境没有可用的 fetch');
    }
    this.store = options.store;
    this.phone = text(options.phone);
    this.log = options.log ?? (() => {});
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  }

  /** @param {string} phone */
  setPhone(phone) {
    this.phone = text(phone);
  }

  /** 发起一次请求并解析 JSON（不抛业务错误，由调用方决定 401 重试等）。 */
  async #send(method, fullPath, options = {}) {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const headers = { Accept: 'application/json', ...(options.headers ?? {}) };
    let payload;
    if (options.body !== undefined) {
      if (typeof options.body === 'string' || Buffer.isBuffer(options.body)) payload = options.body;
      else payload = JSON.stringify(options.body);
      const hasContentType = Object.keys(headers).some(
        (key) => key.toLowerCase() === 'content-type',
      );
      if (!hasContentType) headers['Content-Type'] = 'application/json';
    }
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal !== undefined && externalSignal !== null) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${fullPath}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: controller.signal,
        ...(options.redirect !== undefined ? { redirect: options.redirect } : {}),
      });
    } catch (error) {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.('abort', onExternalAbort);
      if (controller.signal.aborted) {
        if (!timedOut) {
          throw new ToolError('CANCELLED', `请求已取消：${method} ${fullPath}`);
        }
        throw new ToolError(
          'NETWORK_TIMEOUT',
          `请求 Connect 超时（${Math.round(timeoutMs / 1000)} 秒）：${method} ${fullPath}`,
        );
      }
      throw new ToolError(
        'NETWORK_ERROR',
        `无法连接 Connect：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    clearTimeout(timer);
    externalSignal?.removeEventListener?.('abort', onExternalAbort);
    let raw;
    try {
      raw = await response.text();
    } catch (error) {
      throw new ToolError(
        'NETWORK_ERROR',
        `读取 Connect 响应失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let data = null;
    if (raw !== '') {
      try {
        data = JSON.parse(raw);
      } catch {
        data = null;
      }
    }
    return { status: response.status, ok: response.ok, data, raw, headers: response.headers };
  }

  /** 非 2xx 响应 → ToolError（带错误码、requestId、retryAfterSec 与可操作提示）。 */
  #errorFromResult(result) {
    const envelope =
      result.data !== null &&
      typeof result.data === 'object' &&
      result.data.error !== null &&
      typeof result.data.error === 'object'
        ? result.data.error
        : null;
    const code = text(envelope?.code) || `HTTP_${result.status}`;
    const rawMessage =
      text(envelope?.message) ||
      (result.raw !== '' ? text(result.raw).slice(0, 300) : '') ||
      `请求失败（HTTP ${result.status}）`;
    const retryAfterSec = parseRetryAfter(result.headers, envelope);
    let message = enhanceErrorMessage(code, rawMessage, result.status);
    if (retryAfterSec !== undefined) message = `${message}（约 ${retryAfterSec} 秒后可重试）`;
    const extra = { status: result.status };
    const requestId = envelope?.requestId ?? result.headers?.get?.('x-request-id') ?? null;
    if (requestId) extra.requestId = String(requestId);
    if (envelope?.details !== undefined) extra.details = envelope.details;
    if (retryAfterSec !== undefined) extra.retryAfterSec = retryAfterSec;
    return new ToolError(code, message, extra);
  }

  // --- 匿名账号端点（CLI 登录用） ------------------------------------------------

  async sendSmsCode({ phone, clientType = 'cli', purpose = 'login' }) {
    const body = { phone, clientType, purpose };
    const result = await this.#send('POST', `${API_PREFIX}/auth/sms/send`, { body });
    if (!result.ok) throw this.#errorFromResult(result);
    return result.data ?? {};
  }

  async verifySmsCode({ phone, code, requestId, device }) {
    const body = { phone, code, device, ...(requestId ? { requestId } : {}) };
    const result = await this.#send('POST', `${API_PREFIX}/auth/sms/verify`, { body });
    if (!result.ok) throw this.#errorFromResult(result);
    return result.data ?? {};
  }

  async logout({ refreshToken }) {
    const result = await this.#send('POST', `${API_PREFIX}/auth/logout`, {
      body: { refreshToken },
    });
    if (!result.ok && result.status !== 401) throw this.#errorFromResult(result);
  }

  // --- Bearer 端点 ----------------------------------------------------------------

  /** 读取当前凭据；过期则（串行）刷新。 */
  async #ensureAccess(creds, signal) {
    if (creds.accessExpiresAt - ACCESS_SKEW_MS > Date.now()) return creds;
    return this.#refresh(creds, { force: false, signal });
  }

  /**
   * 串行刷新：在文件锁内重读凭据，若别的进程 / 并发调用已经换过 refreshToken 就直接用新的，
   * 绝不把旧 refresh 再提交一次（服务端会判定重放并吊销整个会话）。
   */
  async #refresh(creds, { force, signal }) {
    if (!this.phone) throw new ToolError('PHONE_MISSING', '当前条目没有配置手机号。');
    return this.store.withLock(this.store.lockFileFor(this.phone), async () => {
      const latest = await this.store.load(this.phone);
      if (latest === null) throw new ToolError('NOT_LOGGED_IN', LOGIN_HINT);
      const accessFresh = latest.accessExpiresAt - ACCESS_SKEW_MS > Date.now();
      if (
        latest.refreshToken !== creds.refreshToken &&
        latest.accessExpiresAt > Date.now() + 5_000
      ) {
        return latest;
      }
      if (!force && accessFresh) return latest;
      if (!force && latest.refreshToken !== creds.refreshToken && accessFresh) return latest;
      const result = await this.#send('POST', `${API_PREFIX}/auth/refresh`, {
        body: {
          refreshToken: latest.refreshToken,
          ...(latest.deviceId ? { deviceId: latest.deviceId } : {}),
        },
        signal,
      });
      if (!result.ok) {
        if (result.status === 401) {
          await this.store.clear(this.phone).catch(() => {});
        }
        throw this.#errorFromResult(result);
      }
      const next = credentialsFromTokenPair(result.data ?? {}, Date.now());
      const merged = {
        ...next,
        sessionId: next.sessionId || latest.sessionId,
        deviceId: next.deviceId || latest.deviceId,
        user: next.user ?? latest.user,
      };
      await this.store.save(this.phone, merged);
      return merged;
    });
  }

  async #authedRequest(method, fullPath, options = {}) {
    if (!this.phone) throw new ToolError('PHONE_MISSING', '当前条目没有配置手机号。');
    let creds = await this.store.load(this.phone);
    if (creds === null) throw new ToolError('NOT_LOGGED_IN', LOGIN_HINT);
    creds = await this.#ensureAccess(creds, options.signal);
    const send = (token) =>
      this.#send(method, fullPath, {
        token,
        body: options.body,
        headers: options.headers,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
    let result = await send(creds.accessToken);
    if (result.status === 401) {
      const refreshed = await this.#refresh(creds, { force: true, signal: options.signal });
      result = await send(refreshed.accessToken);
      if (result.status === 401) {
        await this.store.clear(this.phone).catch(() => {});
        const error = this.#errorFromResult(result);
        throw new ToolError(error.code, `${error.message} 登录已失效，请重新运行终端登录命令。`, {
          status: error.status,
          ...(error.requestId ? { requestId: error.requestId } : {}),
        });
      }
    }
    if (!result.ok) throw this.#errorFromResult(result);
    return result.data;
  }

  async me(options = {}) {
    return this.#authedRequest('GET', `${API_PREFIX}/me`, options);
  }

  async listMyPlugins(options = {}) {
    return this.#authedRequest('GET', `${API_PREFIX}/me/plugins`, options);
  }

  async createPluginUpload(input, options = {}) {
    const pluginId = text(input.pluginId);
    const version = text(input.version);
    const fileName = text(input.fileName);
    const sizeBytes = Number(input.sizeBytes);
    const sha256 = text(input.sha256).toLowerCase();
    const encrypted = input.encrypted === true;
    if (!isValidPluginId(pluginId)) {
      throw new ToolError(
        'INVALID_REQUEST',
        'pluginId 不合法（应为 <namespace>/<name>，如 io.github.alice/my-plugin）。',
      );
    }
    if (!isValidVersion(version)) {
      throw new ToolError('INVALID_REQUEST', 'version 不合法（应为 semver，如 1.0.0）。');
    }
    if (fileName === '' || fileName.length > 255 || hasUnsafeFileNameChars(fileName)) {
      throw new ToolError('INVALID_REQUEST', 'fileName 不合法（不能包含路径分隔符或控制字符）。');
    }
    if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > PACKAGE_MAX_BYTES) {
      throw new ToolError('PLUGIN_PACKAGE_TOO_LARGE', '插件包大小必须在 1 字节到 200MiB 之间。');
    }
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new ToolError('INVALID_REQUEST', 'sha256 不合法（应为 64 位小写十六进制）。');
    }
    const data = await this.#authedRequest('POST', `${API_PREFIX}/me/plugins/uploads`, {
      body: { pluginId, version, fileName, sizeBytes, sha256, encrypted },
      signal: options.signal,
    });
    const ticket = validateUploadTicket(data);
    return {
      ...ticket,
      pluginId: ticket.pluginId || pluginId,
      version: ticket.version || version,
      fileName,
      sizeBytes,
      sha256,
    };
  }

  /**
   * 直传 .kepcup 到预签名 uploadUrl：只允许 https、禁止跟随重定向、不带 Authorization、
   * 流式读取文件、原样带上 uploadHeaders 与 Content-Length。
   */
  async putPackage(ticket, filePath, expected = {}, options = {}) {
    let url;
    try {
      url = new URL(ticket.uploadUrl);
    } catch {
      throw new ToolError('INVALID_UPLOAD_URL', '上传地址不合法。');
    }
    if (url.protocol !== 'https:') {
      throw new ToolError('INVALID_UPLOAD_URL', '上传地址必须是 https，已拒绝上传。');
    }
    const info = await stat(filePath);
    if (!info.isFile()) throw new ToolError('INVALID_INPUT', '插件包路径不是文件。');
    if (expected.sizeBytes !== undefined && info.size !== expected.sizeBytes) {
      throw new ToolError(
        'PACKAGE_CHANGED',
        '插件包大小与申请票据时不一致，请重新调用 create_plugin_upload。',
      );
    }
    const headers = {};
    for (const [key, value] of Object.entries(ticket.uploadHeaders ?? {})) {
      if (typeof value === 'string') headers[key] = value;
    }
    headers['Content-Length'] = String(info.size);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.uploadTimeoutMs);
    const externalSignal = options.signal ?? expected.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal !== undefined && externalSignal !== null) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    let response;
    try {
      const body = Readable.toWeb(createReadStream(filePath));
      response = await this.fetchImpl(url.href, {
        method: 'PUT',
        headers,
        body,
        duplex: 'half',
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        if (!timedOut) throw new ToolError('CANCELLED', '直传插件包已取消。');
        throw new ToolError(
          'UPLOAD_TIMEOUT',
          `直传插件包超时（${Math.round(this.uploadTimeoutMs / 1000)} 秒）。大包请拆成 create_plugin_upload → put_plugin_package → submit_plugin 三步，并确认网络稳定后重试。`,
        );
      }
      throw new ToolError(
        'UPLOAD_FAILED',
        `直传插件包失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.('abort', onExternalAbort);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      throw new ToolError(
        'UPLOAD_REDIRECT',
        '上传地址返回重定向，已拒绝跟随；请重新调用 create_plugin_upload 获取新的直传票据。',
      );
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      await response.body?.cancel?.().catch(() => {});
      throw new ToolError(
        'UPLOAD_FAILED',
        `直传插件包失败（HTTP ${response.status}）${detail ? `：${text(detail).slice(0, 200)}` : ''}`,
      );
    }
    await response.body?.cancel?.().catch(() => {});
    return { status: response.status };
  }

  async submitPlugin(input, options = {}) {
    const uploadId = text(input.uploadId);
    if (uploadId === '') throw new ToolError('INVALID_REQUEST', '缺少 uploadId。');
    const encrypted = input.encrypted === true;
    const body = { uploadId, encrypted };
    if (input.password !== undefined) {
      if (!encrypted)
        throw new ToolError('INVALID_REQUEST', '只有 encrypted=true 时才能传 password。');
      const password = String(input.password);
      const bytes = Buffer.byteLength(password, 'utf8');
      if (bytes < PASSWORD_MIN_BYTES || bytes > PASSWORD_MAX_BYTES) {
        throw new ToolError('INVALID_REQUEST', '加密插件密码长度必须为 8–128 字节。');
      }
      body.password = password;
    } else if (encrypted) {
      throw new ToolError(
        'INVALID_REQUEST',
        'encrypted=true 时必须同时提供 password（8–128 字节）。',
      );
    }
    if (input.readmeMarkdown !== undefined) {
      const readme = String(input.readmeMarkdown);
      if (Buffer.byteLength(readme, 'utf8') > README_MAX_BYTES) {
        throw new ToolError('INVALID_REQUEST', 'readmeMarkdown 超过 64KiB 上限。');
      }
      body.readmeMarkdown = readme;
    }
    return this.#authedRequest('POST', `${API_PREFIX}/me/plugins`, {
      body,
      signal: options.signal,
    });
  }

  async submitPluginVersion(pluginId, input, options = {}) {
    const id = text(pluginId);
    if (!isValidPluginId(id)) throw new ToolError('INVALID_REQUEST', 'pluginId 不合法。');
    const uploadId = text(input.uploadId);
    if (uploadId === '') throw new ToolError('INVALID_REQUEST', '缺少 uploadId。');
    const encrypted = input.encrypted === true;
    const body = { uploadId, encrypted };
    if (input.password !== undefined) {
      if (!encrypted)
        throw new ToolError('INVALID_REQUEST', '只有 encrypted=true 时才能传 password。');
      const password = String(input.password);
      const bytes = Buffer.byteLength(password, 'utf8');
      if (bytes < PASSWORD_MIN_BYTES || bytes > PASSWORD_MAX_BYTES) {
        throw new ToolError('INVALID_REQUEST', '加密插件密码长度必须为 8–128 字节。');
      }
      body.password = password;
    } else if (encrypted) {
      throw new ToolError(
        'INVALID_REQUEST',
        'encrypted=true 时必须同时提供 password（8–128 字节）。',
      );
    }
    if (input.releaseNotes !== undefined) {
      const notes = String(input.releaseNotes);
      if (runeLength(notes) > RELEASE_NOTES_MAX_CHARS) {
        throw new ToolError('INVALID_REQUEST', 'releaseNotes 超过 4000 字符上限。');
      }
      body.releaseNotes = notes;
    }
    return this.#authedRequest(
      'POST',
      `${API_PREFIX}/me/plugins/${encodeURIComponent(id)}/versions`,
      { body, signal: options.signal },
    );
  }

  async updateMyPlugin(pluginId, input, options = {}) {
    const id = text(pluginId);
    if (!isValidPluginId(id)) throw new ToolError('INVALID_REQUEST', 'pluginId 不合法。');
    const body = {};
    if (input.name !== undefined) {
      const name = text(input.name);
      if (name === '' || runeLength(name) > 100) {
        throw new ToolError('INVALID_REQUEST', 'name 长度必须为 1–100 字符。');
      }
      body.name = name;
    }
    if (input.description !== undefined) {
      const description = String(input.description);
      if (runeLength(description) > 1000) {
        throw new ToolError('INVALID_REQUEST', 'description 超过 1000 字符上限。');
      }
      body.description = description;
    }
    if (input.readmeMarkdown !== undefined) {
      const readme = String(input.readmeMarkdown);
      if (Buffer.byteLength(readme, 'utf8') > README_MAX_BYTES) {
        throw new ToolError('INVALID_REQUEST', 'readmeMarkdown 超过 64KiB 上限。');
      }
      body.readmeMarkdown = readme;
    }
    if (Object.keys(body).length === 0) {
      throw new ToolError(
        'INVALID_REQUEST',
        '请至少提供 name / description / readme_markdown / readme_path 之一。',
      );
    }
    return this.#authedRequest('PATCH', `${API_PREFIX}/me/plugins/${encodeURIComponent(id)}`, {
      body,
      signal: options.signal,
    });
  }

  async withdrawPlugin(pluginId, options = {}) {
    const id = text(pluginId);
    if (!isValidPluginId(id)) throw new ToolError('INVALID_REQUEST', 'pluginId 不合法。');
    return this.#authedRequest(
      'POST',
      `${API_PREFIX}/me/plugins/${encodeURIComponent(id)}/withdraw`,
      { signal: options.signal },
    );
  }

  async unpublishPlugin(pluginId, options = {}) {
    const id = text(pluginId);
    if (!isValidPluginId(id)) throw new ToolError('INVALID_REQUEST', 'pluginId 不合法。');
    return this.#authedRequest(
      'POST',
      `${API_PREFIX}/me/plugins/${encodeURIComponent(id)}/unpublish`,
      { signal: options.signal },
    );
  }

  /**
   * 上传 README 图片（multipart 字段 file）：仅 PNG / JPEG / WebP / GIF，≤10MiB，拒绝 SVG。
   */
  async uploadReadmeMedia(imagePath, options = {}) {
    if (!path.isAbsolute(imagePath)) {
      throw new ToolError('INVALID_INPUT', 'image_path 必须是本机绝对路径。');
    }
    let info;
    try {
      info = await stat(imagePath);
    } catch {
      throw new ToolError('NOT_FOUND', `找不到图片文件：${imagePath}`);
    }
    if (!info.isFile()) throw new ToolError('INVALID_INPUT', 'image_path 不是文件。');
    if (info.size <= 0) throw new ToolError('INVALID_INPUT', '图片文件为空。');
    if (info.size > MEDIA_MAX_BYTES) {
      throw new ToolError(
        'PLUGIN_MEDIA_TOO_LARGE',
        `README 图片超过 ${Math.floor(MEDIA_MAX_BYTES / 1024 / 1024)}MiB 上限。`,
      );
    }
    const data = await readFile(imagePath);
    const mime = sniffImageMime(data);
    if (mime === null) {
      const head = data.subarray(0, 256).toString('utf8').toLowerCase();
      const looksSvg =
        head.includes('<svg') ||
        head.includes('<?xml') ||
        path.extname(imagePath).toLowerCase() === '.svg';
      throw new ToolError(
        'PLUGIN_MEDIA_TYPE_NOT_ALLOWED',
        looksSvg
          ? 'README 图片不接受 SVG，只支持 PNG / JPEG / WebP / GIF。'
          : '无法识别图片格式：README 图片只支持 PNG / JPEG / WebP / GIF。',
      );
    }
    const rawName =
      path
        .basename(imagePath)
        .replace(/["\r\n\\/]/g, '_')
        .slice(0, 120) || 'image';
    const boundary = `----KepCupPluginSubmit${randomBytes(16).toString('hex')}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${rawName}"\r\nContent-Type: ${mime}\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([head, data, tail]);
    return this.#authedRequest('POST', `${API_PREFIX}/me/plugins/media`, {
      body,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      signal: options.signal,
    });
  }
}
