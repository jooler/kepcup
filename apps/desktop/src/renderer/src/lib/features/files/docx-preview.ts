import {
  checkRenderedCssSize,
  checkRenderedHtmlSize,
  checkZipSafety,
  OFFICE_ZIP_LIMITS,
  OfficeLimitError,
  type RenderedCssLimits,
  type RenderedHtmlLimits,
  type ZipSafetyResult,
} from './zip-safety';
import { sanitizeDocxStyleSheet, sanitizePreviewHtml } from './preview-sanitize';

export interface DocxRenderDeps {
  checkZip?: (bytes: Uint8Array) => ZipSafetyResult;
  renderWithDocxPreview?: (bytes: Uint8Array) => Promise<{ html: string; css: string }>;
  convertWithMammoth?: (bytes: Uint8Array) => Promise<string>;
  sanitizeHtml?: (html: string) => Promise<string>;
  renderedLimits?: RenderedHtmlLimits;
  renderedCssLimits?: RenderedCssLimits;
}

export interface DocxRenderResult {
  html: string;
  css: string;
  renderer: 'docx-preview' | 'mammoth';
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function defaultRenderWithDocxPreview(
  bytes: Uint8Array,
): Promise<{ html: string; css: string }> {
  const { renderAsync } = await import('docx-preview');
  // 先渲染到 detached 容器，消毒后再交给可见预览容器，避免不可信文档直接进主 DOM。
  const body = document.createElement('div');
  const styles = document.createElement('div');
  await renderAsync(toArrayBuffer(bytes), body, styles, {
    className: 'docx',
    inWrapper: true,
    hideWrapperOnPrint: false,
    ignoreWidth: false,
    ignoreHeight: false,
    ignoreFonts: false,
    breakPages: true,
    debug: false,
    experimental: false,
    trimXmlDeclaration: true,
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    ignoreLastRenderedPageBreak: false,
    // 图片转 data URL：DOMPurify 只放行 data:/blob:，且不依赖 blob 生命周期。
    useBase64URL: true,
    renderChanges: true,
    renderComments: true,
    // 不嵌入外部 HTML 片段（altChunk）。
    renderAltChunks: false,
  });
  const css = [styles, body]
    .flatMap((root) => Array.from(root.querySelectorAll('style')))
    .map((element) => element.textContent ?? '')
    .join('\n');
  return { html: body.innerHTML, css };
}

async function defaultConvertWithMammoth(bytes: Uint8Array): Promise<string> {
  const mammoth = await import('mammoth');
  const result = await mammoth.convertToHtml({ arrayBuffer: toArrayBuffer(bytes) });
  return result.value;
}

/**
 * DOCX 预览主路径：ZIP 护栏 → docx-preview（分页 / 页眉页脚 / 批注）→ 消毒。
 * docx-preview 失败时回退到 mammoth 转 HTML，同样消毒；护栏超限直接抛
 * `OfficeLimitError`，不回退（避免大文档再被 mammoth 解析一遍）。
 */
export async function renderDocxPreview(
  bytes: Uint8Array,
  deps: DocxRenderDeps = {},
): Promise<DocxRenderResult> {
  const safety = deps.checkZip ? deps.checkZip(bytes) : checkZipSafety(bytes, OFFICE_ZIP_LIMITS);
  if (!safety.ok) throw new OfficeLimitError(safety.reason);

  const sanitize = deps.sanitizeHtml ?? sanitizePreviewHtml;
  let primaryError: unknown;
  try {
    const raw = await (deps.renderWithDocxPreview ?? defaultRenderWithDocxPreview)(bytes);
    checkRenderedHtmlSize(raw.html, deps.renderedLimits);
    checkRenderedCssSize(raw.css, deps.renderedCssLimits);
    return {
      html: await sanitize(raw.html),
      // 样式表按规则解析并加 `.docx-preview-body` 作用域前缀，避免污染宿主 UI。
      css: sanitizeDocxStyleSheet(raw.css),
      renderer: 'docx-preview',
    };
  } catch (error) {
    if (error instanceof OfficeLimitError) throw error;
    primaryError = error;
  }

  try {
    const fallbackRaw = await (deps.convertWithMammoth ?? defaultConvertWithMammoth)(bytes);
    checkRenderedHtmlSize(fallbackRaw, deps.renderedLimits);
    return {
      html: await sanitize(fallbackRaw),
      css: '',
      renderer: 'mammoth',
    };
  } catch (error) {
    if (error instanceof OfficeLimitError) throw error;
    const primary = primaryError instanceof Error ? primaryError.message : String(primaryError);
    const fallback = error instanceof Error ? error.message : String(error);
    throw new Error(`docx preview failed (primary: ${primary}; fallback: ${fallback})`, {
      cause: error,
    });
  }
}
