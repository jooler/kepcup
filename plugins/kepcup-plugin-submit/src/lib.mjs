/**
 * 公共常量与纯函数：手机号校验与脱敏、敏感信息清洗、哈希、图片类型嗅探、
 * 投稿接口的字段限制（与 Connect OpenAPI / 服务端 validate.go 对齐）。
 * 不依赖任何第三方模块。
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** 业务错误：code 是稳定的机器可读码，message 是给用户 / Agent 看的中文说明。 */
export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number, details?: unknown, requestId?: string | null, retryAfterSec?: number }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.details !== undefined) this.details = extra.details;
    if (extra.requestId !== undefined) this.requestId = extra.requestId;
    if (extra.retryAfterSec !== undefined) this.retryAfterSec = extra.retryAfterSec;
  }
}

/** 把任意输入规整为去掉首尾空白的字符串。 */
export function text(value) {
  if (typeof value === 'string') return value.trim();
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

export const PHONE_PATTERN = /^\+[1-9][0-9]{6,14}$/;

/**
 * 归一化并校验 E.164 手机号：容忍空格与连字符，输出必须匹配 ^\+[1-9][0-9]{6,14}$。
 * @param {unknown} raw
 */
export function normalizePhone(raw) {
  const cleaned = text(raw).replace(/[\s-]+/g, '');
  if (!PHONE_PATTERN.test(cleaned)) {
    throw new ToolError(
      'INVALID_PHONE',
      '手机号必须是 E.164 格式（以 + 开头、国家码 + 号码，无空格，例如 +8613800000000）。',
    );
  }
  return cleaned;
}

/** 校验失败返回空串（用于启动期 / 表单字段探测，不抛错）。 @param {unknown} raw */
export function tryNormalizePhone(raw) {
  try {
    return normalizePhone(raw);
  } catch {
    return '';
  }
}

/** 脱敏显示手机号：保留前 3 个字符（如 +86）与末 4 位。 @param {unknown} phone */
export function maskPhone(phone) {
  const value = text(phone);
  if (value === '') return '';
  if (value.length <= 7) return '****';
  return `${value.slice(0, 3)}****${value.slice(-4)}`;
}

/**
 * 把文本里出现的敏感值（token、密码等）替换为 [REDACTED]；短于 6 个字符的值不替换，
 * 避免把正常文案替换得面目全非。
 * @param {unknown} input
 * @param {Array<string | undefined | null>} secrets
 */
export function redactText(input, secrets = []) {
  let out = typeof input === 'string' ? input : String(input ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 6) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[REDACTED]');
  }
  return out;
}

/** @param {string | Buffer} data */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * 流式计算文件 sha256 与字节数（不把文件读进内存）。
 * @param {string} filePath
 * @returns {Promise<{ sha256: string, sizeBytes: number }>}
 */
export async function hashFile(filePath) {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    sizeBytes += buffer.length;
    hash.update(buffer);
  }
  return { sha256: hash.digest('hex'), sizeBytes };
}

/**
 * 按文件头识别图片类型；只接受 README 图片允许的 PNG / JPEG / WebP / GIF。
 * @param {Buffer} buffer
 * @returns {'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null}
 */
export function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** 图标文件魔数检查（SVG 文本 / PNG 签名）。 @param {string} fileName @param {Buffer} data */
export function isUsableIcon(fileName, data) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.svg')) {
    const head = data
      .subarray(0, 512)
      .toString('utf8')
      .replace(/^[\s\uFEFF]+/, '');
    // 对齐 Connect submission_package.go：去掉 BOM / 空白后必须直接以 <svg 开头，
    // 或 XML 声明（<?xml）开头且包含 <svg；注释 / DOCTYPE 前置都不算可用图标。
    return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
  }
  if (lower.endsWith('.png')) {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return data.length >= sig.length && data.subarray(0, sig.length).equals(sig);
  }
  return false;
}

// --- 投稿契约限制（与 apps/connect/internal/pluginmarket/validate.go 对齐）---

export const PACKAGE_MAX_BYTES = 209_715_200; // 200 MiB
export const PACKAGE_MAX_ENTRIES = 5000;
export const PACKAGE_MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
export const MANIFEST_MAX_BYTES = 64 * 1024;
export const ICON_MAX_BYTES = 64 * 1024; // Connect 内联市场图标的原始文件上限
export const LOCAL_ICON_MAX_BYTES = 256 * 1024; // 本地安装 / 开发校验上限
export const SOURCE_MAX_LINES = 5000;
export const SOURCE_LINE_SCAN_MAX_BYTES = 8 * 1024 * 1024;
export const README_MAX_BYTES = 65_536;
export const RELEASE_NOTES_MAX_CHARS = 4000;
export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
export const PASSWORD_MIN_BYTES = 8;
export const PASSWORD_MAX_BYTES = 128;
export const MAX_MEDIA_KEYS_PER_PLUGIN = 20;

export const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const FIELD_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const MCP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const RESERVED_NAMESPACES = new Set(['com.kepcup', 'local.kepcup']);
export const ALLOWED_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
export const PLUGIN_INSTANCE_KINDS = new Set(['mail', 'mcp', 'im', 'capability-model', 'ssh-host']);

/** @param {unknown} id */
export function isValidPluginId(id) {
  return typeof id === 'string' && id.length >= 3 && id.length <= 200 && PLUGIN_ID_PATTERN.test(id);
}

/** @param {unknown} version */
export function isValidVersion(version) {
  return (
    typeof version === 'string' &&
    version.length > 0 &&
    version.length <= 64 &&
    VERSION_PATTERN.test(version)
  );
}

/** @param {string} id */
export function isReservedNamespace(id) {
  const namespace = String(id).split('/')[0] ?? '';
  return RESERVED_NAMESPACES.has(namespace.toLowerCase());
}

/** 与 Connect submission_package.go 的 sourceCodeExts 同一白名单。 */
const TEXT_SOURCE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'rb',
  'php',
  'lua',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'cs',
  'sql',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'vue',
  'svelte',
]);

/** 按扩展名判断是否计入「单文件 ≤5000 行」的文本源码。 @param {string} fileName */
export function isPluginTextSourceFile(fileName) {
  const base = String(fileName).split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return TEXT_SOURCE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/** 文本行数：CRLF / CR / LF 都算换行；末尾换行不额外算一行；空文本 0 行。 @param {string} value */
export function countTextLines(value) {
  if (value.length === 0) return 0;
  const lines = value.split(/\r\n|\r|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

/** 字节数超过上限时截断（用于错误文案里的用户输入）。 @param {string} value @param {number} max */
export function truncate(value, max) {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

/** 平台名映射为 Connect DevicePlatform 枚举。 @param {string} platform */
export function devicePlatformOf(platform) {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return 'unknown';
}

/** sleep @param {number} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
