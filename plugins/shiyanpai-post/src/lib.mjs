/**
 * 实研派投稿 MCP server 的纯逻辑（无网络、无文件系统）。集成/单元测试直接导入这里。
 *
 * 这些规则来自 2026-12-07 在 admin.shiypai.com 实测的「后台发帖」请求：
 * - 鉴权头 `Authorization: <JWT 原文>`（没有 Bearer 前缀）；
 * - 投稿 `POST /post/save` 的 `tagIds` 是逗号分隔字符串，`postType` 图文=1，`publishSite` 首页=1/市集=2；
 * - 首页标签组 `tagType=2`，市集 `tagType=3`；
 * - 封面与正文图片都走 `/oss/info` 拿到的阿里云 OSS 直传签名。
 */

export const SITE_HOME = '首页';
export const SITE_MARKET = '市集';

export const TITLE_MAX = 255;
export const SUMMARY_MAX = 100;
export const CONTENT_MAX = 2_000_000;
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'];
const IMAGE_EXTENSION_SET = new Set(IMAGE_EXTENSIONS);

/** 业务错误：`code` 供测试与上层映射，`message` 是给用户看的人话。 */
export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/** @param {unknown} value */
export function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 接受用户能拿到的几种粘贴形态：裸 JWT、`Bearer xxx`、localStorage 里的
 * `{"value":"xxx"}`（或带引号的字符串）。统一成裸 JWT。
 * @param {unknown} raw
 */
export function normalizeJwt(raw) {
  let value = typeof raw === 'string' ? raw.trim() : '';
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed.value === 'string') value = parsed.value.trim();
    } catch {
      // 保持原样，让后面的 auth 错误去解释。
    }
  }
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value.replace(/^Bearer\s+/i, '').trim();
}

/**
 * 只解码 JWT 的 payload（不验签）。返回 null 表示不是可解析的三段式 JWT。
 * @param {string} token
 * @returns {Record<string, unknown> | null}
 */
export function decodeJwtPayload(token) {
  const parts = text(token).split('.');
  if (parts.length < 2 || parts[1] === '') return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * JWT 的 exp（UTC 毫秒）；没有 exp 或解析不了返回 null。
 * @param {string} token
 */
export function jwtExpiryMs(token) {
  const payload = decodeJwtPayload(token);
  const exp = payload?.exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return null;
  return exp * 1000;
}

/**
 * 站点名归一化。空值按首页；无法识别的非空值抛错（不静默改写用户输入）。
 * @param {unknown} value
 */
export function normalizeSite(value) {
  const raw = text(value).toLowerCase();
  if (raw === '' || raw === '1' || raw === SITE_HOME || raw === 'home') return SITE_HOME;
  if (raw === '2' || raw === SITE_MARKET || raw === 'market') return SITE_MARKET;
  throw new ToolError(
    'INVALID_SITE',
    `站点只能是「${SITE_HOME}」或「${SITE_MARKET}」，收到：${value}`,
  );
}

/** 与 `normalizeSite` 同义，但未知值回落到首页（读环境变量时用，避免进程启动失败）。 */
export function normalizeSiteLoose(value) {
  try {
    return normalizeSite(value);
  } catch {
    return SITE_HOME;
  }
}

/** @param {unknown} site */
export function siteToPublishSite(site) {
  return normalizeSite(site) === SITE_MARKET ? 2 : 1;
}

/** @param {unknown} site */
export function siteToTagType(site) {
  return normalizeSite(site) === SITE_MARKET ? 3 : 2;
}

/**
 * 标签输入（数组或逗号分隔字符串）→ 去重后的 token 列表。token 可以是标签名，也可以是 id。
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseTagTokens(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const tokens = [];
  for (const item of raw) {
    const pieces = String(item ?? '').split(/[,，、\n]+/);
    for (const piece of pieces) {
      const token = piece.trim();
      if (token !== '' && !tokens.includes(token)) tokens.push(token);
    }
  }
  return tokens;
}

/**
 * 标签名/ID → `tagIds` 字符串。未知标签直接失败，并把可用标签告诉调用方。
 * @param {Array<{ id: number | string, tagName: string }>} tags
 * @param {readonly string[]} tokens
 */
export function mapTags(tags, tokens) {
  const byId = new Map(tags.map((tag) => [String(tag.id), tag]));
  const byName = new Map(tags.map((tag) => [text(tag.tagName), tag]));
  const picked = [];
  const unknown = [];
  for (const token of tokens) {
    // 名称优先：标签名本身可能是纯数字（如 `2024`），不能被当 id 抢走。
    const hit = byName.get(token) ?? (/^\d+$/.test(token) ? byId.get(token) : undefined);
    if (hit === undefined) {
      unknown.push(token);
    } else if (!picked.some((tag) => String(tag.id) === String(hit.id))) {
      picked.push(hit);
    }
  }
  if (unknown.length > 0) {
    const available = tags
      .map((tag) => text(tag.tagName))
      .filter(Boolean)
      .join('、');
    throw new ToolError(
      'UNKNOWN_TAG',
      `未知标签：${unknown.join('、')}。当前站点可用标签：${available || '（无）'}`,
    );
  }
  return {
    ids: picked.map((tag) => String(tag.id)).join(','),
    names: picked.map((tag) => text(tag.tagName)),
  };
}

/** 用户候选的展示文案（给模型与用户看；不回显其他成员的手机号）。 */
function describeMember(member) {
  const nickname = text(member.nickName) || '（未命名）';
  return `${nickname}（id:${member.id}）`;
}

/**
 * 在 `/member/query` 的结果里找到唯一用户。
 * 先精确匹配 id / 手机号 / 昵称；只有一个结果时直接用它；再做包含匹配。
 * @param {Array<Record<string, unknown>>} list
 * @param {string} query
 * @returns {Record<string, unknown>}
 */
export function matchAuthor(list, query) {
  const q = text(query);
  if (q === '') throw new ToolError('MISSING_AUTHOR', '缺少发布用户（昵称 / 手机号 / 用户ID）。');
  const normalized = q.toLowerCase();
  const exact = list.filter((member) => {
    return (
      String(member.id) === q ||
      text(member.mobile) === q ||
      text(member.nickName).toLowerCase() === normalized
    );
  });
  if (exact.length === 1) return exact[0];
  // 不做“只有一个搜索结果就直接用”的放宽：搜索接口可能忽略查询词，错误地挂到
  // 另一个真实用户名下是公开发布里最难撤销的错误。必须 id / 手机号 / 昵称精确命中。
  const candidates = list.slice(0, 8).map(describeMember).join('；');
  throw new ToolError(
    'AUTHOR_AMBIGUOUS',
    `没有精确匹配「${q}」的用户。候选：${candidates || '无'}。请改用手机号或用户ID。`,
  );
}

/**
 * 组装 `/post/save` 的 payload（字段与实测请求一致）。
 * @param {{ userId: number | string, site: unknown, title: string, summary: string, coverImg: string, content: string, tagIds: string }} input
 */
export function buildPostPayload(input) {
  return {
    userId: Number(input.userId),
    postType: 1,
    publishSite: siteToPublishSite(input.site),
    title: input.title,
    summary: input.summary,
    coverImg: input.coverImg,
    content: input.content,
    tagIds: input.tagIds,
    demands: [],
  };
}

/**
 * 投稿前校验（标题/简介/正文）。返回 trim 后的值。
 * @param {{ title: unknown, summary: unknown, contentHtml: unknown }} input
 */
export function validatePostFields(input) {
  const title = text(input.title);
  if (title === '')
    throw new ToolError('MISSING_TITLE', '缺少帖子标题（title / content 之外的必填字段）。');
  if (title.length > TITLE_MAX) {
    throw new ToolError(
      'TITLE_TOO_LONG',
      `帖子标题最多 ${TITLE_MAX} 个字符，当前 ${title.length}。`,
    );
  }
  const summary = text(input.summary);
  if (summary.length > SUMMARY_MAX) {
    throw new ToolError(
      'SUMMARY_TOO_LONG',
      `帖子简介最多 ${SUMMARY_MAX} 个字符，当前 ${summary.length}。`,
    );
  }
  const contentHtml = typeof input.contentHtml === 'string' ? input.contentHtml.trim() : '';
  if (contentHtml === '')
    throw new ToolError('MISSING_CONTENT', '缺少正文（content_markdown 或 content_html）。');
  if (contentHtml.length > CONTENT_MAX) {
    throw new ToolError('CONTENT_TOO_LONG', `正文过长（上限 ${CONTENT_MAX} 个字符）。`);
  }
  return { title, summary, contentHtml };
}

/** @param {string} value */
export function isRemoteUrl(value) {
  return /^https?:\/\//i.test(text(value));
}

/**
 * 图片 src → 本机绝对路径；不是本机路径返回 null。
 * 支持 `/abs/path`、`C:\path`、`file:///abs/path`。
 * @param {string} src
 */
export function localPathFromSrc(src) {
  const value = text(src);
  if (value === '') return null;
  if (/^file:\/\//i.test(value)) {
    try {
      let pathname = decodeURIComponent(new URL(value).pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
      return pathname;
    } catch {
      return null;
    }
  }
  // marked 会把 Windows 路径里的反斜杠编码成 %5C（C:\pics\a.png → C:%5Cpics%5Ca.png），
  // 先解码再做盘符判断。
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }
  if (decoded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(decoded)) return decoded;
  return null;
}

/** @param {Uint8Array} bytes @param {number} start @param {number} end */
function ascii(bytes, start, end) {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/**
 * 按文件头识别真实图片类型。上传前以字节为准而不是文件名/Content-Type：
 * 防止把改了扩展名的任意本机文件（密钥、文本等）传到公开图床。
 * @param {Uint8Array} bytes
 * @returns {'png' | 'jpg' | 'gif' | 'webp' | 'bmp' | 'tiff' | null}
 */
export function sniffImageExtension(bytes) {
  if (bytes.length >= 8) {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (png.every((byte, index) => bytes[index] === byte)) return 'png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpg';
  }
  if (bytes.length >= 6) {
    const head = ascii(bytes, 0, 6);
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') {
    return 'webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (bytes.length >= 4) {
    const little = bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00;
    const big = bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a;
    if (little || big) return 'tiff';
  }
  return null;
}

/**
 * 从文件名 / Content-Type 推断可上传的图片扩展名；不支持返回 null。
 * @param {string} filename
 * @param {string} contentType
 */
export function extensionFor(filename, contentType) {
  const match = /\.([A-Za-z0-9]+)$/.exec(text(filename));
  const ext = match?.[1]?.toLowerCase();
  if (ext !== undefined && IMAGE_EXTENSION_SET.has(ext)) return ext;
  const type = text(contentType).split(';')[0]?.trim().toLowerCase() ?? '';
  const byType = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/tiff': 'tiff',
  };
  return byType[type] ?? null;
}

/** @param {string} base @param {string} child */
export function joinUrl(base, child) {
  return `${text(base).replace(/\/+$/, '')}/${text(child).replace(/^\/+/, '')}`;
}

/** 清洗前先把所有 <img src> 换成无害占位符，避免脚本/模板块里的本地图片先被上传。 */
export const IMAGE_PLACEHOLDER_PREFIX = 'https://shiypanai.invalid/image/';

/**
 * 扫描原始 HTML 的 `<img src>`，替换成占位符并记录原地址。
 * 占位符是 https，能原样通过白名单清洗；只有清洗后仍存在的占位符才会去取原图。
 * @param {string} html
 * @returns {{ html: string, sources: string[] }}
 */
export function extractImageSources(html) {
  const sources = [];
  const re = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])(.*?)\2/gi;
  const prepared = String(html ?? '').replace(re, (match, prefix, quote, src) => {
    const index = sources.length;
    sources.push(String(src));
    return `${prefix}${quote}${IMAGE_PLACEHOLDER_PREFIX}${index}${quote}`;
  });
  return { html: prepared, sources };
}

/**
 * 把清洗后仍存活的占位符替换成最终 URL。远程 http(s) 图片原样还原；本机路径与
 * data: URI 交给 `resolve`（上传）。没有存活的占位符（例如原图在 <script> 里）不会
 * 触发任何上传。
 * @param {string} html
 * @param {readonly string[]} sources
 * @param {(src: string) => Promise<string>} resolve
 */
export async function resolveImagePlaceholders(html, sources, resolve) {
  const escaped = IMAGE_PLACEHOLDER_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(<img\\b[^>]*?\\bsrc\\s*=\\s*)(["'])(${escaped}(\\d+))\\2`, 'gi');
  const resolved = new Map();
  let out = '';
  let last = 0;
  let match;
  while ((match = re.exec(html)) !== null) {
    const index = Number(match[4]);
    const original = sources[index];
    let next = original;
    if (!isRemoteUrl(original)) {
      if (!resolved.has(original)) resolved.set(original, await resolve(original));
      next = resolved.get(original);
    }
    out += html.slice(last, match.index) + match[1] + match[2] + next + match[2];
    last = match.index + match[0].length;
  }
  return out + html.slice(last);
}

/** 正文里第一张图片的 src（用作未指定封面时的回落）。 */
export function firstImageSrc(html) {
  const match = /<img\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\1/i.exec(String(html ?? ''));
  return match?.[2] ?? null;
}
