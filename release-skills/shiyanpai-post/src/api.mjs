/**
 * 实研派 App 公开 API 客户端（`https://app.shiypai.com/wechat`）+ 阿里云 OSS 直传。
 *
 * 鉴权：手机号 + 短信验证码换来的**成员 JWT**，请求头 `Authorization: <JWT 原文>`
 * （没有 `Bearer` 前缀）。JWT 由 CLI 自己保存（见 `credentials.mjs`），命令参数、命令行
 * 输出与日志都不回显它。
 *
 * 所有请求都由本机 Node 进程发出（Node fetch）。每次请求都受本地超时约束；
 * 取消（AbortSignal）后不会继续上传或提交，避免用户已经看到失败却仍然发出帖子。
 *
 * 投稿四种类型（contract 见实研派 `docs/api/app-api.md` §3.3.12，全部走 POST /post/submit；
 * 审核拒绝的帖子重提走 POST /post/resubmit/{id}，body 同 submit 但不带 draftId）：
 * - 图文组图（content_kind=image）：postType=1、publishSite=1、source=desktop-gallery，
 *   images 1–54 张，content 纯文本描述 ≤1000，cover 可选（默认 images[0]）；
 * - 视频（content_kind=video）：postType=2、publishSite=1、source=desktop-video，
 *   videoUrl + 宽高 + cover，content 正文描述纯文本 ≤1000（可空）；
 * - 写长文（content_kind=longform）：postType=1、publishSite=1、source=desktop-longform，
 *   正文排版成页面图（≤54 页，含封面）经渲染桥出 PNG 上传 OSS，content 存原文纯文本；
 * - 市集（content_kind=market）：publishSite=2、source=desktop-market，纯图（postType=1，images≥1）
 *   或带视频（postType=2，videoUrl 必填，images 为截帧可空），summary 简要说明 ≤100、
 *   content 详细说明 ≤1000 必填、demands 0/1 条；市集不带 collectionId。
 * 视频本机文件在取 OSS 签名前做文件头（ftyp / 非 MOV）与大小校验；平台无转码接口，
 * 非 MP4 直接报错并给出转码 / ffmpeg 安装指引；本机有 ffmpeg 时可截帧作为封面 fallback。
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CONTENT_KIND_IMAGE,
  CONTENT_KIND_LONGFORM,
  CONTENT_KIND_MARKET,
  CONTENT_KIND_VIDEO,
  DEFAULT_VIDEO_MAX_BYTES,
  IMAGE_MAX_BYTES,
  IMAGE_URL_MAX,
  MODE_GALLERY,
  MODE_LONGFORM,
  MODE_MARKET,
  MODE_VIDEO,
  GALLERY_PUBLISH_EXT_SOURCE,
  LONGFORM_PUBLISH_EXT_SOURCE,
  MARKET_PUBLISH_EXT_SOURCE,
  VIDEO_PUBLISH_EXT_SOURCE,
  POST_IMAGE,
  POST_VIDEO,
  SITE_HOME,
  SITE_MARKET,
  SUPPORTED_MP4_VIDEO_CODECS,
  ToolError,
  buildSubmitPayload,
  hasMeaningfulHtml,
  isPositiveInteger,
  isRemoteUrl,
  joinUrl,
  localPathFromSrc,
  normalizeAllowCopy,
  normalizeCategoryId,
  normalizeCollectionId,
  normalizeContentKind,
  normalizeDeclareOriginal,
  normalizeDemandAmount,
  normalizeDemands,
  normalizeDraftId,
  normalizeImagesInput,
  normalizeVideoMaxMb,
  parseMp4Info,
  redactSecrets,
  resolveContentKind,
  siteToPublishSite,
  sniffImageExtension,
  sniffVideoExtension,
  text,
  validatePostInput,
} from './lib.mjs';
import {
  LONGFORM_MAX_IMAGES,
  LONGFORM_PAGE_HEIGHT,
  LONGFORM_PAGE_WIDTH,
  LONGFORM_RENDER_SCALE,
  LONGFORM_SUMMARY_MAX,
  customCoverPageHtml,
  deriveLongformSummary,
  htmlToPlainText,
  layoutLongformDocument,
  longformTooLongError,
  serializeGalleryPublishExt,
  serializeLongformPublishExt,
  serializeMarketPublishExt,
  serializeVideoPublishExt,
} from './longform.mjs';
import {
  FFMPEG_INSTALL_HINTS,
  extractVideoFrame,
  transcodeCommand,
  videoFormatMessage,
} from './video.mjs';
import { markdownToHtml } from './markdown.mjs';
import { assertPublicRemoteUrl, readResponseLimited } from './remote-guard.mjs';
import { renderHtmlToPng } from './render.mjs';
import { sanitizeHtml } from './sanitize.mjs';

/** 正式环境；路径前缀 `/wechat` 是后端 framework-web 的 context-path。 */
export const DEFAULT_BASE_URL = 'https://app.shiypai.com/wechat';

const API_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
/** `/oss/info` 不返回 expire：按 10 分钟缓存签名，够传完一篇文的图片。 */
const OSS_INFO_TTL_MS = 10 * 60_000;
/** 后台配置（视频大小上限等）缓存 10 分钟。 */
const CONFIG_TTL_MS = 10 * 60_000;
/** 组图 / 页面图上传并发（并发 3 稳且快）。 */
const UPLOAD_CONCURRENCY = 3;
/**
 * 写长文整体耗时预算：渲染 + 上传 + 提交都在这个预算内完成，超预算在本地报
 * TIMEOUT（带已完成页数），避免上传半套页面图却没有帖子的状态。
 */
const LONGFORM_BUDGET_MS = 300_000;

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

/** 登录态失效的可操作提示（Agent 会把它转述给用户）。 */
function authError(detail) {
  return new ToolError(
    'AUTH',
    `实研派登录已失效${detail === '' ? '' : `（${detail}）`}。请重新运行 shiyanpai-post login（交互式，或 login --phone <手机号> + login --verify <验证码> 两段式）` +
      '登录后再试。',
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

/**
 * 保序并发 map：结果顺序与输入一致；任一失败取消后续并抛出第一个错误。
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} run
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, run) {
  /** @type {R[]} */
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await run(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()),
  );
  return results;
}

/** 东八区日期文本 `YYYY-MM-DD`（长文封面页脚用，与官方 dateText 一致）。 */
function todayInShanghai(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 3600_000);
  return shifted.toISOString().slice(0, 10);
}

/** 类别列表排版成一行可读文案（用于错误提示 / 工具输出）。 */
export function formatCategoryChoices(categories) {
  if (!Array.isArray(categories) || categories.length === 0) return '（当前站点暂无可选类别）';
  return categories.map((item) => `${item.name}（id=${item.id}）`).join('、');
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
  /** @type {string} */
  #bridgeFile;
  /** @type {{ accessid: string, policy: string, signature: string, dir: string, host: string, cdnDomain: string } | null} */
  #oss = null;
  /** @type {number} */
  #ossUntil = 0;
  /** @type {number | null} */
  #videoMaxMb = null;
  /** @type {number} */
  #videoMaxUntil = 0;

  /**
   * @param {{ token?: string, baseUrl?: string, fetchImpl?: typeof fetch, log?: (line: string) => void, bridgeFile?: string }} input
   */
  constructor(input) {
    this.#token = text(input.token);
    this.#baseUrl = (text(input.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#fetch = input.fetchImpl ?? globalThis.fetch;
    this.#log = input.log ?? (() => {});
    this.#bridgeFile = text(input.bridgeFile) || undefined;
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

  /** 脱敏：把当前 token 与类 JWT 字符串从错误文案里抹掉（不改变内容本身）。 */
  #redact(value) {
    return redactSecrets(value, this.#token === '' ? [] : [this.#token]);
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
        `无法连接实研派：${this.#redact(error instanceof Error ? error.message : String(error))}`,
      );
    } finally {
      guard.dispose();
    }

    if (response.status === 401 || response.status === 403)
      throw authError(this.#redact(`HTTP ${response.status}`));
    if (!response.ok) {
      throw new ToolError(
        'HTTP',
        `实研派接口返回 HTTP ${response.status}：${this.#redact(raw.slice(0, 300)) || '（空响应）'}`,
      );
    }
    const json = parseJson(raw);
    if (json === null) {
      throw new ToolError('BAD_RESPONSE', '实研派接口返回的不是可解析的 JSON。');
    }
    // 包络的 code 偶发是字符串（`"0"`）：两种形态都接受，但缺字段不能当成功。
    if (json.code === 0 || json.code === '0') return json.data;
    const message = this.#redact(text(json.msg) || '未知错误');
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

  // --- 账号 / 配置 / 类别 ------------------------------------------------------

  /** 当前登录用户：`GET /web/member/mine`（同时用于校验 token 是否仍有效）。 */
  async me(signal) {
    return this.#call('/web/member/mine', { signal });
  }

  /**
   * 内容发布配置（游客可读，不缓存）：`GET /post/content-config`
   * → `{ categoryMode: 'tag' | 'category', categoryRequired: boolean }`。
   * @param {AbortSignal} [signal]
   */
  async contentConfig(signal) {
    const data = await this.#call('/post/content-config', { auth: false, signal });
    return {
      categoryMode: text(data?.categoryMode) === 'category' ? 'category' : 'tag',
      categoryRequired: data?.categoryRequired === true || data?.categoryRequired === 'true',
    };
  }

  /**
   * 当前站点启用的类别（游客可读）：`GET /post/category/list?site=1|2`（后端已按 sort 倒序）。
   * @param {string} site
   * @param {AbortSignal} [signal]
   * @returns {Promise<Array<{ id: number, name: string, site: number, sort: number }>>}
   */
  async categories(site, signal) {
    const publishSite = siteToPublishSite(site);
    const data = await this.#call('/post/category/list', {
      query: { site: publishSite },
      auth: false,
      signal,
    });
    if (!Array.isArray(data)) return [];
    return data
      .map((item, index) => ({
        id: Number(item?.id),
        name: text(item?.name),
        site: Number(item?.site ?? publishSite),
        sort: Number.isFinite(Number(item?.sort)) ? Number(item?.sort) : index + 1,
      }))
      .filter((item) => Number.isSafeInteger(item.id) && item.id > 0 && item.name !== '');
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
   * @param {number} [maxBytesOverride] 视频上限（默认上限 bytes，读后台配置后由调用方传入）
   */
  async #uploadBytes(bytes, filename, kind, signal, maxBytesOverride) {
    throwIfAborted(signal);
    // 以真实文件头为准，不信任扩展名 / Content-Type：避免把改了扩展名的任意本机
    // 文件上传到公开图床，也避免声明类型与内容不一致被 OSS 拒绝。文件头与大小
    // 校验都在取 OSS 签名之前完成：被本地拒绝的文件不会触发任何网络请求。
    const ext = kind === 'video' ? sniffVideoExtension(bytes) : sniffImageExtension(bytes);
    if (ext === null) {
      throw new ToolError(
        kind === 'video' ? 'VIDEO_TYPE' : 'IMAGE_TYPE',
        kind === 'video'
          ? `文件内容不是 MP4：${filename || '未知'}。视频帖只支持 MP4（请先转码为 H.264 + AAC 的 MP4）。`
          : `文件内容不是支持的图片格式：${filename || '未知'}（支持 png / jpg / webp / gif / bmp / tiff）。`,
      );
    }
    const maxBytes =
      maxBytesOverride ?? (kind === 'video' ? DEFAULT_VIDEO_MAX_BYTES : IMAGE_MAX_BYTES);
    if (bytes.length > maxBytes) {
      throw new ToolError(
        kind === 'video' ? 'VIDEO_TOO_LARGE' : 'IMAGE_TOO_LARGE',
        kind === 'video'
          ? `视频超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限（后台配置 app_video_max_size_mb）。`
          : `图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限。`,
      );
    }
    const info = await this.ossInfo(signal);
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
        `文件上传失败：${this.#redact(error instanceof Error ? error.message : String(error))}`,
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
   * 封面 / 组图 / 页面图 / 需求图片：http(s) URL 原样提交（不下载，避免把本机内网地址变成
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
    return this.#uploadLocalFile(absolute, signal);
  }

  /**
   * 视频上传上限（MB）：`GET /mall/config/queryByKey?key=app_video_max_size_mb`。
   * 归一为 1–200 的整数；读取失败或非法值回退默认 200MB（本地兜底口径）。
   * 读取成功才缓存 10 分钟；失败（含 TIMEOUT / 网络错误，CANCELLED 直接重抛）不缓存，
   * 下次调用重新读，避免一次瞬时故障把 200MB 兜底锁死 10 分钟。
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>}
   */
  async videoMaxMb(signal) {
    const now = Date.now();
    if (this.#videoMaxMb !== null && this.#videoMaxUntil > now) return this.#videoMaxMb;
    let value = normalizeVideoMaxMb(null);
    try {
      const data = await this.#call('/mall/config/queryByKey', {
        query: { key: 'app_video_max_size_mb' },
        auth: false,
        signal,
      });
      // 接口是 JsonResult<String>，但 data 是 JSON number 时同样按数字解析。
      value = normalizeVideoMaxMb(typeof data === 'number' ? String(data) : text(data));
    } catch (error) {
      if (error instanceof ToolError && error.code === 'CANCELLED') throw error;
      this.#log(
        `video max size config failed, fallback ${value}MB: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return value;
    }
    this.#videoMaxMb = value;
    this.#videoMaxUntil = now + CONFIG_TTL_MS;
    return value;
  }

  /**
   * 校验并准备视频（不取 OSS 签名、不上传）：
   * - http(s) 地址原样提交（不下载、无法解析宽高，需调用方显式传 video_width/height）；
   * - 本机文件：先读文件头确认 MP4（ftyp 且 major brand 不是 QuickTime `qt  `），
   *   再读后台大小上限校验大小，读全文用纯 JS 解析 MP4（tkhd 宽高、stsd 编码）。
   *   非 MP4 / MOV 直接报 VIDEO_TYPE，给出转码命令与 ffmpeg 安装指引。
   * @param {string} source
   * @param {{ width?: number | null, height?: number | null }} [options] 显式宽高（传了以传入为准）
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ local: boolean, url: string, filePath?: string, bytes?: Buffer, width: number | null, height: number | null, codec: string }>}
   */
  async prepareVideo(source, options = {}, signal) {
    throwIfAborted(signal);
    const src = text(source);
    if (src === '') throw new ToolError('MISSING_VIDEO', '缺少视频地址。');
    const explicitWidth = isPositiveInteger(options.width) ? options.width : null;
    const explicitHeight = isPositiveInteger(options.height) ? options.height : null;
    if (isRemoteUrl(src)) {
      return {
        local: false,
        url: src,
        width: explicitWidth,
        height: explicitHeight,
        codec: '',
        codecs: [],
      };
    }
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
    const info = await stat(absolute).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new ToolError('VIDEO_PATH', `本机视频不存在或不是文件：${absolute}`);
    }
    // 1) 先只读文件头确认容器（不联网、不取 OSS 签名）：非 MP4 / MOV 直接报错给出指引。
    const handle = await open(absolute, 'r').catch(() => null);
    let head = Buffer.alloc(0);
    if (handle !== null) {
      try {
        const buffer = Buffer.alloc(64);
        const { bytesRead } = await handle.read(buffer, 0, 64, 0);
        head = buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    }
    if (head.length < 8 || head.subarray(4, 8).toString('latin1') !== 'ftyp') {
      const ebml = head.length >= 4 && head.subarray(0, 4).toString('hex') === '1a45dfa3';
      const detail = ebml
        ? '视频文件不是 MP4：检测到 EBML 容器（Matroska / WebM），平台只接受 MP4。'
        : '视频文件不是 MP4：文件头缺少 ftyp 标记（仅支持 MP4 封装）。';
      throw new ToolError(
        'VIDEO_TYPE',
        await videoFormatMessage({ input: absolute, detail, signal }),
      );
    }
    const brand = head.subarray(8, 12).toString('latin1');
    const firstBoxSize = head.readUInt32BE(0);
    if (brand === 'qt  ' || !(firstBoxSize === 1 || firstBoxSize >= 8)) {
      throw new ToolError(
        'VIDEO_TYPE',
        await videoFormatMessage({
          input: absolute,
          detail:
            brand === 'qt  '
              ? `视频文件是 QuickTime MOV 容器（major brand 'qt  '），平台只接受 MP4。`
              : '视频文件不是有效的 MP4（ftyp box 长度非法）。',
          signal,
        }),
      );
    }
    // 2) 大小上限：读后台配置 app_video_max_size_mb（默认 200MB，归一 1–200）。
    const maxMb = await this.videoMaxMb(signal);
    const maxBytes = maxMb * 1024 * 1024;
    if (info.size > maxBytes) {
      const sizeMb = (info.size / 1024 / 1024).toFixed(1);
      throw new ToolError(
        'VIDEO_TOO_LARGE',
        `视频大小 ${sizeMb}MB 超过当前上限 ${maxMb}MB（后台配置 app_video_max_size_mb；可在实研派后台调整）。`,
      );
    }
    throwIfAborted(signal);
    const bytes = await readFile(absolute);
    // 3) 完整解析 MP4：tkhd 宽高（16.16 定点）；编码 fourcc 仅记录（平台侧无转码接口，不据此拦截）。
    const parsed = parseMp4Info(bytes);
    if (!parsed.isMp4) {
      throw new ToolError(
        'VIDEO_TYPE',
        await videoFormatMessage({
          input: absolute,
          detail: '视频文件不是有效的 MP4（未解析到 ftyp / moov 结构）。',
          signal,
        }),
      );
    }
    return {
      local: true,
      url: '',
      filePath: absolute,
      bytes,
      width: explicitWidth ?? parsed.width,
      height: explicitHeight ?? parsed.height,
      codec: parsed.codecs[0] ?? '',
      codecs: parsed.codecs,
    };
  }

  /**
   * 上传已通过 prepareVideo 的本机视频字节（http(s) 地址直接返回原 URL）。
   * @param {{ local: boolean, url: string, filePath?: string, bytes?: Buffer }} asset
   * @param {AbortSignal} [signal]
   */
  async #uploadPreparedVideo(asset, signal) {
    if (!asset.local) return asset.url;
    const maxBytes = (await this.videoMaxMb(signal)) * 1024 * 1024;
    return this.#uploadBytes(
      asset.bytes ?? Buffer.alloc(0),
      path.basename(asset.filePath ?? 'video.mp4'),
      'video',
      signal,
      maxBytes,
    );
  }

  /**
   * 尝试用本机 ffmpeg 截帧并上传为图片（封面 fallback / 市集截帧）。
   * 不是本机文件、未安装 ffmpeg、超时或失败都返回 ok=false（调用方降级，不阻塞主流程）。
   * @param {{ local: boolean, filePath?: string } | null} asset
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ ok: true, url: string } | { ok: false, reason: string }>}
   */
  async captureVideoFrame(asset, signal) {
    throwIfAborted(signal);
    if (asset === null || !asset.local || asset.filePath === undefined) {
      return { ok: false, reason: 'remote' };
    }
    // 传调用 signal：取消时 SIGKILL ffmpeg 并很快返回，不会拖到 10 秒超时。
    const frame = await extractVideoFrame(asset.filePath, { signal });
    throwIfAborted(signal);
    if (!frame.ok) {
      this.#log(`video frame capture skipped: ${frame.reason}`);
      return { ok: false, reason: frame.reason };
    }
    throwIfAborted(signal);
    try {
      const url = await this.#uploadBytes(frame.png, 'video-frame.png', 'image', signal);
      return { ok: true, url };
    } catch (error) {
      if (signal?.aborted) throw error;
      this.#log(
        `video frame upload failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false, reason: 'upload-failed' };
    }
  }

  /**
   * 本机图片：stat 校验存在 / 是文件 / ≤20MB，再读字节交给 #uploadBytes。
   * @param {string} absolute
   * @param {AbortSignal} [signal]
   */
  async #uploadLocalFile(absolute, signal) {
    const info = await stat(absolute).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new ToolError('IMAGE_PATH', `本机图片不存在或不是文件：${absolute}`);
    }
    if (info.size > IMAGE_MAX_BYTES) {
      throw new ToolError(
        'IMAGE_TOO_LARGE',
        `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB 上限：${absolute}`,
      );
    }
    throwIfAborted(signal);
    const bytes = await readFile(absolute);
    return this.#uploadBytes(bytes, path.basename(absolute), 'image', signal);
  }

  /**
   * 自定义封面：把封面来源读成 data URI（只用于渲染自定义封面页，不外传）。
   * data: 原样；本机路径读文件；http(s) 下载（≤20MB，超时 20s）。
   * @param {string} source
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>}
   */
  async #coverDataUri(source, signal) {
    const src = text(source);
    if (/^data:/i.test(src)) return src;
    /** @type {Buffer} */
    let bytes;
    const absolute = isRemoteUrl(src)
      ? null
      : (localPathFromSrc(src) ?? (path.isAbsolute(src) ? src : null));
    if (absolute !== null) {
      // 本地文件先 stat 校验存在 / 是文件 / ≤20MB 再读，避免把整块大文件读进内存。
      const info = await stat(absolute).catch(() => null);
      if (info === null || !info.isFile()) {
        throw new ToolError('IMAGE_PATH', `本机封面图不存在或不是文件：${absolute}`);
      }
      if (info.size > IMAGE_MAX_BYTES) {
        throw new ToolError('IMAGE_TOO_LARGE', '封面图超过 20MB 上限。');
      }
      bytes = await readFile(absolute);
    } else if (isRemoteUrl(src)) {
      // 远程封面：拒绝回环 / 私网 / 链路本地（含 IPv4-mapped IPv6），禁止跟随重定向（防 SSRF）。
      await assertPublicRemoteUrl(src);
      const guard = withTimeout(signal, 20_000, '下载封面图超时。');
      try {
        const response = await this.#fetch(src, { signal: guard.signal, redirect: 'error' });
        if (!response.ok)
          throw new ToolError('COVER_URL', `下载封面图失败（HTTP ${response.status}）。`);
        // 先看 content-length，再流式读取累加计数；超 20MB 立即中止。
        bytes = await readResponseLimited(response, IMAGE_MAX_BYTES, '封面图超过 20MB 上限。');
      } catch (error) {
        if (error instanceof ToolError) throw error;
        if (guard.signal.aborted) {
          if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
          throw new ToolError('CANCELLED', '操作已取消。');
        }
        throw new ToolError(
          'COVER_URL',
          `下载封面图失败：${this.#redact(error instanceof Error ? error.message : String(error))}`,
        );
      } finally {
        guard.dispose();
      }
    } else {
      throw new ToolError('COVER_URL', `封面地址无效：${src}`);
    }
    if (bytes.length > IMAGE_MAX_BYTES) {
      throw new ToolError('IMAGE_TOO_LARGE', '封面图超过 20MB 上限。');
    }
    const ext = sniffImageExtension(bytes);
    if (ext === null) {
      throw new ToolError(
        'IMAGE_TYPE',
        `封面图不是支持的图片格式（png / jpg / webp / gif / bmp / tiff）。`,
      );
    }
    return `data:${mimeForExt(ext)};base64,${bytes.toString('base64')}`;
  }

  // --- 我的发布（审核状态） ----------------------------------------------------

  /**
   * 我的发布（带审核状态）：`GET /post/mine?pageNum=&pageSize=&postType=&publishSite=&auditResult=`。
   * 返回 `{ total, list }`；接口没有 id 过滤，结果按 `p.id DESC`（最新的在前）排序。
   * @param {{ pageNum: number, pageSize: number, postType?: number, publishSite?: number, auditResult?: number }} query
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ total: number, list: unknown[] }>}
   */
  async myPosts(query, signal) {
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

  // --- 投稿 --------------------------------------------------------------------

  /**
   * 解析并校验类别：按 content-config 判断是否必填，按站点类别列表校验 id。
   * @param {string} site
   * @param {number | null} categoryId
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ id: number, name: string } | null>}
   */
  async #resolveCategory(site, categoryId, signal) {
    const config = await this.contentConfig(signal).catch(() => ({
      categoryMode: 'tag',
      categoryRequired: false,
    }));
    if (categoryId === null) {
      if (config.categoryRequired) {
        const list = await this.categories(site, signal).catch(() => []);
        throw new ToolError(
          'CATEGORY_REQUIRED',
          `平台要求投稿必须选择类别：请用 --category-id 传入所属类别 id（${site}可用类别：${formatCategoryChoices(list)}）。可先运行 categories 命令查看。`,
        );
      }
      return null;
    }
    let list = [];
    try {
      list = await this.categories(site, signal);
    } catch (error) {
      // 类别列表拿不到时不阻断（后端提交时仍会校验）；但不要把网络错误吞掉成成功。
      if (
        error instanceof ToolError &&
        (error.code === 'AUTH' || error.code === 'CANCELLED' || error.code === 'TIMEOUT')
      ) {
        throw error;
      }
      this.#log(`category list failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (list.length > 0) {
      const hit = list.find((item) => item.id === categoryId);
      if (hit === undefined) {
        throw new ToolError(
          'CATEGORY_INVALID',
          `--category-id ${categoryId} 不是${site}的可用类别。${site}可用类别：${formatCategoryChoices(list)}。`,
        );
      }
      return { id: hit.id, name: hit.name };
    }
    return { id: categoryId, name: '' };
  }

  /**
   * 完整投稿：四种类型（image / video / longform / market），见文件头。
   * 发布者恒为当前登录用户，payload 里没有 `userId`。
   * @param {{
   *   contentKind?: unknown,
   *   postType?: unknown,
   *   site?: unknown,
   *   title?: unknown,
   *   summary?: unknown,
   *   contentMarkdown?: unknown,
   *   contentHtml?: unknown,
   *   images?: unknown,
   *   cover?: unknown,
   *   categoryId?: unknown,
   *   allowCopy?: unknown,
   *   declareOriginal?: unknown,
   *   video?: unknown,
   *   videoWidth?: unknown,
   *   videoHeight?: unknown,
   *   demands?: unknown,
   *   demandAmount?: unknown,
   *   collectionId?: unknown,
   *   draftId?: unknown,
   *   author?: string,
   * }} input
   * @param {AbortSignal} [signal]
   */
  async submit(input, signal) {
    return this.#submit(input, { resubmit: false, postId: null }, signal);
  }

  /**
   * 审核拒绝帖重提：`POST /post/resubmit/{id}`，body 同 submit、不带 draftId；
   * `collectionId` / `allowCopy` / `declareOriginal` 未显式传时不写（null 或缺失），
   * 后端均保留原帖原值。返回同一个 postId。
   * @param {number} postId
   * @param {Record<string, unknown>} input
   * @param {AbortSignal} [signal]
   */
  async resubmit(postId, input, signal) {
    return this.#submit(input, { resubmit: true, postId }, signal);
  }

  /**
   * @param {Record<string, unknown>} input
   * @param {{ resubmit: boolean, postId: number | null }} options
   * @param {AbortSignal} [signal]
   */
  async #submit(input, options, signal) {
    throwIfAborted(signal);
    const contentKindInput = normalizeContentKind(input.contentKind);
    const contentMarkdown = text(input.contentMarkdown);
    const contentHtmlInput = text(input.contentHtml);
    if (contentMarkdown !== '' && contentHtmlInput !== '') {
      throw new ToolError(
        'CONTENT_CONFLICT',
        '--content / --content-file 与 --content-html 只能二选一。',
      );
    }
    const rawImages = normalizeImagesInput(input.images);
    const categoryId = normalizeCategoryId(input.categoryId);
    const allowCopyExplicit =
      input.allowCopy !== undefined && input.allowCopy !== null && input.allowCopy !== '';
    const declareOriginalExplicit =
      input.declareOriginal !== undefined &&
      input.declareOriginal !== null &&
      input.declareOriginal !== '';
    const allowCopy = normalizeAllowCopy(input.allowCopy);
    const declareOriginal = normalizeDeclareOriginal(input.declareOriginal);
    // 重提（resubmit）：未显式传 allow_copy / declare_original 时不写这两个键 —— 后端对
    // allowCopy=null 保留原值、对 declareOriginal 只有 true 才声明（false 会清回未声明），
    // 因此未传就保持「不出现」，避免静默改写原帖（与 collectionId 未传不覆盖原值口径一致）。
    // 新建投稿（submit）保持默认：allowCopy=true、declareOriginal=false。
    const payloadAllowCopy = options.resubmit && !allowCopyExplicit ? undefined : allowCopy;
    const payloadDeclareOriginal =
      options.resubmit && !declareOriginalExplicit ? undefined : declareOriginal;
    const reportedAllowCopy = payloadAllowCopy === undefined ? null : payloadAllowCopy;
    const reportedDeclareOriginal =
      payloadDeclareOriginal === undefined ? null : payloadDeclareOriginal;
    const collectionId = normalizeCollectionId(input.collectionId);
    const demandAmount = normalizeDemandAmount(input.demandAmount);
    const demands = normalizeDemands(input.demands);
    if (demandAmount !== null && demands.length > 0) {
      throw new ToolError(
        'DEMAND_CONFLICT',
        '--demand-amount 与 --demands 只能二选一：市集金额可用 --demand-amount（自动用简要说明 / 封面生成一条需求），或用 --demands / --demands-file 传完整需求 JSON。',
      );
    }
    const draftId = normalizeDraftId(input.draftId) ?? undefined;
    if (options.resubmit && draftId !== undefined) {
      throw new ToolError('DRAFT_NOT_ALLOWED', '重新提交（resubmit）不支持 --draft-id。');
    }
    if (options.resubmit) {
      const id = Number(options.postId);
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new ToolError(
          'POST_ID_INVALID',
          `--post-id 必须是正整数，收到：${String(options.postId)}`,
        );
      }
    }

    const videoInput = text(input.video);
    const resolved = resolveContentKind({
      contentKind: contentKindInput,
      postType: input.postType,
      site: input.site,
      hasImages: rawImages.length > 0,
      videoUrl: videoInput,
    });
    if (demandAmount !== null && resolved.kind !== CONTENT_KIND_MARKET) {
      throw new ToolError(
        'DEMAND_AMOUNT_NOT_ALLOWED',
        '--demand-amount 只用于市集帖（content_kind=market，自动生成一条需求）；其他类型请用 --demands（最多 1 条）。',
      );
    }
    if (collectionId !== null && resolved.kind === CONTENT_KIND_MARKET) {
      throw new ToolError(
        'COLLECTION_NOT_ALLOWED',
        '市集帖不支持合集（--collection-id）；合集只适用于 image / video / longform。',
      );
    }
    const htmlForCheck =
      resolved.kind === CONTENT_KIND_LONGFORM && contentHtmlInput === ''
        ? markdownToHtml(contentMarkdown)
        : contentHtmlInput;

    // 先做不联网的字段校验，避免缺标题却先上传了封面。
    const fields = validatePostInput({
      contentKind: contentKindInput,
      postType: input.postType,
      site: input.site,
      title: input.title,
      summary: input.summary,
      contentHtml: htmlForCheck,
      contentText: contentMarkdown,
      hasImages: rawImages.length > 0,
      coverImg: text(input.cover),
      videoUrl: videoInput,
      videoWidth: input.videoWidth,
      videoHeight: input.videoHeight,
    });

    // 视频先在本机做容器 / 大小 / 宽高解析（非 MP4 直接给转码与安装指引，不联网、不取 OSS 签名）。
    const needsVideo =
      fields.kind === CONTENT_KIND_VIDEO ||
      (fields.kind === CONTENT_KIND_MARKET && fields.postType === POST_VIDEO);
    const videoAsset = needsVideo
      ? await this.prepareVideo(
          fields.videoUrl,
          { width: fields.videoWidth, height: fields.videoHeight },
          signal,
        )
      : null;

    const category = await this.#resolveCategory(fields.site, categoryId, signal);
    /** @type {string[]} */
    const warnings = [];
    if (videoAsset !== null) {
      const unsupported = (videoAsset.codecs ?? []).filter(
        (codec) => !SUPPORTED_MP4_VIDEO_CODECS.includes(codec),
      );
      if (unsupported.length > 0) {
        warnings.push(
          `视频编码 ${unsupported.join(' / ')} 不是平台标准的 H.264（avc1）；本次仍会尝试上传，若平台无法播放请先转码后重投：\n  ${transcodeCommand(fields.videoUrl)}`,
        );
      }
    }
    /** @type {string[]} */
    const uploadedImages = [];

    /**
     * 保序并发上传组图 / 页面图地址（地址长度也在这里校验）。
     * @param {string[]} sources
     */
    const uploadImagesList = (sources) =>
      mapWithConcurrency(sources, UPLOAD_CONCURRENCY, async (src) => {
        throwIfAborted(signal);
        const url = await this.uploadImage(src, signal);
        if (!isRemoteUrl(url)) throw new ToolError('IMAGE_PATH', `图片地址无效：${src}`);
        if (url.length > IMAGE_URL_MAX) {
          throw new ToolError(
            'IMAGES_INVALID',
            `上传后的图片地址超过 ${IMAGE_URL_MAX} 个字符（平台上限）。`,
          );
        }
        return url;
      });

    /** 上传 demands 里的需求图（数组已归一，最多 1 条）。 */
    const uploadDemands = async () => {
      const uploaded = [];
      for (const demand of demands) {
        throwIfAborted(signal);
        uploaded.push({
          ...demand,
          img: demand.img === '' ? '' : await this.uploadImage(demand.img, signal),
        });
      }
      return uploaded;
    };

    if (fields.kind === CONTENT_KIND_VIDEO) {
      /** @type {string} */
      let coverUrl;
      let coverSource = 'provided';
      if (fields.coverImg !== '') {
        coverUrl = await this.uploadImage(fields.coverImg, signal);
        if (!isRemoteUrl(coverUrl)) {
          throw new ToolError('COVER_URL', `封面地址无效：${fields.coverImg}`);
        }
      } else {
        const frame = await this.captureVideoFrame(videoAsset, signal);
        if (frame.ok) {
          coverUrl = frame.url;
          coverSource = 'video-frame';
        } else {
          const why =
            frame.reason === 'ffmpeg-missing'
              ? '本机未检测到 ffmpeg，未自动截帧'
              : `自动截帧失败（${frame.reason}）`;
          throw new ToolError(
            'MISSING_COVER',
            `视频帖缺少封面图：${why}。请传 --cover（封面图），或安装 ffmpeg 后重试自动截帧：\n` +
              FFMPEG_INSTALL_HINTS.map((hint) => `  - ${hint}`).join('\n'),
          );
        }
      }
      if (!videoAsset.width || !videoAsset.height) {
        throw new ToolError(
          'MISSING_VIDEO_SIZE',
          videoAsset.local
            ? '无法从视频文件解析出宽高（MP4 缺少有效的 tkhd 轨道宽高）：请显式传 --video-width / --video-height（正整数像素）。'
            : '远程视频地址无法自动读取宽高：请显式传 --video-width / --video-height（正整数像素）。',
        );
      }
      const videoUrl = await this.#uploadPreparedVideo(videoAsset, signal);
      if (!isRemoteUrl(videoUrl)) {
        throw new ToolError('VIDEO_URL', `视频地址无效：${fields.videoUrl}`);
      }
      const uploadedDemands = await uploadDemands();
      const publishExt = serializeVideoPublishExt({
        categoryId: category?.id ?? null,
        content: fields.contentText,
        summary: fields.summary,
        allowCopy: payloadAllowCopy,
        declareOriginal: payloadDeclareOriginal,
        coverUrl,
        videoWidth: videoAsset.width,
        videoHeight: videoAsset.height,
        collectionId,
      });
      throwIfAborted(signal);
      const payload = buildSubmitPayload({
        kind: fields.kind,
        postType: POST_VIDEO,
        site: fields.site,
        title: fields.title,
        summary: fields.summary,
        coverImg: coverUrl,
        content: fields.contentText,
        categoryId: category?.id ?? null,
        declareOriginal: payloadDeclareOriginal,
        allowCopy: payloadAllowCopy,
        videoUrl,
        videoWidth: videoAsset.width,
        videoHeight: videoAsset.height,
        publishExt,
        demands: uploadedDemands,
        collectionId,
        draftId: options.resubmit ? undefined : draftId,
      });
      const postId = await this.#submitPayload(payload, signal, options);
      return {
        postId,
        postType: POST_VIDEO,
        kind: fields.kind,
        mode: MODE_VIDEO,
        site: fields.site,
        publishSite: siteToPublishSite(fields.site),
        title: fields.title,
        summary: fields.summary,
        content: fields.contentText,
        images: [],
        imageCount: 0,
        coverUrl,
        coverSource,
        videoUrl,
        video: { width: videoAsset.width, height: videoAsset.height, codec: videoAsset.codec },
        category,
        allowCopy: reportedAllowCopy,
        declareOriginal: reportedDeclareOriginal,
        demands: uploadedDemands.length,
        collectionId,
        publishExtSource: VIDEO_PUBLISH_EXT_SOURCE,
        resubmitted: options.resubmit,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    if (fields.kind === CONTENT_KIND_IMAGE) {
      uploadedImages.push(...(await uploadImagesList(rawImages)));
      let coverUrl = '';
      if (fields.coverImg !== '') {
        coverUrl = await this.uploadImage(fields.coverImg, signal);
        if (!isRemoteUrl(coverUrl)) {
          throw new ToolError('COVER_URL', `封面地址无效：${fields.coverImg}`);
        }
      }
      const uploadedDemands = await uploadDemands();
      const publishExt = serializeGalleryPublishExt({
        categoryId: category?.id ?? null,
        declareOriginal: payloadDeclareOriginal,
        allowCopy: payloadAllowCopy,
        content: fields.contentText,
        summary: fields.summary,
        images: uploadedImages,
        collectionId,
      });
      throwIfAborted(signal);
      const finalCover = coverUrl === '' ? uploadedImages[0] : coverUrl;
      const payload = buildSubmitPayload({
        kind: fields.kind,
        postType: POST_IMAGE,
        site: fields.site,
        title: fields.title,
        summary: fields.summary,
        // 封面：coverImg 非空优先，为空回退 images[0]（官方客户端直接传 images[0]）。
        coverImg: finalCover,
        content: fields.contentText,
        images: uploadedImages,
        categoryId: category?.id ?? null,
        declareOriginal: payloadDeclareOriginal,
        allowCopy: payloadAllowCopy,
        publishExt,
        demands: uploadedDemands,
        collectionId,
        draftId: options.resubmit ? undefined : draftId,
      });
      const postId = await this.#submitPayload(payload, signal, options);
      return {
        postId,
        postType: POST_IMAGE,
        kind: fields.kind,
        mode: MODE_GALLERY,
        site: fields.site,
        publishSite: siteToPublishSite(fields.site),
        title: fields.title,
        summary: fields.summary,
        content: fields.contentText,
        images: uploadedImages,
        imageCount: uploadedImages.length,
        coverUrl: finalCover,
        videoUrl: '',
        category,
        allowCopy: reportedAllowCopy,
        declareOriginal: reportedDeclareOriginal,
        demands: uploadedDemands.length,
        collectionId,
        publishExtSource: GALLERY_PUBLISH_EXT_SOURCE,
        resubmitted: options.resubmit,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    if (fields.kind === CONTENT_KIND_MARKET) {
      const isVideoMarket = fields.postType === POST_VIDEO;
      uploadedImages.push(...(await uploadImagesList(rawImages)));
      let coverUrl = '';
      if (fields.coverImg !== '') {
        coverUrl = await this.uploadImage(fields.coverImg, signal);
        if (!isRemoteUrl(coverUrl)) {
          throw new ToolError('COVER_URL', `封面地址无效：${fields.coverImg}`);
        }
      } else if (uploadedImages.length > 0) {
        // 带视频市集帖 images 是截帧：封面回退首张截帧 / 首张图。
        coverUrl = uploadedImages[0];
      } else if (isVideoMarket) {
        const frame = await this.captureVideoFrame(videoAsset, signal);
        if (frame.ok) {
          uploadedImages.push(frame.url);
          coverUrl = frame.url;
        } else {
          warnings.push(
            `未自动截取视频封面（${
              frame.reason === 'ffmpeg-missing' ? '本机未安装 ffmpeg' : '截帧失败'
            }）：可传 --cover 或 --images（视频截帧）作为封面；安装 ffmpeg 后可自动截帧：${FFMPEG_INSTALL_HINTS.join('；')}`,
          );
        }
      }
      let videoUrl = '';
      let videoWidth = null;
      let videoHeight = null;
      if (isVideoMarket) {
        videoUrl = await this.#uploadPreparedVideo(videoAsset, signal);
        if (!isRemoteUrl(videoUrl)) {
          throw new ToolError('VIDEO_URL', `视频地址无效：${fields.videoUrl}`);
        }
        videoWidth = videoAsset.width;
        videoHeight = videoAsset.height;
      }
      let uploadedDemands;
      if (demandAmount !== null) {
        // 显式金额：与桌面端 buildMarketDemands 同形（名称 / 说明取简要说明，图片取封面）。
        uploadedDemands = [
          {
            name: fields.summary,
            description: fields.summary,
            amount: demandAmount,
            img: coverUrl,
            sort: 0,
          },
        ];
      } else {
        uploadedDemands = await uploadDemands();
      }
      const publishExt = serializeMarketPublishExt({
        categoryId: category?.id ?? null,
        declareOriginal: payloadDeclareOriginal,
        allowCopy: payloadAllowCopy,
        content: fields.contentText,
        summary: fields.summary,
        images: uploadedImages,
        demandAmount,
        videoUrl,
        videoWidth,
        videoHeight,
        coverUrl,
      });
      throwIfAborted(signal);
      const payload = buildSubmitPayload({
        kind: fields.kind,
        postType: fields.postType,
        site: SITE_MARKET,
        title: fields.title,
        summary: fields.summary,
        coverImg: coverUrl,
        content: fields.contentText,
        images: uploadedImages,
        categoryId: category?.id ?? null,
        declareOriginal: payloadDeclareOriginal,
        allowCopy: payloadAllowCopy,
        publishExt,
        videoUrl,
        videoWidth,
        videoHeight,
        demands: uploadedDemands,
        draftId: options.resubmit ? undefined : draftId,
      });
      const postId = await this.#submitPayload(payload, signal, options);
      return {
        postId,
        postType: fields.postType,
        kind: fields.kind,
        mode: MODE_MARKET,
        site: SITE_MARKET,
        publishSite: 2,
        title: fields.title,
        summary: fields.summary,
        content: fields.contentText,
        images: uploadedImages,
        imageCount: uploadedImages.length,
        coverUrl,
        videoUrl,
        video: isVideoMarket
          ? { width: videoWidth, height: videoHeight, codec: videoAsset?.codec ?? '' }
          : undefined,
        category,
        allowCopy: reportedAllowCopy,
        declareOriginal: reportedDeclareOriginal,
        demands: uploadedDemands.length,
        demandAmount,
        publishExtSource: MARKET_PUBLISH_EXT_SOURCE,
        resubmitted: options.resubmit,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    // 写长文：正文 → 页面图（封面 + 正文页），content 存原文纯文本。
    const sanitized = sanitizeHtml(fields.contentHtml);
    if (!hasMeaningfulHtml(sanitized)) {
      throw new ToolError('MISSING_CONTENT', '正文清洗后没有可发布的内容：请补充文字。');
    }
    if (/<img\b/i.test(sanitized)) {
      throw new ToolError(
        'LONG_FORM_IMAGE',
        '写长文（只给文字、没有 --images）时正文不支持插图：请把图片用 --images 发组图帖，或从正文移除图片。',
      );
    }
    const plainText = htmlToPlainText(sanitized);
    if (plainText === '') {
      throw new ToolError('MISSING_CONTENT', '正文没有可排版的文字内容。');
    }
    let summary = fields.summary;
    if (summary === '') summary = deriveLongformSummary(plainText);
    if (Array.from(summary).length > LONGFORM_SUMMARY_MAX) {
      throw new ToolError(
        'SUMMARY_TOO_LONG',
        `长文摘要最多 ${LONGFORM_SUMMARY_MAX} 个字符，当前 ${Array.from(summary).length}。`,
      );
    }
    const layout = layoutLongformDocument({
      title: fields.title,
      contentHtml: sanitized,
      summary,
      author: text(input.author),
      dateText: todayInShanghai(),
    });
    if (layout.totalPages > LONGFORM_MAX_IMAGES) {
      throw longformTooLongError(layout.totalPages, LONGFORM_MAX_IMAGES);
    }
    if (layout.overflowBlocks > 0) {
      throw new ToolError(
        'LONG_FORM_BLOCK_TOO_LARGE',
        '正文里有单个块（代码块 / 表格 / 列表 / 引用）超过一整页容量，即使缩小也放不下：请把它拆小或精简后再投。',
      );
    }
    let coverMode = 'template';
    /** @type {Record<string, unknown> | null} */
    let customCover = null;
    if (fields.coverImg !== '') {
      // 自定义封面：原图上传 OSS 存档，同时内联成 data URI 渲染成 3:4 封面页（第 1 张页面图）。
      const coverUrl = await this.uploadImage(fields.coverImg, signal);
      if (!isRemoteUrl(coverUrl)) {
        throw new ToolError('COVER_URL', `封面地址无效：${fields.coverImg}`);
      }
      const dataUri = await this.#coverDataUri(fields.coverImg, signal);
      layout.pages[0].html = customCoverPageHtml(dataUri);
      coverMode = 'custom';
      customCover = { url: coverUrl, crop: { ratio: '3:4', zoom: 1, offsetX: 0, offsetY: 0 } };
    }

    // 整体耗时预算：渲染（串行）+ 上传（并发 3）+ 提交共用一个 300s 预算，超预算在
    // 本地报 TIMEOUT 并带上已完成页数，避免被宿主 330s 调用上限直接掐断。
    let renderedPages = 0;
    let uploadedPages = 0;
    const totalPages = layout.pages.length;
    const budgetController = new AbortController();
    const forwardAbort = () => budgetController.abort(signal.reason);
    if (signal !== undefined) {
      if (signal.aborted) budgetController.abort(signal.reason);
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }
    const budgetTimer = setTimeout(
      () =>
        budgetController.abort(
          new ToolError(
            'TIMEOUT',
            `写长文超过 ${LONGFORM_BUDGET_MS / 1000} 秒预算：已渲染 ${renderedPages}/${totalPages} 页、已上传 ${uploadedPages}/${totalPages} 页。请精简正文或拆成多篇后重试（本次不会生成帖子）。`,
          ),
        ),
      LONGFORM_BUDGET_MS,
    );
    budgetTimer.unref?.();
    const longformSignal = budgetController.signal;

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'shiyanpai-longform-'));
    /** @type {string[]} */
    let pageUrls;
    try {
      /** @type {string[]} */
      const pageFiles = [];
      // 渲染仍逐页串行：桌面端渲染桥的并发渲染能力未经实测，保守串行避免互相抢占；
      // 逐页串行渲染配合 30s 单页超时，由上面的总预算兜底。
      for (const page of layout.pages) {
        throwIfAborted(longformSignal);
        const rendered = await renderHtmlToPng({
          html: page.html,
          width: LONGFORM_PAGE_WIDTH,
          height: LONGFORM_PAGE_HEIGHT,
          scale: LONGFORM_RENDER_SCALE,
          timeoutMs: 30_000,
          bridgeFile: this.#bridgeFile,
          signal: longformSignal,
        });
        for (const warning of rendered.warnings) this.#log(`page ${page.pageNumber}: ${warning}`);
        const file = path.join(tempDir, `page-${String(page.pageNumber).padStart(2, '0')}.png`);
        await writeFile(file, rendered.png);
        pageFiles.push(file);
        renderedPages += 1;
      }
      // 上传复用组图的保序并发（并发 3）；临时页面图在 finally 里整体清理。
      pageUrls = await mapWithConcurrency(pageFiles, UPLOAD_CONCURRENCY, async (file, index) => {
        throwIfAborted(longformSignal);
        const url = await this.uploadImage(file, longformSignal);
        if (!isRemoteUrl(url)) {
          throw new ToolError('IMAGE_PATH', `第 ${index + 1} 页页面图上传失败。`);
        }
        if (url.length > IMAGE_URL_MAX) {
          throw new ToolError(
            'IMAGES_INVALID',
            `上传后的页面图地址超过 ${IMAGE_URL_MAX} 个字符（平台上限）。`,
          );
        }
        uploadedPages += 1;
        return url;
      });
    } finally {
      clearTimeout(budgetTimer);
      if (signal !== undefined) signal.removeEventListener('abort', forwardAbort);
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    const uploadedDemands = [];
    for (const demand of demands) {
      throwIfAborted(signal);
      uploadedDemands.push({
        ...demand,
        img: demand.img === '' ? '' : await this.uploadImage(demand.img, signal),
      });
    }
    const publishExt = serializeLongformPublishExt({
      categoryId: category?.id ?? null,
      declareOriginal: payloadDeclareOriginal,
      allowCopy: payloadAllowCopy,
      summary,
      rawText: sanitized,
      coverMode: /** @type {'template' | 'custom'} */ (coverMode),
      customCover: /** @type {any} */ (customCover),
      collectionId,
    });
    throwIfAborted(signal);
    const payload = buildSubmitPayload({
      kind: fields.kind,
      postType: POST_IMAGE,
      site: SITE_HOME,
      title: fields.title,
      summary,
      coverImg: pageUrls[0],
      content: plainText,
      images: pageUrls,
      categoryId: category?.id ?? null,
      declareOriginal: payloadDeclareOriginal,
      allowCopy: payloadAllowCopy,
      publishExt,
      demands: uploadedDemands,
      collectionId,
      draftId: options.resubmit ? undefined : draftId,
    });
    const postId = await this.#submitPayload(payload, signal, options);
    return {
      postId,
      postType: POST_IMAGE,
      kind: fields.kind,
      mode: MODE_LONGFORM,
      site: SITE_HOME,
      publishSite: siteToPublishSite(SITE_HOME),
      title: fields.title,
      summary,
      content: plainText,
      images: pageUrls,
      imageCount: pageUrls.length,
      coverUrl: pageUrls[0],
      videoUrl: '',
      category,
      allowCopy: reportedAllowCopy,
      declareOriginal: reportedDeclareOriginal,
      demands: uploadedDemands.length,
      collectionId,
      publishExtSource: LONGFORM_PUBLISH_EXT_SOURCE,
      resubmitted: options.resubmit,
      pages: { total: layout.totalPages, cover: 1, content: layout.contentPages },
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /**
   * @param {Record<string, unknown>} payload
   * @param {AbortSignal} [signal]
   * @param {{ resubmit?: boolean, postId?: number | null }} [options]
   */
  async #submitPayload(payload, signal, options = {}) {
    throwIfAborted(signal);
    const pathname = options.resubmit ? `/post/resubmit/${options.postId}` : '/post/submit';
    const data = await this.#call(pathname, { method: 'POST', body: payload, signal });
    const postId = Number(data);
    return Number.isInteger(postId) && postId > 0 ? postId : null;
  }
}
