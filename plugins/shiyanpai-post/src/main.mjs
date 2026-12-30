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
  DEMAND_AMOUNT_MAX,
  DEMAND_DESCRIPTION_MAX,
  DEMAND_MAX_COUNT,
  IMAGE_MAX_BYTES,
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
  VIDEO_MAX_BYTES,
  jwtExpiryMs,
  mapSubmissionList,
  maskMobile,
  normalizeSite,
  normalizeSubmissionQuery,
  normalizeVerificationCode,
  tagSnapshot,
  text,
} from './lib.mjs';
import { defaultStateDir, SessionStore } from './session.mjs';

const SERVER_NAME = 'shiyanpai-post';
const SERVER_VERSION = '0.2.4';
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
};

/** 凭据由插件自己保存：目录默认 `{KEPCUP_HOME:-~/.kepcup}/plugin-data/io.kepcup/shiyanpai-post`。 */
const session = new SessionStore({
  dir: text(process.env.SHIYANPAI_STATE_DIR) || defaultStateDir(),
});

const api = new ShiyanpaiApi({
  baseUrl: config.baseUrl,
  log: (line) => debug(line),
});

/** @param {string} line */
function debug(line) {
  if (process.env.SHIYANPAI_DEBUG === '1') process.stderr.write(`[shiyanpai] ${line}\n`);
}

/** @param {unknown} error */
function errorText(error) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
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
 * 已读入内存的凭据来源（手机号 + 文件指纹 + token）。
 * 凭据由**管理界面的登录临时进程**写盘，长驻的实例进程启动后不会自动知道它变了：
 * 每次工具调用前按文件指纹重读，登录 / 重新登录无需依赖宿主重启进程就能生效。
 * @type {{ mobile: string, stamp: string | null, token: string }}
 */
let loadedSession = { mobile: '', stamp: null, token: '' };

/**
 * 服务端已经判定这张凭证失效：清掉内存与磁盘上的旧 token，避免后续每次调用都失败。
 * @param {string} mobile
 */
async function clearAuthSession(mobile) {
  api.setToken('');
  loadedSession = { mobile, stamp: null, token: '' };
  await session.clear(mobile).catch(() => {});
}

/** 把磁盘上的凭据同步到内存（文件变化或删除都会反映出来；不变时不解析文件）。 */
async function refreshSession() {
  const mobile = configuredMobile();
  if (mobile === '') return;
  const stamp = await session.stamp(mobile).catch(() => null);
  if (stamp === null) {
    if (loadedSession.mobile === mobile && loadedSession.stamp !== null) {
      loadedSession = { mobile, stamp: null, token: '' };
      api.setToken('');
    }
    return;
  }
  if (loadedSession.mobile === mobile && loadedSession.stamp === stamp) return;
  const saved = await session.load(mobile).catch(() => null);
  const token = saved?.token ?? '';
  loadedSession = { mobile, stamp, token };
  api.setToken(token);
}

/** 登录进程刚写完盘：同步记录新指纹与 token，避免下一次刷新误判成「被别的进程改了」。 */
async function rememberSavedSession(mobile, token) {
  const stamp = await session.stamp(mobile).catch(() => null);
  loadedSession = { mobile, stamp, token };
}

await refreshSession();

const FIELD_GUIDE = [
  {
    key: 'post_type',
    title: '帖子类型',
    required: false,
    type: 'string',
    enum: [POST_IMAGE, POST_VIDEO],
    description: `默认「${POST_IMAGE}」。视频帖不需要正文，但必须提供 video_url / video_width / video_height / cover。`,
  },
  {
    key: 'publish_site',
    title: '发布站点',
    required: false,
    type: 'string',
    enum: [SITE_HOME, SITE_MARKET],
    description: `默认「${SITE_HOME}」。站点决定标签组（首页 tagType=2 / 市集 tagType=3）；只有市集帖能提交 demands。`,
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
    title: '简介',
    required: false,
    type: 'string',
    maxLength: SUMMARY_MAX,
    description: '列表 / 卡片上的简介，不超过 100 字；可留空。视频帖的说明写在这里。',
  },
  {
    key: 'content_markdown',
    title: '正文（Markdown，推荐）',
    required: false,
    type: 'string',
    description:
      'GFM Markdown：标题、列表、表格、代码块、图片都支持。图片写 ![说明](http(s) URL 或本机绝对路径)，本机图片会自动上传。与 content_html 二选一；视频帖不要传。',
  },
  {
    key: 'content_html',
    title: '正文（HTML，进阶）',
    required: false,
    type: 'string',
    description:
      '已经排版好的 HTML；与 content_markdown 二选一。服务端按白名单清洗标签 / 属性与链接协议。',
  },
  {
    key: 'cover',
    title: '封面图',
    required: true,
    type: 'string',
    description:
      'http(s) 图片 URL、data URI 或本机绝对路径（png / jpg / webp / gif / bmp / tiff，≤20MB）。图文与视频帖都需要。',
  },
  {
    key: 'tags',
    title: '标签',
    required: false,
    type: 'array',
    description:
      '标签 id 或名称的数组（也接受逗号分隔字符串），必须来自当前站点 list_tags 返回的条目；优先用 id，名称里可能含空格 / 表情。',
  },
  {
    key: 'video_url',
    title: '视频地址',
    required: false,
    type: 'string',
    description: '仅视频帖：http(s) MP4 地址或本机绝对路径（≤20MB，仅 MP4）。',
  },
  {
    key: 'video_width',
    title: '视频宽',
    required: false,
    type: 'number',
    description: '仅视频帖：正整数像素，App 用它计算显示比例。',
  },
  {
    key: 'video_height',
    title: '视频高',
    required: false,
    type: 'number',
    description: '仅视频帖：正整数像素。',
  },
  {
    key: 'demands',
    title: '需求（仅市集）',
    required: false,
    type: 'array',
    description: `市集帖可选的需求卡片，最多 ${DEMAND_MAX_COUNT} 条；每项 { name?, description?, amount?, img?, sort? }，说明 ≤${DEMAND_DESCRIPTION_MAX} 字，金额为 ${DEMAND_AMOUNT_MAX} 以内的整数。`,
  },
  {
    key: 'draft_id',
    title: '草稿 ID',
    required: false,
    type: 'number',
    description: '从草稿发布时带上；发布成功后后端会删除该草稿。',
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

/** @param {AbortSignal} signal */
async function tagGroups(signal) {
  const groups = [];
  for (const site of [SITE_HOME, SITE_MARKET]) {
    const tagType = site === SITE_MARKET ? 3 : 2;
    const tags = tagSnapshot(await api.tags(tagType, signal));
    groups.push({ site, tagType, tags });
  }
  return groups;
}

/** @param {AbortSignal} signal */
async function getSubmissionContext(signal) {
  const login = await loginStatus(signal);
  /** @type {string[]} */
  const warnings = [];
  let tags = null;
  if (login.status === 'ok') {
    try {
      tags = await tagGroups(signal);
    } catch (error) {
      warnings.push(`获取标签失败：${errorText(error)}`);
    }
  }
  if (login.status === 'ok' && login.account?.postPermission === 0) {
    warnings.push('当前账号的发帖权限已被平台关闭（postPermission=0），提交会被拒绝。');
  }
  return JSON.stringify(
    {
      entry: { note: config.note, mobile: maskMobile(configuredMobile()) },
      login,
      // 没有任何预填值：所有投稿参数都由 Bot 根据用户要求填写。
      parameters: FIELD_GUIDE,
      tags,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    null,
    2,
  );
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function listTags(args, signal) {
  const raw = args.site ?? args.publish_site;
  if (raw === undefined || raw === null || text(raw) === '') {
    return JSON.stringify({ groups: await tagGroups(signal) }, null, 2);
  }
  const site = normalizeSite(raw);
  const tagType = site === SITE_MARKET ? 3 : 2;
  const tags = tagSnapshot(await api.tags(tagType, signal));
  return JSON.stringify({ site, tagType, tags }, null, 2);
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
    await rememberSavedSession(mobile, api.token);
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
async function submitPost(args, signal) {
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
  const result = await api.submit(
    {
      postType: args.post_type,
      site: args.publish_site,
      title: args.title,
      summary: args.summary,
      contentMarkdown: args.content_markdown,
      contentHtml: args.content_html,
      cover: args.cover,
      tags: args.tags,
      video: args.video_url,
      videoWidth: args.video_width,
      videoHeight: args.video_height,
      demands: args.demands,
      draftId: args.draft_id,
    },
    signal,
  );
  return JSON.stringify(
    {
      ok: true,
      postId: result.postId,
      postType: result.postType,
      site: result.site,
      title: result.title,
      summary: result.summary,
      tags: result.tags,
      coverUrl: result.coverUrl,
      videoUrl: result.videoUrl,
      account: { mobile: maskMobile(mobile) },
      message:
        '已提交投稿，平台会先做敏感词与人工审核；审核通过前不会在 App 展示。' +
        '审核状态可用 list_my_submissions 传 post_id 查询该帖状态。',
    },
    null,
    2,
  );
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
    const submissions = mapSubmissionList(firstPage.list);
    /** @type {Record<string, unknown>} */
    const result = {
      ok: true,
      page: { pageNum: query.pageNum, pageSize: query.pageSize, total: firstPage.total },
      submissions,
    };
    if (query.postId !== null) {
      let hit = submissions.find((row) => row.id === query.postId) ?? null;
      let pages = 1;
      let scanned = submissions.length;
      let truncated = false;
      if (hit === null) {
        // 只有请求本身就是「第 1 页、每页 50 条」时才复用首页；否则首页已看过的条数
        // 计入 scanned，再从第 1 页按每页 50 条重查。
        const reuseFirst = query.pageNum === 1 && query.pageSize === SUBMISSION_SEARCH_PAGE_SIZE;
        let total = firstPage.total;
        let searchScanned = reuseFirst ? submissions.length : 0;
        if (!(reuseFirst && searchScanned >= total)) {
          const startPage = reuseFirst ? 2 : 1;
          for (let pageNum = startPage; pageNum <= SUBMISSION_SEARCH_MAX_PAGES; pageNum += 1) {
            const page = await api.myPosts(
              { pageNum, pageSize: SUBMISSION_SEARCH_PAGE_SIZE, ...filters },
              signal,
            );
            const rows = mapSubmissionList(page.list);
            total = page.total;
            pages += 1;
            scanned += rows.length;
            searchScanned += rows.length;
            hit = rows.find((row) => row.id === query.postId) ?? null;
            if (hit !== null || rows.length === 0 || searchScanned >= total) break;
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
      `读取当前实研派投稿条目的登录状态、账号信息、投稿参数说明与两个站点的可用标签。${entryPrefix()}` +
      '没有任何预填值：所有投稿字段都由你根据用户要求填写。投稿前先调用它；未登录时让用户到插件管理界面登录该条目。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_tags',
    description:
      '拉取实研派当前可用的帖子标签（首页 tagType=2 / 市集 tagType=3）。投稿时 tags 只能从这里返回的条目里选。',
    inputSchema: {
      type: 'object',
      properties: {
        site: {
          type: 'string',
          enum: [SITE_HOME, SITE_MARKET],
          description: '不传时返回首页与市集两组标签。',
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
      '传 post_id 时额外返回 search（pages=实际翻查页数含首页，scanned=实际逐条比对的条数，truncated=true 表示超过 1000 条仍未查到；传入非默认分页时首页与重查页可能重叠计数）。结果按帖子 id 倒序（最新在前）。',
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
            '指定帖子 id（正整数，通常来自 submit_post 返回的 postId）：额外返回 submission（命中行；筛选条件下未命中或超过最近 1000 条均为 null）与 search（pages / scanned / truncated）；接口不支持按 id 过滤，插件会跨页匹配。筛选条件（status / post_type / site）同样作用于 id 跨页检索，会缩短扫描范围。',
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
      '完整参数都与 App 发布接口一致：post_type、publish_site、title、summary、正文（Markdown 或 HTML）、cover、tags、视频（video_url / video_width / video_height）、市集需求 demands、草稿 draft_id。' +
      `正文优先用 content_markdown（GFM），服务端转 HTML 并清洗；封面、正文图片与本地视频会自动上传到平台图床。标签先用 list_tags 拉取，只能从返回条目里选。`,
    inputSchema: {
      type: 'object',
      properties: {
        post_type: {
          type: 'string',
          enum: [POST_IMAGE, POST_VIDEO],
          description: `帖子类型，默认「${POST_IMAGE}」。`,
        },
        publish_site: {
          type: 'string',
          enum: [SITE_HOME, SITE_MARKET],
          description: `发布站点，默认「${SITE_HOME}」。`,
        },
        title: { type: 'string', description: `帖子标题（≤${TITLE_MAX} 字）。` },
        summary: { type: 'string', description: `帖子简介（≤${SUMMARY_MAX} 字）。` },
        content_markdown: {
          type: 'string',
          description:
            'GFM Markdown 正文（图文帖推荐）。图片写 ![说明](http(s) URL 或本机绝对路径)；本机图片会自动上传。与 content_html 二选一。',
        },
        content_html: {
          type: 'string',
          description: '已排版好的 HTML 正文（进阶）；与 content_markdown 二选一。',
        },
        cover: {
          type: 'string',
          description: `封面图：http(s) URL、data URI 或本机绝对路径（png/jpg/webp/gif/bmp/tiff，≤${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB）。`,
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '标签 id 或名称数组（优先 id）；必须是 list_tags 返回的条目。',
        },
        video_url: {
          type: 'string',
          description: `视频帖必填：http(s) MP4 地址或本机绝对路径（≤${Math.round(VIDEO_MAX_BYTES / 1024 / 1024)}MB）。`,
        },
        video_width: { type: 'number', description: '视频帖必填：正整数像素宽。' },
        video_height: { type: 'number', description: '视频帖必填：正整数像素高。' },
        demands: {
          type: 'array',
          description: '仅市集帖可选的需求卡片列表。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '需求名称。' },
              description: {
                type: 'string',
                description: `需求说明（≤${DEMAND_DESCRIPTION_MAX} 字）。`,
              },
              amount: { type: 'number', description: '金额（0 起的整数）。' },
              img: { type: 'string', description: '需求图片：http(s) URL 或本机绝对路径。' },
              sort: { type: 'number', description: '排序（非负整数，缺省按数组顺序）。' },
            },
            additionalProperties: false,
          },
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
    case 'list_tags':
      return listTags(args, signal);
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
          '投稿前先调用 get_submission_context 查看登录状态与参数说明；未登录时请用户到插件管理界面（扩展中心 → 已安装 → 实研派投稿 → 管理）登录该条目；标签用 list_tags 拉取；投稿后用 list_my_submissions 查询审核状态与驳回原因。',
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
