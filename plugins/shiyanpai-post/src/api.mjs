/**
 * 实研派管理后台 API 客户端 + 阿里云 OSS 直传。
 *
 * 所有请求都从本地 MCP server 进程发出（Node fetch），不经过渲染层，因此不存在
 * CORS 问题。API token 只来自实例 secrets 注入的环境变量，错误信息里不会回显。
 *
 * 每次请求都同时受“宿主取消”（notifications/cancelled）与本地超时约束：取消后
 * 不会继续上传或提交，避免用户已经看到失败却仍然发出帖子。
 */
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  IMAGE_MAX_BYTES,
  ToolError,
  buildPostPayload,
  extractImageSources,
  firstImageSrc,
  isRemoteUrl,
  joinUrl,
  localPathFromSrc,
  mapTags,
  matchAuthor,
  normalizeSite,
  parseTagTokens,
  resolveImagePlaceholders,
  siteToTagType,
  sniffImageExtension,
  text,
  validatePostFields,
} from './lib.mjs';
import { markdownToHtml } from './markdown.mjs';
import { sanitizeHtml } from './sanitize.mjs';

export const DEFAULT_BASE_URL = 'https://admin.shiypai.com/prod/admin/api';

const API_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;

/** @param {string} raw */
function parseJson(raw) {
  if (raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** @param {string} contentType */
function mimeForExt(ext) {
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'tif' || ext === 'tiff') return 'image/tiff';
  return `image/${ext}`;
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
  #jwt;
  /** @type {string} */
  #baseUrl;
  /** @type {typeof fetch} */
  #fetch;
  /** @type {(line: string) => void} */
  #log;
  /** @type {{ info: { accessid: string, policy: string, signature: string, dir: string, host: string, cdnDomain: string, expire: number }, until: number } | null} */
  #oss = null;
  /** @type {Map<string, Record<string, unknown>>} */
  #authors = new Map();

  /**
   * @param {{ jwt: string, baseUrl?: string, fetchImpl?: typeof fetch, log?: (line: string) => void }} input
   */
  constructor(input) {
    this.#jwt = text(input.jwt);
    this.#baseUrl = text(input.baseUrl) || DEFAULT_BASE_URL;
    this.#baseUrl = this.#baseUrl.replace(/\/+$/, '');
    this.#fetch = input.fetchImpl ?? globalThis.fetch;
    this.#log = input.log ?? (() => {});
  }

  get hasJwt() {
    return this.#jwt !== '';
  }

  /**
   * @param {string} pathname
   * @param {{ method?: string, query?: Record<string, string | number | undefined>, body?: unknown, signal?: AbortSignal }} [options]
   */
  async #call(pathname, options = {}) {
    throwIfAborted(options.signal);
    if (!this.hasJwt) {
      throw new ToolError(
        'AUTH_MISSING',
        '这个投稿条目还没有配置 API token。请在「扩展中心 → 实研派投稿 → 管理」里编辑条目并填写 API token。',
      );
    }
    const url = new URL(`${this.#baseUrl}${pathname}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    /** @type {Record<string, string>} */
    const headers = {
      Authorization: this.#jwt,
      Accept: 'application/json',
    };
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
        `无法连接实研派：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      guard.dispose();
    }

    if (response.status === 401 || response.status === 403) {
      throw new ToolError('AUTH', 'API token 已失效或没有后台权限。请在插件条目里更新 API token。');
    }
    if (!response.ok) {
      throw new ToolError(
        'HTTP',
        `实研派接口返回 HTTP ${response.status}：${raw.slice(0, 300) || '（空响应）'}`,
      );
    }
    const json = parseJson(raw);
    if (json === null) {
      throw new ToolError('BAD_RESPONSE', '实研派接口返回的不是可解析的 JSON。');
    }
    if (json.code !== 0) {
      throw new ToolError(
        'PLATFORM',
        `实研派拒绝了请求（code ${String(json.code)}）：${text(json.msg) || '未知错误'}`,
      );
    }
    return json.data;
  }

  /** @param {AbortSignal} [signal] 登录态探测：API token 无效时抛 AUTH。 */
  async currentAuthorities(signal) {
    return this.#call('/sysUser/current-authorities', { signal });
  }

  /**
   * @param {string} query
   * @param {AbortSignal} [signal]
   */
  async searchMembers(query, signal) {
    const data = await this.#call('/member/query', {
      query: { searchString: query, pageNum: 1, pageSize: 20 },
      signal,
    });
    return Array.isArray(data?.list) ? data.list : [];
  }

  /**
   * @param {unknown} site
   * @param {AbortSignal} [signal]
   */
  async tags(site, signal) {
    const data = await this.#call('/tag', {
      query: { pageNum: 1, pageSize: 200, tagType: siteToTagType(site) },
      signal,
    });
    return Array.isArray(data?.list) ? data.list : [];
  }

  /**
   * 取 OSS 直传签名；在 expire 前缓存，避免每张图都请求一次。
   * @param {AbortSignal} [signal]
   */
  async ossInfo(signal) {
    const now = Date.now();
    if (this.#oss !== null && this.#oss.until > now) return this.#oss.info;
    const data = await this.#call('/oss/info', { signal });
    const info = {
      accessid: text(data?.accessid),
      policy: text(data?.policy),
      signature: text(data?.signature),
      dir: text(data?.dir),
      host: text(data?.host),
      cdnDomain: text(data?.cdnDomain) || text(data?.host),
      expire: Number(data?.expire ?? 0),
    };
    if (info.accessid === '' || info.policy === '' || info.signature === '' || info.host === '') {
      throw new ToolError('OSS_INFO', '上传服务返回的签名信息不完整，暂时无法上传图片。');
    }
    const until =
      Number.isFinite(info.expire) && info.expire > 0
        ? info.expire * 1000 - 60_000
        : now + 10 * 60_000;
    this.#oss = { info, until };
    return info;
  }

  /**
   * @param {Buffer} bytes
   * @param {string} filename
   * @param {string} contentType
   * @param {AbortSignal} [signal]
   */
  async #uploadBytes(bytes, filename, contentType, signal) {
    throwIfAborted(signal);
    const info = await this.ossInfo(signal);
    // 以真实文件头为准，不信任扩展名 / Content-Type：避免把改了扩展名的任意本机
    // 文件上传到公开图床，也避免声明类型与内容不一致被 OSS 拒绝。
    const ext = sniffImageExtension(bytes);
    if (ext === null) {
      throw new ToolError(
        'IMAGE_TYPE',
        `文件内容不是支持的图片格式：${filename || contentType || '未知'}（支持 png / jpg / webp / gif / bmp / tiff）。`,
      );
    }
    if (bytes.length > IMAGE_MAX_BYTES) {
      throw new ToolError(
        'IMAGE_TOO_LARGE',
        `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB 上限。`,
      );
    }
    const dir = info.dir === '' ? '' : info.dir.endsWith('/') ? info.dir : `${info.dir}/`;
    const key = `${dir}${randomUUID()}.${ext}`;
    const form = new FormData();
    form.append('name', 'file');
    form.append('signature', info.signature);
    form.append('OSSAccessKeyId', info.accessid);
    form.append('policy', info.policy);
    form.append('key', key);
    form.append('success_action_status', '200');
    form.append('file', new Blob([bytes], { type: mimeForExt(ext) }), filename || `image.${ext}`);

    const guard = withTimeout(signal, UPLOAD_TIMEOUT_MS, '图片上传超时，请稍后重试。');
    let response;
    try {
      response = await this.#fetch(info.host, { method: 'POST', body: form, signal: guard.signal });
    } catch (error) {
      this.#oss = null;
      if (guard.signal.aborted) {
        if (guard.signal.reason instanceof ToolError) throw guard.signal.reason;
        throw new ToolError('CANCELLED', '操作已取消。');
      }
      throw new ToolError(
        'UPLOAD',
        `图片上传失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      guard.dispose();
    }
    if (!response.ok) {
      // 签名可能已过期 / 被拒绝：丢掉缓存，下一张图重新取 /oss/info。
      this.#oss = null;
      throw new ToolError('UPLOAD', `图片上传失败（HTTP ${response.status}）。`);
    }
    this.#log(`uploaded ${key} (${bytes.length} bytes)`);
    return joinUrl(info.cdnDomain || info.host, key);
  }

  /**
   * 封面 / 正文图片：http(s) URL 原样提交（不下载，避免把本机内网地址变成 SSRF 通道）；
   * data:image 与本机绝对路径才读取并上传到平台图床。
   * @param {string} source
   * @param {AbortSignal} [signal]
   */
  async uploadImage(source, signal) {
    throwIfAborted(signal);
    const src = text(source);
    if (src === '') throw new ToolError('MISSING_IMAGE', '缺少图片地址。');

    // 远程图片不代下载：只允许 http(s)，其余保持原样交给平台渲染。
    if (isRemoteUrl(src)) return src;

    if (/^data:/i.test(src)) {
      const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(src);
      if (match === null) throw new ToolError('IMAGE_DATA', '无法解析 data URI 图片。');
      const contentType = match[1] ?? 'application/octet-stream';
      const bytes =
        match[2] !== undefined
          ? Buffer.from(match[3] ?? '', 'base64')
          : Buffer.from(decodeURIComponent(match[3] ?? ''), 'utf8');
      return this.#uploadBytes(bytes, '', contentType, signal);
    }

    const absolute = localPathFromSrc(src) ?? (path.isAbsolute(src) ? src : null);
    if (absolute === null) {
      throw new ToolError(
        'IMAGE_PATH',
        `图片必须是 http(s) URL、data URI 或本机绝对路径；收到相对路径：${src}。请让 Bot 使用工作区里的绝对路径。`,
      );
    }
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
    return this.#uploadBytes(bytes, path.basename(absolute), '', signal);
  }

  /**
   * 精确匹配发布用户（id / 手机号 / 昵称）。搜索接口可能忽略查询词，绝不能把
   * “唯一结果”当成匹配，否则帖子会挂到另一个真实用户名下。
   * @param {string} value
   * @param {AbortSignal} [signal]
   */
  async resolveAuthor(value, signal) {
    throwIfAborted(signal);
    const key = text(value);
    if (key === '') {
      throw new ToolError(
        'MISSING_AUTHOR',
        '缺少发布用户。请在插件条目里填写默认发布用户，或在调用时传 author（昵称 / 手机号 / 用户ID）。',
      );
    }
    const cached = this.#authors.get(key);
    if (cached !== undefined) return cached;
    const list = await this.searchMembers(key, signal);
    const member = matchAuthor(list, key);
    const id = Number(member.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ToolError(
        'AUTHOR_INVALID',
        '用户搜索结果缺少有效的用户ID，请改用手机号或用户ID查询。',
      );
    }
    if (member.status === 0 || member.postPermission === 0) {
      throw new ToolError(
        'AUTHOR_DISABLED',
        `用户「${text(member.nickName) || id}」当前不可发帖（账号状态或发帖权限受限）。`,
      );
    }
    this.#authors.set(key, member);
    return member;
  }

  /**
   * 完整投稿：Markdown/HTML 正文 → 清洗 → 上传图片 → 解析作者/标签 → POST /post/save。
   * @param {{
   *   author: string,
   *   site: unknown,
   *   title: string,
   *   summary: string,
   *   contentMarkdown?: string,
   *   contentHtml?: string,
   *   cover?: string,
   *   tags?: unknown,
   * }} input
   * @param {AbortSignal} [signal]
   */
  async submit(input, signal) {
    throwIfAborted(signal);
    const site = normalizeSite(input.site);
    if (text(input.contentMarkdown) === '' && text(input.contentHtml) === '') {
      throw new ToolError(
        'MISSING_CONTENT',
        '缺少正文：请提供 content_markdown（推荐）或 content_html。',
      );
    }
    const sourceHtml =
      text(input.contentMarkdown) !== ''
        ? markdownToHtml(text(input.contentMarkdown))
        : text(input.contentHtml);
    // 先做不联网的字段校验，避免缺标题却先上传了封面。
    const fields = validatePostFields({
      title: input.title,
      summary: input.summary,
      contentHtml: sourceHtml,
    });

    // 先解析作者与标签：这两步失败时不要产生任何 OSS 上传。
    const author = await this.resolveAuthor(input.author, signal);
    const tagList = await this.tags(site, signal);
    const tagResult = mapTags(tagList, parseTagTokens(input.tags));

    // 先换占位符再清洗：被白名单删掉的 <script>/<template> 里的图片不会先被上传。
    const prepared = extractImageSources(sourceHtml);
    const sanitized = sanitizeHtml(prepared.html);
    const cleanHtml = await resolveImagePlaceholders(sanitized, prepared.sources, (src) => {
      throwIfAborted(signal);
      return this.uploadImage(src, signal);
    });
    let coverUrl = text(input.cover) === '' ? '' : await this.uploadImage(input.cover, signal);
    if (coverUrl === '') {
      const first = firstImageSrc(cleanHtml);
      if (first !== null) coverUrl = first;
    }
    if (coverUrl === '') {
      throw new ToolError(
        'MISSING_COVER',
        '缺少封面图：请传 cover（http(s) 图片 URL 或本机绝对路径），或在插件条目里配置默认封面。',
      );
    }
    // 上传/替换后正文可能变长，提交前再校验一次。
    validatePostFields({ title: fields.title, summary: fields.summary, contentHtml: cleanHtml });

    // 取消/超时后绝不把帖子发出去（宿主可能已向用户显示失败）。
    throwIfAborted(signal);
    const payload = buildPostPayload({
      userId: Number(author.id),
      site,
      title: fields.title,
      summary: fields.summary,
      coverImg: coverUrl,
      content: cleanHtml,
      tagIds: tagResult.ids,
    });
    const postId = await this.#call('/post/save', { method: 'POST', body: payload, signal });
    return {
      postId,
      title: fields.title,
      summary: fields.summary,
      site,
      author: {
        id: Number(author.id),
        nickName: text(author.nickName),
      },
      tags: tagResult.names,
      coverUrl,
    };
  }
}
