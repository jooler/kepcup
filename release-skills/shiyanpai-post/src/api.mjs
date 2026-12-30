/**
 * 实研派 App 公开 API 客户端（`https://app.shiypai.com/wechat`）+ 阿里云 OSS 直传。
 *
 * 鉴权：手机号 + 短信验证码换来的**成员 JWT**，请求头 `Authorization: <JWT 原文>`
 * （没有 `Bearer` 前缀）。JWT 由 CLI 自己保存（见 `credentials.mjs`），命令参数、
 * 输出、错误信息与日志都不回显它。
 *
 * 所有请求都由本机 Node 进程发出（Node fetch）。每次请求都受本地超时约束；
 * 取消（AbortSignal）后不会继续上传或提交，避免用户已经看到失败却仍然发出帖子。
 */
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  CONTENT_MAX,
  IMAGE_MAX_BYTES,
  POST_VIDEO,
  ToolError,
  VIDEO_MAX_BYTES,
  buildSubmitPayload,
  extractImageSources,
  hasMeaningfulHtml,
  isRemoteUrl,
  joinUrl,
  localPathFromSrc,
  mapTags,
  normalizeDraftId,
  normalizeDemands,
  normalizePostType,
  normalizeSite,
  parseTagTokens,
  resolveImagePlaceholders,
  siteToPublishSite,
  siteToTagType,
  sniffImageExtension,
  sniffVideoExtension,
  text,
  redactSecrets,
  validatePostInput,
} from './lib.mjs';
import { markdownToHtml } from './markdown.mjs';
import { sanitizeHtml } from './sanitize.mjs';

/** 正式环境；路径前缀 `/wechat` 是后端 framework-web 的 context-path。 */
export const DEFAULT_BASE_URL = 'https://app.shiypai.com/wechat';

const API_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
/** `/oss/info` 不返回 expire：按 10 分钟缓存签名，够传完一篇文的图片。 */
const OSS_INFO_TTL_MS = 10 * 60_000;

/** 登录态相关的业务码：清 token、引导重新登录，而不是当成普通业务错误。 */
const AUTH_CODES = new Set([401, 403, 40003, 40005]);

/** @param {string} raw */
function parseJson(raw) {
  if (raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** @param {string} ext */
function mimeForExt(ext) {
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'tif' || ext === 'tiff') return 'image/tiff';
  if (ext === 'mp4') return 'video/mp4';
  return `image/${ext}`;
}

/** 登录态失效的可操作提示（Agent 会把 CLI 指引转述给用户）。 */
function authError(detail) {
  return new ToolError(
    'AUTH',
    `实研派登录已失效${detail === '' ? '' : `（${detail}）`}。请重新运行 shiyanpai-post login` +
      '（交互式，或 login --phone <手机号> + login --verify <验证码> 两段式）登录后再试。',
  );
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

export class ShiyanpaiApi {
  /** @type {string} */
  #token;
  /** @type {string} */
  #baseUrl;
  /** @type {typeof fetch} */
  #fetch;
  /** @type {(line: string) => void} */
  #log;
  /** @type {{ accessid: string, policy: string, signature: string, dir: string, host: string, cdnDomain: string } | null} */
  #oss = null;
  /** @type {number} */
  #ossUntil = 0;

  /**
   * @param {{ token?: string, baseUrl?: string, fetchImpl?: typeof fetch, log?: (line: string) => void }} input
   */
  constructor(input) {
    this.#token = text(input.token);
    this.#baseUrl = (text(input.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#fetch = input.fetchImpl ?? globalThis.fetch;
    this.#log = input.log ?? (() => {});
  }

  get hasToken() {
    return this.#token !== '';
  }

  /** 当前凭据（仅供 CLI 写入本地 credentials 文件；绝不放进命令输出 / 日志）。 */
  get token() {
    return this.#token;
  }

  /** @param {string} token */
  setToken(token) {
    this.#token = text(token);
    this.#oss = null;
    this.#ossUntil = 0;
  }

  /**
   * @param {string} pathname
   * @param {{ method?: string, query?: Record<string, string | number | undefined>, body?: unknown, auth?: boolean, signal?: AbortSignal }} [options]
   */
  async #call(pathname, options = {}) {
    throwIfAborted(options.signal);
    const authenticated = options.auth !== false;
    if (authenticated && !this.hasToken) {
      throw new ToolError(
        'AUTH_MISSING',
        '尚未登录实研派。请运行 shiyanpai-post login（交互式，或 login --phone <手机号> + login --verify <验证码> 两段式）登录后再试。',
      );
    }
    let url;
    try {
      url = new URL(`${this.#baseUrl}${pathname}`);
    } catch {
      throw new ToolError('CONFIG', `实研派接口地址无效：${this.#baseUrl}${pathname}`);
    }
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/json' };
    if (authenticated) headers.Authorization = this.#token;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    const guard = withTimeout(options.signal, API_TIMEOUT_MS, '实研派接口请求超时，请稍后重试。');
    let response;
    let raw;
    try {
      response = await this.#fetch(url, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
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
        `无法连接实研派：${redactSecrets(
          error instanceof Error ? error.message : String(error),
          this.#token === '' ? [] : [this.#token],
        )}`,
      );
    } finally {
      guard.dispose();
    }

    if (response.status === 401 || response.status === 403)
      throw authError(`HTTP ${response.status}`);
    const secrets = this.#token === '' ? [] : [this.#token];
    if (!response.ok) {
      throw new ToolError(
        'HTTP',
        `实研派接口返回 HTTP ${response.status}：${
          redactSecrets(raw.slice(0, 300), secrets) || '（空响应）'
        }`,
      );
    }
    const json = parseJson(raw);
    if (json === null) {
      throw new ToolError('BAD_RESPONSE', '实研派接口返回的不是可解析的 JSON。');
    }
    // 包络的 code 偶发是字符串（`"0"`）：两种形态都接受，但缺字段不能当成功。
    if (json.code === 0 || json.code === '0') return json.data;
    const message = redactSecrets(text(json.msg), secrets) || '未知错误';
    const code = Number(json.code);
    if (AUTH_CODES.has(code)) throw authError(`code ${code}：${message}`);
    throw new ToolError('PLATFORM', `实研派拒绝了请求（code ${String(json.code)}）：${message}`);
  }

  // --- 登录 ------------------------------------------------------------------

  /**
   * 发送登录短信验证码（公开接口）：`GET /api/sms/sendCode?mobile=&scene=MOBILE_LOGIN`。
   * 发送过于频繁时后端返回 `40000`。
   * @param {string} mobile
   * @param {AbortSignal} [signal]
   */
  async sendLoginCode(mobile, signal) {
    try {
      return await this.#call('/api/sms/sendCode', {
        query: { mobile, scene: 'MOBILE_LOGIN' },
        auth: false,
        signal,
      });
    } catch (error) {
      if (
        error instanceof ToolError &&
        error.code === 'PLATFORM' &&
        error.message.includes('code 40000')
      ) {
        throw new ToolError(
          'SMS_RATE_LIMIT',
          '验证码发送过于频繁：请等待 1 分钟后重试，或直接使用刚收到的验证码登录。',
        );
      }
      throw error;
    }
  }

  /**
   * 手机号 + 验证码换成员 JWT（公开接口）：`GET /auth/token?type=1`，`data` 是 JWT 字符串。
   * 验证码单次有效。
   * @param {string} mobile
   * @param {string} verificationCode
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>}
   */
  async loginWithCode(mobile, verificationCode, signal) {
    const data = await this.#call('/auth/token', {
      query: { mobile, verificationCode, type: 1 },
      auth: false,
      signal,
    });
    const token = text(data);
    if (token === '') {
      throw new ToolError('LOGIN_FAILED', '登录接口没有返回凭证，请重新发送验证码后再试。');
    }
    this.setToken(token);
    return token;
  }

  // --- 账号 / 标签 ------------------------------------------------------------

  /** 当前登录用户：`GET /web/member/mine`（同时用于校验 token 是否仍有效）。 */
  async me(signal) {
    return this.#call('/web/member/mine', { signal });
  }

  /**
   * 标签列表：`GET /tag/list?tagType=2`（首页）/ `3`（市集）。
   * @param {number} tagType
   * @param {AbortSignal} [signal]
   * @returns {Promise<unknown[]>}
   */
  async tags(tagType, signal) {
    const data = await this.#call('/tag/list', { query: { tagType }, signal });
    return Array.isArray(data) ? data : [];
  }

  /**
   * 我的投稿列表（含审核状态与驳回原因）：`GET /post/mine`。
   * 接口没有按 id 过滤的参数，只按提交时间倒序分页；字段见 `mapSubmissionRow`。
   * @param {{ pageNum?: number, pageSize?: number, postType?: number, publishSite?: number, auditResult?: number }} [query]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ total: number, list: unknown[] }>}
   */
  async myPosts(query = {}, signal) {
    const data = await this.#call('/post/mine', {
      query: {
        pageNum: query.pageNum,
        pageSize: query.pageSize,
        postType: query.postType,
        publishSite: query.publishSite,
        auditResult: query.auditResult,
      },
      signal,
    });
    const list = Array.isArray(data?.list) ? data.list : [];
    const total = Number(data?.total);
    return {
      total: Number.isFinite(total) && total >= 0 ? total : list.length,
      list,
    };
  }

  // --- OSS 上传 ----------------------------------------------------------------

  /** 取 OSS 直传签名；缓存 10 分钟，避免每张图都请求一次。 */
  async ossInfo(signal) {
    const now = Date.now();
    if (this.#oss !== null && this.#ossUntil > now) return this.#oss;
    const data = await this.#call('/api/oss/info', { signal });
    const info = {
      accessid: text(data?.accessid),
      policy: text(data?.policy),
      signature: text(data?.signature),
      dir: text(data?.dir),
      host: text(data?.host),
      cdnDomain: text(data?.cdnDomain) || text(data?.host),
    };
    if (info.accessid === '' || info.policy === '' || info.signature === '' || info.host === '') {
      throw new ToolError('OSS_INFO', '上传服务返回的签名信息不完整，暂时无法上传文件。');
    }
    this.#oss = info;
    this.#ossUntil = now + OSS_INFO_TTL_MS;
    return info;
  }

  /**
   * 上传一段字节到 OSS：multipart 字段与 App 实测一致（`name/signature/OSSAccessKeyId/
   * policy/key/success_action_status/file`）。
   * @param {Buffer} bytes
   * @param {string} filename
   * @param {'image' | 'video'} kind
   * @param {AbortSignal} [signal]
   */
  async #uploadBytes(bytes, filename, kind, signal) {
    throwIfAborted(signal);
    const info = await this.ossInfo(signal);
    // 以真实文件头为准，不信任扩展名 / Content-Type：避免把改了扩展名的任意本机
    // 文件上传到公开图床，也避免声明类型与内容不一致被 OSS 拒绝。
    const ext = kind === 'video' ? sniffVideoExtension(bytes) : sniffImageExtension(bytes);
    if (ext === null) {
      throw new ToolError(
        kind === 'video' ? 'VIDEO_TYPE' : 'IMAGE_TYPE',
        kind === 'video'
          ? `文件内容不是 MP4：${filename || '未知'}。视频帖只支持 MP4。`
          : `文件内容不是支持的图片格式：${filename || '未知'}（支持 png / jpg / webp / gif / bmp / tiff）。`,
      );
    }
    const maxBytes = kind === 'video' ? VIDEO_MAX_BYTES : IMAGE_MAX_BYTES;
    if (bytes.length > maxBytes) {
      throw new ToolError(
        kind === 'video' ? 'VIDEO_TOO_LARGE' : 'IMAGE_TOO_LARGE',
        `${kind === 'video' ? '视频' : '图片'}超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限。`,
      );
    }
    const dir = info.dir === '' ? '' : info.dir.endsWith('/') ? info.dir : `${info.dir}/`;
    const key = `${dir}${randomUUID()}.${ext}`;
    const mime = mimeForExt(ext);
    const form = new FormData();
    form.append('name', 'file');
    form.append('signature', info.signature);
    form.append('OSSAccessKeyId', info.accessid);
    form.append('policy', info.policy);
    form.append('key', key);
    form.append('success_action_status', '200');
    form.append('file', new Blob([bytes], { type: mime }), filename || `upload.${ext}`);

    const guard = withTimeout(signal, UPLOAD_TIMEOUT_MS, '文件上传超时，请稍后重试。');
    let response;
    try {
      response = await this.#fetch(info.host, { method: 'POST', body: form, signal: guard.signal });
    } catch (error) {
      this.#oss = null;
      this.#ossUntil = 0;
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      throw new ToolError(
        'UPLOAD',
        `文件上传失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      guard.dispose();
    }
    if (!response.ok) {
      // 签名可能已过期 / 被拒绝：丢掉缓存，下一次重新取 /api/oss/info。
      this.#oss = null;
      this.#ossUntil = 0;
      throw new ToolError('UPLOAD', `文件上传失败（HTTP ${response.status}）。`);
    }
    this.#log(`uploaded ${key} (${bytes.length} bytes)`);
    return joinUrl(info.cdnDomain || info.host, key);
  }

  /**
   * 封面 / 正文图片 / 需求图片：http(s) URL 原样提交（不下载，避免把本机内网地址变成
   * SSRF 通道）；data:image 与本机绝对路径才读取并上传到平台图床。
   * @param {string} source
   * @param {AbortSignal} [signal]
   */
  async uploadImage(source, signal) {
    throwIfAborted(signal);
    const src = text(source);
    if (src === '') throw new ToolError('MISSING_IMAGE', '缺少图片地址。');

    if (isRemoteUrl(src)) return src;

    if (/^data:/i.test(src)) {
      const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(src);
      if (match === null) throw new ToolError('IMAGE_DATA', '无法解析 data URI 图片。');
      const bytes =
        match[2] !== undefined
          ? Buffer.from(match[3] ?? '', 'base64')
          : Buffer.from(decodeURIComponent(match[3] ?? ''), 'utf8');
      return this.#uploadBytes(bytes, '', 'image', signal);
    }

    const absolute = localPathFromSrc(src) ?? (path.isAbsolute(src) ? src : null);
    if (absolute === null) {
      throw new ToolError(
        'IMAGE_PATH',
        `图片必须是 http(s) URL、data URI 或本机绝对路径；收到相对路径：${src}。请使用本机绝对路径。`,
      );
    }
    return this.#uploadLocalFile(absolute, 'image', signal);
  }

  /**
   * 视频：http(s) 地址原样提交；本机绝对路径读取后校验 MP4 文件头再上传。
   * 视频不支持 data URI（动辄几十 MB，命令参数里传不现实）。
   * @param {string} source
   * @param {AbortSignal} [signal]
   */
  async uploadVideo(source, signal) {
    throwIfAborted(signal);
    const src = text(source);
    if (src === '') throw new ToolError('MISSING_VIDEO', '缺少视频地址。');
    if (isRemoteUrl(src)) return src;
    if (/^data:/i.test(src)) {
      throw new ToolError(
        'VIDEO_PATH',
        '视频不支持 data URI：请传 http(s) 地址或本机 MP4 绝对路径。',
      );
    }
    const absolute = localPathFromSrc(src) ?? (path.isAbsolute(src) ? src : null);
    if (absolute === null) {
      throw new ToolError(
        'VIDEO_PATH',
        `视频必须是 http(s) 地址或本机绝对路径；收到相对路径：${src}。`,
      );
    }
    return this.#uploadLocalFile(absolute, 'video', signal);
  }

  /**
   * @param {string} absolute
   * @param {'image' | 'video'} kind
   * @param {AbortSignal} [signal]
   */
  async #uploadLocalFile(absolute, kind, signal) {
    const info = await stat(absolute).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new ToolError(
        kind === 'video' ? 'VIDEO_PATH' : 'IMAGE_PATH',
        `本机${kind === 'video' ? '视频' : '图片'}不存在或不是文件：${absolute}`,
      );
    }
    const maxBytes = kind === 'video' ? VIDEO_MAX_BYTES : IMAGE_MAX_BYTES;
    if (info.size > maxBytes) {
      throw new ToolError(
        kind === 'video' ? 'VIDEO_TOO_LARGE' : 'IMAGE_TOO_LARGE',
        `${kind === 'video' ? '视频' : '图片'}超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限：${absolute}`,
      );
    }
    throwIfAborted(signal);
    const bytes = await readFile(absolute);
    return this.#uploadBytes(bytes, path.basename(absolute), kind, signal);
  }

  // --- 投稿 --------------------------------------------------------------------

  /**
   * 完整投稿：Markdown/HTML 正文 → 清洗 → 上传图片/视频 → 解析标签 → `POST /post/submit`。
   * 发布者恒为当前登录用户，payload 里没有 `userId`。
   * @param {{
   *   postType: unknown,
   *   site: unknown,
   *   title: string,
   *   summary: string,
   *   contentMarkdown?: string,
   *   contentHtml?: string,
   *   cover?: string,
   *   tags?: unknown,
   *   video?: string,
   *   videoWidth?: unknown,
   *   videoHeight?: unknown,
   *   demands?: unknown,
   *   draftId?: unknown,
   * }} input
   * @param {AbortSignal} [signal]
   */
  async submit(input, signal) {
    throwIfAborted(signal);
    const postType = normalizePostType(input.postType);
    const site = normalizeSite(input.site);
    const demands = normalizeDemands(input.demands);
    if (demands.length > 0 && site !== '市集') {
      throw new ToolError(
        'DEMANDS_NOT_ALLOWED',
        '只有市集帖可以提交「需求」（demands）；首页帖请留空。',
      );
    }
    const contentMarkdown = text(input.contentMarkdown);
    const contentHtmlInput = text(input.contentHtml);
    if (contentMarkdown !== '' && contentHtmlInput !== '') {
      throw new ToolError('CONTENT_CONFLICT', 'content_markdown 与 content_html 只能传一个。');
    }
    const sourceHtml = contentMarkdown !== '' ? markdownToHtml(contentMarkdown) : contentHtmlInput;

    // 先做不联网的字段校验，避免缺标题却先上传了封面。
    const fields = validatePostInput({
      postType,
      title: input.title,
      summary: input.summary,
      contentHtml: sourceHtml,
      coverImg: text(input.cover),
      videoUrl: text(input.video),
      videoWidth: input.videoWidth,
      videoHeight: input.videoHeight,
    });

    // 先解析标签：标签错了不要产生任何 OSS 上传。
    const tagList = await this.tags(siteToTagType(site), signal);
    const tagResult = mapTags(tagList, parseTagTokens(input.tags));

    // 先换占位符再清洗：被白名单删掉的 <script>/<template> 里的图片不会先被上传。
    let cleanHtml = '';
    if (postType !== POST_VIDEO) {
      const prepared = extractImageSources(fields.contentHtml);
      const sanitized = sanitizeHtml(prepared.html);
      cleanHtml = await resolveImagePlaceholders(sanitized, prepared.sources, (src) => {
        throwIfAborted(signal);
        return this.uploadImage(src, signal);
      });
      // 上传/替换后正文变长或变空：提交前再校验一次。
      if (!hasMeaningfulHtml(cleanHtml)) {
        throw new ToolError('MISSING_CONTENT', '正文清洗后没有可发布的内容：请补充文字或图片。');
      }
      if (cleanHtml.length > CONTENT_MAX) {
        throw new ToolError('CONTENT_TOO_LONG', `正文过长（上限 ${CONTENT_MAX} 个字符）。`);
      }
    }

    const coverUrl = await this.uploadImage(fields.coverImg, signal);
    if (!isRemoteUrl(coverUrl)) {
      throw new ToolError('COVER_URL', `封面地址无效：${fields.coverImg}`);
    }

    let videoUrl = '';
    if (postType === POST_VIDEO) {
      videoUrl = await this.uploadVideo(fields.videoUrl, signal);
      if (!isRemoteUrl(videoUrl)) {
        throw new ToolError('VIDEO_URL', `视频地址无效：${fields.videoUrl}`);
      }
    }

    const uploadedDemands = [];
    for (const demand of demands) {
      throwIfAborted(signal);
      uploadedDemands.push({
        ...demand,
        img: demand.img === '' ? '' : await this.uploadImage(demand.img, signal),
      });
    }

    // 取消/超时后绝不把帖子发出去（宿主可能已向用户显示失败）。
    throwIfAborted(signal);
    const payload = buildSubmitPayload({
      postType,
      site,
      title: fields.title,
      summary: fields.summary,
      coverImg: coverUrl,
      content: cleanHtml,
      tagIds: tagResult.ids,
      videoUrl,
      videoWidth: fields.videoWidth,
      videoHeight: fields.videoHeight,
      demands: uploadedDemands,
      draftId: normalizeDraftId(input.draftId) ?? undefined,
    });
    const data = await this.#call('/post/submit', { method: 'POST', body: payload, signal });
    const postId = Number(data);
    return {
      postId: Number.isInteger(postId) && postId > 0 ? postId : null,
      postType,
      site,
      publishSite: siteToPublishSite(site),
      title: fields.title,
      summary: fields.summary,
      tags: tagResult.names,
      coverUrl,
      videoUrl: videoUrl === '' ? null : videoUrl,
      demands: uploadedDemands.length,
    };
  }
}
