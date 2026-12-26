/**
 * KepCup Cloud Console 插件的纯函数工具：配置校验、脱敏、端点检索、参数校验、错误映射。
 *
 * 本文件不发起网络请求，便于单元测试。代理进程只使用 Node 内置模块。
 */

/** 工具名（与 tools.mjs 保持一致，供测试核对）。 */
export const TOOL_NAMES = Object.freeze([
  'get_account_context',
  'test_connection',
  'search_endpoints',
  'get_endpoint',
  'read_endpoint',
  'call_endpoint',
]);

/** 带错误码的工具错误（message 面向用户 / Bot，可直接展示）。 */
export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [meta]
   */
  constructor(code, message, meta) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    if (meta !== undefined) this.meta = meta;
  }
}

/** API 返回非 2xx 时抛出的错误，携带 HTTP 状态与服务端错误码。 */
export class ApiError extends ToolError {
  /**
   * @param {string} message
   * @param {{ status: number, code: string, payload?: unknown }} info
   */
  constructor(message, info) {
    super(info.code || 'API_ERROR', message, { status: info.status });
    this.name = 'ApiError';
    this.status = info.status;
    this.apiCode = info.code || '';
    this.payload = info.payload;
  }
}

/** @param {unknown} value */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
export function text(value) {
  return typeof value === 'string' ? value : '';
}

/** @param {string} value @param {number} [max] */
export function truncateText(value, max = 200) {
  const str = String(value ?? '');
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

/**
 * 脱敏展示 API Key：标准格式只显示 `kcp_<scope>_<8位前缀>_***`，永不回显 secret。
 * @param {unknown} raw
 */
export function maskApiKey(raw) {
  const value = text(raw).trim();
  if (value === '') return '（未配置）';
  const match = /^(kcp_(?:ops|portal)_[a-f0-9]{8})_/.exec(value);
  if (match) return `${match[1]}_***`;
  return '（已设置，非标准格式）';
}

/**
 * 归一化用户粘贴的 API Key：去首尾空白、容错粘进来的 `Bearer ` 前缀。
 * @param {unknown} raw
 */
export function normalizeApiKey(raw) {
  let value = text(raw).trim();
  if (/^bearer\s+/i.test(value)) value = value.replace(/^bearer\s+/i, '').trim();
  return value;
}

/**
 * 识别 Key 的 scope / 格式（不联网）。
 * @param {unknown} raw
 * @param {{ expectedKeyPrefix: string, otherKeyPrefix: string }} config
 * @returns {{ status: 'missing' | 'expected_scope' | 'wrong_scope' | 'unknown_format', masked: string }}
 */
export function inspectApiKey(raw, config) {
  const value = normalizeApiKey(raw);
  const masked = maskApiKey(value);
  if (value === '') return { status: 'missing', masked };
  if (value.startsWith(config.expectedKeyPrefix)) return { status: 'expected_scope', masked };
  if (value.startsWith(config.otherKeyPrefix)) return { status: 'wrong_scope', masked };
  return { status: 'unknown_format', masked };
}

/**
 * 如果 Key 明显是另一端的 Key（kcp_portal_ 出现在 console 插件里，反之亦然），提前给出可读错误。
 * @param {string} apiKey
 * @param {{ expectedKeyPrefix: string, otherKeyPrefix: string, otherScopeLabel: string, otherPluginLabel: string, keyManageHint: string, pluginLabel: string }} config
 */
export function assertApiKeyScope(apiKey, config) {
  if (apiKey.startsWith(config.otherKeyPrefix)) {
    throw new ToolError(
      'API_KEY_SCOPE_MISMATCH',
      `这个账号填的是 ${config.otherScopeLabel} 的 API Key（${config.otherKeyPrefix}… 开头），不能在 ${config.pluginLabel} 里使用。` +
        `请到${config.keyManageHint}创建 ${config.expectedKeyPrefix}… 开头的 API Key，或改用 ${config.otherPluginLabel} 插件来使用这个 Key。`,
    );
  }
}

/**
 * 归一化服务地址（origin + 可选挂载前缀）：去尾斜杠、容错粘贴的 `/api/<scope>` 后缀、只接受 http(s)、
 * 拒绝内嵌用户名密码；留空回退默认线上地址。
 * @param {unknown} raw
 * @param {{ defaultBaseUrl: string, scope: string }} config
 */
export function normalizeBaseUrl(raw, config) {
  const value = text(raw).trim();
  if (value === '') return config.defaultBaseUrl;
  let candidate = value;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new ToolError('BASE_URL_INVALID', '服务地址格式无效：请填 https://console.inkcop.com 这样的完整地址。');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ToolError('BASE_URL_INVALID', '服务地址只支持 http 或 https 协议。');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolError('BASE_URL_INVALID', '服务地址里不要包含用户名或密码；API Key 请填在「API Key」字段。');
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  const suffix = `/api/${config.scope}`;
  if (pathname.toLowerCase().endsWith(suffix)) pathname = pathname.slice(0, -suffix.length);
  pathname = pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

/** @param {string} baseUrl */
export function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

/**
 * 归一化端点 ID：`post /api/ops/...` → `POST /api/ops/...`，容错 `:param` → `{param}`。
 * @param {unknown} input
 */
export function normalizeEndpointId(input) {
  const value = text(input).trim().replace(/\s+/g, ' ');
  if (value === '') return '';
  const asPath = (rawPath) => {
    let p = rawPath.trim();
    if (!p.startsWith('/')) p = `/${p}`;
    return p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
  };
  const match = /^([A-Za-z]+)\s+(.+)$/.exec(value);
  if (!match) return asPath(value);
  return `${match[1].toUpperCase()} ${asPath(match[2])}`;
}

/**
 * 按端点 ID 查找内置目录条目；找不到时抛可读错误（同路径不同方法会给出可用端点）。
 * @param {{ endpoints: any[] }} catalog
 * @param {unknown} input
 */
export function findEndpoint(catalog, input) {
  const raw = text(input).trim();
  if (raw === '') {
    throw new ToolError(
      'INVALID_ARGS',
      'endpoint_id 必填（形如 "GET /api/ops/tenants"）。可先用 search_endpoints 按关键词检索端点。',
    );
  }
  const normalized = normalizeEndpointId(raw);
  const direct = catalog.endpoints.find((ep) => ep.id === normalized || ep.id === raw);
  if (direct) return direct;
  const pathPart = normalized.includes(' ') ? normalized.slice(normalized.indexOf(' ') + 1) : normalized;
  const samePath = catalog.endpoints.filter((ep) => ep.path === pathPart);
  let hint = '';
  if (samePath.length > 0) {
    hint = `路径 ${pathPart} 的可用端点：${samePath.map((ep) => ep.id).join('、')}。`;
  }
  throw new ToolError(
    'ENDPOINT_NOT_FOUND',
    `未找到端点「${raw}」。${hint}请用 search_endpoints 按关键词 / 大类 / 小类检索端点 ID，再用 get_endpoint 查看参数。`,
  );
}

/**
 * 把 catalog 包装成带索引的对象（测试与运行时共用）。
 * @param {{ meta: any, groups: any[], endpoints: any[], schemas: Record<string, any> }} generated
 */
export function createCatalog(generated) {
  const endpointById = new Map(generated.endpoints.map((ep) => [ep.id, ep]));
  const groupById = new Map(generated.groups.map((group) => [group.id, group]));
  const subgroupById = new Map();
  for (const group of generated.groups) {
    for (const subgroup of group.subgroups) {
      subgroupById.set(subgroup.id, { group, subgroup });
    }
  }
  return {
    meta: generated.meta,
    groups: generated.groups,
    endpoints: generated.endpoints,
    schemas: generated.schemas,
    endpointById,
    groupById,
    subgroupById,
  };
}

/** @param {any[]} list */
function uniqueJoin(list) {
  const unique = [...new Set(list)];
  return unique.length > 0 ? unique.join('、') : '（无）';
}

/**
 * 检索内置端点目录。不带任何筛选条件时返回大类 / 小类概览。
 * @param {ReturnType<typeof createCatalog>} catalog
 * @param {{ query?: string, group?: string, subgroup?: string, method?: string, write?: boolean, limit?: number }} filters
 */
export function searchEndpoints(catalog, filters = {}) {
  const query = text(filters.query).trim();
  const groupFilter = text(filters.group).trim().toLowerCase();
  const subgroupFilter = text(filters.subgroup).trim().toLowerCase();
  const method = text(filters.method).trim().toUpperCase();
  const write = filters.write;
  const limit = filters.limit === undefined ? 40 : filters.limit;

  if (
    query === '' &&
    groupFilter === '' &&
    subgroupFilter === '' &&
    method === '' &&
    write === undefined
  ) {
    return {
      scope: catalog.meta.scope,
      scope_label: catalog.meta.scope_label,
      total_endpoints: catalog.endpoints.length,
      groups: catalog.groups.map((group) => ({
        id: group.id,
        name: group.name,
        description: group.description,
        subgroups: group.subgroups.map((subgroup) => ({
          id: subgroup.id,
          name: subgroup.name,
          endpoint_count: subgroup.endpoint_ids.length,
        })),
      })),
      note: `共 ${catalog.endpoints.length} 个可勾选端点。用 query（关键词）/ group / subgroup / method / write 筛选端点列表；拿到端点 ID 后用 get_endpoint 查看参数定义，再用 read_endpoint（GET）或 call_endpoint（写操作）调用。`,
    };
  }

  if (method !== '' && !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new ToolError('INVALID_ARGS', 'method 只能是 GET / POST / PUT / PATCH / DELETE 之一。');
  }
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t !== '');
  const matched = catalog.endpoints.filter((ep) => {
    if (groupFilter !== '') {
      const g = ep.group.toLowerCase();
      const gn = ep.group_name.toLowerCase();
      if (g !== groupFilter && gn !== groupFilter && !gn.includes(groupFilter)) return false;
    }
    if (subgroupFilter !== '') {
      const s = ep.subgroup.toLowerCase();
      const sn = ep.subgroup_name.toLowerCase();
      if (s !== subgroupFilter && sn !== subgroupFilter && !sn.includes(subgroupFilter)) return false;
    }
    if (method !== '' && ep.method !== method) return false;
    if (write !== undefined && ep.write !== write) return false;
    if (tokens.length > 0) {
      const haystack = [
        ep.id,
        ep.path,
        ep.name,
        ep.group,
        ep.group_name,
        ep.subgroup,
        ep.subgroup_name,
      ]
        .join(' ')
        .toLowerCase();
      if (!tokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });

  const shown = matched.slice(0, limit).map((ep) => ({
    id: ep.id,
    name: ep.name,
    write: ep.write,
    group: ep.group_name,
    subgroup: ep.subgroup_name,
  }));
  const result = {
    total: matched.length,
    returned: shown.length,
    endpoints: shown,
  };
  if (matched.length > shown.length) {
    result.note = `仅返回前 ${shown.length} 个（共 ${matched.length} 个匹配）；请缩小 query / 增加 group / subgroup 条件，或调大 limit（最多 200）。`;
  }
  if (matched.length === 0) {
    result.note = `没有匹配的端点。大类：${catalog.groups.map((g) => `${g.id}（${g.name}）`).join('、')}。`;
  }
  return result;
}

/**
 * 收集请求体 schema 及其嵌套引用的定义（不递归内联，嵌套以 schema 名引用）。
 * @param {string | null} rootName
 * @param {Record<string, any>} schemas
 */
function collectBodyDefinitions(rootName, schemas) {
  const definitions = {};
  if (rootName === null) return definitions;
  const pending = [rootName];
  const seen = new Set();
  while (pending.length > 0) {
    const name = pending.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const schema = schemas[name];
    if (schema === undefined) continue;
    definitions[name] = schema;
    const visit = (value) => {
      if (!isRecord(value)) return;
      if (typeof value.schema === 'string' && !seen.has(value.schema)) pending.push(value.schema);
      if (Array.isArray(value.properties)) value.properties.forEach(visit);
      if (value.items !== undefined) visit(value.items);
    };
    visit(schema);
  }
  return definitions;
}

/**
 * 生成 get_endpoint 的返回结构：参数定义、请求体字段、响应说明与调用提示。
 * @param {any} endpoint
 * @param {Record<string, any>} schemas
 */
export function describeEndpoint(endpoint, schemas) {
  const result = {
    id: endpoint.id,
    name: endpoint.name,
    method: endpoint.method,
    path: endpoint.path,
    write: endpoint.write,
    group: `${endpoint.group_name} / ${endpoint.subgroup_name}`,
    call_tool: endpoint.write ? 'call_endpoint' : 'read_endpoint',
  };
  if (endpoint.description) result.description = endpoint.description;
  result.path_params = endpoint.path_params;
  result.query_params = endpoint.query_params;
  if (endpoint.body) {
    const definitions = collectBodyDefinitions(endpoint.body.schema ?? null, schemas);
    const primary = endpoint.body.schema ? definitions[endpoint.body.schema] : undefined;
    const requiredFields = Array.isArray(primary?.properties)
      ? primary.properties.filter((p) => p.required === true).map((p) => p.name)
      : [];
    result.body = {
      required: endpoint.body.required === true,
      schema: endpoint.body.schema ?? null,
      required_fields: requiredFields,
      definitions,
    };
  } else {
    result.body = null;
  }
  result.responses = endpoint.responses;
  result.notes = endpoint.write
    ? [
        '这是写操作端点：用 call_endpoint 调用；插件会自动生成并携带 Idempotency-Key（每次调用新值，可用 idempotency_key 参数覆盖）。',
        '执行前必须先向用户复述要做的操作与对象并取得明确同意（宿主也会请求确认）。',
      ]
    : ['这是只读端点：用 read_endpoint 调用。'];
  return result;
}

/**
 * 校验并填充路径参数。
 * @param {any} endpoint
 * @param {unknown} pathParams
 */
export function buildPath(endpoint, pathParams) {
  const params = pathParams === undefined || pathParams === null ? {} : pathParams;
  if (!isRecord(params)) {
    throw new ToolError('INVALID_ARGS', 'path_params 必须是对象（键 = 路径参数名，值 = 参数值）。');
  }
  const declared = new Map(endpoint.path_params.map((p) => [p.name, p]));
  for (const key of Object.keys(params)) {
    if (!declared.has(key)) {
      throw new ToolError(
        'INVALID_ARGS',
        `端点 ${endpoint.id} 不接受路径参数「${key}」。可用路径参数：${uniqueJoin(endpoint.path_params.map((p) => p.name))}。`,
      );
    }
  }
  let path = endpoint.path;
  for (const [name, spec] of declared) {
    const value = params[name];
    if (value === undefined || value === null || String(value).trim() === '') {
      throw new ToolError(
        'INVALID_ARGS',
        `缺少必填路径参数「${name}」${spec.description ? `（${spec.description}）` : ''}。端点：${endpoint.id}`,
      );
    }
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      throw new ToolError('INVALID_ARGS', `路径参数「${name}」必须是字符串或数字。`);
    }
    const str = String(value);
    if (Array.isArray(spec.enum) && !spec.enum.includes(str)) {
      throw new ToolError(
        'INVALID_ARGS',
        `路径参数「${name}」只能是：${spec.enum.join(' / ')}；收到「${str}」。`,
      );
    }
    path = path.split(`{${name}}`).join(encodeURIComponent(str));
  }
  const leftover = /\{([^}]+)\}/.exec(path);
  if (leftover) {
    throw new ToolError('INVALID_ARGS', `缺少必填路径参数「${leftover[1]}」。端点：${endpoint.id}`);
  }
  return path;
}

/**
 * 校验查询参数并生成 URLSearchParams（数组按同名重复参数发送）。
 * @param {any} endpoint
 * @param {unknown} query
 */
export function buildQuery(endpoint, query) {
  const params = new URLSearchParams();
  const input = query === undefined || query === null ? {} : query;
  if (!isRecord(input)) {
    throw new ToolError('INVALID_ARGS', 'query 必须是对象（键 = 查询参数名，值 = 参数值）。');
  }
  const declared = new Map(endpoint.query_params.map((p) => [p.name, p]));
  for (const key of Object.keys(input)) {
    if (!declared.has(key)) {
      throw new ToolError(
        'INVALID_ARGS',
        `端点 ${endpoint.id} 不支持查询参数「${key}」。可用查询参数：${uniqueJoin(endpoint.query_params.map((p) => p.name))}。` +
          (endpoint.query_params.length === 0 ? '该端点没有查询参数，不要传 query。' : ''),
      );
    }
  }
  for (const [name, spec] of declared) {
    const value = input[name];
    if (value === undefined || value === null) {
      if (spec.required === true) {
        throw new ToolError('INVALID_ARGS', `缺少必填查询参数「${name}」。端点：${endpoint.id}`);
      }
      continue;
    }
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (!['string', 'number', 'boolean'].includes(typeof item)) {
        throw new ToolError('INVALID_ARGS', `查询参数「${name}」只能是字符串、数字、布尔值或它们组成的数组。`);
      }
      const str = String(item);
      if (Array.isArray(spec.enum) && !spec.enum.includes(str)) {
        throw new ToolError(
          'INVALID_ARGS',
          `查询参数「${name}」只能是：${spec.enum.join(' / ')}；收到「${str}」。`,
        );
      }
      params.append(name, str);
    }
  }
  return params;
}

/** @param {string} name @param {unknown} value @param {any} prop */
function checkBodyField(name, value, prop) {
  if (value === null) {
    if (prop.nullable === true) return;
    throw new ToolError('INVALID_ARGS', `请求体字段「${name}」不能为 null。`);
  }
  if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
    throw new ToolError(
      'INVALID_ARGS',
      `请求体字段「${name}」只能是：${prop.enum.join(' / ')}；收到 ${JSON.stringify(value)}。`,
    );
  }
  const type = prop.type;
  if (type === 'string' && typeof value !== 'string') {
    throw new ToolError('INVALID_ARGS', `请求体字段「${name}」必须是字符串。`);
  }
  if (type === 'boolean' && typeof value !== 'boolean') {
    throw new ToolError('INVALID_ARGS', `请求体字段「${name}」必须是 true / false。`);
  }
  if (type === 'integer' && !(typeof value === 'number' && Number.isInteger(value))) {
    throw new ToolError('INVALID_ARGS', `请求体字段「${name}」必须是整数。`);
  }
  if (type === 'number' && typeof value !== 'number') {
    throw new ToolError('INVALID_ARGS', `请求体字段「${name}」必须是数字。`);
  }
  if (type === 'array' && !Array.isArray(value)) {
    throw new ToolError('INVALID_ARGS', `请求体字段「${name}」必须是数组。`);
  }
  if (type === 'object' && !isRecord(value)) {
    throw new ToolError('INVALID_ARGS', `请求体字段「${name}」必须是对象。`);
  }
}

/**
 * 按内置 schema 做请求体的顶层校验（必填字段 / 未定义字段 / 顶层类型与枚举）。
 * @param {any} endpoint
 * @param {unknown} body
 * @param {Record<string, any>} schemas
 */
export function validateBody(endpoint, body, schemas) {
  if (!endpoint.body) {
    if (body !== undefined && body !== null) {
      throw new ToolError('INVALID_ARGS', `端点 ${endpoint.id} 不接受请求体，请不要传 body。`);
    }
    return undefined;
  }
  const schemaName = endpoint.body.schema ?? null;
  const schema = schemaName ? schemas[schemaName] : undefined;
  const properties = Array.isArray(schema?.properties) ? schema.properties : [];
  const requiredFields = properties.filter((p) => p.required === true).map((p) => p.name);
  if (body === undefined || body === null) {
    if (endpoint.body.required === true) {
      throw new ToolError(
        'INVALID_ARGS',
        `端点 ${endpoint.id} 需要请求体 body（JSON 对象）` +
          (requiredFields.length > 0 ? `；必填字段：${requiredFields.join('、')}` : '') +
          '。请先用 get_endpoint 查看字段说明。',
      );
    }
    return undefined;
  }
  if (!isRecord(body)) {
    throw new ToolError('INVALID_ARGS', 'body 必须是 JSON 对象。');
  }
  if (schema === undefined) return body;
  const propByName = new Map(properties.map((p) => [p.name, p]));
  const missing = requiredFields.filter((name) => body[name] === undefined);
  if (missing.length > 0) {
    throw new ToolError(
      'INVALID_ARGS',
      `请求体缺少必填字段：${missing.join('、')}（端点 ${endpoint.id}，schema ${schemaName}）。请用 get_endpoint 查看字段说明。`,
    );
  }
  if (schema.additionalProperties !== true) {
    const unknown = Object.keys(body).filter((key) => !propByName.has(key));
    if (unknown.length > 0) {
      throw new ToolError(
        'INVALID_ARGS',
        `请求体包含未定义字段：${unknown.join('、')}。端点 ${endpoint.id} 可用的字段：${uniqueJoin(properties.map((p) => p.name))}（schema ${schemaName}）。`,
      );
    }
  }
  for (const [name, value] of Object.entries(body)) {
    if (value === undefined) continue;
    const prop = propByName.get(name);
    if (prop !== undefined) checkBodyField(name, value, prop);
  }
  return body;
}

/** @param {string} value */
function hasControlCharacters(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 生成写操作使用的 Idempotency-Key（每次调用唯一）。 */
export function generateIdempotencyKey(scope) {
  return `kepcup-plugin-${scope}-${randomUuid()}`;
}

/**
 * 校验用户传入的 idempotency_key（可选覆盖）。
 * @param {unknown} value
 */
export function normalizeIdempotencyKey(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ToolError('INVALID_ARGS', 'idempotency_key 必须是字符串（可选，不传会自动生成）。');
  }
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > 200) {
    throw new ToolError('INVALID_ARGS', 'idempotency_key 不能超过 200 个字符。');
  }
  if (hasControlCharacters(trimmed)) {
    throw new ToolError('INVALID_ARGS', 'idempotency_key 不能包含控制字符。');
  }
  return trimmed;
}

function randomUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  // 理论上不会走到（Node >= 20 自带 crypto.randomUUID）；兜底用时间戳 + 随机数。
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

/**
 * 解析 Retry-After：秒数或 HTTP-date，返回毫秒（无法解析返回 null）。
 * @param {unknown} header
 * @param {number} [now]
 */
export function parseRetryAfter(header, now = Date.now()) {
  const raw = text(header).trim();
  if (raw === '') return null;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(0, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(raw);
  if (Number.isNaN(timestamp)) return null;
  return Math.max(0, timestamp - now);
}

/**
 * 把文本里的密钥（含 URL 编码形态）替换为 [REDACTED]。
 * @param {unknown} value
 * @param {readonly string[]} secrets
 */
export function redactSecrets(value, secrets) {
  let output = String(value ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret === '') continue;
    output = output.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) output = output.split(encoded).join('[REDACTED]');
  }
  return output;
}

/**
 * 可读的 JSON 输出；过长时截断并附提示。
 * @param {unknown} value
 * @param {number} [maxChars]
 */
export function formatJson(value, maxChars = 50000) {
  let output;
  try {
    output = JSON.stringify(value, null, 2);
  } catch {
    output = String(value);
  }
  if (output === undefined) output = 'null';
  if (output.length <= maxChars) return output;
  return `${output.slice(0, maxChars)}\n…（输出过长已截断：完整 ${output.length} 字符，已截断到 ${maxChars} 字符；请用 limit / cursor 等参数缩小结果范围）`;
}

/**
 * 把服务端错误映射成可读的中文说明（含处理建议），不包含任何 Key。
 * @param {number} status
 * @param {unknown} payload
 * @param {{ scope: string, scopeLabel: string, pluginLabel: string, keyManageHint: string, expectedKeyPrefix: string, otherPluginLabel: string, endpoint?: any, retryNote?: string }} context
 */
export function describeApiError(status, payload, context) {
  const code = isRecord(payload) && typeof payload.code === 'string' ? payload.code : '';
  const serverMessage = isRecord(payload) && typeof payload.message === 'string' ? payload.message : '';
  const requestIdRaw = isRecord(payload) ? payload.requestId : undefined;
  const requestId =
    typeof requestIdRaw === 'string' || typeof requestIdRaw === 'number' ? String(requestIdRaw) : '';
  const details = isRecord(payload) ? payload.details : undefined;
  const endpoint = context.endpoint;
  const endpointHint = endpoint
    ? `（${endpoint.group_name} / ${endpoint.subgroup_name} → ${endpoint.name}）`
    : '';
  const manage = context.keyManageHint;

  let hint = '';
  switch (code) {
    case 'API_KEY_INVALID':
      hint = `API Key 无效（格式错误或不存在）。请检查账号里的 API Key 是否完整复制，或到${manage}重新生成后更新这个账号。`;
      break;
    case 'API_KEY_REVOKED':
      hint = `API Key 已被撤销（立即失效）。请到${manage}重新生成 Key 并更新这个账号。`;
      break;
    case 'API_KEY_EXPIRED':
      hint = `API Key 已过期。请到${manage}重新生成 Key 并更新这个账号。`;
      break;
    case 'API_KEY_OWNER_INACTIVE':
      hint = `API Key 所属账号已停用、被禁用或不存在，Key 随之失效。请检查${context.scopeLabel}上的账号状态，或用有效账号重新生成 Key。`;
      break;
    case 'API_KEY_ENDPOINT_NOT_ALLOWED':
      hint =
        `当前 API Key 未勾选该端点${endpointHint}。API Key 的权限由创建时勾选的端点白名单决定：请到${manage}重新生成 Key，` +
        `并勾选「${endpoint ? endpoint.group_name : '对应大类'} / ${endpoint ? endpoint.subgroup_name : '对应小类'}」下的这个端点（原 Key 不能修改白名单，只能撤销后新建）。`;
      break;
    case 'API_KEY_SCOPE_MISMATCH':
      hint =
        `用错了 Key 或插件：本插件是 ${context.pluginLabel}，只能用 ${context.expectedKeyPrefix}… 开头的 API Key。` +
        `请到${manage}创建对应 API Key，或改用 ${context.otherPluginLabel} 插件。`;
      break;
    case 'API_KEY_REAUTH_UNSUPPORTED':
      hint = '该运营操作需要二次认证（reauth），不支持通过 API Key 调用；请到运营台人工操作。';
      break;
    case 'FORBIDDEN':
      hint = `权限不足：创建该 Key 的账号当前角色${
        context.scope === 'portal' ? '（或在该组织中的成员角色）' : ''
      }不允许执行此操作。${
        context.scope === 'portal'
          ? 'portal Key 按创建者当前的组织成员身份与角色实时鉴权；'
          : ''
      }请确认账号角色，或换用有权限的账号。`;
      break;
    case 'ORG_NOT_FOUND':
      hint =
        '组织不存在，或创建该 Key 的用户已不是该组织成员（portal Key 按创建者当前的组织成员身份实时鉴权，被移除后立即失效）。请确认 orgId 与成员身份。';
      break;
    case 'EMAIL_NOT_VERIFIED':
      hint = '创建该 Key 的用户邮箱尚未验证；请先在门户完成邮箱验证。';
      break;
    case 'IP_NOT_ALLOWED':
      hint = '当前出口 IP 不在该运营账号的 IP 白名单（allowedIps）内；请到运营台检查账号的 IP 白名单设置。';
      break;
    case 'RATE_LIMITED':
      hint = `请求过于频繁：每个 API Key 限流 600 次/分钟。${context.retryNote ?? '请稍等片刻再重试。'}`;
      break;
    case 'IDEMPOTENCY_KEY_REQUIRED':
      hint = '该写操作需要 Idempotency-Key 请求头；call_endpoint 会自动生成，请重试。';
      break;
    case 'IDEMPOTENCY_KEY_INVALID':
      hint = 'Idempotency-Key 无效（为空或超过 200 字符）；请检查 idempotency_key 参数。';
      break;
    case 'IDEMPOTENCY_CONFLICT':
      hint = '同一 Idempotency-Key 已用于不同的请求内容；请换一个新的 idempotency_key 再试。';
      break;
    case 'IDEMPOTENCY_IN_PROGRESS':
      hint = '同一 Idempotency-Key 的请求仍在处理中；请稍后用同一个 key 重试（会返回同一结果）。';
      break;
    case 'IDEMPOTENCY_RESULT_NOT_REPLAYABLE':
      hint = '同一 Idempotency-Key 的结果不可重放（例如创建 API Key）；请换一个新的 idempotency_key。';
      break;
    default:
      break;
  }
  if (hint === '') {
    if (status === 400) hint = '请求参数不合法，请按服务端说明修改。';
    else if (status === 401) {
      hint = `认证失败：请检查账号里的 ${context.expectedKeyPrefix}… API Key${
        context.scope === 'ops' ? '，以及该运营账号是否处于启用状态' : '，以及 Key 是否被撤销或过期'
      }。`;
    } else if (status === 403) {
      hint = '没有权限执行该操作（可能是 Key 未勾选该端点，或创建者角色 / 组织成员身份不足）。';
    } else if (status === 404) {
      hint = '资源或接口不存在：请检查路径参数（ID 是否正确）与端点路径。';
    } else if (status === 409) {
      hint = '请求与当前资源状态冲突（例如重复创建或幂等冲突）；请按服务端说明处理。';
    } else if (status === 429) {
      hint = '请求过于频繁（被限流）；请稍后重试。';
    } else if (status >= 500) {
      hint = '服务端内部错误（5xx），可稍后重试一次；持续失败请联系平台管理员。';
    }
  }
  const parts = [`请求失败（HTTP ${status}${code ? `，${code}` : ''}）：${hint || '请查看服务端说明。'}`];
  if (serverMessage !== '') parts.push(`服务端说明：${truncateText(serverMessage, 500)}`);
  if (details !== undefined) parts.push(`详情：${truncateText(JSON.stringify(details), 500)}`);
  if (requestId !== '') parts.push(`requestId：${requestId}`);
  return parts.join('\n');
}
