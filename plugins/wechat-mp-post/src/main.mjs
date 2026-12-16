#!/usr/bin/env node
/**
 * 微信公众号投稿 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 每个「公众号条目」= 插件里的一个本地 MCP 实例；宿主把实例字段（备注、AppID、
 * AppSecret、默认作者）注入为环境变量。一个条目只对应一个公众号；多公众号由用户
 * 在扩展中心添加多个条目、分别绑定给 Bot 实现。
 *
 * 所有微信接口经 api.mjs 用 Node fetch 直接调用（不经过渲染层）；AppSecret 与
 * access_token 只存在于本进程内存与插件私有缓存中，不回显到工具结果或错误消息。
 */
import readline from 'node:readline';
import { WechatApi, DEFAULT_BASE_URL } from './api.mjs';
import {
  AUTHOR_MAX,
  CONTENT_MAX_CHARS,
  DRAFT_BATCH_COUNT_MAX,
  DIGEST_MAX,
  TITLE_MAX,
  ToolError,
  describePublishStatus,
  maskAppId,
  rawText,
  redactSecrets,
  text,
} from './lib.mjs';
import {
  analyzeImages,
  replaceImageSrcs,
  validateArticleMeta,
  validateHtml,
} from './html.mjs';
import { loadImageSource } from './images.mjs';
import { defaultStateDir, TokenStore } from './session.mjs';

const SERVER_NAME = 'wechat-mp-post';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_FALLBACK = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

const config = {
  note: text(process.env.WECHAT_MP_NOTE),
  appId: text(process.env.WECHAT_MP_APP_ID),
  appSecret: text(process.env.WECHAT_MP_APP_SECRET),
  defaultAuthor: text(process.env.WECHAT_MP_DEFAULT_AUTHOR),
  apiBase: text(process.env.WECHAT_MP_API_BASE) || DEFAULT_BASE_URL,
  stateDir: text(process.env.WECHAT_MP_STATE_DIR) || defaultStateDir(),
};

/** @param {string} line */
function debug(line) {
  if (process.env.WECHAT_MP_DEBUG === '1') process.stderr.write(`[wechat-mp] ${line}\n`);
}

const tokenStore = new TokenStore({ dir: config.stateDir });
const api = new WechatApi({
  appId: config.appId,
  appSecret: config.appSecret,
  baseUrl: config.apiBase,
  tokenStore,
  log: debug,
});

/** @param {unknown} error */
function errorText(error) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/** 条目备注在工具描述里露出来，Bot 才能在多个公众号之间选对。 */
function entryPrefix() {
  if (config.note !== '') return `当前公众号：${config.note}。`;
  return config.appId === ''
    ? '当前公众号条目尚未配置。'
    : `当前公众号（未填备注，AppID ${maskAppId(config.appId)}）。`;
}

function requireCredentials() {
  if (config.appId === '' || config.appSecret === '') {
    throw new ToolError(
      'NOT_CONFIGURED',
      '这个公众号条目还没有填写 AppID / AppSecret。请让用户打开「扩展中心 → 已安装 → 微信公众号投稿 → 管理」编辑该条目，填好保存后再试。',
    );
  }
  if (!/^wx[0-9a-zA-Z]{8,}$/.test(config.appId)) {
    throw new ToolError(
      'APPID_INVALID',
      `条目里的 AppID（${maskAppId(config.appId)}）看起来不是公众号 AppID（应以 wx 开头）。请到微信公众平台 → 设置与开发 → 基本配置核对后更新条目。`,
    );
  }
}

// --- 参数读取 ---------------------------------------------------------------------

function requireStringArg(args, key, label) {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolError('INVALID_ARGS', `缺少必填参数 ${key}（${label}）。`);
  }
  return value.trim();
}

function optionalStringArg(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是字符串。`);
  }
  return value.trim();
}

function optionalIntArg(args, key, label, { min, max, fallback }) {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是整数。`);
  }
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    throw new ToolError(
      'INVALID_ARGS',
      `参数 ${key}（${label}）超出范围（${min ?? '-∞'} ~ ${max ?? '+∞'}）。`,
    );
  }
  return value;
}

function optionalBoolArg(args, key, label, fallback) {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是 true / false。`);
  }
  return value;
}

function optionalFlag01(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (value !== 0 && value !== 1) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）只能是 0 或 1。`);
  }
  return value;
}

// --- 校验 -------------------------------------------------------------------------

function dedupeFindings(items) {
  const seen = new Set();
  const output = [];
  for (const item of items) {
    const key = `${item.code}\u0000${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(item);
  }
  return output;
}

function displaySource(src, srcType) {
  if (srcType === 'data') {
    const prefix = src.slice(0, src.indexOf(',') + 1);
    return `${prefix}…(${src.length} 字符)`;
  }
  return src.length > 160 ? `${src.slice(0, 157)}…` : src;
}

/**
 * 解析 `<img src>` 并检查图片可读性 / 格式 / 大小（不联网、不上传）。
 * @param {string} content
 */
async function inspectContentImages(content) {
  const images = analyzeImages(content);
  const errors = [];
  const warnings = [];
  const report = [];
  const loadedSources = new Map();

  for (const image of images) {
    const label = displaySource(image.src, image.srcType);
    if (image.srcType === 'missing') {
      errors.push({ code: 'image_missing_src', message: `<img> 缺少 src（alt="${image.alt}"）。` });
      report.push({ srcType: image.srcType, src: '', status: 'error', message: '缺少 src' });
      continue;
    }
    if (image.srcType === 'relative') {
      errors.push({
        code: 'image_relative_path',
        message: `正文图片使用了相对路径「${label}」：请改用本机绝对路径或 data URI，插件会在创建草稿时上传并替换。`,
      });
      report.push({ srcType: image.srcType, src: label, status: 'error', message: '需要绝对路径' });
      continue;
    }
    if (image.srcType === 'remote') {
      if (/^https?:\/\/[^/]*mmbiz\.qpic\.cn\//i.test(image.src)) {
        report.push({ srcType: 'remote', src: label, status: 'ok', message: '已是微信图床地址' });
      } else {
        const message =
          '正文图片使用了外部 http(s) 链接：微信会过滤非「上传图文消息内的图片」接口返回的外站图片。请改成本机绝对路径或 data URI，让插件上传并替换。';
        warnings.push({ code: 'external_image_url', message: `${message}（${label}）` });
        report.push({ srcType: 'remote', src: label, status: 'warning', message });
      }
      continue;
    }
    // local / data：读取检查（同一 src 只检查一次）
    let result = loadedSources.get(image.src);
    if (result === undefined) {
      try {
        const loaded = await loadImageSource(image.src, { kind: 'content' });
        result = { ok: true, bytes: loaded.bytes, mime: loaded.mime };
      } catch (error) {
        result = { ok: false, message: errorText(error) };
      }
      loadedSources.set(image.src, result);
    }
    if (result.ok) {
      report.push({
        srcType: image.srcType,
        src: label,
        status: 'ok',
        message: `将上传（${result.mime}，${(result.bytes / 1024).toFixed(1)} KB）`,
      });
    } else {
      errors.push({
        code: 'image_invalid',
        message: `正文图片无法使用：${result.message}（${label}）`,
      });
      report.push({ srcType: image.srcType, src: label, status: 'error', message: result.message });
    }
  }
  return { images: report, errors: dedupeFindings(errors), warnings: dedupeFindings(warnings) };
}

/**
 * 校验一篇图文（元数据 + HTML + 图片）。
 * @param {{ contentHtml: string, title?: unknown, author?: unknown, digest?: unknown, contentSourceUrl?: unknown, requireTitle?: boolean }} input
 */
async function validateContentInput(input) {
  const contentHtml = rawText(input.contentHtml);
  const htmlResult = validateHtml(contentHtml);
  const metaResult = validateArticleMeta({
    title: input.title,
    author: input.author,
    digest: input.digest,
    contentSourceUrl: input.contentSourceUrl,
    requireTitle: input.requireTitle === true,
  });
  const imageResult = await inspectContentImages(contentHtml);
  const errors = dedupeFindings([...metaResult.errors, ...htmlResult.errors, ...imageResult.errors]);
  const warnings = dedupeFindings([
    ...metaResult.warnings,
    ...htmlResult.warnings,
    ...imageResult.warnings,
  ]);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    metadata: {
      titleChars: typeof input.title === 'string' ? input.title.trim().length : 0,
      authorChars: typeof input.author === 'string' ? input.author.trim().length : 0,
      digestChars: typeof input.digest === 'string' ? input.digest.trim().length : 0,
      contentChars: htmlResult.stats.chars,
      contentBytes: htmlResult.stats.bytes,
    },
    stats: htmlResult.stats,
    colors: htmlResult.colors,
    images: imageResult.images,
  };
}

async function validateContentTool(args) {
  const contentHtml = rawText(args.content_html);
  if (contentHtml.trim() === '') {
    throw new ToolError('INVALID_ARGS', '缺少必填参数 content_html（正文 HTML）。');
  }
  return JSON.stringify(
    {
      account: { note: config.note, appId: maskAppId(config.appId) },
      ...(await validateContentInput({
        contentHtml,
        title: args.title,
        author: args.author,
        digest: args.digest,
        contentSourceUrl: args.content_source_url,
      })),
      limits: {
        titleMaxChars: TITLE_MAX,
        authorMaxChars: AUTHOR_MAX,
        digestMaxChars: DIGEST_MAX,
        contentMaxChars: CONTENT_MAX_CHARS,
        contentImageMaxBytes: 1024 * 1024,
        coverImageMaxBytes: 10 * 1024 * 1024,
      },
    },
    null,
    2,
  );
}

// --- 正文图片上传与替换 ------------------------------------------------------------

/**
 * 把正文里本机 / data URI 图片上传到微信并替换成微信返回的 URL。
 * 同一 src 只上传一次；外部 http(s) 链接保持原样（校验阶段已警告）。
 * @param {string} content
 * @param {AbortSignal} signal
 */
async function processContentImages(content, signal) {
  const images = analyzeImages(content);
  const replacements = new Map();
  const uploads = [];
  for (const image of images) {
    if (image.srcType !== 'local' && image.srcType !== 'data') continue;
    if (replacements.has(image.src)) continue;
    const loaded = await loadImageSource(image.src, { kind: 'content' });
    const result = await api.uploadContentImage(loaded, signal);
    const url = text(result.url);
    if (url === '') {
      throw new ToolError('UPLOAD_FAILED', '上传正文图片后微信没有返回图片 URL，请稍后重试。');
    }
    replacements.set(image.src, url);
    uploads.push({
      filename: loaded.filename,
      mime: loaded.mime,
      bytes: loaded.bytes,
      url,
    });
  }
  return {
    content: replacements.size === 0 ? content : replaceImageSrcs(content, replacements),
    uploads,
  };
}

/**
 * 校验并通过（可选）上传封面，返回 thumb_media_id。
 * @param {Record<string, unknown>} args
 * @param {{ requireCover: boolean, signal: AbortSignal }} options
 */
async function resolveCover(args, options) {
  const coverImage = optionalStringArg(args, 'cover_image', '封面图片');
  const providedThumb = optionalStringArg(args, 'thumb_media_id', '封面永久素材 ID');
  if (coverImage !== undefined && coverImage !== '' && providedThumb !== undefined && providedThumb !== '') {
    throw new ToolError('INVALID_ARGS', 'cover_image 与 thumb_media_id 只能传一个：要么上传新封面，要么复用已有永久素材 ID。');
  }
  if (coverImage !== undefined && coverImage !== '') {
    const loaded = await loadImageSource(coverImage, { kind: 'cover' });
    const result = await api.uploadCoverImage(loaded, options.signal);
    const mediaId = text(result.media_id);
    if (mediaId === '') {
      throw new ToolError('UPLOAD_FAILED', '上传封面后微信没有返回 media_id，请稍后重试。');
    }
    return {
      thumbMediaId: mediaId,
      uploaded: {
        filename: loaded.filename,
        mime: loaded.mime,
        bytes: loaded.bytes,
        media_id: mediaId,
        url: text(result.url),
      },
    };
  }
  if (providedThumb !== undefined && providedThumb !== '') {
    return { thumbMediaId: providedThumb, uploaded: null };
  }
  if (options.requireCover) {
    throw new ToolError(
      'COVER_REQUIRED',
      '图文草稿必须有封面：请传 cover_image（本机绝对路径或 data URI，插件会先上传成永久素材并拿 thumb_media_id）或已有永久素材的 thumb_media_id。',
    );
  }
  return { thumbMediaId: undefined, uploaded: null };
}

/**
 * 校验 HTML 并把准备逻辑复用到 create_draft / update_draft。
 * @param {Record<string, unknown>} args
 * @param {{ requireCover: boolean, signal: AbortSignal }} options
 */
async function prepareArticle(args, options) {
  requireCredentials();
  const title = requireStringArg(args, 'title', `标题，≤${TITLE_MAX} 字`);
  const contentRaw = args.content_html;
  if (typeof contentRaw !== 'string' || contentRaw.trim() === '') {
    throw new ToolError(
      'INVALID_ARGS',
      '缺少必填参数 content_html（正文 HTML；必须使用 HTML + 内联 style，不能是 Markdown 或纯文本）。',
    );
  }
  const contentHtml = contentRaw;
  const authorArg = optionalStringArg(args, 'author', '作者');
  const digestArg = optionalStringArg(args, 'digest', '摘要');
  const sourceUrlArg = optionalStringArg(args, 'content_source_url', '原文链接');
  const needOpenComment = optionalFlag01(args, 'need_open_comment', '是否打开评论');
  const onlyFansCanComment = optionalFlag01(args, 'only_fans_can_comment', '是否仅粉丝可评论');

  const validation = await validateContentInput({
    contentHtml,
    title,
    author: authorArg ?? config.defaultAuthor,
    digest: digestArg,
    contentSourceUrl: sourceUrlArg,
    requireTitle: true,
  });
  if (!validation.ok) {
    const lines = validation.errors.map((item) => `- ${item.message}`).join('\n');
    throw new ToolError(
      'CONTENT_INVALID',
      `内容校验未通过，请先在本地修正（可调用 validate_content 复查）：\n${lines}`,
    );
  }

  const processed = await processContentImages(contentHtml, options.signal);
  const cover = await resolveCover(args, options);

  const author = (authorArg ?? config.defaultAuthor).trim();
  const digest = (digestArg ?? '').trim();
  const sourceUrl = (sourceUrlArg ?? '').trim();
  /** @type {Record<string, unknown>} */
  const article = {
    article_type: 'news',
    title,
    content: processed.content,
  };
  if (author !== '') article.author = author;
  if (digest !== '') article.digest = digest;
  if (sourceUrl !== '') article.content_source_url = sourceUrl;
  if (cover.thumbMediaId !== undefined) article.thumb_media_id = cover.thumbMediaId;
  if (needOpenComment !== undefined) article.need_open_comment = needOpenComment;
  if (onlyFansCanComment !== undefined) article.only_fans_can_comment = onlyFansCanComment;

  return {
    article,
    title,
    author,
    digest,
    content: processed.content,
    validation,
    uploads: processed.uploads,
    coverUploaded: cover.uploaded,
    thumbMediaId: cover.thumbMediaId,
  };
}

// --- 工具实现 ---------------------------------------------------------------------

function accountInfo() {
  return { note: config.note, appId: maskAppId(config.appId), defaultAuthor: config.defaultAuthor };
}

const CONTENT_RULES = {
  format: '正文必须是 HTML（不能是 Markdown / 纯文本）；所有样式写在元素的内联 style="..." 里。',
  forbidden: [
    'class 属性（微信会去掉 class 与样式表）',
    '<style> / <link> 外链 CSS / <script> / iframe / object / embed / form',
    '事件属性（onclick 等）与 javascript: 链接',
  ],
  bodyTextColor:
    '正文主体文字颜色不要自己设置（不要把 color 写在最外层容器、普通 <p>/<li> 上），交给微信按亮色 / 暗色模式自动适配。',
  accentColors:
    '标题、强调、引用、代码等局部设色必须同时在亮色（白底）与暗色（≈#181818）背景下清晰可读：目标对比度 ≥3:1；避免纯黑 #000、纯白 #fff、很浅的灰（如 #999 / #aaa）和很深的颜色。可先用 validate_content 的颜色对比度报告检查。',
  beautify:
    '必须做必要的排版美化：章节标题大号 / 加粗 + 装饰细节（左边框、序号、间距）；引用块、代码块、行内代码、强调、列表、分割线、图片说明、留白节奏都要有方案。',
  guideNote: '排版指南只是建议，可以根据文章内容做自定义美化，不是必须逐条遵守。',
  images:
    '正文图片写本机绝对路径或 data URI（jpg/png，<1MB），插件上传后自动替换为微信 URL；外部 http(s) 图片会被微信过滤。封面用 cover_image（jpg/png/bmp/gif，≤10MB）或已有永久素材 thumb_media_id。',
  workflow: [
    '1. get_account_context 核对当前公众号条目（多公众号时确认备注与用户指定的目标一致）',
    '2. 生成 HTML 后调用 validate_content，修掉 errors、评估 warnings（含颜色对比度）',
    '3. create_draft 创建草稿（自动上传正文图片与封面）',
    '4. get_draft 复核草稿标题 / 摘要 / 正文字数',
    '5. 发布前向用户复述目标公众号与标题并取得明确确认，再调用 publish_draft',
    '6. get_freepublish_status 查询结果（发布可能因平台审核失败）',
  ],
};

async function getAccountContext(signal) {
  const base = {
    account: accountInfo(),
    status: 'unknown',
    tokenCache: { cached: false, expiresAt: null },
    contentRules: CONTENT_RULES,
    limits: {
      titleMaxChars: TITLE_MAX,
      authorMaxChars: AUTHOR_MAX,
      digestMaxChars: DIGEST_MAX,
      contentMaxChars: CONTENT_MAX_CHARS,
      contentImageMaxBytes: 1024 * 1024,
      coverImageMaxBytes: 10 * 1024 * 1024,
    },
  };
  try {
    requireCredentials();
  } catch (error) {
    return JSON.stringify(
      {
        ...base,
        status: 'not_configured',
        message: errorText(error),
      },
      null,
      2,
    );
  }
  try {
    base.tokenCache = await api.peekToken();
    const count = await api.draftCount(signal);
    return JSON.stringify(
      {
        ...base,
        status: 'ok',
        tokenCache: await api.peekToken(),
        connectivity: {
          ok: true,
          draftCount: Number(count.total_count) || 0,
        },
        message: 'Token 获取成功，微信接口连通正常。',
      },
      null,
      2,
    );
  } catch (error) {
    const isIpWhitelist = error instanceof ToolError && error.hint === 'IP_WHITELIST';
    const errcode = error && typeof error === 'object' && 'errcode' in error ? error.errcode : undefined;
    const ip = error && typeof error === 'object' && 'ip' in error ? error.ip : undefined;
    return JSON.stringify(
      {
        ...base,
        status: isIpWhitelist ? 'ip_whitelist_blocked' : 'error',
        connectivity: {
          ok: false,
          ...(ip !== undefined ? { ip } : {}),
          ...(errcode !== undefined ? { errcode } : {}),
        },
        message: api.redact(errorText(error)),
      },
      null,
      2,
    );
  }
}

async function uploadContentImageTool(args, signal) {
  requireCredentials();
  const source = requireStringArg(args, 'image', '本机图片绝对路径或 data URI');
  const loaded = await loadImageSource(source, { kind: 'content' });
  const result = await api.uploadContentImage(loaded, signal);
  const url = text(result.url);
  if (url === '') throw new ToolError('UPLOAD_FAILED', '上传正文图片后微信没有返回图片 URL。');
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      url,
      image: { mime: loaded.mime, bytes: loaded.bytes, filename: loaded.filename },
      note: '这是正文内图片地址，可放进 <img src="...">；create_draft 会自动上传并替换正文里的本机图片，通常不需要单独调用本工具。',
    },
    null,
    2,
  );
}

async function uploadCoverImageTool(args, signal) {
  requireCredentials();
  const source = requireStringArg(args, 'image', '本机封面图绝对路径或 data URI');
  const loaded = await loadImageSource(source, { kind: 'cover' });
  const result = await api.uploadCoverImage(loaded, signal);
  const mediaId = text(result.media_id);
  if (mediaId === '') throw new ToolError('UPLOAD_FAILED', '上传封面后微信没有返回 media_id。');
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      media_id: mediaId,
      thumb_media_id: mediaId,
      url: text(result.url),
      image: { mime: loaded.mime, bytes: loaded.bytes, filename: loaded.filename },
      note: '把 media_id 作为 thumb_media_id 传给 create_draft；也可以直接把封面传给 create_draft 的 cover_image 自动上传。',
    },
    null,
    2,
  );
}

async function createDraftTool(args, signal) {
  const prepared = await prepareArticle(args, { requireCover: true, signal });
  const result = await api.addDraft(prepared.article, signal);
  const mediaId = text(result.media_id);
  if (mediaId === '') throw new ToolError('DRAFT_CREATE_FAILED', '微信没有返回草稿 media_id，请稍后重试。');
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      media_id: mediaId,
      article: {
        title: prepared.title,
        author: prepared.author,
        digest: prepared.digest,
        contentChars: prepared.content.length,
        contentBytes: Buffer.byteLength(prepared.content, 'utf8'),
        thumbMediaId: prepared.thumbMediaId,
      },
      uploadedContentImages: prepared.uploads,
      uploadedCover: prepared.coverUploaded,
      warnings: prepared.validation.warnings,
      next: '草稿已进入公众号草稿箱（未发布）。可调用 get_draft 复核；发布前向用户复述目标公众号与标题并取得明确确认，再调用 publish_draft。',
    },
    null,
    2,
  );
}

async function getDraftTool(args, signal) {
  requireCredentials();
  const mediaId = requireStringArg(args, 'media_id', '草稿 media_id');
  const includeContent = optionalBoolArg(args, 'include_content', '是否返回正文 HTML', false);
  const payload = await api.getDraft(mediaId, signal);
  const news = Array.isArray(payload.news_item) ? payload.news_item : [];
  const articles = news.map((item) => {
    const summary = {
      article_type: text(item.article_type) || 'news',
      title: text(item.title),
      author: text(item.author),
      digest: text(item.digest),
      content_source_url: text(item.content_source_url),
      thumb_media_id: text(item.thumb_media_id),
      url: text(item.url),
      contentChars: typeof item.content === 'string' ? item.content.length : 0,
    };
    if (includeContent) summary.content = typeof item.content === 'string' ? item.content : '';
    return summary;
  });
  return JSON.stringify(
    { ok: true, account: accountInfo(), media_id: mediaId, articles },
    null,
    2,
  );
}

async function listDraftsTool(args, signal) {
  requireCredentials();
  const offset = optionalIntArg(args, 'offset', '起始偏移', { min: 0, fallback: 0 });
  const count = optionalIntArg(args, 'count', '返回数量', {
    min: 1,
    max: DRAFT_BATCH_COUNT_MAX,
    fallback: 10,
  });
  const noContent = optionalBoolArg(args, 'no_content', '是否省略正文', true);
  const payload = await api.batchGetDrafts({ offset, count, noContent }, signal);
  const items = (Array.isArray(payload.item) ? payload.item : []).map((item) => {
    const news = Array.isArray(item.content?.news_item) ? item.content.news_item : [];
    return {
      media_id: text(item.media_id),
      update_time: Number(item.update_time) || null,
      update_time_iso: Number(item.update_time)
        ? new Date(Number(item.update_time) * 1000).toISOString()
        : null,
      articles: news.map((article) => ({
        title: text(article.title),
        author: text(article.author),
        digest: text(article.digest),
        article_type: text(article.article_type) || 'news',
        url: text(article.url),
        thumb_media_id: text(article.thumb_media_id),
        contentChars: typeof article.content === 'string' ? article.content.length : 0,
      })),
    };
  });
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      offset,
      count,
      total_count: Number(payload.total_count) || 0,
      item_count: Number(payload.item_count) || items.length,
      items,
    },
    null,
    2,
  );
}

async function updateDraftTool(args, signal) {
  requireCredentials();
  const mediaId = requireStringArg(args, 'media_id', '草稿 media_id');
  const index = optionalIntArg(args, 'index', '文章序号（第一篇为 0）', { min: 0, fallback: 0 });
  const prepared = await prepareArticle(args, { requireCover: false, signal });
  await api.updateDraft(mediaId, index, prepared.article, signal);
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      media_id: mediaId,
      index,
      article: {
        title: prepared.title,
        author: prepared.author,
        digest: prepared.digest,
        contentChars: prepared.content.length,
        thumbMediaId: prepared.thumbMediaId ?? null,
      },
      uploadedContentImages: prepared.uploads,
      uploadedCover: prepared.coverUploaded,
      warnings: prepared.validation.warnings,
      note:
        prepared.thumbMediaId === undefined
          ? '未传新封面（cover_image / thumb_media_id 都为空），微信可能保留或清空原封面；需要确保封面时请一并传入。'
          : '封面已更新。',
    },
    null,
    2,
  );
}

async function deleteDraftTool(args, signal) {
  requireCredentials();
  const mediaId = requireStringArg(args, 'media_id', '草稿 media_id');
  await api.deleteDraft(mediaId, signal);
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      deleted_media_id: mediaId,
      warning: '草稿已删除，此操作不可撤销。',
    },
    null,
    2,
  );
}

async function publishDraftTool(args, signal) {
  requireCredentials();
  const mediaId = requireStringArg(args, 'media_id', '草稿 media_id');
  const payload = await api.submitPublish(mediaId, signal);
  const publishId = text(payload.publish_id);
  if (publishId === '') {
    throw new ToolError('PUBLISH_SUBMIT_FAILED', '微信没有返回 publish_id，发布任务可能未提交成功。');
  }
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      media_id: mediaId,
      publish_id: publishId,
      msg_data_id: text(payload.msg_data_id),
      status: 'submitted',
      message:
        '发布任务已提交（不代表已发布成功）。文章发布后会公开可见，且可能因原创声明或平台审核失败；请调用 get_freepublish_status 查询结果。',
    },
    null,
    2,
  );
}

async function getPublishStatusTool(args, signal) {
  requireCredentials();
  const publishId = requireStringArg(args, 'publish_id', '发布任务 publish_id');
  const payload = await api.getPublishStatus(publishId, signal);
  const statusCode = Number(payload.publish_status);
  const statusInfo = describePublishStatus(statusCode);
  const detail = payload.article_detail;
  const items = Array.isArray(detail?.item) ? detail.item : [];
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      publish_id: text(payload.publish_id) || publishId,
      publish_status: Number.isFinite(statusCode) ? statusCode : null,
      status_label: statusInfo.label,
      state: statusInfo.state,
      success: statusInfo.state === 'success',
      pending: statusInfo.state === 'pending',
      failed: statusInfo.state === 'failed',
      message: statusInfo.message,
      article_id: text(payload.article_id),
      article_urls: items.map((item) => ({
        idx: Number(item.idx) || null,
        article_url: text(item.article_url),
      })),
      fail_idx: Array.isArray(payload.fail_idx) ? payload.fail_idx : [],
    },
    null,
    2,
  );
}

async function listPublishedTool(args, signal) {
  requireCredentials();
  const offset = optionalIntArg(args, 'offset', '起始偏移', { min: 0, fallback: 0 });
  const count = optionalIntArg(args, 'count', '返回数量', {
    min: 1,
    max: DRAFT_BATCH_COUNT_MAX,
    fallback: 10,
  });
  const noContent = optionalBoolArg(args, 'no_content', '是否省略正文', true);
  const payload = await api.batchGetPublished({ offset, count, noContent }, signal);
  const items = (Array.isArray(payload.item) ? payload.item : []).map((item) => {
    const news = Array.isArray(item.content?.news_item) ? item.content.news_item : [];
    return {
      article_id: text(item.article_id),
      update_time: Number(item.update_time) || null,
      update_time_iso: Number(item.update_time)
        ? new Date(Number(item.update_time) * 1000).toISOString()
        : null,
      articles: news.map((article) => ({
        title: text(article.title),
        author: text(article.author),
        digest: text(article.digest),
        url: text(article.url),
        thumb_url: text(article.thumb_url),
        is_deleted: article.is_deleted === true,
        contentChars: typeof article.content === 'string' ? article.content.length : 0,
      })),
    };
  });
  return JSON.stringify(
    {
      ok: true,
      account: accountInfo(),
      offset,
      count,
      total_count: Number(payload.total_count) || 0,
      item_count: Number(payload.item_count) || items.length,
      items,
    },
    null,
    2,
  );
}

// --- 工具清单 ---------------------------------------------------------------------

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };
const READ_ONLY_LOCAL = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const HTML_RULES_SHORT =
  '正文必须是 HTML 且所有样式写内联 style（不能用 class / <style> / 外链 CSS / 脚本）；主体文字不要设置 color（交给微信亮/暗色适配），强调/标题/引用/代码等局部设色须在亮暗背景下都清晰；必须做排版美化。';

const TOOLS = [
  {
    name: 'get_account_context',
    description:
      `读取当前公众号条目的信息（备注、脱敏 AppID、默认作者）、微信接口连通性与 token 状态（失败时给出 IP 白名单等指引），并返回正文规范与投稿流程摘要。${entryPrefix()}` +
      '每次投稿前先调用它；多公众号场景先核对备注并确认用户指的是哪个公众号。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: 'validate_content',
    description:
      `检查待投稿内容是否符合公众号要求（不写草稿、不上传）：元数据长度、HTML 合法性、内联样式、颜色对比度、本机图片可读性与格式大小。${entryPrefix()}` +
      `${HTML_RULES_SHORT} 返回 errors（必须修）与 warnings（建议修）；创建草稿前先调用它。`,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: `标题（≤${TITLE_MAX} 字）。` },
        author: { type: 'string', description: `作者（≤${AUTHOR_MAX} 字），不传则按条目默认作者。` },
        digest: { type: 'string', description: `摘要（≤${DIGEST_MAX} 字），不传则微信抓取正文前 54 字。` },
        content_html: {
          type: 'string',
          description: `正文 HTML（必填），样式内联；禁止 class / <style> / <script>；主体文字不设 color。`,
        },
        content_source_url: { type: 'string', description: '「阅读原文」链接（http/https）。' },
      },
      required: ['content_html'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_LOCAL,
  },
  {
    name: 'upload_content_image',
    description:
      `上传一张正文内图片到当前公众号的微信图床，返回可嵌入 <img src> 的微信 URL。${entryPrefix()}` +
      '支持本机绝对路径或 data URI（jpg/png，小于 1MB）；不下载远程图片。create_draft 会自动上传正文里的本机图片并替换 src，通常无需单独调用本工具。',
    inputSchema: {
      type: 'object',
      properties: {
        image: {
          type: 'string',
          description: '图片：本机绝对路径（如 /Users/you/a.png）或 data:image/png;base64,... URI；jpg/png，<1MB。',
        },
      },
      required: ['image'],
      additionalProperties: false,
    },
    annotations: WRITE,
  },
  {
    name: 'upload_cover_image',
    description:
      `上传封面图到当前公众号的永久素材库，返回 thumb_media_id（即 media_id）与图片 URL。${entryPrefix()}` +
      '支持本机绝对路径或 data URI（jpg/png/bmp/gif，≤10MB）；不下载远程图片。也可直接在 create_draft 传 cover_image 自动完成。',
    inputSchema: {
      type: 'object',
      properties: {
        image: {
          type: 'string',
          description: '封面图片：本机绝对路径或 data URI；jpg/png/bmp/gif，≤10MB。',
        },
      },
      required: ['image'],
      additionalProperties: false,
    },
    annotations: WRITE,
  },
  {
    name: 'create_draft',
    description:
      `在当前公众号草稿箱创建一篇图文草稿（不发布）。${entryPrefix()}` +
      `${HTML_RULES_SHORT} 会先校验内容（errors 会拒绝并列出原因），自动上传正文里的本机 / data URI 图片并替换为微信 URL；封面用 cover_image 自动上传为永久素材，或传已有 thumb_media_id。` +
      `需要 title（≤${TITLE_MAX} 字）、content_html、封面；author（≤${AUTHOR_MAX} 字，缺省用条目默认作者）、digest（≤${DIGEST_MAX} 字）可选。`,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: `标题（≤${TITLE_MAX} 字）。` },
        author: { type: 'string', description: `作者（≤${AUTHOR_MAX} 字）；不传则用条目默认作者。` },
        digest: { type: 'string', description: `摘要（≤${DIGEST_MAX} 字）；不传则微信抓取正文前 54 字。` },
        content_html: {
          type: 'string',
          description: '正文 HTML（必填）：样式全部内联 style，禁止 class / <style> / 外链 CSS / 脚本；主体文字不设 color；图片可用本机绝对路径或 data URI。',
        },
        cover_image: {
          type: 'string',
          description: '封面图：本机绝对路径或 data URI（jpg/png/bmp/gif，≤10MB），插件会先上传为永久素材；与 thumb_media_id 二选一。',
        },
        thumb_media_id: {
          type: 'string',
          description: '已有永久素材的 thumb_media_id（封面）；与 cover_image 二选一。',
        },
        content_source_url: { type: 'string', description: '「阅读原文」链接（http/https，≤1KB）。' },
        need_open_comment: { type: 'number', enum: [0, 1], description: '是否打开评论：1 打开，0 不打开（默认）。' },
        only_fans_can_comment: {
          type: 'number',
          enum: [0, 1],
          description: '是否仅粉丝可评论：1 是，0 否（默认）。',
        },
      },
      required: ['title', 'content_html'],
      additionalProperties: false,
    },
    annotations: WRITE,
  },
  {
    name: 'get_draft',
    description:
      `按 media_id 查看当前公众号的草稿详情（标题、作者、摘要、封面 media_id、临时链接、正文字数）。${entryPrefix()}` +
      '创建草稿后可用它复核；include_content=true 时返回正文 HTML（可能较长）。',
    inputSchema: {
      type: 'object',
      properties: {
        media_id: { type: 'string', description: '草稿 media_id。' },
        include_content: { type: 'boolean', description: '是否返回正文 HTML，默认 false。' },
      },
      required: ['media_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'list_drafts',
    description:
      `分页列出当前公众号草稿箱里的草稿（draft/batchget）。${entryPrefix()}` +
      `count 取值 1–${DRAFT_BATCH_COUNT_MAX}；默认不返回正文（no_content=true）。`,
    inputSchema: {
      type: 'object',
      properties: {
        offset: { type: 'number', description: '起始偏移，默认 0。' },
        count: { type: 'number', description: `返回数量（1–${DRAFT_BATCH_COUNT_MAX}），默认 10。` },
        no_content: { type: 'boolean', description: '是否省略正文，默认 true。' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'update_draft',
    description:
      `更新当前公众号的一篇草稿（draft/update，index 默认 0）。${entryPrefix()}` +
      `${HTML_RULES_SHORT} 更新是整篇覆盖：请把要保留的 title / content_html / author / digest / content_source_url 都传上；封面可传 cover_image 或 thumb_media_id，都不传则沿用微信默认。`,
    inputSchema: {
      type: 'object',
      properties: {
        media_id: { type: 'string', description: '要更新的草稿 media_id。' },
        index: { type: 'number', description: '文章在图文消息中的位置，第一篇为 0，默认 0。' },
        title: { type: 'string', description: `标题（≤${TITLE_MAX} 字）。` },
        author: { type: 'string', description: `作者（≤${AUTHOR_MAX} 字）。` },
        digest: { type: 'string', description: `摘要（≤${DIGEST_MAX} 字）。` },
        content_html: { type: 'string', description: '正文 HTML（必填，样式内联，主体不设 color）。' },
        cover_image: { type: 'string', description: '新封面：本机绝对路径或 data URI；与 thumb_media_id 二选一。' },
        thumb_media_id: { type: 'string', description: '已有永久素材 thumb_media_id；与 cover_image 二选一。' },
        content_source_url: { type: 'string', description: '「阅读原文」链接。' },
        need_open_comment: { type: 'number', enum: [0, 1], description: '是否打开评论：0 / 1。' },
        only_fans_can_comment: { type: 'number', enum: [0, 1], description: '是否仅粉丝可评论：0 / 1。' },
      },
      required: ['media_id', 'title', 'content_html'],
      additionalProperties: false,
    },
    annotations: WRITE,
  },
  {
    name: 'delete_draft',
    description:
      `删除当前公众号的指定草稿（draft/delete）。${entryPrefix()} 此操作不可撤销，调用前必须向用户确认要删除的草稿与影响；不删除已发布文章。`,
    inputSchema: {
      type: 'object',
      properties: {
        media_id: { type: 'string', description: '要删除的草稿 media_id。' },
      },
      required: ['media_id'],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
  },
  {
    name: 'publish_draft',
    description:
      `把当前公众号的指定草稿提交发布（freepublish/submit）。${entryPrefix()}` +
      '⚠️ 发布后文章会公开可见且无法撤回（删除也需到公众号后台处理），并可能因原创声明 / 平台审核失败；' +
      '调用前必须先向用户复述目标公众号、标题与摘要并取得明确同意。返回的 publish_id 只代表任务已提交；请用 get_freepublish_status 查询结果。' +
      '2025 年 7 月起个人主体 / 未认证企业等账号无发布接口权限（会返回 48001）。',
    inputSchema: {
      type: 'object',
      properties: {
        media_id: { type: 'string', description: '要发布的草稿 media_id。' },
      },
      required: ['media_id'],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
  },
  {
    name: 'get_freepublish_status',
    description:
      `查询当前公众号发布任务的状态与结果（freepublish/get）。${entryPrefix()}` +
      'publish_status：0 成功、1 发布中、2 原创失败、3 常规失败、4 平台审核不通过、5 成功后已删除、6 成功后系统封禁；成功时返回文章链接。',
    inputSchema: {
      type: 'object',
      properties: {
        publish_id: { type: 'string', description: 'publish_draft 返回的 publish_id。' },
      },
      required: ['publish_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'list_published',
    description:
      `分页列出当前公众号已发布的消息（freepublish/batchget，只读）。${entryPrefix()}` +
      '仅认证公众号 / 服务号可用（未认证账号可能返回 48001）；count 取值 1–20，默认不返回正文。',
    inputSchema: {
      type: 'object',
      properties: {
        offset: { type: 'number', description: '起始偏移，默认 0。' },
        count: { type: 'number', description: `返回数量（1–${DRAFT_BATCH_COUNT_MAX}），默认 10。` },
        no_content: { type: 'boolean', description: '是否省略正文，默认 true。' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

// --- JSON-RPC / MCP stdio ---------------------------------------------------------

const inFlight = new Map();

/** @param {string} name @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function dispatch(name, args, signal) {
  switch (name) {
    case 'get_account_context':
      return getAccountContext(signal);
    case 'validate_content':
      return validateContentTool(args);
    case 'upload_content_image':
      return uploadContentImageTool(args, signal);
    case 'upload_cover_image':
      return uploadCoverImageTool(args, signal);
    case 'create_draft':
      return createDraftTool(args, signal);
    case 'get_draft':
      return getDraftTool(args, signal);
    case 'list_drafts':
      return listDraftsTool(args, signal);
    case 'update_draft':
      return updateDraftTool(args, signal);
    case 'delete_draft':
      return deleteDraftTool(args, signal);
    case 'publish_draft':
      return publishDraftTool(args, signal);
    case 'get_freepublish_status':
      return getPublishStatusTool(args, signal);
    case 'list_published':
      return listPublishedTool(args, signal);
    default:
      throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
  }
}

/** @param {unknown} message */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** @param {unknown} id @param {number} code @param {string} message */
function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

/** @param {Record<string, unknown>} request */
async function handleRequest(request) {
  const id = request.id;
  const method = typeof request.method === 'string' ? request.method : '';
  if (method === 'initialize') {
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    const requested = params.protocolVersion;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion:
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : PROTOCOL_FALLBACK,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          `${entryPrefix()}投稿流程：先 get_account_context 核对当前公众号；按规范生成 HTML（内联样式、无 class / <style>、主体不设 color、局部颜色亮暗背景都可读、必须做排版美化）后调用 validate_content；` +
          'create_draft 创建草稿（会自动上传正文图片与封面）；get_draft 复核；发布前向用户复述目标公众号与标题并取得明确确认，再 publish_draft，最后 get_freepublish_status 查询结果。' +
          '多公众号条目时，每次都要向用户确认目标公众号，不能混淆条目。',
      },
    });
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments !== null &&
      typeof params.arguments === 'object' &&
      !Array.isArray(params.arguments)
        ? params.arguments
        : {};
    const controller = new AbortController();
    inFlight.set(String(id), controller);
    try {
      const content = await dispatch(name, args, controller.signal);
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: content }], isError: false },
      });
    } catch (error) {
      const message = api.redact(errorText(error));
      debug(`tool ${name} failed: ${message}`);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `错误：${message}` }],
          isError: true,
        },
      });
    } finally {
      inFlight.delete(String(id));
    }
    return;
  }
  sendError(id, -32601, `Method not found: ${method}`);
}

/** @param {string} line */
async function handleLine(line) {
  const raw = line.trim();
  if (raw === '') return;
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  // JSON-RPC notification（没有 id）：初始化完成通知 / 取消通知。
  if (typeof request.id === 'undefined') {
    if (request.method === 'notifications/cancelled') {
      const params =
        request.params !== null && typeof request.params === 'object' ? request.params : {};
      const controller = inFlight.get(String(params.requestId));
      if (controller !== undefined) controller.abort(new Error('cancelled'));
    }
    return;
  }
  try {
    await handleRequest(request);
  } catch (error) {
    debug(`request failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    sendError(request.id, -32603, 'Internal error');
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  void handleLine(line);
});
rl.on('close', () => {
  process.exit(0);
});
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') throw error;
});
process.on('uncaughtException', (error) => {
  debug(`uncaught: ${error.stack ?? error.message}`);
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  debug(`unhandled: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
});
