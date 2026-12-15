/**
 * Office 文件（docx / xlsx / pptx 等 OOXML）都是 ZIP 容器。渲染前先读 ZIP 的
 * 中央目录做「解压炸弹」护栏：条目数、单条解压大小、总解压大小与压缩比超限
 * 直接拒绝预览，避免把几十 GB 的解压内容塞进渲染进程。
 *
 * 只读中央目录（不解压），对非 ZIP 数据（如 xls 的 OLE 容器）返回 ok，由
 * 具体解析器自行处理；一旦发现 EOCD 就按 fail-closed 校验，EOCD 自报字段与
 * 实际中央目录不一致时直接拒绝（JSZip 按签名链遍历中央目录，不看 EOCD 的
 * 条目数 / 目录大小，不能信任这些自报字段）。
 */

export type ZipLimitReason =
  | 'too_many_entries'
  | 'entry_too_large'
  | 'total_too_large'
  | 'compression_ratio'
  | 'malformed_zip'
  | 'unsafe_path';

export interface ZipSafetyLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  /** 压缩比上限：单条解压 / 压缩超过该倍数且解压后大于 ratioMinBytes 即拒绝。 */
  maxCompressionRatio: number;
  ratioMinBytes: number;
}

export const OFFICE_ZIP_LIMITS: ZipSafetyLimits = {
  maxEntries: 4_000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 200,
  ratioMinBytes: 1024 * 1024,
};

export type ZipSafetyResult = { ok: true } | { ok: false; reason: ZipLimitReason };

export class OfficeLimitError extends Error {
  readonly reason: ZipLimitReason | 'rendered_too_large';

  constructor(reason: ZipLimitReason | 'rendered_too_large') {
    super(`office preview limit exceeded: ${reason}`);
    this.name = 'OfficeLimitError';
    this.reason = reason;
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT = 0xffff;
const utf8Decoder = new TextDecoder('utf-8');

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function isUnsafeEntryName(name: string): boolean {
  if (name === '' || name.includes('\0')) return true;
  if (name.startsWith('/') || name.startsWith('\\')) return true;
  if (/^[A-Za-z]:/.test(name)) return true;
  const normalized = name.replace(/\\/g, '/');
  return normalized.split('/').some((segment) => segment === '..');
}

/**
 * 检查 ZIP 中央目录。找不到 EOCD（不是 ZIP / 损坏）时返回 ok——这类输入交给
 * docx-preview / SheetJS / pptx-preview 报错后走各自的回退路径，不由护栏误杀。
 */
export function checkZipSafety(
  bytes: Uint8Array,
  limits: ZipSafetyLimits = OFFICE_ZIP_LIMITS,
): ZipSafetyResult {
  if (bytes.byteLength < EOCD_MIN_SIZE) return { ok: true };
  const view = viewOf(bytes);
  const searchStart = Math.max(0, bytes.byteLength - EOCD_MIN_SIZE - MAX_COMMENT);
  let eocd = -1;
  for (let i = bytes.byteLength - EOCD_MIN_SIZE; i >= searchStart; i -= 1) {
    if (view.getUint32(i, true) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { ok: true };

  const commentLen = view.getUint16(eocd + 20, true);
  // 正常 zip 的 EOCD 恰好延伸到文件末尾；注释长度对不上说明结构被篡改或损坏。
  if (eocd + EOCD_MIN_SIZE + commentLen !== bytes.byteLength) {
    return { ok: false, reason: 'malformed_zip' };
  }

  const diskNumber = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const diskEntries = view.getUint16(eocd + 8, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  // 分卷 / ZIP64（值取 0xFFFF / 0xFFFFFFFF）：布局不同，不按普通 zip 校验。
  // 12MB 以内的正常 Office 文件不会用到 65535 个条目或 4GB+ 中央目录，
  // 直接按对应上限拒绝，避免 ZIP64 绕过护栏。
  if (diskEntries === 0xffff || totalEntries === 0xffff) {
    return { ok: false, reason: 'too_many_entries' };
  }
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return { ok: false, reason: 'total_too_large' };
  }
  if (diskNumber !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    return { ok: false, reason: 'malformed_zip' };
  }
  if (totalEntries > limits.maxEntries) {
    return { ok: false, reason: 'too_many_entries' };
  }
  if (cdOffset + cdSize > eocd) return { ok: false, reason: 'malformed_zip' };

  // 按中央目录签名链逐条遍历（与 JSZip 的读法一致），不能只看 EOCD 自报的
  // totalEntries / cdSize——伪造这两个字段就能让护栏漏掉后续条目。
  let pos = cdOffset;
  let count = 0;
  let totalUncompressed = 0;
  while (pos + 46 <= eocd && view.getUint32(pos, true) === CENTRAL_DIR_SIGNATURE) {
    if (count >= limits.maxEntries) {
      return { ok: false, reason: 'too_many_entries' };
    }
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const entryCommentLen = view.getUint16(pos + 32, true);
    const next = pos + 46 + nameLen + extraLen + entryCommentLen;
    if (nameLen === 0 || next > eocd) {
      return { ok: false, reason: 'malformed_zip' };
    }
    const name = utf8Decoder.decode(
      new Uint8Array(view.buffer, view.byteOffset + pos + 46, nameLen),
    );
    if (isUnsafeEntryName(name)) {
      return { ok: false, reason: 'unsafe_path' };
    }
    pos = next;
    count += 1;

    // 0xFFFFFFFF 表示 ZIP64 扩展字段里有真实大小（可能是 4GB+ 条目）：按超限拒绝。
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) {
      return { ok: false, reason: 'entry_too_large' };
    }
    if (uncompressedSize > limits.maxEntryBytes) {
      return { ok: false, reason: 'entry_too_large' };
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > limits.maxTotalBytes) {
      return { ok: false, reason: 'total_too_large' };
    }
    if (
      uncompressedSize >= limits.ratioMinBytes &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > limits.maxCompressionRatio
    ) {
      return { ok: false, reason: 'compression_ratio' };
    }
  }

  // 走完的条目必须与 EOCD 自报的条目数、中央目录大小完全一致，否则同样视为篡改。
  if (count === 0 || count !== totalEntries || pos !== cdOffset + cdSize) {
    return { ok: false, reason: 'malformed_zip' };
  }
  return { ok: true };
}

/** 渲染产出的 HTML 体量护栏（限制字符串长度与标签元素数量，防极端文档卡死 UI）。 */
export interface RenderedHtmlLimits {
  maxChars: number;
  maxElements: number;
}

// 图片走 base64 data URL（体积约 +33%），8M 字符对常见图文 docx 偏紧，放到 24M；
// 原始解压体积仍受 OFFICE_ZIP_LIMITS 的 64MB 总量护栏约束。
export const OFFICE_RENDERED_LIMITS: RenderedHtmlLimits = {
  maxChars: 24_000_000,
  maxElements: 60_000,
};

export interface RenderedCssLimits {
  maxChars: number;
}

export const OFFICE_RENDERED_CSS_LIMITS: RenderedCssLimits = {
  maxChars: 2_000_000,
};

/** 渲染产出的 CSS 体量护栏（docx 样式 / 编号 / 主题规则）。 */
export function checkRenderedCssSize(
  css: string,
  limits: RenderedCssLimits = OFFICE_RENDERED_CSS_LIMITS,
): void {
  if (css.length > limits.maxChars) throw new OfficeLimitError('rendered_too_large');
}

export function checkRenderedHtmlSize(
  html: string,
  limits: RenderedHtmlLimits = OFFICE_RENDERED_LIMITS,
): void {
  if (html.length > limits.maxChars) throw new OfficeLimitError('rendered_too_large');
  let tags = 0;
  // 粗略数开始标签（`<` 后跟字母），跳过注释，避免为大文档引入完整 HTML 解析器。
  for (let i = 0; i < html.length; i += 1) {
    if (html.charCodeAt(i) !== 0x3c) continue;
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    const next = html.charCodeAt(i + 1);
    if ((next >= 0x41 && next <= 0x5a) || (next >= 0x61 && next <= 0x7a)) {
      tags += 1;
      if (tags > limits.maxElements) throw new OfficeLimitError('rendered_too_large');
    }
  }
}
