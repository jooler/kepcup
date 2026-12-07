#!/usr/bin/env node
/**
 * 实研派投稿 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 每个「投稿条目」= 插件里的一个本地 MCP 实例；宿主把实例字段经 user_config
 * 注入为环境变量（JWT 走 secret:env，不会写到 settings 明文）。本进程不持久化
 * 任何东西：字段、默认值、JWT 都只活在这份进程内存里。
 */
import readline from 'node:readline';
import { DEFAULT_BASE_URL, ShiyanpaiApi } from './api.mjs';
import {
  IMAGE_MAX_BYTES,
  SUMMARY_MAX,
  TITLE_MAX,
  ToolError,
  jwtExpiryMs,
  normalizeJwt,
  normalizeSite,
  normalizeSiteLoose,
  text,
} from './lib.mjs';

const SERVER_NAME = 'shiyanpai-post';
const SERVER_VERSION = '0.1.4';
const PROTOCOL_FALLBACK = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

const config = {
  jwt: normalizeJwt(process.env.SHIYANPAI_JWT),
  note: text(process.env.SHIYANPAI_NOTE),
  author: text(process.env.SHIYANPAI_AUTHOR),
  site: normalizeSiteLoose(process.env.SHIYANPAI_SITE),
  defaults: {
    title: text(process.env.SHIYANPAI_DEFAULT_TITLE),
    summary: text(process.env.SHIYANPAI_DEFAULT_SUMMARY),
    cover: text(process.env.SHIYANPAI_DEFAULT_COVER),
    tags: text(process.env.SHIYANPAI_DEFAULT_TAGS),
    contentMarkdown: text(process.env.SHIYANPAI_DEFAULT_CONTENT_MARKDOWN),
  },
};

const api = new ShiyanpaiApi({
  jwt: config.jwt,
  baseUrl: text(process.env.SHIYANPAI_API_BASE) || DEFAULT_BASE_URL,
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

const FIELD_GUIDE = [
  {
    key: 'title',
    title: '帖子标题',
    required: true,
    maxLength: TITLE_MAX,
    description: '纯文本标题，不超过 255 字；不要写 HTML。',
  },
  {
    key: 'summary',
    title: '帖子简介',
    required: false,
    maxLength: SUMMARY_MAX,
    description: '列表/卡片上的简介，不超过 100 字；可留空。',
  },
  {
    key: 'content_markdown',
    title: '正文（Markdown，推荐）',
    required: true,
    maxLength: null,
    description:
      'GFM Markdown：标题、列表、表格、代码块、图片都支持。图片写 ![说明](http(s) URL 或本机绝对路径)，本机图片会自动上传。与 content_html 二选一。',
  },
  {
    key: 'content_html',
    title: '正文（HTML，进阶）',
    required: false,
    maxLength: null,
    description:
      '已经排版好的 HTML；与 content_markdown 二选一。服务端按白名单清洗标签/属性与链接协议。',
  },
  {
    key: 'cover',
    title: '封面图',
    required: false,
    maxLength: null,
    description:
      'http(s) 图片 URL、data URI 或本机绝对路径（png/jpg/webp/gif/bmp/tiff，≤20MB）。不传时用条目默认封面，或用正文第一张图。',
  },
  {
    key: 'tags',
    title: '标签',
    required: false,
    maxLength: null,
    description:
      '标签 id 或名称的数组（也接受逗号分隔字符串），从本次返回的 tags 里选；优先用 id，名称里可能含空格/表情。不传时用条目默认标签。',
  },
  {
    key: 'author',
    title: '发布用户',
    required: false,
    maxLength: null,
    description: '昵称 / 手机号 / 用户ID；不传时用条目默认发布用户（已在条目里配置时通常不用传）。',
  },
  {
    key: 'site',
    title: '发布站点',
    required: false,
    maxLength: null,
    description: '「首页」或「市集」；不传时用条目默认站点。切换站点会换标签组。',
  },
];

/** @param {string} key */
function prefillOf(key) {
  switch (key) {
    case 'title':
      return config.defaults.title;
    case 'summary':
      return config.defaults.summary;
    case 'content_markdown':
      return config.defaults.contentMarkdown;
    case 'cover':
      return config.defaults.cover;
    case 'tags':
      return config.defaults.tags;
    case 'author':
      return config.author;
    case 'site':
      return config.site;
    default:
      return '';
  }
}

/** @param {Array<Record<string, unknown>>} raw */
function tagSnapshot(raw) {
  return raw
    .map((tag) => ({ id: Number(tag.id), name: text(tag.tagName) }))
    .filter((tag) => Number.isFinite(tag.id) && tag.name !== '');
}

/** API token 状态：本地先看 exp，再发一次只读请求确认。网络失败不阻塞上下文。 */
async function authStatus(signal) {
  if (config.jwt === '') {
    return { status: 'missing', expiresAt: null, message: '条目未配置 API token。' };
  }
  const expiry = jwtExpiryMs(config.jwt);
  const expiresAt = expiry === null ? null : new Date(expiry).toISOString();
  if (expiry !== null && expiry <= Date.now()) {
    return { status: 'expired', expiresAt, message: 'API token 已过期，请在插件条目里更新。' };
  }
  try {
    await api.currentAuthorities(signal);
    return { status: 'ok', expiresAt };
  } catch (error) {
    return {
      status: error instanceof ToolError && error.code === 'AUTH' ? 'invalid' : 'unknown',
      expiresAt,
      message: errorText(error),
    };
  }
}

/**
 * @returns {Promise<string>} JSON 文本（MCP tool result content）
 */
async function getSubmissionContext(signal) {
  const auth = await authStatus(signal);
  /** @type {string[]} */
  const warnings = [];
  let tags = [];
  try {
    tags = tagSnapshot(await api.tags(config.site, signal));
  } catch (error) {
    warnings.push(`获取标签失败：${errorText(error)}`);
  }
  const fields = FIELD_GUIDE.map((field) => {
    const prefill = prefillOf(field.key);
    const missing = field.required && prefill === '';
    return { ...field, prefill: prefill === '' ? null : prefill, missing };
  });
  return JSON.stringify(
    {
      entry: { note: config.note, site: config.site, author: config.author },
      auth,
      fields,
      missing: fields.filter((field) => field.missing).map((field) => field.key),
      tags,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    null,
    2,
  );
}

/** 站点参数：缺省 / 空串用条目默认值；数字与中文名都交给 normalizeSite。 */
function resolveSite(value) {
  if (value === undefined || value === null) return config.site;
  if (typeof value === 'string' && value.trim() === '') return config.site;
  return normalizeSite(value);
}

/** @param {Record<string, unknown>} args */
async function listTags(args, signal) {
  const site = resolveSite(args.site);
  const tags = tagSnapshot(await api.tags(site, signal));
  return JSON.stringify({ site, tags }, null, 2);
}

/** @param {Record<string, unknown>} args */
async function submitPost(args, signal) {
  const contentMarkdown = text(args.content_markdown);
  const contentHtml = text(args.content_html);
  if (contentMarkdown !== '' && contentHtml !== '') {
    throw new ToolError('CONTENT_CONFLICT', 'content_markdown 与 content_html 只能传一个。');
  }
  const author = text(args.author) || config.author;
  const site = resolveSite(args.site);
  const title = text(args.title) || config.defaults.title;
  const summary = args.summary !== undefined ? text(args.summary) : config.defaults.summary;
  const cover = text(args.cover) || config.defaults.cover;
  const tags = args.tags !== undefined ? args.tags : config.defaults.tags;
  let markdown = contentMarkdown;
  if (markdown === '' && contentHtml === '' && config.defaults.contentMarkdown !== '') {
    markdown = config.defaults.contentMarkdown;
  }

  const result = await api.submit(
    {
      author,
      site,
      title,
      summary,
      contentMarkdown: markdown,
      contentHtml,
      cover,
      tags,
    },
    signal,
  );
  return JSON.stringify(
    {
      ok: true,
      postId: result.postId,
      title: result.title,
      site: result.site,
      author: result.author,
      tags: result.tags,
      coverUrl: result.coverUrl,
      message: '发布成功，等待平台审核。',
    },
    null,
    2,
  );
}

const TOOLS = [
  {
    name: 'get_submission_context',
    description:
      '读取当前实研派投稿条目的完整上下文：每个字段的说明与限制、条目预填值、仍然缺失的必填项、当前站点可用标签、API token 是否有效。投稿前先调用它。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'list_tags',
    description: '列出实研派某个站点（首页 / 市集）当前可用的标签 id 与名称。',
    inputSchema: {
      type: 'object',
      properties: {
        site: { type: 'string', enum: ['首页', '市集'], description: '不传时用条目默认站点。' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'submit_post',
    description:
      `把一篇图文帖发布到实研派后台。${entryPrefix()}正文优先用 content_markdown（GFM），服务端转换为 HTML；封面与正文里的本机图片会自动上传到平台图床。` +
      '调用前先用 get_submission_context 查看预填值与缺失字段。标题/简介/封面/标签/作者/站点未传时使用条目预填值。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: `帖子标题（≤${TITLE_MAX} 字）。` },
        summary: { type: 'string', description: `帖子简介（≤${SUMMARY_MAX} 字）。` },
        content_markdown: {
          type: 'string',
          description:
            'GFM Markdown 正文（推荐）。图片写 ![说明](http(s) URL 或本机绝对路径)；本机图片会自动上传。与 content_html 二选一。',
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
          description:
            '标签 id 或名称列表（优先 id，名称里可能含空格/表情）；不传时用条目默认标签。',
        },
        author: { type: 'string', description: '发布用户：昵称 / 手机号 / 用户ID。' },
        site: {
          type: 'string',
          enum: ['首页', '市集'],
          description: '发布站点；不传时用条目默认站点。',
        },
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

/** 在途 tools/call：requestId → AbortController，供 notifications/cancelled 中止。 */
const inFlight = new Map();

/** @param {string} name @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function dispatch(name, args, signal) {
  switch (name) {
    case 'get_submission_context':
      return getSubmissionContext(signal);
    case 'list_tags':
      return listTags(args, signal);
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
        instructions: '投稿前先调用 get_submission_context 查看字段说明、预填值与缺失项。',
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
