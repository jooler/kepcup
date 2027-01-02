/**
 * 实研派「写长文」投稿的排版纯逻辑（无网络、无文件系统）：解析正文 HTML → 按页面尺寸
 * 排版 / 分页 → 生成每一页的 HTML 文档（封面页 + 正文页），并序列化 `publishExt`。
 *
 * 对齐官方桌面端 `app/desktop/src/utils/publish/longform*.ts` 与
 * `features/publish/longform/LongformPages.tsx`（页面尺寸与样式从那里逐项抄来）：
 * - 逻辑画布 375×500（3:4）；正文可用区 = 375-24×2 宽 × 500-28-46 高（上下 28 / 页脚 46）；
 * - 出图走 KepCup 桌面端应用内置渲染桥（`render.mjs`）：375×500 逻辑像素、scale=3 → 1125×1500 PNG；
 * - 第 1 页为封面（`clear` 模板），正文最多 53 页（含封面共 54 页 = 后端 images 上限）；
 * - `content` 存**原文纯文本**（不能是 HTML，否则详情页会被判成旧 HTML 帖导致正文与图片重复），
 *   `publishExt` 存 `{v:1, source:'desktop-longform', categoryId, declareOriginal, allowCopy,
 *   summary, longform:{templateId, paletteId, fontId, titleColor, coverMode, rawText, ...}}`。
 *
 * 与官方（浏览器内离屏 DOM 实测高度）的差别：这里没有 DOM 可测，改为按字符宽度经验值
 * 自行折行并累加行高；折行宽度带安全系数（估宽 > 实宽），分页时再预留几像素，所以
 * 页面只会「略松」而不会溢出被裁掉。无法拆分的块（列表 / 引用 / 代码块 / 表格）整块
 * 放不下时另起一页并按比例缩小（下限 0.5），仍然放不下就直接报错请用户精简。
 */
import { PUBLISH_EXT_MAX, ToolError, normalizeCollectionId } from './lib.mjs';

/** 逻辑画布（CSS px）：与官方 LongformPages.module.css 的 375×500 一致。 */
export const LONGFORM_PAGE_WIDTH = 375;
export const LONGFORM_PAGE_HEIGHT = 500;
/** 正文页四边：左右 24、上 28、下 46（页脚占 30 + 下边距 16）。 */
export const LONGFORM_CONTENT_WIDTH = LONGFORM_PAGE_WIDTH - 24 * 2;
export const LONGFORM_CONTENT_HEIGHT = LONGFORM_PAGE_HEIGHT - 28 - 46;
/** 估算折行 / 行高会带来亚像素误差，分页时每页少用 4px。 */
export const LONGFORM_SAFE_CONTENT_HEIGHT = LONGFORM_CONTENT_HEIGHT - 4;

export const LONGFORM_MAX_IMAGES = 54;
export const LONGFORM_MAX_CONTENT_PAGES = LONGFORM_MAX_IMAGES - 1;
export const LONGFORM_SUMMARY_MAX = 500;
export const LONGFORM_PUBLISH_EXT_SOURCE = 'desktop-longform';
export const LONGFORM_TEMPLATE_ID = 'clear';
export const LONGFORM_PALETTE_ID = 'white';
export const LONGFORM_FONT_ID = 'sans';
/** 渲染桥只接受 1–3 的整数缩放：375×500 × 3 → 1125×1500（官方导出 1080×1440，同为 3:4）。 */
export const LONGFORM_RENDER_SCALE = 3;
/** 单个不可拆块放不下时的最小缩放（官方 MIN_OVERFLOW_SCALE）。 */
export const MIN_OVERFLOW_SCALE = 0.5;
/** 标题与下一块保持同页时预留的最小高度（官方 KEEP_WITH_NEXT_RESERVE）。 */
export const KEEP_WITH_NEXT_RESERVE = 48;

/** 官方默认配色 white（longformTheme.ts）。 */
const PALETTE = {
  bg: '#ffffff',
  surface: '#f6f7f8',
  title: '#111111',
  body: '#2b2b2b',
  muted: '#8a8f98',
  accent: '#2f6fd0',
  border: '#e8eaed',
};

/** 官方默认字体 sans（只用系统字体栈，不加载远程字体）。 */
const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif';
const MONO_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "PingFang SC", monospace';

const BODY_FONT_SIZE = 15;
const BODY_LINE_HEIGHT = 1.75;
const BODY_LINE_PX = BODY_FONT_SIZE * BODY_LINE_HEIGHT;
const PARAGRAPH_MARGIN = Number((0.7 * BODY_FONT_SIZE).toFixed(2));

/** 折行宽度安全系数：估宽一律放大，宁可每行少排几个字也不让浏览器排溢出。 */
const WIDTH_SAFETY = 1.06;

const CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:${PALETTE.bg}}
.page{position:relative;width:${LONGFORM_PAGE_WIDTH}px;height:${LONGFORM_PAGE_HEIGHT}px;overflow:hidden;background:var(--lf-bg);color:var(--lf-body);font-family:var(--lf-font-body)}
.pageInner{position:absolute;top:28px;right:24px;bottom:46px;left:24px;display:flex;flex-direction:column;overflow:hidden}
.pageFooter{position:absolute;right:24px;bottom:14px;left:24px;display:flex;align-items:center;justify-content:space-between;height:22px;color:var(--lf-muted);font-family:var(--lf-font-body);font-size:11px;line-height:1}
.footerLabel{overflow:hidden;max-width:70%;text-overflow:ellipsis;white-space:nowrap}
.footerNumber{flex:0 0 auto;font-variant-numeric:tabular-nums}
.block{flex:0 0 auto;min-width:0}
.prose{color:var(--lf-body);font-family:var(--lf-font-body);font-size:${BODY_FONT_SIZE}px;line-height:${BODY_LINE_HEIGHT};word-break:break-word;overflow-wrap:anywhere}
.prose h1,.prose h2,.prose h3,.prose h4,.prose h5,.prose h6{margin:0;color:var(--lf-title);font-family:var(--lf-font-title);font-weight:700;line-height:1.32}
.prose p{margin:0}
.prose strong,.prose b{color:var(--lf-title);font-weight:700}
.prose em,.prose i{font-style:italic}
.prose u{text-decoration:underline}
.prose s,.prose strike,.prose del{text-decoration:line-through}
.prose a{color:var(--lf-accent);text-decoration:underline}
.prose ul,.prose ol{margin:0;padding-left:1.4em}
.prose li{margin:0.18em 0}
.prose li p{margin:0}
.prose blockquote{margin:0;padding:0.2em 0 0.2em 0.9em;border-left:3px solid var(--lf-accent);color:var(--lf-muted)}
.prose blockquote p{margin:0}
.prose code{padding:1px 4px;border-radius:3px;background:var(--lf-surface);font-family:${MONO_STACK};font-size:0.88em}
.prose pre{margin:0;padding:10px 12px;overflow:hidden;border:1px solid var(--lf-border);border-radius:6px;background:var(--lf-surface);font-family:${MONO_STACK};font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-all}
.prose pre code{padding:0;background:transparent;font-size:inherit}
.prose table{width:100%;margin:0;border-collapse:collapse;font-size:12px;line-height:1.5;table-layout:fixed}
.prose th,.prose td{padding:4px 6px;border:1px solid var(--lf-border);text-align:left;vertical-align:top;word-break:break-word;overflow-wrap:anywhere}
.prose th{background:var(--lf-surface);color:var(--lf-title);font-weight:600}
.prose hr{margin:0;border:none;border-top:1px solid var(--lf-border)}
.cover{display:flex;flex-direction:column;padding:36px 30px 28px}
.cover h1{margin:0;color:var(--lf-title);font-family:var(--lf-font-title);font-weight:700}
.cover p{margin:0}
.clear{padding-top:44px}
.clearAccent{width:56px;height:8px;margin-bottom:22px;border-radius:4px;background:var(--lf-accent)}
.clearKicker{margin-bottom:14px;color:var(--lf-muted);font-size:12px;font-weight:600;letter-spacing:0.14em}
.clearTitle{display:-webkit-box;overflow:hidden;font-size:38px;line-height:1.22;letter-spacing:-0.01em;-webkit-line-clamp:4;-webkit-box-orient:vertical}
.clearSummary{display:-webkit-box;margin-top:18px;overflow:hidden;color:var(--lf-muted);font-size:15px;line-height:1.7;-webkit-line-clamp:3;-webkit-box-orient:vertical}
.coverFooter{display:flex;justify-content:space-between;margin-top:auto;padding-top:16px;color:var(--lf-muted);font-size:12px}
.customCover{display:flex;align-items:center;justify-content:center;background:#000}
.customCoverImage{display:block;width:100%;height:100%;object-fit:cover}
`.trim();

const PAGE_VARS = `--lf-bg:${PALETTE.bg};--lf-surface:${PALETTE.surface};--lf-title:${PALETTE.title};--lf-body:${PALETTE.body};--lf-muted:${PALETTE.muted};--lf-accent:${PALETTE.accent};--lf-border:${PALETTE.border};--lf-font-title:${FONT_STACK};--lf-font-body:${FONT_STACK}`;

// --- 基础工具 ---------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
};

/** @param {string} value */
export function decodeEntities(value) {
  return String(value ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const key = body.toLowerCase();
    return key in NAMED_ENTITIES ? NAMED_ENTITIES[key] : match;
  });
}

/** @param {string} value */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- 极简 HTML 解析（输入是 sanitize-html 清洗后的规范 HTML） ------------------

const VOID_TAGS = new Set(['br', 'hr', 'img']);

/**
 * @typedef {{ tag: string, attrs: Record<string, string>, children: Array<HtmlNode> }} HtmlElement
 * @typedef {{ text: string }} HtmlText
 * @typedef {HtmlElement | HtmlText} HtmlNode
 */

/** @param {string} raw */
function parseAttrs(raw) {
  /** @type {Record<string, string>} */
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

/** @param {string} source @param {number} from */
function findTagEnd(source, from) {
  let quote = '';
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * 解析 HTML 为极简节点树（不处理注释 / doctype；不闭合的标签由 close 时向上找匹配）。
 * @param {string} html
 * @returns {{ tag: string, attrs: Record<string, string>, children: HtmlNode[] }}
 */
export function parseHtml(html) {
  const source = String(html ?? '');
  const root = { tag: '#root', attrs: {}, children: [] };
  /** @type {Array<{ tag: string, attrs: Record<string, string>, children: HtmlNode[] }>} */
  const stack = [root];
  const pushText = (text) => {
    if (text === '') return;
    const top = stack[stack.length - 1];
    const last = top.children[top.children.length - 1];
    if (last !== undefined && 'text' in last) last.text += decodeEntities(text);
    else top.children.push({ text: decodeEntities(text) });
  };
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      pushText(source.slice(i));
      break;
    }
    if (lt > i) pushText(source.slice(i, lt));
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    const gt = findTagEnd(source, lt + 1);
    if (gt === -1) {
      pushText(source.slice(lt));
      break;
    }
    const inner = source.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (inner === '') continue;
    if (inner.startsWith('/')) {
      const name = inner.slice(1).trim().toLowerCase();
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth].tag === name) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner;
    const match = /^([A-Za-z][A-Za-z0-9]*)([\s\S]*)$/.exec(body);
    if (match === null) continue;
    const tag = match[1].toLowerCase();
    const node = { tag, attrs: parseAttrs(match[2] ?? ''), children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(node);
  }
  return root;
}

/** @param {HtmlElement} node */
function serializeNode(node) {
  const attrs = Object.entries(node.attrs)
    .map(([key, value]) => ` ${key}="${escapeHtml(value)}"`)
    .join('');
  if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrs}>`;
  return `<${node.tag}${attrs}>${node.children.map(serializeChild).join('')}</${node.tag}>`;
}

/** @param {HtmlNode} node */
function serializeChild(node) {
  return 'text' in node ? escapeHtml(node.text) : serializeNode(node);
}

/** @param {HtmlElement} node */
function textContent(node) {
  let out = '';
  for (const child of node.children) {
    out += 'text' in child ? child.text : child.tag === 'br' ? '\n' : textContent(child);
  }
  return out;
}

// --- 行内片段（token）与折行测量 ---------------------------------------------

const INLINE_TAGS = new Set([
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'strike',
  'del',
  'ins',
  'code',
  'a',
  'span',
  'sup',
  'sub',
]);
const BLOCK_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'blockquote',
  'pre',
  'table',
  'hr',
  'div',
  'figure',
  'figcaption',
  'section',
]);

/**
 * 把行内节点摊平成 token：`{ text, chain }` 或 `{ br: true, chain }`。
 * chain 是该文本外层的行内标签栈（用于重建 HTML 与判断粗体 / 等宽）。
 * @param {HtmlNode[]} nodes
 * @param {Array<{ tag: string, attrs: Record<string, string> }>} chain
 * @returns {Array<{ text?: string, br?: boolean, chain: Array<{ tag: string, attrs: Record<string, string> }> }>}
 */
function inlineTokens(nodes, chain = []) {
  /** @type {any[]} */
  const tokens = [];
  for (const node of nodes) {
    if ('text' in node) {
      if (node.text !== '') tokens.push({ text: node.text, chain });
      continue;
    }
    if (node.tag === 'br') {
      tokens.push({ br: true, chain });
      continue;
    }
    if (node.tag === 'img') continue;
    const nextChain = INLINE_TAGS.has(node.tag)
      ? [...chain, { tag: node.tag, attrs: node.attrs }]
      : chain;
    tokens.push(...inlineTokens(node.children, nextChain));
  }
  return tokens;
}

/** @param {Array<{ tag: string, attrs: Record<string, string> }>} chain @param {string} inner */
function wrapChain(chain, inner) {
  let out = inner;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const { tag, attrs } = chain[index];
    let attrText = '';
    if (tag === 'a' && typeof attrs.href === 'string' && attrs.href !== '') {
      attrText += ` href="${escapeHtml(attrs.href)}"`;
    }
    if (typeof attrs.style === 'string' && attrs.style !== '') {
      attrText += ` style="${escapeHtml(attrs.style)}"`;
    }
    out = `<${tag}${attrText}>${out}</${tag}>`;
  }
  return out;
}

/** @param {Array<{ text?: string, br?: boolean, chain: Array<{ tag: string, attrs: Record<string, string> }> }>} tokens */
function tokensToHtml(tokens) {
  let out = '';
  for (const token of tokens) {
    if (token.br === true) out += '<br>';
    else out += wrapChain(token.chain ?? [], escapeHtml(token.text ?? ''));
  }
  return out;
}

/** @param {number} cp */
function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** 西文字符的相对 em 宽（经验值，已按 PingFang / SF 略放大）。 */
function asciiEm(ch) {
  if (ch === ' ') return 0.3;
  if ('il.,:;!|\'"`()[]{}-'.includes(ch)) return 0.34;
  if (ch >= '0' && ch <= '9') return 0.58;
  if (ch === 'm' || ch === 'w') return 0.84;
  if (ch === 'M' || ch === 'W') return 0.9;
  if (ch >= 'A' && ch <= 'Z') return 0.7;
  if (ch >= 'a' && ch <= 'z') return 0.56;
  return 0.6;
}

/**
 * @param {string} value
 * @param {{ fontSize: number, bold?: boolean, mono?: boolean }} style
 */
function measureText(value, style) {
  let em = 0;
  for (const ch of value) {
    if (style.mono === true) em += isWideCodePoint(ch.codePointAt(0)) ? 1 : 0.6;
    else em += isWideCodePoint(ch.codePointAt(0)) ? 1 : asciiEm(ch);
  }
  const factor = (style.mono === true ? 1.02 : WIDTH_SAFETY) * (style.bold === true ? 1.06 : 1);
  return em * style.fontSize * factor;
}

/** @param {Array<{ tag: string, attrs: Record<string, string> }>} chain */
function tokenStyle(chain, baseFontSize) {
  let bold = false;
  let mono = false;
  for (const item of chain ?? []) {
    if (item.tag === 'strong' || item.tag === 'b') bold = true;
    if (item.tag === 'code') mono = true;
    if (item.tag === 'span' && /font-weight\s*:\s*(?:bold|[6-9]00)/i.test(item.attrs.style ?? '')) {
      bold = true;
    }
  }
  return { fontSize: mono ? baseFontSize * 0.88 : baseFontSize, bold, mono };
}

/** 把文本切成折行单位：中日韩字符单字、空格单独成单位、西文按词。 */
function splitUnits(value) {
  const units = [];
  let word = '';
  const flush = () => {
    if (word !== '') {
      units.push(word);
      word = '';
    }
  };
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (isWideCodePoint(cp)) {
      flush();
      units.push(ch);
    } else if (ch === ' ') {
      flush();
      units.push(' ');
    } else {
      word += ch;
    }
  }
  flush();
  return units;
}

/**
 * 按可用宽度把 token 折成若干行（每行仍是 token 数组，可再 tokensToHtml）。
 * @param {any[]} tokens
 * @param {number} maxWidth
 * @param {{ fontSize: number, lineHeight?: number }} base
 * @returns {any[][]}
 */
function wrapTokens(tokens, maxWidth, base) {
  /** @type {any[][]} */
  const lines = [[]];
  let line = lines[0];
  let lineWidth = 0;
  const newLine = () => {
    lines.push([]);
    line = lines[lines.length - 1];
    lineWidth = 0;
  };
  const hasContent = () =>
    line.some((token) => (token.br !== true ? String(token.text ?? '').trim() !== '' : true));
  for (const token of tokens) {
    if (token.br === true) {
      line.push({ br: true, chain: [] });
      newLine();
      continue;
    }
    const style = tokenStyle(token.chain, base.fontSize);
    for (const unit of splitUnits(token.text ?? '')) {
      const width = measureText(unit, style);
      if (lineWidth + width > maxWidth && hasContent()) {
        newLine();
        if (unit === ' ') continue;
      }
      if (width > maxWidth) {
        let chunk = '';
        let chunkWidth = 0;
        for (const ch of unit) {
          const chWidth = measureText(ch, style);
          if (chunkWidth + chWidth > maxWidth && chunk !== '') {
            line.push({ text: chunk, chain: token.chain, style });
            newLine();
            chunk = '';
            chunkWidth = 0;
          }
          chunk += ch;
          chunkWidth += chWidth;
        }
        if (chunk !== '') {
          line.push({ text: chunk, chain: token.chain, style });
          lineWidth += chunkWidth;
        }
        continue;
      }
      line.push({ text: unit, chain: token.chain, style });
      lineWidth += width;
    }
  }
  return lines;
}

// --- 块级排版 ----------------------------------------------------------------

/** 每类块排版后的「片」：可跨页的段落行片 / 不可拆的整块。 */
/**
 * @typedef {{
 *   html: string,
 *   height: number,
 *   breakable?: boolean,
 *   keepWithNext?: boolean,
 *   label?: string,
 * }} LayoutPiece
 */

const HEADING_SIZES = { h1: 22, h2: 19, h3: 17, h4: 15, h5: 15, h6: 15 };

/** @param {HtmlElement} node */
function hasBlockChild(node) {
  return node.children.some((child) => !('text' in child) && BLOCK_TAGS.has(child.tag));
}

/**
 * 解析后的顶层节点 → 排版块（heading / paragraph / list / blockquote / code / table / hr）。
 * @param {HtmlNode[]} nodes
 * @returns {any[]}
 */
function collectBlocks(nodes) {
  /** @type {any[]} */
  const blocks = [];
  for (const node of nodes) {
    if ('text' in node) {
      const value = node.text.trim();
      if (value !== '') blocks.push({ kind: 'paragraph', tokens: [{ text: value, chain: [] }] });
      continue;
    }
    const tag = node.tag;
    if (tag in HEADING_SIZES) {
      blocks.push({ kind: 'heading', level: Number(tag[1]), tokens: inlineTokens(node.children) });
    } else if (tag === 'p') {
      blocks.push({ kind: 'paragraph', tokens: inlineTokens(node.children) });
    } else if (tag === 'ul' || tag === 'ol') {
      blocks.push({ kind: 'list', node });
    } else if (tag === 'blockquote') {
      const inner = collectBlocks(node.children);
      blocks.push({ kind: 'quote', node, inner });
    } else if (tag === 'pre') {
      blocks.push({ kind: 'code', node });
    } else if (tag === 'table') {
      blocks.push({ kind: 'table', node });
    } else if (tag === 'hr') {
      blocks.push({ kind: 'hr' });
    } else if (tag === 'div' || tag === 'figure' || tag === 'figcaption' || tag === 'section') {
      if (hasBlockChild(node)) blocks.push(...collectBlocks(node.children));
      else blocks.push({ kind: 'paragraph', tokens: inlineTokens(node.children) });
    } else if (INLINE_TAGS.has(tag)) {
      blocks.push({ kind: 'paragraph', tokens: inlineTokens([node]) });
    } else {
      blocks.push(...collectBlocks(node.children));
    }
  }
  return blocks;
}

/** 列表块的高度：逐项折行估算（li margin 0.18em×2，嵌套再缩进 1.4em）。 */
function measureList(node, depth = 0) {
  let height = 0;
  const width = Math.max(60, LONGFORM_CONTENT_WIDTH - 21 * (depth + 1));
  for (const child of node.children) {
    if ('text' in child) continue;
    if (child.tag !== 'li') continue;
    const inline = [];
    const nested = [];
    for (const part of child.children) {
      if (!('text' in part) && (part.tag === 'ul' || part.tag === 'ol')) nested.push(part);
      else inline.push(part);
    }
    const lines = wrapTokens(inlineTokens(inline), width, { fontSize: BODY_FONT_SIZE });
    const lineCount = Math.max(1, lines.filter((line) => line.length > 0).length);
    height += lineCount * BODY_LINE_PX + 0.36 * BODY_FONT_SIZE;
    for (const sub of nested) height += measureList(sub, depth + 1);
  }
  return height;
}

/** 代码块的高度：12px 等宽、行高 1.6、padding 10/12、边框 1px、word-break: break-all。 */
function measureCode(node) {
  const source = textContent(node).replace(/\n+$/, '');
  const rawLines = source.split('\n');
  const maxChars = Math.max(8, Math.floor(301 / (12 * 0.6 * 1.02)));
  let lineCount = 0;
  for (const line of rawLines) {
    const units = Array.from(line);
    let width = 0;
    let rows = 1;
    for (const ch of units) {
      const w = measureText(ch, { fontSize: 12, mono: true });
      if (width + w > 301 && width > 0) {
        rows += 1;
        width = 0;
      }
      width += w;
    }
    void maxChars;
    lineCount += rows;
  }
  return 10 + 10 + 2 + Math.max(1, lineCount) * (12 * 1.6);
}

/** 表格：按列等分宽度，逐格折行估算行高（12px / 行高 1.5 / 单元格 padding 4×6 / 边框 1px）。 */
function measureTable(node) {
  const rows = [];
  for (const child of node.children) {
    if ('text' in child) continue;
    if (child.tag === 'tr') rows.push(child);
    else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
      for (const tr of child.children) {
        if (!('text' in tr) && tr.tag === 'tr') rows.push(tr);
      }
    }
  }
  const columnCount = rows.reduce((max, row) => {
    const count = row.children.filter((cell) => !('text' in cell)).length;
    return Math.max(max, count);
  }, 0);
  const cols = Math.max(1, columnCount);
  const cellContentWidth = LONGFORM_CONTENT_WIDTH / cols - 12 - 1.5;
  let height = 0;
  for (const row of rows) {
    const cells = row.children.filter((cell) => !('text' in cell));
    let maxLines = 1;
    for (const cell of cells) {
      const tokens = inlineTokens(cell.children);
      const lines = wrapTokens(tokens, Math.max(12, cellContentWidth), { fontSize: 12 });
      maxLines = Math.max(maxLines, lines.length);
    }
    height += maxLines * 12 * 1.5 + 8 + 1;
  }
  return Math.max(height, 30) + 1;
}

/** @param {HtmlElement} node */
function measureQuote(node) {
  const inline = [];
  for (const child of node.children) {
    if ('text' in child) inline.push(child);
    else if (child.tag === 'p') inline.push(...child.children);
    else inline.push(child);
  }
  const width = LONGFORM_CONTENT_WIDTH - 3 - 0.9 * BODY_FONT_SIZE;
  const lines = wrapTokens(inlineTokens(inline), width, { fontSize: BODY_FONT_SIZE });
  const lineCount = Math.max(1, lines.length);
  return 2 * (0.2 * BODY_FONT_SIZE) + lineCount * BODY_LINE_PX;
}

/**
 * 排版块 → 可直接放进页面的片（每片自带高度；段落按行拆片，可跨页）。
 * @param {any[]} blocks
 * @returns {LayoutPiece[]}
 */
function blocksToPieces(blocks) {
  /** @type {LayoutPiece[]} */
  const pieces = [];
  for (const block of blocks) {
    if (block.kind === 'heading') {
      const fontSize = HEADING_SIZES[`h${block.level}`] ?? 15;
      const marginTop = 0.72 * fontSize;
      const marginBottom = 0.36 * fontSize;
      const lines = wrapTokens(block.tokens, LONGFORM_CONTENT_WIDTH, { fontSize });
      const lineCount = Math.max(1, lines.length);
      const lineHeight = fontSize * 1.32;
      pieces.push({
        html: `<h${block.level} style="margin:${marginTop.toFixed(2)}px 0 ${marginBottom.toFixed(2)}px">${tokensToHtml(block.tokens)}</h${block.level}>`,
        height: marginTop + lineCount * lineHeight + marginBottom,
        keepWithNext: true,
        label: 'heading',
      });
      continue;
    }
    if (block.kind === 'paragraph') {
      const lines = wrapTokens(block.tokens, LONGFORM_CONTENT_WIDTH, { fontSize: BODY_FONT_SIZE });
      const kept = lines.filter((line) => line.length > 0);
      if (kept.length === 0) continue;
      kept.forEach((line, index) => {
        const last = index === kept.length - 1;
        const marginBottom = last ? PARAGRAPH_MARGIN : 0;
        pieces.push({
          html: `<p style="margin:0 0 ${marginBottom}px">${tokensToHtml(line)}</p>`,
          height: BODY_LINE_PX + marginBottom,
          breakable: true,
          label: 'paragraph',
        });
      });
      continue;
    }
    if (block.kind === 'list') {
      const height = measureList(block.node) + PARAGRAPH_MARGIN;
      pieces.push({
        html: `<div style="margin:0 0 ${PARAGRAPH_MARGIN}px">${serializeNode(block.node)}</div>`,
        height,
        label: 'list',
      });
      continue;
    }
    if (block.kind === 'quote') {
      const height = measureQuote(block.node) + PARAGRAPH_MARGIN;
      pieces.push({
        html: `<div style="margin:0 0 ${PARAGRAPH_MARGIN}px">${serializeNode(block.node)}</div>`,
        height,
        label: 'quote',
      });
      continue;
    }
    if (block.kind === 'code') {
      const height = measureCode(block.node) + PARAGRAPH_MARGIN;
      pieces.push({
        html: `<div style="margin:0 0 ${PARAGRAPH_MARGIN}px">${serializeNode(block.node)}</div>`,
        height,
        label: 'code',
      });
      continue;
    }
    if (block.kind === 'table') {
      const height = measureTable(block.node) + PARAGRAPH_MARGIN;
      pieces.push({
        html: `<div style="margin:0 0 ${PARAGRAPH_MARGIN}px">${serializeNode(block.node)}</div>`,
        height,
        label: 'table',
      });
      continue;
    }
    if (block.kind === 'hr') {
      const margin = 0.9 * BODY_FONT_SIZE;
      pieces.push({
        html: `<hr style="margin:${margin}px 0">`,
        height: margin * 2 + 1,
        label: 'hr',
      });
    }
  }
  return pieces;
}

// --- 分页 --------------------------------------------------------------------

/**
 * 片 → 页（官方 paginateBlocks 的口径）：段落行片可填满后跨页；不可拆块放不下另起一页，
 * 单块高于一页时独占一页并按比例缩小（下限 0.5）；标题为下一块预留 48px 保持同页。
 * @param {LayoutPiece[]} pieces
 * @param {{ contentHeight?: number }} [options]
 */
export function paginateLongformPieces(pieces, options = {}) {
  const contentHeight = options.contentHeight ?? LONGFORM_SAFE_CONTENT_HEIGHT;
  /** @type {Array<{ fragments: Array<{ html: string, scale: number }>, height: number }>} */
  const pages = [];
  /** @type {{ fragments: Array<{ html: string, scale: number }>, height: number } | null} */
  let current = null;
  let overflowBlocks = 0;
  const startPage = () => {
    current = { fragments: [], height: 0 };
    pages.push(current);
    return current;
  };
  const append = (fragment, height) => {
    const page = current ?? startPage();
    page.fragments.push(fragment);
    page.height += height;
  };
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index];
    const height = Number.isFinite(piece.height) && piece.height > 0 ? piece.height : 0;
    if (piece.breakable !== true) {
      let scale = 1;
      let effective = height;
      if (height > contentHeight) {
        scale = Math.max(MIN_OVERFLOW_SCALE, contentHeight / height);
        effective = height * scale;
        if (effective > contentHeight + 0.5) overflowBlocks += 1;
      }
      const next = pieces[index + 1];
      const keep =
        piece.keepWithNext === true && next !== undefined
          ? Math.min(KEEP_WITH_NEXT_RESERVE, next.height)
          : 0;
      if (current === null) startPage();
      if (current.fragments.length > 0 && current.height + effective + keep > contentHeight + 0.5) {
        startPage();
      }
      append({ html: piece.html, scale }, effective);
      continue;
    }
    if (height > contentHeight) {
      const scale = Math.max(MIN_OVERFLOW_SCALE, contentHeight / height);
      const effective = height * scale;
      if (effective > contentHeight + 0.5) overflowBlocks += 1;
      if (current === null) startPage();
      if (current.fragments.length > 0) startPage();
      append({ html: piece.html, scale }, effective);
      continue;
    }
    if (current === null) startPage();
    if (current.fragments.length > 0 && current.height + height > contentHeight + 0.5) {
      startPage();
    }
    append({ html: piece.html, scale: 1 }, height);
  }
  return { pages, overflowBlocks, totalPages: pages.length };
}

// --- 纯文本（content = 原文纯文本） ------------------------------------------

/**
 * 长文 HTML → 原文纯文本（与官方 longformPlainText 的块间换行口径一致：块级元素间换行、
 * li 前加 `- `、表格单元格用制表符分隔、代码块保留原始换行）。
 * @param {string} html
 */
export function htmlToPlainText(html) {
  const blocks = collectBlocks(parseHtml(html).children);
  /** @type {string[]} */
  const lines = [];
  const inlineText = (tokens) => {
    let out = '';
    for (const token of tokens ?? []) {
      if (token.br === true) out += '\n';
      else out += token.text ?? '';
    }
    return out;
  };
  const listText = (node, depth = 0) => {
    for (const child of node.children) {
      if ('text' in child || child.tag !== 'li') continue;
      const inline = [];
      const nested = [];
      for (const part of child.children) {
        if (!('text' in part) && (part.tag === 'ul' || part.tag === 'ol')) nested.push(part);
        else inline.push(part);
      }
      lines.push(`${'  '.repeat(depth)}- ${inlineText(inlineTokens(inline)).trim()}`);
      for (const sub of nested) listText(sub, depth + 1);
    }
  };
  const tableText = (node) => {
    for (const child of node.children) {
      if ('text' in child) continue;
      const row = child.tag === 'tr' ? child : null;
      if (row !== null) {
        const cells = row.children
          .filter((cell) => !('text' in cell))
          .map((cell) => textContent(cell).trim());
        lines.push(cells.join('\t'));
      } else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
        tableText(child);
      }
    }
  };
  for (const block of blocks) {
    if (block.kind === 'heading' || block.kind === 'paragraph') {
      const value = inlineText(block.tokens).trim();
      if (value !== '') lines.push(value);
    } else if (block.kind === 'list') {
      listText(block.node);
    } else if (block.kind === 'quote') {
      const value = textContent(block.node).trim();
      if (value !== '') lines.push(value);
    } else if (block.kind === 'code') {
      lines.push(textContent(block.node).replace(/\n+$/, ''));
    } else if (block.kind === 'table') {
      tableText(block.node);
    }
  }
  return lines
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 摘要自动兜底：用户没填 summary 时取正文纯文本前 N 字（详情页据 summary 非空判定长文帖）。
 * @param {string} plainText
 */
export function deriveLongformSummary(plainText) {
  const collapsed = String(plainText ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed === '') return '';
  const chars = Array.from(collapsed);
  if (chars.length <= 120) return collapsed;
  return `${chars.slice(0, 120).join('')}…`;
}

// --- 页面 HTML ---------------------------------------------------------------

/** @param {string} body */
function documentHtml(body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>longform page</title><style>${CSS}</style></head><body>${body}</body></html>`;
}

/**
 * 封面页 HTML（官方 clear 模板：强调色条 + 「LONGFORM · 长文」+ 大标题 + 摘要 + 作者 / 日期）。
 * @param {{ title: string, summary?: string, author?: string, dateText?: string }} input
 */
export function coverPageHtml(input) {
  const title = escapeHtml((input.title ?? '').trim() || '未命名文章');
  const summary = String(input.summary ?? '').trim();
  const author = String(input.author ?? '').trim();
  const dateText = String(input.dateText ?? '').trim();
  return documentHtml(
    `<div class="page cover clear" style="${PAGE_VARS}">` +
      '<div class="clearAccent"></div>' +
      '<div class="clearKicker">LONGFORM · 长文</div>' +
      `<h1 class="clearTitle">${title}</h1>` +
      (summary === '' ? '' : `<p class="clearSummary">${escapeHtml(summary)}</p>`) +
      `<div class="coverFooter">${author === '' ? '<span></span>' : `<span>${escapeHtml(author)}</span>`}${
        dateText === '' ? '' : `<span>${escapeHtml(dateText)}</span>`
      }</div>` +
      '</div>',
  );
}

/**
 * 自定义封面页 HTML（官方「自定义封面」模式：整页铺满用户上传的封面图，object-fit: cover）。
 * @param {string} dataUri
 */
export function customCoverPageHtml(dataUri) {
  return documentHtml(
    `<div class="page customCover" style="${PAGE_VARS}"><img class="customCoverImage" src="${escapeHtml(dataUri)}" alt=""></div>`,
  );
}

/**
 * 正文页 HTML：片段按缩放包裹后放进 .pageInner.prose，页脚是「作者 · 标题」与「页码/总页数」。
 * @param {{ fragments: Array<{ html: string, scale: number }>, pageNumber: number, totalPages: number, footerLabel: string }} input
 */
export function contentPageHtml(input) {
  const blocks = input.fragments
    .map((fragment) => {
      const style =
        fragment.scale !== 1
          ? ` style="width:${(100 / fragment.scale).toFixed(4)}%;transform:scale(${fragment.scale});transform-origin:top left"`
          : '';
      return `<div class="block"${style}>${fragment.html}</div>`;
    })
    .join('');
  return documentHtml(
    `<div class="page" style="${PAGE_VARS}">` +
      `<div class="pageInner prose">${blocks}</div>` +
      `<div class="pageFooter"><span class="footerLabel">${escapeHtml(input.footerLabel)}</span>` +
      `<span class="footerNumber">${input.pageNumber}/${input.totalPages}</span></div>` +
      '</div>',
  );
}

/**
 * 正文 HTML → 一套页面文档（封面 + 正文页；不含自定义封面，由调用方用 customCoverPageHtml 替换首页）。
 * @param {{
 *   title: string,
 *   contentHtml: string,
 *   summary?: string,
 *   author?: string,
 *   dateText?: string,
 * }} input
 */
export function layoutLongformDocument(input) {
  const blocks = collectBlocks(parseHtml(input.contentHtml).children);
  const pieces = blocksToPieces(blocks);
  const paginated = paginateLongformPieces(pieces);
  const totalPages = paginated.totalPages + 1;
  const footerLabel = [String(input.author ?? '').trim(), String(input.title ?? '').trim()]
    .filter((part) => part !== '')
    .join(' · ');
  /** @type {Array<{ role: 'cover' | 'content', pageNumber: number, html: string }>} */
  const pages = [
    {
      role: 'cover',
      pageNumber: 1,
      html: coverPageHtml({
        title: input.title,
        summary: input.summary,
        author: input.author,
        dateText: input.dateText,
      }),
    },
  ];
  paginated.pages.forEach((page, index) => {
    pages.push({
      role: 'content',
      pageNumber: index + 2,
      html: contentPageHtml({
        fragments: page.fragments,
        pageNumber: index + 2,
        totalPages,
        footerLabel,
      }),
    });
  });
  return {
    pages,
    contentPages: paginated.totalPages,
    totalPages,
    overflowBlocks: paginated.overflowBlocks,
  };
}

// --- publishExt --------------------------------------------------------------

/**
 * 序列化长文 publishExt；超 20000 字符按官方顺序裁剪：
 * 先丢 rawText（置 rawTextOmitted）→ 再丢 summary → 最后退化为 `{v:1, source}`。
 * @param {{
 *   categoryId: number | null,
 *   declareOriginal: boolean,
 *   allowCopy: boolean,
 *   summary: string,
 *   rawText: string,
 *   coverMode?: 'template' | 'custom',
 *   customCover?: { url: string, crop?: Record<string, unknown> } | null,
 *   pageHashes?: string[],
 * }} state
 */
export function serializeLongformPublishExt(state) {
  const customCover = state.coverMode === 'custom' && state.customCover ? state.customCover : null;
  /** @type {Record<string, unknown>} */
  const longform = {
    templateId: LONGFORM_TEMPLATE_ID,
    paletteId: LONGFORM_PALETTE_ID,
    fontId: LONGFORM_FONT_ID,
    titleColor: '',
    coverMode: customCover === null ? 'template' : 'custom',
    rawText: typeof state.rawText === 'string' ? state.rawText : '',
  };
  if (customCover !== null) {
    longform.customCover = {
      url: customCover.url,
      crop: customCover.crop ?? { ratio: '3:4', zoom: 1, offsetX: 0, offsetY: 0 },
    };
  }
  const hashes = (state.pageHashes ?? []).filter(
    (hash) => typeof hash === 'string' && hash.trim() !== '',
  );
  if (hashes.length > 0) longform.pageHashes = hashes.slice(0, LONGFORM_MAX_IMAGES);
  /** @type {Record<string, unknown>} */
  const full = {
    v: 1,
    source: LONGFORM_PUBLISH_EXT_SOURCE,
    categoryId: state.categoryId ?? null,
    // 仅在调用方显式给出布尔值时写入：新建投稿恒带（默认 false / true）；重提未传时不写，
    // 避免用 false / true 覆盖原帖语义（后端只认顶层字段，publishExt 原样落库）。
    ...(typeof state.declareOriginal === 'boolean'
      ? { declareOriginal: state.declareOriginal }
      : {}),
    ...(typeof state.allowCopy === 'boolean' ? { allowCopy: state.allowCopy } : {}),
    summary: (state.summary ?? '').trim(),
    longform,
  };
  const collectionId = normalizeCollectionId(state.collectionId);
  if (collectionId !== null) {
    full.collectionId = String(collectionId);
    const collectionName = (state.collectionName ?? '').trim();
    if (collectionName !== '') full.collectionName = collectionName.slice(0, 64);
  }
  let text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete longform.pageHashes;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  longform.rawText = '';
  longform.rawTextOmitted = true;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  full.summary = '';
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  // 极端裁剪对齐桌面端 longformPayload.ts：先丢自定义封面的裁切参数，再丢整个 customCover。
  const customCoverExt = /** @type {Record<string, unknown> | undefined} */ (longform.customCover);
  if (customCoverExt !== undefined && customCoverExt.crop !== undefined) {
    delete customCoverExt.crop;
    text = JSON.stringify(full);
    if (text.length <= PUBLISH_EXT_MAX) return text;
  }
  if (longform.customCover !== undefined) {
    delete longform.customCover;
    longform.coverMode = 'template';
    text = JSON.stringify(full);
    if (text.length <= PUBLISH_EXT_MAX) return text;
  }
  return JSON.stringify({ v: 1, source: LONGFORM_PUBLISH_EXT_SOURCE });
}

export const GALLERY_PUBLISH_EXT_SOURCE = 'desktop-gallery';
export const VIDEO_PUBLISH_EXT_SOURCE = 'desktop-video';
export const MARKET_PUBLISH_EXT_SOURCE = 'desktop-market';

/** publishExt 里合集 id 统一写字符串（与桌面端 serialize 结果一致），可选 collectionName ≤64。 */
function applyCollection(full, state) {
  const collectionId = normalizeCollectionId(state.collectionId);
  if (collectionId === null) return;
  full.collectionId = String(collectionId);
  const collectionName = (state.collectionName ?? '').trim();
  if (collectionName !== '') full.collectionName = collectionName.slice(0, 64);
}

/**
 * 序列化组图 publishExt（官方 `serializeGalleryPublishExt` 同形：v / source / activeIndex /
 * categoryId / declareOriginal / content / summary? / allowCopy? / collectionId? / images），
 * 超长按 images → content → summary 的顺序裁剪。
 * @param {{
 *   categoryId: number | null,
 *   declareOriginal: boolean,
 *   allowCopy: boolean,
 *   content: string,
 *   summary: string,
 *   images: string[],
 *   collectionId?: unknown,
 *   collectionName?: string,
 * }} state
 */
export function serializeGalleryPublishExt(state) {
  /** @type {Record<string, unknown>} */
  const full = {
    v: 1,
    source: GALLERY_PUBLISH_EXT_SOURCE,
    activeIndex: 0,
    categoryId: state.categoryId ?? null,
    ...(typeof state.declareOriginal === 'boolean'
      ? { declareOriginal: state.declareOriginal }
      : {}),
    content: state.content,
  };
  const summary = (state.summary ?? '').trim();
  if (summary !== '') full.summary = summary;
  if (state.allowCopy === false) full.allowCopy = false;
  applyCollection(full, state);
  if (state.images.length > 0) full.images = state.images;
  let text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.images;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.content;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.summary;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  return JSON.stringify({ v: 1, source: GALLERY_PUBLISH_EXT_SOURCE });
}

/**
 * 序列化视频 publishExt（对齐桌面端 serializeDesktopVideoPublishExt：
 * v / source / categoryId / content / summary? / allowCopy=false? / declareOriginal=true? /
 * cover? / videoWidth? / videoHeight? / collectionId? / collectionName?）。
 * 超长依次丢 content → summary → cover → 宽高 → 最小对象。
 */
export function serializeVideoPublishExt(state) {
  /** @type {Record<string, unknown>} */
  const full = {
    v: 1,
    source: VIDEO_PUBLISH_EXT_SOURCE,
    categoryId: state.categoryId ?? null,
    content: state.content,
  };
  const summary = (state.summary ?? '').trim();
  if (summary !== '') full.summary = summary;
  if (state.allowCopy === false) full.allowCopy = false;
  if (state.declareOriginal === true) full.declareOriginal = true;
  const coverUrl = (state.coverUrl ?? '').trim();
  if (/^https?:\/\//i.test(coverUrl)) full.cover = { url: coverUrl };
  if (Number.isSafeInteger(state.videoWidth) && state.videoWidth > 0) {
    full.videoWidth = state.videoWidth;
  }
  if (Number.isSafeInteger(state.videoHeight) && state.videoHeight > 0) {
    full.videoHeight = state.videoHeight;
  }
  applyCollection(full, state);
  let text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.content;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.summary;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.cover;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.videoWidth;
  delete full.videoHeight;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  return JSON.stringify({ v: 1, source: VIDEO_PUBLISH_EXT_SOURCE });
}

/**
 * 序列化市集 publishExt（对齐桌面端 serializeMarketPublishExt：
 * v / source / activeIndex / categoryId / declareOriginal / content / summary? /
 * allowCopy=false? / images? / demandAmount? / videoUrl? / videoWidth? / videoHeight? / coverUrl?）。
 * 市集不带 collectionId。
 */
export function serializeMarketPublishExt(state) {
  /** @type {Record<string, unknown>} */
  const full = {
    v: 1,
    source: MARKET_PUBLISH_EXT_SOURCE,
    activeIndex: 0,
    categoryId: state.categoryId ?? null,
    ...(typeof state.declareOriginal === 'boolean'
      ? { declareOriginal: state.declareOriginal }
      : {}),
    content: state.content,
  };
  const summary = (state.summary ?? '').trim();
  if (summary !== '') full.summary = summary;
  if (state.allowCopy === false) full.allowCopy = false;
  if (Array.isArray(state.images) && state.images.length > 0) full.images = state.images;
  if (typeof state.demandAmount === 'number' && Number.isFinite(state.demandAmount)) {
    full.demandAmount = state.demandAmount;
  }
  const videoUrl = (state.videoUrl ?? '').trim();
  if (/^https?:\/\//i.test(videoUrl)) full.videoUrl = videoUrl;
  if (Number.isSafeInteger(state.videoWidth) && state.videoWidth > 0) {
    full.videoWidth = state.videoWidth;
  }
  if (Number.isSafeInteger(state.videoHeight) && state.videoHeight > 0) {
    full.videoHeight = state.videoHeight;
  }
  const coverUrl = (state.coverUrl ?? '').trim();
  if (/^https?:\/\//i.test(coverUrl)) full.coverUrl = coverUrl;
  let text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.images;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.content;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.summary;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.coverUrl;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.videoWidth;
  delete full.videoHeight;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  delete full.videoUrl;
  text = JSON.stringify(full);
  if (text.length <= PUBLISH_EXT_MAX) return text;
  return JSON.stringify({ v: 1, source: MARKET_PUBLISH_EXT_SOURCE });
}

/** 页面数超上限时的统一错误（提示精简 / 拆分）。 */
export function longformTooLongError(totalPages, maxPages = LONGFORM_MAX_IMAGES) {
  return new ToolError(
    'LONG_FORM_TOO_LONG',
    `正文太长：排版后共 ${totalPages} 页（含封面），超过平台单帖 ${maxPages} 张图片的上限。` +
      '请精简正文、拆成多篇，或改用组图帖（传 --images）分次发布。',
  );
}
