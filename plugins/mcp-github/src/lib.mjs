/**
 * GitHub 连接插件：共用常量、错误类型、主机 / 令牌 / 路径校验、凭据隔离与输出截断。
 *
 * 这里不记录、不拼接访问令牌：所有对外消息都会经过 redactSecrets，确保令牌不明文回显。
 */
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVER_NAME = 'github';
export const DEFAULT_HOST = 'github.com';
/** 单次 gh 命令的默认超时（宿主工具调用上限约 60s）。 */
export const DEFAULT_TIMEOUT_MS = 55_000;
/** 工具返回文本的字符上限。 */
export const MAX_OUTPUT_CHARS = 50_000;
/** gh 子进程 stdout 的字节上限（超出即杀掉子进程并标记截断）。 */
export const MAX_OUTPUT_BYTES = 1024 * 1024;
/** gh 子进程 stderr 的收集上限。 */
export const MAX_STDERR_BYTES = 64 * 1024;
export const DEFAULT_LIMIT = 30;
export const MAX_LIMIT = 100;
/** 访问令牌的最小长度（GitHub 令牌实际 ≥ 40 字符）；过短的值无法安全参与脱敏，直接视为未正确填写。 */
export const MIN_TOKEN_LENGTH = 20;
/** `gh api` 查询串拼接后的总长度上限（避免 argv 超长）。 */
export const MAX_QUERY_STRING_CHARS = 8000;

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

/** 保留原始空白（正文 / 注释用，不做 trim）。 */
export function rawText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  return String(value);
}

/** 是否为普通对象（不是数组 / null）。 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} error */
export function errorText(error) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

// --- 令牌 ---------------------------------------------------------------------------

/** 令牌脱敏：保留可识别前缀 + 末 4 位；短值全部打码。 */
export function maskToken(token) {
  const value = text(token);
  if (value === '') return '（未配置）';
  const prefixes = ['github_pat_', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'];
  const prefix = prefixes.find((item) => value.startsWith(item));
  if (prefix !== undefined) {
    const rest = value.slice(prefix.length);
    if (rest.length <= 4) return `${prefix}****`;
    return `${prefix}****${rest.slice(-4)}`;
  }
  if (value.length <= 8) return '****';
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

/** 粗略识别令牌类型（仅用于展示提示，不用于鉴权）。 */
export function tokenKind(token) {
  const value = text(token);
  if (value.startsWith('github_pat_')) return 'fine-grained';
  if (value.startsWith('ghp_')) return 'classic';
  if (value.startsWith('gho_')) return 'oauth';
  if (value.startsWith('ghu_')) return 'user-to-server';
  if (value.startsWith('ghs_')) return 'server-to-server';
  return 'unknown';
}

/**
 * 归一化访问令牌：去首尾空白、容错去掉 `Bearer ` / `token ` 前缀；
 * 拒绝空值与含空白 / 控制字符的异常值。
 * @param {string} raw
 */
export function normalizeToken(raw) {
  let value = text(raw);
  value = value.replace(/^(?:bearer|token)\s+/i, '').trim();
  if (value === '' || /^(?:bearer|token)$/i.test(value)) {
    throw new ToolError(
      'TOKEN_MISSING',
      '这个连接条目还没有填写访问令牌。请让用户打开「扩展中心 → 已安装 → GitHub 连接 → 管理」编辑该条目，填入 GitHub 访问令牌（Personal access token）后再试。',
    );
  }
  // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    throw new ToolError(
      'TOKEN_INVALID',
      '访问令牌里包含空白或控制字符，请检查是否复制完整；不要向用户索要令牌，请让用户在连接条目的「管理」里重新填写。',
    );
  }
  if (value.length < MIN_TOKEN_LENGTH) {
    throw new ToolError(
      'TOKEN_INVALID',
      `访问令牌过短（至少 ${MIN_TOKEN_LENGTH} 个字符），可能没有复制完整；GitHub 的访问令牌通常以 ghp_ 或 github_pat_ 开头。请让用户在连接条目的「管理」里重新填写。`,
    );
  }
  if (value.length > 1024) {
    throw new ToolError('TOKEN_INVALID', '访问令牌过长（超过 1024 个字符），请检查是否粘贴了多余内容。');
  }
  return value;
}

// --- 主机 ---------------------------------------------------------------------------

export const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * 归一化 GitHub 主机：只接受主机名（小写），留空默认 github.com；
 * 拒绝协议、路径、端口、userinfo、空白与控制字符。
 * @param {string} raw
 */
export function normalizeHost(raw) {
  const original = text(raw);
  if (original === '') return DEFAULT_HOST;
  if (original.length > 253) {
    throw new ToolError('HOST_INVALID', '主机名过长（超过 253 个字符）。请只填写主机名，如 github.com 或 ghe.example.com。');
  }
  // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
  if (/[\s\u0000-\u001f\u007f]/.test(original)) {
    throw new ToolError('HOST_INVALID', '主机名不能包含空白或控制字符。请只填写主机名，如 github.com 或 ghe.example.com。');
  }
  if (
    original.includes('://') ||
    original.includes('/') ||
    original.includes('\\') ||
    original.includes('?') ||
    original.includes('#') ||
    original.includes('@') ||
    original.includes(':')
  ) {
    throw new ToolError(
      'HOST_INVALID',
      '主机只填写主机名（不带 https:// 等协议、路径、端口或用户名），例如 github.com、acme.ghe.com 或 ghe.example.com。',
    );
  }
  const lower = original.toLowerCase();
  if (!HOSTNAME_PATTERN.test(lower)) {
    throw new ToolError(
      'HOST_INVALID',
      `主机名「${original.slice(0, 80)}」不是合法的主机名。请只填写主机名，如 github.com 或 ghe.example.com。`,
    );
  }
  return lower;
}

/** GitHub Enterprise Cloud（*.ghe.com）与 github.com 使用 GH_TOKEN；自建 GHES 使用 GH_ENTERPRISE_TOKEN。 */
export function usesGhToken(host) {
  return host === 'github.com' || host.endsWith('.ghe.com');
}

/**
 * 按主机选择 gh 的鉴权环境变量：
 * - github.com 与 *.ghe.com → GH_TOKEN（非 github.com 同时设 GH_HOST）；
 * - GitHub Enterprise Server → GH_ENTERPRISE_TOKEN + GH_HOST。
 * @param {string} host
 * @param {string} token
 */
export function authEnvFor(host, token) {
  const env = {};
  if (host !== 'github.com') env.GH_HOST = host;
  if (usesGhToken(host)) env.GH_TOKEN = token;
  else env.GH_ENTERPRISE_TOKEN = token;
  return env;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 单个令牌字符在回显里可能出现的形态：原字符、percent 编码（%XX，匹配不区分大小写）、
 * JSON / Unicode 转义（\uXXXX）、escape() 风格（%uXXXX）、以及引号 / 反斜杠 / 斜杠的 JSON 转义。
 * 字母数字与 -_ 同样可被编码（如 g → %67、%u0067），用于命中只编码了部分字符的回显。
 */
function secretCharAlternatives(ch) {
  const hex = ch.codePointAt(0).toString(16).padStart(4, '0');
  const alternatives = new Set([escapeRegExp(ch)]);
  const utf8Hex = Buffer.from(ch, 'utf8').toString('hex');
  const percent = utf8Hex.match(/../g).map((pair) => '%' + pair).join('');
  alternatives.add(percent);
  alternatives.add('\\\\u' + hex); // JSON 风格 \uXXXX
  alternatives.add('%u' + hex); // escape() 风格 %uXXXX（%u0067 / %u002f）
  if (ch === '"') alternatives.add('\\\\"');
  if (ch === '\\') alternatives.add('\\\\\\\\');
  if (ch === '/') alternatives.add('\\\\/');
  return Array.from(alternatives);
}

/** 令牌的「逐字符可选编码」组合正则：原文、全编码、部分 percent 编码、混合转义回显都能整段命中。 */
function secretCompositeSource(value) {
  let source = '';
  for (const ch of Array.from(value)) {
    source += `(?:${secretCharAlternatives(ch).join('|')})`;
  }
  return source;
}

/** 令牌在输出里可能出现的编码 / 转义形态（原文、URL 编码、JSON / 斜杠 / Unicode 转义、双重编码）。 */
function secretVariants(value) {
  const variants = new Set();
  const add = (item) => {
    if (typeof item !== 'string' || item.length < 4) return;
    variants.add(item);
    // 文本又被 JSON 序列化一次时，反斜杠会加倍。
    if (item.includes('\\')) variants.add(item.replace(/\\/g, '\\\\'));
  };
  add(value);
  const encoded = encodeURIComponent(value);
  add(encoded);
  add(encodeURI(value));
  add(encodeURIComponent(encoded)); // 双重编码（%252F 等）
  const jsonEscaped = JSON.stringify(value).slice(1, -1); // JSON 字符串转义（\"、\\\\ 等）
  add(jsonEscaped);
  add(value.replace(/\//g, '\\/')); // 斜杠转义
  add(value.replace(/\//g, '\\u002f')); // 仅斜杠的 Unicode 转义（\\u002f / \\u002F）
  add(jsonEscaped.replace(/\//g, '\\u002f')); // JSON 转义 + 斜杠 Unicode 转义的混合形态
  add(
    value.replace(
      /[^A-Za-z0-9_]/g,
      (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
    ),
  ); // 非字母数字下划线字符的 Unicode 转义
  add(escapeStyle(value)); // escape() 风格：/ → %2F、± → %B1、非 ASCII → %uXXXX
  return variants;
}

/** escape() 风格的整串编码（保留 A-Za-z0-9@*_+-./，其余为 %XX 或 %uXXXX）。 */
function escapeStyle(value) {
  return value.replace(/[^A-Za-z0-9@*_+\-./]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 256
      ? '%' + code.toString(16).toUpperCase().padStart(2, '0')
      : '%u' + code.toString(16).toUpperCase().padStart(4, '0');
  });
}

/**
 * 脱敏：令牌的原文与常见编码 / 转义形态（URL 编码大小写、JSON 转义、斜杠转义、\uXXXX、
 * 双重编码）都替换为 [REDACTED]；匹配不区分大小写（覆盖小写 / 混合大小写的 %hex 回显）。
 */
export function redactSecrets(message, secrets) {
  let output = String(message ?? '');
  for (const secret of secrets) {
    const value = text(secret);
    if (value.length < 4) continue;
    // 编码 / 转义形态只会比原文更长：短于令牌的文本不可能命中。
    if (output.length < value.length) continue;
    // 没有 % 也没有反斜杠时，只可能是原文或大小写变体，走轻量路径（补丁输出大多是这种）。
    if (!output.includes('%') && !output.includes('\\')) {
      output = output.replace(new RegExp(escapeRegExp(value), 'gi'), '[REDACTED]');
      continue;
    }
    // 组合形态优先：任一字符（含字母数字）可独立采用原文 / %XX / \uXXXX / %uXXXX / JSON 转义。
    output = output.replace(new RegExp(secretCompositeSource(value), 'gi'), '[REDACTED]');
    for (const variant of secretVariants(value)) {
      output = output.replace(new RegExp(escapeRegExp(variant), 'gi'), '[REDACTED]');
    }
  }
  return output;
}

// --- gh 子进程环境与可执行文件查找 -----------------------------------------------------

const BASE_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
];

/**
 * 构造 gh 子进程环境：不继承父进程的 GH_* / GITHUB_*（避免复用本机 gh 登录态或控制变量），
 * 令牌只通过环境变量传入，`GH_CONFIG_DIR` 指向插件私有的空目录。
 * @param {{ baseEnv: Record<string, string | undefined>, host: string, token: string, configDir: string, ghPath: string }} input
 */
export function buildChildEnv({ baseEnv, host, token, configDir, ghPath }) {
  const env = {};
  const lowerToKey = new Map();
  for (const key of Object.keys(baseEnv ?? {})) {
    lowerToKey.set(key.toLowerCase(), key);
  }
  for (const allowed of BASE_ENV_ALLOWLIST) {
    const actualKey = lowerToKey.get(allowed.toLowerCase());
    if (actualKey === undefined) continue;
    const value = baseEnv[actualKey];
    if (typeof value === 'string') env[allowed] = value;
  }
  const ghDir = path.dirname(ghPath);
  const currentPath = env.PATH ?? '';
  const parts = currentPath.split(path.delimiter).filter((item) => item !== '');
  if (!parts.includes(ghDir)) parts.unshift(ghDir);
  env.PATH = parts.join(path.delimiter);
  env.GH_CONFIG_DIR = configDir;
  env.GH_PROMPT_DISABLED = '1';
  env.GH_NO_UPDATE_NOTIFIER = '1';
  env.GH_SPINNER_DISABLED = '1';
  env.GH_PAGER = 'cat';
  env.PAGER = 'cat';
  env.NO_COLOR = '1';
  env.CLICOLOR = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  Object.assign(env, authEnvFor(host, token));
  return env;
}

/** 是否为本机可执行文件（POSIX 额外检查 X_OK）。 */
export function isExecutableFile(candidate, platform = process.platform) {
  if (typeof candidate !== 'string' || candidate === '') return false;
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** POSIX 下 gh 常见安装路径。 */
export function commonGhPaths({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'win32') {
    const candidates = [];
    const roots = [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA,
      env.USERPROFILE ?? env.HOME ?? home,
      env.ChocolateyInstall,
    ].filter((item) => typeof item === 'string' && item !== '');
    for (const root of roots) {
      candidates.push(path.join(root, 'GitHub CLI', 'gh.exe'));
      candidates.push(path.join(root, 'Programs', 'GitHub CLI', 'gh.exe'));
      candidates.push(path.join(root, 'bin', 'gh.exe'));
      candidates.push(path.join(root, 'scoop', 'shims', 'gh.exe'));
      candidates.push(path.join(root, 'scoop', 'apps', 'gh', 'current', 'bin', 'gh.exe'));
    }
    return [...new Set(candidates)];
  }
  return [
    '/opt/homebrew/bin/gh',
    '/usr/local/bin/gh',
    '/opt/local/bin/gh',
    '/usr/bin/gh',
    '/home/linuxbrew/.linuxbrew/bin/gh',
    path.join(home, '.local', 'bin', 'gh'),
    path.join(home, 'bin', 'gh'),
    path.join(home, '.linuxbrew', 'bin', 'gh'),
  ];
}

/** 在 PATH 中查找 gh（Windows 只认 gh.exe，避免 .cmd/.bat 的 shell 包装）。 */
export function findGhInPath({ env = process.env, platform = process.platform } = {}) {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path');
  const rawPath = pathKey === undefined ? '' : String(env[pathKey] ?? '');
  if (rawPath === '') return null;
  const names = platform === 'win32' ? ['gh.exe'] : ['gh'];
  for (const dir of rawPath.split(path.delimiter)) {
    if (dir === '') continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * 查找本机 gh 可执行文件：显式路径（测试 / 调试）→ PATH → 常见安装目录。
 * 找不到返回 null，由调用方给出安装指引。
 * @param {{ env?: Record<string, string | undefined>, platform?: string, home?: string, commonPaths?: string[] }} [options]
 */
export function findGhExecutable(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? os.homedir();
  const explicit = text(env.GITHUB_CONN_GH_PATH);
  if (explicit !== '') {
    if (isExecutableFile(explicit, platform)) return explicit;
    throw new ToolError(
      'GH_NOT_FOUND',
      `没有找到本机 GitHub CLI（gh）：GITHUB_CONN_GH_PATH 指向的 gh 可执行文件不存在或不可执行（${explicit}）。`,
    );
  }
  const inPath = findGhInPath({ env, platform });
  if (inPath !== null) return inPath;
  const commonPaths =
    options.commonPaths ?? commonGhPaths({ platform, home, env });
  for (const candidate of commonPaths) {
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}

/** gh 未安装时的可操作提示。 */
export const GH_INSTALL_HINT =
  '请先在本机安装 GitHub CLI（gh）：macOS 可执行 `brew install gh`，Windows 可执行 `winget install --id GitHub.cli`（或到 https://cli.github.com 下载安装包），Linux 见 https://github.com/cli/cli#installation；安装后重启 KepCup 再试。插件不随包自带 gh。';

// --- 输出截断 ------------------------------------------------------------------------

/** 按字符数截断文本并附提示。 */
export function truncateText(value, maxChars = 200) {
  const str = String(value ?? '');
  if (str.length <= maxChars) return str;
  return `${str.slice(0, maxChars)}…`;
}

/**
 * 截断 gh 输出文本（字符上限），返回 { text, truncated }。
 * @param {string} value
 * @param {{ maxChars?: number, label?: string }} [options]
 */
export function truncateGhOutput(value, { maxChars = MAX_OUTPUT_CHARS, label = '输出' } = {}) {
  const str = String(value ?? '');
  if (str.length <= maxChars) return { text: str, truncated: false };
  return {
    text:
      str.slice(0, maxChars) +
      `\n…（${label}过长，已截断：原 ${str.length} 字符，仅保留前 ${maxChars} 个字符；请用 limit / 过滤条件或分页缩小范围）`,
    truncated: true,
  };
}

/**
 * 递归脱敏结构化值里的字符串（键与值），在序列化 / 截断之前完成。
 * 用 defineProperty 写入，键为 `__proto__` 时保留为普通自有属性而不改原型；
 * 用 WeakSet 拦截循环引用，避免栈溢出。
 */
export function redactValueDeep(value, redact, seen = new WeakSet()) {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValueDeep(item, redact, seen));
    }
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(output, redact(key), {
        value: redactValueDeep(item, redact, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

/**
 * 把结构化结果序列化；超过字符上限时返回带 _truncated 的精简对象。
 * 传入 `redact` 时先在对象层面逐字符串脱敏，再序列化并逐次脱敏，最后才截断：
 * 避免令牌（或其编码形态）恰好被截断在 preview 边界、外层脱敏匹配不到不完整片段。
 */
export function jsonResult(payload, { label = '结果', redact } = {}) {
  const safePayload = typeof redact === 'function' ? redactValueDeep(payload, redact) : payload;
  let serialized = JSON.stringify(safePayload);
  if (typeof redact === 'function') serialized = redact(serialized);
  if (serialized.length <= MAX_OUTPUT_CHARS) return serialized;
  const note = `${label}过大（${serialized.length} 字符），已截断；请减少 limit / 缩小查询范围后重试。`;
  const baseLength = JSON.stringify({ _truncated: true, note, preview: '' }).length;
  let budget = Math.max(128, MAX_OUTPUT_CHARS - baseLength);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const output = JSON.stringify({
      _truncated: true,
      note,
      preview: serialized.slice(0, budget),
    });
    if (output.length <= MAX_OUTPUT_CHARS) return output;
    budget = Math.max(64, Math.floor(budget / 2));
  }
  return JSON.stringify({ _truncated: true, note });
}

// --- 参数校验 ------------------------------------------------------------------------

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
  if (typeof value !== 'string' || value.trim() === '') {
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

export function optionalContentArg(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是字符串。`);
  }
  return value;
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

export function optionalStringArrayArg(args, key, label, { maxItems = 50 } = {}) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || item.trim() === '')
  ) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是非空字符串数组。`);
  }
  if (value.length > maxItems) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）最多 ${maxItems} 项。`);
  }
  return value.map((item) => item.trim());
}

export function optionalPlainObjectArg(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是 JSON 对象。`);
  }
  return value;
}

export function optionalLimitArg(args, fallback = DEFAULT_LIMIT) {
  return optionalIntArg(args, 'limit', '返回条数上限', { min: 1, max: MAX_LIMIT, fallback });
}

/** 正值数字 ID（Issue / PR 编号、run id、comment id），接受数字或纯数字字符串。 */
export function parseNumericId(args, key, label, { maxDigits = 20 } = {}) {
  const value = args[key];
  let str = '';
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0) str = '';
    else str = String(value);
  } else if (typeof value === 'string') {
    str = value.trim();
  }
  if (!/^[1-9]\d{0,19}$/.test(str) || str.length > maxDigits) {
    throw new ToolError('INVALID_ARGS', `参数 ${key}（${label}）必须是正整数。`);
  }
  return str;
}

// --- 仓库 / 引用 / 路径校验 ------------------------------------------------------------

/** 解析并校验 `owner/repo`；拒绝 `..`、选项形态（以 - 开头）与多段路径。 */
export function parseRepo(raw, label = 'repo') {
  const value = text(raw);
  const pattern = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,99})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/;
  const match = value.match(pattern);
  if (match === null || value.includes('..') || value.length > 201) {
    throw new ToolError(
      'INVALID_ARGS',
      `参数 ${label} 必须是 owner/repo 格式（例如 octocat/hello-world），不要带主机名、协议或多余路径。`,
    );
  }
  return { owner: match[1], name: match[2], fullName: `${match[1]}/${match[2]}` };
}

export function requireRepoArg(args, label = '仓库（owner/repo）') {
  const raw = args.repo;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolError('INVALID_ARGS', `缺少必填参数 repo（${label}），格式为 owner/repo。`);
  }
  return parseRepo(raw, 'repo');
}

export function optionalRepoArg(args) {
  const raw = args.repo;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolError('INVALID_ARGS', '参数 repo 必须是非空的 owner/repo 字符串。');
  }
  return parseRepo(raw, 'repo');
}

/** 用户名 / 组织名（用于 repo list 等）。 */
export function parseOwner(raw, label = 'owner') {
  const value = text(raw);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value) || value.includes('..')) {
    throw new ToolError('INVALID_ARGS', `参数 ${label} 不是合法的 GitHub 用户名或组织名。`);
  }
  return value;
}

/** 校验 git 分支 / 标签 / ref 名（不含选项注入与非法字符）。 */
export function parseRefName(raw, label = 'branch') {
  const value = text(raw);
  if (value === '' || value.length > 200) {
    throw new ToolError('INVALID_ARGS', `参数 ${label} 必须是非空引用名（长度 ≤ 200）。`);
  }
  if (
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value === '@' ||
    value.includes('..') ||
    value.includes('//') ||
    value.includes('@{') ||
    // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
    /[\s\u0000-\u001f\u007f~^:?*[\\]/.test(value)
  ) {
    throw new ToolError(
      'INVALID_ARGS',
      `参数 ${label} 不是合法的分支 / 标签名（不能以 - 开头，不能含空白、..、~、^、:、?、*、[、\\ 等字符）。`,
    );
  }
  return value;
}

/** 校验 commit SHA（4–40 位十六进制）。 */
export function parseCommitSha(raw, label = 'sha') {
  const value = text(raw);
  if (!/^[0-9a-fA-F]{4,40}$/.test(value)) {
    throw new ToolError('INVALID_ARGS', `参数 ${label} 必须是 4–40 位十六进制的提交 SHA。`);
  }
  return value;
}

/** 工作流标识（名称可含空格，或为文件名 / id）。 */
export function parseWorkflowRef(raw) {
  const value = text(raw);
  if (
    value === '' ||
    value.length > 200 ||
    value.startsWith('-') ||
    // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new ToolError('INVALID_ARGS', '参数 workflow 必须是工作流名称、文件名（如 ci.yml）或工作流 id。');
  }
  return value;
}

/** 允许在查询串 / 请求体里出现的标量。 */
function scalarToString(value, label) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  throw new ToolError('INVALID_ARGS', `参数 ${label} 的值只能是字符串、数字或布尔值。`);
}

/**
 * 构造 query 串（用于 gh api 路径）：键名限安全字符，数组按同名重复参数发送。
 * @param {unknown} raw
 */
export function buildQueryString(raw) {
  if (raw === undefined || raw === null) return '';
  if (!isRecord(raw)) {
    throw new ToolError('INVALID_ARGS', '参数 query 必须是 JSON 对象（键值对）。');
  }
  const entries = Object.entries(raw);
  if (entries.length > 40) {
    throw new ToolError('INVALID_ARGS', '参数 query 最多 40 个键。');
  }
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9_.~-]{1,64}$/.test(key)) {
      throw new ToolError('INVALID_ARGS', `query 的键「${truncateText(key, 40)}」不合法。`);
    }
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0) continue;
    if (values.length > 50) {
      throw new ToolError('INVALID_ARGS', `query.${key} 最多 50 个值。`);
    }
    for (const item of values) {
      const str = scalarToString(item, `query.${key}`);
      if (str.length > 2000) {
        throw new ToolError('INVALID_ARGS', `query.${key} 的值过长（最多 2000 字符）。`);
      }
      params.append(key, str);
    }
  }
  const query = params.toString();
  if (query.length > MAX_QUERY_STRING_CHARS) {
    throw new ToolError(
      'INVALID_ARGS',
      `query 参数拼接后过长（${query.length} 字符，最多 ${MAX_QUERY_STRING_CHARS}）：请减少键值数量或缩短取值。`,
    );
  }
  return query;
}

const MAX_DECODE_ROUNDS = 8;
// eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const ENCODED_SLASH_OR_BACKSLASH = /%(2f|5c)/i;
const UNICODE_DOT_CHARS = /[\uFF0E\u3002\uFF61]/;

/** 百分号编码语法是否合法（每个 % 后必须跟两位十六进制数字）。 */
const MALFORMED_PERCENT = /%(?![0-9a-fA-F]{2})/;
const VALID_PERCENT_ESCAPE = /%(?=[0-9a-fA-F]{2})/;

/**
 * 逐层解码百分号编码，返回原始层与所有可解码层。
 * - 原始输入含畸形编码：直接拒绝；
 * - 解码后仍出现「合法转义 + 畸形 %」混合（如 `%%2e%%2e`，多层嵌套编码绕过）：直接拒绝；
 * - 解码后只剩字面量 `%`（如文件名 `100%.txt`）：视为最终层停止解码；
 * - 非法 UTF-8 字节序列（如 overlong `%c0%ae`）：直接拒绝。
 */
function decodeLayers(value) {
  const layers = [value];
  let current = value;
  for (let i = 0; i < MAX_DECODE_ROUNDS; i += 1) {
    if (MALFORMED_PERCENT.test(current)) {
      if (i === 0) {
        throw new ToolError(
          'PATH_NOT_ALLOWED',
          'path 的百分号编码不合法（% 后必须跟两位十六进制数字）；请使用标准的 URL 编码路径。',
        );
      }
      if (VALID_PERCENT_ESCAPE.test(current)) {
        throw new ToolError(
          'PATH_NOT_ALLOWED',
          'path 含多层嵌套或畸形的百分号编码，无法安全归一化；请直接使用未编码的普通路径。',
        );
      }
      break;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      throw new ToolError(
        'PATH_NOT_ALLOWED',
        'path 含无法解析的百分号编码（非法 UTF-8 字节序列）；请直接使用未编码的普通路径。',
      );
    }
    if (decoded === current) break;
    layers.push(decoded);
    current = decoded;
  }
  // 达到解码轮数上限后仍含合法 %XX：拒绝超过 8 层的多重编码，避免编码后的 .. / ? / # / ; 绕过。
  if (VALID_PERCENT_ESCAPE.test(current)) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      `path 含超过 ${MAX_DECODE_ROUNDS} 层的多重百分号编码，无法安全归一化；请直接使用未编码的普通路径。`,
    );
  }
  return layers;
}

/** 是否含 `.` / `..` 路径段（按 / 分段判断，不误伤 `foo..bar` 这类正常文件名）。 */
function hasDotSegment(value) {
  return value.split('/').some((segment) => segment === '.' || segment === '..');
}

/**
 * 校验并归一化 `gh api` 的 REST 路径：
 * - 只接受 GitHub API 相对路径（如 /repos/owner/repo/issues），拒绝完整 URL / 协议相对地址；
 * - query 参数单独传 `query` 对象，path 里不允许 `?` / `#`；
 * - 拒绝空白 / 控制字符、反斜杠、编码斜杠、点段（含编码 / 多次编码 / 全角句点形态）；
 * - 支持 `{owner}` / `{repo}` 占位符（需要同时传入 repo）。
 * 校验与发请求使用同一份归一化路径。
 * @param {unknown} raw
 * @param {{ owner: string, name: string } | undefined} repo
 */
export function normalizeApiPath(raw, repo) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolError(
      'INVALID_ARGS',
      '缺少必填参数 path（GitHub API 相对路径，如 /repos/owner/repo/issues）。',
    );
  }
  let value = raw.trim();
  if (value.length > 4096) {
    throw new ToolError('INVALID_ARGS', 'path 过长（最多 4096 个字符）。');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) || value.startsWith('//')) {
    throw new ToolError(
      'PATH_NOT_ALLOWED',
      'path 只能是 GitHub API 的相对路径（如 /repos/owner/repo/issues），不要填写完整 URL 或带主机的地址；目标主机由连接条目的「主机」决定。',
    );
  }
  if (repo !== undefined) {
    value = value.replaceAll('{owner}', repo.owner).replaceAll('{repo}', repo.name);
  }
  if (/\{(owner|repo)\}/.test(value)) {
    throw new ToolError(
      'INVALID_ARGS',
      'path 里的 {owner} / {repo} 占位符需要同时传入 repo 参数（owner/repo）。',
    );
  }
  for (const layer of decodeLayers(value)) {
    if (CONTROL_OR_SPACE.test(layer)) {
      throw new ToolError('PATH_NOT_ALLOWED', 'path 不能包含空白或控制字符。');
    }
    if (/[?#]/.test(layer)) {
      throw new ToolError(
        'PATH_NOT_ALLOWED',
        'path 里不能包含 ? 或 #（含百分号编码形态）：查询参数请放到 query 对象里（如 {"state":"open","per_page":10}）。',
      );
    }
    if (layer.includes(';')) {
      throw new ToolError('PATH_NOT_ALLOWED', 'path 不能包含分号（;，含百分号编码形态）。');
    }
    if (layer.includes('\\') || ENCODED_SLASH_OR_BACKSLASH.test(layer)) {
      throw new ToolError('PATH_NOT_ALLOWED', 'path 不能包含反斜杠或编码斜杠。');
    }
    if (UNICODE_DOT_CHARS.test(layer)) {
      throw new ToolError('PATH_NOT_ALLOWED', 'path 不能包含全角 / 表意句点字符（．。｡）。');
    }
    let nfkc;
    try {
      nfkc = layer.normalize('NFKC');
    } catch {
      nfkc = layer;
    }
    for (const form of [layer, nfkc]) {
      if (hasDotSegment(form)) {
        throw new ToolError(
          'PATH_NOT_ALLOWED',
          'path 不能包含 . 或 .. 路径段（含百分号编码 / 多次编码 / 全角形态）。',
        );
      }
    }
  }
  const trimmed = value.replace(/^\/+/, '');
  if (trimmed === '') {
    throw new ToolError('INVALID_ARGS', 'path 不能只有斜杠，请填写具体 API 路径（如 /user）。');
  }
  if (trimmed.includes('//')) {
    throw new ToolError('PATH_NOT_ALLOWED', 'path 不能包含连续的斜杠 //。');
  }
  return `/${trimmed}`;
}

/** 把分支名编成 git refs 路径（每段单独编码，保留 / 层级）。 */
export function encodeRefForPath(ref) {
  return ref
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** 把若干 origin 参数拼成 argv：值用 `--flag=value` 形式，避免被当成选项。 */
export function flagArgs(flag, values) {
  if (values === undefined) return [];
  const list = Array.isArray(values) ? values : [values];
  const out = [];
  for (const value of list) out.push(`${flag}=${String(value)}`);
  return out;
}
