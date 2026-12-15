/**
 * Office 预览的安全收口：不可信文档（docx / pptx 等）渲染出的 HTML / DOM 在
 * 进入主文档前必须消毒——去掉脚本、内嵌框架、事件属性、表单与危险 URL/CSS。
 *
 * - mammoth 回退与 docx-preview 的 HTML 走 DOMPurify + DOM 清理；
 * - pptx-preview 直接在容器里搭 DOM（含 canvas / SVG），用 DOM 清理保留节点；
 * - 生成的 CSS 文本先解码 CSS 转义再净化：去掉 @import / @font-face /
 *   expression / image-set / src() / 外部 url()；docx 样式表额外按规则解析、
 *   白名单校验选择器并加上预览容器作用域前缀，避免污染宿主 UI。
 */

export const DANGEROUS_TAGS: ReadonlySet<string> = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'form',
  'input',
  'textarea',
  'select',
  'option',
  'button',
  'dialog',
  'template',
  'noscript',
  // SVG SMIL 动画 / set 可在渲染后改写属性（如 href），静态预览不需要。
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'discard',
]);

const STRIP_ATTRS: ReadonlySet<string> = new Set([
  'srcdoc',
  'srcset',
  'ping',
  'formaction',
  'background',
  'lowsrc',
  'dynsrc',
]);

const URL_ATTRS: ReadonlySet<string> = new Set([
  'href',
  'xlink:href',
  'src',
  'action',
  'poster',
  'cite',
  'longdesc',
  'usemap',
]);

const MEDIA_TAGS: ReadonlySet<string> = new Set([
  'img',
  'source',
  'video',
  'audio',
  'track',
  'image',
]);

// 只放行光栅图片 MIME：data:image/svg+xml 可以内嵌脚本 / 外部引用，明确拒绝。
const SAFE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/tiff',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const SAFE_AV_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/aac',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/webm',
  'audio/flac',
  'audio/opus',
]);

const SAFE_FONT_MIMES: ReadonlySet<string> = new Set([
  'font/woff',
  'font/woff2',
  'font/ttf',
  'font/otf',
  'font/sfnt',
  'application/font-woff',
  'application/font-woff2',
  'application/font-sfnt',
  'application/x-font-ttf',
  'application/x-font-opentype',
  'application/x-font-woff',
  'application/x-font-truetype',
  'application/vnd.ms-fontobject',
]);

function compactUrl(value: string): string {
  // 浏览器解析 URL 时会忽略控制字符与空白；先剥离再判 scheme，防 `java\tscript:` 绕过。
  let compact = '';
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x20) compact += value[i];
  }
  return compact.replace(/^['"]|['"]$/g, '').toLowerCase();
}

/** 取 data: URL 的 MIME（小写）；不是 data: URL 或缺少 MIME 返回 null。 */
export function dataUrlMime(url: string): string | null {
  if (!url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  const meta = comma < 0 ? url.slice(5) : url.slice(5, comma);
  const mime = (meta.split(';')[0] ?? '').trim().toLowerCase();
  return mime === '' ? null : mime;
}

export function isSafeMediaUrl(value: string): boolean {
  const url = compactUrl(value);
  if (url === '') return true;
  if (url.startsWith('#') || url.startsWith('blob:')) return true;
  if (!url.startsWith('data:')) return false;
  const mime = dataUrlMime(url);
  if (mime === null) return false;
  return SAFE_IMAGE_MIMES.has(mime) || SAFE_AV_MIMES.has(mime);
}

export function isSafeCssUrl(value: string): boolean {
  const url = compactUrl(value);
  if (url === '' || url.startsWith('#') || url.startsWith('blob:')) return true;
  if (!url.startsWith('data:')) return false;
  const mime = dataUrlMime(url);
  if (mime === null) return false;
  // SVG 在 CSS 背景里同样可以执行脚本 / 外链，明确拒绝。
  return SAFE_IMAGE_MIMES.has(mime) || SAFE_FONT_MIMES.has(mime);
}

/** CSS 里的危险函数：可外链资源或求值，整体抹掉。 */
const BLOCKED_CSS_FUNCTIONS: ReadonlySet<string> = new Set([
  'expression',
  'image-set',
  '-webkit-image-set',
  'src',
  'cross-fade',
  'element',
]);

function isCssIdentStart(ch: string): boolean {
  return /[A-Za-z_-]/.test(ch);
}

function isCssIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_-]/.test(ch);
}

function findClosingParen(text: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) break;
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 解码 CSS 转义（`\72` / `\69 ` / `\x`），字符串内的转义保持原样。浏览器会
 * 先解码转义再解析关键字，所以 `u\72 l(...)` 等价于 `url(...)`、`@\69 mport`
 * 等价于 `@import`；消毒前必须先做这一步，否则正则会被转义绕过。
 */
function decodeCssEscapesOnce(input: string): string {
  let out = '';
  let quote: string | null = null;
  let i = 0;
  while (i < input.length) {
    const ch = input[i] ?? '';
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < input.length) {
        out += input[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      let j = i + 1;
      let hex = '';
      while (j < input.length && hex.length < 6 && /[0-9a-fA-F]/.test(input[j] ?? '')) {
        hex += input[j];
        j += 1;
      }
      if (hex !== '') {
        // 六位十六进制转义后可跟一个空白作为分隔符。
        if (j < input.length && /[\s]/.test(input[j] ?? '')) j += 1;
        const code = Number.parseInt(hex, 16);
        if (
          !Number.isFinite(code) ||
          code <= 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          out += '\uFFFD';
        } else {
          out += String.fromCodePoint(code);
        }
        i = j;
        continue;
      }
      if (i + 1 < input.length) {
        out += input[i + 1] ?? '';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 循环解码到不动点：消毒后的 CSS 会原样交给浏览器，浏览器只解一层转义，
 * 如果只解一层就输出，`\\75 rl(...)`（首层解出 `\75 rl(`）会在浏览器里再解
 * 成 `url(...)` 绕过。循环解码让所有可被浏览器再次解读的转义在检测前就暴露。
 */
export function decodeCssEscapes(input: string): string {
  let current = input;
  // 每轮只要发生变化长度就严格变短（转义至少 2 字符变 1 字符）；连续反斜杠每轮
  // 减半，log2(n)+1 轮必达不动点。若异常输入超出上限仍未收敛，返回空串失败关闭。
  const maxRounds = Math.max(16, Math.ceil(Math.log2(input.length + 1)) + 8);
  for (let round = 0; round < maxRounds; round += 1) {
    const next = decodeCssEscapesOnce(current);
    if (next === current) return next;
    if (next.length >= current.length) return '';
    current = next;
  }
  return '';
}

function stripCssComments(input: string): string {
  let out = '';
  let quote: string | null = null;
  let i = 0;
  while (i < input.length) {
    const ch = input[i] ?? '';
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < input.length) {
        out += input[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 扫描 CSS 函数调用（识别标识符后的 `(` 与配对括号），允许回调替换或保留。 */
function transformCssFunctions(
  css: string,
  onCall: (name: string, args: string, raw: string) => string | null,
): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < css.length) {
    const ch = css[i] ?? '';
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < css.length) {
        out += css[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (isCssIdentStart(ch)) {
      let j = i + 1;
      while (j < css.length && isCssIdentPart(css[j] ?? '')) j += 1;
      let k = j;
      while (k < css.length && /\s/.test(css[k] ?? '')) k += 1;
      if (css[k] === '(') {
        const close = findClosingParen(css, k);
        if (close > 0) {
          const name = css.slice(i, j).toLowerCase();
          const raw = css.slice(i, close + 1);
          const args = css.slice(k + 1, close);
          const replaced = onCall(name, args, raw);
          if (replaced !== null) {
            out += replaced;
          } else if (name === 'url') {
            out += raw;
          } else {
            // 其他函数（如 linear-gradient / var）内部仍可能嵌 url()，递归净化参数。
            out += `${css.slice(i, k)}(${transformCssFunctions(args, onCall)})`;
          }
          i = close + 1;
          continue;
        }
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 通用 CSS 文本净化（inline style / 第三方生成的 style 标签）：
 * 1. 先解码 CSS 转义，去掉注释；
 * 2. 移除 @import / @charset / @namespace / @font-face；
 * 3. 抹掉 expression / image-set / src / cross-fade / element 等危险函数；
 * 4. 逐个检查 url()，只放行安全 data 光栅图片 / data 字体 / blob / 锚点；
 * 5. 去掉 behavior / -moz-binding / javascript: 与 fixed/sticky 定位。
 */
export function sanitizeCssText(css: string): string {
  if (css === '') return '';
  let out = stripCssComments(decodeCssEscapes(css));
  out = out.replace(/@(?:import|charset|namespace)\b[^;]*(?:;|$)/gi, '');
  out = out.replace(/@font-face\b[^{;]*(?:\{[^{}]*\})?/gi, '');
  out = transformCssFunctions(out, (name, args) => {
    if (BLOCKED_CSS_FUNCTIONS.has(name)) return 'x-blocked()';
    if (name === 'url') return isSafeCssUrl(args) ? null : 'url("")';
    return null;
  });
  out = out
    .replace(/\b(?:behavior|-moz-binding)\s*:/gi, 'x-blocked:')
    .replace(/\bjavascript\s*:/gi, '')
    .replace(/\bposition\s*:\s*(?:fixed|sticky)\b/gi, 'position: static');
  return out;
}

/* -------------------------------------------------------------------------- */
/* docx 样式表：按规则解析 + 白名单 + 作用域前缀，彻底避免污染宿主 UI          */
/* -------------------------------------------------------------------------- */

const DOCX_SCOPE_SELECTOR = '.docx-preview-body';
// 只允许元素 / 类 / id / 通配符、后代与子代组合符、以及伪类（`:`）；拒绝
// `{ } ; @ " ' \ ( ) [ ]` 等能跳出规则或改变解析的字符。
const SAFE_DOCX_SELECTOR = /^[A-Za-z0-9_.#\-:>+~*\s]+$/;
const BLOCKED_DOCX_PROPERTIES: ReadonlySet<string> = new Set(['behavior', '-moz-binding']);

function isSafeDocxSelector(selector: string): boolean {
  if (selector === '') return false;
  return SAFE_DOCX_SELECTOR.test(selector);
}

function splitCssTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let paren = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? '';
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      paren += 1;
      continue;
    }
    if (ch === ')') {
      if (paren > 0) paren -= 1;
      continue;
    }
    if (ch === delimiter && paren === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function findNextOutsideStrings(input: string, from: number, target: string): number {
  let quote: string | null = null;
  for (let i = from; i < input.length; i += 1) {
    const ch = input[i] ?? '';
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === target) return i;
  }
  return -1;
}

function findMatchingBrace(input: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i] ?? '';
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function sanitizeDocxValue(prop: string, rawValue: string): string | null {
  const value = rawValue.trim();
  if (value === '') return null;
  // 值里不能出现花括号（防止提前闭合规则）；`<` / `>` 可能出现在 content 字符串里，保留。
  if (/[{}]/.test(value)) return null;
  if (/@import\b/i.test(value)) return null;
  if (/\b(?:behavior|-moz-binding)\s*:/i.test(value)) return null;
  if (/\bjavascript\s*:/i.test(value)) return null;
  if (prop === 'position' && /^(?:fixed|sticky)\b/i.test(value)) return null;
  let blocked = false;
  transformCssFunctions(value, (name, args) => {
    if (BLOCKED_CSS_FUNCTIONS.has(name)) {
      blocked = true;
      return null;
    }
    if (name === 'url' && !isSafeCssUrl(args)) {
      blocked = true;
      return null;
    }
    return null;
  });
  if (blocked) return null;
  return value.replace(/\s*!important\s*$/i, '').trim();
}

function sanitizeDocxDeclarations(body: string): string[] {
  const decls: string[] = [];
  for (const part of splitCssTopLevel(body, ';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    if (!/^(?:--[a-z0-9_-]+|[a-z-]+)$/.test(prop)) continue;
    if (BLOCKED_DOCX_PROPERTIES.has(prop)) continue;
    const value = sanitizeDocxValue(prop, part.slice(colon + 1));
    if (value === null) continue;
    decls.push(`${prop}: ${value}`);
  }
  return decls;
}

/**
 * docx-preview 生成的样式表消毒：先解码转义与去注释，再逐条规则解析——
 * 丢弃全部 at-rule（@font-face / @page / @media 等），选择器白名单校验后
 * 统一加上预览容器作用域前缀（`.docx-preview-body ...`），声明按属性名与
 * 值校验、拒绝外链 url 与危险函数。这样文档里的 styleId / 颜色值无法拼出
 * 命中宿主元素的选择器，也无法用 `}` 提前闭合规则。
 */
export function sanitizeDocxStyleSheet(
  css: string,
  scopeSelector: string = DOCX_SCOPE_SELECTOR,
): string {
  if (css === '') return '';
  const text = stripCssComments(decodeCssEscapes(css));
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s;}]/.test(text[i] ?? '')) i += 1;
    if (i >= text.length) break;
    if (text[i] === '@') {
      // at-rule：`@import ...;` 这类语句型跳到分号，`@font-face { ... }` 这类块型
      // 连同整块一起丢弃（不信任文档字体 / 页面 / 媒体规则）。
      const semi = findNextOutsideStrings(text, i, ';');
      const brace = findNextOutsideStrings(text, i, '{');
      if (brace < 0 && semi < 0) break;
      if (semi >= 0 && (brace < 0 || semi < brace)) {
        i = semi + 1;
        continue;
      }
      const closeAt = findMatchingBrace(text, brace);
      if (closeAt < 0) break;
      i = closeAt + 1;
      continue;
    }
    const open = findNextOutsideStrings(text, i, '{');
    if (open < 0) break;
    const prelude = text.slice(i, open).trim();
    const close = findMatchingBrace(text, open);
    if (close < 0) break;
    const body = text.slice(open + 1, close);
    i = close + 1;
    if (prelude === '') continue;
    const selectors = splitCssTopLevel(prelude, ',')
      .map((s) => s.trim())
      .filter(isSafeDocxSelector);
    if (selectors.length === 0) continue;
    const decls = sanitizeDocxDeclarations(body);
    if (decls.length === 0) continue;
    out.push(`${selectors.map((s) => `${scopeSelector} ${s}`).join(', ')} { ${decls.join('; ')} }`);
  }
  return out.join('\n');
}

/** 与 Element 兼容的最小子树接口（便于在无 DOM 的测试里构造假节点）。 */
export interface SanitizableElement {
  tagName: string;
  children: ArrayLike<SanitizableElement>;
  getAttributeNames(): string[];
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  setAttribute(name: string, value: string): void;
  remove(): void;
  textContent: string | null;
}

export interface SanitizableRoot {
  children: ArrayLike<SanitizableElement>;
}

/**
 * 原地清理已渲染的 DOM 子树：移除危险标签（连同其整体）、事件属性与危险 URL，
 * 风格/CSS 文本走 `sanitizeCssText`。不动 canvas 内容与节点结构，适合 pptx 预览。
 */
export function sanitizeRenderedDom(root: SanitizableRoot): void {
  const nodes: SanitizableElement[] = [];
  const collect = (parent: SanitizableRoot): void => {
    for (let i = 0; i < parent.children.length; i += 1) {
      const child = parent.children[i];
      if (child === undefined) continue;
      nodes.push(child);
      collect(child);
    }
  };
  collect(root);

  for (const el of nodes) {
    const tag = el.tagName.toLowerCase();
    if (DANGEROUS_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === 'style') {
      if (el.children.length === 0 && el.textContent !== null) {
        el.textContent = sanitizeCssText(el.textContent);
      }
    }
    const attributes = el.getAttributeNames();
    for (const rawName of attributes) {
      const name = rawName.toLowerCase();
      if (name.startsWith('on') || STRIP_ATTRS.has(name)) {
        el.removeAttribute(rawName);
        continue;
      }
      if (name === 'style') {
        const value = el.getAttribute(rawName) ?? '';
        const cleaned = sanitizeCssText(value);
        if (cleaned !== value) el.setAttribute(rawName, cleaned);
        continue;
      }
      if (!URL_ATTRS.has(name)) continue;
      const value = el.getAttribute(rawName) ?? '';
      if (tag === 'a' || tag === 'area') {
        // 预览里的链接不让点：避免把应用主窗口导航走。
        el.removeAttribute(rawName);
        continue;
      }
      if (tag === 'use' && (name === 'href' || name === 'xlink:href')) {
        if (!compactUrl(value).startsWith('#')) el.removeAttribute(rawName);
        continue;
      }
      if (
        (name === 'src' || name === 'href' || name === 'xlink:href' || name === 'poster') &&
        MEDIA_TAGS.has(tag)
      ) {
        if (!isSafeMediaUrl(value)) el.removeAttribute(rawName);
        continue;
      }
      el.removeAttribute(rawName);
    }
  }
}

export const PREVIEW_PURIFY_CONFIG: Record<string, unknown> = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  FORBID_TAGS: [...DANGEROUS_TAGS],
  FORBID_ATTR: ['srcdoc', 'formaction', 'srcset', 'ping', 'background', 'lowsrc', 'dynsrc'],
  ALLOW_DATA_ATTR: false,
};

export interface HtmlPurifier {
  sanitize(html: string, config?: Record<string, unknown>): string;
}

/**
 * 消毒不可信 Office 渲染出的 HTML 字符串：先过 DOMPurify，再在 detached 容器上
 * 走 DOM 清理（补掉 style 里的外部 url / 链接 href 等）。浏览器外（测试）只跑
 * DOMPurify 一步。
 */
export async function sanitizePreviewHtml(html: string, purifier?: HtmlPurifier): Promise<string> {
  const active: HtmlPurifier | undefined =
    purifier ?? ((await import('dompurify')).default as unknown as HtmlPurifier);
  if (active === undefined || typeof active.sanitize !== 'function') {
    throw new Error('HTML sanitizer unavailable');
  }
  const cleaned = active.sanitize(html, PREVIEW_PURIFY_CONFIG);
  if (typeof document === 'undefined') return cleaned;
  const container = document.createElement('div');
  container.innerHTML = cleaned;
  sanitizeRenderedDom(container as unknown as SanitizableRoot);
  return container.innerHTML;
}
