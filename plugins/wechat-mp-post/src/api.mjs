/**
 * 微信公众平台服务端接口客户端（官方 api.weixin.qq.com）。
 *
 * - 凭据：AppID / AppSecret（AppSecret 由宿主通过实例敏感字段注入环境变量）；
 * - token：优先用官方推荐的稳定版接口 POST /cgi-bin/stable_token，按 AppID 缓存到
 *   本机插件数据目录（见 session.mjs），过期前自动复用；遇 40001 / 40014 / 42001 /
 *   42007 等 token 失效错误时清缓存并强制刷新重试一次；
 * - 错误：把所有微信 errcode 转成可执行的用户指引（40164 IP 白名单、48001 权限等），
 *   消息里绝不出现 AppSecret / access_token。
 */
import { ToolError, describeWechatError, redactSecrets, text } from './lib.mjs';

export const DEFAULT_BASE_URL = 'https://api.weixin.qq.com';
const INVALID_TOKEN_CODES = new Set([40001, 40014, 42001, 42007]);

export class WechatApiError extends ToolError {
  /**
   * @param {number} errcode
   * @param {string} errmsg
   * @param {{ message: string, ip?: string, hint?: string }} friendly
   */
  constructor(errcode, errmsg, friendly) {
    super('WECHAT_API_ERROR', friendly.message);
    this.name = 'WechatApiError';
    this.errcode = Number(errcode);
    this.errmsg = errmsg;
    if (friendly.ip !== undefined) this.ip = friendly.ip;
    if (friendly.hint !== undefined) this.hint = friendly.hint;
  }
}

export class WechatApi {
  #appId;
  #appSecret;
  #baseUrl;
  #tokenStore;
  #fetch;
  #now;
  /** @type {{ accessToken: string, expiresAt: number } | null} */
  #memoryToken = null;
  #diskLoaded = false;
  #log;

  /**
   * @param {{
   *   appId: string,
   *   appSecret: string,
   *   baseUrl?: string,
   *   tokenStore: import('./session.mjs').TokenStore,
   *   fetchImpl?: typeof fetch,
   *   now?: () => number,
   *   log?: (line: string) => void,
   * }} input
   */
  constructor(input) {
    this.#appId = text(input.appId);
    this.#appSecret = text(input.appSecret);
    this.#baseUrl = (text(input.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#tokenStore = input.tokenStore;
    this.#fetch = input.fetchImpl ?? fetch;
    this.#now = input.now ?? (() => Date.now());
    this.#log = input.log ?? (() => {});
  }

  get baseUrl() {
    return this.#baseUrl;
  }

  /** 把任意消息里的 AppSecret / 已缓存 token 打码。 */
  redact(message) {
    return redactSecrets(message, [this.#appSecret, this.#memoryToken?.accessToken ?? '']);
  }

  /**
   * 只看缓存状态（不联网、不返回 token 明文）。
   * @returns {Promise<{ cached: boolean, expiresAt: number | null }>}
   */
  async peekToken() {
    await this.#loadDiskToken();
    if (this.#memoryToken === null) return { cached: false, expiresAt: null };
    const valid = this.#memoryToken.expiresAt > this.#now();
    return { cached: valid, expiresAt: this.#memoryToken.expiresAt };
  }

  async #loadDiskToken() {
    if (this.#diskLoaded) return;
    this.#diskLoaded = true;
    if (this.#appId === '') return;
    try {
      const saved = await this.#tokenStore.load(this.#appId);
      if (saved !== null && saved.expiresAt > this.#now()) {
        this.#memoryToken = { accessToken: saved.accessToken, expiresAt: saved.expiresAt };
      }
    } catch {
      // 缓存损坏按没有缓存处理。
    }
  }

  /**
   * 获取 access_token（稳定版接口）。普通模式在有效期内复用；forceRefresh 时强制刷新。
   * @param {{ forceRefresh?: boolean, signal?: AbortSignal }} [options]
   */
  async getToken(options = {}) {
    const forceRefresh = options.forceRefresh === true;
    const now = this.#now();
    if (!forceRefresh) {
      await this.#loadDiskToken();
      if (this.#memoryToken !== null && this.#memoryToken.expiresAt > now) {
        return this.#memoryToken;
      }
    }
    const body = {
      grant_type: 'client_credential',
      appid: this.#appId,
      secret: this.#appSecret,
    };
    if (forceRefresh) body.force_refresh = true;
    let payload;
    try {
      payload = await this.#requestJson('/cgi-bin/stable_token', {
        method: 'POST',
        json: body,
        token: null,
        signal: options.signal,
      });
    } catch (error) {
      // 获取 token 阶段的错误不携带 token，但消息仍需保证不含 AppSecret。
      if (error instanceof Error) error.message = this.redact(error.message);
      throw error;
    }
    if (payload?.__error === true) {
      throw this.#apiError(payload.errcode, payload.errmsg);
    }
    const accessToken = text(payload?.access_token);
    if (accessToken === '') {
      throw new ToolError('TOKEN_MISSING', '微信稳定版 token 接口没有返回 access_token，请稍后重试。');
    }
    const expiresInRaw = Number(payload?.expires_in);
    const expiresIn = Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 7200;
    // 提前一点过期（最多 300s、不超过有效期的 1/4），避免临界点请求失败。
    const skew = Math.min(300, Math.floor(Math.max(60, expiresIn) / 4));
    const expiresAt = now + Math.max(60, expiresIn - skew) * 1000;
    this.#memoryToken = { accessToken, expiresAt };
    this.#diskLoaded = true;
    try {
      await this.#tokenStore.save(this.#appId, { accessToken, expiresAt });
    } catch (error) {
      this.#log(`token cache save failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.#memoryToken;
  }

  /** 保留给主流程：错误信息里确保没有凭据。 */
  #apiError(errcode, errmsg) {
    const friendly = describeWechatError(errcode, errmsg);
    const message = this.redact(friendly.message);
    return new WechatApiError(errcode, errmsg, { ...friendly, message });
  }

  /**
   * 带 token 的请求；token 失效时强制刷新并重试一次。
   * @param {string} path
   * @param {{ method?: string, json?: unknown, form?: FormData, query?: Record<string, string>, signal?: AbortSignal }} options
   */
  async #call(path, options) {
    let token = (await this.getToken({ signal: options.signal })).accessToken;
    let outcome = await this.#requestJson(path, { ...options, token });
    if (outcome?.__error !== true) return outcome;

    const errcode = outcome.errcode;
    if (INVALID_TOKEN_CODES.has(errcode)) {
      this.#memoryToken = null;
      try {
        await this.#tokenStore.clear(this.#appId);
      } catch {
        // 清缓存失败不影响刷新。
      }
      const fresh = await this.getToken({ forceRefresh: true, signal: options.signal });
      token = fresh.accessToken;
      outcome = await this.#requestJson(path, { ...options, token });
      if (outcome?.__error === true) throw this.#apiError(outcome.errcode, outcome.errmsg);
      return outcome;
    }
    throw this.#apiError(errcode, outcome.errmsg);
  }

  /**
   * 发出一次 HTTP 请求并解析 JSON；微信错误返回 { __error: true, errcode, errmsg }。
   * 网络 / 解析错误直接抛出（消息不包含 URL 与凭据）。
   * @param {string} path
   * @param {{ method?: string, json?: unknown, form?: FormData, query?: Record<string, string>, token: string | null, signal?: AbortSignal }} options
   */
  async #requestJson(path, options) {
    const url = new URL(`${this.#baseUrl}${path}`);
    if (options.token !== null && options.token !== undefined) {
      url.searchParams.set('access_token', options.token);
    }
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }
    const headers = {};
    /** @type {RequestInit} */
    const init = {
      method: options.method ?? 'POST',
      signal: options.signal,
    };
    if (options.form !== undefined) {
      init.body = options.form;
    } else if (options.json !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(options.json);
    }
    init.headers = headers;

    let response;
    try {
      response = await this.#fetch(url, init);
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || options.signal?.aborted)) {
        throw new ToolError('CANCELLED', '请求已取消。');
      }
      const causeCode =
        error && typeof error === 'object' && 'cause' in error && error.cause && typeof error.cause === 'object' && 'code' in error.cause
          ? String(error.cause.code)
          : '';
      throw new ToolError(
        'NETWORK',
        `无法连接微信接口（${causeCode || (error instanceof Error ? error.message : '网络错误')}）。请检查本机网络 / 代理设置后重试。`,
      );
    }

    let bodyText;
    try {
      bodyText = await response.text();
    } catch {
      throw new ToolError('WECHAT_BAD_RESPONSE', `读取微信接口响应失败（HTTP ${response.status}）。`);
    }
    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      throw new ToolError(
        'WECHAT_BAD_RESPONSE',
        `微信接口返回了无法解析的响应（HTTP ${response.status}）。`,
      );
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ToolError('WECHAT_BAD_RESPONSE', '微信接口响应结构异常。');
    }
    if (typeof payload.errcode === 'number' && payload.errcode !== 0) {
      return {
        __error: true,
        errcode: payload.errcode,
        errmsg: text(payload.errmsg),
      };
    }
    if (!response.ok) {
      throw new ToolError('WECHAT_HTTP_ERROR', `微信接口返回 HTTP ${response.status}。`);
    }
    return payload;
  }

  // --- 基础接口 ------------------------------------------------------------------

  /** 获取草稿总数（GET /cgi-bin/draft/count），也用于连通性检查。 */
  async draftCount(signal) {
    return this.#call('/cgi-bin/draft/count', { method: 'GET', signal });
  }

  // --- 图片 / 素材 ----------------------------------------------------------------

  /** 上传正文内图片（media/uploadimg），返回 { url }。 */
  async uploadContentImage(image, signal) {
    const form = new FormData();
    form.append('media', new Blob([image.buffer], { type: image.mime }), image.filename);
    return this.#call('/cgi-bin/media/uploadimg', { method: 'POST', form, signal });
  }

  /** 上传封面永久素材（material/add_material?type=image），返回 { media_id, url }。 */
  async uploadCoverImage(image, signal) {
    const form = new FormData();
    form.append('media', new Blob([image.buffer], { type: image.mime }), image.filename);
    return this.#call('/cgi-bin/material/add_material', {
      method: 'POST',
      form,
      query: { type: 'image' },
      signal,
    });
  }

  // --- 草稿箱 --------------------------------------------------------------------

  /** 新增草稿（draft/add）。article 为单篇图文对象。 */
  async addDraft(article, signal) {
    return this.#call('/cgi-bin/draft/add', {
      method: 'POST',
      json: { articles: [article] },
      signal,
    });
  }

  /** 获取草稿详情（draft/get）。 */
  async getDraft(mediaId, signal) {
    return this.#call('/cgi-bin/draft/get', {
      method: 'POST',
      json: { media_id: mediaId },
      signal,
    });
  }

  /** 更新草稿（draft/update，articles 为单个对象）。 */
  async updateDraft(mediaId, index, article, signal) {
    return this.#call('/cgi-bin/draft/update', {
      method: 'POST',
      json: { media_id: mediaId, index, articles: article },
      signal,
    });
  }

  /** 删除草稿（draft/delete）。 */
  async deleteDraft(mediaId, signal) {
    return this.#call('/cgi-bin/draft/delete', {
      method: 'POST',
      json: { media_id: mediaId },
      signal,
    });
  }

  /** 草稿列表（draft/batchget）。 */
  async batchGetDrafts(input, signal) {
    const body = {
      offset: input.offset,
      count: input.count,
      no_content: input.noContent ? 1 : 0,
    };
    return this.#call('/cgi-bin/draft/batchget', { method: 'POST', json: body, signal });
  }

  // --- 发布 ----------------------------------------------------------------------

  /** 发布草稿（freepublish/submit），只提交发布任务。 */
  async submitPublish(mediaId, signal) {
    return this.#call('/cgi-bin/freepublish/submit', {
      method: 'POST',
      json: { media_id: mediaId },
      signal,
    });
  }

  /** 查询发布状态（freepublish/get）。 */
  async getPublishStatus(publishId, signal) {
    return this.#call('/cgi-bin/freepublish/get', {
      method: 'POST',
      json: { publish_id: publishId },
      signal,
    });
  }

  /** 已发布消息列表（freepublish/batchget）。 */
  async batchGetPublished(input, signal) {
    const body = {
      offset: input.offset,
      count: input.count,
      no_content: input.noContent ? 1 : 0,
    };
    return this.#call('/cgi-bin/freepublish/batchget', { method: 'POST', json: body, signal });
  }
}
