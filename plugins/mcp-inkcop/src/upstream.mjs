/**
 * InkCop 本地上游客户端（Node 内置 fetch，无第三方依赖）。
 *
 * 上游事实（InkCop 源码 /Users/pengfeilee/www/inkcop）：
 * - 仅 `POST /mcp`，Streamable HTTP 的精简 JSON 子集：无 SSE、无会话、无状态，
 *   每次响应 `Connection: close`（app/qt-src/mcp/mcphttpserver.cpp:424-509）；
 * - 强制 Host 为 localhost / 127.0.0.1 / [::1]（否则 421，mcphttpserver.cpp:187-215），
 *   服务只绑 127.0.0.1 —— 所以接口地址统一归一化为 127.0.0.1，fetch 自动带正确的 Host；
 * - 强制 `Authorization: Bearer <token>`（mcphttpserver.cpp:418-422, 469-476）；
 * - `initialize` 固定回 protocolVersion "2024-11-05"、serverInfo InkCop 1.0.0
 *   （mcphttpserver.cpp:647-651）；支持 initialize / tools/list / tools/call / ping；
 * - 单次工具调用 30 秒超时，返回 JSON-RPC error `-32000 "Request timeout"`
 *   （mcphttpserver.cpp:676-690）；
 * - 工具执行 `isError=true` 时 C++ 侧走 `sendJsonRpcError(-32000, resultJson)`
 *   （mcphttpserver.cpp:553），即错误消息是工具结果 JSON 串 —— 必须解码还原成工具结果。
 */
import {
  ToolError,
  isPlainObject,
  redactSecrets,
  sanitizeToolResult,
  truncateText,
} from './lib.mjs';

export const PROTOCOL_VERSION = '2024-11-05';
export const INIT_TIMEOUT_MS = 5_000;
export const LIST_TIMEOUT_MS = 5_000;
export const CALL_TIMEOUT_MS = 40_000;
/** 请求体上限：InkCop 单请求 16 MiB。 */
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
/** 响应体上限：防止本机服务异常返回超大响应占满内存（16 MiB）。 */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** 错误摘要最多取 200 字（已脱敏、压成单行）。 */
export const MAX_ERROR_EXCERPT_CHARS = 200;

/**
 * 按字节上限流式读取响应体；超过上限即取消读取并标记 `truncated`。
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
async function readBodyLimited(response, maxBytes) {
  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { text: Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8'), truncated: true };
    }
    return { text, truncated: false };
  }
  const reader = response.body.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined || value.byteLength === 0) continue;
    if (total + value.byteLength > maxBytes) {
      const remain = maxBytes - total;
      if (remain > 0) chunks.push(Buffer.from(value.subarray(0, remain)));
      await reader.cancel().catch(() => {});
      return { text: Buffer.concat(chunks).toString('utf8'), truncated: true };
    }
    chunks.push(Buffer.from(value));
    total += value.byteLength;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated: false };
}

/** @param {unknown} error */
function networkErrorText(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = /** @type {{ cause?: unknown }} */ (error).cause;
  if (cause instanceof Error && typeof cause.code === 'string') return cause.code;
  if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
    return cause.code;
  }
  return error.name || 'fetch failed';
}

export class InkcopClient {
  /**
   * @param {{
   *   endpoint: { url: string, origin: string, host: string, pathname: string },
   *   token: string,
   *   version: string,
   *   log?: (line: string) => void,
   * }} options
   */
  constructor(options) {
    this.endpoint = options.endpoint;
    this.token = options.token;
    this.version = options.version;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.secrets = [options.token];
    this.nextId = 1;
    this.initialized = false;
    this.initializing = null;
  }

  /**
   * 发一条 JSON-RPC 消息；返回 `{ result, error }`。
   * 通知（无 id）返回 null。
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ timeoutMs: number, signal?: AbortSignal | undefined, notification?: boolean }} options
   */
  async #post(method, params, options) {
    /** @type {Record<string, unknown>} */
    const payload = { jsonrpc: '2.0', method, params };
    const notification = options.notification === true;
    if (!notification) payload.id = this.nextId++;

    const bodyText = JSON.stringify(payload);
    if (Buffer.byteLength(bodyText, 'utf8') > MAX_REQUEST_BYTES) {
      throw new ToolError(
        'INKCOP_PAYLOAD_TOO_LARGE',
        '请求内容过大（超过 16 MiB）：InkCop 服务单次请求上限约 16 MiB，请缩小参数或拆成多次调用。',
      );
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    const externalSignal = options.signal;
    const onAbort = () => controller.abort();
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onAbort, { once: true });
    }

    const startedAt = Date.now();
    const timeoutError = (suffix) =>
      new ToolError(
        'INKCOP_TIMEOUT',
        `调用 InkCop 服务超时（等待超过 ${Math.round(options.timeoutMs / 1000)} 秒${suffix}）：请确认 InkCop 应用正在运行、对应服务已启动，并且没有弹出等待确认的对话框；然后再试一次。`,
      );
    try {
      let response;
      try {
        response = await fetch(this.endpoint.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: `Bearer ${this.token}`,
          },
          body: bodyText,
          // 不跟随重定向：任何 3xx 直接判错，避免把访问令牌转发到其它地址。
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw timeoutError('，尚未收到响应');
        if (externalSignal?.aborted) {
          throw new ToolError('CANCELLED', '调用已取消。');
        }
        this.log(
          `${method} 连接失败 (${Date.now() - startedAt}ms, ${networkErrorText(error)})`,
        );
        throw new ToolError(
          'INKCOP_UNREACHABLE',
          `无法连接 InkCop 服务（${this.endpoint.origin}）：请确认 InkCop 应用正在运行，并在 InkCop 设置的服务页确认该服务已启动、接口地址与端口填写正确（如 http://127.0.0.1:45600/mcp）。`,
        );
      }

      // 超时与取消要覆盖到响应体读完：清理定时器 / 移除 abort 监听放到最外层 finally。
      let responseText;
      let responseTruncated = false;
      try {
        const read = await readBodyLimited(response, MAX_RESPONSE_BYTES);
        responseText = read.text;
        responseTruncated = read.truncated;
      } catch {
        if (timedOut) throw timeoutError('');
        if (externalSignal?.aborted) {
          throw new ToolError('CANCELLED', '调用已取消。');
        }
        throw new ToolError(
          'INKCOP_UNREACHABLE',
          `读取 InkCop 服务响应失败（${this.endpoint.origin}）：连接可能已中断。请确认 InkCop 仍在运行后重试。`,
        );
      }

      const elapsed = Date.now() - startedAt;
      this.log(`${method} -> HTTP ${response.status} (${elapsed}ms)`);

      const safeBody = truncateText(
        redactSecrets(responseText.replace(/\s+/g, ' ').trim(), this.secrets),
        MAX_ERROR_EXCERPT_CHARS,
      );

      if (response.status >= 300 && response.status < 400) {
        throw new ToolError(
          'INKCOP_REDIRECT',
          `InkCop 服务返回了重定向（状态码 ${response.status}），本插件不会跟随重定向以防访问令牌泄露；请直接填写最终接口地址（如 http://127.0.0.1:45600/mcp）。`,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        throw this.#httpError(response.status, safeBody);
      }
      if (responseTruncated) {
        throw new ToolError(
          'INKCOP_RESPONSE_TOO_LARGE',
          `InkCop 服务返回的响应过大（超过 ${Math.round(MAX_RESPONSE_BYTES / (1024 * 1024))} MiB），已停止读取。请让用户在 InkCop 中缩小查询范围（如减少条数、缩短内容）后重试。${safeBody === '' ? '' : ` 响应摘要：${safeBody}`}`,
        );
      }
      if (notification) {
        if (responseText.trim() === '') return null;
        // 通知的响应体若能解析出错误，仍按错误上抛。
        try {
          const body = JSON.parse(responseText);
          if (isPlainObject(body) && isPlainObject(body.error)) {
            throw this.#rpcError(body.error);
          }
        } catch (error) {
          if (error instanceof ToolError) throw error;
        }
        return null;
      }
      if (responseText.trim() === '') {
        throw new ToolError(
          'INKCOP_PROTOCOL_ERROR',
          'InkCop 服务返回了空响应。请确认接口地址指向正在运行的 InkCop 服务（如 http://127.0.0.1:45600/mcp）。',
        );
      }
      let body;
      try {
        body = JSON.parse(responseText);
      } catch {
        throw new ToolError(
          'INKCOP_PROTOCOL_ERROR',
          'InkCop 服务返回了无法解析的内容（不是合法的 JSON）。请确认接口地址指向正在运行的 InkCop 服务。',
        );
      }
      if (!isPlainObject(body) || body.jsonrpc !== '2.0') {
        throw new ToolError(
          'INKCOP_PROTOCOL_ERROR',
          'InkCop 服务返回的响应格式无法识别。请确认接口地址指向正在运行的 InkCop 服务。',
        );
      }
      if (isPlainObject(body.error)) {
        return { error: body.error };
      }
      if (!('result' in body)) {
        throw new ToolError(
          'INKCOP_PROTOCOL_ERROR',
          'InkCop 服务的响应缺少结果字段。请确认接口地址指向正在运行的 InkCop 服务。',
        );
      }
      return { result: body.result };
    } finally {
      clearTimeout(timer);
      if (externalSignal !== undefined) externalSignal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * @param {number} status
   * @param {string} safeBody 已脱敏、截断的响应体摘要
   */
  #httpError(status, safeBody) {
    const extra = safeBody === '' ? '' : ` 服务返回：${safeBody}`;
    if (status === 401) {
      return new ToolError(
        'INKCOP_UNAUTHORIZED',
        `InkCop 服务拒绝了访问令牌（状态码 401）：请到 InkCop 设置的服务页检查该服务的访问令牌是否已被删除或重新生成，再到「扩展中心 → 已安装 → InkCop 连接 → 管理」更新连接条目的访问令牌。不要反复重试。${extra}`,
      );
    }
    if (status === 403) {
      return new ToolError(
        'INKCOP_FORBIDDEN',
        `InkCop 服务拒绝访问（状态码 403）：请确认该服务已开放你要使用的工具，且当前访问令牌属于该服务。${extra}`,
      );
    }
    if (status === 421) {
      return new ToolError(
        'INKCOP_BAD_HOST',
        `InkCop 服务拒绝了请求来源（状态码 421）：请确认连接条目的接口地址使用本机地址 127.0.0.1 与正确端口（如 http://127.0.0.1:45600/mcp）。${extra}`,
      );
    }
    if (status === 404) {
      return new ToolError(
        'INKCOP_NOT_FOUND',
        `InkCop 服务未找到该接口（状态码 404）：请确认接口地址是 http://127.0.0.1:<端口>/mcp，端口与 InkCop 设置的服务页一致。${extra}`,
      );
    }
    if (status === 405) {
      return new ToolError(
        'INKCOP_METHOD_NOT_ALLOWED',
        `InkCop 服务不接受当前请求方法（状态码 405）：请确认接口地址的路径是 /mcp，不要填写其它路径。${extra}`,
      );
    }
    if (status === 413) {
      return new ToolError(
        'INKCOP_PAYLOAD_TOO_LARGE',
        '请求内容过大（状态码 413）：InkCop 服务单次请求上限约 16 MiB，请缩小参数或拆成多次调用。',
      );
    }
    if (status === 400) {
      return new ToolError(
        'INKCOP_BAD_REQUEST',
        `InkCop 服务认为请求格式不合法（状态码 400）：请确认接口地址指向 InkCop 的服务。${extra}`,
      );
    }
    if (status >= 500) {
      return new ToolError(
        'INKCOP_SERVER_ERROR',
        `InkCop 服务内部错误（状态码 ${status}）：请稍后重试一次；持续失败请重启 InkCop 或查看其日志。${extra}`,
      );
    }
    return new ToolError(
      'INKCOP_HTTP_ERROR',
      `InkCop 服务返回异常状态（状态码 ${status}）。${extra}`,
    );
  }

  /**
   * @param {Record<string, unknown>} error
   */
  #rpcError(error) {
    const rawCode = error.code;
    const code = typeof rawCode === 'number' ? rawCode : 0;
    const rawMessage = typeof error.message === 'string' ? error.message : String(error.message ?? '');
    const message = truncateText(redactSecrets(rawMessage, this.secrets), 1000);
    if (code === -32000 && message === 'Request timeout') {
      return new ToolError(
        'INKCOP_TOOL_TIMEOUT',
        'InkCop 工具调用超时（服务端单次调用上限 30 秒，错误码 -32000 Request timeout）。请把操作拆成更小的步骤，或确认 InkCop 没有弹出等待处理的确认框后再试。',
      );
    }
    if (code === -32601) {
      return new ToolError(
        'INKCOP_METHOD_NOT_FOUND',
        `InkCop 服务不支持该操作（-32601）：请确认 InkCop 版本与服务地址正确。${message === '' ? '' : ` 服务返回：${message}`}`,
      );
    }
    if (code === -32602) {
      return new ToolError(
        'INKCOP_INVALID_PARAMS',
        `InkCop 服务认为请求参数不合法（-32602）：请核对工具参数后重试。${message === '' ? '' : ` 服务返回：${message}`}`,
      );
    }
    if (code === -32700) {
      return new ToolError(
        'INKCOP_PROTOCOL_ERROR',
        'InkCop 服务无法解析请求内容（-32700）。请确认接口地址指向 InkCop 的服务。',
      );
    }
    if (code === -32603) {
      return new ToolError(
        'INKCOP_INTERNAL',
        `InkCop 服务内部错误（-32603）：请稍后重试一次。${message === '' ? '' : ` 服务返回：${message}`}`,
      );
    }
    return new ToolError(
      'INKCOP_RPC_ERROR',
      `InkCop 服务返回错误（${code === 0 ? '未知错误' : code}）：${message === '' ? '无错误说明' : message}`,
    );
  }

  /**
   * 首次使用时才向上游 initialize + notifications/initialized。
   * @param {{ signal?: AbortSignal | undefined }} [options]
   */
  async initialize(options = {}) {
    if (this.initialized) return;
    if (this.initializing !== null) {
      await this.initializing;
      return;
    }
    const signal = options.signal;
    this.initializing = (async () => {
      const response = await this.#post(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'kepcup-mcp-inkcop', version: this.version },
        },
        { timeoutMs: INIT_TIMEOUT_MS, signal },
      );
      if (response.error !== undefined) throw this.#rpcError(response.error);
      if (!isPlainObject(response.result)) {
        throw new ToolError(
          'INKCOP_PROTOCOL_ERROR',
          'InkCop 服务的初始化响应格式无法识别。请确认接口地址指向正在运行的 InkCop 服务。',
        );
      }
      await this.#post(
        'notifications/initialized',
        {},
        { timeoutMs: INIT_TIMEOUT_MS, notification: true, signal },
      );
      this.initialized = true;
    })();
    try {
      await this.initializing;
    } catch (error) {
      this.initializing = null;
      throw error;
    }
    this.initializing = null;
  }

  /**
   * 现拉上游工具清单（不缓存超过本次调用，确保 InkCop 侧改了工具后立刻可见）。
   * @param {{ signal?: AbortSignal | undefined }} [options]
   */
  async listTools(options = {}) {
    await this.initialize({ signal: options.signal });
    const response = await this.#post(
      'tools/list',
      {},
      { timeoutMs: LIST_TIMEOUT_MS, signal: options.signal },
    );
    if (response.error !== undefined) throw this.#rpcError(response.error);
    const result = response.result;
    if (!isPlainObject(result) || !Array.isArray(result.tools)) {
      throw new ToolError(
        'INKCOP_PROTOCOL_ERROR',
        'InkCop 服务返回的工具列表格式无法识别。请确认该服务已正常启动。',
      );
    }
    return result.tools;
  }

  /**
   * 调上游工具；原样透传 content / isError，并统一脱敏。
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ signal?: AbortSignal | undefined }} [options]
   */
  async callTool(name, args, options = {}) {
    await this.initialize({ signal: options.signal });
    const response = await this.#post(
      'tools/call',
      { name, arguments: args },
      { timeoutMs: CALL_TIMEOUT_MS, signal: options.signal },
    );
    if (response.error !== undefined) {
      const decoded = this.#decodeToolErrorAsResult(response.error);
      if (decoded !== null) return sanitizeToolResult(decoded, this.secrets);
      throw this.#rpcError(response.error);
    }
    return this.#normalizeCallResult(response.result);
  }

  /**
   * InkCop 把 `isError:true` 的工具结果以 JSON-RPC error -32000 发出，message 是
   * `{content, isError}` 的 JSON 串（mcphttpserver.cpp:553）。识别并还原成工具结果。
   * @param {Record<string, unknown>} error
   */
  #decodeToolErrorAsResult(error) {
    if (error.code !== -32000 || typeof error.message !== 'string') return null;
    const message = error.message.trim();
    if (!message.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(message);
      if (isPlainObject(parsed) && Array.isArray(parsed.content)) {
        return { content: parsed.content, isError: true };
      }
    } catch {
      // 不是工具结果串，走通用错误映射。
    }
    return null;
  }

  /** @param {unknown} result */
  #normalizeCallResult(result) {
    if (isPlainObject(result) && Array.isArray(result.content)) {
      return sanitizeToolResult(
        { content: result.content, isError: result.isError === true },
        this.secrets,
      );
    }
    if (typeof result === 'string') {
      return {
        content: [{ type: 'text', text: redactSecrets(result, this.secrets) }],
        isError: false,
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: redactSecrets(JSON.stringify(result ?? null), this.secrets),
        },
      ],
      isError: isPlainObject(result) && result.isError === true,
    };
  }
}
