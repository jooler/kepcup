/**
 * 实研派投稿 CLI 的纯逻辑（无网络、无文件系统）。单元测试直接导入这里。
 *
 * 这些规则来自实研派 App 公开 API（`app.shiypai.com/wechat`，契约见
 * 实研派仓库 `app/desktop/docs/api/app-api.md` §3.3.12）：
 * - 登录：手机号 + 短信验证码换成员 JWT（`GET /wechat/auth/token?type=1`），
 *   后续请求头 `Authorization: <JWT 原文>`（没有 Bearer 前缀）；
 * - 投稿：`POST /wechat/post/submit`（**不传 userId**，发布者恒为当前登录用户），
 *   `postType` 图文=1 / 视频=2，`publishSite` 首页=1 / 市集=2；图文帖分两种形态：
 *   组图（`images` 有序数组，≤54 张，正文 `content` 是纯文本描述）与
 *   写长文（无 `images`：正文原文纯文本 `content` + 渲染好的页面图 `images` +
 *   `publishExt{source:'desktop-longform'}`）；`tagIds` 已废弃（后端写 NULL）；
 * - 类别：`GET /wechat/post/content-config` 给出 `categoryRequired`，
 *   `GET /wechat/post/category/list?site=1|2` 给出可用类别，`categoryId` 按站点校验；
 * - 封面与正文图片走 `/wechat/api/oss/info` 拿到的阿里云 OSS 直传签名。
 */

export const SITE_HOME = '首页';
export const SITE_MARKET = '市集';

export const POST_IMAGE = '图文';
export const POST_VIDEO = '视频';

export const TITLE_MAX = 255;
/** 后端 `PostSaveDto.summary` 上限 500（长文摘要同为 500）。 */
export const SUMMARY_MAX = 500;
export const CONTENT_MAX = 2_000_000;
/** 组图正文描述上限（实研派图文多图流程：正文描述 ≤1000 字，含 #话题）。 */
export const GALLERY_CONTENT_MAX = 1000;
/** 单帖组图上限（后端 `PostSaveDto.images @Size(max = 54)`；长文含封面共 54 页）。 */
export const IMAGES_MAX = 54;
/** 单个图片 URL 长度上限（后端 `images` 元素 @Size(max = 1024)）。 */
export const IMAGE_URL_MAX = 1024;
/** 投稿扩展信息（publishExt）长度上限。 */
export const PUBLISH_EXT_MAX = 20000;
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

/** 投稿形态：视频 / 组图（图文 + images）/ 写长文（图文 + 纯文字）。 */
export const MODE_VIDEO = 'video';
export const MODE_GALLERY = 'gallery';
export const MODE_LONGFORM = 'longform';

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
        '内容更长请改用写长文：不要传 images，插件会把正文排版成页面图投稿。',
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
    `declare_original 必须是布尔值（true / false），收到：${String(value)}`,
  );
}

/**
 * 投稿参数校验（不联网）。返回归一化后的值；正文在这一步还是 HTML / 纯文本（可能尚未上传图片）。
 * 形态：视频（video）/ 组图（gallery：图文 + images）/ 写长文（longform：图文 + 纯文字）。
 * @param {{
 *   postType: unknown,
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
      `帖子简介 / 摘要最多 ${SUMMARY_MAX} 个字符，当前 ${summary.length}（--summary）。`,
    );
  }
  const contentHtml = typeof input.contentHtml === 'string' ? input.contentHtml.trim() : '';
  const contentText = typeof input.contentText === 'string' ? input.contentText.trim() : '';
  const coverImg = text(input.coverImg);
  const videoUrl = text(input.videoUrl);
  const hasImages = input.hasImages === true;

  if (postType === POST_VIDEO) {
    if (contentHtml !== '' || contentText !== '') {
      throw new ToolError(
        'CONTENT_NOT_ALLOWED',
        '视频帖不需要正文：请把说明写进 --summary，不要传 --content / --content-html。',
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
    return {
      postType,
      mode: MODE_VIDEO,
      title,
      summary,
      contentHtml: '',
      contentText: '',
      coverImg,
      videoUrl,
      videoWidth: Number(input.videoWidth),
      videoHeight: Number(input.videoHeight),
    };
  }

  if (videoUrl !== '') {
    throw new ToolError(
      'VIDEO_NOT_ALLOWED',
      '图文帖不能带 --video；要发视频请把 --post-type 设为「视频」。',
    );
  }

  if (hasImages) {
    // 组图：正文只支持纯文本描述（≤1000 字）；--content-html 只保留给写长文的排版源
    // （详情页会同时展示组图与 HTML 正文导致内容重复，见实研派 longformPayload.ts）。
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
    return {
      postType,
      mode: MODE_GALLERY,
      title,
      summary,
      contentHtml: '',
      contentText: normalizeGalleryContentText(contentText),
      coverImg,
      videoUrl: '',
    };
  }

  // 写长文：纯文字稿件 → 排版成页面图投稿（正文在服务端保存为原文纯文本）。
  if (contentHtml === '' && contentText === '') {
    throw new ToolError(
      'MISSING_CONTENT',
      '缺少正文：请提供 --content / --content-file（Markdown，推荐）或 --content-html / --content-html-file；只想发图请传 --images。',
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
      '写长文（只给文字、没有 --images）时正文不支持插图：请把图片放进 --images 发组图帖，或从正文移除图片。',
    );
  }
  return {
    postType,
    mode: MODE_LONGFORM,
    title,
    summary,
    contentHtml,
    contentText,
    coverImg,
    videoUrl: '',
  };
}

/**
 * 组装 `POST /wechat/post/submit` 的 payload（字段与实研派 `PostSaveDto` 一致，见 app-api.md §3.3.12）。
 * 注意：没有 `userId`——发布者恒为当前登录用户；`tagIds` 已废弃，不再发送。
 * @param {{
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
 *   videoWidth?: number,
 *   videoHeight?: number,
 *   demands?: Array<{ img: string, amount: number | null, name: string, description: string, sort: number }>,
 *   draftId?: number | null,
 * }} input
 */
export function buildSubmitPayload(input) {
  const postType = normalizePostType(input.postType);
  const images = Array.isArray(input.images) ? input.images : [];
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
    declareOriginal: input.declareOriginal === true,
    allowCopy: input.allowCopy !== false,
  };
  const coverImg = text(input.coverImg);
  // 封面：coverImg 非空优先，为空时后端回退 images[0]；都没有就不传这个键。
  if (coverImg !== '') payload.coverImg = coverImg;
  if (images.length > 0) payload.images = images.map((url) => String(url));
  if (typeof input.categoryId === 'number') payload.categoryId = input.categoryId;
  if (typeof input.publishExt === 'string' && input.publishExt !== '') {
    payload.publishExt = input.publishExt;
  }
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
        `post_type 只能是「${POST_IMAGE}」或「${POST_VIDEO}」，收到：${String(input.post_type)}`,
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

/** CLI 侧分页常量别名（与插件 lib 的 SUBMISSION_PAGE_SIZE_* 同值）。 */
export const SUBMISSIONS_DEFAULT_PAGE_SIZE = SUBMISSION_PAGE_SIZE_DEFAULT;
export const SUBMISSIONS_MAX_PAGE_SIZE = SUBMISSION_PAGE_SIZE_MAX;
