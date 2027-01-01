/**
 * 实研派投稿 CLI（标准 Agent Skill 随附的单文件 Node CLI）。
 *
 * 能力：
 * - login / logout / status(whoami)：手机号 + 短信验证码登录，凭证只由 CLI 保存在本机；
 * - context：登录状态、投稿参数说明、平台投稿配置（是否要求类别）与两个站点的可用类别；
 * - categories：拉取首页 / 市集可用类别（投稿的 category_id 只能从这里选）；
 * - submit：完整投稿（组图 images / 写长文（只给文字，自动排版成页面图）/ 视频、首页 / 市集、
 *   类别、原创声明、允许复制全文、市集需求）；**必须带 --confirm**，否则本地直接拒绝、不发请求；
 * - submissions：只读查询「我的投稿」的审核状态、驳回原因与是否可重投（可按 --post-id 定位）。
 *
 * 0.3.0 起：标签已废弃（不再有 --tags / tags 命令）；图文带 --images 是组图帖，只给文字是写长文。
 *
 * 凭证只从 `~/.config/shiyanpai-post/credentials.json`（0600）读取，不接受命令行参数 /
 * 环境变量里的 token；任何输出与错误信息都会对已知 token 与类 JWT 字符串做脱敏。
 */
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASE_URL, ShiyanpaiApi } from './api.mjs';
import { CredentialStore, defaultConfigDir, PENDING_TTL_MS } from './credentials.mjs';
import {
  DEMAND_AMOUNT_MAX,
  DEMAND_DESCRIPTION_MAX,
  DEMAND_MAX_COUNT,
  GALLERY_CONTENT_MAX,
  IMAGES_MAX,
  MODE_GALLERY,
  MODE_LONGFORM,
  POST_IMAGE,
  POST_VIDEO,
  SITE_HOME,
  SITE_MARKET,
  SUBMISSIONS_DEFAULT_PAGE_SIZE,
  SUBMISSIONS_MAX_PAGE_SIZE,
  SUMMARY_MAX,
  TITLE_MAX,
  ToolError,
  VIDEO_MAX_BYTES,
  compactSubmissionRow,
  jwtExpiryMs,
  mapSubmissionList,
  maskMobile,
  normalizeMobile,
  normalizeSite,
  normalizeSubmissionQuery,
  normalizeVerificationCode,
  redactSecrets,
  text,
} from './lib.mjs';

export { DEFAULT_BASE_URL };
export const CLI_NAME = 'shiyanpai-post';
/** 版本号；build.mjs 会校验它与 package.json 一致。 */
export const CLI_VERSION = '1.1.0';

const LOGIN_GUIDE =
  `运行 \`${CLI_NAME} login\`（交互式，推荐让用户在自己的终端执行），` +
  `或 \`${CLI_NAME} login --phone <11位手机号>\` 发送验证码后再运行 ` +
  `\`${CLI_NAME} login --verify <验证码>\`（Agent 代跑两段式）`;

const FIELD_GUIDE = [
  {
    key: 'post_type',
    flag: '--post-type',
    title: '帖子类型',
    required: false,
    type: 'string',
    enum: [POST_IMAGE, POST_VIDEO],
    description: `默认「${POST_IMAGE}」。视频帖不需要正文，但必须提供 --video / --video-width / --video-height / --cover。`,
  },
  {
    key: 'publish_site',
    flag: '--site',
    title: '发布站点',
    required: false,
    type: 'string',
    enum: [SITE_HOME, SITE_MARKET],
    description: `默认「${SITE_HOME}」。写长文（只给文字）只能发首页；市集请用 --images 组图。只有市集帖能提交 --demands。`,
  },
  {
    key: 'title',
    flag: '--title',
    title: '标题',
    required: true,
    type: 'string',
    maxLength: TITLE_MAX,
    description: '纯文本标题，不超过 255 字；不要写 HTML。',
  },
  {
    key: 'summary',
    flag: '--summary',
    title: '摘要 / 简介',
    required: false,
    type: 'string',
    maxLength: SUMMARY_MAX,
    description:
      '不超过 500 字；可留空（写长文时留空会自动取正文前 120 字作摘要）。视频帖的说明写在这里。',
  },
  {
    key: 'images',
    flag: '--images（可重复）',
    title: '组图（图文多图）',
    required: false,
    type: 'array',
    description:
      `有序图片数组（最多 ${IMAGES_MAX} 张，顺序即展示顺序，首张封面）：每项是 http(s) 图片 URL、data URI 或本机绝对路径（png / jpg / webp / gif / bmp / tiff，≤20MB），本机文件会自动上传。` +
      '传了 --images 就是组图帖：--content 按纯文本描述提交（≤1000 字），--cover 可省略（默认用第一张）。标签已废弃，投稿不再使用标签。',
  },
  {
    key: 'content_markdown',
    flag: '--content / --content-file',
    title: '正文（文字稿件）',
    required: false,
    type: 'string',
    description:
      `两种用法：① 传了 --images（组图帖）：原样按纯文本描述提交（≤${GALLERY_CONTENT_MAX} 字，可含 #话题，不接受 --content-html）；` +
      '② 没传 --images（写长文）：CLI 按实研派官方长文版式把正文排版成页面图（封面 + 正文页，最多 54 页）上传后投稿，正文原文纯文本仍随帖保存。长文正文不支持插图。--content-file <路径> 从文件读取，传 - 从标准输入读取；与 --content-html 二选一，视频帖不要传。',
  },
  {
    key: 'content_html',
    flag: '--content-html / --content-html-file',
    title: '正文（HTML，进阶，仅写长文）',
    required: false,
    type: 'string',
    description:
      '已经排版好的 HTML；与 --content 系列二选一。只用于写长文时作为排版源（不支持 <img>）；组图帖正文只支持纯文本，传 --images 时不要传 --content-html。',
  },
  {
    key: 'category_id',
    flag: '--category-id',
    title: '类别 ID',
    required: false,
    type: 'number',
    description:
      '所属类别 id（先运行 categories 命令看当前站点可用类别）。平台开启「类别必填」时缺失会被拒绝（CLI 也会提前报错并列可用类别）；类别必须属于所选站点。',
  },
  {
    key: 'cover',
    flag: '--cover',
    title: '封面图',
    required: false,
    type: 'string',
    description:
      'http(s) 图片 URL、data URI 或本机绝对路径（png / jpg / webp / gif / bmp / tiff，≤20MB）。视频帖必填；组图可省略（默认用第一张图）；写长文时传了就用它渲染自定义封面页。',
  },
  {
    key: 'allow_copy',
    flag: '--allow-copy <true|false>',
    title: '允许复制全文',
    required: false,
    type: 'boolean',
    description: '默认 true。长文帖：false 时读者不能复制全文（正文原文仍随帖保存）。',
  },
  {
    key: 'declare_original',
    flag: '--declare-original',
    title: '声明原创',
    required: false,
    type: 'boolean',
    description: '默认 false；加 --declare-original 表示声明原创。',
  },
  {
    key: 'video_url',
    flag: '--video',
    title: '视频地址',
    required: false,
    type: 'string',
    description: '仅视频帖：http(s) MP4 地址或本机绝对路径（≤20MB，仅 MP4）。',
  },
  {
    key: 'video_width',
    flag: '--video-width',
    title: '视频宽',
    required: false,
    type: 'number',
    description: '仅视频帖：正整数像素，App 用它计算显示比例。',
  },
  {
    key: 'video_height',
    flag: '--video-height',
    title: '视频高',
    required: false,
    type: 'number',
    description: '仅视频帖：正整数像素。',
  },
  {
    key: 'demands',
    flag: '--demands / --demands-file',
    title: '需求（仅市集）',
    required: false,
    type: 'array',
    description: `市集帖可选的需求卡片，最多 ${DEMAND_MAX_COUNT} 条；每项 { name?, description?, amount?, img?, sort? }，说明 ≤${DEMAND_DESCRIPTION_MAX} 字，金额为 ${DEMAND_AMOUNT_MAX} 以内的整数。--demands '<JSON 数组>' 或 --demands-file <路径>。`,
  },
  {
    key: 'draft_id',
    flag: '--draft-id',
    title: '草稿 ID',
    required: false,
    type: 'number',
    description: '从草稿发布时带上；发布成功后后端会删除该草稿。',
  },
];

const HELP_TEXT = `实研派投稿 CLI ${CLI_VERSION}（标准 Agent Skill 随附；Node.js >= 20，无外部运行时依赖）

用法：
  ${CLI_NAME} <命令> [选项]

命令：
  login                             交互式登录：提示手机号 → 发送验证码 → 提示输入验证码 → 保存凭据
  login --phone <11位手机号>         发送短信验证码（两段式第 1 步）
  login --verify <4-8位验证码>       用收到的验证码完成登录并保存凭据（第 2 步）
  status | whoami                   查看是否已登录（只显示脱敏手机号，绝不打印凭据）
  logout                            删除本机保存的凭据
  context                           查看登录状态、投稿参数说明、平台投稿配置与首页 / 市集可用类别
  categories [--site 首页|市集]      拉取可用类别与是否必须选类别（category_id 只能从这里选）
  submissions [选项]                查看我的投稿审核状态、驳回原因与能否重投（只读）
  submit <选项> --confirm           提交投稿；必须带 --confirm，否则拒绝且不发任何请求

submissions 选项（默认输出文本，加 --json 输出 JSON）：
  --status <reviewing|published|failed>  按审核状态筛选（不传或 all 为全部）
  --type <图文|视频>                按帖子类型筛选
  --site <首页|市集>                按发布站点筛选
  --post-id <正整数>                按帖子 ID 本地跨页查找（每页 50 条，忽略 --page / --page-size）
  --page <正整数>                   页码，默认 1
  --page-size <1-${SUBMISSIONS_MAX_PAGE_SIZE}>               每页条数，默认 ${SUBMISSIONS_DEFAULT_PAGE_SIZE}
  --json                            输出 JSON（供程序解析）

submit 选项：
  --post-type <图文|视频>            默认 图文
  --site <首页|市集>                 默认 首页；写长文（只给文字）只能发首页
  --title <文本>                     必填，≤${TITLE_MAX} 字
  --summary <文本>                   ≤${SUMMARY_MAX} 字；长文留空自动取正文前 120 字
  --content <Markdown>               组图帖：纯文本描述（≤${GALLERY_CONTENT_MAX} 字）；写长文：Markdown 排版源（不支持图片）
  --content-file <路径>              从文件读取正文；传 - 表示从标准输入读取
  --content-html <HTML>              已排版 HTML 正文（进阶，仅写长文；与 --content 二选一）
  --content-html-file <路径>         从文件读取 HTML 正文
  --images <图片>                    组图图片，可重复传 --images；http(s) URL、data URI 或本机绝对路径（≤${IMAGES_MAX} 张，首张封面）
  --cover <地址|本机路径>            封面（视频帖必填；组图可省略；写长文时传了就用它做自定义封面页）
  --category-id <正整数>             类别 id（先运行 categories；平台要求必填时必须传）
  --allow-copy <true|false>          是否允许复制全文，默认 true
  --declare-original                 声明原创（默认不声明）
  --video <地址|本机路径>            视频帖必填；MP4，≤${Math.round(VIDEO_MAX_BYTES / 1024 / 1024)}MB
  --video-width <正整数>             视频帖必填
  --video-height <正整数>            视频帖必填
  --demands <JSON数组>               仅市集帖：需求卡片数组（或改用 --demands-file <路径>）
  --draft-id <正整数>                从草稿发布时带上
  --confirm                          确认提交（用户明确确认后才能加）

输出约定：
  - 成功时标准输出是一份 JSON；错误时标准错误是可读信息，退出码非 0。
  - 凭据由 CLI 保存在 ~/.config/shiyanpai-post/credentials.json（目录 0700 / 文件 0600），
    不会打印、也不接受通过命令行参数或环境变量传入。不要读取或转述该文件。

示例：
  node scripts/${CLI_NAME}.mjs login
  node scripts/${CLI_NAME}.mjs login --phone 13800000000
  node scripts/${CLI_NAME}.mjs login --verify 123456
  node scripts/${CLI_NAME}.mjs submit --confirm --title "标题" --summary "简介" \\
    --content-file ./post.md --images ./1.png --images ./2.png --category-id 11 --site 首页
  node scripts/${CLI_NAME}.mjs submit --confirm --title "长文标题" --content-file ./article.md \\
    --category-id 11
  node scripts/${CLI_NAME}.mjs submissions --post-id 4321
  node scripts/${CLI_NAME}.mjs submissions --status failed --json
`;

function errorText(error) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function errorInfo(error) {
  if (error instanceof ToolError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: 'ERROR', message: error.message || error.name };
  return { code: 'ERROR', message: String(error) };
}

/** @param {Record<string, unknown>} options */
function createContext(options) {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const store = new CredentialStore({
    dir: options.configDir ?? defaultConfigDir(),
  });
  const api = new ShiyanpaiApi({
    baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
    fetchImpl: options.fetchImpl,
  });
  /** @type {Set<string>} */
  const secrets = new Set();
  return {
    stdin,
    stdout,
    stderr,
    store,
    api,
    secrets,
    /** 记录并设置当前 token（用于请求与输出脱敏；清空请求 token 时仍保留脱敏集合）。 */
    setToken(token) {
      const value = text(token);
      if (value !== '') secrets.add(value);
      api.setToken(value);
    },
    resetToken() {
      api.setToken('');
    },
  };
}

/** 把输出里可能出现的凭证统一脱敏后写出。 */
function writeJson(ctx, value) {
  const body = redactSecrets(JSON.stringify(value, null, 2), ctx.secrets);
  ctx.stdout.write(`${body}\n`);
}

function writeText(ctx, value) {
  ctx.stdout.write(`${redactSecrets(String(value ?? ''), ctx.secrets)}\n`);
}

function writeError(ctx, code, message) {
  ctx.stderr.write(`错误（${code}）：${redactSecrets(message, ctx.secrets)}\n`);
}

/**
 * 轻量参数解析：支持 `--flag value`、`--flag=value`、重复多值参数与布尔开关。
 * 不接受位置参数；未知参数直接报错。
 * @param {string[]} argv
 * @param {{ booleans?: string[], values?: string[], multi?: string[] }} spec
 */
function parseFlags(argv, spec) {
  const booleans = new Set(spec.booleans ?? []);
  const values = new Set(spec.values ?? []);
  const multi = new Set(spec.multi ?? []);
  /** @type {Map<string, string | true | string[]>} */
  const result = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('-') || token === '-' || token === '--') {
      throw new ToolError('INVALID_ARGS', `不接受位置参数：${token}。运行 --help 查看用法。`);
    }
    let name = token;
    let inline;
    const eq = token.indexOf('=');
    if (eq !== -1) {
      name = token.slice(0, eq);
      inline = token.slice(eq + 1);
    }
    const key = name.replace(/^--?/, '');
    if (booleans.has(key)) {
      if (inline !== undefined) {
        throw new ToolError('INVALID_ARGS', `${name} 是开关参数，不接受值。`);
      }
      result.set(key, true);
      continue;
    }
    if (!values.has(key) && !multi.has(key)) {
      throw new ToolError('INVALID_ARGS', `未知参数：${name}。运行 --help 查看用法。`);
    }
    let value = inline;
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) {
        throw new ToolError('INVALID_ARGS', `${name} 缺少值。`);
      }
      value = argv[index];
    }
    if (multi.has(key)) {
      const current = result.get(key);
      const list = Array.isArray(current) ? current : [];
      list.push(value);
      result.set(key, list);
    } else {
      if (result.has(key)) {
        throw new ToolError('INVALID_ARGS', `${name} 只能传一次。`);
      }
      result.set(key, value);
    }
  }
  return result;
}

/** 读取整个可读流为文本（用于 `--content-file -`）。 */
async function readStreamText(stream) {
  let out = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  }
  return out;
}

async function readTextFile(filePath, label) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    const detail =
      error !== null && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : errorText(error);
    throw new ToolError('FILE_READ', `无法读取${label}：${filePath}（${detail}）。`);
  }
}

/** 交互式行读取：提示写 stderr，从 stdin 取一行（管道喂 stdin 也可用）。 */
function createPrompter(input, output) {
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
    terminal: Boolean(input?.isTTY),
  });
  const iterator = rl[Symbol.asyncIterator]();
  let closed = false;
  return {
    async ask(promptText) {
      output.write(promptText);
      const next = await iterator.next();
      if (next.done) {
        throw new ToolError(
          'INPUT_EOF',
          `没有从标准输入读到内容。请重新运行交互式 ${CLI_NAME} login，或使用 login --phone / --verify 两段式。`,
        );
      }
      return String(next.value);
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        rl.close();
      } catch {
        // ignore
      }
      try {
        input?.pause?.();
      } catch {
        // ignore
      }
    },
  };
}

function authMissingMessage() {
  return `尚未登录实研派。请${LOGIN_GUIDE}。`;
}

function credentialsCorruptMessage(ctx) {
  return (
    `本机凭据文件无法解析或已损坏：${ctx.store.credentialsPath}。` +
    `请运行 \`${CLI_NAME} logout\` 清除后重新登录（${LOGIN_GUIDE}）。`
  );
}

async function requireCredentials(ctx) {
  const loaded = await ctx.store.load();
  if (loaded.status === 'missing') {
    throw new ToolError('AUTH_MISSING', authMissingMessage());
  }
  if (loaded.status === 'corrupt') {
    throw new ToolError('CREDENTIALS_CORRUPT', credentialsCorruptMessage(ctx));
  }
  ctx.setToken(loaded.credentials.token);
  return loaded.credentials;
}

async function requireLiveCredentials(ctx) {
  const credentials = await requireCredentials(ctx);
  const expiry = jwtExpiryMs(credentials.token);
  if (expiry !== null && expiry <= Date.now()) {
    // 过期凭据留着没有用：和服务端判定的 AUTH 一样清掉本机旧凭据，再引导重新登录。
    await ctx.store.clear().catch(() => {});
    ctx.resetToken();
    throw new ToolError(
      'AUTH_EXPIRED',
      `实研派登录已过期（${new Date(expiry).toISOString()}）。本机失效凭据已清除，请重新${LOGIN_GUIDE}。`,
    );
  }
  return credentials;
}

/** 服务端判定凭据失效：清掉本机旧凭据后抛出可读错误。 */
async function callAuthed(ctx, run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ToolError && error.code === 'AUTH') {
      await ctx.store.clear().catch(() => {});
      ctx.resetToken();
      throw new ToolError('AUTH', `${error.message} 本机失效凭据已清除。`);
    }
    throw error;
  }
}

/** 首页 / 市集两站点的可用类别（游客可读）；单站点失败记 warning。 */
async function categoryGroups(ctx) {
  const groups = [];
  const warnings = [];
  for (const site of [SITE_HOME, SITE_MARKET]) {
    try {
      const categories = await ctx.api.categories(site);
      groups.push({ site, categories });
    } catch (error) {
      warnings.push(`获取「${site}」类别失败：${errorText(error)}`);
      groups.push({ site, categories: [] });
    }
  }
  return { groups, warnings };
}

/** 登录成功后的收尾：读账号资料 → 保存凭据 → 清理待验证状态。 */
async function finishLogin(ctx, mobile, rawCode) {
  const verificationCode = normalizeVerificationCode(rawCode);
  let token;
  try {
    token = await ctx.api.loginWithCode(mobile, verificationCode);
  } catch (error) {
    if (
      error instanceof ToolError &&
      error.code === 'PLATFORM' &&
      error.message.includes('code 50000')
    ) {
      throw new ToolError(
        'LOGIN_FAILED',
        `验证码错误或已过期（${error.message}）。请确认短信验证码后重试，或重新运行 ${CLI_NAME} login --phone <手机号> 获取新验证码。`,
      );
    }
    throw error;
  }
  ctx.setToken(token);
  let account = null;
  /** @type {string[]} */
  const warnings = [];
  try {
    const me = await ctx.api.me();
    account = {
      userId: Number(me?.userId) || null,
      nickName: text(me?.nickName),
      postPermission: Number(me?.postPermission ?? 1),
    };
  } catch (error) {
    warnings.push(`登录成功，但读取账号资料失败：${errorText(error)}`);
  }
  try {
    await ctx.store.save({
      token,
      mobileMasked: maskMobile(mobile),
      account,
    });
  } catch (error) {
    // 凭据没落到本机 = 这次登录不算完成。
    throw new ToolError(
      'SESSION_SAVE_FAILED',
      `登录成功，但凭据保存到本机失败：${errorText(error)}。请检查 ${ctx.store.dir} 目录权限后重试。`,
    );
  }
  await ctx.store.clearPending().catch(() => {});
  return {
    ok: true,
    loggedIn: true,
    mobile: maskMobile(mobile),
    account,
    message: `已登录实研派${account?.nickName ? `（${account.nickName}）` : ''}；凭据已由 CLI 保存在本机（不会显示，也不要读取或转述）。后续投稿都会以该用户身份发布。`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function loginCommand(ctx, argv) {
  const flags = parseFlags(argv, { values: ['phone', 'verify'] });
  const phone = flags.get('phone');
  const verify = flags.get('verify');
  if (typeof phone === 'string' && typeof verify === 'string') {
    throw new ToolError(
      'INVALID_ARGS',
      '请分两步完成登录：先用 --phone 发送验证码，再用 --verify 提交验证码。',
    );
  }
  if (typeof verify === 'string') {
    const pending = await ctx.store.loadPending();
    if (pending.status === 'missing') {
      throw new ToolError(
        'PENDING_MISSING',
        `没有待验证的登录请求。请先运行 ${CLI_NAME} login --phone <11位手机号> 发送验证码。`,
      );
    }
    if (pending.status === 'expired') {
      await ctx.store.clearPending().catch(() => {});
      throw new ToolError(
        'PENDING_EXPIRED',
        `上一次发送的验证码已超过 ${Math.round(PENDING_TTL_MS / 60_000)} 分钟。请重新运行 ${CLI_NAME} login --phone <11位手机号>。`,
      );
    }
    if (pending.status !== 'ok') {
      await ctx.store.clearPending().catch(() => {});
      throw new ToolError(
        'PENDING_INVALID',
        `待验证的登录状态无效。请重新运行 ${CLI_NAME} login --phone <11位手机号>。`,
      );
    }
    const result = await finishLogin(ctx, pending.mobile, verify);
    writeJson(ctx, result);
    return 0;
  }
  if (typeof phone === 'string') {
    const mobile = normalizeMobile(phone);
    await ctx.api.sendLoginCode(mobile);
    await ctx.store.savePending(mobile, Date.now());
    writeJson(ctx, {
      ok: true,
      mobile: maskMobile(mobile),
      message: `验证码已发送。请让用户把收到的短信验证码告诉你，再运行 ${CLI_NAME} login --verify <验证码> 完成登录；验证码只用于这一次命令，不要写入文件或记忆。`,
    });
    return 0;
  }
  // 交互式：提示手机号 → 发码 → 提示验证码 → 保存。
  const prompter = createPrompter(ctx.stdin, ctx.stderr);
  try {
    const phoneInput = await prompter.ask('请输入实研派登录手机号（11 位）: ');
    const mobile = normalizeMobile(phoneInput);
    await ctx.api.sendLoginCode(mobile);
    ctx.stderr.write('验证码已发送，请查收短信。\n');
    const codeInput = await prompter.ask('请输入短信验证码: ');
    const result = await finishLogin(ctx, mobile, codeInput);
    writeJson(ctx, result);
    return 0;
  } finally {
    prompter.close();
  }
}

async function logoutCommand(ctx, argv) {
  parseFlags(argv, {});
  const removedCredentials = await ctx.store.clear();
  const removedPending = await ctx.store.clearPending();
  writeJson(ctx, {
    ok: true,
    loggedIn: false,
    removed: removedCredentials || removedPending,
    message: '已退出并删除本机保存的凭据。',
  });
  return 0;
}

async function statusCommand(ctx, argv) {
  parseFlags(argv, {});
  const loaded = await ctx.store.load();
  if (loaded.status === 'missing') {
    writeJson(ctx, {
      loggedIn: false,
      status: 'logged_out',
      message: authMissingMessage(),
    });
    return 0;
  }
  if (loaded.status === 'corrupt') {
    writeJson(ctx, {
      loggedIn: false,
      status: 'credentials_corrupt',
      message: credentialsCorruptMessage(ctx),
    });
    return 0;
  }
  const credentials = loaded.credentials;
  ctx.setToken(credentials.token);
  const expiry = jwtExpiryMs(credentials.token);
  const expiresAt = expiry === null ? null : new Date(expiry).toISOString();
  if (expiry !== null && expiry <= Date.now()) {
    writeJson(ctx, {
      loggedIn: false,
      status: 'expired',
      mobile: credentials.mobileMasked,
      expiresAt,
      message: `登录已过期。请重新${LOGIN_GUIDE}。`,
    });
    return 0;
  }
  try {
    const me = await ctx.api.me();
    writeJson(ctx, {
      loggedIn: true,
      status: 'ok',
      mobile: credentials.mobileMasked || maskMobile(text(me?.mobile)),
      expiresAt,
      account: {
        userId: Number(me?.userId) || null,
        nickName: text(me?.nickName),
        postPermission: Number(me?.postPermission ?? 1),
      },
    });
  } catch (error) {
    if (error instanceof ToolError && error.code === 'AUTH') {
      await ctx.store.clear().catch(() => {});
      ctx.resetToken();
      writeJson(ctx, {
        loggedIn: false,
        status: 'logged_out',
        mobile: credentials.mobileMasked,
        message: `${error.message} 本机失效凭据已清除。`,
      });
    } else {
      writeJson(ctx, {
        loggedIn: false,
        status: 'unknown',
        mobile: credentials.mobileMasked,
        message: `无法验证登录状态：${errorText(error)}`,
      });
    }
  }
  return 0;
}

async function contextCommand(ctx, argv) {
  parseFlags(argv, {});
  const loaded = await ctx.store.load();
  /** @type {Record<string, unknown>} */
  let login;
  /** @type {{ categoryMode: string, categoryRequired: boolean } | null} */
  let contentConfig = null;
  /** @type {string[]} */
  const warnings = [];
  try {
    contentConfig = await ctx.api.contentConfig();
  } catch (error) {
    warnings.push(`获取投稿配置失败：${errorText(error)}`);
  }
  const categoryResult = await categoryGroups(ctx);
  const categories = categoryResult.groups;
  warnings.push(...categoryResult.warnings);
  if (loaded.status === 'missing') {
    login = { loggedIn: false, status: 'logged_out', message: authMissingMessage() };
  } else if (loaded.status === 'corrupt') {
    login = {
      loggedIn: false,
      status: 'credentials_corrupt',
      message: credentialsCorruptMessage(ctx),
    };
  } else {
    const credentials = loaded.credentials;
    ctx.setToken(credentials.token);
    const expiry = jwtExpiryMs(credentials.token);
    const expiresAt = expiry === null ? null : new Date(expiry).toISOString();
    if (expiry !== null && expiry <= Date.now()) {
      login = {
        loggedIn: false,
        status: 'expired',
        mobile: credentials.mobileMasked,
        expiresAt,
        message: `登录已过期。请重新${LOGIN_GUIDE}。`,
      };
    } else {
      try {
        const me = await ctx.api.me();
        const account = {
          userId: Number(me?.userId) || null,
          nickName: text(me?.nickName),
          postPermission: Number(me?.postPermission ?? 1),
        };
        login = {
          loggedIn: true,
          status: 'ok',
          mobile: credentials.mobileMasked || maskMobile(text(me?.mobile)),
          expiresAt,
          account,
        };
        if (account.postPermission === 0) {
          warnings.push('当前账号的发帖权限已被平台关闭（postPermission=0），提交会被拒绝。');
        }
      } catch (error) {
        if (error instanceof ToolError && error.code === 'AUTH') {
          await ctx.store.clear().catch(() => {});
          ctx.resetToken();
          login = {
            loggedIn: false,
            status: 'logged_out',
            mobile: credentials.mobileMasked,
            message: `${error.message} 本机失效凭据已清除。`,
          };
        } else {
          login = {
            loggedIn: false,
            status: 'unknown',
            mobile: credentials.mobileMasked,
            message: `无法验证登录状态：${errorText(error)}`,
          };
        }
      }
    }
  }
  writeJson(ctx, {
    login,
    contentConfig,
    categories,
    parameters: FIELD_GUIDE,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
  return 0;
}

async function categoriesCommand(ctx, argv) {
  const flags = parseFlags(argv, { values: ['site'] });
  const contentConfig = await ctx.api.contentConfig();
  const rawSite = flags.get('site');
  if (typeof rawSite !== 'string' || rawSite.trim() === '') {
    const { groups } = await categoryGroups(ctx);
    writeJson(ctx, { contentConfig, groups });
    return 0;
  }
  const site = normalizeSite(rawSite);
  const categories = await ctx.api.categories(site);
  writeJson(ctx, { contentConfig, site, categories });
  return 0;
}

/** 解析 submit 的正文输入：inline / 文件 / stdin 三选一。 */
async function resolveContentInput(ctx, flags, inlineKey, fileKey) {
  const hasInline = flags.has(inlineKey);
  const hasFile = flags.has(fileKey);
  if (hasInline && hasFile) {
    throw new ToolError('INVALID_ARGS', `--${inlineKey} 与 --${fileKey} 只能二选一。`);
  }
  if (hasInline) {
    const value = flags.get(inlineKey);
    return typeof value === 'string' ? value : '';
  }
  if (hasFile) {
    const filePath = flags.get(fileKey);
    if (typeof filePath !== 'string' || filePath === '') {
      throw new ToolError(
        'INVALID_ARGS',
        `--${fileKey} 需要一个文件路径（传 - 表示从标准输入读取）。`,
      );
    }
    if (filePath === '-') return readStreamText(ctx.stdin);
    return readTextFile(filePath, '正文文件');
  }
  return '';
}

async function submitCommand(ctx, argv) {
  const flags = parseFlags(argv, {
    booleans: ['confirm', 'declare-original'],
    values: [
      'post-type',
      'site',
      'title',
      'summary',
      'content',
      'content-file',
      'content-html',
      'content-html-file',
      'cover',
      'category-id',
      'allow-copy',
      'video',
      'video-width',
      'video-height',
      'demands',
      'demands-file',
      'draft-id',
    ],
    multi: ['images'],
  });

  // 硬门槛放在最前：没有 --confirm 时不做任何读取、联网或上传。
  if (flags.get('confirm') !== true) {
    throw new ToolError(
      'CONFIRM_REQUIRED',
      `提交前必须先向用户展示要提交的标题、摘要、类别、封面 / 组图与正文要点等内容，并得到用户明确确认；` +
        `确认后请在命令末尾加上 --confirm 重新运行。未带 --confirm 时不会发送任何请求。`,
    );
  }

  const hasMarkdown = flags.has('content') || flags.has('content-file');
  const hasHtml = flags.has('content-html') || flags.has('content-html-file');
  if (hasMarkdown && hasHtml) {
    throw new ToolError(
      'CONTENT_CONFLICT',
      '--content / --content-file 与 --content-html / --content-html-file 只能二选一。',
    );
  }
  // 鉴权 / 凭据检查在读正文文件 / stdin 之前：未登录或已过期时不读取任何本地文件。
  const credentials = await requireLiveCredentials(ctx);

  const contentMarkdown = await resolveContentInput(ctx, flags, 'content', 'content-file');
  const contentHtml = await resolveContentInput(ctx, flags, 'content-html', 'content-html-file');

  if (flags.has('demands') && flags.has('demands-file')) {
    throw new ToolError('INVALID_ARGS', '--demands 与 --demands-file 只能二选一。');
  }
  let demands;
  if (flags.has('demands')) {
    const rawDemands = flags.get('demands');
    try {
      demands = JSON.parse(String(rawDemands));
    } catch {
      throw new ToolError('DEMANDS_INVALID', '--demands 必须是合法 JSON 数组。');
    }
  } else if (flags.has('demands-file')) {
    const filePath = flags.get('demands-file');
    if (typeof filePath !== 'string' || filePath === '') {
      throw new ToolError('INVALID_ARGS', '--demands-file 需要一个文件路径。');
    }
    const rawDemands = await readTextFile(filePath, '需求 JSON 文件');
    try {
      demands = JSON.parse(rawDemands);
    } catch {
      throw new ToolError('DEMANDS_INVALID', '--demands-file 内容必须是合法 JSON 数组。');
    }
  }

  const rawImages = flags.get('images');
  const images = Array.isArray(rawImages) ? rawImages : undefined;

  const result = await callAuthed(ctx, () =>
    ctx.api.submit({
      postType: flags.get('post-type'),
      site: flags.get('site'),
      title: flags.get('title'),
      summary: flags.get('summary'),
      contentMarkdown,
      contentHtml,
      images,
      cover: flags.get('cover'),
      categoryId: flags.get('category-id'),
      allowCopy: flags.get('allow-copy'),
      declareOriginal: flags.get('declare-original') === true ? true : undefined,
      video: flags.get('video'),
      videoWidth: flags.get('video-width'),
      videoHeight: flags.get('video-height'),
      demands,
      draftId: flags.get('draft-id'),
      author: text(credentials.account?.nickName),
    }),
  );
  const modeLabel =
    result.mode === MODE_LONGFORM ? '写长文' : result.mode === MODE_GALLERY ? '组图' : '视频';
  writeJson(ctx, {
    ok: true,
    postId: result.postId,
    mode: modeLabel,
    postType: result.postType,
    site: result.site,
    title: result.title,
    summary: result.summary,
    category: result.category,
    imageCount: result.images.length,
    coverUrl: result.coverUrl,
    videoUrl: result.videoUrl || null,
    allowCopy: result.allowCopy,
    declareOriginal: result.declareOriginal,
    ...(result.pages === undefined ? {} : { pages: result.pages }),
    account: { mobile: credentials.mobileMasked },
    message:
      '已提交投稿，平台会先做敏感词与人工审核；审核通过前不会在 App 展示。' +
      (result.postId === null
        ? '可用 submissions 命令查询审核状态。'
        : `可用 submissions --post-id ${result.postId} 查询审核状态。`),
  });
  return 0;
}

/** 审核状态展示标签：statusText 优先，否则按派生状态翻译。 */
function submissionStatusLabel(row) {
  if (row.statusText !== '') return row.statusText;
  if (row.status === 'published') return '已发布';
  if (row.status === 'reviewing') return '审核中';
  if (row.status === 'failed') return '发布失败';
  return '未知';
}

/** 单条投稿的文本版（留给默认输出，不用于 --json）。 */
function formatSubmissionRow(row, index) {
  const lines = [];
  const prefix = index === undefined ? '- ' : `${index}. `;
  lines.push(
    `${prefix}[${submissionStatusLabel(row)}] #${row.id === null ? '?' : row.id} ${row.title || '（无标题）'}`,
  );
  const meta = [row.postType, row.site, `status=${row.status}`].filter(Boolean);
  lines.push(`   类型 / 站点：${meta.join(' / ')}`);
  const times = [];
  if (row.gmtCreated !== '') times.push(`提交 ${row.gmtCreated}`);
  if (row.publishTime !== '') times.push(`发布 ${row.publishTime}`);
  lines.push(`   时间：${times.length > 0 ? times.join(' ｜ ') : '（无）'}`);
  lines.push(`   驳回原因：${row.rejectReason === null ? '无' : row.rejectReason}`);
  lines.push(`   可修改后重新提交：${row.rePublishable ? '是' : '否'}`);
  if (row.summary !== '') lines.push(`   简介：${row.summary}`);
  const category =
    row.categoryName !== ''
      ? row.categoryName
      : row.categoryId === null
        ? ''
        : `#${row.categoryId}`;
  if (category !== '') lines.push(`   类别：${category}`);
  if (row.imageCount !== undefined) lines.push(`   图片：${row.imageCount} 张`);
  else if (Array.isArray(row.images) && row.images.length > 0) {
    lines.push(`   图片：${row.images.length} 张（${row.images[0]}）`);
  }
  if (row.original === true || row.originalFlag === 1) lines.push('   原创：已声明');
  if (Array.isArray(row.topics) && row.topics.length > 0) {
    lines.push(`   话题：${row.topics.map((topic) => `#${topic.name}`).join(' ')}`);
  }
  return lines.join('\n');
}

/** `--post-id` 本地跨页查找（接口没有 id 过滤参数，只能向后翻页）。 */
async function findSubmission(ctx, postId, query) {
  const pageSize = SUBMISSIONS_MAX_PAGE_SIZE;
  const maxPages = 20;
  let scanned = 0;
  let total = 0;
  for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
    const data = await ctx.api.myPosts({ ...query, pageNum, pageSize });
    const items = mapSubmissionList(data.list);
    if (data.total > total) total = data.total;
    if (items.length === 0) break;
    scanned += items.length;
    const hit = items.find((item) => item.id === postId);
    if (hit !== undefined) {
      return { found: true, postId, item: hit, scanned, truncated: false };
    }
    if (total > 0 && scanned >= total) break;
  }
  const truncated = scanned < total;
  const suffix = `${total > 0 ? `，共 ${total} 条` : ''}${truncated ? '；已截断，仅扫描最近 1000 条' : ''}`;
  return {
    found: false,
    postId,
    scanned,
    total,
    truncated,
    message: `未找到 ID 为 ${postId} 的投稿（已检查最近 ${scanned} 条${suffix}）。`,
  };
}

/** 解析可选的 --page / --page-size：非法值返回 undefined（post-id 存在时忽略非法分页参数）。 */
function optionalPositiveIntFlag(raw, max) {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  if (max !== undefined && parsed > max) return undefined;
  return value;
}

async function submissionsCommand(ctx, argv) {
  const flags = parseFlags(argv, {
    booleans: ['json'],
    values: ['status', 'type', 'site', 'post-id', 'page', 'page-size'],
  });
  const rawPostId = flags.get('post-id');
  let postId = null;
  if (rawPostId !== undefined) {
    const value = typeof rawPostId === 'string' ? rawPostId.trim() : '';
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
      throw new ToolError('INVALID_ARGS', `--post-id 必须是正整数，收到：${rawPostId}`);
    }
    postId = Number(value);
  }
  const page = flags.get('page');
  const pageSize = flags.get('page-size');
  const query = normalizeSubmissionQuery({
    status: flags.get('status'),
    post_type: flags.get('type'),
    site: flags.get('site'),
    page: postId !== null ? optionalPositiveIntFlag(page) : page,
    page_size:
      postId !== null ? optionalPositiveIntFlag(pageSize, SUBMISSIONS_MAX_PAGE_SIZE) : pageSize,
  });
  const wantJson = flags.get('json') === true;

  await requireLiveCredentials(ctx);

  if (postId !== null) {
    const result = await callAuthed(ctx, () => findSubmission(ctx, postId, query));
    if (wantJson) {
      writeJson(ctx, { ok: true, ...result });
    } else if (result.found) {
      writeText(
        ctx,
        `已找到投稿（共检查 ${result.scanned} 条）：\n${formatSubmissionRow(result.item)}`,
      );
    } else {
      writeText(ctx, result.message);
    }
    return 0;
  }

  const data = await callAuthed(ctx, () => ctx.api.myPosts(query));
  const total = data.total;
  // 列表行把 images 折叠成 imageCount，避免一页 10 条长 URL 数组把输出顶到截断上限。
  const items = mapSubmissionList(data.list).map((row) => compactSubmissionRow(row));
  const pageCount = Math.ceil(total / query.pageSize);
  const hasMore = query.pageNum * query.pageSize < total;
  if (wantJson) {
    writeJson(ctx, {
      ok: true,
      page: query.pageNum,
      pageSize: query.pageSize,
      total,
      hasMore,
      items,
    });
    return 0;
  }
  if (items.length === 0) {
    writeText(ctx, `没有符合条件的投稿（当前筛选下共 ${total} 条）。`);
    return 0;
  }
  const header =
    `我的投稿：第 ${query.pageNum} 页（每页 ${query.pageSize} 条，共 ${total} 条` +
    `${pageCount > 0 ? `，${pageCount} 页` : ''}${hasMore ? '，还有下一页' : ''}）：`;
  writeText(
    ctx,
    `${header}\n${items.map((item, index) => formatSubmissionRow(item, index + 1)).join('\n')}`,
  );
  return 0;
}

async function run(argv, ctx) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    writeText(ctx, HELP_TEXT);
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === '-v' || argv[0] === 'version') {
    writeText(ctx, `${CLI_NAME} ${CLI_VERSION}`);
    return 0;
  }
  const [command, ...rest] = argv;
  if (rest.includes('--help') || rest.includes('-h')) {
    writeText(ctx, HELP_TEXT);
    return 0;
  }
  switch (command) {
    case 'login':
      return loginCommand(ctx, rest);
    case 'logout':
      return logoutCommand(ctx, rest);
    case 'status':
    case 'whoami':
      return statusCommand(ctx, rest);
    case 'context':
      return contextCommand(ctx, rest);
    case 'categories':
      return categoriesCommand(ctx, rest);
    case 'submissions':
      return submissionsCommand(ctx, rest);
    case 'submit':
      return submitCommand(ctx, rest);
    default:
      throw new ToolError(
        'UNKNOWN_COMMAND',
        `未知命令：${command}。可用命令：login、logout、status、whoami、context、categories、submissions、submit。运行 --help 查看用法。`,
      );
  }
}

/**
 * CLI 入口（测试可导入调用）。成功返回 0，失败返回 1。
 * @param {string[]} argv 不包含 node 与脚本路径
 * @param {{
 *   configDir?: string,
 *   baseUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: { write: (chunk: string) => unknown },
 *   stderr?: { write: (chunk: string) => unknown },
 * }} [options]
 */
export async function main(argv = [], options = {}) {
  const ctx = createContext(options);
  try {
    return await run(argv, ctx);
  } catch (error) {
    const info = errorInfo(error);
    writeError(ctx, info.code, info.message);
    return 1;
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}
