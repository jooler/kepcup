#!/usr/bin/env node
/**
 * 实研派投稿 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 每个「投稿条目」= 插件里的一个本地 MCP 实例；宿主把实例字段经 user_config
 * 注入为环境变量。条目只要求两件事：备注（note，Bot 会在工具描述里看到）与
 * 登录手机号（mobile）。**没有需要用户手填的 API token**：手机号 + 短信验证码
 * 换来的成员 JWT 由插件自己保存（见 `session.mjs`），此后所有请求都以该用户身份
 * 发出——发布者恒为当前登录用户。
 */
import readline from 'node:readline';
import { DEFAULT_BASE_URL, ShiyanpaiApi } from './api.mjs';
import {
  CONTENT_KINDS,
  DEMAND_AMOUNT_MAX,
  DEMAND_MAX_COUNT,
  DEFAULT_VIDEO_MAX_MB,
  GALLERY_CONTENT_MAX,
  IMAGE_MAX_BYTES,
  IMAGES_MAX,
  MARKET_CONTENT_MAX,
  MARKET_SUMMARY_MAX,
  MODE_GALLERY,
  MODE_LONGFORM,
  MODE_MARKET,
  MODE_VIDEO,
  POST_IMAGE,
  POST_VIDEO,
  SITE_HOME,
  SITE_MARKET,
  STATUS_FAILED,
  STATUS_PUBLISHED,
  STATUS_REVIEWING,
  SUBMISSION_PAGE_SIZE_DEFAULT,
  SUBMISSION_PAGE_SIZE_MAX,
  SUMMARY_MAX,
  TITLE_MAX,
  ToolError,
  VIDEO_CONTENT_MAX,
  compactSubmissionRow,
  jwtExpiryMs,
  mapSubmissionList,
  maskMobile,
  normalizeSite,
  normalizeSubmissionQuery,
  normalizeVerificationCode,
  redactSecrets,
  text,
} from './lib.mjs';
import { LONGFORM_MAX_IMAGES } from './longform.mjs';
import { defaultRenderBridgeFile } from './render.mjs';
import { defaultStateDir, SessionStore } from './session.mjs';

const SERVER_NAME = 'shiyanpai-post';
const SERVER_VERSION = '0.4.0';
const PROTOCOL_FALLBACK = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

/**
 * 宿主「实例登录」约定：
 * - `KEPCUP_INSTANCE_LOGIN=1`：这次是插件管理界面的登录临时进程（发码 / 登录用）。
 * - `KEPCUP_INSTANCE_LOGIN_UI=1`：宿主支持管理界面登录；普通实例进程只暴露内容工具。
 * 旧宿主两个都不带：继续把登录工具暴露给 Bot（否则那些版本永远登录不了）。
 */
const INSTANCE_LOGIN = process.env.KEPCUP_INSTANCE_LOGIN === '1';
const HOST_LOGIN_UI = process.env.KEPCUP_INSTANCE_LOGIN_UI === '1';
/** 普通进程是否还暴露登录工具（仅旧宿主）。 */
const EXPOSE_LOGIN_TOOLS = INSTANCE_LOGIN || !HOST_LOGIN_UI;

const config = {
  mobile: text(process.env.SHIYANPAI_MOBILE),
  note: text(process.env.SHIYANPAI_NOTE),
  baseUrl: text(process.env.SHIYANPAI_API_BASE) || DEFAULT_BASE_URL,
  /** 长文页面图渲染依赖桌面端渲染桥；默认 `{KEPCUP_HOME:-~/.kepcup}/runtime/poster-render-bridge.json`。 */
  renderBridgeFile:
    text(process.env.SHIYANPAI_RENDER_BRIDGE_FILE) || defaultRenderBridgeFile(process.env),
};

/** 凭据由插件自己保存：目录默认 `{KEPCUP_HOME:-~/.kepcup}/plugin-data/io.kepcup/shiyanpai-post`。 */
const session = new SessionStore({
  dir: text(process.env.SHIYANPAI_STATE_DIR) || defaultStateDir(),
});

const api = new ShiyanpaiApi({
  baseUrl: config.baseUrl,
  bridgeFile: config.renderBridgeFile,
  log: (line) => debug(line),
});

/** @param {string} line */
function debug(line) {
  if (process.env.SHIYANPAI_DEBUG === '1') process.stderr.write(`[shiyanpai] ${line}\n`);
}

/** @param {unknown} error */
function errorText(error) {
  const raw =
    error instanceof ToolError
      ? error.message
      : error instanceof Error
        ? error.message || error.name
        : String(error);
  // 所有错误出口统一脱敏：抹掉当前凭据与类 JWT 字符串，避免上游回显把凭证带出去。
  return redactSecrets(raw, api.token === '' ? [] : [api.token]);
}

/** 条目备注在工具描述里露出来，Bot 才能在多个条目之间选对。 */
function entryPrefix() {
  return config.note === '' ? '' : `当前条目：${config.note}。`;
}

/** 表单里的手机号（未填写 / 格式不对时返回空串：启动不失败，用到时再给指引）。 */
function configuredMobile() {
  const raw = config.mobile.replace(/[\s-]+/g, '');
  return /^1\d{10}$/.test(raw) ? raw : '';
}

/** 需要手机号的操作：缺了就明确告诉用户去条目表单里填。 */
function requireMobile() {
  const mobile = configuredMobile();
  if (mobile === '') {
    throw new ToolError(
      'MOBILE_MISSING',
      '这个投稿条目还没有填写有效的登录手机号（11 位，以 1 开头）。请在「扩展中心 → 已安装 → 实研派投稿 → 管理」的条目里填写后再试。',
    );
  }
  return mobile;
}

/**
 * 已读入内存的凭据来源（手机号 + 文件指纹 + token + 账号昵称）。
 * 凭据由**管理界面的登录临时进程**写盘，长驻的实例进程启动后不会自动知道它变了：
 * 每次工具调用前按文件指纹重读，登录 / 重新登录无需依赖宿主重启进程就能生效。
 * 昵称只用于长文封面页的「作者」署名（拿不到就留空）。
 * @type {{ mobile: string, stamp: string | null, token: string, nickName: string }}
 */
let loadedSession = { mobile: '', stamp: null, token: '', nickName: '' };

/**
 * 服务端已经判定这张凭证失效：清掉内存与磁盘上的旧 token，避免后续每次调用都失败。
 * @param {string} mobile
 */
async function clearAuthSession(mobile) {
  api.setToken('');
  loadedSession = { mobile, stamp: null, token: '', nickName: '' };
  await session.clear(mobile).catch(() => {});
}

/** 把磁盘上的凭据同步到内存（文件变化或删除都会反映出来；不变时不解析文件）。 */
async function refreshSession() {
  const mobile = configuredMobile();
  if (mobile === '') return;
  const stamp = await session.stamp(mobile).catch(() => null);
  if (stamp === null) {
    if (loadedSession.mobile === mobile && loadedSession.stamp !== null) {
      loadedSession = { mobile, stamp: null, token: '', nickName: '' };
      api.setToken('');
    }
    return;
  }
  if (loadedSession.mobile === mobile && loadedSession.stamp === stamp) return;
  const saved = await session.load(mobile).catch(() => null);
  const token = saved?.token ?? '';
  loadedSession = { mobile, stamp, token, nickName: text(saved?.account?.nickName) };
  api.setToken(token);
}

/** 登录进程刚写完盘：同步记录新指纹与 token，避免下一次刷新误判成「被别的进程改了」。 */
async function rememberSavedSession(mobile, token, nickName = '') {
  const stamp = await session.stamp(mobile).catch(() => null);
  loadedSession = { mobile, stamp, token, nickName: text(nickName) };
}

await refreshSession();

const FIELD_GUIDE = [
  {
    key: 'content_kind',
    title: '投稿类型（推荐显式指定）',
    required: false,
    type: 'string',
    enum: CONTENT_KINDS,
    description:
      '四种投稿类型：image（图文组图）/ video（视频）/ longform（写长文）/ market（市集）。' +
      '由它推导 postType、publishSite 与 publishExt.source；不传时按旧参数（post_type + publish_site + 是否有 images）推断。' +
      'image：images 1–54 张 + 纯文本描述；video：video_url + 宽高 + 封面；longform：只有文字，插件排版成页面图；market：市集（纯图或带视频）。',
  },
  {
    key: 'post_type',
    title: '帖子类型（旧参数，兼容）',
    required: false,
    type: 'string',
    enum: [POST_IMAGE, POST_VIDEO],
    description: `旧参数，建议改用 content_kind。默认「${POST_IMAGE}」。视频（content_kind=video 或 post_type=视频）需要 video_url 与封面；本机 MP4 会自动解析宽高。`,
  },
  {
    key: 'publish_site',
    title: '发布站点（旧参数，兼容）',
    required: false,
    type: 'string',
    enum: [SITE_HOME, SITE_MARKET],
    description: `旧参数，建议改用 content_kind。默认「${SITE_HOME}」；发市集请用 content_kind=market（publish_site=市集 等价于 market）。`,
  },
  {
    key: 'title',
    title: '标题',
    required: true,
    type: 'string',
    maxLength: TITLE_MAX,
    description: '纯文本标题，不超过 255 字；不要写 HTML。',
  },
  {
    key: 'summary',
    title: '摘要 / 简介',
    required: false,
    type: 'string',
    maxLength: MARKET_SUMMARY_MAX,
    description:
      `首页帖（图文 / 视频 / 长文）最多 ${SUMMARY_MAX} 字；市集帖的「简要说明」最多 ${MARKET_SUMMARY_MAX} 字。` +
      '写长文留空会自动取正文前 120 字作摘要；视频帖的简介也写在这里。',
  },
  {
    key: 'content_markdown',
    title: '正文 / 描述',
    required: false,
    type: 'string',
    description:
      `按类型：image（图文组图）→ 纯文本描述（≤${GALLERY_CONTENT_MAX} 字，可含 #话题）；` +
      `video（视频）→ 正文描述（≤${VIDEO_CONTENT_MAX} 字，可留空）；` +
      `longform（写长文）→ Markdown 排版源（插件排版成页面图，正文原文随帖保存）；` +
      `market（市集）→ 详细说明（必填，≤${MARKET_CONTENT_MAX} 字，可含 #话题）。与 content_html 二选一。`,
  },
  {
    key: 'content_html',
    title: '正文（HTML，进阶，仅写长文）',
    required: false,
    type: 'string',
    description:
      '已经排版好的 HTML；与 content_markdown 二选一。只用于写长文（content_kind=longform）作为排版源（不支持 <img>）；其他类型只支持纯文本。',
  },
  {
    key: 'images',
    title: '图片（组图 / 市集截帧）',
    required: false,
    type: 'array',
    description:
      `有序图片数组（最多 ${IMAGES_MAX} 张，顺序即展示顺序；每项 http(s) URL / data URI / 本机绝对路径，png/jpg/webp/gif/bmp/tiff，≤20MB，本机文件自动上传）。` +
      'image（图文组图）必填 1–54 张、首张默认封面；market（市集）纯图必填 ≥1 张、带视频时是可选截帧；video / longform 不要传。',
  },
  {
    key: 'category_id',
    title: '类别 ID',
    required: false,
    type: 'number',
    description:
      '所属类别 id（先调用 list_categories 看当前站点可用类别：首页供 image / video / longform，市集供 market）。' +
      '平台要求类别必填时缺失会在本地报错并列出可用类别；类别必须属于所选站点。',
  },
  {
    key: 'cover',
    title: '封面图',
    required: false,
    type: 'string',
    description:
      'http(s) 图片 URL、data URI 或本机绝对路径（≤20MB）。video：可留空（本机装了 ffmpeg 时插件自动截帧）；' +
      'image：可留空（默认 images 第一张）；longform：传了就渲染自定义封面页；market：可留空（默认首张截帧 / 首张图）。',
  },
  {
    key: 'allow_copy',
    title: '允许复制全文',
    required: false,
    type: 'boolean',
    description:
      '默认 true。false 时读者不能复制全文（长文正文原文仍随帖保存）；resubmit_post 不传则保留原帖原值。',
  },
  {
    key: 'declare_original',
    title: '声明原创',
    required: false,
    type: 'boolean',
    description: '默认 false；true 表示声明原创；resubmit_post 不传则保留原帖原值。',
  },
  {
    key: 'video_url',
    title: '视频地址',
    required: false,
    type: 'string',
    description:
      'video（视频）必填；market 带视频时也是必填。http(s) MP4 地址或本机 MP4 绝对路径。' +
      `仅支持 MP4（H.264 视频）；非 MP4 / MOV 会在本地直接报错并给出转码命令与 ffmpeg 安装指引。` +
      `大小上限读后台配置 app_video_max_size_mb（默认 ${DEFAULT_VIDEO_MAX_MB}MB，以后台为准）。`,
  },
  {
    key: 'video_width',
    title: '视频宽',
    required: false,
    type: 'number',
    description:
      '正整数像素。本机 MP4 会自动解析宽高（可省略）；远程 URL 无法探测，必须显式传；传了以传入为准。',
  },
  {
    key: 'video_height',
    title: '视频高',
    required: false,
    type: 'number',
    description: '正整数像素。本机 MP4 自动解析；远程 URL 必须显式传。',
  },
  {
    key: 'demands',
    title: '需求（可选，所有类型最多 1 条）',
    required: false,
    type: 'array',
    description:
      `需求卡片，全帖最多 ${DEMAND_MAX_COUNT} 条（平台限制：只能添加一条需求），所有类型都允许提交。` +
      `每项 { name?, description?, amount?, img?, sort? }，amount 为 0–${DEMAND_AMOUNT_MAX} 的整数，description 无长度限制。`,
  },
  {
    key: 'demand_amount',
    title: '市集需求金额（仅市集，显式金额）',
    required: false,
    type: 'number',
    description:
      `仅 content_kind=market：填一个 0–${DEMAND_AMOUNT_MAX} 的整数，插件自动生成一条需求（名称 / 说明取简要说明 summary，图片取封面，sort=0）。` +
      '与 demands 二选一；不传则不带需求。',
  },
  {
    key: 'collection_id',
    title: '合集 ID（image / video / longform）',
    required: false,
    type: 'number',
    description:
      '正整数合集 id；image / video / longform 可选，会同时写进 payload.collectionId 与 publishExt.collectionId。市集（market）不支持合集。',
  },
  {
    key: 'draft_id',
    title: '草稿 ID',
    required: false,
    type: 'number',
    description:
      '从草稿发布时带上；发布成功后后端会删除该草稿。仅 submit_post 支持（resubmit_post 不接受）。',
  },
];

/**
 * 登录态：本地先看 JWT exp，再发一次只读请求确认；网络失败不阻塞上下文。
 * @param {AbortSignal} signal
 */
async function loginStatus(signal) {
  const mobile = configuredMobile();
  if (mobile === '') {
    return {
      status: 'no_mobile',
      loggedIn: false,
      message:
        '条目没有填写有效的登录手机号。请在「扩展中心 → 已安装 → 实研派投稿 → 管理」的条目里填写 11 位手机号。',
    };
  }
  if (!api.hasToken) {
    return {
      status: 'logged_out',
      loggedIn: false,
      message:
        '尚未登录。请让用户打开「扩展中心 → 已安装 → 实研派投稿 → 管理」，编辑该条目后点「发送验证码」并用短信验证码登录，再保存。',
    };
  }
  const expiry = jwtExpiryMs(api.token);
  const expiresAt = expiry === null ? null : new Date(expiry).toISOString();
  if (expiry !== null && expiry <= Date.now()) {
    return {
      status: 'expired',
      loggedIn: false,
      expiresAt,
      message:
        '登录已过期。请让用户到「扩展中心 → 已安装 → 实研派投稿 → 管理」重新登录该条目后再试。',
    };
  }
  try {
    const me = await api.me(signal);
    return {
      status: 'ok',
      loggedIn: true,
      expiresAt,
      account: {
        userId: Number(me?.userId) || null,
        nickName: text(me?.nickName),
        postPermission: Number(me?.postPermission ?? 1),
      },
    };
  } catch (error) {
    if (error instanceof ToolError && error.code === 'AUTH') {
      // 服务端已经不认这张凭证：清掉内存与磁盘上的旧 token，避免后续每次调用都失败。
      await clearAuthSession(mobile);
      return { status: 'logged_out', loggedIn: false, message: errorText(error) };
    }
    return { status: 'unknown', loggedIn: false, message: errorText(error) };
  }
}

/**
 * 首页 / 市集两站点的可用类别（游客可读）；单个站点失败只记 warning。
 * @param {AbortSignal} signal
 */
async function categoryGroups(signal) {
  const groups = [];
  const warnings = [];
  for (const site of [SITE_HOME, SITE_MARKET]) {
    try {
      const categories = await api.categories(site, signal);
      groups.push({ site, categories });
    } catch (error) {
      warnings.push(`获取「${site}」类别失败：${errorText(error)}`);
      groups.push({ site, categories: [] });
    }
  }
  return { groups, warnings };
}

/** @param {AbortSignal} signal */
async function getSubmissionContext(signal) {
  const login = await loginStatus(signal);
  /** @type {string[]} */
  const warnings = [];
  /** @type {{ categoryMode: string, categoryRequired: boolean } | null} */
  let contentConfig = null;
  /** @type {Array<{ site: string, categories: Array<{ id: number, name: string, sort: number }> }> | null} */
  let categories = null;
  try {
    contentConfig = await api.contentConfig(signal);
  } catch (error) {
    warnings.push(`获取投稿配置失败：${errorText(error)}`);
  }
  try {
    const result = await categoryGroups(signal);
    categories = result.groups;
    warnings.push(...result.warnings);
  } catch (error) {
    warnings.push(`获取类别失败：${errorText(error)}`);
  }
  if (login.status === 'ok' && login.account?.postPermission === 0) {
    warnings.push('当前账号的发帖权限已被平台关闭（postPermission=0），提交会被拒绝。');
  }
  const categoryHint =
    contentConfig === null
      ? ''
      : contentConfig.categoryRequired
        ? '平台当前要求必须选择类别（category_id 必填）。'
        : '平台当前不强制选择类别（category_id 可选）。';
  return JSON.stringify(
    {
      entry: { note: config.note, mobile: maskMobile(configuredMobile()) },
      login,
      contentConfig,
      categories,
      // 没有任何预填值：所有投稿参数都由 Bot 根据用户要求填写。
      parameters: FIELD_GUIDE,
      ...(categoryHint === '' ? {} : { hints: [categoryHint] }),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    null,
    2,
  );
}

/**
 * 可用类别（只读）：`GET /post/category/list?site=1|2`，附当前 content-config。
 * @param {Record<string, unknown>} args @param {AbortSignal} signal
 */
async function listCategories(args, signal) {
  /** @type {{ categoryMode: string, categoryRequired: boolean }} */
  let contentConfig;
  try {
    contentConfig = await api.contentConfig(signal);
  } catch (error) {
    throw new ToolError('CATEGORY_LIST', `获取投稿配置失败：${errorText(error)}`);
  }
  const raw = args.site ?? args.publish_site;
  if (raw === undefined || raw === null || text(raw) === '') {
    const { groups } = await categoryGroups(signal);
    return JSON.stringify({ contentConfig, groups }, null, 2);
  }
  const site = normalizeSite(raw);
  const categories = await api.categories(site, signal);
  return JSON.stringify({ contentConfig, site, categories }, null, 2);
}

async function sendLoginCode(signal) {
  const mobile = requireMobile();
  await api.sendLoginCode(mobile, signal);
  return JSON.stringify(
    {
      ok: true,
      mobile: maskMobile(mobile),
      message: '验证码已发送到该手机号。',
    },
    null,
    2,
  );
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function loginWithCode(args, signal) {
  const mobile = requireMobile();
  const verificationCode = normalizeVerificationCode(args.verification_code ?? args.code);
  await refreshSession();
  await api.loginWithCode(mobile, verificationCode, signal);
  /** @type {{ userId: number | null, nickName: string } | null} */
  let account = null;
  /** @type {string[]} */
  const warnings = [];
  try {
    const me = await api.me(signal);
    account = { userId: Number(me?.userId) || null, nickName: text(me?.nickName) };
  } catch (error) {
    warnings.push(`登录成功，但读取账号资料失败：${errorText(error)}`);
  }
  try {
    await session.save(mobile, { token: api.token, account });
    await rememberSavedSession(mobile, api.token, account?.nickName ?? '');
  } catch (error) {
    // 凭据没落到本机 = 这次登录不算完成（宿主表单只在成功时显示绿色提示）。
    throw new ToolError(
      'SESSION_SAVE_FAILED',
      `登录成功，但凭据保存到本机失败：${errorText(error)}。请检查插件数据目录权限后重试。`,
    );
  }
  return JSON.stringify(
    {
      ok: true,
      mobile: maskMobile(mobile),
      account,
      message: `已登录实研派${account?.nickName ? `（${account.nickName}）` : ''}，后续投稿都会以该用户身份发布。`,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    null,
    2,
  );
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
/**
 * 登录态校验：缺手机号 / 未登录 / 登录过期都给出可操作提示（与 submit_post 共用）。
 */
async function requireLoggedIn() {
  const mobile = requireMobile();
  if (!api.hasToken) {
    throw new ToolError(
      'AUTH_MISSING',
      '这个条目还没有登录实研派。请让用户在「扩展中心 → 已安装 → 实研派投稿 → 管理」里编辑该条目，点「发送验证码」用短信验证码登录并保存后再试。',
    );
  }
  const expiry = jwtExpiryMs(api.token);
  if (expiry !== null && expiry <= Date.now()) {
    // 本地就能看出过期：清掉本机失效凭据，别先上传图片再被平台拒绝。
    await clearAuthSession(mobile);
    throw new ToolError(
      'AUTH',
      '登录已过期。请让用户到「扩展中心 → 已安装 → 实研派投稿 → 管理」重新登录后再投稿。',
    );
  }
  return mobile;
}

/**
 * 投稿参数 → api 入参（submit_post 与 resubmit_post 共用）。
 * @param {Record<string, unknown>} args
 * @param {string} mobile
 */
function submissionInput(args, mobile) {
  return {
    contentKind: args.content_kind,
    postType: args.post_type,
    site: args.publish_site,
    title: args.title,
    summary: args.summary,
    contentMarkdown: args.content_markdown,
    contentHtml: args.content_html,
    images: args.images,
    cover: args.cover,
    categoryId: args.category_id,
    allowCopy: args.allow_copy,
    declareOriginal: args.declare_original,
    video: args.video_url,
    videoWidth: args.video_width,
    videoHeight: args.video_height,
    demands: args.demands,
    demandAmount: args.demand_amount,
    collectionId: args.collection_id,
    draftId: args.draft_id,
    author: loadedSession.mobile === mobile ? loadedSession.nickName : '',
  };
}

/** @param {string} mode */
function modeLabel(mode) {
  if (mode === MODE_LONGFORM) return '写长文';
  if (mode === MODE_GALLERY) return '组图';
  if (mode === MODE_VIDEO) return '视频';
  if (mode === MODE_MARKET) return '市集';
  return mode;
}

/**
 * @param {Record<string, unknown>} args
 * @param {AbortSignal} signal
 * @param {{ resubmit?: boolean }} [options]
 */
async function submitPost(args, signal, options = {}) {
  const resubmit = options.resubmit === true;
  const mobile = await requireLoggedIn();
  /** @type {number | null} */
  let postId = null;
  if (resubmit) {
    const raw = Number(args.post_id);
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new ToolError('POST_ID_INVALID', `post_id 必须是正整数，收到：${String(args.post_id)}`);
    }
    postId = raw;
  }
  const input = submissionInput(args, mobile);
  const result = resubmit
    ? await api.resubmit(/** @type {number} */ (postId), input, signal)
    : await api.submit(input, signal);
  return JSON.stringify(
    {
      ok: true,
      postId: result.postId,
      kind: result.kind,
      mode: modeLabel(result.mode),
      postType: result.postType,
      site: result.site,
      title: result.title,
      summary: result.summary,
      content: result.content,
      category: result.category,
      imageCount: result.imageCount ?? (Array.isArray(result.images) ? result.images.length : 0),
      coverUrl: result.coverUrl,
      videoUrl: result.videoUrl || null,
      ...(result.coverSource === undefined ? {} : { coverSource: result.coverSource }),
      ...(result.video === undefined ? {} : { video: result.video }),
      allowCopy: result.allowCopy,
      declareOriginal: result.declareOriginal,
      ...(resubmit && (result.allowCopy === null || result.declareOriginal === null)
        ? { preserved: preservedFields(result) }
        : {}),
      demands: result.demands ?? 0,
      ...(result.demandAmount === undefined ? {} : { demandAmount: result.demandAmount }),
      collectionId: result.collectionId ?? null,
      publishExtSource: result.publishExtSource,
      resubmitted: resubmit,
      ...(result.pages === undefined ? {} : { pages: result.pages }),
      ...(Array.isArray(result.warnings) && result.warnings.length > 0
        ? { warnings: result.warnings }
        : {}),
      account: { mobile: maskMobile(mobile) },
      message: resubmit
        ? '已提交重新审核（resubmit），审核状态可用 list_my_submissions 传 post_id 查询。' +
          (result.allowCopy === null || result.declareOriginal === null
            ? '未传的 allow_copy / declare_original 保留原帖原值（结果里为 null）。'
            : '')
        : '已提交投稿，平台会先做敏感词与人工审核；审核通过前不会在 App 展示。' +
          '审核状态可用 list_my_submissions 传 post_id 查询该帖状态。',
    },
    null,
    2,
  );
}

/** 重提结果里未传（保留原值）的字段名列表（展示用）。 */
function preservedFields(result) {
  const fields = [];
  if (result.allowCopy === null) fields.push('allow_copy');
  if (result.declareOriginal === null) fields.push('declare_original');
  return fields;
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function resubmitPost(args, signal) {
  return submitPost(args, signal, { resubmit: true });
}

/** 跨页匹配 post_id 时每页拉取的条数与最多翻查的页数（50 × 20 = 1000 条）。 */
const SUBMISSION_SEARCH_PAGE_SIZE = 50;
const SUBMISSION_SEARCH_MAX_PAGES = 20;

/**
 * 查询当前登录用户的投稿与审核状态（只读）：`GET /post/mine`。
 * 接口不支持按 id 过滤：传 post_id 时按 `p.id DESC` 跨页翻查匹配（最多最近 1000 条）。
 * @param {Record<string, unknown>} args @param {AbortSignal} signal
 */
async function listMySubmissions(args, signal) {
  requireMobile();
  const query = normalizeSubmissionQuery(args);
  if (!api.hasToken) {
    throw new ToolError(
      'AUTH_MISSING',
      '这个条目还没有登录实研派。请让用户在「扩展中心 → 已安装 → 实研派投稿 → 管理」里编辑该条目，点「发送验证码」用短信验证码登录并保存后再试。',
    );
  }
  const expiry = jwtExpiryMs(api.token);
  if (expiry !== null && expiry <= Date.now()) {
    await clearAuthSession(configuredMobile());
    throw new ToolError(
      'AUTH',
      '登录已过期。请让用户到「扩展中心 → 已安装 → 实研派投稿 → 管理」重新登录后再查询。',
    );
  }
  const filters = {
    postType: query.postType,
    publishSite: query.publishSite,
    auditResult: query.auditResult,
  };
  try {
    const firstPage = await api.myPosts(
      { pageNum: query.pageNum, pageSize: query.pageSize, ...filters },
      signal,
    );
    const rows = mapSubmissionList(firstPage.list);
    // 列表里的每一行把 images 折叠成 imageCount（长 URL 数组会把输出顶到 30,000 字符上限）；
    // post_id 命中时另外返回完整行（含 images）。
    const submissions = rows.map((row) => compactSubmissionRow(row));
    /** @type {Record<string, unknown>} */
    const result = {
      ok: true,
      page: { pageNum: query.pageNum, pageSize: query.pageSize, total: firstPage.total },
      submissions,
    };
    if (query.postId !== null) {
      let hit = rows.find((row) => row.id === query.postId) ?? null;
      let pages = 1;
      let scanned = submissions.length;
      let truncated = false;
      if (hit === null) {
        // 只有请求本身就是「第 1 页、每页 50 条」时才复用首页；否则首页已看过的条数
        // 计入 scanned，再从第 1 页按每页 50 条重查。
        const reuseFirst = query.pageNum === 1 && query.pageSize === SUBMISSION_SEARCH_PAGE_SIZE;
        let total = firstPage.total;
        let searchScanned = reuseFirst ? rows.length : 0;
        if (!(reuseFirst && searchScanned >= total)) {
          const startPage = reuseFirst ? 2 : 1;
          for (let pageNum = startPage; pageNum <= SUBMISSION_SEARCH_MAX_PAGES; pageNum += 1) {
            const page = await api.myPosts(
              { pageNum, pageSize: SUBMISSION_SEARCH_PAGE_SIZE, ...filters },
              signal,
            );
            const pageRows = mapSubmissionList(page.list);
            total = page.total;
            pages += 1;
            scanned += pageRows.length;
            searchScanned += pageRows.length;
            hit = pageRows.find((row) => row.id === query.postId) ?? null;
            if (hit !== null || pageRows.length === 0 || searchScanned >= total) break;
            if (pageNum === SUBMISSION_SEARCH_MAX_PAGES) truncated = searchScanned < total;
          }
        }
      }
      result.submission = hit;
      result.search = { pages, scanned, truncated };
    }
    return JSON.stringify(result, null, 2);
  } catch (error) {
    if (error instanceof ToolError && error.code === 'AUTH') {
      await clearAuthSession(configuredMobile());
    }
    throw error;
  }
}

const CONTENT_TOOLS = [
  {
    name: 'get_submission_context',
    description:
      `读取当前实研派投稿条目的登录状态、账号信息、投稿参数说明、平台投稿配置（是否要求类别）与两个站点的可用类别。${entryPrefix()}` +
      '没有任何预填值：所有投稿字段都由你根据用户要求填写。投稿前先调用它；未登录时让用户到插件管理界面登录该条目。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_categories',
    description:
      '拉取实研派当前可用的帖子类别（首页 / 市集），并返回平台投稿配置 contentConfig（categoryRequired 表示投稿是否必须选类别）。' +
      '投稿时 category_id 只能从返回的类别里选（类别按站点区分）。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        site: {
          type: 'string',
          enum: [SITE_HOME, SITE_MARKET],
          description: '不传时返回首页与市集两组类别。',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'list_my_submissions',
    description:
      `查询当前登录用户在实研派的投稿列表与审核状态（只读）。${entryPrefix()}` +
      '审核状态通常为「审核中（reviewing）/ 已发布（published）/ 发布失败（failed）」三档；出现未识别文案时为 unknown。发布失败时 rejectReason 给出驳回原因（可能为 null），rePublishable 表示可编辑后重新提交。' +
      '注意：failed / auditResult=3 不是终态——AI 拒稿后后台人工仍可能复核改判为通过（改判后 rejectReason 清空并发布），可稍后重新查询。' +
      '平台没有人工审核明细、审核人或审核时间，也不会推送审核结果；投稿后用 submit_post 返回的 postId 传 post_id 查询该帖状态。' +
      '接口不支持按 id 过滤：post_id 由插件跨页逐条匹配（每页 50 条，最多查最近 1000 条）；筛选条件（status / post_type / site）同样作用于 post_id 跨页检索，会缩短扫描范围；submission 为 null 表示本次检索未命中。' +
      '每行字段：id、title、summary、postType、site、status、statusText、auditResult、rejectReason、rePublishable、tagNames、coverImg、imageCount（组图张数；列表行不展开 images 以控制输出长度）、original / originalFlag（原创声明）、categoryId / categoryName、topics（正文里解析出的话题）、gmtCreated、publishTime、readCount、likeCount、commentCount、collectCount。' +
      '传 post_id 时额外返回 submission（完整行，含 images 图片 URL 数组）与 search（pages=实际翻查页数含首页，scanned=实际逐条比对的条数，truncated=true 表示超过 1000 条仍未查到；传入非默认分页时首页与重查页可能重叠计数）。结果按帖子 id 倒序（最新在前）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['all', STATUS_REVIEWING, STATUS_PUBLISHED, STATUS_FAILED],
          description:
            '审核状态筛选：all（默认，全部）/ reviewing（审核中）/ published（已发布）/ failed（发布失败）。',
        },
        post_type: {
          type: 'string',
          enum: [POST_IMAGE, POST_VIDEO],
          description: '帖子类型筛选（不传则不限）。',
        },
        site: {
          type: 'string',
          enum: [SITE_HOME, SITE_MARKET],
          description: '发布站点筛选（不传则不限）。',
        },
        post_id: {
          type: 'integer',
          minimum: 1,
          description:
            '指定帖子 id（正整数，通常来自 submit_post 返回的 postId）：额外返回 submission（完整命中行，含 images；筛选条件下未命中或超过最近 1000 条均为 null）与 search（pages / scanned / truncated）；接口不支持按 id 过滤，插件会跨页匹配。筛选条件（status / post_type / site）同样作用于 id 跨页检索，会缩短扫描范围。',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: '页码，默认 1（从 1 开始）。',
        },
        page_size: {
          type: 'integer',
          minimum: 1,
          maximum: SUBMISSION_PAGE_SIZE_MAX,
          description: `每页条数，默认 ${SUBMISSION_PAGE_SIZE_DEFAULT}，上限 ${SUBMISSION_PAGE_SIZE_MAX}。`,
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'submit_post',
    description:
      `把一篇帖子投稿到实研派，发布者固定为当前登录用户。${entryPrefix()}` +
      '四种投稿类型用 content_kind 指定（也兼容旧的 post_type + publish_site 组合）：' +
      `① image（图文组图）：images 有序数组（1–${IMAGES_MAX} 张，首张默认封面），content_markdown 是纯文本描述（≤${GALLERY_CONTENT_MAX} 字，可含 #话题，不接受 content_html），可选 collection_id；` +
      `② video（视频）：video_url（http(s) MP4 或本机 MP4 绝对路径）+ cover + video_width / video_height（本机 MP4 自动解析宽高，远程 URL 必须显式传），content_markdown 是正文描述（≤${VIDEO_CONTENT_MAX} 字，可留空），可选 collection_id；` +
      `③ longform（写长文）：只给文字（content_markdown 或 content_html），插件按实研派官方长文版式排版成页面图（含封面 ≤${LONGFORM_MAX_IMAGES} 页）并上传，正文原文纯文本随帖保存，可选 collection_id；` +
      `④ market（市集）：title + summary（简要说明 ≤${MARKET_SUMMARY_MAX} 字）+ content_markdown（详细说明 ≤${MARKET_CONTENT_MAX} 字，必填）；纯图传 images（≥1 张），带视频传 video_url（images 为可选截帧）；可传 demand_amount 或 demands（最多 ${DEMAND_MAX_COUNT} 条）；不支持 collection_id。` +
      '所有类型都可传 demands（最多 1 条）；category_id 按平台配置与站点（首页 / 市集）校验；标签已废弃，不要传 tags。' +
      '封面、图片可以是 http(s) URL、data URI 或本机绝对路径，本机文件会自动上传到平台图床。' +
      '视频非 MP4 / 不支持封装时会在本地直接报错并给出转码命令与 ffmpeg 安装指引；本机装了 ffmpeg 时，未传封面会自动截帧。',
    inputSchema: {
      type: 'object',
      properties: {
        content_kind: {
          type: 'string',
          enum: CONTENT_KINDS,
          description:
            '投稿类型：image（图文组图）/ video（视频）/ longform（写长文）/ market（市集）。推荐显式传；不传时按 post_type + publish_site + 是否传 images 旧规则推断。',
        },
        post_type: {
          type: 'string',
          enum: [POST_IMAGE, POST_VIDEO],
          description: `旧参数（兼容），建议改用 content_kind；默认「${POST_IMAGE}」。`,
        },
        publish_site: {
          type: 'string',
          enum: [SITE_HOME, SITE_MARKET],
          description: `旧参数（兼容），默认「${SITE_HOME}」；市集请用 content_kind=market。`,
        },
        title: { type: 'string', description: `帖子标题（≤${TITLE_MAX} 字）。` },
        summary: {
          type: 'string',
          description: `摘要 / 简介：首页帖 ≤${SUMMARY_MAX} 字；市集帖的简要说明 ≤${MARKET_SUMMARY_MAX} 字。`,
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: `图片数组（有序，最多 ${IMAGES_MAX} 张）：image 必填（1–54 张，首张默认封面）；market 纯图必填 ≥1 张、带视频时可选截帧；video / longform 不要传。`,
        },
        content_markdown: {
          type: 'string',
          description: `正文 / 描述文字。image：纯文本描述（≤${GALLERY_CONTENT_MAX} 字）；video：正文描述（≤${VIDEO_CONTENT_MAX} 字，可空）；longform：Markdown 排版源；market：详细说明（必填，≤${MARKET_CONTENT_MAX} 字）。与 content_html 二选一。`,
        },
        content_html: {
          type: 'string',
          description:
            '已排版好的 HTML（与 content_markdown 二选一）。只用于 longform 排版源（不支持 <img>）。',
        },
        category_id: {
          type: 'integer',
          minimum: 1,
          description:
            '所属类别 id（来自 list_categories）。平台开启「类别必填」时缺失会在本地报错并列出可用类别；必须属于所选站点（首页 / 市集）。',
        },
        cover: {
          type: 'string',
          description: `封面图：http(s) URL、data URI 或本机绝对路径（≤${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB）。video 可省略（装了 ffmpeg 自动截帧）；image 可省略（默认首图）；longform 传了渲染自定义封面页；market 可省略。`,
        },
        allow_copy: {
          type: 'boolean',
          description: '是否允许复制全文，默认 true。',
        },
        declare_original: {
          type: 'boolean',
          description: '是否声明原创，默认 false。',
        },
        video_url: {
          type: 'string',
          description: `video 必填；market 带视频时必填。http(s) MP4 地址或本机 MP4 绝对路径（仅 MP4，默认上限 ${DEFAULT_VIDEO_MAX_MB}MB，以后台配置 app_video_max_size_mb 为准）。`,
        },
        video_width: {
          type: 'number',
          description: '正整数像素宽。本机 MP4 可省略（自动解析）；远程 URL 必须显式传。',
        },
        video_height: {
          type: 'number',
          description: '正整数像素高。本机 MP4 可省略（自动解析）；远程 URL 必须显式传。',
        },
        demands: {
          type: 'array',
          maxItems: DEMAND_MAX_COUNT,
          description: `需求卡片（可选，全类型最多 ${DEMAND_MAX_COUNT} 条）。与 demand_amount 二选一。`,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '需求名称。' },
              description: { type: 'string', description: '需求说明（无长度限制）。' },
              amount: {
                type: 'number',
                description: `金额（0–${DEMAND_AMOUNT_MAX} 的整数）。`,
              },
              img: { type: 'string', description: '需求图片：http(s) URL 或本机绝对路径。' },
              sort: { type: 'number', description: '排序（非负整数，缺省按数组顺序）。' },
            },
            additionalProperties: false,
          },
        },
        demand_amount: {
          type: 'integer',
          minimum: 0,
          maximum: DEMAND_AMOUNT_MAX,
          description: `仅市集（market）：显式需求金额（0–${DEMAND_AMOUNT_MAX} 整数），插件自动生成一条需求（名称 / 说明取 summary，图片取封面）。与 demands 二选一。`,
        },
        collection_id: {
          type: 'integer',
          minimum: 1,
          description: '合集 id（image / video / longform 可选）；市集不支持合集。',
        },
        draft_id: { type: 'number', description: '从草稿发布时带上；发布成功后后端删除该草稿。' },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'resubmit_post',
    description:
      `把一篇「审核拒绝」的帖子重新提交审核（写操作）：POST /post/resubmit/{post_id}，body 与 submit_post 相同但不带 draft_id；` +
      `collectionId 由服务端选择性更新（重提时不传 collection_id 不会覆盖原值）；` +
      `allow_copy / declare_original 重提时不传也保留原帖原值（不写这两个键），要改就显式传。${entryPrefix()}` +
      '仅 auditResult=3（发布失败 / 审核拒绝）且 rePublishable 的帖子可重提；先 list_my_submissions 确认 post_id 与状态。',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: {
          type: 'integer',
          minimum: 1,
          description: '要重提的帖子 id（来自 list_my_submissions）。',
        },
        content_kind: {
          type: 'string',
          enum: CONTENT_KINDS,
          description: '投稿类型，与 submit_post 相同。',
        },
        post_type: {
          type: 'string',
          enum: [POST_IMAGE, POST_VIDEO],
          description: '旧参数（兼容），建议改用 content_kind。',
        },
        publish_site: {
          type: 'string',
          enum: [SITE_HOME, SITE_MARKET],
          description: '旧参数（兼容）。',
        },
        title: { type: 'string', description: `帖子标题（≤${TITLE_MAX} 字）。` },
        summary: { type: 'string', description: '摘要 / 简介（市集 ≤100 字）。' },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: `图片数组（最多 ${IMAGES_MAX} 张）。`,
        },
        content_markdown: { type: 'string', description: '正文 / 描述文字。' },
        content_html: {
          type: 'string',
          description: '长文排版源 HTML（与 content_markdown 二选一）。',
        },
        category_id: { type: 'integer', minimum: 1, description: '所属类别 id。' },
        cover: { type: 'string', description: '封面图。' },
        allow_copy: {
          type: 'boolean',
          description: '是否允许复制全文。重提时省略 = 保留原帖原值。',
        },
        declare_original: {
          type: 'boolean',
          description: '是否声明原创。重提时省略 = 保留原帖原值。',
        },
        video_url: { type: 'string', description: 'MP4 地址或本机绝对路径。' },
        video_width: { type: 'number', description: '视频宽（正整数像素）。' },
        video_height: { type: 'number', description: '视频高（正整数像素）。' },
        demands: {
          type: 'array',
          maxItems: DEMAND_MAX_COUNT,
          description: `需求卡片（最多 ${DEMAND_MAX_COUNT} 条）。`,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              amount: { type: 'number' },
              img: { type: 'string' },
              sort: { type: 'number' },
            },
            additionalProperties: false,
          },
        },
        demand_amount: {
          type: 'integer',
          minimum: 0,
          maximum: DEMAND_AMOUNT_MAX,
          description: '仅市集：显式需求金额。',
        },
        collection_id: {
          type: 'integer',
          minimum: 1,
          description: '合集 id（重提时不传则保持原值）。',
        },
      },
      required: ['post_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

/** 仅宿主「实例登录」临时进程可见的工具（管理界面发码 / 登录用）。 */
const LOGIN_TOOLS = [
  {
    name: 'send_login_code',
    description:
      `向条目里配置的登录手机号发送短信验证码（不需要先登录）。${entryPrefix()}` +
      '发完要让用户把收到的验证码告诉你，再调用 login_with_code。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'login_with_code',
    description:
      '用短信验证码换取实研派登录凭据，并由插件自己保存（只保存在本机）。成功后返回账号昵称；发布者就是这个账号。',
    inputSchema: {
      type: 'object',
      properties: {
        verification_code: { type: 'string', description: '用户收到的短信验证码（4–8 位数字）。' },
      },
      required: ['verification_code'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

const TOOLS = INSTANCE_LOGIN
  ? LOGIN_TOOLS
  : HOST_LOGIN_UI
    ? CONTENT_TOOLS
    : [...CONTENT_TOOLS, ...LOGIN_TOOLS];

/** 在途 tools/call：requestId → AbortController，供 notifications/cancelled 中止。 */
const inFlight = new Map();

/** @param {string} name @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function dispatch(name, args, signal) {
  // 凭据可能已被管理界面的登录临时进程换新（新进程写盘）：先按文件指纹同步到内存。
  await refreshSession();
  switch (name) {
    case 'get_submission_context':
      return getSubmissionContext(signal);
    case 'list_categories':
      return listCategories(args, signal);
    case 'list_my_submissions':
      return listMySubmissions(args, signal);
    case 'send_login_code':
      if (!EXPOSE_LOGIN_TOOLS) throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
      return sendLoginCode(signal);
    case 'login_with_code':
      if (!EXPOSE_LOGIN_TOOLS) throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
      return loginWithCode(args, signal);
    case 'submit_post':
      return submitPost(args, signal);
    case 'resubmit_post':
      return resubmitPost(args, signal);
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
          '投稿前先调用 get_submission_context 查看登录状态、参数说明、平台配置与可用类别；未登录时请用户到插件管理界面（扩展中心 → 已安装 → 实研派投稿 → 管理）登录该条目；类别用 list_categories 拉取（平台要求类别必填时必须传 category_id）；四种投稿类型用 content_kind 指定：image（组图）/ video（视频）/ longform（写长文，插件自动排版出页面图）/ market（市集，含显式 demand_amount 需求金额）；标签已废弃；投稿后用 list_my_submissions 查询审核状态与驳回原因，审核拒绝可用 resubmit_post 重提。',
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
      debug(
        `tool ${name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `错误：${errorText(error)}` }],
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
    debug(
      `request failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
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
