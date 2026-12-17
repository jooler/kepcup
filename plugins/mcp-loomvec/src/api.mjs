/**
 * LoomVec 用户态 REST 客户端。
 *
 * - 鉴权：REST 只认请求头 `X-API-Key: lv_...`（Bearer lv_... 在 /api/v1 上会被当 OAuth 令牌 → 401）；
 *   预签名直传 PUT 不携带 API Key（目标是对象存储地址）。
 * - 错误：统一把 {code, message, details} 映射成带可执行指引的中文消息；任何对外消息都先
 *   经 redact() 把 API Key 值替换成 [REDACTED]。
 * - 不做自动重试（429 限流不循环重试）。
 */
import {
  ToolError,
  describeLoomvecError,
  isRecord,
  normalizeUserApiPath,
  redactSecrets,
  text,
} from './lib.mjs';

function parseAllowedUploadOrigins(raw) {
  const entries = Array.isArray(raw) ? raw : text(raw).split(/[,\s]+/);
  const set = new Set();
  for (const item of entries) {
    const value = text(item).toLowerCase();
    if (value === '') continue;
    if (value.includes('://')) {
      // S5：带 scheme 的条目只按精确 origin 匹配（协议 + 主机 + 端口），
      // 不再额外写入 host / hostname 兜底，避免放宽到任意协议或端口。
      try {
        const parsed = new URL(value);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          set.add(parsed.origin);
        }
      } catch {
        // 忽略非法条目（用户填错不会放宽校验）。
      }
    } else {
      // 无 scheme 条目只按 host:port 精确匹配（与 URL.host 比较）。
      const hostPort = value.replace(/\/+$/, '');
      if (hostPort !== '') set.add(hostPort);
    }
  }
  return set;
}

function causeCode(error) {
  if (error && typeof error === 'object' && 'cause' in error) {
    const cause = error.cause;
    if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
      return cause.code;
    }
  }
  return '';
}

export class LoomvecApi {
  #baseUrl;
  #basePath;
  #apiKey;
  #fetch;
  #timeoutMs;
  #log;
  #allowedUploadOrigins;

  /**
   * @param {{
   *   baseUrl: string,
   *   apiKey: string,
   *   fetchImpl?: typeof fetch,
   *   timeoutMs?: number,
   *   log?: (line: string) => void,
   *   allowedUploadOrigins?: string | readonly string[],
   * }} input
   */
  constructor(input) {
    this.#baseUrl = text(input.baseUrl).replace(/\/+$/, '');
    this.#basePath = '';
    if (this.#baseUrl !== '') {
      try {
        this.#basePath = new URL(this.#baseUrl).pathname.replace(/\/+$/, '');
      } catch {
        this.#basePath = '';
      }
    }
    this.#apiKey = text(input.apiKey);
    this.#fetch = input.fetchImpl ?? fetch;
    this.#timeoutMs = input.timeoutMs ?? 45_000;
    this.#log = input.log ?? (() => {});
    this.#allowedUploadOrigins = parseAllowedUploadOrigins(input.allowedUploadOrigins ?? '');
  }

  get baseUrl() {
    return this.#baseUrl;
  }

  get hasApiKey() {
    return this.#apiKey !== '';
  }

  /** 把消息里出现的 API Key 打码。 */
  redact(message) {
    return redactSecrets(String(message ?? ''), [this.#apiKey]);
  }

  /**
   * 发送请求（带超时与取消）。返回原生 Response；网络 / 超时错误统一转 ToolError。
   * @param {{ method: string, url: URL, headers: Record<string, string>, body?: string | Uint8Array, signal?: AbortSignal, timeoutMs: number }} input
   */
  async #send(input) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, input.timeoutMs);
    const onAbort = () => controller.abort();
    if (input.signal !== undefined) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener('abort', onAbort, { once: true });
    }
    let response;
    try {
      response = await this.#fetch(input.url, {
        method: input.method,
        headers: input.headers,
        body: input.body,
        // M2：绝不跟随重定向。默认 follow 会把 x-api-key 跨域转发给重定向目标，
        // 也会把预签名 PUT 的文件体重放到未授权 origin（绕过 #isUploadOriginAllowed）。
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new ToolError(
          'LOOMVEC_TIMEOUT',
          `请求 LoomVec 超时（已等待 ${Math.round(input.timeoutMs / 1000)} 秒）。请稍后重试；如果是大文件上传，可换用更小的文件或检查网络。`,
        );
      }
      if (input.signal?.aborted) {
        throw new ToolError('CANCELLED', '请求已取消。');
      }
      const cause = causeCode(error);
      const detail = cause === '' ? (error instanceof Error ? error.message : '网络错误') : cause;
      throw new ToolError(
        'LOOMVEC_NETWORK',
        `无法连接 LoomVec 服务（${detail}）。请检查「服务地址」是否正确、LoomVec 服务是否在运行，以及本机网络 / 代理设置。`,
      );
    } finally {
      clearTimeout(timer);
      if (input.signal !== undefined) input.signal.removeEventListener('abort', onAbort);
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      let location = '';
      try {
        location = response.headers.get('location') ?? '';
      } catch {
        location = '';
      }
      const target = location === '' ? '' : ` 到 ${this.redact(location)}`;
      throw new ToolError(
        'LOOMVEC_REDIRECT',
        `LoomVec 服务返回了 HTTP ${response.status} 重定向${target}，已拒绝跟随：自动跟随会泄露 API Key 或把上传文件内容转发到其他地址。` +
          '请检查连接条目里的「服务地址」是否填成了会跳转的地址（例如 http 跳 https、错误域名或反向代理），必要时请 LoomVec 管理员确认接口地址。',
      );
    }
    return response;
  }

  /**
   * 调用 LoomVec 用户态接口。
   * @param {string} method
   * @param {string} path 以 /api/v1/ 开头的路径
   * @param {{ query?: Record<string, unknown>, body?: unknown, signal?: AbortSignal, timeoutMs?: number }} [options]
   * @returns {Promise<{ status: number, data: unknown, text: string, contentType: string }>}
   */
  async request(method, path, options = {}) {
    if (this.#baseUrl === '') {
      throw new ToolError('NOT_CONFIGURED', '当前连接还没有可用的服务地址，请先在「管理」里补全。');
    }
    if (this.#apiKey === '') {
      throw new ToolError(
        'NOT_CONFIGURED',
        '这个连接条目还没有填写 API Key。请让用户打开「扩展中心 → 已安装 → LoomVec 连接 → 管理」编辑该条目，填入在 LoomVec 用户中心创建的 API Key 后再试。',
      );
    }
    // 纵深防御：无论调用方是否已走过守卫，发请求前都再归一化 + 校验一次，
    // 并只用归一化后的 path 拼接 URL（校验与请求必须是同一个字符串）。
    const apiPath = normalizeUserApiPath(path, method);
    let url;
    try {
      url = new URL(`${this.#baseUrl}${apiPath}`);
    } catch {
      throw new ToolError('BASE_URL_INVALID', '服务地址无效，无法拼接 LoomVec 接口地址。');
    }
    // 构造 URL 后再用 url.pathname 复核一次（与工具入口共用 normalizeUserApiPath）：
    // 防止未来任何拼接 / baseUrl 子路径带来的归一化分歧绕过守卫。
    const expectedPathname = `${this.#basePath}${apiPath}`;
    if (url.origin !== new URL(this.#baseUrl).origin || url.pathname !== expectedPathname) {
      throw new ToolError('PATH_NOT_ALLOWED', '接口路径归一化后与服务地址拼接结果不一致，已拒绝请求。');
    }
    const urlRelativePath = this.#basePath === '' ? url.pathname : url.pathname.slice(this.#basePath.length);
    const verifiedPath = normalizeUserApiPath(urlRelativePath, method);
    if (verifiedPath !== apiPath) {
      throw new ToolError('PATH_NOT_ALLOWED', '接口路径复核不一致，已拒绝请求。');
    }
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    const headers = {
      'x-api-key': this.#apiKey,
      accept: 'application/json, text/plain;q=0.9, */*;q=0.5',
    };
    let body;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const response = await this.#send({
      method: method.toUpperCase(),
      url,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.#timeoutMs,
    });
    let raw;
    try {
      raw = await response.text();
    } catch {
      throw new ToolError('LOOMVEC_BAD_RESPONSE', `读取 LoomVec 响应失败（HTTP ${response.status}）。`);
    }
    let payload = null;
    let isJson = false;
    if (raw.trim() !== '') {
      try {
        payload = JSON.parse(raw);
        isJson = true;
      } catch {
        isJson = false;
      }
    }
    if (!response.ok) {
      const described = describeLoomvecError(response.status, isJson ? payload : null, raw);
      this.#log(`${method.toUpperCase()} ${apiPath} -> HTTP ${response.status} (${described.code})`);
      throw new ToolError(described.code, this.redact(described.message));
    }
    this.#log(`${method.toUpperCase()} ${apiPath} -> HTTP ${response.status}`);
    return {
      status: response.status,
      data: isJson ? payload : null,
      text: raw,
      contentType: response.headers.get('content-type') ?? '',
    };
  }

  /**
   * 上传地址是否允许：
   * - 与服务地址同源（协议 + 主机 + 端口），或同主机名且协议一致（允许本地对象存储换端口）；
   * - 或在连接条目配置的上传域名白名单里：带 scheme 的条目精确匹配 origin，
   *   无 scheme 的条目精确匹配 host:port（S5：不放宽到任意协议 / 端口 / 主机名；
   *   S10：无 scheme 条目不限协议，字段说明里已注明建议一律带协议）。
   */
  #isUploadOriginAllowed(url) {
    if (this.#baseUrl !== '') {
      try {
        const base = new URL(this.#baseUrl);
        if (url.origin.toLowerCase() === base.origin.toLowerCase()) return true;
        if (
          url.protocol === base.protocol &&
          url.hostname.toLowerCase() === base.hostname.toLowerCase()
        ) {
          return true;
        }
      } catch {
        // baseUrl 无效时不放行，只认白名单。
      }
    }
    const origin = url.origin.toLowerCase();
    const host = url.host.toLowerCase();
    for (const entry of this.#allowedUploadOrigins) {
      if (entry === origin || entry === host) return true;
    }
    return false;
  }

  /**
   * 预签名地址直传（不携带 API Key）。headers 需与签名时的 Content-Type 一致。
   * @param {string} uploadUrl
   * @param {{ headers: Record<string, string>, body: Uint8Array, signal?: AbortSignal, timeoutMs?: number }} options
   */
  async putPresigned(uploadUrl, options) {
    let url;
    try {
      url = new URL(uploadUrl);
    } catch {
      throw new ToolError('LOOMVEC_UPLOAD_FAILED', 'LoomVec 返回的预签名上传地址无效。');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new ToolError('LOOMVEC_UPLOAD_FAILED', 'LoomVec 返回的预签名上传地址协议不受支持。');
    }
    if (url.username !== '' || url.password !== '') {
      throw new ToolError('LOOMVEC_UPLOAD_FAILED', 'LoomVec 返回的预签名上传地址包含凭据，已拒绝上传。');
    }
    if (!this.#isUploadOriginAllowed(url)) {
      throw new ToolError(
        'LOOMVEC_UPLOAD_FAILED',
        `LoomVec 返回的预签名上传地址指向未授权的域名（${url.origin}），已拒绝把本地文件 PUT 出去。` +
          '如果 LoomVec 的对象存储使用独立域名，请在「扩展中心 → 已安装 → LoomVec 连接 → 管理」编辑该连接条目，' +
          '填写「上传域名白名单」（带协议的 origin，如 https://s3.example.com，逗号分隔；建议带协议）后重试；否则请联系 LoomVec 管理员确认服务地址配置。',
      );
    }
    const response = await this.#send({
      method: 'PUT',
      url,
      headers: options.headers,
      body: options.body,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.#timeoutMs,
    });
    if (!response.ok) {
      let snippet = '';
      try {
        snippet = (await response.text()).trim().slice(0, 300);
      } catch {
        // 响应体读取失败时忽略片段。
      }
      throw new ToolError(
        'LOOMVEC_UPLOAD_FAILED',
        `上传文件到 LoomVec 对象存储失败（HTTP ${response.status}）${snippet === '' ? '' : `：${snippet}`}。` +
          '预签名地址默认 1 小时内有效，请稍后重试；也可能是对象存储配置问题，持续失败请联系 LoomVec 管理员。',
      );
    }
    // 消耗响应体，避免连接悬挂。
    try {
      await response.arrayBuffer();
    } catch {
      // 忽略。
    }
  }
}

/** 判断错误是否为 ToolError（供上层统一处理）。 */
export function isToolError(error) {
  return error instanceof ToolError;
}

/** 从任意错误取可读消息。 */
export function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

export { isRecord };
