/**
 * 实研派 App 公开 API 客户端（`https://app.shiypai.com/wechat`）+ 阿里云 OSS 直传。
 *
 * 鉴权：手机号 + 短信验证码换来的**成员 JWT**，请求头 `Authorization: <JWT 原文>`
 * （没有 `Bearer` 前缀）。JWT 由 CLI 自己保存（见 `credentials.mjs`），命令参数、
 * 输出、错误信息与日志都不回显它。
 *
 * 所有请求都由本机 Node 进程发出（Node fetch）。每次请求都受本地超时约束；
 * 取消（AbortSignal）后不会继续上传或提交，避免用户已经看到失败却仍然发出帖子。
 *
 * 投稿三种形态（契约见实研派 `docs/api/app-api.md` §3.3.12）：
 * - 视频：`post_type=视频` → videoUrl / 宽高 / cover；
 * - 组图：图文 + `images`（有序，≤54）→ `content` 纯文本描述（≤1000 字），`coverImg` 可选；
 * - 写长文：图文 + 只有文字（无 `images`）→ 正文排版成页面图（≤54 页，含封面）经渲染桥出 PNG、
 *   上传 OSS 作为 `images`，`content` 存原文纯文本，`publishExt.source='desktop-longform'`。
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import {
  IMAGE_MAX_BYTES,
  IMAGE_URL_MAX,
  MODE_GALLERY,
  MODE_LONGFORM,
  MODE_VIDEO,
  POST_IMAGE,
  SITE_HOME,
  SITE_MARKET,
  ToolError,
  VIDEO_MAX_BYTES,
  buildSubmitPayload,
  hasMeaningfulHtml,
  isRemoteUrl,
  joinUrl,
  localPathFromSrc,
  normalizeAllowCopy,
  normalizeCategoryId,
  normalizeDeclareOriginal,
  normalizeDemands,
  normalizeDraftId,
  normalizeImagesInput,
  normalizePostType,
  normalizeSite,
  redactSecrets,
  resolvePostMode,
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
} from './longform.mjs';
import { markdownToHtml } from './markdown.mjs';
import { renderHtmlToPng } from './render.mjs';
import { sanitizeHtml } from './sanitize.mjs';

/** 正式环境；路径前缀 `/wechat` 是后端 framework-web 的 context-path。 */
export const DEFAULT_BASE_URL = 'https://app.shiypai.com/wechat';

const API_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
/** `/oss/info` 不返回 expire：按 10 分钟缓存签名，够传完一篇文的图片。 */
const OSS_INFO_TTL_MS = 10 * 60_000;
/** 组图 / 页面图上传并发（MCP 工具 60s 超时：并发 3 稳且快）。 */
const UPLOAD_CONCURRENCY = 3;
/**
 * 写长文整体耗时预算：与插件端一致（300s），超预算在本地报 TIMEOUT 并带上已完成
 * 页数，避免渲染 / 上传耗时失控（CLI 端无宿主 330s 上限，但同样需要可预期地失败）。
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

/**
 * 远程封面下载前的 SSRF 防护：只允许解析到公网地址的 http(s) 主机。
 * 拒绝 loopback / 私网 / 链路本地 / CGNAT / 未指定地址（IPv4 与 IPv6）。
 * @param {string} address
 */
function isDisallowedAddress(address) {
  const normalized = address.trim().toLowerCase();
  if (isIP(normalized) === 4) {
    const [a, b] = normalized.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (isIP(normalized) === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
    if (mapped !== null) return isDisallowedAddress(mapped[1]);
    if (/^f[cd]/.test(normalized) || /^fe[89ab]/.test(normalized)) return true;
    return false;
  }
  return true;
}

/**
 * 校验远程封面地址：http(s) 且解析出的所有 IP 都不是本机 / 内网 / 链路本地地址。
 * @param {string} raw
 */
async function assertPublicRemoteUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError('COVER_URL', `封面地址无效：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolError('COVER_URL', `封面地址无效：${raw}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) {
    if (isDisallowedAddress(host)) {
      throw new ToolError('COVER_URL', `封面地址不能是本机或内网地址：${raw}`);
    }
    return;
  }
  let records;
  try {
    records = await lookup(host, { all: true });
  } catch (error) {
    throw new ToolError(
      'COVER_URL',
      `封面域名解析失败：${host}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
  if (records.length === 0 || records.some((record) => isDisallowedAddress(record.address))) {
    throw new ToolError('COVER_URL', `封面地址不能是本机或内网地址：${raw}`);
  }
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
   */
  async #uploadBytes(bytes, filename, kind, signal) {
    throwIfAborted(signal);
    // 以真实文件头为准，不信任扩展名 / Content-Type：避免把改了扩展名的任意本机
    // 文件上传到公开图床，也避免声明类型与内容不一致被 OSS 拒绝。文件头与大小
    // 校验都在取 OSS 签名之前完成：被本地拒绝的文件不会触发任何网络请求。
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
        `文件上传失败：${redactSecrets(
          error instanceof Error ? error.message : String(error),
          this.#token === '' ? [] : [this.#token],
        )}`,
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
      // 远程封面：拒绝回环 / 私网 / 链路本地地址，禁止跟随重定向（防 SSRF）。
      await assertPublicRemoteUrl(src);
      const guard = withTimeout(signal, 20_000, '下载封面图超时。');
      try {
        const response = await this.#fetch(src, { signal: guard.signal, redirect: 'error' });
        if (!response.ok)
          throw new ToolError('COVER_URL', `下载封面图失败（HTTP ${response.status}）。`);
        bytes = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        if (error instanceof ToolError) throw error;
        if (guard.signal.aborted) {
          if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
          throw new ToolError('CANCELLED', '操作已取消。');
        }
        throw new ToolError(
          'COVER_URL',
          `下载封面图失败：${redactSecrets(
            error instanceof Error ? error.message : String(error),
            this.#token === '' ? [] : [this.#token],
          )}`,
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
          `平台要求投稿必须选择类别：请在 category_id 传入所属类别 id（${site}可用类别：${formatCategoryChoices(list)}）。可先调用 list_categories 查看。`,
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
          `category_id ${categoryId} 不是${site}的可用类别。${site}可用类别：${formatCategoryChoices(list)}。`,
        );
      }
      return { id: hit.id, name: hit.name };
    }
    return { id: categoryId, name: '' };
  }

  /**
   * 完整投稿：视频 / 组图 / 写长文三种形态，见文件头。
   * 发布者恒为当前登录用户，payload 里没有 `userId`。
   * @param {{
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
   *   draftId?: unknown,
   *   author?: string,
   * }} input
   * @param {AbortSignal} [signal]
   */
  async submit(input, signal) {
    throwIfAborted(signal);
    const site = normalizeSite(input.site);
    const demands = normalizeDemands(input.demands);
    if (demands.length > 0 && site !== SITE_MARKET) {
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
    const rawImages = normalizeImagesInput(input.images);
    const postType = normalizePostType(input.postType);
    const mode = resolvePostMode(postType, rawImages);
    const categoryId = normalizeCategoryId(input.categoryId);
    const allowCopy = normalizeAllowCopy(input.allowCopy);
    const declareOriginal = normalizeDeclareOriginal(input.declareOriginal);
    const draftId = normalizeDraftId(input.draftId) ?? undefined;
    // 长文固定发首页（官方长文流程 publishSite=1）。
    if (mode === MODE_LONGFORM && site !== SITE_HOME) {
      throw new ToolError(
        'LONG_FORM_SITE',
        '写长文（只给文字、没有 images）只支持发布到首页；要发市集请传 images 组图。',
      );
    }
    // 长文先用 Markdown → HTML 做排版输入；组图帖的 content_markdown 走纯文本，不转换。
    const htmlForCheck =
      mode === MODE_LONGFORM && contentHtmlInput === ''
        ? markdownToHtml(contentMarkdown)
        : contentHtmlInput;

    // 先做不联网的字段校验，避免缺标题却先上传了封面。
    const fields = validatePostInput({
      postType,
      title: input.title,
      summary: input.summary,
      contentHtml: htmlForCheck,
      contentText: contentMarkdown,
      hasImages: rawImages.length > 0,
      coverImg: text(input.cover),
      videoUrl: text(input.video),
      videoWidth: input.videoWidth,
      videoHeight: input.videoHeight,
    });

    const category = await this.#resolveCategory(site, categoryId, signal);

    if (fields.mode === MODE_VIDEO) {
      const coverUrl = await this.uploadImage(fields.coverImg, signal);
      if (!isRemoteUrl(coverUrl)) {
        throw new ToolError('COVER_URL', `封面地址无效：${fields.coverImg}`);
      }
      const videoUrl = await this.uploadVideo(fields.videoUrl, signal);
      if (!isRemoteUrl(videoUrl)) {
        throw new ToolError('VIDEO_URL', `视频地址无效：${fields.videoUrl}`);
      }
      const uploadedDemands = [];
      for (const demand of demands) {
        throwIfAborted(signal);
        uploadedDemands.push({
          ...demand,
          img: demand.img === '' ? '' : await this.uploadImage(demand.img, signal),
        });
      }
      throwIfAborted(signal);
      const payload = buildSubmitPayload({
        postType,
        site,
        title: fields.title,
        summary: fields.summary,
        coverImg: coverUrl,
        content: '',
        categoryId: category?.id ?? null,
        declareOriginal,
        allowCopy,
        videoUrl,
        videoWidth: fields.videoWidth,
        videoHeight: fields.videoHeight,
        demands: uploadedDemands,
        draftId,
      });
      const postId = await this.#submitPayload(payload, signal);
      return {
        postId,
        postType,
        mode: MODE_VIDEO,
        site,
        publishSite: siteToPublishSite(site),
        title: fields.title,
        summary: fields.summary,
        images: [],
        coverUrl,
        videoUrl,
        content: '',
        category,
        allowCopy,
        declareOriginal,
        demands: uploadedDemands.length,
      };
    }

    if (fields.mode === MODE_GALLERY) {
      // 组图正文只支持纯文本描述（validatePostInput 已拒绝 --content-html）。
      const content = fields.contentText;
      // 组图：有序上传，保持传入顺序（首张即封面）。
      const uploadedImages = await mapWithConcurrency(
        rawImages,
        UPLOAD_CONCURRENCY,
        async (src) => {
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
        },
      );
      let coverUrl = '';
      if (fields.coverImg !== '') {
        coverUrl = await this.uploadImage(fields.coverImg, signal);
        if (!isRemoteUrl(coverUrl))
          throw new ToolError('COVER_URL', `封面地址无效：${fields.coverImg}`);
      }
      const uploadedDemands = [];
      for (const demand of demands) {
        throwIfAborted(signal);
        uploadedDemands.push({
          ...demand,
          img: demand.img === '' ? '' : await this.uploadImage(demand.img, signal),
        });
      }
      const publishExt = serializeGalleryPublishExt({
        categoryId: category?.id ?? null,
        declareOriginal,
        allowCopy,
        content,
        summary: fields.summary,
        images: uploadedImages,
      });
      throwIfAborted(signal);
      const payload = buildSubmitPayload({
        postType: POST_IMAGE,
        site,
        title: fields.title,
        summary: fields.summary,
        // 封面：coverImg 非空优先，为空回退 images[0]（官方客户端直接传 images[0]）。
        coverImg: coverUrl === '' ? uploadedImages[0] : coverUrl,
        content,
        images: uploadedImages,
        categoryId: category?.id ?? null,
        declareOriginal,
        allowCopy,
        publishExt,
        demands: uploadedDemands,
        draftId,
      });
      const postId = await this.#submitPayload(payload, signal);
      return {
        postId,
        postType: POST_IMAGE,
        mode: MODE_GALLERY,
        site,
        publishSite: siteToPublishSite(site),
        title: fields.title,
        summary: fields.summary,
        images: uploadedImages,
        coverUrl: coverUrl === '' ? uploadedImages[0] : coverUrl,
        videoUrl: '',
        content,
        category,
        allowCopy,
        declareOriginal,
        demands: uploadedDemands.length,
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
        '写长文（只给文字、没有 images）时正文不支持插图：请把图片放进 images 参数发组图帖，或从正文移除图片。',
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
    // 本地报 TIMEOUT 并带上已完成页数。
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
      const uploadedImages = await mapWithConcurrency(
        pageFiles,
        UPLOAD_CONCURRENCY,
        async (file, index) => {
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
        },
      );
      const publishExt = serializeLongformPublishExt({
        categoryId: category?.id ?? null,
        declareOriginal,
        allowCopy,
        summary,
        rawText: sanitized,
        coverMode: /** @type {'template' | 'custom'} */ (coverMode),
        customCover: /** @type {any} */ (customCover),
      });
      throwIfAborted(longformSignal);
      const payload = buildSubmitPayload({
        postType: POST_IMAGE,
        site: SITE_HOME,
        title: fields.title,
        summary,
        coverImg: uploadedImages[0],
        content: plainText,
        images: uploadedImages,
        categoryId: category?.id ?? null,
        declareOriginal,
        allowCopy,
        publishExt,
        demands: [],
        draftId,
      });
      const postId = await this.#submitPayload(payload, longformSignal);
      return {
        postId,
        postType: POST_IMAGE,
        mode: MODE_LONGFORM,
        site: SITE_HOME,
        publishSite: siteToPublishSite(SITE_HOME),
        title: fields.title,
        summary,
        images: uploadedImages,
        coverUrl: uploadedImages[0],
        videoUrl: '',
        content: plainText,
        category,
        allowCopy,
        declareOriginal,
        demands: 0,
        pages: { total: layout.totalPages, cover: 1, content: layout.contentPages },
      };
    } finally {
      clearTimeout(budgetTimer);
      if (signal !== undefined) signal.removeEventListener('abort', forwardAbort);
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * @param {Record<string, unknown>} payload
   * @param {AbortSignal} [signal]
   */
  async #submitPayload(payload, signal) {
    throwIfAborted(signal);
    const data = await this.#call('/post/submit', { method: 'POST', body: payload, signal });
    const postId = Number(data);
    return Number.isInteger(postId) && postId > 0 ? postId : null;
  }
}
