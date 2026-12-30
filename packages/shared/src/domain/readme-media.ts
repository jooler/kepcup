import { classifyAddress, isLoopbackHostname, parseIpv6 } from '../browser/net-rules.js';

/**
 * 扩展中心 README 图片转存（Connect 插件市场一期）：纯逻辑，主进程下载 / 渲染层提交流程
 * 与单测共用。
 *
 * - 扫描 Markdown `![alt](url)` 与 HTML `<img ... src="url">` 里的 http/https 图片地址；
 *   `data:`、相对路径、已是 `kepcup-media://` 的跳过；
 * - 同 URL 去重，最多转存 {@link README_MEDIA_MAX_IMAGES} 张，超出保留原外链；
 * - 替换时只改 URL，保持原 Markdown / HTML 写法，引用写为 `kepcup-media://{mediaKey}`；
 * - 私网 / 本机地址判定（含 IPv4 映射、ULA、链路本地等）：纯地址判定在此，DNS 解析结果
 *   与重定向逐跳校验在主进程下载侧完成。
 */

/** README 内指向 Connect 媒体资源的引用前缀（服务端详情接口重写成带 token 的 https URL）。 */
export const KEPCUP_MEDIA_SCHEME = 'kepcup-media://';

/** 单篇 README 最多转存的图片张数（按去重后的 URL 计）。 */
export const README_MEDIA_MAX_IMAGES = 20;

/** 单张图片下载 / 上传体积上限。 */
export const README_MEDIA_MAX_BYTES = 10 * 1024 * 1024;

/** mediaKey 合法形状（与服务端校验一致）。 */
export const README_MEDIA_MEDIA_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 一期只支持的图片类型。 */
export const README_MEDIA_ALLOWED_MIME = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export type ReadmeMediaMime = (typeof README_MEDIA_ALLOWED_MIME)[number];

/** 单张图片未转存的原因（UI 按 code 映射 i18n 文案）。 */
export type ReadmeMediaFailureReason =
  | 'blocked-address'
  | 'unsupported-scheme'
  | 'invalid-url'
  | 'dns-failed'
  | 'network'
  | 'timeout'
  | 'http-status'
  | 'too-many-redirects'
  | 'too-large'
  | 'empty'
  | 'not-image'
  | 'upload-failed';

export const README_MEDIA_FAILURE_REASONS: ReadonlySet<string> = new Set<ReadmeMediaFailureReason>([
  'blocked-address',
  'unsupported-scheme',
  'invalid-url',
  'dns-failed',
  'network',
  'timeout',
  'http-status',
  'too-many-redirects',
  'too-large',
  'empty',
  'not-image',
  'upload-failed',
]);

export interface ReadmeMediaWarning {
  url: string;
  reason: ReadmeMediaFailureReason;
}

/** 一次 README 图片转存的结果（IPC 返回值）。 */
export interface ReadmeMediaTransferResult {
  /** 替换后的 readmeMarkdown（失败 / 超限的图片保留原外链）。 */
  markdown: string;
  /** 成功转存并替换的张数（去重后的 URL 数）。 */
  converted: number;
  /** 单张失败列表（原外链保留）。 */
  warnings: ReadmeMediaWarning[];
  /** 超过 {@link maxImages} 上限而未转存的唯一 URL 数。 */
  skippedOverLimit: number;
  maxImages: number;
}

/** 一处可替换的图片 URL 在原文中的位置（start/end 仅覆盖 URL 本身）。 */
export interface ReadmeImageRef {
  url: string;
  start: number;
  end: number;
}

export interface ReadmeImageScan {
  /** 所有可转存（http/https）图片 URL 的出现位置，按文档顺序。 */
  refs: ReadmeImageRef[];
  /** 去重后的待转存 URL（受 maxImages 上限约束）。 */
  urls: string[];
  /** 超出上限而保留原外链的唯一 URL。 */
  overLimitUrls: string[];
}

/** 把 mediaKey 写成 README 引用。 */
export function toKepcupMediaUrl(mediaKey: string): string {
  return `${KEPCUP_MEDIA_SCHEME}${mediaKey}`;
}

/** 规范化 Content-Type：仅接受 png/jpeg/webp/gif（`image/jpg` 归一为 `image/jpeg`）。 */
export function normalizeReadmeMediaMime(raw: string | null | undefined): ReadmeMediaMime | null {
  if (typeof raw !== 'string') return null;
  const base = (raw.split(';')[0] ?? '').trim().toLowerCase();
  if (base === 'image/jpg') return 'image/jpeg';
  if (
    base === 'image/png' ||
    base === 'image/jpeg' ||
    base === 'image/webp' ||
    base === 'image/gif'
  ) {
    return base;
  }
  return null;
}

function startsWithBytes(buffer: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function startsWithAscii(buffer: Uint8Array, offset: number, ascii: string): boolean {
  if (buffer.length < offset + ascii.length) return false;
  for (let i = 0; i < ascii.length; i += 1) {
    if (buffer[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

/** 按文件头魔数识别图片类型（png / jpeg / webp / gif）；其它返回 null。 */
export function detectReadmeMediaMime(buffer: Uint8Array): ReadmeMediaMime | null {
  if (startsWithBytes(buffer, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return 'image/png';
  if (startsWithBytes(buffer, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWithAscii(buffer, 0, 'GIF87a') || startsWithAscii(buffer, 0, 'GIF89a'))
    return 'image/gif';
  if (startsWithAscii(buffer, 0, 'RIFF') && startsWithAscii(buffer, 8, 'WEBP')) return 'image/webp';
  return null;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function stripHostBrackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

/** 主机名是否为 IPv4 / IPv6 字面量（不带协议、可含方括号）。 */
export function isIpLiteralHost(hostname: string): boolean {
  const host = stripHostBrackets(hostname.trim().toLowerCase());
  if (host.length === 0) return false;
  if (host.includes(':')) return parseIpv6(host) !== null;
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  return match.slice(1).every((part) => Number(part) >= 0 && Number(part) <= 255);
}

/**
 * 地址是否属于禁止下载的私网 / 本机 / 保留段（loopback、127/8、10/8、172.16/12、
 * 192.168/16、169.254/16、0.0.0.0、::1、fc00::/7、fe80::/10、云元数据等）。
 * 无法识别的输入按禁止处理（fail-closed）。
 */
export function isBlockedReadmeMediaAddress(address: string): boolean {
  let addr = stripHostBrackets(address.trim().toLowerCase());
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  if (addr.length === 0) return true;
  return classifyAddress(addr) !== 'public';
}

/**
 * 主机名预检（不查 DNS）：localhost / *.localhost、本机与私网 IP 字面量直接拒绝；
 * 普通域名返回 false，由调用方解析 DNS 后逐个地址再用 {@link isBlockedReadmeMediaAddress} 校验。
 */
export function isBlockedReadmeMediaHostname(hostname: string): boolean {
  const host = stripHostBrackets(hostname.trim().toLowerCase());
  if (host.length === 0) return true;
  if (isLoopbackHostname(host) || host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isIpLiteralHost(host)) return isBlockedReadmeMediaAddress(host);
  return false;
}

/** 是否为可转存的远程图片地址：仅 http/https，跳过 data:、相对路径与 kepcup-media://。 */
export function isConvertibleReadmeImageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith(KEPCUP_MEDIA_SCHEME) || lower.startsWith('data:')) return false;
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;

/** 围栏代码块区间（扫描时跳过，避免误改示例代码）。 */
function findFencedCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let open: { marker: string; start: number } | null = null;
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
    const match = FENCE_LINE.exec(line);
    if (match !== null) {
      const marker = match[1] ?? '';
      if (open === null) {
        open = { marker: marker[0] ?? '`', start: lineStart };
      } else if (marker[0] === open.marker) {
        ranges.push([open.start, lineEnd]);
        open = null;
      }
    }
    if (lineEnd === text.length) break;
    lineStart = lineEnd + 1;
  }
  if (open !== null) ranges.push([open.start, text.length]);
  return ranges;
}

function inRanges(position: number, ranges: readonly [number, number][]): boolean {
  for (const [start, end] of ranges) {
    if (position >= start && position < end) return true;
  }
  return false;
}

type PushRef = (start: number, end: number) => void;

function scanMarkdownImages(
  text: string,
  ranges: readonly [number, number][],
  push: PushRef,
): void {
  let cursor = 0;
  for (;;) {
    const bang = text.indexOf('![', cursor);
    if (bang === -1) return;
    cursor = bang + 2;
    if (inRanges(bang, ranges)) continue;
    const closeBracket = text.indexOf(']', cursor);
    if (closeBracket === -1) return;
    if (text[closeBracket + 1] !== '(') continue;
    let p = closeBracket + 2;
    while (p < text.length && /\s/.test(text[p] ?? '')) p += 1;
    if (p >= text.length) return;
    if (text[p] === '<') {
      const closeAngle = text.indexOf('>', p + 1);
      if (closeAngle === -1) continue;
      if (!text.slice(p + 1, closeAngle).includes('\n')) push(p + 1, closeAngle);
      const closeParen = text.indexOf(')', closeAngle + 1);
      cursor = closeParen === -1 ? text.length : closeParen + 1;
      continue;
    }
    let q = p;
    while (q < text.length && !/\s/.test(text[q] ?? '') && text[q] !== ')') q += 1;
    push(p, q);
    // 跳过可选 title，找到闭合的 `)`；跨行视为非法图片语法，从 q 继续扫描。
    let r = q;
    while (r < text.length && text[r] !== ')' && text[r] !== '\n') {
      const ch = text[r];
      if (ch === '"' || ch === "'") {
        const closeQuote = text.indexOf(ch, r + 1);
        if (closeQuote === -1) {
          r = text.length;
          break;
        }
        r = closeQuote + 1;
      } else if (ch === '(' && text[r - 1] !== '\\') {
        const closeInner = text.indexOf(')', r + 1);
        if (closeInner === -1) {
          r = text.length;
          break;
        }
        r = closeInner + 1;
      } else {
        r += 1;
      }
    }
    cursor = r < text.length && text[r] === ')' ? r + 1 : q;
  }
}

const IMG_OPEN = /<img\b/gi;
const IMG_SRC = /(?:^|[\s/])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/di;

function scanHtmlImages(text: string, ranges: readonly [number, number][], push: PushRef): void {
  IMG_OPEN.lastIndex = 0;
  for (;;) {
    const match = IMG_OPEN.exec(text);
    if (match === null) return;
    const start = match.index;
    if (inRanges(start, ranges)) continue;
    let q = start + match[0].length;
    let quote: string | null = null;
    while (q < text.length) {
      const ch = text[q] ?? '';
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      q += 1;
    }
    if (q >= text.length) return;
    const tag = text.slice(start, q + 1);
    const src = IMG_SRC.exec(tag);
    if (src === null || src.indices === undefined) continue;
    const groupIndex = src[1] !== undefined ? 1 : src[2] !== undefined ? 2 : 3;
    const range = src.indices[groupIndex];
    if (range === undefined) continue;
    push(start + range[0], start + range[1]);
  }
}

/**
 * 扫描 README 中可转存的图片 URL（Markdown 图片与 HTML `<img src>`，保持原写法便于替换）。
 * 同 URL 去重后前 `maxImages` 个进入 `urls`，其余进入 `overLimitUrls`。
 */
export function scanReadmeImages(
  markdown: string,
  maxImages: number = README_MEDIA_MAX_IMAGES,
): ReadmeImageScan {
  const ranges = findFencedCodeRanges(markdown);
  const refs: ReadmeImageRef[] = [];
  const push: PushRef = (start, end) => {
    if (start < 0 || end <= start || end > markdown.length) return;
    const raw = markdown.slice(start, end);
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    const lead = raw.length - raw.trimStart().length;
    if (!isConvertibleReadmeImageUrl(trimmed)) return;
    refs.push({ url: trimmed, start: start + lead, end: start + lead + trimmed.length });
  };
  scanMarkdownImages(markdown, ranges, push);
  scanHtmlImages(markdown, ranges, push);
  refs.sort((left, right) => left.start - right.start);

  const seen = new Set<string>();
  const urls: string[] = [];
  const overLimitUrls: string[] = [];
  for (const ref of refs) {
    if (seen.has(ref.url)) continue;
    seen.add(ref.url);
    if (urls.length < maxImages) urls.push(ref.url);
    else overLimitUrls.push(ref.url);
  }
  return { refs, urls, overLimitUrls };
}

/**
 * 把已转存成功的 URL 替换为 `kepcup-media://{mediaKey}`（只改 URL 本身，保持原 Markdown /
 * HTML 写法）；未在映射中的 URL 原样保留。
 */
export function replaceReadmeImageUrls(
  markdown: string,
  mediaKeysByUrl: ReadonlyMap<string, string> | Record<string, string>,
  maxImages: number = README_MEDIA_MAX_IMAGES,
): string {
  const lookup =
    mediaKeysByUrl instanceof Map
      ? mediaKeysByUrl
      : new Map<string, string>(Object.entries(mediaKeysByUrl));
  if (lookup.size === 0) return markdown;
  const { refs } = scanReadmeImages(markdown, maxImages);
  let result = markdown;
  for (let i = refs.length - 1; i >= 0; i -= 1) {
    const ref = refs[i];
    if (ref === undefined) continue;
    const mediaKey = lookup.get(ref.url);
    if (mediaKey === undefined || !README_MEDIA_MEDIA_KEY_RE.test(mediaKey)) continue;
    result = `${result.slice(0, ref.start)}${KEPCUP_MEDIA_SCHEME}${mediaKey}${result.slice(ref.end)}`;
  }
  return result;
}
