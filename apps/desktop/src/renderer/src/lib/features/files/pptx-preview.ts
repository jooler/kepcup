import JSZip from 'jszip';
import { sanitizeRenderedDom, type SanitizableRoot } from './preview-sanitize';

export interface PptxSlideOutline {
  /** 幻灯片在原演示文稿里的序号（从 1 开始，按 slideN.xml 的数字）。 */
  index: number;
  lines: string[];
}

const MAX_OUTLINE_SLIDES = 300;
const MAX_LINES_PER_SLIDE = 200;
const PPTX_PREVIEW_TIMEOUT_MS = 20_000;

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const code = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
    try {
      return String.fromCodePoint(code);
    } catch {
      return match;
    }
  });
}

function extractSlideLines(xml: string): string[] {
  const lines: string[] = [];
  const paragraphPattern = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
  let paragraph: RegExpExecArray | null;
  while ((paragraph = paragraphPattern.exec(xml)) !== null) {
    const inner = paragraph[1] ?? '';
    let text = '';
    const runPattern = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
    let run: RegExpExecArray | null;
    while ((run = runPattern.exec(inner)) !== null) {
      text += decodeXmlEntities(run[1] ?? '');
    }
    const normalized = text.replace(/\r\n?/g, '\n').trim();
    if (normalized !== '') lines.push(normalized);
    if (lines.length >= MAX_LINES_PER_SLIDE) break;
  }
  return lines;
}

/**
 * 从 pptx 的 slideN.xml 提取文字大纲，作为 pptx-preview 渲染失败时的降级内容。
 * 按 slide 序号排序；损坏的 zip 会抛出，由调用方降级为空大纲。
 */
export async function extractPptxOutline(bytes: Uint8Array): Promise<PptxSlideOutline[]> {
  const zip = await JSZip.loadAsync(bytes);
  const slides = Object.keys(zip.files)
    .map((name) => {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
      return match === null ? null : { name, number: Number.parseInt(match[1] ?? '', 10) };
    })
    .filter((entry): entry is { name: string; number: number } => entry !== null)
    .filter((entry) => Number.isFinite(entry.number))
    .sort((a, b) => a.number - b.number)
    .slice(0, MAX_OUTLINE_SLIDES);

  const outline: PptxSlideOutline[] = [];
  for (const slide of slides) {
    const file = zip.file(slide.name);
    if (file === null) continue;
    const xml = await file.async('string');
    outline.push({ index: slide.number, lines: extractSlideLines(xml) });
  }
  return outline;
}

export interface PptxMountHandle {
  destroy(): void;
}

const TEXT_RUN_PATTERN = /(<a:t(?:\s[^>]*)?>)([\s\S]*?)(<\/a:t>)/g;
const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function escapeText(text: string, escapes: Record<string, string>): string {
  return text.replace(/[&<>]/g, (ch) => escapes[ch] ?? ch);
}

/**
 * pptx-preview 渲染文本时直接 `span.innerHTML = text`（只此一处，已核对 dist），
 * 因此文档里 `<a:t>` 的文本会被当成 HTML 解析——`<img onerror>` 之类可在消毒前
 * 触发。这里在进库前把每个 `<a:t>` 的文本先做 HTML 转义、再按 XML 转义写回，
 * XML 解析器解一层、innerHTML 解一层，最终显示为纯文本而不是标签。
 */
function hardenTextRunXml(rawXmlText: string): string {
  const decoded = decodeXmlEntities(rawXmlText);
  return escapeText(escapeText(decoded, HTML_ESCAPES), XML_ESCAPES);
}

/**
 * 预消毒 pptx 包内的 XML 文本（只改动含危险字符的 `<a:t>` 文本），返回新的
 * ZIP 字节；没有任何需要转义的文本时原样返回，避免无谓的解压/重打包。
 */
export async function sanitizePptxTextRuns(bytes: Uint8Array): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes);
  const entries = Object.values(zip.files).filter(
    (file) => !file.dir && /^ppt\/.+\.xml$/i.test(file.name),
  );
  const replacements: Array<{ name: string; xml: string }> = [];
  const results = await Promise.allSettled(entries.map((file) => file.async('string')));
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const settled = results[i];
    if (entry === undefined || settled?.status !== 'fulfilled') continue;
    const xml = settled.value;
    if (!xml.includes('<a:t')) continue;
    const next = xml.replace(
      TEXT_RUN_PATTERN,
      (_match, open: string, inner: string, close: string) =>
        `${open}${hardenTextRunXml(inner)}${close}`,
    );
    if (next !== xml) replacements.push({ name: entry.name, xml: next });
  }
  if (replacements.length === 0) return bytes;
  for (const replacement of replacements) zip.file(replacement.name, replacement.xml);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * 在容器里挂载 pptx-preview（列表模式，纵向排列所有幻灯片）。渲染完成后
 * 原地清理容器 DOM（库内部用 innerHTML 写文本），失败时销毁并抛出，调用方
 * 转文字大纲。
 */
export async function mountPptxPreview(
  host: HTMLElement,
  bytes: Uint8Array,
): Promise<PptxMountHandle> {
  const { init } = await import('pptx-preview');
  const width = Math.min(1280, Math.max(480, Math.round(host.clientWidth || 960)));
  const height = Math.round((width * 9) / 16);
  // 先渲染到 detached 容器，消毒完再搬进可见容器：库内部用 innerHTML 写幻灯片
  // 文本，避免不可信内容在消毒前短暂进入主文档。
  const stage = document.createElement('div');
  const previewer = init(stage, { width, height, mode: 'list' });
  const destroy = (): void => {
    try {
      previewer.destroy();
    } catch {
      // 销毁失败不阻塞切换文件。
    }
    stage.innerHTML = '';
    host.innerHTML = '';
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const safeBytes = await sanitizePptxTextRuns(bytes);
    await Promise.race([
      previewer.preview(toArrayBuffer(safeBytes)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('pptx preview timed out')),
          PPTX_PREVIEW_TIMEOUT_MS,
        );
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    sanitizeRenderedDom(stage as unknown as SanitizableRoot);
    while (stage.firstChild !== null) host.append(stage.firstChild);
    return { destroy };
  } catch (error) {
    if (timer !== undefined) clearTimeout(timer);
    destroy();
    throw error;
  }
}
