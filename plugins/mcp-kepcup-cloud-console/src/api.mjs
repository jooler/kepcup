/**
 * KepCup Cloud Console 插件的 HTTP 调用层。
 *
 * - 认证只用 `Authorization: Bearer <API Key>`（不发 Cookie、不发 X-CSRF-Token）；
 * - 写操作（POST / PUT / PATCH / DELETE）自动携带本次请求唯一的 `Idempotency-Key`；
 * - 429 RATE_LIMITED 按 `Retry-After` 自动退避重试（次数与等待上限见 config.mjs）；
 * - 不跟随重定向（避免把 API Key 转发到其它地址）；
 * - 任何错误消息与工具输出都经过脱敏，绝不回显 API Key。
 */
import {
  ApiError,
  ToolError,
  assertApiKeyScope,
  buildPath,
  buildQuery,
  describeApiError,
  generateIdempotencyKey,
  isRecord,
  normalizeIdempotencyKey,
  parseRetryAfter,
  redactSecrets,
  text,
  truncateText,
  validateBody,
} from './lib.mjs';

/** @param {unknown} error */
function networkErrorText(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (isRecord(cause) && typeof cause.code === 'string') return `${error.message}（${cause.code}）`;
  if (cause instanceof Error && cause.message) return `${error.message}：${cause.message}`;
  return error.message || error.name;
}

/** @param {number} ms @param {AbortSignal | undefined} signal */
function sleep(ms, signal) {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(new ToolError('ABORTED', '请求已取消。'));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ToolError('ABORTED', '请求已取消。'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(new ToolError('ABORTED', '请求已取消。'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class CloudApi {
  /**
   * @param {{
   *   scope: string,
   *   pluginLabel: string,
   *   baseUrl: string,
   *   apiKey: string,
   *   keyManageHint: string,
   *   expectedKeyPrefix: string,
   *   otherKeyPrefix: string,
   *   otherScopeLabel: string,
   *   otherPluginLabel: string,
   *   scopeLabel: string,
   *   serverName: string,
   *   serverVersion: string,
   *   schemas: Record<string, any>,
   *   timeoutMs: number,
   *   maxRateLimitRetries: number,
   *   maxRateLimitWaitMs: number,
   *   log?: (line: string) => void,
   *   fetchImpl?: typeof fetch,
   * }} options
   */
  constructor(options) {
    this.scope = options.scope;
    this.pluginLabel = options.pluginLabel;
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.keyManageHint = options.keyManageHint;
    this.expectedKeyPrefix = options.expectedKeyPrefix;
    this.otherKeyPrefix = options.otherKeyPrefix;
    this.otherScopeLabel = options.otherScopeLabel;
    this.otherPluginLabel = options.otherPluginLabel;
    this.scopeLabel = options.scopeLabel;
    this.serverName = options.serverName;
    this.serverVersion = options.serverVersion;
    this.schemas = options.schemas;
    this.timeoutMs = options.timeoutMs;
    this.maxRateLimitRetries = options.maxRateLimitRetries;
    this.maxRateLimitWaitMs = options.maxRateLimitWaitMs;
    this.log = options.log ?? (() => {});
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.secrets = this.apiKey === '' ? [] : [this.apiKey, encodeURIComponent(this.apiKey)];
  }

  /** @param {unknown} value */
  redact(value) {
    return redactSecrets(value, this.secrets);
  }

  /** @param {any} endpoint */
  ensureEndpointScope(endpoint) {
    if (
      !endpoint ||
      typeof endpoint.path !== 'string' ||
      !endpoint.path.startsWith(`/api/${this.scope}/`)
    ) {
      throw new ToolError(
        'ENDPOINT_OUT_OF_SCOPE',
        `端点 ${endpoint?.id ?? '（未知）'} 不属于 /api/${this.scope}/，本插件不能调用它。`,
      );
    }
  }

  /**
   * @param {any} endpoint
   * @param {{ pathParams?: unknown, query?: unknown, body?: unknown, idempotencyKey?: unknown, signal?: AbortSignal }} [request]
   * @returns {Promise<{ status: number, data: unknown, idempotencyKey?: string }>}
   */
  async execute(endpoint, request = {}) {
    this.ensureEndpointScope(endpoint);
    if (this.apiKey === '') {
      throw new ToolError(
        'NOT_CONFIGURED',
        '这个账号还没有填写 API Key。请让用户打开「扩展中心 → 已安装 → KepCup Cloud Console → 管理」编辑该账号，填入 API Key 后再试。',
      );
    }
    assertApiKeyScope(this.apiKey, {
      expectedKeyPrefix: this.expectedKeyPrefix,
      otherKeyPrefix: this.otherKeyPrefix,
      otherScopeLabel: this.otherScopeLabel,
      otherPluginLabel: this.otherPluginLabel,
      keyManageHint: this.keyManageHint,
      pluginLabel: this.pluginLabel,
    });

    const path = buildPath(endpoint, request.pathParams);
    const query = buildQuery(endpoint, request.query);
    const body = validateBody(endpoint, request.body, this.schemas);
    const queryString = query.toString();
    const url = `${this.baseUrl}${path}${queryString === '' ? '' : `?${queryString}`}`;

    let idempotencyKey;
    if (endpoint.write === true) {
      const override = normalizeIdempotencyKey(request.idempotencyKey);
      idempotencyKey = override ?? generateIdempotencyKey(this.scope);
    }

    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      'User-Agent': `kepcup-plugin-${this.serverName}/${this.serverVersion}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;

    const init = {
      method: endpoint.method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    };

    let attempt = 0;
    for (;;) {
      const response = await this.fetchWithTimeout(url, init, request.signal);
      const rawText = await response.text();
      let payload;
      let parsed = true;
      if (rawText.trim() === '') {
        payload = undefined;
      } else {
        try {
          payload = JSON.parse(rawText);
        } catch {
          payload = undefined;
          parsed = false;
        }
      }
      this.log(`${endpoint.method} ${path} → HTTP ${response.status}（第 ${attempt + 1} 次）`);

      if (response.status >= 300 && response.status < 400) {
        throw new ApiError(
          `请求被重定向（HTTP ${response.status}）。为避免把 API Key 转发到其它地址，插件不会跟随重定向：请检查账号的「服务地址」是否为正确地址（例如 https://console.inkcop.com，不要填会跳转到其它域名的地址）。`,
          { status: response.status, code: 'REDIRECT_BLOCKED', payload },
        );
      }

      if (response.status === 429 && attempt < this.maxRateLimitRetries) {
        const waitMs = parseRetryAfter(response.headers.get('retry-after')) ?? 1000;
        if (waitMs > this.maxRateLimitWaitMs) {
          throw this.makeApiError(response.status, payload, rawText, parsed, endpoint, {
            retryNote: `服务端要求等待约 ${Math.ceil(waitMs / 1000)} 秒（Retry-After），超过自动退避上限 ${Math.max(1, Math.round(this.maxRateLimitWaitMs / 1000))} 秒，请稍后重试。`,
          });
        }
        attempt += 1;
        this.log(`429 限流，按 Retry-After 等待 ${waitMs}ms 后重试（第 ${attempt} 次）`);
        await sleep(waitMs, request.signal);
        continue;
      }

      if (response.status >= 200 && response.status < 300) {
        if (parsed) {
          return {
            status: response.status,
            data: payload === undefined ? null : payload,
            idempotencyKey,
          };
        }
        return { status: response.status, data: truncateText(rawText, 20000), idempotencyKey };
      }

      const retryNote =
        response.status === 429
          ? `已按 Retry-After 自动重试 ${this.maxRateLimitRetries} 次仍被限流，请稍后再试。`
          : undefined;
      throw this.makeApiError(response.status, payload, rawText, parsed, endpoint, { retryNote });
    }
  }

  /**
   * @param {number} status
   * @param {unknown} payload
   * @param {string} rawText
   * @param {boolean} parsed
   * @param {any} endpoint
   * @param {{ retryNote?: string }} [extra]
   */
  makeApiError(status, payload, rawText, parsed, endpoint, extra = {}) {
    const structured = isRecord(payload)
      ? payload
      : { message: truncateText(text(rawText).trim() || `（HTTP ${status}，无响应体）`, 400) };
    const code = parsed && isRecord(payload) && typeof payload.code === 'string' ? payload.code : '';
    const message = describeApiError(status, structured, {
      scope: this.scope,
      scopeLabel: this.scopeLabel,
      pluginLabel: this.pluginLabel,
      keyManageHint: this.keyManageHint,
      expectedKeyPrefix: this.expectedKeyPrefix,
      otherPluginLabel: this.otherPluginLabel,
      endpoint,
      retryNote: extra.retryNote,
    });
    return new ApiError(this.redact(message), { status, code, payload: structured });
  }

  /** @param {string} url @param {RequestInit} init @param {AbortSignal | undefined} signal */
  async fetchWithTimeout(url, init, signal) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = () => controller.abort();
    if (signal !== undefined) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal, redirect: 'manual' });
    } catch (error) {
      if (signal?.aborted) throw new ToolError('ABORTED', '请求已取消。');
      if (timedOut) {
        throw new ToolError(
          'TIMEOUT',
          `请求超时（${Math.round(this.timeoutMs / 1000)} 秒未响应）。服务可能繁忙或服务地址不可达；可稍后重试。`,
        );
      }
      throw new ToolError(
        'NETWORK_ERROR',
        this.redact(
          `无法连接服务地址：${networkErrorText(error)}。请检查账号的「服务地址」与网络后重试。`,
        ),
      );
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }
}
