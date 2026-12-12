/**
 * poster_generator 账号 / AI 生成 / 导出 API 客户端。
 *
 * 登录（用户自己的 poster_generator 账号）：
 *   POST {base}/api/auth/login   {email, password} → Set-Cookie: pg_session=<JWT>
 *   GET  {base}/api/auth/me      Cookie: pg_session=<JWT>
 *
 * 生成（登录用户自己的 AI 配额 / 模板草稿）：
 *   POST {base}/api/ai/generate-template  → SSE（queued / searching / generating /
 *        validating / done / failed）；done 返回 html + templateId
 *   POST {base}/api/export               {html, scale, format} → 202 {taskId}
 *   GET  {base}/api/export/tasks/{id}    → {status, url?, error?}
 *   GET  {base}{url}                     导出产物（公开静态文件）
 *
 * 参考图：
 *   POST {base}/api/ai/reference-images  multipart file → 201 {id}
 *
 * 所有请求都从本地 MCP server 进程发出（Node fetch），不经过渲染层，因此没有
 * CORS / HttpOnly Cookie 限制。Cookie 的 token 值由插件自己保存（见 session.mjs），
 * 只在请求头里出现，绝不写日志 / 工具输出。
 */
import {
  ToolError,
  generationError,
  mimeForExtension,
  posterError,
  sniffImageExtension,
  text,
} from './lib.mjs';

/** 海报服务生产地址。 */
export const DEFAULT_BASE_URL = 'https://poster.kepcup.app';
export const SESSION_COOKIE = 'pg_session';

const API_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 20_000;
/** AI 生成可能包含检索 + 3 次校验重试；与模型侧最坏路径对齐（15 分钟）。 */
const GENERATION_TIMEOUT_MS = 15 * 60_000;
const EXPORT_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 20_000;
const IMAGE_MAX_BYTES = 30 * 1024 * 1024;

/** @param {string} raw */
function parseJson(raw) {
  if (raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 登录态失效的兜底提示；实际文案由 main 按宿主能力传入（旧宿主可让 Bot 直接登录）。 */
const DEFAULT_LOGIN_HINT = '请到插件管理界面重新登录该条目后再试。';

/**
 * 海报服务地址只允许 HTTPS；本机开发允许 localhost / 127.0.0.1 / ::1 的 HTTP。
 * 拒绝带 userinfo 的 URL，避免把密码发到「用户名@host」形式的地址。
 * @param {string} raw
 */
function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError('CONFIG', `海报服务地址无效：${raw}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolError('CONFIG', '海报服务地址不能包含用户名或密码。');
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ToolError(
      'CONFIG',
      '海报服务地址必须使用 HTTPS（仅 localhost / 127.0.0.1 开发环境允许 HTTP）。',
    );
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * 把调用方 signal（宿主取消）与本地超时合并成一个 signal。
 * 超时以 `ToolError('TIMEOUT')` 作为 abort reason，取消沿用调用方的 reason。
 * @param {AbortSignal | undefined} signal
 * @param {number} timeoutMs
 * @param {string} timeoutMessage
 */
function withTimeout(signal, timeoutMs, timeoutMessage) {
  const controller = new AbortController();
  const forward = () => controller.abort(signal.reason);
  if (signal !== undefined) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', forward, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new ToolError('TIMEOUT', timeoutMessage)),
    timeoutMs,
  );
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', forward);
    },
  };
}

/** @param {AbortSignal | undefined} signal */
function throwIfAborted(signal) {
  if (signal === undefined || !signal.aborted) return;
  if (signal.reason instanceof ToolError) throw signal.reason;
  throw new ToolError('CANCELLED', '操作已取消。');
}

/**
 * 从 Set-Cookie 里取 `pg_session` 的 token 值。
 * Node 18+ 的 undici 支持 `getSetCookie()`；退化路径按第一条 cookie 解析。
 * @param {Headers} headers
 */
function sessionCookieValue(headers) {
  const getSetCookie = /** @type {{ getSetCookie?: () => string[] }} */ (headers).getSetCookie;
  const values =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(headers)
      : [headers.get('set-cookie') ?? ''];
  for (const value of values) {
    if (value === '') continue;
    const first = value.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq === -1) continue;
    if (first.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const token = first.slice(eq + 1).trim();
    try {
      return decodeURIComponent(token);
    } catch {
      return token;
    }
  }
  return '';
}

export class PosterApi {
  /** @type {string} */
  #token;
  /** @type {string} */
  #baseUrl;
  /** @type {typeof fetch} */
  #fetch;
  /** @type {(line: string) => void} */
  #log;
  /** @type {string} */
  #loginHint;

  /**
   * @param {{
   *   token?: string,
   *   baseUrl?: string,
   *   loginHint?: string,
   *   fetchImpl?: typeof fetch,
   *   log?: (line: string) => void,
   * }} input
   */
  constructor(input = {}) {
    this.#token = text(input.token);
    this.#baseUrl = normalizeBaseUrl(text(input.baseUrl) || DEFAULT_BASE_URL);
    this.#loginHint = text(input.loginHint) || DEFAULT_LOGIN_HINT;
    this.#fetch = input.fetchImpl ?? globalThis.fetch;
    this.#log = input.log ?? (() => {});
  }

  /** @returns {ToolError} */
  #authMissing() {
    return new ToolError('AUTH_MISSING', `这个条目还没有登录海报服务。${this.#loginHint}`);
  }

  /** @param {string} detail @returns {ToolError} */
  #authError(detail) {
    const error = new ToolError(
      'AUTH',
      `海报服务登录已失效${detail === '' ? '' : `（${detail}）`}。${this.#loginHint}`,
    );
    // 记录本次请求实际使用的 token：清除会话时只清这一张，避免删掉刚重新登录的凭据。
    error.authToken = this.#token;
    return error;
  }

  get hasToken() {
    return this.#token !== '';
  }

  /** 当前 session token（仅供 main 进程写入本地 session 文件；绝不放进工具输出 / 日志）。 */
  get token() {
    return this.#token;
  }

  get baseUrl() {
    return this.#baseUrl;
  }

  /** @param {string} token */
  setToken(token) {
    this.#token = text(token);
  }

  /** @param {string} pathname */
  #url(pathname) {
    let url;
    try {
      url = new URL(`${this.#baseUrl}${pathname}`);
    } catch {
      throw new ToolError('CONFIG', `海报服务地址无效：${this.#baseUrl}${pathname}`);
    }
    if (url.origin !== new URL(this.#baseUrl).origin) {
      throw new ToolError('CONFIG', '海报服务地址必须是单一来源，不能跨域。');
    }
    return url;
  }

  /**
   * @param {string} pathname
   * @param {{
   *   method?: string,
   *   body?: unknown,
   *   signal?: AbortSignal,
   *   timeoutMs?: number,
   *   allowEmpty?: boolean,
   *   context?: 'auth' | 'ai' | 'export' | 'api',
   * }} [options]
   */
  async #request(pathname, options = {}) {
    throwIfAborted(options.signal);
    if (!this.hasToken) throw this.#authMissing();
    const url = this.#url(pathname);
    /** @type {Record<string, string>} */
    const headers = {
      Accept: 'application/json',
      Cookie: `${SESSION_COOKIE}=${this.#token}`,
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    const guard = withTimeout(
      options.signal,
      options.timeoutMs ?? API_TIMEOUT_MS,
      '海报服务请求超时，请稍后重试。',
    );
    let response;
    let raw;
    try {
      response = await this.#fetch(url, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        redirect: 'error',
        signal: guard.signal,
      });
      raw = await response.text();
    } catch (error) {
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      throw new ToolError(
        'NETWORK',
        `无法连接海报服务：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      guard.dispose();
    }

    if (response.status === 401) throw this.#authError('HTTP 401');
    const json = parseJson(raw);
    if (!response.ok) {
      const code = json !== null && typeof json.error === 'string' ? json.error : '';
      throw posterError(response.status, code, options.context ?? 'api');
    }
    if (json === null) {
      if (options.allowEmpty === true && raw.trim() === '') return {};
      throw new ToolError('BAD_RESPONSE', '海报服务返回的不是可解析的 JSON。');
    }
    return json;
  }

  // --- 登录 / 账号 ---------------------------------------------------------------

  /**
   * 邮箱 + 密码登录；成功时从 Set-Cookie 取 `pg_session` 并记到内存。
   * @param {string} email
   * @param {string} password
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ user: Record<string, unknown>, token: string }>}
   */
  async login(email, password, signal) {
    throwIfAborted(signal);
    const url = this.#url('/api/auth/login');
    const guard = withTimeout(signal, API_TIMEOUT_MS, '登录请求超时，请稍后重试。');
    let response;
    let raw;
    try {
      response = await this.#fetch(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
        redirect: 'error',
        signal: guard.signal,
      });
      raw = await response.text();
    } catch (error) {
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      throw new ToolError(
        'NETWORK',
        `无法连接海报服务：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      guard.dispose();
    }
    const json = parseJson(raw);
    if (!response.ok) {
      const code = json !== null && typeof json.error === 'string' ? json.error : '';
      throw posterError(response.status, code, 'auth');
    }
    const token = sessionCookieValue(response.headers);
    if (token === '') {
      throw new ToolError('LOGIN_NO_SESSION', '登录成功但服务端没有下发会话凭据，请稍后重试。');
    }
    this.setToken(token);
    const user =
      json !== null && json.user !== null && typeof json.user === 'object'
        ? /** @type {Record<string, unknown>} */ (json.user)
        : {};
    return { user, token };
  }

  /** 当前登录用户：`GET /api/auth/me`（同时用于校验 session 是否仍有效）。 */
  async me(signal) {
    const json = await this.#request('/api/auth/me', { signal });
    const user = json.user;
    if (user === null || typeof user !== 'object' || Array.isArray(user) || text(user.id) === '') {
      throw new ToolError('BAD_RESPONSE', '海报服务没有返回有效的账号信息。');
    }
    return user;
  }

  // --- 参考图 -------------------------------------------------------------------

  /**
   * 上传参考图：`POST /api/ai/reference-images`（multipart `file`）。
   * @param {{ bytes: Buffer, filename: string, mime: string }} input
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>}
   */
  async uploadReference(input, signal) {
    throwIfAborted(signal);
    if (!this.hasToken) throw this.#authMissing();
    const url = this.#url('/api/ai/reference-images');
    const form = new FormData();
    form.append(
      'file',
      new Blob([input.bytes], { type: input.mime }),
      input.filename || 'reference.png',
    );
    const guard = withTimeout(signal, UPLOAD_TIMEOUT_MS, '参考图上传超时，请稍后重试。');
    let response;
    let raw;
    try {
      response = await this.#fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Cookie: `${SESSION_COOKIE}=${this.#token}`,
        },
        body: form,
        redirect: 'error',
        signal: guard.signal,
      });
      raw = await response.text();
    } catch (error) {
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      throw new ToolError(
        'NETWORK',
        `参考图上传失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      guard.dispose();
    }
    if (response.status === 401) throw this.#authError('上传参考图 HTTP 401');
    const json = parseJson(raw);
    if (!response.ok) {
      const code = json !== null && typeof json.error === 'string' ? json.error : '';
      throw posterError(response.status, code, 'ai');
    }
    if (json === null || typeof json.id !== 'string' || json.id === '') {
      throw new ToolError('BAD_RESPONSE', '参考图上传成功但服务端没有返回图片编号。');
    }
    return json;
  }

  // --- AI 生成（SSE） ------------------------------------------------------------

  /**
   * `POST /api/ai/generate-template`，消费 SSE 直到 done / failed。
   * @param {{
   *   theme: string,
   *   copy?: string,
   *   style?: string,
   *   sizePreset: string,
   *   purpose?: string,
   *   instruction?: string,
   *   referenceId?: string,
   * }} input
   * @param {(event: Record<string, unknown>) => void} onStage
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ html: string, templateId: string, imageDropped?: boolean }>}
   */
  async generateTemplate(input, onStage, signal) {
    throwIfAborted(signal);
    if (!this.hasToken) throw this.#authMissing();
    const url = this.#url('/api/ai/generate-template');
    const body = {
      theme: input.theme,
      ...(input.copy !== undefined && input.copy !== '' ? { copy: input.copy } : {}),
      ...(input.style !== undefined && input.style !== '' ? { style: input.style } : {}),
      sizePreset: input.sizePreset,
      ...(input.purpose !== undefined && input.purpose !== '' ? { purpose: input.purpose } : {}),
      ...(input.instruction !== undefined && input.instruction !== ''
        ? { instruction: input.instruction }
        : {}),
      ...(input.referenceId !== undefined && input.referenceId !== ''
        ? { referenceId: input.referenceId }
        : {}),
    };
    const guard = withTimeout(signal, GENERATION_TIMEOUT_MS, 'AI 生成超时，请稍后重试。');
    let response;
    try {
      response = await this.#fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${this.#token}`,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: guard.signal,
      });
    } catch (error) {
      guard.dispose();
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      throw new ToolError(
        'NETWORK',
        `无法连接 AI 生成服务：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!response.ok) {
      let raw = '';
      try {
        raw = await response.text();
      } catch {
        // 忽略：错误响应读失败时按状态码兜底。
      } finally {
        guard.dispose();
      }
      if (response.status === 401) throw this.#authError('AI 生成 HTTP 401');
      const json = parseJson(raw);
      const code = json !== null && typeof json.error === 'string' ? json.error : '';
      throw posterError(response.status, code, 'ai');
    }
    if (response.body === null) {
      guard.dispose();
      throw new ToolError('AI_STREAM_EMPTY', 'AI 生成服务没有返回内容。');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    /** @type {{ html: string, templateId: string, imageDropped?: boolean } | null} */
    let result = null;

    /** @param {string} chunk */
    const handleChunk = (chunk) => {
      const dataLines = [];
      for (const line of chunk.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) return;
      const json = parseJson(dataLines.join('\n'));
      if (json === null) return;
      onStage(json);
      const stage = text(json.stage);
      this.#log(`ai stage: ${stage || 'unknown'}`);
      if (stage === 'failed') {
        throw generationError(json.error);
      }
      if (stage === 'done') {
        const html = typeof json.html === 'string' ? json.html : '';
        const templateId = text(json.templateId);
        if (html === '' || templateId === '') {
          throw new ToolError('AI_BAD_RESULT', 'AI 生成完成但缺少设计稿或模板编号。');
        }
        result = {
          html,
          templateId,
          ...(json.imageDropped === true ? { imageDropped: true } : {}),
        };
      }
    };

    try {
      for (;;) {
        throwIfAborted(guard.signal);
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) {
          buffer += decoder.decode(value, { stream: true });
          // SSE 规范允许 CRLF；统一成 LF 再按空行切帧。
          buffer = buffer.replace(/\r\n/g, '\n');
          let index = buffer.indexOf('\n\n');
          while (index >= 0) {
            const chunk = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            handleChunk(chunk);
            if (result !== null) {
              await reader.cancel().catch(() => undefined);
              return result;
            }
            index = buffer.indexOf('\n\n');
          }
        }
      }
      // 流结束前可能还有最后一个事件（没有空行结尾）。
      if (buffer.trim() !== '') handleChunk(buffer);
      if (result !== null) return result;
      throw new ToolError('AI_STREAM_ENDED', 'AI 生成连接提前结束，请重试。');
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      throw error;
    } finally {
      guard.dispose();
    }
  }

  // --- 导出 ---------------------------------------------------------------------

  /**
   * 把生成的设计稿提交导出：`POST /api/export`。
   * @param {string} html
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>} export taskId
   */
  async startExport(html, signal) {
    const json = await this.#request('/api/export', {
      method: 'POST',
      body: { html, scale: 1, format: 'png' },
      signal,
      timeoutMs: EXPORT_TIMEOUT_MS,
      context: 'export',
    });
    const taskId = text(json.taskId);
    if (taskId === '') {
      throw new ToolError('EXPORT_NO_TASK', '导出接口没有返回任务编号。');
    }
    return taskId;
  }

  /**
   * 轮询导出任务：`GET /api/export/tasks/{taskId}`。
   * @param {string} taskId
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ status: string, url?: string, error?: string }>}
   */
  async getExportTask(taskId, signal) {
    const json = await this.#request(`/api/export/tasks/${encodeURIComponent(taskId)}`, {
      signal,
      timeoutMs: EXPORT_TIMEOUT_MS,
      context: 'export',
    });
    return {
      status: text(json.status),
      ...(typeof json.url === 'string' ? { url: json.url } : {}),
      ...(typeof json.error === 'string' ? { error: json.error } : {}),
    };
  }

  /**
   * 下载导出产物。导出 URL 是公开静态文件，不带 Cookie；只允许海报服务自身 origin。
   * @param {string} imageUrl
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ bytes: Buffer, mime: string }>}
   */
  async downloadExportImage(imageUrl, signal) {
    throwIfAborted(signal);
    let url;
    let baseOrigin;
    try {
      url = new URL(imageUrl, `${this.#baseUrl}/`);
      baseOrigin = new URL(this.#baseUrl).origin;
    } catch {
      throw new ToolError('BAD_RESPONSE', '导出结果地址无效。');
    }
    if (url.origin !== baseOrigin) {
      throw new ToolError('BAD_RESPONSE', '导出结果地址不在海报服务自身来源内，已拒绝下载。');
    }
    const guard = withTimeout(signal, DOWNLOAD_TIMEOUT_MS, '下载生成图片超时，请稍后重试。');
    let response;
    let bytes;
    try {
      response = await this.#fetch(url, {
        method: 'GET',
        redirect: 'error',
        signal: guard.signal,
      });
      if (!response.ok) {
        if (response.status === 404 || response.status === 410) {
          throw new ToolError('POSTER_IMAGE_MISSING', '生成结果图片不存在或已过期，请重新生成。');
        }
        if (response.status === 429 || response.status >= 500) {
          throw new ToolError(
            'EXPORT_DOWNLOAD',
            `下载生成图片失败（HTTP ${response.status}）。请稍后用 get_poster_status 重试。`,
          );
        }
        throw new ToolError(
          'POSTER_IMAGE_HTTP',
          `下载生成图片失败（HTTP ${response.status}），请重新生成。`,
        );
      }
      const declared = response.headers.get('Content-Length');
      if (declared !== null && Number(declared) > IMAGE_MAX_BYTES) {
        throw new ToolError('POSTER_IMAGE_TOO_LARGE', '生成图片超过 30MB，已拒绝下载。');
      }
      if (response.body !== null) {
        // 流式读取 + 累计上限：Content-Length 缺失时也不会先分配 >30MB。
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          total += value.length;
          if (total > IMAGE_MAX_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new ToolError('POSTER_IMAGE_TOO_LARGE', '生成图片超过 30MB，已拒绝下载。');
          }
          chunks.push(Buffer.from(value));
        }
        bytes = Buffer.concat(chunks);
      } else {
        bytes = Buffer.from(await response.arrayBuffer());
      }
    } catch (error) {
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      if (error instanceof ToolError) throw error;
      throw new ToolError(
        'NETWORK',
        `下载生成图片失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      guard.dispose();
    }
    if (bytes.length > IMAGE_MAX_BYTES) {
      throw new ToolError('POSTER_IMAGE_TOO_LARGE', '生成图片超过 30MB，已拒绝保存。');
    }
    const ext = sniffImageExtension(bytes);
    if (ext === null) {
      throw new ToolError('POSTER_IMAGE_INVALID', '生成结果不是可识别的图片格式。');
    }
    return { bytes, mime: mimeForExtension(ext) };
  }
}

export { API_TIMEOUT_MS, DOWNLOAD_TIMEOUT_MS, GENERATION_TIMEOUT_MS };
