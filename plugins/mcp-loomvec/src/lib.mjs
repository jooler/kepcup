/**
 * LoomVec 连接插件：共用常量、错误类型、URL / 路径校验、错误映射与输出瘦身。
 *
 * 这里不记录、不拼接 API Key：所有对外消息都会经过 redactSecrets，确保 Key 不明文回显。
 */

/** 单次工具调用里请求 LoomVec 的默认超时（宿主工具调用上限约 60s）。 */
export const DEFAULT_TIMEOUT_MS = 45_000;
/** 预签名直传 PUT 的超时（大文件上传给更多时间，仍低于宿主上限）。 */
export const UPLOAD_TIMEOUT_MS = 55_000;
/** 与 LoomVec 默认上传上限一致：单文件不超过 200MB。 */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

/** 与 LoomVec 服务端一致的后缀 → MIME 映射（预签名写入要求 PUT 的 Content-Type 与签名一致）。 */
export const EXT_TO_MIME = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/x-wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
};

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

/** 剪成去掉首尾空白的字符串（undefined / null → ''）。 */
export function text(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  return String(value).trim();
}

/** 是否为普通对象（不是数组 / null）。 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 保留原始空白（正文 / 文件内容用，不做 trim）。 */
export function rawText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  return String(value);
}

/** API Key 脱敏：lv_ 开头保留前缀 + 末 4 位；短值全部打码。 */
export function maskApiKey(key) {
  const value = text(key);
  if (value === '') return '（未配置）';
  if (value.startsWith('lv_')) {
    const rest = value.slice(3);
    if (rest.length <= 4) return 'lv_****';
    return `lv_****${rest.slice(-4)}`;
  }
  if (value.length <= 4) return '****';
  if (value.length <= 8) return `${value.slice(0, 2)}****${value.slice(-2)}`;
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

/**
 * 把文本里出现的敏感值替换成 [REDACTED]（含 URL 编码形态）。
 * @param {string} message
 * @param {readonly string[]} secrets
 */
export function redactSecrets(message, secrets) {
  let output = String(message ?? '');
  for (const secret of secrets) {
    const value = text(secret);
    if (value.length < 4) continue;
    output = output.split(value).join('[REDACTED]');
    const encoded = encodeURIComponent(value);
    if (encoded !== value) output = output.split(encoded).join('[REDACTED]');
  }
  return output;
}

/**
 * 归一化服务地址：只接受 http / https，去尾斜杠，容错用户粘贴了 /api/v1 后缀；
 * 拒绝带账号密码的 URL。返回 origin + 可选子路径（不带尾斜杠）。
 * @param {string} raw
 */
export function normalizeBaseUrl(raw) {
  const value = text(raw);
  if (value === '') {
    throw new ToolError(
      'NOT_CONFIGURED',
      '这个连接条目还没有填写服务地址。请让用户打开「扩展中心 → 已安装 → LoomVec 连接 → 管理」编辑该条目，填写 LoomVec 的访问地址（如 http://localhost:38080 或 https://kb.example.com）后再试。',
    );
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    const shown = value.length > 120 ? `${value.slice(0, 120)}…` : value;
    throw new ToolError(
      'BASE_URL_INVALID',
      `服务地址「${shown}」不是有效的网址。请填写 http:// 或 https:// 开头的 LoomVec 访问地址，例如 https://kb.example.com。`,
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolError(
      'BASE_URL_INVALID',
      `服务地址只支持 http:// 或 https://（当前是 ${url.protocol}）。请填写 LoomVec 的访问地址，例如 https://kb.example.com。`,
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolError(
      'BASE_URL_INVALID',
      '服务地址里不要包含用户名或密码；请只填写 LoomVec 的访问地址（如 https://kb.example.com），凭据填在 API Key 字段。',
    );
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  // 容错：用户粘贴了 /api/v1 或 /api/v1/xxx 的后缀，只保留前面的部署前缀。
  const match = pathname.match(/\/api\/v1(?=\/|$)/i);
  if (match !== null && match.index !== undefined) {
    pathname = pathname.slice(0, match.index).replace(/\/+$/, '');
  }
  return `${url.origin}${pathname}`;
}

/** 取服务地址的 host（用于未填备注时在工具描述里标识连接）。 */
export function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

// --- 参数读取 ---------------------------------------------------------------------

export function requireStringArg(args, key, label) {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolError('INVALID_ARGS', `缺少必填参数 ${key}（${label}），应为非空字符串。`);
  }
  return value.trim();
}

/** 内容类参数：保留原始空白，只要求非空字符串。 */
export function requireContentArg(args, key, label) {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ToolError('INVALID_ARGS', `缺少必填参数 ${key}（${label}），应为非空字符串。`);
  }
  return value;
}

export function optionalStringArg(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是字符串。`);
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function optionalIntArg(args, key, label, { min, max, fallback } = {}) {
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

export function optionalBoolArg(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是 true / false。`);
  }
  return value;
}

export function requireBoolArg(args, key, label) {
  const value = optionalBoolArg(args, key, label);
  if (value === undefined) {
    throw new ToolError('INVALID_ARGS', `缺少必填参数 ${key}（${label}），应为 true / false。`);
  }
  return value;
}

export function optionalEnumArg(args, key, label, values) {
  const value = optionalStringArg(args, key, label);
  if (value === undefined) return undefined;
  if (!values.includes(value)) {
    throw new ToolError(
      'INVALID_ARGS',
      `参数 ${key}（${label}）只能是以下值之一：${values.join(' / ')}。`,
    );
  }
  return value;
}

export function requireEnumArg(args, key, label, values) {
  const value = optionalEnumArg(args, key, label, values);
  if (value === undefined) {
    throw new ToolError(
      'INVALID_ARGS',
      `缺少必填参数 ${key}（${label}），可选值：${values.join(' / ')}。`,
    );
  }
  return value;
}

export function optionalStringArrayArg(args, key, label, { minItems = 0, maxItems = 200 } = {}) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是字符串数组。`);
  }
  if (value.length < minItems) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）至少需要 ${minItems} 项。`);
  }
  if (value.length > maxItems) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）最多 ${maxItems} 项。`);
  }
  return value.map((item) => item.trim());
}

export function requireStringArrayArg(args, key, label, options = {}) {
  const value = optionalStringArrayArg(args, key, label, { minItems: 1, ...options });
  if (value === undefined) {
    throw new ToolError('INVALID_ARGS', `缺少必填参数 ${key}（${label}），应为非空字符串数组。`);
  }
  return value;
}

export function optionalPlainObjectArg(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是 JSON 对象。`);
  }
  return value;
}

/**
 * 路径 / query 里使用的 ID：要求是普通标识（uuid、slug 等），拒绝空白、斜杠、点段与控制字符，
 * 避免把用户输入拼进 URL 路径时越界。
 */
export function requireIdArg(args, key, label) {
  const value = requireStringArg(args, key, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) || value.includes('..')) {
    throw new ToolError(
      'INVALID_ARGS',
      `参数 ${key}（${label}）「${value.slice(0, 60)}」不是合法的标识（应为字母数字、短横线、下划线或 uuid）。`,
    );
  }
  return value;
}

/** 把 ID 编成安全的单个路径段。 */
export function seg(id) {
  return encodeURIComponent(id);
}

export function pickDefined(object) {
  const output = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}

// --- 通用接口路径守卫 ----------------------------------------------------------------

/** 通用工具不允许访问的路径前缀（按段匹配，大小写不敏感）。 */
export const DENIED_PATH_PREFIXES = [
  '/api/v1/admin',
  '/api/v1/ops',
  '/api/v1/api-keys',
  '/api/v1/auth',
  '/api/v1/oauth',
];

// eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
const PATH_WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
const ENCODED_SLASH = /%(2f|5c)/i;
const MAX_DECODE_ROUNDS = 8;
// S6：全角句点 / 表意句点 / 半角表意句点（NFKC 归一后可能变成 '.' 或 '.'-like）。
const UNICODE_DOT_CHARS = /[\uFF0E\u3002\uFF61]/;
const SSE_MESSAGES_ENDPOINT = /^\/api\/v1\/agent\/sessions\/[^/]+\/messages\/?$/;
const SESSION_ATTACHMENTS_ENDPOINT = /^\/api\/v1\/agent\/sessions\/[^/]+\/attachments\/?$/;

/**
 * 校验路径的某一层解码形态：拒绝空白 / 控制字符 / 反斜杠 / 分号矩阵参数 / `//` /
 * 点段（`.`、`..`，含编码解码后形态），以及 ? / #。
 * @param {string} form
 */
function assertSafePathForm(form) {
  if (
    PATH_WHITESPACE_OR_CONTROL.test(form) ||
    form.includes('\\') ||
    form.includes(';') ||
    form.includes('?') ||
    form.includes('#')
  ) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      'path 不能包含 ..、.、//、反斜杠、分号、?、#、空白或控制字符。',
    );
  }
  if (UNICODE_DOT_CHARS.test(form)) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      'path 不能包含全角 / 表意句点字符（．。｡）。',
    );
  }
  if (form.includes('//')) {
    throw new ToolError('PATH_NOT_ALLOWED', 'path 不能包含 ..、.、//、反斜杠、空白或控制字符。');
  }
  // S6：每层解码形态先做 NFKC 归一，再判点段（兼容归一后会变成点段的字符）。
  let nfkc;
  try {
    nfkc = form.normalize('NFKC');
  } catch {
    nfkc = form;
  }
  if (
    form.includes('..') ||
    /(^|\/)\.(\/|$)/.test(form) ||
    nfkc.includes('..') ||
    /(^|\/)\.(\/|$)/.test(nfkc)
  ) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      'path 不能包含 . 或 .. 路径段（含全角字符、百分号编码 / 多次编码形态）。',
    );
  }
}

/**
 * S4：SSE 流式接口（POST messages）与 multipart 会话附件接口显式拒绝。
 * 对原始形态与每层解码形态都要判定，并容忍尾斜杠，避免尾斜杠 / 百分号编码段绕过。
 * @param {string} pathForm
 * @param {string} method
 */
function assertNoUnsupportedEndpoint(pathForm, method) {
  const lower = pathForm.toLowerCase();
  if (method.toUpperCase() === 'POST' && SSE_MESSAGES_ENDPOINT.test(lower)) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      'POST /api/v1/agent/sessions/{session_id}/messages 是 SSE 流式接口，本插件不支持流式响应；请直接在 LoomVec 网页端使用该功能。',
    );
  }
  if (SESSION_ATTACHMENTS_ENDPOINT.test(lower)) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      '会话附件接口 /api/v1/agent/sessions/{session_id}/attachments（multipart 上传）本插件不支持；本地文件入库请用 upload_local_file_asset，网页端会话附件请直接在 LoomVec 网页端使用。',
    );
  }
}

/**
 * 校验 /api/v1/ 前缀与屏蔽前缀（按 lowercase 路径匹配，精确到段边界）。
 * 对原始形态、各层解码形态与 URL 归一化后的路径都要各做一遍，避免校验串与
 * 服务端实际解码 / 路由到的路径不一致。
 * @param {string} pathname
 */
function assertAllowedApiPath(pathname) {
  const lower = pathname.toLowerCase();
  if (!lower.startsWith('/api/v1/')) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      '通用工具只能访问 /api/v1/ 下的用户态接口（例如 /api/v1/spaces、/api/v1/assets/{id}）。',
    );
  }
  for (const prefix of DENIED_PATH_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      throw new ToolError(
        'PATH_NOT_ALLOWED',
        `不允许访问 ${prefix} 路径：管理域（admin / ops）与 API Key / 登录授权相关接口不对插件开放。`,
      );
    }
  }
}

/**
 * 归一化并校验通用工具传入的接口路径：只允许 /api/v1/ 下、禁止穿越与点段（含 . /
 * %2e / %252e 等编码形态）、禁止管理域与账号密钥相关路径；SSE 流式接口（POST agent
 * messages）明确拒绝。返回值是归一化后的路径，调用方必须用它发请求，避免校验与请求
 * 使用不同字符串（`new URL` 会把 ./ 和 %2e 归一化掉）。
 * @param {unknown} raw
 * @param {string} [method]
 */
export function normalizeUserApiPath(raw, method = 'GET') {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolError(
      'INVALID_ARGS',
      '缺少必填参数 path（LoomVec 接口路径，如 /api/v1/spaces）。',
    );
  }
  let pathname = raw.trim();
  if (pathname.includes('?') || pathname.includes('#')) {
    throw new ToolError(
      'INVALID_ARGS',
      'path 不要包含 ? 或 #：查询参数请放在 query 参数里，路径只写到资源地址（如 /api/v1/assets）。',
    );
  }
  // 容错：用户直接粘贴了完整 URL 时只取路径。
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      throw new ToolError('INVALID_ARGS', 'path 不是合法的 URL / 接口路径。');
    }
  }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;

  // 逐层百分号解码，并对每一层都做同样的校验：覆盖 %2e / %252e / %25252e 等多次编码。
  // 编码斜杠（%2f / %5c）会让「校验的路径」与「服务端解码后的路径」产生分歧，直接拒绝。
  let current = pathname;
  const forms = [current];
  let stable = false;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    if (ENCODED_SLASH.test(current)) {
      throw new ToolError('PATH_NOT_ALLOWED', 'path 不能包含编码后的斜杠（%2f / %5c）。');
    }
    assertSafePathForm(current);
    assertAllowedApiPath(current);
    assertNoUnsupportedEndpoint(current, method);
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      throw new ToolError('INVALID_ARGS', 'path 包含无法解析的百分号编码。');
    }
    if (next === current) {
      stable = true;
      break;
    }
    current = next;
    forms.push(current);
  }
  if (!stable) {
    throw new ToolError('PATH_NOT_ALLOWED', 'path 的百分号编码层数过多，已拒绝。');
  }
  // 上面循环里已经校验过 forms 的每一层；这里对最终解码形态再做一次防御性检查。
  assertSafePathForm(current);
  assertAllowedApiPath(current);
  assertNoUnsupportedEndpoint(current, method);

  // 用与请求拼接（new URL）一致的归一化方式得到最终路径：./、../ 等点段不会被偷偷消掉，
  // 因为前面已直接拒绝；这里再做一次归一化并复核，确保返回的串就是实际请求的串。
  let normalized;
  try {
    const parsed = new URL(pathname, 'http://placeholder.invalid');
    if (parsed.origin !== 'http://placeholder.invalid' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error('unexpected url parts');
    }
    normalized = parsed.pathname;
  } catch {
    throw new ToolError('INVALID_ARGS', 'path 不是合法的接口路径。');
  }
  assertSafePathForm(normalized);
  assertAllowedApiPath(normalized);
  assertNoUnsupportedEndpoint(normalized, method);
  return normalized;
}

// --- LoomVec 错误映射 ----------------------------------------------------------------

function codePart(code) {
  return code === '' ? '' : `，${code}`;
}

function joinDetailText(upstream, details) {
  const parts = [];
  if (upstream !== '') parts.push(upstream);
  if (isRecord(details)) {
    if (Array.isArray(details.errors) && details.errors.length > 0) {
      const fields = details.errors
        .slice(0, 8)
        .map((item) => {
          if (!isRecord(item)) return String(item);
          const loc = Array.isArray(item.loc) ? item.loc.join('.') : '';
          const msg = typeof item.msg === 'string' ? item.msg : JSON.stringify(item);
          return loc === '' ? msg : `${loc}: ${msg}`;
        })
        .join('; ');
      if (fields !== '') parts.push(`校验错误：${fields}`);
    }
    const extras = [];
    for (const key of ['required_scope', 'required_role', 'reason', 'upstream', 'resource', 'id', 'allowed']) {
      if (details[key] !== undefined && details[key] !== null) {
        const value = Array.isArray(details[key]) ? details[key].join(', ') : String(details[key]);
        extras.push(`${key}=${value.slice(0, 160)}`);
      }
    }
    if (extras.length > 0) parts.push(`详情：${extras.join('，')}`);
  }
  return parts.join('。');
}

/**
 * 把 LoomVec 的 HTTP 错误响应（{code, message, details}）转成带可执行指引的中文消息。
 * @param {number} status
 * @param {unknown} payload
 * @param {string} rawText
 * @returns {{ code: string, message: string }}
 */
export function describeLoomvecError(status, payload, rawText = '') {
  const record = isRecord(payload) ? payload : null;
  const code = record !== null && typeof record.code === 'string' ? record.code : '';
  const message = record !== null && typeof record.message === 'string' ? record.message : '';
  const details = record !== null ? record.details : undefined;
  const detail = joinDetailText(message, details);

  switch (status) {
    case 401:
      return {
        code: 'LOOMVEC_UNAUTHORIZED',
        message:
          `LoomVec 认证失败（HTTP 401${codePart(code)}）：${detail || '未认证或凭证已失效'}。` +
          '请让用户到 LoomVec 用户中心 → API Key 确认该 Key 仍然有效（未过期、未吊销），必要时重新创建后更新「扩展中心 → 已安装 → LoomVec 连接 → 管理」里这个条目的 API Key。',
      };
    case 403: {
      const requiredScope = isRecord(details) && typeof details.required_scope === 'string' ? details.required_scope : '';
      const scopeHint =
        requiredScope === ''
          ? ''
          : `本次操作需要「${requiredScope === 'write' ? '写入' : requiredScope === 'read' ? '读取' : requiredScope}」权限（required_scope=${requiredScope}）。`;
      return {
        code: 'LOOMVEC_FORBIDDEN',
        message:
          `LoomVec 拒绝访问（HTTP 403${codePart(code)}）：${detail || '当前 API Key 或账号无权执行该操作'}。` +
          `${scopeHint}请确认 API Key 同时勾选了「读取」(read) 与「写入」(write) 权限，并且绑定用户在目标空间里具有足够角色（owner / editor / viewer）。`,
      };
    }
    case 404:
      return {
        code: 'LOOMVEC_NOT_FOUND',
        message:
          `LoomVec 未找到资源（HTTP 404${codePart(code)}）：${detail || '资源不存在'}。` +
          '请确认 ID 是否正确，以及当前账号是否有权访问该空间 / 资源。',
      };
    case 409:
      return {
        code: 'LOOMVEC_CONFLICT',
        message: `LoomVec 资源状态冲突（HTTP 409${codePart(code)}）：${detail || '资源状态冲突'}。请刷新状态后重试。`,
      };
    case 422:
      return {
        code: 'LOOMVEC_VALIDATION',
        message:
          `LoomVec 参数校验失败（HTTP 422${codePart(code)}）：${detail || '请求参数不合法'}。` +
          '请按提示修正参数后重试。',
      };
    case 429:
      return {
        code: 'LOOMVEC_RATE_LIMITED',
        message:
          `触发 LoomVec 限流（HTTP 429${codePart(code)}）：${detail || '请求过于频繁'}。` +
          'LoomVec 按 API Key（默认每分钟 600 次）与全局（默认每分钟 300 次）做 60 秒固定窗口限流且不返回 Retry-After；请等待约 1 分钟后再试，不要连续重试。',
      };
    case 502:
    case 503:
    case 504:
      return {
        code: 'LOOMVEC_UPSTREAM',
        message: `LoomVec 上游依赖不可用（HTTP ${status}${codePart(code)}）：${detail || '依赖服务不可用'}。请稍后重试；持续失败请联系 LoomVec 管理员。`,
      };
    case 500:
      return {
        code: 'LOOMVEC_SERVER',
        message: `LoomVec 服务内部错误（HTTP 500${codePart(code)}）：${detail || '服务内部错误'}。请稍后重试；持续失败请联系 LoomVec 管理员。`,
      };
    default: {
      const fallback = detail !== '' ? detail : rawText.trim().slice(0, 200);
      return {
        code: 'LOOMVEC_HTTP_ERROR',
        message: `LoomVec 接口返回 HTTP ${status}${codePart(code)}：${fallback || '未知错误'}。`,
      };
    }
  }
}

// --- 输出瘦身 ------------------------------------------------------------------------

/**
 * 递归限制输出体积：超长字符串截断、超长数组裁剪、过深嵌套折叠。
 * 返回 { value, truncated, paths }，由调用方决定是否补 _truncated 提示。
 * @param {unknown} input
 * @param {{ maxString?: number, maxItems?: number, maxDepth?: number }} [options]
 */
export function slimValue(input, options = {}) {
  const maxString = options.maxString ?? 2000;
  const maxItems = options.maxItems ?? 50;
  const maxDepth = options.maxDepth ?? 8;
  const paths = [];
  const walk = (value, path, depth) => {
    if (typeof value === 'string') {
      if (value.length > maxString) {
        paths.push(path);
        return `${value.slice(0, maxString)}…(已截断，共 ${value.length} 字符)`;
      }
      return value;
    }
    if (Array.isArray(value)) {
      if (depth >= maxDepth) {
        paths.push(path);
        return `[数组，共 ${value.length} 项，因嵌套过深已省略]`;
      }
      let items = value;
      if (items.length > maxItems) {
        paths.push(`${path}(仅前 ${maxItems}/${value.length} 项)`);
        items = items.slice(0, maxItems);
      }
      return items.map((item, index) => walk(item, `${path}[${index}]`, depth + 1));
    }
    if (isRecord(value)) {
      if (depth >= maxDepth) {
        paths.push(path);
        return '[对象，因嵌套过深已省略]';
      }
      const output = {};
      for (const [key, item] of Object.entries(value)) {
        output[key] = walk(item, path === '' ? key : `${path}.${key}`, depth + 1);
      }
      return output;
    }
    return value;
  };
  const value = walk(input, '', 0);
  return { value, truncated: paths.length > 0, paths: paths.slice(0, 12) };
}

/**
 * 把工具结果序列化成紧凑 JSON；超长内容自动截断并补 _truncated 说明。
 * @param {Record<string, unknown>} payload
 * @param {{ maxString?: number, maxItems?: number, maxDepth?: number }} [options]
 */
export function jsonResult(payload, options = {}) {
  const { value, truncated, paths } = slimValue(payload, options);
  if (truncated && isRecord(value)) {
    value._truncated = {
      paths,
      note: '部分字段过长或对象过多已截断；可用更具体的参数（limit / offset / cursor / q）缩小范围，或用通用接口工具读取原接口。',
    };
  }
  return JSON.stringify(value);
}

/** 截断普通文本（非 JSON 响应）。 */
export function truncateText(value, maxChars) {
  const raw = String(value ?? '');
  if (raw.length <= maxChars) return { text: raw, truncated: false };
  return { text: `${raw.slice(0, maxChars)}…(已截断，共 ${raw.length} 字符)`, truncated: true };
}
