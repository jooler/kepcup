/**
 * LoomVec 连接插件的工具定义与处理函数。
 *
 * 约定：
 * - 工具名避开宿主风险表的写动词，避免只读工具被按名字判成 destructive；
 * - 读工具只发 GET（search_knowledge 走 LoomVec 约定的 POST /api/v1/search，无副作用）；
 * - 具体派生的连接对象（ctx）提供：api、ensureReady()、connectionInfo()、connectionPrefix；
 * - 返回紧凑 JSON 字符串；长列表 / 长文本经 jsonResult 截断并附 _truncated 提示。
 */
import { constants as fsConstants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  EXT_TO_MIME,
  MAX_UPLOAD_BYTES,
  ToolError,
  UPLOAD_TIMEOUT_MS,
  isRecord,
  jsonResult,
  normalizeUserApiPath,
  optionalBoolArg,
  optionalEnumArg,
  optionalIntArg,
  optionalPlainObjectArg,
  optionalStringArg,
  optionalStringArrayArg,
  pickDefined,
  requireBoolArg,
  requireContentArg,
  requireEnumArg,
  requireIdArg,
  requireStringArg,
  requireStringArrayArg,
  seg,
  truncateText,
} from './lib.mjs';

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const ROLES = ['owner', 'editor', 'viewer'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const RETRY_STEPS = ['parse', 'chunk', 'graph', 'embed', 'index'];

function optionalIdArg(args, key, label) {
  const value = optionalStringArg(args, key, label);
  if (value === undefined) return undefined;
  return requireIdArg({ [key]: value }, key, label);
}

// --- 本机上传路径安全限制 -----------------------------------------------------------
// 上传会把本地文件字节 PUT 出发：拒绝密钥 / 凭据目录、常见敏感文件与系统目录。
// MCPB 进程拿不到用户工作目录，因此这里采用敏感路径黑名单 + 系统目录限制。

const SENSITIVE_DIR_SEGMENT_NAMES = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kepcup',
  '.password-store',
  '.docker',
  '.kube',
]);

const SENSITIVE_HOME_SUBDIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kepcup',
  '.docker',
  '.kube',
  '.password-store',
  '.config',
  '.local',
  path.join('Library', 'Application Support'),
  path.join('Library', 'Keychains'),
  path.join('Library', 'Caches'),
];

const SENSITIVE_FILE_NAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.gitconfig',
  '.git-credentials',
  '.htpasswd',
  '.zsh_history',
  '.zhistory',
  '.bash_history',
  '.python_history',
  '.node_repl_history',
  '.psql_history',
  '.mysql_history',
  '.sqlite_history',
  '.irb_history',
  '.lesshst',
  '.viminfo',
  '.history',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials',
]);

const SENSITIVE_FILE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.kdbx', '.keystore', '.jks'];

const SYSTEM_DENY_PREFIXES = [
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/bin',
  '/sbin',
  '/usr',
  '/opt',
  '/system',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
  '/var/root',
  '/private/var/root',
  '/library/keychains',
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\system volume information',
];

function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'darwin' || process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathHasPrefix(candidate, prefix) {
  const c = comparablePath(candidate);
  const p = comparablePath(prefix);
  return c === p || c.startsWith(p + '/') || c.startsWith(p + '\\');
}

function sensitiveUploadReason(absPath) {
  for (const prefix of SYSTEM_DENY_PREFIXES) {
    if (pathHasPrefix(absPath, prefix)) {
      return '系统目录（' + prefix + '）不允许上传';
    }
  }
  let home;
  try {
    home = os.homedir();
  } catch {
    home = '';
  }
  if (home !== '') {
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      if (pathHasPrefix(absPath, path.join(home, sub))) {
        return '敏感目录 ~/' + sub.split(path.sep).join('/') + ' 不允许上传（密钥 / 凭据 / 应用配置）';
      }
    }
  }
  const segments = absPath
    .split(/[\\/]+/)
    .filter((segment) => segment !== '')
    .map((segment) => segment.toLowerCase());
  for (const segment of segments) {
    if (SENSITIVE_DIR_SEGMENT_NAMES.has(segment)) {
      return '路径包含敏感目录 ' + segment + '，不允许上传';
    }
  }
  const baseName = path.basename(absPath).toLowerCase();
  if (
    baseName === '.env' ||
    baseName.startsWith('.env.') ||
    SENSITIVE_FILE_NAMES.has(baseName) ||
    SENSITIVE_FILE_EXTENSIONS.some((ext) => baseName.endsWith(ext))
  ) {
    return '文件名 「' + path.basename(absPath) + '」 属于敏感文件（.env / 密钥 / 凭据），不允许上传';
  }
  return '';
}

function assertSafeUploadPath(absPath) {
  const reason = sensitiveUploadReason(absPath);
  if (reason !== '') {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      '出于安全考虑拒绝上传：' + reason + '。请选择普通文档 / 图片 / 音视频工作文件；如确需归档敏感文件，请先由用户自行移动到非敏感目录并确认内容。',
    );
  }
}

function humanSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function requireAnyField(body, keys) {
  if (Object.keys(body).length === 0) {
    throw new ToolError(
      'INVALID_ARGS',
      '至少需要提供一个要修改的字段（' + keys.join(' / ') + '），否则没有可执行的操作。',
    );
  }
  return body;
}

async function getData(ctx, apiPath, signal, query) {
  const response = await ctx.api.request('GET', apiPath, {
    ...(query === undefined ? {} : { query }),
    signal,
  });
  return response.data;
}

function itemsOf(data) {
  if (Array.isArray(data)) return data;
  if (isRecord(data) && Array.isArray(data.items)) return data.items;
  return [];
}

// --- 只读工具 ---------------------------------------------------------------------

async function runGetConnectionContext(ctx, _args, signal) {
  try {
    ctx.ensureReady();
  } catch (error) {
    return JSON.stringify({
      ok: false,
      status: 'not_configured',
      connection: ctx.connectionInfo(),
      message: error instanceof Error ? error.message : String(error),
    });
  }
  let me;
  try {
    const response = await ctx.api.request('GET', '/api/v1/me', { signal });
    me = response.data;
  } catch (error) {
    const code = error instanceof ToolError ? error.code : 'LOOMVEC_ERROR';
    const status =
      code === 'LOOMVEC_UNAUTHORIZED'
        ? 'unauthorized'
        : code === 'LOOMVEC_FORBIDDEN'
          ? 'forbidden'
          : 'unreachable';
    return ctx.api.redact(
      JSON.stringify({
        ok: false,
        status,
        connection: ctx.connectionInfo(),
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  const warnings = [];
  const userId = isRecord(me) && typeof me.user_id === 'string' ? me.user_id : '';
  if (userId.startsWith('apikey:')) {
    warnings.push(
      '这是租户级 API Key（user_id 以 apikey: 开头）：它按租户身份访问，个人空间 / 资产相关接口可能不可用或为空。建议让用户在 LoomVec 用户中心 → API Key 创建个人 API Key，并更新这个连接条目。',
    );
  }
  return ctx.api.redact(
    jsonResult(
      {
        ok: true,
        status: 'ok',
        connection: ctx.connectionInfo(),
        me: me ?? null,
        scope_note:
          '/me 不返回当前 Key 的权限范围（scopes），无法自省；如果调用时报 403，请检查 Key 是否同时勾选了「读取」(read) 与「写入」(write) 权限。',
        warnings,
      },
      { maxString: 600, maxItems: 30 },
    ),
  );
}

async function runListSpaces(ctx, _args, signal) {
  ctx.ensureReady();
  const data = await getData(ctx, '/api/v1/spaces', signal);
  const items = itemsOf(data);
  return jsonResult({ ok: true, count: items.length, items }, { maxString: 1200, maxItems: 100 });
}

async function runGetSpace(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const data = await getData(ctx, '/api/v1/spaces/' + seg(spaceId), signal);
  return jsonResult({ ok: true, space: data });
}

async function runGetSpaceUsage(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const data = await getData(ctx, '/api/v1/spaces/' + seg(spaceId) + '/usage', signal);
  return jsonResult({ ok: true, space_id: spaceId, usage: data });
}

async function runGetExtractionProfiles(ctx, _args, signal) {
  ctx.ensureReady();
  const data = await getData(ctx, '/api/v1/extraction-profiles', signal);
  return jsonResult({ ok: true, ...(isRecord(data) ? data : { items: data }) }, { maxString: 1000 });
}

async function runGetSpaceTaxonomy(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const base = '/api/v1/spaces/' + seg(spaceId);
  const [categories, tags, metadataFields] = await Promise.all([
    getData(ctx, base + '/categories', signal),
    getData(ctx, base + '/tags', signal),
    getData(ctx, base + '/metadata-fields', signal),
  ]);
  return jsonResult({
    ok: true,
    space_id: spaceId,
    categories: categories ?? [],
    tags: tags ?? [],
    metadata_fields: metadataFields ?? [],
  });
}

async function runListFolders(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const data = await getData(ctx, '/api/v1/spaces/' + seg(spaceId) + '/folders', signal);
  const items = itemsOf(data);
  return jsonResult({ ok: true, space_id: spaceId, count: items.length, items });
}

async function runListAssets(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = optionalIdArg(args, 'space_id', '空间 ID');
  const folderId = optionalStringArg(args, 'folder_id', '文件夹 ID（或 root 表示只看根目录）');
  const categoryId = optionalIdArg(args, 'category_id', '分类 ID');
  const tagIds = optionalStringArrayArg(args, 'tag_ids', '标签 ID 列表', { maxItems: 50 });
  const query = pickDefined({
    space_id: spaceId,
    folder_id: folderId,
    category_id: categoryId,
    tag_ids: tagIds === undefined ? undefined : tagIds.join(','),
    q: optionalStringArg(args, 'q', '名称关键字'),
    status: optionalStringArg(args, 'status', '资产处理状态（pending / processing / ready / failed）'),
    ext: optionalStringArg(args, 'ext', '文件后缀（如 .pdf）'),
    review_status: optionalStringArg(args, 'review_status', '审核状态'),
    cursor: optionalStringArg(args, 'cursor', '上一页返回的 next_cursor'),
    limit: optionalIntArg(args, 'limit', '每页数量', { min: 1, max: 100, fallback: 20 }),
  });
  const response = await ctx.api.request('GET', '/api/v1/assets', { query, signal });
  const data = response.data;
  const items = itemsOf(data);
  const nextCursor = isRecord(data) && typeof data.next_cursor === 'string' ? data.next_cursor : null;
  return jsonResult({
    ok: true,
    count: items.length,
    items,
    next_cursor: nextCursor,
    hint: nextCursor === null ? undefined : '还有更多结果：把 next_cursor 作为 cursor 再次调用 list_assets 翻页。',
  });
}

async function runGetAsset(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const data = await getData(ctx, '/api/v1/assets/' + seg(assetId), signal);
  return jsonResult({ ok: true, asset: data });
}

async function runGetAssetPreview(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const data = await getData(ctx, '/api/v1/assets/' + seg(assetId) + '/preview', signal);
  return jsonResult({ ok: true, preview: data }, { maxString: 4000, maxItems: 30 });
}

async function runListAssetJobs(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const data = await getData(ctx, '/api/v1/assets/' + seg(assetId) + '/jobs', signal);
  const items = itemsOf(data);
  return jsonResult({ ok: true, asset_id: assetId, count: items.length, items });
}

async function runListAssetUnits(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const query = pickDefined({
    limit: optionalIntArg(args, 'limit', '每页数量', { min: 1, max: 100, fallback: 20 }),
    offset: optionalIntArg(args, 'offset', '起始偏移', { min: 0, fallback: 0 }),
    unit_type: optionalStringArg(args, 'unit_type', '单元类型（text / table / image）'),
    q: optionalStringArg(args, 'q', '内容关键字'),
  });
  const response = await ctx.api.request('GET', '/api/v1/assets/' + seg(assetId) + '/units', {
    query,
    signal,
  });
  const data = response.data;
  const items = itemsOf(data);
  const total = isRecord(data) && typeof data.total === 'number' ? data.total : null;
  return jsonResult(
    { ok: true, asset_id: assetId, total, count: items.length, items, hint: total !== null && items.length < total ? '还有更多分片：调整 offset / limit 继续读取。' : undefined },
    { maxString: 1200, maxItems: 50 },
  );
}

async function runSearchKnowledge(ctx, args, signal) {
  ctx.ensureReady();
  const query = requireStringArg(args, 'query', '检索问题 / 关键词');
  const spaceId = optionalIdArg(args, 'space_id', '空间 ID');
  const categoryId = optionalIdArg(args, 'category_id', '分类 ID');
  const tagIds = optionalStringArrayArg(args, 'tag_ids', '标签 ID 列表', { maxItems: 50 });
  const assetIds = optionalStringArrayArg(args, 'asset_ids', '限定资产 ID 列表', { maxItems: 50 });
  const unitTypes = optionalStringArrayArg(args, 'unit_types', '限定单元类型（text / table / image）', { maxItems: 10 });
  const body = pickDefined({
    query,
    space_id: spaceId,
    category_id: categoryId,
    tag_ids: tagIds,
    asset_ids: assetIds,
    unit_types: unitTypes,
    top_k: optionalIntArg(args, 'top_k', '返回条数', { min: 1, max: 50, fallback: 10 }),
    rerank: optionalBoolArg(args, 'rerank', '是否重排'),
    use_graph: optionalBoolArg(args, 'use_graph', '是否使用图谱召回'),
    image_search: optionalBoolArg(args, 'image_search', '是否以文搜图'),
  });
  const response = await ctx.api.request('POST', '/api/v1/search', { body, signal });
  const data = response.data;
  const items = itemsOf(data);
  const total = isRecord(data) && typeof data.total === 'number' ? data.total : null;
  return jsonResult(
    { ok: true, total, count: items.length, items },
    { maxString: 1500, maxItems: 50 },
  );
}

async function runGetGraphStats(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const data = await getData(ctx, '/api/v1/spaces/' + seg(spaceId) + '/graph/stats', signal);
  return jsonResult({ ok: true, space_id: spaceId, stats: data });
}

async function runListGraphEntities(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const query = pickDefined({
    q: optionalStringArg(args, 'q', '实体名称关键字'),
    type: optionalStringArg(args, 'type', '实体类型'),
    limit: optionalIntArg(args, 'limit', '每页数量', { min: 1, max: 200, fallback: 50 }),
    offset: optionalIntArg(args, 'offset', '起始偏移', { min: 0, fallback: 0 }),
  });
  const response = await ctx.api.request(
    'GET',
    '/api/v1/spaces/' + seg(spaceId) + '/graph/entities',
    { query, signal },
  );
  const data = response.data;
  const items = itemsOf(data);
  const total = isRecord(data) && typeof data.total === 'number' ? data.total : null;
  return jsonResult({ ok: true, space_id: spaceId, total, count: items.length, items }, { maxString: 1000, maxItems: 100 });
}

async function runListGraphMerges(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const query = pickDefined({
    limit: optionalIntArg(args, 'limit', '每页数量', { min: 1, max: 200, fallback: 50 }),
    offset: optionalIntArg(args, 'offset', '起始偏移', { min: 0, fallback: 0 }),
  });
  const response = await ctx.api.request(
    'GET',
    '/api/v1/spaces/' + seg(spaceId) + '/graph/merges',
    { query, signal },
  );
  const data = response.data;
  const items = itemsOf(data);
  const total = isRecord(data) && typeof data.total === 'number' ? data.total : null;
  return jsonResult({ ok: true, space_id: spaceId, total, count: items.length, items });
}

async function runListKnowledgeBases(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const query = pickDefined({
    status: optionalEnumArg(args, 'status', '知识库状态', ['active', 'pending']),
  });
  const response = await ctx.api.request(
    'GET',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases',
    { query, signal },
  );
  const items = itemsOf(response.data);
  return jsonResult({ ok: true, space_id: spaceId, count: items.length, items });
}

async function runListKnowledgeBaseMembers(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const knowledgeBaseId = requireIdArg(args, 'knowledge_base_id', '知识库 ID');
  const data = await getData(
    ctx,
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases/' + seg(knowledgeBaseId) + '/members',
    signal,
  );
  const items = itemsOf(data);
  return jsonResult({ ok: true, space_id: spaceId, knowledge_base_id: knowledgeBaseId, count: items.length, items });
}

async function runListSpaceMembers(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const data = await getData(ctx, '/api/v1/spaces/' + seg(spaceId) + '/members', signal);
  const items = itemsOf(data);
  return jsonResult({ ok: true, space_id: spaceId, count: items.length, items });
}

async function runGetReviewQueue(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const data = await getData(ctx, '/api/v1/spaces/' + seg(spaceId) + '/review/queue', signal);
  const items = itemsOf(data);
  return jsonResult({ ok: true, space_id: spaceId, count: items.length, items });
}

async function runListNotifications(ctx, args, signal) {
  ctx.ensureReady();
  const query = pickDefined({
    unread_only: optionalBoolArg(args, 'unread_only', '是否只看未读'),
    limit: optionalIntArg(args, 'limit', '返回数量', { min: 1, max: 100, fallback: 20 }),
  });
  const response = await ctx.api.request('GET', '/api/v1/notifications', { query, signal });
  const data = response.data;
  const items = itemsOf(data);
  const unreadCount = isRecord(data) && typeof data.unread_count === 'number' ? data.unread_count : null;
  return jsonResult({ ok: true, unread_count: unreadCount, count: items.length, items }, { maxString: 800, maxItems: 50 });
}

async function runListPublicSpaces(ctx, _args, signal) {
  ctx.ensureReady();
  const data = await getData(ctx, '/api/v1/public-spaces', signal);
  const items = itemsOf(data);
  return jsonResult({ ok: true, count: items.length, items });
}

async function runGetAssetPlayback(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const data = await getData(ctx, '/api/v1/assets/' + seg(assetId) + '/playback', signal);
  return jsonResult({ ok: true, asset_id: assetId, playback: data }, { maxString: 1200, maxItems: 100 });
}

async function runReadLoomvecApi(ctx, args, signal) {
  ctx.ensureReady();
  const apiPath = normalizeUserApiPath(args.path, 'GET');
  const query = optionalPlainObjectArg(args, 'query', '查询参数对象');
  validateGenericQuery(query);
  const response = await ctx.api.request('GET', apiPath, {
    ...(query === undefined ? {} : { query }),
    signal,
  });
  return genericResponse(ctx, response);
}

function validateGenericQuery(query) {
  if (query === undefined) return;
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.some((item) => typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean')) {
        throw new ToolError('INVALID_ARGS', 'query.' + key + ' 的数组元素只能是字符串 / 数字 / 布尔值。');
      }
    } else if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new ToolError('INVALID_ARGS', 'query.' + key + ' 只能是字符串 / 数字 / 布尔值或它们的数组。');
    }
  }
}

function genericResponse(ctx, response) {
  const payload =
    response.data !== null
      ? { ok: true, status: response.status, data: response.data }
      : {
          ok: true,
          status: response.status,
          content_type: response.contentType || null,
          text: truncateText(response.text, 8000).text,
        };
  return ctx.api.redact(jsonResult(payload, { maxString: 3000, maxItems: 50 }));
}

// --- 写入工具 ---------------------------------------------------------------------

async function runCreateSpace(ctx, args, signal) {
  ctx.ensureReady();
  const body = pickDefined({
    name: requireStringArg(args, 'name', '空间名称'),
    space_type: optionalEnumArg(args, 'space_type', '空间类型', ['shared', 'personal', 'public']),
    description: optionalStringArg(args, 'description', '空间描述'),
    chunk_preset: optionalEnumArg(args, 'chunk_preset', '分片预设', ['balanced', 'fine', 'long']),
    chunk_strategy: optionalEnumArg(args, 'chunk_strategy', '分片策略', ['llm', 'structural']),
    embedding_model: optionalStringArg(args, 'embedding_model', '向量模型（可选值见 get_extraction_profiles / 服务端白名单）'),
    extraction_profile: optionalStringArg(args, 'extraction_profile', '抽取领域配置 key（见 get_extraction_profiles）'),
    graph_extraction: optionalEnumArg(args, 'graph_extraction', '图谱抽取开关', ['on', 'off']),
    review_required: optionalBoolArg(args, 'review_required', '上传后是否需要审核'),
  });
  const response = await ctx.api.request('POST', '/api/v1/spaces', { body, signal });
  return jsonResult({ ok: true, space: response.data });
}

async function runUpdateSpace(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const body = requireAnyField(
    pickDefined({
      name: optionalStringArg(args, 'name', '空间名称'),
      description: optionalStringArg(args, 'description', '空间描述'),
      chunk_preset: optionalEnumArg(args, 'chunk_preset', '分片预设', ['balanced', 'fine', 'long']),
      chunk_strategy: optionalEnumArg(args, 'chunk_strategy', '分片策略', ['llm', 'structural']),
      embedding_model: optionalStringArg(args, 'embedding_model', '向量模型'),
      extraction_profile: optionalStringArg(args, 'extraction_profile', '抽取领域配置 key'),
      graph_extraction: optionalEnumArg(args, 'graph_extraction', '图谱抽取开关', ['on', 'off']),
      review_required: optionalBoolArg(args, 'review_required', '上传后是否需要审核'),
      quota_file_count: optionalIntArg(args, 'quota_file_count', '文件数配额', { min: 0 }),
      quota_storage_bytes: optionalIntArg(args, 'quota_storage_bytes', '存储字节配额', { min: 0 }),
    }),
    ['name', 'description', 'chunk_preset', 'chunk_strategy', 'embedding_model', 'extraction_profile', 'graph_extraction', 'review_required', 'quota_file_count', 'quota_storage_bytes'],
  );
  const response = await ctx.api.request('PATCH', '/api/v1/spaces/' + seg(spaceId), { body, signal });
  return jsonResult({ ok: true, space: response.data });
}

async function runCreateFolder(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const body = pickDefined({
    name: requireStringArg(args, 'name', '文件夹名称'),
    parent_id: optionalIdArg(args, 'parent_id', '父文件夹 ID（不传为根目录）'),
  });
  const response = await ctx.api.request('POST', '/api/v1/spaces/' + seg(spaceId) + '/folders', {
    body,
    signal,
  });
  return jsonResult({ ok: true, folder: response.data });
}

async function runRenameFolder(ctx, args, signal) {
  ctx.ensureReady();
  const folderId = requireIdArg(args, 'folder_id', '文件夹 ID');
  const body = { name: requireStringArg(args, 'name', '新名称') };
  const response = await ctx.api.request('PATCH', '/api/v1/folders/' + seg(folderId), {
    body,
    signal,
  });
  return jsonResult({ ok: true, folder: response.data });
}

async function runMoveFolder(ctx, args, signal) {
  ctx.ensureReady();
  const folderId = requireIdArg(args, 'folder_id', '文件夹 ID');
  const parentId = optionalIdArg(args, 'parent_id', '目标父文件夹 ID（不传表示移到空间根目录）');
  const body = { parent_id: parentId ?? null };
  const response = await ctx.api.request('POST', '/api/v1/folders/' + seg(folderId) + '/move', {
    body,
    signal,
  });
  return jsonResult({ ok: true, folder: response.data });
}

async function runCopyFolder(ctx, args, signal) {
  ctx.ensureReady();
  const folderId = requireIdArg(args, 'folder_id', '文件夹 ID');
  const parentId = optionalIdArg(args, 'parent_id', '目标父文件夹 ID（不传表示复制到空间根目录）');
  const body = { parent_id: parentId ?? null };
  const response = await ctx.api.request('POST', '/api/v1/folders/' + seg(folderId) + '/copy', {
    body,
    signal,
  });
  return jsonResult({ ok: true, folder: response.data });
}

async function runCreateTextAsset(ctx, args, signal) {
  ctx.ensureReady();
  const body = pickDefined({
    name: requireStringArg(args, 'name', '资产名称（建议带 .md 后缀）'),
    content: requireContentArg(args, 'content', '文本 / Markdown 内容'),
    space_id: optionalIdArg(args, 'space_id', '空间 ID'),
    folder_id: optionalIdArg(args, 'folder_id', '目标文件夹 ID'),
  });
  const response = await ctx.api.request('POST', '/api/v1/assets/text', { body, signal });
  return jsonResult({
    ok: true,
    asset: response.data,
    note: '文本资产已登记并进入 LoomVec 处理管线；可用 list_asset_jobs（传 asset_id）轮询进度。',
  });
}

async function runUploadLocalFileAsset(ctx, args, signal) {
  ctx.ensureReady();
  let rawPath = requireStringArg(args, 'file_path', '本机文件的绝对路径');
  if (rawPath.includes('\0')) {
    throw new ToolError('INVALID_ARGS', 'file_path 不能包含控制字符。');
  }
  if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    rawPath = path.join(os.homedir(), rawPath.slice(1));
  }
  if (!path.isAbsolute(rawPath)) {
    throw new ToolError(
      'INVALID_ARGS',
      'file_path 必须是本机绝对路径（如 /Users/you/report.pdf 或 C:\\data\\report.pdf）。',
    );
  }
  // 先对字面路径做敏感路径检查（无需文件存在），再对 realpath 后的真实路径检查一遍，防止符号链接绕过。
  assertSafeUploadPath(rawPath);
  let resolvedPath;
  try {
    resolvedPath = await realpath(rawPath);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') {
      throw new ToolError('FILE_NOT_FOUND', '找不到文件：' + rawPath + '。请确认路径存在。');
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ToolError('FILE_NOT_READABLE', '没有权限读取文件：' + rawPath + '。');
    }
    throw new ToolError('FILE_INVALID', '无法解析文件路径：' + (error instanceof Error ? error.message : String(error)));
  }
  if (resolvedPath !== rawPath) assertSafeUploadPath(resolvedPath);
  const spaceId = optionalIdArg(args, 'space_id', '空间 ID');
  const folderId = optionalIdArg(args, 'folder_id', '目标文件夹 ID');

  // S7：realpath 之后用 O_NOFOLLOW 打开 fd，对 fd 做 fstat 并直接从同一 fd 读取字节，
  // 避免「检查后、读取前」被换成符号链接的 TOCTOU（换链会得到 ELOOP 并被拒绝）。
  // 仍把整文件读入内存后单次 PUT（受 200MB 与宿主 60s 上限约束）；改流式 PUT 会改变
  // 预签名直传的请求形态（chunked vs Content-Length），兼容性风险大，暂保留现状。
  let handle;
  try {
    handle = await open(resolvedPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') {
      throw new ToolError('FILE_NOT_FOUND', '找不到文件：' + rawPath + '。请确认路径存在。');
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ToolError('FILE_NOT_READABLE', '没有权限读取文件：' + rawPath + '。');
    }
    if (code === 'ELOOP') {
      throw new ToolError(
        'PATH_NOT_ALLOWED',
        '出于安全考虑拒绝上传：文件在路径检查后被替换为符号链接（' + rawPath + '）。',
      );
    }
    throw new ToolError('FILE_INVALID', '无法读取文件信息：' + (error instanceof Error ? error.message : String(error)));
  }
  let info;
  let bytes;
  let filename;
  let contentType;
  try {
    info = await handle.stat();
    if (!info.isFile()) {
      throw new ToolError('FILE_INVALID', 'file_path 不是普通文件：' + rawPath);
    }
    if (info.size <= 0) {
      throw new ToolError('FILE_INVALID', '文件为空（0 字节），无法上传：' + rawPath);
    }
    if (info.size > MAX_UPLOAD_BYTES) {
      throw new ToolError(
        'FILE_TOO_LARGE',
        '文件大小 ' + humanSize(info.size) + '，超过 LoomVec 默认上传上限 200 MB。请压缩或拆分后再上传。',
      );
    }
    const basename = path.basename(resolvedPath);
    // M1：后缀白名单只认来源路径的真实扩展名；name 只是入库后的显示名称，
    // 不能用来覆盖 / 绕过来源文件的后缀校验，也不影响默认 Content-Type。
    const sourceExt = path.extname(basename).toLowerCase();
    if (!Object.hasOwn(EXT_TO_MIME, sourceExt)) {
      throw new ToolError(
        'FILE_TYPE_NOT_ALLOWED',
        '不支持的文件后缀「' + (sourceExt === '' ? '(无扩展名)' : sourceExt) + '」：upload_local_file_asset 只允许 LoomVec 默认上传白名单中的类型（' +
          Object.keys(EXT_TO_MIME).join(' / ') + '）。' +
          (sourceExt === '.csv' || sourceExt === '.json' || sourceExt === '.html' ? '这类内容可改用 create_text_asset（Markdown / 文本）入库。' : '请转换格式后再上传。'),
      );
    }
    const nameOverride = optionalStringArg(args, 'name', '上传后的文件名');
    // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
    if (nameOverride !== undefined && /[\\/\u0000-\u001f\u007f]/.test(nameOverride)) {
      throw new ToolError('INVALID_ARGS', 'name 只能是文件名，不能包含路径分隔符或控制字符。');
    }
    filename = nameOverride ?? basename;
    contentType = optionalStringArg(args, 'content_type', '文件的 MIME 类型') ?? EXT_TO_MIME[sourceExt];
    bytes = await handle.readFile();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError('FILE_NOT_READABLE', '读取文件失败：' + (error instanceof Error ? error.message : String(error)));
  } finally {
    await handle.close().catch(() => {});
  }
  if (bytes.length !== info.size) {
    throw new ToolError('FILE_INVALID', '读取到的文件大小与文件信息不一致（' + bytes.length + ' vs ' + info.size + '），文件可能正在被修改：' + rawPath);
  }

  const presign = await ctx.api.request('POST', '/api/v1/uploads', {
    body: pickDefined({
      filename,
      size: info.size,
      content_type: contentType,
      space_id: spaceId,
      folder_id: folderId,
    }),
    signal,
  });
  const ticket = isRecord(presign.data) ? presign.data : {};
  const ticketRecord = ticket;
  const key = typeof ticketRecord.key === 'string' ? ticketRecord.key : '';
  const uploadUrl = typeof ticketRecord.upload_url === 'string' ? ticketRecord.upload_url : '';
  const method = typeof ticketRecord.method === 'string' ? ticketRecord.method.toUpperCase() : 'PUT';
  if (key === '' || uploadUrl === '') {
    throw new ToolError('LOOMVEC_UPLOAD_FAILED', 'LoomVec 没有返回预签名上传地址，无法上传文件。');
  }
  if (method !== 'PUT') {
    throw new ToolError('LOOMVEC_UPLOAD_FAILED', 'LoomVec 返回的上传方式（' + method + '）不受支持。');
  }
  await ctx.api.putPresigned(uploadUrl, {
    headers: { 'content-type': contentType },
    body: bytes,
    signal,
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
  const created = await ctx.api.request('POST', '/api/v1/assets', {
    body: pickDefined({
      key,
      filename,
      size: info.size,
      content_type: contentType,
      space_id: spaceId,
      folder_id: folderId,
    }),
    signal,
  });
  return jsonResult({
    ok: true,
    asset: created.data,
    uploaded: {
      filename,
      size_bytes: info.size,
      size_human: humanSize(info.size),
      content_type: contentType,
      source_path: resolvedPath,
      uploaded_to: new URL(uploadUrl).origin,
    },
    note:
      '文件已上传并登记（来源 ' + resolvedPath + '，' + humanSize(info.size) + '），LoomVec 处理管线已入队（asset.status 初始为 pending，随后 processing → ready / failed）。可用 list_asset_jobs（传 asset_id）轮询各步骤进度；变成 ready 后才可被检索。',
  });
}

async function runUpdateAsset(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const tags = optionalStringArrayArg(args, 'tags', '标签名称列表（整体替换；传 [] 清空）', { maxItems: 100 });
  const body = requireAnyField(
    pickDefined({
      name: optionalStringArg(args, 'name', '资产名称'),
      tags,
      category_id: optionalIdArg(args, 'category_id', '分类 ID'),
      unset_category: optionalBoolArg(args, 'unset_category', '清空分类（移到未分类）'),
      metadata: optionalPlainObjectArg(args, 'metadata', '元数据（按空间元数据字段 schema）'),
      folder_id: optionalIdArg(args, 'folder_id', '目标文件夹 ID（移动资产）'),
      unset_folder: optionalBoolArg(args, 'unset_folder', '移回空间根目录'),
    }),
    ['name', 'tags', 'category_id', 'unset_category', 'metadata', 'folder_id', 'unset_folder'],
  );
  const response = await ctx.api.request('PATCH', '/api/v1/assets/' + seg(assetId), { body, signal });
  return jsonResult({ ok: true, asset: response.data });
}

async function runCopyAsset(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const body = pickDefined({
    target_space_id: optionalIdArg(args, 'target_space_id', '目标空间 ID（不传为同空间）'),
    target_folder_id: optionalIdArg(args, 'target_folder_id', '目标文件夹 ID'),
  });
  const response = await ctx.api.request('POST', '/api/v1/assets/' + seg(assetId) + '/copy', {
    body,
    signal,
  });
  return jsonResult({
    ok: true,
    asset: response.data,
    note: '复制后的新资产会进入处理管线；可用 list_asset_jobs 轮询进度。',
  });
}

async function runAutoRenameAsset(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const response = await ctx.api.request('POST', '/api/v1/assets/' + seg(assetId) + '/auto-rename', {
    signal,
  });
  return jsonResult({ ok: true, asset_id: assetId, result: response.data });
}

async function runRetryAsset(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const body = pickDefined({
    step: optionalEnumArg(args, 'step', '从哪一步开始重跑', RETRY_STEPS),
    chunk_strategy: optionalEnumArg(args, 'chunk_strategy', '本次运行的分片策略覆盖', ['llm', 'structural']),
    extraction_profile: optionalStringArg(args, 'extraction_profile', '本次运行的抽取领域配置覆盖'),
    graph_extraction: optionalEnumArg(args, 'graph_extraction', '本次运行的图谱抽取开关覆盖', ['on', 'off']),
  });
  const response = await ctx.api.request('POST', '/api/v1/assets/' + seg(assetId) + '/retry', {
    body,
    signal,
  });
  return jsonResult({ ok: true, asset_id: assetId, job: response.data });
}

async function runCreateUnit(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const body = pickDefined({
    content: requireContentArg(args, 'content', '分片文本内容'),
    title: optionalStringArg(args, 'title', '分片标题'),
    keywords: optionalStringArrayArg(args, 'keywords', '关键词列表', { maxItems: 50 }),
    unit_type: optionalStringArg(args, 'unit_type', '分片类型（text / table）'),
  });
  const response = await ctx.api.request('POST', '/api/v1/assets/' + seg(assetId) + '/units', {
    body,
    signal,
  });
  return jsonResult({ ok: true, unit: response.data });
}

async function runUpdateUnit(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const unitId = requireIdArg(args, 'unit_id', '分片 ID');
  const body = requireAnyField(
    pickDefined({
      content: optionalStringArg(args, 'content', '分片文本内容'),
      title: optionalStringArg(args, 'title', '分片标题'),
      keywords: optionalStringArrayArg(args, 'keywords', '关键词列表', { maxItems: 50 }),
    }),
    ['content', 'title', 'keywords'],
  );
  const response = await ctx.api.request(
    'PATCH',
    '/api/v1/assets/' + seg(assetId) + '/units/' + seg(unitId),
    { body, signal },
  );
  return jsonResult({ ok: true, unit: response.data });
}

async function runRunGraphMerge(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const body = pickDefined({ created_by: optionalStringArg(args, 'created_by', '触发者标记（选填）') });
  const response = await ctx.api.request(
    'POST',
    '/api/v1/spaces/' + seg(spaceId) + '/graph/merge/run',
    { body, signal },
  );
  return jsonResult({ ok: true, space_id: spaceId, result: response.data ?? null });
}

async function runRollbackGraphMerge(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const logId = requireIdArg(args, 'log_id', '合并日志 ID');
  const response = await ctx.api.request(
    'POST',
    '/api/v1/spaces/' + seg(spaceId) + '/graph/merges/' + seg(logId) + '/rollback',
    { signal },
  );
  return jsonResult({ ok: true, space_id: spaceId, log_id: logId, result: response.data ?? null });
}

async function runCreateKnowledgeBase(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const body = pickDefined({
    name: requireStringArg(args, 'name', '知识库名称'),
    parent_id: optionalIdArg(args, 'parent_id', '父知识库 ID'),
  });
  const response = await ctx.api.request(
    'POST',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases',
    { body, signal },
  );
  return jsonResult({ ok: true, knowledge_base: response.data });
}

async function runUpdateKnowledgeBase(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const knowledgeBaseId = requireIdArg(args, 'knowledge_base_id', '知识库 ID');
  const body = requireAnyField(
    pickDefined({
      name: optionalStringArg(args, 'name', '知识库名称'),
      parent_id: optionalIdArg(args, 'parent_id', '父知识库 ID'),
    }),
    ['name', 'parent_id'],
  );
  const response = await ctx.api.request(
    'PATCH',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases/' + seg(knowledgeBaseId),
    { body, signal },
  );
  return jsonResult({ ok: true, knowledge_base: response.data });
}

async function runConfirmKnowledgeBase(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const knowledgeBaseId = requireIdArg(args, 'knowledge_base_id', '知识库 ID');
  const response = await ctx.api.request(
    'POST',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases/' + seg(knowledgeBaseId) + '/confirm',
    { signal },
  );
  return jsonResult({ ok: true, knowledge_base: response.data });
}

async function runMergeKnowledgeBases(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const knowledgeBaseId = requireIdArg(args, 'knowledge_base_id', '源知识库 ID');
  const targetId = requireIdArg(args, 'target_id', '目标知识库 ID');
  const response = await ctx.api.request(
    'POST',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases/' + seg(knowledgeBaseId) + '/merge',
    { body: { target_id: targetId }, signal },
  );
  return jsonResult({ ok: true, knowledge_base: response.data });
}

async function runSetKnowledgeBaseMember(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const knowledgeBaseId = requireIdArg(args, 'knowledge_base_id', '知识库 ID');
  const body = pickDefined({
    username: requireStringArg(args, 'username', '用户名'),
    role: optionalEnumArg(args, 'role', '知识库角色', ROLES),
  });
  const response = await ctx.api.request(
    'PUT',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases/' + seg(knowledgeBaseId) + '/members',
    { body, signal },
  );
  return jsonResult({ ok: true, member: response.data });
}

async function runRemoveKnowledgeBaseMember(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const knowledgeBaseId = requireIdArg(args, 'knowledge_base_id', '知识库 ID');
  const userId = requireIdArg(args, 'user_id', '用户 ID');
  await ctx.api.request(
    'DELETE',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases/' + seg(knowledgeBaseId) + '/members/' + seg(userId),
    { signal },
  );
  return jsonResult({ ok: true, removed: true, space_id: spaceId, knowledge_base_id: knowledgeBaseId, user_id: userId });
}

async function runAddSpaceMember(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const body = pickDefined({
    username: requireStringArg(args, 'username', '用户名'),
    role: optionalEnumArg(args, 'role', '空间角色', ROLES),
  });
  const response = await ctx.api.request('POST', '/api/v1/spaces/' + seg(spaceId) + '/members', {
    body,
    signal,
  });
  return jsonResult({ ok: true, member: response.data });
}

async function runChangeMemberRole(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const userId = requireIdArg(args, 'user_id', '用户 ID');
  const body = { role: requireEnumArg(args, 'role', '新角色', ROLES) };
  const response = await ctx.api.request(
    'PATCH',
    '/api/v1/spaces/' + seg(spaceId) + '/members/' + seg(userId),
    { body, signal },
  );
  return jsonResult({ ok: true, member: response.data });
}

async function runReviewAsset(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const action = requireEnumArg(args, 'action', '审核决定', ['approve', 'reject']);
  const reason = optionalStringArg(args, 'reason', '审核理由（驳回时必填）');
  if (action === 'reject' && reason === undefined) {
    throw new ToolError('INVALID_ARGS', '驳回（reject）必须提供 reason（驳回理由），LoomVec 会把它通知给上传者。');
  }
  const body = pickDefined({ action, reason });
  const response = await ctx.api.request('POST', '/api/v1/assets/' + seg(assetId) + '/review', {
    body,
    signal,
  });
  return jsonResult({ ok: true, asset: response.data });
}

async function runLinkPublicSpace(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '公共空间 ID');
  const linked = requireBoolArg(args, 'linked', '是否链接到问答检索源（true 链接 / false 断开）');
  const response = await ctx.api.request('PUT', '/api/v1/public-spaces/' + seg(spaceId) + '/link', {
    body: { linked },
    signal,
  });
  return jsonResult({ ok: true, result: response.data });
}

async function runMarkNotificationsRead(ctx, args, signal) {
  ctx.ensureReady();
  const notificationId = optionalIdArg(args, 'notification_id', '通知 ID（不传则全部标为已读）');
  if (notificationId === undefined) {
    await ctx.api.request('POST', '/api/v1/notifications/read-all', { signal });
    return jsonResult({ ok: true, all_marked_read: true });
  }
  const response = await ctx.api.request(
    'POST',
    '/api/v1/notifications/' + seg(notificationId) + '/read',
    { signal },
  );
  return jsonResult({ ok: true, notification: response.data });
}

async function runCallLoomvecApi(ctx, args, signal) {
  ctx.ensureReady();
  const method = requireEnumArg(args, 'method', 'HTTP 方法', METHODS);
  const apiPath = normalizeUserApiPath(args.path, method);
  const query = optionalPlainObjectArg(args, 'query', '查询参数对象');
  validateGenericQuery(query);
  const body = optionalPlainObjectArg(args, 'body', 'JSON 请求体对象');
  if (method === 'GET' && body !== undefined) {
    throw new ToolError('INVALID_ARGS', 'GET 请求不要传 body，请把参数放到 query 里。');
  }
  const response = await ctx.api.request(method, apiPath, {
    ...(query === undefined ? {} : { query }),
    ...(body === undefined ? {} : { body }),
    signal,
  });
  return ctx.api.redact(
    jsonResult(
      response.data !== null
        ? { ok: true, status: response.status, data: response.data }
        : {
            ok: true,
            status: response.status,
            content_type: response.contentType || null,
            text: truncateText(response.text, 8000).text,
          },
      { maxString: 3000, maxItems: 50 },
    ),
  );
}

// --- 破坏性工具 -------------------------------------------------------------------

async function runDeleteAsset(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  await ctx.api.request('DELETE', '/api/v1/assets/' + seg(assetId), { signal });
  return jsonResult({
    ok: true,
    deleted: true,
    asset_id: assetId,
    note: '资产及其分片、索引已删除，此操作不可撤销。',
  });
}

async function runDeleteFolder(ctx, args, signal) {
  ctx.ensureReady();
  const folderId = requireIdArg(args, 'folder_id', '文件夹 ID');
  await ctx.api.request('DELETE', '/api/v1/folders/' + seg(folderId), { signal });
  return jsonResult({
    ok: true,
    deleted: true,
    folder_id: folderId,
    note: '文件夹及其子文件夹、其中资产已被级联删除，此操作不可撤销。',
  });
}

async function runDeleteSpace(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  await ctx.api.request('DELETE', '/api/v1/spaces/' + seg(spaceId), { signal });
  return jsonResult({
    ok: true,
    deleted: true,
    space_id: spaceId,
    note: '空间及其资产、索引与成员关系已被级联删除，此操作不可撤销。',
  });
}

async function runDeleteUnits(ctx, args, signal) {
  ctx.ensureReady();
  const assetId = requireIdArg(args, 'asset_id', '资产 ID');
  const unitIds = requireStringArrayArg(args, 'unit_ids', '要删除的分片 ID 列表', { maxItems: 500 });
  await ctx.api.request('POST', '/api/v1/assets/' + seg(assetId) + '/units/bulk-delete', {
    body: { unit_ids: unitIds },
    signal,
  });
  return jsonResult({ ok: true, deleted_unit_ids: unitIds, asset_id: assetId });
}

async function runRebuildSpaceGraph(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const reprocessAssets = optionalBoolArg(args, 'reprocess_assets', '是否同时重新处理资产（默认 true）');
  const body = { reprocess_assets: reprocessAssets ?? true };
  const response = await ctx.api.request(
    'POST',
    '/api/v1/spaces/' + seg(spaceId) + '/graph/rebuild',
    { body, signal },
  );
  return jsonResult({
    ok: true,
    space_id: spaceId,
    result: response.data ?? null,
    note: '图谱重建已触发（低优队列）；会清空并按空间内资产重新抽取实体关系，耗时可能较长。',
  });
}

async function runDeleteKnowledgeBase(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const knowledgeBaseId = requireIdArg(args, 'knowledge_base_id', '知识库 ID');
  await ctx.api.request(
    'DELETE',
    '/api/v1/spaces/' + seg(spaceId) + '/knowledge-bases/' + seg(knowledgeBaseId),
    { signal },
  );
  return jsonResult({ ok: true, deleted: true, space_id: spaceId, knowledge_base_id: knowledgeBaseId });
}

async function runRemoveSpaceMember(ctx, args, signal) {
  ctx.ensureReady();
  const spaceId = requireIdArg(args, 'space_id', '空间 ID');
  const userId = requireIdArg(args, 'user_id', '用户 ID');
  await ctx.api.request(
    'DELETE',
    '/api/v1/spaces/' + seg(spaceId) + '/members/' + seg(userId),
    { signal },
  );
  return jsonResult({ ok: true, removed: true, space_id: spaceId, user_id: userId });
}

export function createTools(ctx) {
  const prefix = ctx.connectionPrefix;
  const def = (name, description, inputSchema, annotations, run) => ({
    name,
    description: prefix + description,
    inputSchema,
    annotations,
    run,
  });

  return [
    // ---------------- 只读 ----------------
    def(
      'get_connection_context',
      '读取当前连接的备注 / 服务地址 / 脱敏 API Key，并调用 LoomVec /me 返回当前身份、角色与连通性；首次使用或遇到 401 / 403 时先调用它。',
      { type: 'object', properties: {}, additionalProperties: false },
      READ,
      runGetConnectionContext,
    ),
    def(
      'list_spaces',
      '列出当前账号可见的知识空间（GET /api/v1/spaces）：返回每个空间的 id、名称、类型、我的角色与配额。',
      { type: 'object', properties: {}, additionalProperties: false },
      READ,
      runListSpaces,
    ),
    def(
      'get_space',
      '查看单个知识空间的详情（GET /api/v1/spaces/{space_id}）。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runGetSpace,
    ),
    def(
      'get_space_usage',
      '查看空间的用量与配额（GET /api/v1/spaces/{space_id}/usage）：文件数、存储字节与配额。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runGetSpaceUsage,
    ),
    def(
      'get_extraction_profiles',
      '列出可用的抽取领域配置（GET /api/v1/extraction-profiles）及其默认值；创建 / 更新空间、重跑资产时可引用其中的 key。',
      { type: 'object', properties: {}, additionalProperties: false },
      READ,
      runGetExtractionProfiles,
    ),
    def(
      'get_space_taxonomy',
      '聚合读取空间的分类（categories）、标签（tags）与元数据字段定义（metadata-fields），用于资产筛选与元数据填写。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runGetSpaceTaxonomy,
    ),
    def(
      'list_folders',
      '列出空间内的全部文件夹（GET /api/v1/spaces/{space_id}/folders），返回 id、名称与 parent_id。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runListFolders,
    ),
    def(
      'list_assets',
      '分页浏览资产列表（GET /api/v1/assets）：可按空间、文件夹（folder_id 传 root 只看根目录）、名称关键字 q、处理状态 status、后缀 ext、标签、分类、审核状态过滤；用返回的 next_cursor 翻页（每页最多 100，默认 20）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID；不传则聚合当前账号可见的全部空间。' },
          folder_id: { type: 'string', description: '文件夹 ID；传 root 只列空间根目录的资产。' },
          q: { type: 'string', description: '资产名称关键字（包含匹配）。' },
          status: { type: 'string', description: '处理状态：pending / processing / ready / failed。' },
          ext: { type: 'string', description: '文件后缀过滤，如 .pdf。' },
          tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 列表（任一匹配）。' },
          category_id: { type: 'string', description: '分类 ID。' },
          review_status: { type: 'string', description: '审核状态：pending_review / approved / rejected。' },
          cursor: { type: 'string', description: '上一页返回的 next_cursor。' },
          limit: { type: 'number', description: '每页数量 1–100，默认 20。' },
        },
        additionalProperties: false,
      },
      READ,
      runListAssets,
    ),
    def(
      'get_asset',
      '查看单个资产的详情（GET /api/v1/assets/{asset_id}）：元数据、标签、分类、审核状态与存储信息。',
      {
        type: 'object',
        properties: { asset_id: { type: 'string', description: '资产 ID（uuid）。' } },
        required: ['asset_id'],
        additionalProperties: false,
      },
      READ,
      runGetAsset,
    ),
    def(
      'get_asset_preview',
      '查看资产的解析预览（GET /api/v1/assets/{asset_id}/preview）：markdown / 图片 / PDF 等预览地址与解析文本片段（过长会截断）。',
      {
        type: 'object',
        properties: { asset_id: { type: 'string', description: '资产 ID（uuid）。' } },
        required: ['asset_id'],
        additionalProperties: false,
      },
      READ,
      runGetAssetPreview,
    ),
    def(
      'list_asset_jobs',
      '查看资产的处理任务（GET /api/v1/assets/{asset_id}/jobs）：parse / chunk / graph / embed / index 各步骤状态、进度与失败原因；上传或重跑后用它轮询。',
      {
        type: 'object',
        properties: { asset_id: { type: 'string', description: '资产 ID（uuid）。' } },
        required: ['asset_id'],
        additionalProperties: false,
      },
      READ,
      runListAssetJobs,
    ),
    def(
      'list_asset_units',
      '分页查看资产的分片 / 单元（GET /api/v1/assets/{asset_id}/units）：可按 unit_type（text / table / image）与内容关键字 q 过滤；返回 total，用 offset / limit 翻页。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '资产 ID（uuid）。' },
          limit: { type: 'number', description: '每页数量 1–100，默认 20。' },
          offset: { type: 'number', description: '起始偏移，默认 0。' },
          unit_type: { type: 'string', description: '单元类型：text / table / image。' },
          q: { type: 'string', description: '内容关键字。' },
        },
        required: ['asset_id'],
        additionalProperties: false,
      },
      READ,
      runListAssetUnits,
    ),
    def(
      'search_knowledge',
      '在 LoomVec 知识库中检索（POST /api/v1/search，无副作用）：按问题返回相关分片（asset / unit / 分数 / 文本片段），可按空间、标签、分类、资产、单元类型过滤，并可开关重排与图谱召回。',
      {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索问题或关键词（必填）。' },
          space_id: { type: 'string', description: '限定空间 ID；不传则在可见空间内检索。' },
          top_k: { type: 'number', description: '返回条数 1–50，默认 10。' },
          tag_ids: { type: 'array', items: { type: 'string' }, description: '限定标签 ID 列表。' },
          category_id: { type: 'string', description: '限定分类 ID。' },
          asset_ids: { type: 'array', items: { type: 'string' }, description: '限定资产 ID 列表。' },
          unit_types: { type: 'array', items: { type: 'string' }, description: '限定单元类型（text / table / image）。' },
          rerank: { type: 'boolean', description: '是否启用重排（缺省取服务端配置）。' },
          use_graph: { type: 'boolean', description: '是否启用图谱召回（缺省取服务端配置）。' },
          image_search: { type: 'boolean', description: '是否启用图文搜图（缺省取服务端配置）。' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      READ,
      runSearchKnowledge,
    ),
    def(
      'get_graph_stats',
      '查看空间知识图谱的统计信息（GET /api/v1/spaces/{space_id}/graph/stats）：实体数、关系数等。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runGetGraphStats,
    ),
    def(
      'list_graph_entities',
      '分页列出空间图谱中的实体（GET /api/v1/spaces/{space_id}/graph/entities）：可按名称关键字 q 与类型 type 过滤，返回 total，用 offset / limit 翻页。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          q: { type: 'string', description: '实体名称关键字。' },
          type: { type: 'string', description: '实体类型。' },
          limit: { type: 'number', description: '每页数量 1–200，默认 50。' },
          offset: { type: 'number', description: '起始偏移，默认 0。' },
        },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runListGraphEntities,
    ),
    def(
      'list_graph_merges',
      '查看空间图谱的实体合并日志（GET /api/v1/spaces/{space_id}/graph/merges）：含 winner / loser、状态、是否已回滚，可把 log_id 交给 rollback_graph_merge 回滚误合并。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          limit: { type: 'number', description: '每页数量 1–200，默认 50。' },
          offset: { type: 'number', description: '起始偏移，默认 0。' },
        },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runListGraphMerges,
    ),
    def(
      'list_knowledge_bases',
      '列出空间内的知识库标签（GET /api/v1/spaces/{space_id}/knowledge-bases）：返回 id、名称、父级、我的角色与状态（active / pending）；可按 status 过滤。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          status: { type: 'string', description: 'active 或 pending。' },
        },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runListKnowledgeBases,
    ),
    def(
      'list_knowledge_base_members',
      '列出知识库的成员与角色（GET /api/v1/spaces/{space_id}/knowledge-bases/{knowledge_base_id}/members）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          knowledge_base_id: { type: 'string', description: '知识库 ID（uuid）。' },
        },
        required: ['space_id', 'knowledge_base_id'],
        additionalProperties: false,
      },
      READ,
      runListKnowledgeBaseMembers,
    ),
    def(
      'list_space_members',
      '列出空间成员与角色（GET /api/v1/spaces/{space_id}/members）：user_id、用户名、显示名与角色。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runListSpaceMembers,
    ),
    def(
      'get_review_queue',
      '查看空间的待审核队列（GET /api/v1/spaces/{space_id}/review/queue）；审核用 review_asset（approve / reject）。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      READ,
      runGetReviewQueue,
    ),
    def(
      'list_notifications',
      '列出当前用户的通知（GET /api/v1/notifications）：含未读数 unread_count 与通知条目；unread_only=true 只看未读，limit 1–100 默认 20。',
      {
        type: 'object',
        properties: {
          unread_only: { type: 'boolean', description: '是否只看未读通知。' },
          limit: { type: 'number', description: '返回数量 1–100，默认 20。' },
        },
        additionalProperties: false,
      },
      READ,
      runListNotifications,
    ),
    def(
      'list_public_spaces',
      '列出当前用户可见的公共空间（GET /api/v1/public-spaces）及是否已链接为问答检索源（linked）。',
      { type: 'object', properties: {}, additionalProperties: false },
      READ,
      runListPublicSpaces,
    ),
    def(
      'get_asset_playback',
      '查看音视频资产的播放信息（GET /api/v1/assets/{asset_id}/playback）：播放地址、时长、转码进度与关键帧（仅媒体资产可用）。',
      {
        type: 'object',
        properties: { asset_id: { type: 'string', description: '资产 ID（uuid）。' } },
        required: ['asset_id'],
        additionalProperties: false,
      },
      READ,
      runGetAssetPlayback,
    ),
    def(
      'read_loomvec_api',
      '通用只读接口（GET）：访问任意 /api/v1/ 下的用户态接口并传 query 参数，例如 /api/v1/assets/{id}/subtitles（返回 WebVTT 文本）、/api/v1/assets/duplicate-check、/api/v1/agent/* 等；不允许 admin / ops / api-keys / auth / oauth 路径。',
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: '以 /api/v1/ 开头的接口路径（不要带 ? 查询串），如 /api/v1/assets/{asset_id}/subtitles。' },
          query: { type: 'object', description: '查询参数对象，如 {"unread_only": true}；数组会按重复参数发送。', additionalProperties: true },
        },
        required: ['path'],
        additionalProperties: false,
      },
      READ,
      runReadLoomvecApi,
    ),

    // ---------------- 写入 ----------------
    def(
      'create_space',
      '创建知识空间（POST /api/v1/spaces）。space_type：shared（团队共享，默认）/ personal（个人）/ public（公共，需运营权限）；其余配置项可省略跟随服务端默认。',
      {
        type: 'object',
        properties: {
          name: { type: 'string', description: '空间名称（1–255 字符）。' },
          space_type: { type: 'string', description: 'shared / personal / public。' },
          description: { type: 'string', description: '空间描述。' },
          chunk_preset: { type: 'string', description: '分片预设：balanced / fine / long。' },
          chunk_strategy: { type: 'string', description: '分片策略：llm / structural。' },
          embedding_model: { type: 'string', description: '向量模型（服务端白名单）。' },
          extraction_profile: { type: 'string', description: '抽取领域配置 key（见 get_extraction_profiles）。' },
          graph_extraction: { type: 'string', description: '图谱抽取：on / off。' },
          review_required: { type: 'boolean', description: '上传后是否需要审核。' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      WRITE,
      runCreateSpace,
    ),
    def(
      'update_space',
      '更新空间设置（PATCH /api/v1/spaces/{space_id}）：名称、描述、分片 / 向量 / 抽取配置、审核开关与配额；至少提供一个字段。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          name: { type: 'string', description: '空间名称。' },
          description: { type: 'string', description: '空间描述。' },
          chunk_preset: { type: 'string', description: '分片预设：balanced / fine / long。' },
          chunk_strategy: { type: 'string', description: '分片策略：llm / structural。' },
          embedding_model: { type: 'string', description: '向量模型。' },
          extraction_profile: { type: 'string', description: '抽取领域配置 key。' },
          graph_extraction: { type: 'string', description: '图谱抽取：on / off。' },
          review_required: { type: 'boolean', description: '上传后是否需要审核。' },
          quota_file_count: { type: 'number', description: '文件数配额。' },
          quota_storage_bytes: { type: 'number', description: '存储字节配额。' },
        },
        required: ['space_id'],
        additionalProperties: false,
      },
      WRITE,
      runUpdateSpace,
    ),
    def(
      'create_folder',
      '在空间内创建文件夹（POST /api/v1/spaces/{space_id}/folders）；parent_id 省略表示建在空间根目录。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          name: { type: 'string', description: '文件夹名称。' },
          parent_id: { type: 'string', description: '父文件夹 ID（选填，省略为根目录）。' },
        },
        required: ['space_id', 'name'],
        additionalProperties: false,
      },
      WRITE,
      runCreateFolder,
    ),
    def(
      'rename_folder',
      '重命名文件夹（PATCH /api/v1/folders/{folder_id}）。',
      {
        type: 'object',
        properties: {
          folder_id: { type: 'string', description: '文件夹 ID（uuid）。' },
          name: { type: 'string', description: '新名称。' },
        },
        required: ['folder_id', 'name'],
        additionalProperties: false,
      },
      WRITE,
      runRenameFolder,
    ),
    def(
      'move_folder',
      '移动文件夹到同空间内的另一个父文件夹（POST /api/v1/folders/{folder_id}/move）；不传 parent_id 表示移到空间根目录。',
      {
        type: 'object',
        properties: {
          folder_id: { type: 'string', description: '文件夹 ID（uuid）。' },
          parent_id: { type: 'string', description: '目标父文件夹 ID；省略或留空表示移到空间根目录。' },
        },
        required: ['folder_id'],
        additionalProperties: false,
      },
      WRITE,
      runMoveFolder,
    ),
    def(
      'copy_folder',
      '递归复制文件夹（含其中的子文件夹与资产，POST /api/v1/folders/{folder_id}/copy）；parent_id 省略表示复制到空间根目录。',
      {
        type: 'object',
        properties: {
          folder_id: { type: 'string', description: '要复制的文件夹 ID（uuid）。' },
          parent_id: { type: 'string', description: '目标父文件夹 ID；省略表示空间根目录。' },
        },
        required: ['folder_id'],
        additionalProperties: false,
      },
      WRITE,
      runCopyFolder,
    ),
    def(
      'create_text_asset',
      '把一段文本 / Markdown 直接入库为资产（POST /api/v1/assets/text），无需上传文件；LoomVec 会入队做分片、向量化与索引。',
      {
        type: 'object',
        properties: {
          name: { type: 'string', description: '资产名称（建议带 .md 后缀，如 notes.md）。' },
          content: { type: 'string', description: '文本 / Markdown 内容（必填）。' },
          space_id: { type: 'string', description: '目标空间 ID。' },
          folder_id: { type: 'string', description: '目标文件夹 ID（省略为空间根目录）。' },
        },
        required: ['name', 'content'],
        additionalProperties: false,
      },
      WRITE,
      runCreateTextAsset,
    ),
    def(
      'upload_local_file_asset',
      '上传本机文件到 LoomVec 并登记为资产（需用户确认；三步：POST /api/v1/uploads 取预签名 → PUT 直传 → POST /api/v1/assets 登记）。file_path 为本机绝对路径（支持 ~/ 开头），确认前向用户复述解析后的绝对路径与文件大小；拒绝敏感路径（~/.ssh、~/.aws、~/.gnupg、~/.kepcup、~/.config、~/.local、~/Library/Application Support、shell 历史、.env*、密钥 / 凭据文件、系统目录与 /tmp、/opt 等）与符号链接绕过；单文件不超过 200MB、默认超过约 60 秒会超时；来源文件后缀必须在白名单内（pdf / docx / pptx / xlsx / txt / md / markdown / 图片 / 音视频），name 只是入库显示名、不能覆盖来源后缀校验。',
      {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '本机文件的绝对路径，如 /Users/you/report.pdf（支持 ~/ 开头）。' },
          space_id: { type: 'string', description: '目标空间 ID。' },
          folder_id: { type: 'string', description: '目标文件夹 ID（省略为空间根目录）。' },
          name: { type: 'string', description: '入库后的资产名称（省略用文件名）。' },
          content_type: { type: 'string', description: 'MIME 类型（省略按后缀推断）。' },
        },
        required: ['file_path'],
        additionalProperties: false,
      },
      WRITE,
      runUploadLocalFileAsset,
    ),
    def(
      'update_asset',
      '编辑资产（PATCH /api/v1/assets/{asset_id}）：改名、整体替换标签、设置 / 清空分类、更新元数据、移动到文件夹或移回根目录；至少提供一个字段。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '资产 ID（uuid）。' },
          name: { type: 'string', description: '新名称。' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签名称列表（整体替换；传 [] 清空）。' },
          category_id: { type: 'string', description: '分类 ID。' },
          unset_category: { type: 'boolean', description: '设为 true 清空分类。' },
          metadata: { type: 'object', description: '元数据对象（按空间元数据字段定义）。', additionalProperties: true },
          folder_id: { type: 'string', description: '目标文件夹 ID（移动资产）。' },
          unset_folder: { type: 'boolean', description: '设为 true 把资产移回空间根目录。' },
        },
        required: ['asset_id'],
        additionalProperties: false,
      },
      WRITE,
      runUpdateAsset,
    ),
    def(
      'copy_asset',
      '复制资产（POST /api/v1/assets/{asset_id}/copy）：可复制到同空间的其他文件夹或跨空间（需目标空间 editor+ 权限）。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '源资产 ID（uuid）。' },
          target_space_id: { type: 'string', description: '目标空间 ID（省略为同空间）。' },
          target_folder_id: { type: 'string', description: '目标文件夹 ID。' },
        },
        required: ['asset_id'],
        additionalProperties: false,
      },
      WRITE,
      runCopyAsset,
    ),
    def(
      'auto_rename_asset',
      '让 LoomVec 按资产内容自动重命名（POST /api/v1/assets/{asset_id}/auto-rename），返回是否改名与理由。',
      {
        type: 'object',
        properties: { asset_id: { type: 'string', description: '资产 ID（uuid）。' } },
        required: ['asset_id'],
        additionalProperties: false,
      },
      WRITE,
      runAutoRenameAsset,
    ),
    def(
      'retry_asset',
      '重跑资产处理管线（POST /api/v1/assets/{asset_id}/retry）：默认从首个失败步骤开始；可用 step 指定 parse / chunk / graph / embed / index，并可覆盖分片策略、抽取配置与图谱开关（仅从 parse / chunk 起跑时生效）。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '资产 ID（uuid）。' },
          step: { type: 'string', description: '起跑步骤：parse / chunk / graph / embed / index。' },
          chunk_strategy: { type: 'string', description: '本次运行的分片策略：llm / structural。' },
          extraction_profile: { type: 'string', description: '本次运行的抽取领域配置 key。' },
          graph_extraction: { type: 'string', description: '本次运行的图谱抽取：on / off。' },
        },
        required: ['asset_id'],
        additionalProperties: false,
      },
      WRITE,
      runRetryAsset,
    ),
    def(
      'create_unit',
      '为资产手动新增一个分片 / 单元（POST /api/v1/assets/{asset_id}/units），创建后同步向量化并写入索引。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '资产 ID（uuid）。' },
          content: { type: 'string', description: '分片文本内容（必填，最长 100000 字符）。' },
          title: { type: 'string', description: '分片标题。' },
          keywords: { type: 'array', items: { type: 'string' }, description: '关键词列表。' },
          unit_type: { type: 'string', description: '分片类型：text（默认）/ table。' },
        },
        required: ['asset_id', 'content'],
        additionalProperties: false,
      },
      WRITE,
      runCreateUnit,
    ),
    def(
      'update_unit',
      '编辑资产分片（PATCH /api/v1/assets/{asset_id}/units/{unit_id}）：内容、标题或关键词；内容变更后会重新向量化。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '资产 ID（uuid）。' },
          unit_id: { type: 'string', description: '分片 ID（uuid）。' },
          content: { type: 'string', description: '分片文本内容。' },
          title: { type: 'string', description: '分片标题。' },
          keywords: { type: 'array', items: { type: 'string' }, description: '关键词列表。' },
        },
        required: ['asset_id', 'unit_id'],
        additionalProperties: false,
      },
      WRITE,
      runUpdateUnit,
    ),
    def(
      'run_graph_merge',
      '手动触发空间图谱实体合并（POST /api/v1/spaces/{space_id}/graph/merge/run，需空间 owner）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          created_by: { type: 'string', description: '触发者标记（选填）。' },
        },
        required: ['space_id'],
        additionalProperties: false,
      },
      WRITE,
      runRunGraphMerge,
    ),
    def(
      'rollback_graph_merge',
      '回滚一次图谱合并（POST /api/v1/spaces/{space_id}/graph/merges/{log_id}/rollback，需空间 owner）；log_id 可从 list_graph_merges 获取。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          log_id: { type: 'string', description: '合并日志 ID（uuid），来自 list_graph_merges 的 log_id。' },
        },
        required: ['space_id', 'log_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runRollbackGraphMerge,
    ),
    def(
      'create_knowledge_base',
      '在空间内创建知识库标签（POST /api/v1/spaces/{space_id}/knowledge-bases）；新建后状态可能为 pending，需 confirm_knowledge_base 确认。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          name: { type: 'string', description: '知识库名称（1–64 字符）。' },
          parent_id: { type: 'string', description: '父知识库 ID（选填）。' },
        },
        required: ['space_id', 'name'],
        additionalProperties: false,
      },
      WRITE,
      runCreateKnowledgeBase,
    ),
    def(
      'update_knowledge_base',
      '更新知识库名称或父级（PATCH /api/v1/spaces/{space_id}/knowledge-bases/{knowledge_base_id}）；至少提供一个字段。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          knowledge_base_id: { type: 'string', description: '知识库 ID（uuid）。' },
          name: { type: 'string', description: '新名称。' },
          parent_id: { type: 'string', description: '父知识库 ID。' },
        },
        required: ['space_id', 'knowledge_base_id'],
        additionalProperties: false,
      },
      WRITE,
      runUpdateKnowledgeBase,
    ),
    def(
      'confirm_knowledge_base',
      '确认知识库（POST /api/v1/spaces/{space_id}/knowledge-bases/{knowledge_base_id}/confirm），把 pending 状态的知识库转为 active。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          knowledge_base_id: { type: 'string', description: '知识库 ID（uuid）。' },
        },
        required: ['space_id', 'knowledge_base_id'],
        additionalProperties: false,
      },
      WRITE,
      runConfirmKnowledgeBase,
    ),
    def(
      'merge_knowledge_bases',
      '把源知识库合并进目标知识库（POST /api/v1/spaces/{space_id}/knowledge-bases/{knowledge_base_id}/merge）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          knowledge_base_id: { type: 'string', description: '源知识库 ID（uuid）。' },
          target_id: { type: 'string', description: '目标知识库 ID（uuid）。' },
        },
        required: ['space_id', 'knowledge_base_id', 'target_id'],
        additionalProperties: false,
      },
      WRITE,
      runMergeKnowledgeBases,
    ),
    def(
      'set_knowledge_base_member',
      '设置知识库成员角色（PUT /api/v1/spaces/{space_id}/knowledge-bases/{knowledge_base_id}/members）；按用户名设置，role 缺省 viewer。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          knowledge_base_id: { type: 'string', description: '知识库 ID（uuid）。' },
          username: { type: 'string', description: 'LoomVec 用户名。' },
          role: { type: 'string', description: '角色：owner / editor / viewer（缺省 viewer）。' },
        },
        required: ['space_id', 'knowledge_base_id', 'username'],
        additionalProperties: false,
      },
      WRITE,
      runSetKnowledgeBaseMember,
    ),
    def(
      'remove_knowledge_base_member',
      '移除知识库成员（DELETE /api/v1/spaces/{space_id}/knowledge-bases/{knowledge_base_id}/members/{user_id}）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          knowledge_base_id: { type: 'string', description: '知识库 ID（uuid）。' },
          user_id: { type: 'string', description: '用户 ID（uuid）。' },
        },
        required: ['space_id', 'knowledge_base_id', 'user_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runRemoveKnowledgeBaseMember,
    ),
    def(
      'add_space_member',
      '按用户名添加空间成员（POST /api/v1/spaces/{space_id}/members）；role 缺省 viewer，可选 owner / editor / viewer。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          username: { type: 'string', description: 'LoomVec 用户名。' },
          role: { type: 'string', description: '角色：owner / editor / viewer（缺省 viewer）。' },
        },
        required: ['space_id', 'username'],
        additionalProperties: false,
      },
      WRITE,
      runAddSpaceMember,
    ),
    def(
      'change_member_role',
      '修改空间成员角色（PATCH /api/v1/spaces/{space_id}/members/{user_id}）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          user_id: { type: 'string', description: '用户 ID（uuid）。' },
          role: { type: 'string', description: '新角色：owner / editor / viewer。' },
        },
        required: ['space_id', 'user_id', 'role'],
        additionalProperties: false,
      },
      WRITE,
      runChangeMemberRole,
    ),
    def(
      'review_asset',
      '审核资产（POST /api/v1/assets/{asset_id}/review，需空间 owner）：action 为 approve 或 reject；驳回（reject）必须提供 reason。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '资产 ID（uuid）。' },
          action: { type: 'string', description: 'approve（通过）或 reject（驳回）。' },
          reason: { type: 'string', description: '审核理由（驳回时必填）。' },
        },
        required: ['asset_id', 'action'],
        additionalProperties: false,
      },
      WRITE,
      runReviewAsset,
    ),
    def(
      'link_public_space',
      '链接或断开公共空间作为问答检索源（PUT /api/v1/public-spaces/{space_id}/link）；linked=true 链接，false 断开。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '公共空间 ID（uuid）。' },
          linked: { type: 'boolean', description: 'true 链接为检索源；false 断开。' },
        },
        required: ['space_id', 'linked'],
        additionalProperties: false,
      },
      WRITE,
      runLinkPublicSpace,
    ),
    def(
      'mark_notifications_read',
      '把通知标为已读（POST /api/v1/notifications/{notification_id}/read 或 /api/v1/notifications/read-all）：传 notification_id 只标该条，不传则全部标为已读。',
      {
        type: 'object',
        properties: {
          notification_id: { type: 'string', description: '通知 ID；省略表示全部标为已读。' },
        },
        additionalProperties: false,
      },
      WRITE,
      runMarkNotificationsRead,
    ),
    def(
      'call_loomvec_api',
      '通用接口调用（可能产生写入，执行前需确认）：对任意 /api/v1/ 下的用户态接口发起 GET / POST / PUT / PATCH / DELETE，可传 query 与 JSON body（例如 /api/v1/agent/sessions 等没有专用工具的能力）。不允许 admin / ops / api-keys / auth / oauth 路径，也不支持 SSE 流式接口与 multipart 上传。',
      {
        type: 'object',
        properties: {
          method: { type: 'string', description: 'HTTP 方法：GET / POST / PUT / PATCH / DELETE。' },
          path: { type: 'string', description: '以 /api/v1/ 开头的接口路径（不要带 ? 查询串），如 /api/v1/spaces/{space_id}/folders。' },
          query: { type: 'object', description: '查询参数对象。', additionalProperties: true },
          body: { type: 'object', description: 'JSON 请求体对象（GET 不传）。', additionalProperties: true },
        },
        required: ['method', 'path'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runCallLoomvecApi,
    ),

    // ---------------- 破坏性 ----------------
    def(
      'delete_asset',
      '删除资产（DELETE /api/v1/assets/{asset_id}）。会同时删除其分片与索引，不可恢复。',
      {
        type: 'object',
        properties: { asset_id: { type: 'string', description: '资产 ID（uuid）。' } },
        required: ['asset_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runDeleteAsset,
    ),
    def(
      'delete_folder',
      '删除文件夹（DELETE /api/v1/folders/{folder_id}）。会级联删除子文件夹及其中资产，不可恢复。',
      {
        type: 'object',
        properties: { folder_id: { type: 'string', description: '文件夹 ID（uuid）。' } },
        required: ['folder_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runDeleteFolder,
    ),
    def(
      'delete_space',
      '删除知识空间（DELETE /api/v1/spaces/{space_id}）。会级联删除空间内全部资产、索引与成员关系，不可恢复。',
      {
        type: 'object',
        properties: { space_id: { type: 'string', description: '空间 ID（uuid）。' } },
        required: ['space_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runDeleteSpace,
    ),
    def(
      'delete_units',
      '批量删除资产分片（POST /api/v1/assets/{asset_id}/units/bulk-delete）；unit_ids 来自 list_asset_units。',
      {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '资产 ID（uuid）。' },
          unit_ids: { type: 'array', items: { type: 'string' }, description: '要删除的分片 ID 列表（至少 1 个）。' },
        },
        required: ['asset_id', 'unit_ids'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runDeleteUnits,
    ),
    def(
      'rebuild_space_graph',
      '重建空间知识图谱（POST /api/v1/spaces/{space_id}/graph/rebuild，低优队列）。会清空并按空间中资产重新抽取实体与关系，耗时较长；reprocess_assets 默认 true（同时重新处理资产）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          reprocess_assets: { type: 'boolean', description: '是否同时重新处理资产，默认 true。' },
        },
        required: ['space_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runRebuildSpaceGraph,
    ),
    def(
      'delete_knowledge_base',
      '删除知识库（DELETE /api/v1/spaces/{space_id}/knowledge-bases/{knowledge_base_id}）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          knowledge_base_id: { type: 'string', description: '知识库 ID（uuid）。' },
        },
        required: ['space_id', 'knowledge_base_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runDeleteKnowledgeBase,
    ),
    def(
      'remove_space_member',
      '从空间移除成员（DELETE /api/v1/spaces/{space_id}/members/{user_id}）。',
      {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: '空间 ID（uuid）。' },
          user_id: { type: 'string', description: '用户 ID（uuid）。' },
        },
        required: ['space_id', 'user_id'],
        additionalProperties: false,
      },
      DESTRUCTIVE,
      runRemoveSpaceMember,
    ),
  ];
}
