/**
 * 实研派投稿 CLI 的纯逻辑（无网络、无文件系统）。单元测试直接导入这里。
 *
 * 这些规则来自 2026-12-08 的《实研派 App 公开 API》实测记录（`app.shiypai.com`）：
 * - 登录：手机号 + 短信验证码换成员 JWT（`GET /wechat/auth/token?type=1`），
 *   后续请求头 `Authorization: <JWT 原文>`（没有 Bearer 前缀）；
 * - 投稿：`POST /wechat/post/submit`，`tagIds` 是逗号分隔字符串（**不传 userId**，
 *   发布者恒为当前登录用户），`postType` 图文=1 / 视频=2，`publishSite` 首页=1 / 市集=2；
 * - 标签：`GET /wechat/tag/list?tagType=2`（首页）/ `3`（市集）；
 * - 封面与正文图片走 `/wechat/api/oss/info` 拿到的阿里云 OSS 直传签名。
 */

export const SITE_HOME = '首页';
export const SITE_MARKET = '市集';

export const POST_IMAGE = '图文';
export const POST_VIDEO = '视频';

export const TITLE_MAX = 255;
export const SUMMARY_MAX = 100;
export const CONTENT_MAX = 2_000_000;
export const DEMAND_MAX_COUNT = 20;
export const DEMAND_DESCRIPTION_MAX = 50;
export const DEMAND_AMOUNT_MIN = 0;
export const DEMAND_AMOUNT_MAX = 999_999;

/** OSS 直传签名 policy 的实测上限是 20MB（图片与视频同口径）。 */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const VIDEO_MAX_BYTES = 20 * 1024 * 1024;

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'];
export const VIDEO_EXTENSIONS = ['mp4'];

/** 业务错误：`code` 供测试与上层映射，`message` 是给用户 / 模型看的人话。 */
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
 * 从输出 / 错误文本里抹掉已知凭证与类 JWT 字符串，避免任何回显把凭证带出去。
 * 只替换完整 token 与常见的三段式 JWT；不会把普通文字误伤成空串。
 * @param {unknown} value
 * @param {Iterable<string>} secrets
 */
export function redactSecrets(value, secrets = []) {
  let out = String(value ?? '');
  for (const secret of secrets) {
    const token = text(secret);
    if (token.length < 4) continue;
    for (const form of new Set([token, encodeURIComponent(token)])) {
      if (form !== '' && out.includes(form)) out = out.split(form).join('[REDACTED]');
    }
  }
  return out.replace(/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[REDACTED]');
}

/**
 * 中国大陆手机号：11 位、以 1 开头。不校验号段（新号段上线很频繁），只挡明显错误。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeMobile(value) {
  const mobile = text(value).replace(/[\s-]+/g, '');
  if (!/^1\d{10}$/.test(mobile)) {
    throw new ToolError(
      'MOBILE_INVALID',
      '登录手机号应为 11 位数字（以 1 开头）。请传入 --phone <11 位手机号>，或在交互式 login 中重新输入。',
    );
  }
  return mobile;
}

/** `13800000000` → `138****0000`：CLI 输出里只出现掩码手机号。 */
export function maskMobile(value) {
  const mobile = text(value).replace(/[\s-]+/g, '');
  return /^1\d{10}$/.test(mobile) ? `${mobile.slice(0, 3)}****${mobile.slice(7)}` : '';
}

/** 短信验证码：4–8 位数字（实研派当前是 6 位；粘贴带空格也能用）。 */
export function normalizeVerificationCode(value) {
  const code = (typeof value === 'number' ? String(value) : text(value)).replace(/\s+/g, '');
  if (!/^\d{4,8}$/.test(code)) {
    throw new ToolError(
      'CODE_INVALID',
      '短信验证码应为 4–8 位数字，请向用户确认后再运行 login --verify <验证码>。',
    );
  }
  return code;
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
 * JWT 的 exp（UTC 毫秒）；没有 exp 或解析不了返回 null（只能等接口报过期）。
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

/** 帖子类型归一化：图文 / 视频。 */
export function normalizePostType(value) {
  const raw = text(value).toLowerCase();
  if (raw === '' || raw === '1' || raw === POST_IMAGE || raw === 'image') return POST_IMAGE;
  if (raw === '2' || raw === POST_VIDEO || raw === 'video') return POST_VIDEO;
  throw new ToolError(
    'INVALID_POST_TYPE',
    `帖子类型只能是「${POST_IMAGE}」或「${POST_VIDEO}」，收到：${value}`,
  );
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
      `未知标签：${unknown.join('、')}。当前站点可用标签：${available || '（无）'}。请先运行 tags 命令拉取标签列表。`,
    );
  }
  return {
    ids: picked.map((tag) => String(tag.id)).join(','),
    names: picked.map((tag) => text(tag.tagName)),
  };
}

/** 后端标签数组 → CLI 输出里的紧凑快照（id + 名称）。 */
export function tagSnapshot(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((tag) => tag !== null && typeof tag === 'object' && !Array.isArray(tag))
    .map((tag) => ({ id: Number(tag.id), name: text(tag.tagName) }))
    .filter((tag) => Number.isSafeInteger(tag.id) && tag.id > 0 && tag.name !== '');
}

/**
 * 需求条目归一化（仅市集帖可用）：字段与 `IDemandPayload` 对齐。
 * 每项至少要有一项内容；金额必须是 0–999999 的整数；说明 ≤50 字。
 * @param {unknown} value
 * @returns {Array<{ img: string, amount: number | null, name: string, description: string, sort: number }>}
 */
export function normalizeDemands(value) {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) {
    throw new ToolError('DEMANDS_INVALID', 'demands 必须是数组（每项一个需求）。');
  }
  if (value.length > DEMAND_MAX_COUNT) {
    throw new ToolError('DEMANDS_INVALID', `一次最多提交 ${DEMAND_MAX_COUNT} 条需求。`);
  }
  return value.map((raw, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ToolError('DEMANDS_INVALID', `第 ${index + 1} 条需求不是对象。`);
    }
    const item = /** @type {Record<string, unknown>} */ (raw);
    const name = text(item.name);
    const description = text(item.description) || name;
    const img = text(item.img);
    const hasAmount = item.amount !== undefined && item.amount !== null && item.amount !== '';
    const amount = hasAmount ? Number(item.amount) : null;
    if (
      amount !== null &&
      (!Number.isInteger(amount) || amount < DEMAND_AMOUNT_MIN || amount > DEMAND_AMOUNT_MAX)
    ) {
      throw new ToolError(
        'DEMANDS_INVALID',
        `第 ${index + 1} 条需求的金额必须是 ${DEMAND_AMOUNT_MIN}–${DEMAND_AMOUNT_MAX} 的整数。`,
      );
    }
    if (description.length > DEMAND_DESCRIPTION_MAX) {
      throw new ToolError(
        'DEMANDS_INVALID',
        `第 ${index + 1} 条需求的说明最多 ${DEMAND_DESCRIPTION_MAX} 字，当前 ${description.length}。`,
      );
    }
    if (img === '' && name === '' && description === '' && amount === null) {
      throw new ToolError(
        'DEMANDS_INVALID',
        `第 ${index + 1} 条需求是空的：请至少填写名称 / 说明 / 金额 / 图片中的一项。`,
      );
    }
    const sortRaw = item.sort;
    const sort =
      sortRaw === undefined || sortRaw === null || sortRaw === '' ? index : Number(sortRaw);
    if (!Number.isInteger(sort) || sort < 0) {
      throw new ToolError('DEMANDS_INVALID', `第 ${index + 1} 条需求的 sort 必须是非负整数。`);
    }
    return { img, amount, name, description, sort };
  });
}

/**
 * 正文是否有可发布内容：非空白文字，或至少一张图片。
 * `remoteImagesOnly`（默认 true）只认 http(s) 图片——用于清洗、上传后的最终校验；
 * 上传前传 false，本机路径 / data URI 图片也算内容。
 */
export function hasMeaningfulHtml(html, { remoteImagesOnly = true } = {}) {
  const source = String(html ?? '');
  if (source.trim() === '') return false;
  const withoutImages = source.replace(/<img\b[^>]*>/gi, ' ');
  const plain = withoutImages
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain !== '') return true;
  return remoteImagesOnly
    ? /<img\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(source)
    : /<img\b[^>]*\bsrc\s*=\s*["'][^"']+/i.test(source);
}

/** 正整数（视频宽高）。 */
export function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * 投稿参数校验（不联网）。返回归一化后的值；正文在这一步还是 HTML（可能尚未上传图片）。
 * @param {{
 *   postType: unknown,
 *   title: unknown,
 *   summary: unknown,
 *   contentHtml: unknown,
 *   coverImg: unknown,
 *   videoUrl: unknown,
 *   videoWidth: unknown,
 *   videoHeight: unknown,
 * }} input
 */
export function validatePostInput(input) {
  const postType = normalizePostType(input.postType);
  const title = text(input.title);
  if (title === '') throw new ToolError('MISSING_TITLE', '缺少帖子标题：请传入 --title。');
  if (title.length > TITLE_MAX) {
    throw new ToolError(
      'TITLE_TOO_LONG',
      `帖子标题最多 ${TITLE_MAX} 个字符，当前 ${title.length}（--title）。`,
    );
  }
  const summary = text(input.summary);
  if (summary.length > SUMMARY_MAX) {
    throw new ToolError(
      'SUMMARY_TOO_LONG',
      `帖子简介最多 ${SUMMARY_MAX} 个字符，当前 ${summary.length}（--summary）。`,
    );
  }
  const contentHtml = typeof input.contentHtml === 'string' ? input.contentHtml.trim() : '';
  const coverImg = text(input.coverImg);
  const videoUrl = text(input.videoUrl);

  if (postType === POST_VIDEO) {
    if (contentHtml !== '') {
      throw new ToolError(
        'CONTENT_NOT_ALLOWED',
        '视频帖不需要正文：请把说明写进 --summary，不要传 --content / --content-html。',
      );
    }
    if (videoUrl === '') {
      throw new ToolError(
        'MISSING_VIDEO',
        '视频帖必须提供 --video（http(s) 地址或本机 MP4 绝对路径）。',
      );
    }
    if (
      !isPositiveInteger(Number(input.videoWidth)) ||
      !isPositiveInteger(Number(input.videoHeight))
    ) {
      throw new ToolError(
        'MISSING_VIDEO_SIZE',
        '视频帖必须提供 --video-width / --video-height（正整数像素），用于 App 侧的显示比例。',
      );
    }
    if (coverImg === '') {
      throw new ToolError('MISSING_COVER', '视频帖必须提供封面图（--cover）：视频不会自动截帧。');
    }
  } else {
    if (contentHtml === '') {
      throw new ToolError(
        'MISSING_CONTENT',
        '缺少正文：请提供 --content / --content-file（Markdown，推荐）或 --content-html / --content-html-file。',
      );
    }
    if (!hasMeaningfulHtml(contentHtml, { remoteImagesOnly: false })) {
      throw new ToolError(
        'MISSING_CONTENT',
        '正文没有可发布的内容（只有空标签）：请补充文字或图片。',
      );
    }
    if (contentHtml.length > CONTENT_MAX) {
      throw new ToolError('CONTENT_TOO_LONG', `正文过长（上限 ${CONTENT_MAX} 个字符）。`);
    }
    if (videoUrl !== '') {
      throw new ToolError(
        'VIDEO_NOT_ALLOWED',
        '图文帖不能带 --video；要发视频请把 --post-type 设为「视频」。',
      );
    }
  }
  if (coverImg === '') {
    throw new ToolError(
      'MISSING_COVER',
      '缺少封面图：请传 --cover（http(s) 图片 URL、data URI 或本机绝对路径）。',
    );
  }
  return {
    postType,
    title,
    summary,
    contentHtml,
    coverImg,
    videoUrl,
    ...(postType === POST_VIDEO
      ? { videoWidth: Number(input.videoWidth), videoHeight: Number(input.videoHeight) }
      : {}),
  };
}

/**
 * 组装 `POST /wechat/post/submit` 的 payload（字段与 App 的 `IPostSavePayload` 一致）。
 * 注意：没有 `userId`——发布者恒为当前登录用户。
 * @param {{
 *   postType: unknown,
 *   site: unknown,
 *   title: string,
 *   summary: string,
 *   coverImg: string,
 *   content: string,
 *   tagIds: string,
 *   videoUrl?: string,
 *   videoWidth?: number,
 *   videoHeight?: number,
 *   demands?: Array<{ img: string, amount: number | null, name: string, description: string, sort: number }>,
 *   draftId?: number | null,
 * }} input
 */
export function buildSubmitPayload(input) {
  const postType = normalizePostType(input.postType);
  const payload = {
    postType: postType === POST_VIDEO ? 2 : 1,
    publishSite: siteToPublishSite(input.site),
    title: input.title,
    summary: input.summary,
    coverImg: input.coverImg,
    content: input.content,
    tagIds: input.tagIds,
    demands: (input.demands ?? []).map((demand) => ({
      img: demand.img,
      ...(demand.amount === null ? {} : { amount: demand.amount }),
      name: demand.name,
      description: demand.description,
      sort: demand.sort,
    })),
  };
  if (postType === POST_VIDEO) {
    Object.assign(payload, {
      videoUrl: input.videoUrl ?? '',
      videoWidth: input.videoWidth ?? 0,
      videoHeight: input.videoHeight ?? 0,
    });
  }
  if (typeof input.draftId === 'number') payload.draftId = input.draftId;
  return payload;
}

/** `draftId`（可选）：正整数，来自草稿列表。 */
export function normalizeDraftId(value) {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ToolError('DRAFT_ID_INVALID', `--draft-id 必须是正整数，收到：${value}`);
  }
  return id;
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
 * 按文件头识别 MP4：offset 4..8 为 `ftyp`，首个 box 长度合法。
 * 只校验容器，不解析 brand / codec（与实研派桌面端口径一致）。
 * @param {Uint8Array} bytes
 * @returns {'mp4' | null}
 */
export function sniffVideoExtension(bytes) {
  if (bytes.length < 8) return null;
  if (ascii(bytes, 4, 8) !== 'ftyp') return null;
  const size = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return size === 1 || size >= 8 ? 'mp4' : null;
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

// --- 投稿审核结果（我的投稿） -------------------------------------------------

/** 审核状态筛选：CLI 状态名 → 接口 auditResult（1 待审核 / 2 通过 / 3 拒绝）。 */
export const SUBMISSION_STATUS_TO_AUDIT = {
  reviewing: 1,
  published: 2,
  failed: 3,
};

export const SUBMISSIONS_DEFAULT_PAGE_SIZE = 10;
export const SUBMISSIONS_MAX_PAGE_SIZE = 50;

/**
 * 解析正整数（page / page_size）。空值用默认值；非正整数或超上限报 INVALID_ARGS。
 * @param {unknown} value
 * @param {string} label
 * @param {{ defaultValue: number, max?: number }} options
 */
function parseSubmissionPositiveInt(value, label, options) {
  if (value === undefined || value === null || value === '') return options.defaultValue;
  const raw = typeof value === 'number' ? String(value) : text(String(value));
  if (!/^\d+$/.test(raw)) {
    throw new ToolError('INVALID_ARGS', `${label} 必须是正整数，收到：${value}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ToolError('INVALID_ARGS', `${label} 必须是正整数，收到：${value}`);
  }
  if (options.max !== undefined && parsed > options.max) {
    throw new ToolError('INVALID_ARGS', `${label} 不能超过 ${options.max}，收到：${value}`);
  }
  return parsed;
}

/**
 * 审核状态筛选：`reviewing` / `published` / `failed`；`all` 或空表示不筛选。
 * @param {unknown} value
 * @returns {1 | 2 | 3 | undefined}
 */
export function normalizeSubmissionStatus(value) {
  if (value === undefined || value === null) return undefined;
  const raw = text(String(value)).toLowerCase();
  if (raw === '' || raw === 'all') return undefined;
  if (raw === 'reviewing' || raw === '审核中' || raw === '待审核') return 1;
  if (raw === 'published' || raw === '已发布' || raw === '通过') return 2;
  if (raw === 'failed' || raw === '发布失败' || raw === '拒绝') return 3;
  throw new ToolError(
    'INVALID_ARGS',
    `--status 只能是 reviewing / published / failed（或 all），收到：${value}`,
  );
}

/**
 * `audit_result` 直接传 1 / 2 / 3；空值不筛选。
 * @param {unknown} value
 * @returns {1 | 2 | 3 | undefined}
 */
export function normalizeSubmissionAuditResult(value) {
  if (value === undefined || value === null) return undefined;
  const raw = text(String(value));
  if (raw === '') return undefined;
  if (raw === '1') return 1;
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  throw new ToolError(
    'INVALID_ARGS',
    `audit_result 只能是 1（待审核）/ 2（通过）/ 3（拒绝），收到：${value}`,
  );
}

/**
 * 投稿类型筛选：图文 → 1，视频 → 2；空值不筛选。
 * @param {unknown} value
 * @returns {1 | 2 | undefined}
 */
export function normalizeSubmissionPostType(value) {
  if (value === undefined || value === null) return undefined;
  const raw = text(String(value)).toLowerCase();
  if (raw === '') return undefined;
  if (raw === '图文' || raw === '1' || raw === 'image') return 1;
  if (raw === '视频' || raw === '2' || raw === 'video') return 2;
  throw new ToolError(
    'INVALID_ARGS',
    `--type 只能是「${POST_IMAGE}」或「${POST_VIDEO}」，收到：${value}`,
  );
}

/**
 * 站点筛选：首页 → 1，市集 → 2；空值不筛选。
 * @param {unknown} value
 * @returns {1 | 2 | undefined}
 */
export function normalizeSubmissionSite(value) {
  if (value === undefined || value === null) return undefined;
  const raw = text(String(value)).toLowerCase();
  if (raw === '') return undefined;
  if (raw === SITE_HOME || raw === '1' || raw === 'home') return 1;
  if (raw === SITE_MARKET || raw === '2' || raw === 'market') return 2;
  throw new ToolError(
    'INVALID_ARGS',
    `--site 只能是「${SITE_HOME}」或「${SITE_MARKET}」，收到：${value}`,
  );
}

/**
 * 我的投稿查询参数归一化（CLI / API 入参统一走这里）。
 * 返回接口字段：pageNum / pageSize / postType / publishSite / auditResult（未筛选为 undefined）。
 * @param {{
 *   status?: unknown,
 *   audit_result?: unknown,
 *   auditResult?: unknown,
 *   post_type?: unknown,
 *   postType?: unknown,
 *   site?: unknown,
 *   publishSite?: unknown,
 *   page?: unknown,
 *   page_size?: unknown,
 *   pageSize?: unknown,
 * }} input
 */
export function normalizeSubmissionQuery(input = {}) {
  const pageNum = parseSubmissionPositiveInt(input.page, '--page', { defaultValue: 1 });
  const pageSize = parseSubmissionPositiveInt(input.page_size ?? input.pageSize, '--page-size', {
    defaultValue: SUBMISSIONS_DEFAULT_PAGE_SIZE,
    max: SUBMISSIONS_MAX_PAGE_SIZE,
  });
  const fromStatus = normalizeSubmissionStatus(input.status);
  const fromAudit = normalizeSubmissionAuditResult(input.audit_result ?? input.auditResult);
  if (fromStatus !== undefined && fromAudit !== undefined && fromStatus !== fromAudit) {
    throw new ToolError(
      'INVALID_ARGS',
      `--status（auditResult=${fromStatus}）与 audit_result（${fromAudit}）冲突，只能传其中一个值。`,
    );
  }
  const postType = normalizeSubmissionPostType(input.post_type ?? input.postType);
  const publishSite = normalizeSubmissionSite(input.site ?? input.publishSite);
  return {
    pageNum,
    pageSize,
    postType,
    publishSite,
    auditResult: fromStatus ?? fromAudit,
  };
}

/** 行里的列表类型 → 展示词；无法识别返回 null。 */
function submissionPostTypeLabel(value) {
  const raw = text(String(value ?? ''));
  if (raw === '1' || raw === POST_IMAGE) return POST_IMAGE;
  if (raw === '2' || raw === POST_VIDEO) return POST_VIDEO;
  return null;
}

/** 行里的站点 → 展示词；无法识别返回 null。 */
function submissionSiteLabel(value) {
  const raw = text(String(value ?? ''));
  if (raw === '1' || raw === SITE_HOME) return SITE_HOME;
  if (raw === '2' || raw === SITE_MARKET) return SITE_MARKET;
  return null;
}

/** statusText 优先，回退 auditResult；都没有返回 unknown。 */
export function deriveSubmissionStatus(statusText, auditResult) {
  const label = text(statusText);
  if (label !== '') {
    if (label.includes('已发布') || label.includes('通过')) return 'published';
    if (label.includes('失败') || label.includes('拒绝')) return 'failed';
    if (label.includes('审核')) return 'reviewing';
  }
  if (auditResult === 2) return 'published';
  if (auditResult === 1) return 'reviewing';
  if (auditResult === 3) return 'failed';
  return 'unknown';
}

/** 标签名归一：数组或逗号分隔字符串 → 去空的字符串数组。 */
function normalizeSubmissionTagNames(value) {
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim();
        if (entry !== null && typeof entry === 'object') {
          return text(entry.tagName ?? entry.name);
        }
        return text(String(entry ?? ''));
      })
      .filter(Boolean);
  }
  const raw = text(value);
  if (raw === '') return [];
  return raw
    .split(/[,，、]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function submissionCount(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

/**
 * 后端 `AppPostMineDto` 行 → CLI 输出结构。
 * `status` 是派生字段：`statusText` 优先，回退 `auditResult`，否则 `unknown`。
 * @param {unknown} raw
 */
export function mapSubmissionRow(raw) {
  const row = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const idNum = Number(row.id);
  const auditNum = Number(row.auditResult);
  const auditResult = auditNum === 1 || auditNum === 2 || auditNum === 3 ? auditNum : null;
  const statusText = text(row.statusText);
  const rejectReason = text(row.rejectReason);
  return {
    id: Number.isSafeInteger(idNum) && idNum > 0 ? idNum : null,
    title: text(row.title),
    summary: text(row.summary),
    postType: submissionPostTypeLabel(row.postType),
    site: submissionSiteLabel(row.publishSite),
    status: deriveSubmissionStatus(statusText, auditResult),
    statusText,
    auditResult,
    rejectReason: rejectReason === '' ? null : rejectReason,
    rePublishable:
      row.rePublishable === true ||
      row.rePublishable === 1 ||
      row.rePublishable === '1' ||
      row.rePublishable === 'true',
    tagNames: normalizeSubmissionTagNames(row.tagNames),
    coverImg: text(row.coverImg),
    videoUrl: text(row.videoUrl),
    gmtCreated: text(row.gmtCreated),
    publishTime: text(row.publishTime),
    readCount: submissionCount(row.readCount),
    likeCount: submissionCount(row.likeCount),
    commentCount: submissionCount(row.commentCount),
    collectCount: submissionCount(row.collectCount),
  };
}

/**
 * `GET /post/mine` 的 `{ total, list }` → `{ total, items }`。
 * @param {unknown} data
 */
export function mapSubmissionList(data) {
  const source = data !== null && typeof data === 'object' ? data : {};
  const rawList = Array.isArray(source.list) ? source.list : [];
  const totalNum = Number(source.total);
  return {
    total: Number.isFinite(totalNum) && totalNum >= 0 ? totalNum : rawList.length,
    items: rawList.map(mapSubmissionRow),
  };
}
