/**
 * Bundled OFL font assets (families registered in src/vendor/design/fonts.js,
 * copied from poster_generator's static font build and fontsource). Rendering
 * never touches a CDN: the plugin serves these
 * files from its local static server, and saved HTML embeds the used faces as
 * base64 data URLs so it stays self-contained in an editor.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import {
  BUILTIN_FONTS,
  BUILTIN_FONT_BY_FAMILY,
  BUILTIN_FONT_BY_ID,
} from '../guidance/fonts.js';
import { getAttr, parseDeclarations, parseDocument } from '../vendor/html-doc/index.js';

const FONT_URL_PREFIX = '/fonts/file/fonts/';
const EMBED_BUDGET_BYTES = 24 * 1024 * 1024;

const cssCache = new Map();
const base64Cache = new Map();

/** Local directory for one family/version. */
export function fontDir(font) {
  return path.join(config.assetsDir, font.id, font.version);
}

/** Absolute path of a woff2 referenced by the bundled CSS. */
export function fontFile(font, url) {
  const relative = url.startsWith(FONT_URL_PREFIX)
    ? url.slice(FONT_URL_PREFIX.length)
    : url.replace(/^\/+/, '');
  return path.join(config.assetsDir, ...relative.split('/'));
}

export async function fontPackStatus() {
  const missing = [];
  for (const font of BUILTIN_FONTS) {
    const index = path.join(fontDir(font), 'index.css');
    const info = await stat(index).catch(() => null);
    if (info?.isFile() !== true) {
      missing.push({ id: font.id, family: font.family, file: index });
      continue;
    }
    const blocks = await blocksFor(font).catch(() => []);
    if (blocks.length === 0) {
      missing.push({ id: font.id, family: font.family, file: index });
      continue;
    }
    const files = [...new Set(blocks.map((block) => fontFile(font, block.url)))];
    for (const file of files) {
      const fileInfo = await stat(file).catch(() => null);
      if (fileInfo?.isFile() !== true) missing.push({ id: font.id, family: font.family, file });
    }
  }
  return { ok: missing.length === 0, total: BUILTIN_FONTS.length, missing };
}

async function readCss(font) {
  if (cssCache.has(font.id)) return cssCache.get(font.id);
  const css = await readFile(path.join(fontDir(font), 'index.css'), 'utf8');
  cssCache.set(font.id, css);
  return css;
}

function parseWeight(raw) {
  const numbers = String(raw)
    .match(/\d+/g)
    ?.map((n) => Number(n));
  if (numbers === undefined || numbers.length === 0) return [400, 400];
  if (numbers.length === 1) return [numbers[0], numbers[0]];
  return [numbers[0], numbers[1]];
}

function weightMatches(raw, weight) {
  const [min, max] = parseWeight(raw);
  return weight >= min && weight <= max;
}

function parseRanges(raw) {
  const ranges = [];
  if (typeof raw !== 'string' || raw.trim() === '') return ranges;
  for (const part of raw.split(',')) {
    const m = /U\+([0-9A-F?]+)(?:-([0-9A-F]+))?/i.exec(part.trim());
    if (m === null) continue;
    const start = Number.parseInt(m[1].replaceAll('?', '0'), 16);
    const end =
      m[2] !== undefined
        ? Number.parseInt(m[2], 16)
        : Number.parseInt(m[1].replaceAll('?', 'F'), 16);
    if (Number.isFinite(start) && Number.isFinite(end)) ranges.push([start, end]);
  }
  return ranges;
}

function parseBlocks(css) {
  const blocks = [];
  for (const match of css.matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
    const body = match[1];
    const url = /url\(\s*(['"]?)([^)'"]+\.woff2)\1\s*\)/i.exec(body)?.[2];
    if (url === undefined) continue;
    blocks.push({
      raw: match[0],
      url,
      weight: /font-weight\s*:\s*([^;]+)/i.exec(body)?.[1]?.trim() ?? '400',
      unicodeRange: /unicode-range\s*:\s*([^;]+)/i.exec(body)?.[1]?.trim() ?? '',
      ranges: parseRanges(/unicode-range\s*:\s*([^;]+)/i.exec(body)?.[1] ?? ''),
    });
  }
  return blocks;
}

const blocksCache = new Map();

async function blocksFor(font) {
  if (blocksCache.has(font.id)) return blocksCache.get(font.id);
  const blocks = parseBlocks(await readCss(font));
  blocksCache.set(font.id, blocks);
  return blocks;
}

function normalizeWeight(raw) {
  const value = String(raw).trim().toLowerCase();
  if (value === 'bold') return 700;
  if (value === '' || value === 'normal') return 400;
  const weight = Number.parseInt(value, 10);
  return Number.isFinite(weight) && weight > 0 ? weight : 400;
}

function familiesIn(raw) {
  return raw
    .split(',')
    .map((part) => part.trim().replace(/^['"]|['"]$/g, ''))
    .filter((family) => family !== '');
}

/**
 * Determine the fonts and weights the document actually renders. CSS inherits
 * both font-family and font-weight, so the walk tracks the effective
 * declarations down the tree instead of only looking at the element that
 * spells out font-family (a 700 child under a 400 parent would otherwise be
 * synthesized instead of loading the bundled bold face). A `/fonts/css?ids=`
 * link names fonts too; any linked font not reached by the walk keeps all of
 * its weights so a stylesheet reference alone still works.
 */
export function usedFontWeights(html) {
  const map = new Map();
  const add = (font, weight) => {
    if (!map.has(font.id)) map.set(font.id, new Set());
    map.get(font.id).add(font.weights.includes(weight) ? weight : 400);
  };

  let root;
  try {
    root = parseDocument(html);
  } catch {
    root = null;
  }

  if (root !== null) {
    const visit = (el, inherited) => {
      let familyRaw = inherited.family;
      let weightRaw = inherited.weight;
      for (const decl of parseDeclarations(getAttr(el, 'style') ?? '')) {
        const prop = decl.prop.toLowerCase();
        if (prop === 'font-family') familyRaw = decl.value;
        else if (prop === 'font-weight') weightRaw = decl.value;
      }
      const hasText = el.children.some(
        (child) => child.type === 'text' && child.value.trim() !== '',
      );
      if (hasText && familyRaw.trim() !== '') {
        const weight = normalizeWeight(weightRaw);
        for (const family of familiesIn(familyRaw)) {
          const font = BUILTIN_FONT_BY_FAMILY.get(family.toLowerCase());
          if (font !== undefined) add(font, weight);
        }
      }
      for (const child of el.children) {
        if (child.type === 'element') {
          visit(child, { family: familyRaw, weight: weightRaw });
        }
      }
    };
    for (const child of root.children) {
      if (child.type === 'element') visit(child, { family: '', weight: '' });
    }
  } else {
    // Defensive fallback for input the parser cannot read: inline declarations only.
    for (const tag of html.matchAll(/<[^>]+\bstyle\s*=\s*("([^"]*)"|'([^']*)')[^>]*>/gi)) {
      const style = tag[2] ?? tag[3] ?? '';
      const familyRaw = /font-family\s*:\s*([^;}]+)/i.exec(style)?.[1] ?? '';
      if (familyRaw.trim() === '') continue;
      const weight = normalizeWeight(/font-weight\s*:\s*([^;}]+)/i.exec(style)?.[1] ?? '400');
      for (const family of familiesIn(familyRaw)) {
        const font = BUILTIN_FONT_BY_FAMILY.get(family.toLowerCase());
        if (font !== undefined) add(font, weight);
      }
    }
  }

  for (const tag of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/rel\s*=\s*["']?stylesheet/i.test(tag[0])) continue;
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag[0])?.[1] ?? '';
    const m = /^\/fonts\/css\?ids=([^&"']+)/i.exec(href);
    if (m === null) continue;
    let decoded;
    try {
      decoded = decodeURIComponent(m[1]);
    } catch {
      continue;
    }
    for (const id of decoded.split(',')) {
      const font = BUILTIN_FONT_BY_ID.get(id.trim());
      if (font === undefined) continue;
      if (!map.has(font.id)) map.set(font.id, new Set(font.weights));
    }
  }
  return map;
}

function decodeEntities(text) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return named[body.toLowerCase()] ?? whole;
  });
}

/** Visible text only; enough to decide which unicode-range chunks are needed. */
export function visibleText(html) {
  const withoutStyle = html.replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
  const text = withoutStyle.replace(/<[^>]+>/g, ' ');
  return decodeEntities(text).replace(/\s+/g, ' ').trim();
}

function textHitsRanges(text, ranges) {
  if (ranges.length === 0) return true;
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined) continue;
    for (const [start, end] of ranges) {
      if (code >= start && code <= end) return true;
    }
  }
  return false;
}

async function fileBase64(file) {
  if (base64Cache.has(file)) return base64Cache.get(file);
  const bytes = await readFile(file);
  const value = bytes.toString('base64');
  base64Cache.set(file, value);
  return value;
}

function selectedBlocks(blocks, weights) {
  return blocks.filter((block) => [...weights].some((weight) => weightMatches(block.weight, weight)));
}

function fontCssFromBlocks(blocks, urlPrefix = '') {
  const css = blocks.map((block) => block.raw).join('\n');
  if (urlPrefix === '') return css;
  return css.replace(
    /url\(\s*(['"]?)\/fonts\/file\/fonts\//g,
    (_match, quote) => `url(${quote}${urlPrefix}fonts/file/fonts/`,
  );
}

/**
 * Build the @font-face CSS for the document.
 *
 * - render: every block of the used weights; the local static server serves
 *   the woff2 files and Chromium fetches only matching unicode ranges.
 * - save: the same, embedded as data URLs. To keep the HTML usable, all
 *   chunks of the used weights are embedded while the total stays under the
 *   budget; only beyond that do we narrow to the characters actually used.
 */
export async function fontCssForDocument(html, options = {}) {
  const embed = options.embed === true;
  const used = usedFontWeights(html);
  const text = embed ? visibleText(html) : '';
  const parts = [];
  const fontIds = [];
  let embeddedBytes = 0;

  // First pass: collect selected blocks and their sizes.
  const plans = [];
  for (const [id, weights] of used) {
    const font = BUILTIN_FONT_BY_ID.get(id);
    if (font === undefined) continue;
    const blocks = selectedBlocks(await blocksFor(font), weights);
    if (blocks.length === 0) continue;
    const files = [...new Set(blocks.map((block) => fontFile(font, block.url)))];
    const sizes = await Promise.all(
      files.map(async (file) => {
        const info = await stat(file).catch(() => null);
        return info?.isFile() === true ? info.size : 0;
      }),
    );
    const bytes = sizes.reduce((sum, size) => sum + size, 0);
    plans.push({ font, blocks, bytes });
  }
  const allBytes = plans.reduce((sum, plan) => sum + plan.bytes, 0);
  const narrow = embed && allBytes > EMBED_BUDGET_BYTES;

  for (const plan of plans) {
    const blocks = narrow
      ? plan.blocks.filter((block) => textHitsRanges(text, block.ranges))
      : plan.blocks;
    if (blocks.length === 0) continue;
    fontIds.push(plan.font.id);
    if (!embed) {
      parts.push(fontCssFromBlocks(blocks, options.urlPrefix ?? ''));
      continue;
    }
    const embedded = [];
    for (const block of blocks) {
      const file = fontFile(plan.font, block.url);
      const base64 = await fileBase64(file);
      embeddedBytes += Math.ceil((base64.length * 3) / 4);
      embedded.push(
        block.raw.replace(
          /url\(\s*(['"]?)[^)'"]+\.woff2\1\s*\)/i,
          `url(data:font/woff2;base64,${base64})`,
        ),
      );
    }
    parts.push(embedded.join('\n'));
  }

  return {
    css: parts.join('\n'),
    fontIds,
    embeddedBytes,
    narrowed: narrow,
    warnings: narrow
      ? ['字体体积较大，只内嵌了本次文案用到的字形；大幅新增文字后重新渲染即可补齐。']
      : [],
  };
}

/** Remove every stylesheet link that points at the plugin's /fonts/ namespace. */
function stripFontLinks(html) {
  return html.replace(/<link\b[^>]*>/gi, (tag) => {
    const rel = /rel\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]?.toLowerCase() ?? '';
    const href = /href\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? '';
    const stylesheet = rel.split(/\s+/).includes('stylesheet');
    return stylesheet && href.startsWith('/fonts/') ? '' : tag;
  });
}

/** Remove DSL font links and any stale render/font style from a document. */
export function stripFontArtifacts(html) {
  return stripFontLinks(html).replace(
    /<style\b[^>]*data-kepcup-render\s*=\s*["'](?:1|fonts)["'][^>]*>[\s\S]*?<\/style>/gi,
    '',
  );
}

const RENDER_RESET_CSS = `<style data-kepcup-render="1">
html,body{margin:0;padding:0;background:transparent;overflow:hidden}
*,*::before,*::after{box-sizing:border-box}
body{-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
</style>`;

/**
 * Render-time document: local font faces + reset CSS. The plugin's static
 * server maps `/fonts/file/fonts/...` to the bundled assets.
 */
export async function buildRenderHtml(normalizedHtml, options = {}) {
  const fonts = await fontCssForDocument(normalizedHtml, {
    embed: false,
    urlPrefix: options.urlPrefix ?? '',
  });
  const html = stripFontArtifacts(normalizedHtml);
  const headExtra = `${RENDER_RESET_CSS}\n<style data-kepcup-render="fonts">\n${fonts.css}\n</style>\n`;
  return {
    html: injectHead(html, headExtra),
    fontIds: fonts.fontIds,
    embeddedBytes: 0,
    warnings: [],
  };
}

/**
 * Saved document: the original normalized markup plus the same fonts embedded
 * as data URLs. It opens offline in an editor and can be re-rendered by the
 * plugin without a font CDN. The reset keeps the stage at the same origin when
 * the file is opened directly (body margins would otherwise shift it).
 */
export async function buildSavedHtml(normalizedHtml) {
  const fonts = await fontCssForDocument(normalizedHtml, { embed: true });
  const html = stripFontArtifacts(normalizedHtml);
  const fontStyle =
    fonts.css === '' ? '' : `<style data-kepcup-render="fonts">\n${fonts.css}\n</style>\n`;
  return {
    html: injectHead(html, `${RENDER_RESET_CSS}\n${fontStyle}`),
    fontIds: fonts.fontIds,
    embeddedBytes: fonts.embeddedBytes,
    warnings: fonts.warnings,
  };
}

function injectHead(html, extra) {
  // Insert before </head> so the document's <meta charset> stays inside the
  // encoding prescan window even when the font CSS is megabytes of base64.
  if (/<\/head\s*>/i.test(html)) {
    return html.replace(/<\/head\s*>/i, `${extra}\n</head>`);
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (tag) => `${tag}\n${extra}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (tag) => `${tag}\n<head>${extra}</head>`);
  }
  return `<head>${extra}</head>\n${html}`;
}
