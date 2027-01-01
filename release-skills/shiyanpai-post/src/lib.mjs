/**
 * 实研派投稿 CLI 的纯逻辑（无网络、无文件系统）。单元测试直接导入这里。
 *
 * 这些规则来自实研派 App 公开 API（`app.shiypai.com/wechat`，契约见
 * 实研派仓库 `app/desktop/docs/api/app-api.md` §3.3.12）：
 * - 登录：手机号 + 短信验证码换成员 JWT（`GET /wechat/auth/token?type=1`），
 *   后续请求头 `Authorization: <JWT 原文>`（没有 Bearer 前缀）；
 * - 投稿：`POST /wechat/post/submit`（**不传 userId**，发布者恒为当前登录用户）：
 *   四种投稿类型（content_kind）统一靠 `postType`（图文=1 / 视频=2）× `publishSite`（首页=1 / 市集=2）
 *   × `publishExt.source`（desktop-gallery / desktop-video / desktop-longform / desktop-market）区分：
 *   图文组图（images 有序数组，≤54 张，content 纯文本描述 ≤1000）、视频（videoUrl + 宽高 + 封面，
 *   content 正文描述纯文本 ≤1000）、写长文（正文原文纯文本 content + 渲染好的页面图 images +
 *   desktop-longform）、市集（publishSite=2，纯图或带视频 + demands 需求）；`tagIds` 已废弃（后端写 NULL）；
 * - 类别：`GET /wechat/post/content-config` 给出 `categoryRequired`，
 *   `GET /wechat/post/category/list?site=1|2` 给出可用类别，`categoryId` 按站点校验；
 * - 封面与正文图片走 `/wechat/api/oss/info` 拿到的阿里云 OSS 直传签名。
 */

export const SITE_HOME = '首页';
export const SITE_MARKET = '市集';

export const POST_IMAGE = '图文';
export const POST_VIDEO = '视频';

/** 四种投稿类型（显式参数 content_kind；三要素映射见 resolveContentKind）。 */
export const CONTENT_KIND_IMAGE = 'image';
export const CONTENT_KIND_VIDEO = 'video';
export const CONTENT_KIND_LONGFORM = 'longform';
export const CONTENT_KIND_MARKET = 'market';
export const CONTENT_KINDS = [
  CONTENT_KIND_IMAGE,
  CONTENT_KIND_VIDEO,
  CONTENT_KIND_LONGFORM,
  CONTENT_KIND_MARKET,
];

export const TITLE_MAX = 255;
/** 后端 `PostSaveDto.summary` 上限 500（长文摘要同为 500）。 */
export const SUMMARY_MAX = 500;
/** 市集「简要说明」上限 100（桌面端 MARKET_SUMMARY_MAX_LENGTH）。 */
export const MARKET_SUMMARY_MAX = 100;
export const CONTENT_MAX = 2_000_000;
/** 组图正文描述上限（实研派图文多图流程：正文描述 ≤1000 字，含 #话题）。 */
export const GALLERY_CONTENT_MAX = 1000;
/** 视频正文描述上限（桌面端 VIDEO_CONTENT_MAX_LENGTH）。 */
export const VIDEO_CONTENT_MAX = 1000;
/** 市集「详细说明」上限（桌面端 MARKET_CONTENT_MAX_LENGTH）。 */
export const MARKET_CONTENT_MAX = 1000;
/** 单帖组图上限（后端 `PostSaveDto.images @Size(max = 54)`；长文含封面共 54 页）。 */
export const IMAGES_MAX = 54;
/** 单个图片 URL 长度上限（后端 `images` 元素 @Size(max = 1024)）。 */
export const IMAGE_URL_MAX = 1024;
/** 投稿扩展信息（publishExt）长度上限。 */
export const PUBLISH_EXT_MAX = 20000;
/** 后端 replaceDemands：空列表或恰好 1 条（`只能添加一条需求`），两个站点都允许。 */
export const DEMAND_MAX_COUNT = 1;
export const DEMAND_AMOUNT_MIN = 0;
export const DEMAND_AMOUNT_MAX = 999_999;
/** 图片按 OSS policy 实测上限 20MB；视频上限读后台配置 app_video_max_size_mb（默认 200MB，1–200）。 */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_VIDEO_MAX_MB = 200;
export const MAX_SUPPORTED_VIDEO_MB = 200;
export const DEFAULT_VIDEO_MAX_BYTES = DEFAULT_VIDEO_MAX_MB * 1024 * 1024;
/** 兼容旧导出的默认视频上限（实际上限用 normalizeVideoMaxMb 读后台配置，默认 200MB）。 */
export const VIDEO_MAX_BYTES = DEFAULT_VIDEO_MAX_BYTES;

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
    `--post-type 只能是「${POST_IMAGE}」或「${POST_VIDEO}」，收到：${value}`,
  );
}

/** @param {unknown} site */
export function siteToPublishSite(site) {
  return normalizeSite(site) === SITE_MARKET ? 2 : 1;
}

/**
 * 站点可选值：空返回空串（未显式指定，由 content_kind 决定默认站点），否则按 normalizeSite 归一。
 * @param {unknown} value
 */
export function normalizeOptionalSite(value) {
  return text(value) === '' ? '' : normalizeSite(value);
}

/** 内容类型归一化：image / video / longform / market（也接受中文别名）；空串表示未指定。 */
export function normalizeContentKind(value) {
  const raw = text(value).toLowerCase();
  if (raw === '') return '';
  if (
    raw === 'image' ||
    raw === 'gallery' ||
    raw === POST_IMAGE ||
    raw === '图文' ||
    raw === '组图'
  )
    return CONTENT_KIND_IMAGE;
  if (raw === 'video' || raw === POST_VIDEO || raw === '视频') return CONTENT_KIND_VIDEO;
  if (raw === 'longform' || raw === 'long-form' || raw === '长文' || raw === '写长文')
    return CONTENT_KIND_LONGFORM;
  if (raw === 'market' || raw === SITE_MARKET || raw === '市集') return CONTENT_KIND_MARKET;
  throw new ToolError(
    'INVALID_CONTENT_KIND',
    `--content-kind 只能是 image（图文组图）/ video（视频）/ longform（写长文）/ market（市集），收到：${String(value)}`,
  );
}

/**
 * 解析四种投稿类型对应的 postType / publishSite / publishExt.source。
 * - content_kind 显式指定时以它为准（同时传了与之冲突的 post_type / publish_site 会报错）；
 * - 未传 content_kind 时兼容旧参数：市集站点 → market（带视频则 postType=视频）；首页 + 视频 → video；
 *   首页 + 图文 + images → image；首页 + 图文 + 只有文字 → longform。
 * @param {{ contentKind?: unknown, postType?: unknown, site?: unknown, hasImages?: boolean, videoUrl?: unknown }} input
 * @returns {{ kind: string, mode: string, postType: string, site: string, publishSite: number, source: string }}
 */
export function resolveContentKind(input) {
  const explicitKind = normalizeContentKind(input.contentKind);
  const rawPostType = text(input.postType);
  const postTypeExplicit = rawPostType === '' ? '' : normalizePostType(rawPostType);
  const explicitSite = normalizeOptionalSite(input.site);
  const hasImages = input.hasImages === true;
  const videoUrl = text(input.videoUrl);
  if (explicitKind === '') {
    const site = explicitSite === '' ? SITE_HOME : explicitSite;
    if (site === SITE_MARKET) {
      const postType = postTypeExplicit === POST_VIDEO || videoUrl !== '' ? POST_VIDEO : POST_IMAGE;
      return {
        kind: CONTENT_KIND_MARKET,
        mode: MODE_MARKET,
        postType,
        site,
        publishSite: 2,
        source: MARKET_PUBLISH_EXT_SOURCE,
      };
    }
    if (postTypeExplicit === POST_VIDEO) {
      return {
        kind: CONTENT_KIND_VIDEO,
        mode: MODE_VIDEO,
        postType: POST_VIDEO,
        site,
        publishSite: 1,
        source: VIDEO_PUBLISH_EXT_SOURCE,
      };
    }
    if (hasImages) {
      return {
        kind: CONTENT_KIND_IMAGE,
        mode: MODE_GALLERY,
        postType: POST_IMAGE,
        site,
        publishSite: 1,
        source: GALLERY_PUBLISH_EXT_SOURCE,
      };
    }
    return {
      kind: CONTENT_KIND_LONGFORM,
      mode: MODE_LONGFORM,
      postType: POST_IMAGE,
      site,
      publishSite: 1,
      source: LONGFORM_PUBLISH_EXT_SOURCE,
    };
  }
  if (explicitKind === CONTENT_KIND_IMAGE) {
    if (postTypeExplicit === POST_VIDEO) {
      throw new ToolError(
        'CONTENT_KIND_CONFLICT',
        '--content-kind image（图文组图）与 --post-type 视频 冲突：视频请用 --content-kind video。',
      );
    }
    if (explicitSite === SITE_MARKET) {
      throw new ToolError(
        'CONTENT_KIND_CONFLICT',
        '--content-kind image（图文组图）只能发首页；发市集请用 --content-kind market。',
      );
    }
    return {
      kind: CONTENT_KIND_IMAGE,
      mode: MODE_GALLERY,
      postType: POST_IMAGE,
      site: SITE_HOME,
      publishSite: 1,
      source: GALLERY_PUBLISH_EXT_SOURCE,
    };
  }
  if (explicitKind === CONTENT_KIND_VIDEO) {
    if (postTypeExplicit !== '' && postTypeExplicit !== POST_VIDEO) {
      throw new ToolError(
        'CONTENT_KIND_CONFLICT',
        '--content-kind video 要求 --post-type 为视频（或省略 --post-type）。',
      );
    }
    if (explicitSite === SITE_MARKET) {
      throw new ToolError(
        'CONTENT_KIND_CONFLICT',
        '--content-kind video 只能发首页；市集视频帖请用 --content-kind market 并传 --video。',
      );
    }
    return {
      kind: CONTENT_KIND_VIDEO,
      mode: MODE_VIDEO,
      postType: POST_VIDEO,
      site: SITE_HOME,
      publishSite: 1,
      source: VIDEO_PUBLISH_EXT_SOURCE,
    };
  }
  if (explicitKind === CONTENT_KIND_LONGFORM) {
    if (postTypeExplicit === POST_VIDEO) {
      throw new ToolError(
        'CONTENT_KIND_CONFLICT',
        '--content-kind longform（写长文）是图文帖，不能传 --post-type 视频。',
      );
    }
    if (explicitSite === SITE_MARKET) {
      throw new ToolError(
        'CONTENT_KIND_CONFLICT',
        '--content-kind longform（写长文）只能发首页；发市集请用 --content-kind market。',
      );
    }
    return {
      kind: CONTENT_KIND_LONGFORM,
      mode: MODE_LONGFORM,
      postType: POST_IMAGE,
      site: SITE_HOME,
      publishSite: 1,
      source: LONGFORM_PUBLISH_EXT_SOURCE,
    };
  }
  // market
  if (explicitSite === SITE_HOME) {
    throw new ToolError(
      'CONTENT_KIND_CONFLICT',
      '--content-kind market（市集）只能发布到市集站点；发首页请改用 image / video / longform。',
    );
  }
  const postType = postTypeExplicit === POST_VIDEO || videoUrl !== '' ? POST_VIDEO : POST_IMAGE;
  if (postTypeExplicit === POST_IMAGE && videoUrl !== '') {
    throw new ToolError(
      'CONTENT_KIND_CONFLICT',
      '市集帖带了 --video 时属于带视频的市集帖，不要同时传 --post-type 图文。',
    );
  }
  return {
    kind: CONTENT_KIND_MARKET,
    mode: MODE_MARKET,
    postType,
    site: SITE_MARKET,
    publishSite: 2,
    source: MARKET_PUBLISH_EXT_SOURCE,
  };
}

/**
 * 合集 ID 归一：正整数（数字或纯数字字符串）；空值返回 null。非法值抛错。
 * @param {unknown} value
 * @returns {number | null}
 */
export function normalizeCollectionId(value) {
  if (value === undefined || value === null || value === '') return null;
  const raw =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  if (!Number.isSafeInteger(raw) || raw <= 0) {
    throw new ToolError(
      'COLLECTION_ID_INVALID',
      `--collection-id 必须是正整数（合集 id），收到：${String(value)}`,
    );
  }
  return raw;
}

/** 市集需求金额（显式参数 demand_amount）：整数 0–999999；空值返回 null（不提交需求）。 */
export function normalizeDemandAmount(value) {
  if (value === undefined || value === null || value === '') return null;
  const amount = typeof value === 'number' ? value : Number(String(value).trim());
  if (
    typeof value === 'boolean' ||
    !Number.isInteger(amount) ||
    amount < DEMAND_AMOUNT_MIN ||
    amount > DEMAND_AMOUNT_MAX
  ) {
    throw new ToolError(
      'DEMAND_AMOUNT_INVALID',
      `--demand-amount 必须是 ${DEMAND_AMOUNT_MIN}–${DEMAND_AMOUNT_MAX} 的整数（0 也是合法金额），收到：${String(value)}`,
    );
  }
  return amount;
}

/** 后台视频大小配置值（MB）归一为 1–200 的整数；非法值回退默认 200MB（本地兜底口径）。 */
export function normalizeVideoMaxMb(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_VIDEO_MAX_MB;
  return Math.min(MAX_SUPPORTED_VIDEO_MB, Math.max(1, Math.floor(num)));
}

/**
 * 需求条目归一化：后端 `replaceDemands` 只允许 0 或 1 条（`只能添加一条需求`），两个站点都允许。
 * 每项至少要有一项内容；金额必须是 0–999999 的整数；说明后端无长度限制。
 * @param {unknown} value
 * @returns {Array<{ img: string, amount: number | null, name: string, description: string, sort: number }>}
 */
export function normalizeDemands(value) {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) {
    throw new ToolError('DEMANDS_INVALID', '--demands 必须是 JSON 数组（每项一个需求）。');
  }
  if (value.length > DEMAND_MAX_COUNT) {
    throw new ToolError(
      'DEMANDS_INVALID',
      `一次最多提交 ${DEMAND_MAX_COUNT} 条需求（平台限制：只能添加一条需求；用 --demands / --demands-file）。`,
    );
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

/** 投稿形态：视频 / 组图（图文 + images）/ 写长文（图文 + 纯文字）/ 市集。 */
export const MODE_VIDEO = 'video';
export const MODE_GALLERY = 'gallery';
export const MODE_LONGFORM = 'longform';
export const MODE_MARKET = 'market';

/** publishExt.source（与实研派桌面端桌面流程一致）。 */
export const GALLERY_PUBLISH_EXT_SOURCE = 'desktop-gallery';
export const VIDEO_PUBLISH_EXT_SOURCE = 'desktop-video';
export const LONGFORM_PUBLISH_EXT_SOURCE = 'desktop-longform';
export const MARKET_PUBLISH_EXT_SOURCE = 'desktop-market';

/** 投稿形态选择：视频帖 → video；图文帖带 images → gallery；否则 → longform。 */
export function resolvePostMode(postType, images) {
  if (normalizePostType(postType) === POST_VIDEO) return MODE_VIDEO;
  return Array.isArray(images) && images.length > 0 ? MODE_GALLERY : MODE_LONGFORM;
}

/**
 * `images` 入参归一：接受字符串数组（http(s) URL / 本机绝对路径 / data URI），保序、去空白项。
 * 非数组、含非字符串项、超 54 张、URL 超 1024 字符都在这里本地拒绝。
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeImagesInput(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ToolError(
      'IMAGES_INVALID',
      '--images 需要图片地址（每项一个 URL / 本机路径 / data URI），可重复传 --images。',
    );
  }
  /** @type {string[]} */
  const images = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') {
      throw new ToolError('IMAGES_INVALID', `--images 第 ${index + 1} 项不是字符串。`);
    }
    const src = item.trim();
    if (src === '') continue;
    if (/^https?:\/\//i.test(src) && src.length > IMAGE_URL_MAX) {
      throw new ToolError(
        'IMAGES_INVALID',
        `--images 第 ${index + 1} 项 URL 超过 ${IMAGE_URL_MAX} 个字符（平台上限）。`,
      );
    }
    images.push(src);
  }
  if (images.length > IMAGES_MAX) {
    throw new ToolError(
      'IMAGES_TOO_MANY',
      `一次最多 ${IMAGES_MAX} 张图片，当前 ${images.length} 张（--images）。`,
    );
  }
  return images;
}

/**
 * 组图正文（纯文本描述）：按 Unicode 码点计数，超 1000 字在本地拒绝（提示改走长文流程）。
 * @param {string} value
 */
export function normalizeGalleryContentText(value) {
  const content = String(value ?? '').trim();
  if (content === '') return '';
  const length = Array.from(content).length;
  if (length > GALLERY_CONTENT_MAX) {
    throw new ToolError(
      'CONTENT_TOO_LONG',
      `组图帖的正文描述最多 ${GALLERY_CONTENT_MAX} 字，当前 ${length} 字（平台图文多图上限）。` +
        '内容更长请改用写长文：不要传 --images，CLI 会把正文排版成页面图投稿。',
    );
  }
  return content;
}

/**
 * 类别 ID 归一：正整数或纯数字字符串；空值返回 null。
 * @param {unknown} value
 * @returns {number | null}
 */
export function normalizeCategoryId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const raw =
    typeof value === 'number'
      ? value
      : /^\d+$/.test(String(value).trim())
        ? Number(String(value).trim())
        : NaN;
  if (!Number.isSafeInteger(raw) || raw <= 0) {
    throw new ToolError(
      'CATEGORY_INVALID',
      `--category-id 必须是正整数（来自 categories 命令），收到：${String(value)}`,
    );
  }
  return raw;
}

/** `allow_copy`：默认 true（允许复制全文），显式 false 才关闭。 */
export function normalizeAllowCopy(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  throw new ToolError('INVALID_ARGS', `--allow-copy 必须是 true / false，收到：${String(value)}`);
}

/** `declare_original`：默认 false（不声明原创）。 */
export function normalizeDeclareOriginal(value) {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  throw new ToolError(
    'INVALID_ARGS',
    `--declare-original 必须是 true / false，收到：${String(value)}`,
  );
}

/** 短正文（纯文本）校验：按 Unicode 码点计数，超上限本地拒绝。 */
function normalizeShortContent(value, label, max, errorCode) {
  const content = String(value ?? '').trim();
  if (content === '') return '';
  const length = Array.from(content).length;
  if (length > max) {
    throw new ToolError(
      errorCode,
      `${label}最多 ${max} 字，当前 ${length} 字。` +
        (max === GALLERY_CONTENT_MAX
          ? '内容更长请改用写长文（content_kind=longform）：插件会把正文排版成页面图投稿。'
          : ''),
    );
  }
  return content;
}

/** 可选正整数维度（视频宽高）：空返回 null；给了就必须是正整数。 */
function optionalPositiveInt(value, name) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!isPositiveInteger(num)) {
    throw new ToolError('INVALID_VIDEO_SIZE', `${name} 必须是正整数像素，收到：${String(value)}`);
  }
  return num;
}

/**
 * 投稿参数校验（不联网）。返回归一化后的值；正文在这一步还是 HTML / 纯文本（可能尚未上传图片）。
 * 四种类型：image（图文组图）/ video（首页视频）/ longform（写长文）/ market（市集，纯图或带视频）。
 * 视频宽高可以先缺省（本机 MP4 由 API 层解析补齐）；传了就必须是正整数。
 * @param {{
 *   contentKind?: unknown,
 *   postType?: unknown,
 *   site?: unknown,
 *   title: unknown,
 *   summary: unknown,
 *   contentHtml: unknown,
 *   contentText: unknown,
 *   hasImages: boolean,
 *   coverImg: unknown,
 *   videoUrl: unknown,
 *   videoWidth: unknown,
 *   videoHeight: unknown,
 * }} input
 */
export function validatePostInput(input) {
  const resolved = resolveContentKind({
    contentKind: input.contentKind,
    postType: input.postType,
    site: input.site,
    hasImages: input.hasImages === true,
    videoUrl: input.videoUrl,
  });
  const { kind, mode, postType, site } = resolved;
  const title = text(input.title);
  if (title === '') throw new ToolError('MISSING_TITLE', '缺少帖子标题：请传入 --title。');
  if (title.length > TITLE_MAX) {
    throw new ToolError(
      'TITLE_TOO_LONG',
      `帖子标题最多 ${TITLE_MAX} 个字符，当前 ${title.length}（--title）。`,
    );
  }
  const summary = text(input.summary);
  const summaryMax = kind === CONTENT_KIND_MARKET ? MARKET_SUMMARY_MAX : SUMMARY_MAX;
  if (summary.length > summaryMax) {
    throw new ToolError(
      'SUMMARY_TOO_LONG',
      kind === CONTENT_KIND_MARKET
        ? `市集帖的简要说明最多 ${summaryMax} 个字符，当前 ${summary.length}（--summary）。`
        : `帖子简介 / 摘要最多 ${summaryMax} 个字符，当前 ${summary.length}（--summary）。`,
    );
  }
  const contentHtml = typeof input.contentHtml === 'string' ? input.contentHtml.trim() : '';
  const contentText = typeof input.contentText === 'string' ? input.contentText.trim() : '';
  const coverImg = text(input.coverImg);
  const videoUrl = text(input.videoUrl);
  const hasImages = input.hasImages === true;
  const videoWidth = optionalPositiveInt(input.videoWidth, 'video_width');
  const videoHeight = optionalPositiveInt(input.videoHeight, 'video_height');

  if (kind === CONTENT_KIND_VIDEO) {
    if (contentHtml !== '') {
      throw new ToolError(
        'CONTENT_HTML_NOT_ALLOWED',
        '视频帖正文只支持纯文本：请改用 --content / --content-file（≤1000 字，可含 #话题）。',
      );
    }
    if (hasImages) {
      throw new ToolError('IMAGES_NOT_ALLOWED', '视频帖不要传 --images（组图只用于图文帖）。');
    }
    if (videoUrl === '') {
      throw new ToolError(
        'MISSING_VIDEO',
        '视频帖必须提供 --video（http(s) 地址或本机 MP4 绝对路径）。',
      );
    }
    // 封面可以为空：API 层会先尝试用本机 ffmpeg 自动截帧，失败再报 MISSING_COVER。
    return {
      kind,
      postType,
      site,
      mode,
      title,
      summary,
      contentHtml: '',
      contentText: normalizeShortContent(
        contentText,
        '视频帖正文描述',
        VIDEO_CONTENT_MAX,
        'CONTENT_TOO_LONG',
      ),
      coverImg,
      videoUrl,
      videoWidth,
      videoHeight,
    };
  }

  if (kind === CONTENT_KIND_IMAGE) {
    if (contentText !== '' && contentHtml !== '') {
      throw new ToolError(
        'CONTENT_CONFLICT',
        '--content / --content-file 与 --content-html 只能二选一。',
      );
    }
    if (contentHtml !== '') {
      throw new ToolError(
        'CONTENT_HTML_NOT_ALLOWED',
        '组图帖正文只支持纯文本：请改用 --content / --content-file（≤1000 字，可含 #话题）；--content-html 只用于写长文的排版源。',
      );
    }
    if (videoUrl !== '') {
      throw new ToolError(
        'VIDEO_NOT_ALLOWED',
        '图文组图帖不能带 --video；要发视频请用 --content-kind video。',
      );
    }
    if (!hasImages) {
      throw new ToolError(
        'MISSING_IMAGES',
        '图文组图帖至少需要一张图片（--images 1–54 张）；只有文字请用 --content-kind longform（写长文）。',
      );
    }
    return {
      kind,
      postType,
      site,
      mode,
      title,
      summary,
      contentHtml: '',
      contentText: normalizeGalleryContentText(contentText),
      coverImg,
      videoUrl: '',
      videoWidth: null,
      videoHeight: null,
    };
  }

  if (kind === CONTENT_KIND_LONGFORM) {
    if (hasImages) {
      throw new ToolError(
        'IMAGES_NOT_ALLOWED',
        '写长文（--content-kind longform）的页面图由 CLI 自动排版生成，不要传 --images；要发组图请用 --content-kind image。',
      );
    }
    if (videoUrl !== '') {
      throw new ToolError(
        'VIDEO_NOT_ALLOWED',
        '写长文不能带 --video；要发视频请用 --content-kind video。',
      );
    }
    // 写长文：纯文字稿件 → 排版成页面图投稿（正文在服务端保存为原文纯文本）。
    if (contentHtml === '' && contentText === '') {
      throw new ToolError(
        'MISSING_CONTENT',
        '缺少正文：请提供 --content / --content-file（推荐）或 --content-html；只想发图请传 --images。',
      );
    }
    if (contentHtml !== '' && !hasMeaningfulHtml(contentHtml, { remoteImagesOnly: false })) {
      throw new ToolError('MISSING_CONTENT', '正文没有可发布的内容（只有空标签）：请补充文字。');
    }
    if (contentHtml.length > CONTENT_MAX) {
      throw new ToolError('CONTENT_TOO_LONG', `正文过长（上限 ${CONTENT_MAX} 个字符）。`);
    }
    if (/<img\b/i.test(contentHtml)) {
      throw new ToolError(
        'LONG_FORM_IMAGE',
        '写长文（只给文字、没有 --images）时正文不支持插图：请把图片用 --images 发组图帖，或从正文移除图片。',
      );
    }
    return {
      kind,
      postType,
      site,
      mode,
      title,
      summary,
      contentHtml,
      contentText,
      coverImg,
      videoUrl: '',
      videoWidth: null,
      videoHeight: null,
    };
  }

  // market：市集帖（publishSite=2），纯图或带视频。
  if (contentHtml !== '') {
    throw new ToolError(
      'CONTENT_HTML_NOT_ALLOWED',
      '市集帖的详细说明只支持纯文本：请改用 --content / --content-file（≤1000 字，可含 #话题）。',
    );
  }
  const content = normalizeShortContent(
    contentText,
    '市集帖的详细说明（content）',
    MARKET_CONTENT_MAX,
    'CONTENT_TOO_LONG',
  );
  if (content === '') {
    throw new ToolError(
      'MISSING_CONTENT',
      '市集帖必须填写详细说明（--content / --content-file，≤1000 字，可含 #话题）。',
    );
  }
  const isVideoMarket = postType === POST_VIDEO;
  if (isVideoMarket) {
    if (videoUrl === '') {
      throw new ToolError(
        'MISSING_VIDEO',
        '带视频的市集帖必须提供 --video（http(s) 地址或本机 MP4 绝对路径）。',
      );
    }
    // 市集视频帖：封面优先显式 cover，其次首张截帧 / 首张图；images（截帧）可空。
  } else {
    if (videoUrl !== '') {
      throw new ToolError(
        'CONTENT_KIND_CONFLICT',
        '市集帖带了 --video 时属于带视频的市集帖，请把 --post-type 设为视频（或不传 --content-kind）。',
      );
    }
    if (!hasImages) {
      throw new ToolError('MISSING_IMAGES', '市集图文帖至少需要一张图片（--images 1–54 张）。');
    }
  }
  return {
    kind,
    postType,
    site,
    mode,
    title,
    summary,
    contentHtml: '',
    contentText: content,
    coverImg,
    videoUrl,
    videoWidth,
    videoHeight,
  };
}

/**
 * 组装 `POST /wechat/post/submit` 的 payload（字段与实研派 `PostSaveDto` 一致，见 app-api.md §3.3.12）。
 * 注意：没有 `userId`——发布者恒为当前登录用户；`tagIds` 已废弃，不再发送。
 * @param {{
 *   kind?: string,
 *   postType: unknown,
 *   site: unknown,
 *   title: string,
 *   summary: string,
 *   coverImg?: string,
 *   content: string,
 *   images?: string[],
 *   categoryId?: number | null,
 *   declareOriginal?: boolean,
 *   allowCopy?: boolean,
 *   publishExt?: string | null,
 *   videoUrl?: string,
 *   videoWidth?: number | null,
 *   videoHeight?: number | null,
 *   includeVideoSize?: boolean,
 *   demands?: Array<{ img: string, amount: number | null, name: string, description: string, sort: number }>,
 *   collectionId?: unknown,
 *   draftId?: number | null,
 * }} input
 */
export function buildSubmitPayload(input) {
  const postType = normalizePostType(input.postType);
  const images = Array.isArray(input.images) ? input.images : [];
  const isMarket = input.kind === CONTENT_KIND_MARKET;
  /** @type {Record<string, unknown>} */
  const payload = {
    postType: postType === POST_VIDEO ? 2 : 1,
    publishSite: siteToPublishSite(input.site),
    title: input.title,
    summary: input.summary,
    content: input.content,
    demands: (input.demands ?? []).map((demand) => ({
      img: demand.img,
      ...(demand.amount === null ? {} : { amount: demand.amount }),
      name: demand.name,
      description: demand.description,
      sort: demand.sort,
    })),
  };
  // 只在调用方显式给了布尔值时才写：新建投稿恒带（默认 false / true）；重提时未传
  // allow_copy / declare_original 不写这两个键，后端按 null 保留原帖原值（见 api.resubmit）。
  if (typeof input.declareOriginal === 'boolean') payload.declareOriginal = input.declareOriginal;
  if (typeof input.allowCopy === 'boolean') payload.allowCopy = input.allowCopy;
  const coverImg = text(input.coverImg);
  // 封面：coverImg 非空优先，为空时后端回退 images[0]；都没有就不传这个键。
  if (coverImg !== '') payload.coverImg = coverImg;
  if (images.length > 0) payload.images = images.map((url) => String(url));
  if (typeof input.categoryId === 'number') payload.categoryId = input.categoryId;
  if (typeof input.publishExt === 'string' && input.publishExt !== '') {
    payload.publishExt = input.publishExt;
  }
  // 合集：图文 / 视频 / 长文顶层恒传 collectionId（未选为 null）；市集 payload 没有该字段。
  if (!isMarket) payload.collectionId = normalizeCollectionId(input.collectionId);
  if (postType === POST_VIDEO) {
    payload.videoUrl = input.videoUrl ?? '';
    // 市集视频帖宽高可选（解析不到可不传）；首页视频帖恒传正整数。
    if (!isMarket || (input.videoWidth !== null && input.videoWidth !== undefined)) {
      payload.videoWidth = input.videoWidth ?? 0;
    }
    if (!isMarket || (input.videoHeight !== null && input.videoHeight !== undefined)) {
      payload.videoHeight = input.videoHeight ?? 0;
    }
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

// --- 我的发布（审核状态） -------------------------------------------------------

/** 工具入参里的审核状态筛选值（`all` 不筛选）。 */
export const STATUS_ALL = 'all';
export const STATUS_REVIEWING = 'reviewing';
export const STATUS_PUBLISHED = 'published';
export const STATUS_FAILED = 'failed';
/** statusText 与 auditResult 都没命中时的兜底。 */
export const STATUS_UNKNOWN = 'unknown';

/** 后端 `auditResult`：1 待审核 / 2 审核通过 / 3 审核拒绝（展示口径：审核中 / 已发布 / 发布失败）。 */
export const AUDIT_PENDING = 1;
export const AUDIT_APPROVED = 2;
export const AUDIT_REJECTED = 3;

export const SUBMISSION_PAGE_SIZE_DEFAULT = 10;
export const SUBMISSION_PAGE_SIZE_MAX = 50;

/** CLI 侧分页常量别名（与插件 lib 的 SUBMISSION_PAGE_SIZE_* 同值）。 */
export const SUBMISSIONS_DEFAULT_PAGE_SIZE = SUBMISSION_PAGE_SIZE_DEFAULT;
export const SUBMISSIONS_MAX_PAGE_SIZE = SUBMISSION_PAGE_SIZE_MAX;

/** @param {string} message */
function invalidArgs(message) {
  return new ToolError('INVALID_ARGS', message);
}

/** @param {unknown} value */
function isBlank(value) {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  );
}

/**
 * 正整数参数：接受数字或纯数字字符串（`1` / `'1'`）；布尔、小数、0、负数、杂串一律拒绝。
 * @param {unknown} value @param {string} name @param {{ max?: number }} [options]
 */
function parsePositiveInt(value, name, options = {}) {
  let raw = NaN;
  if (typeof value === 'number') raw = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) raw = Number(value.trim());
  if (!Number.isSafeInteger(raw) || raw <= 0) {
    throw invalidArgs(`${name} 必须是正整数，收到：${String(value)}`);
  }
  if (options.max !== undefined && raw > options.max) {
    throw invalidArgs(`${name} 最大 ${options.max}，收到：${raw}`);
  }
  return raw;
}

/** @param {unknown} value */
export function normalizeSubmissionStatus(value) {
  const raw = text(value).toLowerCase();
  if (raw === '' || raw === STATUS_ALL) return STATUS_ALL;
  if (raw === STATUS_REVIEWING || raw === STATUS_PUBLISHED || raw === STATUS_FAILED) return raw;
  throw invalidArgs(`status 只能是 all / reviewing / published / failed，收到：${String(value)}`);
}

/** 工具 status → 后端查询参数 `auditResult`（all 不筛选，返回 undefined）。 */
export function submissionStatusToAuditResult(status) {
  if (status === STATUS_REVIEWING) return AUDIT_PENDING;
  if (status === STATUS_PUBLISHED) return AUDIT_APPROVED;
  if (status === STATUS_FAILED) return AUDIT_REJECTED;
  return undefined;
}

/**
 * `list_my_submissions` 入参归一与校验；非法值抛 `INVALID_ARGS`。
 * @param {Record<string, unknown> | undefined | null} args
 */
export function normalizeSubmissionQuery(args) {
  const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const status = normalizeSubmissionStatus(input.status);

  /** @type {number | undefined} */
  let postType;
  if (!isBlank(input.post_type)) {
    const raw = String(input.post_type).trim().toLowerCase();
    if (raw === POST_IMAGE || raw === '1') postType = 1;
    else if (raw === POST_VIDEO || raw === '2') postType = 2;
    else {
      throw invalidArgs(
        `--type 只能是「${POST_IMAGE}」或「${POST_VIDEO}」，收到：${String(input.post_type)}`,
      );
    }
  }

  /** @type {number | undefined} */
  let publishSite;
  if (!isBlank(input.site)) {
    const raw = String(input.site).trim().toLowerCase();
    if (raw === SITE_HOME || raw === '1') publishSite = 1;
    else if (raw === SITE_MARKET || raw === '2') publishSite = 2;
    else {
      throw invalidArgs(
        `site 只能是「${SITE_HOME}」或「${SITE_MARKET}」，收到：${String(input.site)}`,
      );
    }
  }

  const postId = isBlank(input.post_id) ? null : parsePositiveInt(input.post_id, 'post_id');
  // post_id 由插件跨页检索时，page / page_size 只影响首屏范围；非法值忽略并回退默认值，
  // 不让无关的分页参数阻断按 id 查询。
  const parsePageArg = (value, name, options) => {
    if (isBlank(value)) return undefined;
    if (postId === null) return parsePositiveInt(value, name, options);
    try {
      return parsePositiveInt(value, name, options);
    } catch {
      return undefined;
    }
  };
  const pageNum = parsePageArg(input.page, 'page') ?? 1;
  const pageSize =
    parsePageArg(input.page_size, 'page_size', { max: SUBMISSION_PAGE_SIZE_MAX }) ??
    SUBMISSION_PAGE_SIZE_DEFAULT;

  return {
    status,
    postType,
    publishSite,
    auditResult: submissionStatusToAuditResult(status),
    postId,
    pageNum,
    pageSize,
  };
}

/**
 * 审核状态推导：`statusText` 优先（已发布 / 审核中 / 发布失败，关键词见下），
 * 否则回退 `auditResult`（2 通过 / 1 待审核 / 3 拒绝），都不命中为 `unknown`。
 * @param {unknown} row
 */
export function deriveSubmissionStatus(row) {
  const source = row !== null && typeof row === 'object' ? row : {};
  const statusText = text(/** @type {Record<string, unknown>} */ (source).statusText);
  if (statusText.includes('已发布') || statusText.includes('通过')) return STATUS_PUBLISHED;
  if (statusText.includes('失败') || statusText.includes('拒绝')) return STATUS_FAILED;
  if (statusText.includes('审核')) return STATUS_REVIEWING;
  const audit = Number(/** @type {Record<string, unknown>} */ (source).auditResult);
  if (audit === AUDIT_APPROVED) return STATUS_PUBLISHED;
  if (audit === AUDIT_PENDING) return STATUS_REVIEWING;
  if (audit === AUDIT_REJECTED) return STATUS_FAILED;
  return STATUS_UNKNOWN;
}

/** 标签名称快照（后端是逗号分隔字符串）→ 去空后的名称数组。 */
export function normalizeTagNames(value) {
  if (Array.isArray(value)) return value.map((item) => text(item)).filter(Boolean);
  return text(value)
    .split(/[,，、]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** @param {unknown} value */
function toCount(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

/**
 * 后端 `AppPostMineDto` → 工具输出行：字段一次性归一，空 `rejectReason` 归一为 null。
 * 非对象行返回 null（调用方过滤掉）。
 * @param {unknown} row
 */
export function mapSubmissionRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
  const source = /** @type {Record<string, unknown>} */ (row);
  const id = Number(source.id);
  const postType = Number(source.postType);
  const publishSite = Number(source.publishSite);
  const auditResult = Number(source.auditResult);
  return {
    id: Number.isSafeInteger(id) && id > 0 ? id : null,
    title: text(source.title),
    summary: text(source.summary),
    postType: postType === 2 ? POST_VIDEO : postType === 1 ? POST_IMAGE : null,
    site: publishSite === 2 ? SITE_MARKET : publishSite === 1 ? SITE_HOME : null,
    status: deriveSubmissionStatus(source),
    statusText: text(source.statusText),
    auditResult:
      auditResult === AUDIT_PENDING ||
      auditResult === AUDIT_APPROVED ||
      auditResult === AUDIT_REJECTED
        ? auditResult
        : null,
    rejectReason: text(source.rejectReason) || null,
    rePublishable:
      source.rePublishable === true ||
      source.rePublishable === 1 ||
      source.rePublishable === '1' ||
      source.rePublishable === 'true',
    tagNames: normalizeTagNames(source.tagNames),
    coverImg: text(source.coverImg),
    // 组图 URL 列表（旧单封面帖为空数组）；列表输出里会用 compactSubmissionRow 折叠成 imageCount。
    images: Array.isArray(source.images)
      ? source.images.map((item) => text(item)).filter((item) => item !== '')
      : [],
    original: source.original === true || source.original === 1 || source.original === '1',
    originalFlag: Number.isFinite(Number(source.originalFlag)) ? Number(source.originalFlag) : null,
    categoryId:
      Number.isSafeInteger(Number(source.categoryId)) && Number(source.categoryId) > 0
        ? Number(source.categoryId)
        : null,
    categoryName: text(source.categoryName),
    topics: Array.isArray(source.topics)
      ? source.topics
          .filter((topic) => topic !== null && typeof topic === 'object' && !Array.isArray(topic))
          .map((topic) => ({ id: Number(topic.id) || null, name: text(topic.name) }))
          .filter((topic) => topic.name !== '')
      : [],
    videoUrl: text(source.videoUrl),
    gmtCreated: text(source.gmtCreated) || null,
    publishTime: text(source.publishTime) || null,
    readCount: toCount(source.readCount),
    likeCount: toCount(source.likeCount),
    commentCount: toCount(source.commentCount),
    collectCount: toCount(source.collectCount),
  };
}

/**
 * 列表输出用的紧凑行：`images`（最多 54 条长 URL）折叠成 `imageCount` + `coverImg`，
 * 避免一页 10 条就把工具输出顶到 30,000 字符上限；按 post_id 查单条时用完整行。
 * @param {Record<string, unknown>} row
 */
export function compactSubmissionRow(row) {
  const { images, ...rest } = row;
  return { ...rest, imageCount: Array.isArray(images) ? images.length : 0 };
}

/** @param {unknown} list */
export function mapSubmissionList(list) {
  return Array.isArray(list) ? list.map(mapSubmissionRow).filter((row) => row !== null) : [];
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
 * 只校验容器（fs 层的快速预检）；brand / 编码 / 宽高解析见 parseMp4Info。
 * @param {Uint8Array} bytes
 * @returns {'mp4' | null}
 */
export function sniffVideoExtension(bytes) {
  if (bytes.length < 8) return null;
  if (ascii(bytes, 4, 8) !== 'ftyp') return null;
  const size = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return size === 1 || size >= 8 ? 'mp4' : null;
}

/** 支持的视频编码 fourcc（H.264 / AVC；其他编码需要先转码，见 ffmpeg 指引）。 */
export const SUPPORTED_MP4_VIDEO_CODECS = ['avc1', 'avc3'];

/** @param {Uint8Array} bytes @param {number} offset */
function readUint32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

/**
 * 遍历 [start, end) 内的 ISO BMFF box（支持 64 位 extended size，遇到非法长度即停止）。
 * @param {Uint8Array} bytes @param {number} start @param {number} end
 * @returns {Array<{ type: string, dataStart: number, end: number }>}
 */
function childBoxes(bytes, start, end) {
  /** @type {Array<{ type: string, dataStart: number, end: number }>} */
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = readUint32BE(bytes, offset);
    const type = ascii(bytes, offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      const high = readUint32BE(bytes, offset + 8);
      const low = readUint32BE(bytes, offset + 12);
      size = high * 0x100000000 + low;
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) break;
    boxes.push({ type, dataStart: offset + header, end: offset + size });
    offset += size;
  }
  return boxes;
}

/**
 * 纯 JS 解析 MP4（ISO BMFF）：容器 / major brand、视频轨宽高（tkhd 的 16.16 定点数）、
 * 视频编码 fourcc（stsd 样本条目）。不依赖第三方库、不联网。
 * - major brand 为 `qt  ` 判为 MOV（container='mov'，isMp4=false）；
 * - 找不到 moov / stsd 时 width/height 为 null、codecs 为空数组（调用方再按显式参数兜底）。
 * @param {Uint8Array} input
 */
export function parseMp4Info(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  /** @type {{ isMp4: boolean, container: string, brand: string, compatibleBrands: string[], codecs: string[], width: number | null, height: number | null }} */
  const info = {
    isMp4: false,
    container: 'other',
    brand: '',
    compatibleBrands: [],
    codecs: [],
    width: null,
    height: null,
  };
  const top = childBoxes(bytes, 0, bytes.length);
  const ftyp = top.find((box) => box.type === 'ftyp');
  if (ftyp === undefined) return info;
  info.brand = ascii(bytes, ftyp.dataStart, Math.min(ftyp.dataStart + 4, ftyp.end));
  for (let cursor = ftyp.dataStart + 8; cursor + 4 <= ftyp.end; cursor += 4) {
    info.compatibleBrands.push(ascii(bytes, cursor, cursor + 4));
  }
  if (info.brand === 'qt  ') {
    info.container = 'mov';
    return info;
  }
  info.isMp4 = true;
  info.container = 'mp4';
  const moov = top.find((box) => box.type === 'moov');
  if (moov === undefined) return info;

  /** @type {Set<string>} */
  const codecs = new Set();
  for (const trak of childBoxes(bytes, moov.dataStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    let width = null;
    let height = null;
    let handler = '';
    /** @type {string[]} */
    const trackCodecs = [];
    for (const child of childBoxes(bytes, trak.dataStart, trak.end)) {
      if (child.type === 'tkhd') {
        const version = bytes[child.dataStart];
        const widthOffset = version === 1 ? 88 : 76;
        if (child.dataStart + widthOffset + 8 <= child.end) {
          const w = readUint32BE(bytes, child.dataStart + widthOffset) / 65536;
          const h = readUint32BE(bytes, child.dataStart + widthOffset + 4) / 65536;
          if (w >= 1 && h >= 1) {
            width = Math.round(w);
            height = Math.round(h);
          }
        }
      } else if (child.type === 'mdia') {
        for (const mdiaChild of childBoxes(bytes, child.dataStart, child.end)) {
          if (mdiaChild.type === 'hdlr' && mdiaChild.dataStart + 12 <= mdiaChild.end) {
            handler = ascii(bytes, mdiaChild.dataStart + 8, mdiaChild.dataStart + 12);
          } else if (mdiaChild.type === 'minf') {
            const stbl = childBoxes(bytes, mdiaChild.dataStart, mdiaChild.end).find(
              (box) => box.type === 'stbl',
            );
            const stsd =
              stbl === undefined
                ? undefined
                : childBoxes(bytes, stbl.dataStart, stbl.end).find((box) => box.type === 'stsd');
            if (stsd === undefined) continue;
            // stsd：version/flags(4) + entry_count(4) + 样本条目（size(4) + format(4) + …）
            let cursor = stsd.dataStart + 8;
            while (cursor + 8 <= stsd.end) {
              const entrySize = readUint32BE(bytes, cursor);
              const format = ascii(bytes, cursor + 4, cursor + 8);
              if (/^[A-Za-z0-9]{4}$/.test(format)) trackCodecs.push(format);
              if (entrySize < 8) break;
              cursor += entrySize;
            }
          }
        }
      }
    }
    // 视频轨：handler 为 vide 或带有效宽高（音轨宽高为 0）。
    if (handler === 'vide' || width !== null) {
      for (const codec of trackCodecs) codecs.add(codec);
      if (info.width === null && width !== null && height !== null) {
        info.width = width;
        info.height = height;
      }
    }
  }
  info.codecs = [...codecs];
  return info;
}

/** 检出 MP4 里的视频编码是否全在支持列表内（没有识别到编码时返回空数组：不据此拦截）。 */
export function unsupportedVideoCodecs(info) {
  if (info === null || typeof info !== 'object' || !Array.isArray(info.codecs)) return [];
  return info.codecs.filter((codec) => !SUPPORTED_MP4_VIDEO_CODECS.includes(codec));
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
