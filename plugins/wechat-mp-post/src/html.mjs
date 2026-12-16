/**
 * 公众号正文 HTML 校验与颜色对比度分析（纯函数，不依赖 DOM / 第三方库）。
 *
 * 规则来自用户要求与微信平台行为：
 * - 投稿正文必须是 HTML，样式必须 inline，不能用 class / <style> / 外链 CSS / 脚本；
 * - 微信有亮色与暗色两种模式：正文主体文字颜色不要自己设置（交给微信适配），
 *   其它设色的元素（强调、标题、引用、代码）要在 #fff 与 ≈#181818 两种背景上都可读；
 * - 这里只做「检查与提示」，不改写 / 不暴力清洗用户的合法 HTML。
 */
import {
  CONTENT_MAX_BYTES,
  CONTENT_MAX_CHARS,
  AUTHOR_MAX,
  DIGEST_MAX,
  TITLE_MAX,
} from './lib.mjs';

const LIGHT_BG = '#ffffff';
const DARK_BG = '#181818';

const NAMED_COLORS = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  orange: '#ffa500',
  yellow: '#ffff00',
  purple: '#800080',
  teal: '#008080',
  navy: '#000080',
  maroon: '#800000',
  olive: '#808000',
  lime: '#00ff00',
  aqua: '#00ffff',
  cyan: '#00ffff',
  fuchsia: '#ff00ff',
  magenta: '#ff00ff',
  darkgray: '#a9a9a9',
  darkgrey: '#a9a9a9',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  whitesmoke: '#f5f5f5',
  gainsboro: '#dcdcdc',
};

/** 扫描开始标签：返回 { name, attrs: [{name, value}], raw }。跳过注释与闭合标签。 */
function scanTags(html) {
  const tags = [];
  const re = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let match;
  while ((match = re.exec(html)) !== null) {
    const name = match[1].toLowerCase();
    const attrText = match[2] ?? '';
    tags.push({ name, attrs: parseAttrs(attrText), raw: match[0], index: match.index });
  }
  return tags;
}

/** 解析标签属性（小写属性名；无值属性值为 ''）。 */
function parseAttrs(attrText) {
  const attrs = [];
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(attrText)) !== null) {
    attrs.push({
      name: match[1].toLowerCase(),
      value: match[2] ?? match[3] ?? match[4] ?? '',
    });
  }
  return attrs;
}

function getAttr(tag, name) {
  const found = tag.attrs.find((attr) => attr.name === name);
  return found === undefined ? undefined : found.value;
}

/** 解析内联 style 为 { prop: value }（后写覆盖前写）。 */
function parseStyle(style) {
  const output = {};
  for (const part of String(style ?? '').split(';')) {
    const cut = part.indexOf(':');
    if (cut === -1) continue;
    const prop = part.slice(0, cut).trim().toLowerCase();
    const value = part.slice(cut + 1).trim();
    if (prop !== '' && value !== '') output[prop] = value;
  }
  return output;
}

/**
 * 解析颜色值为 { r, g, b, a }（0–255 / a 0–1）；无法解析返回 null。
 */
function parseColor(input) {
  const value = String(input ?? '').trim().toLowerCase();
  if (value === '') return null;
  if (NAMED_COLORS[value] !== undefined) return parseColor(NAMED_COLORS[value]);
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex) || /^[0-9a-f]{4}$/.test(hex)) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return { r, g, b, a };
    }
    if (/^[0-9a-f]{6}$/.test(hex) || /^[0-9a-f]{8}$/.test(hex)) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }
  const rgb = value.match(/^rgba?\(\s*([^)]+)\s*\)$/);
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter((item) => item !== '');
    if (parts.length < 3) return null;
    const channel = (token) => {
      if (token.endsWith('%')) return Math.round((parseFloat(token) / 100) * 255);
      return Math.round(parseFloat(token));
    };
    const r = channel(parts[0]);
    const g = channel(parts[1]);
    const b = channel(parts[2]);
    let a = 1;
    if (parts.length >= 4) {
      a = parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    }
    if ([r, g, b, a].some((num) => !Number.isFinite(num))) return null;
    return {
      r: Math.max(0, Math.min(255, r)),
      g: Math.max(0, Math.min(255, g)),
      b: Math.max(0, Math.min(255, b)),
      a: Math.max(0, Math.min(1, a)),
    };
  }
  return null;
}

function channelLuminance(channel) {
  const srgb = channel / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function colorLuminance(color) {
  return (
    0.2126 * channelLuminance(color.r) +
    0.7152 * channelLuminance(color.g) +
    0.0722 * channelLuminance(color.b)
  );
}

/** WCAG 对比度（1–21）。 */
function contrastRatio(a, b) {
  const la = colorLuminance(a);
  const lb = colorLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function normalizeColorInput(value) {
  return String(value ?? '').trim();
}

function isExtremeColor(color) {
  return (
    (color.r === 0 && color.g === 0 && color.b === 0) ||
    (color.r === 255 && color.g === 255 && color.b === 255)
  );
}

function isNearWhite(color) {
  return color.a >= 0.5 && colorLuminance(color) > 0.85;
}

const SKIP_BODY_TAGS = new Set(['img', 'br', 'hr', 'meta', 'input']);
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/**
 * 为每个开始标签求出「最近祖先的不透明背景色」（用于代码块：背景在外层 section、
 * 文字颜色写在里层 pre / code 的常见写法，不误判为双背景对比度不足）。
 * 返回 Map<开始标签在 html 中的起始下标, { r,g,b,a } | null>。
 * @param {string} html
 */
function ancestorBackgrounds(html) {
  const result = new Map();
  /** @type {{ name: string, effectiveBg: { r: number, g: number, b: number, a: number } | null }[]} */
  const stack = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let match;
  while ((match = re.exec(html)) !== null) {
    const closing = match[1] === '/';
    const name = match[2].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === name) {
          stack.splice(i, 1);
          break;
        }
      }
      continue;
    }
    const currentBg = stack.length === 0 ? null : stack[stack.length - 1].effectiveBg;
    const attrs = parseAttrs(match[3] ?? '');
    const styleAttr = attrs.find((attr) => attr.name === 'style')?.value;
    let effectiveBg = currentBg;
    if (styleAttr !== undefined) {
      const decls = parseStyle(styleAttr);
      const rawBg = decls['background-color'] ?? decls.background;
      const parsed = rawBg === undefined ? null : parseColor(rawBg);
      if (parsed !== null && parsed.a >= 0.5) effectiveBg = parsed;
    }
    result.set(match.index, currentBg);
    const selfClosing = /\/\s*>$/.test(match[0]) || VOID_TAGS.has(name);
    if (!selfClosing) stack.push({ name, effectiveBg });
  }
  return result;
}

/**
 * 校验正文 HTML。返回 { ok, errors, warnings, stats, colors }。
 * 错误（errors）是必须修的问题；警告（warnings）是排版 / 适配建议。
 * @param {string} html
 */
export function validateHtml(html) {
  const content = typeof html === 'string' ? html : '';
  /** @type {{ code: string, message: string }[]} */
  const errors = [];
  /** @type {{ code: string, message: string }[]} */
  const warnings = [];
  const seenWarning = new Set();
  const warn = (code, message) => {
    const key = `${code}\u0000${message}`;
    if (seenWarning.has(key)) return;
    seenWarning.add(key);
    warnings.push({ code, message });
  };
  const error = (code, message) => {
    if (!errors.some((item) => item.code === code)) errors.push({ code, message });
  };

  const bytes = Buffer.byteLength(content, 'utf8');
  const stats = {
    chars: content.length,
    bytes,
    tagCount: 0,
    inlineStyleCount: 0,
    imageCount: 0,
    colorCount: 0,
  };
  /** @type {{ tag: string, color: string, light: number|null, dark: number|null, background: string|null }[]} */
  const colors = [];

  if (content.trim() === '') {
    error('empty_content', '正文为空：请提供 HTML 正文。');
  }
  if (content.length >= CONTENT_MAX_CHARS) {
    error(
      'content_too_long',
      `正文 ${content.length} 字符，超过微信 2 万字符上限（必须少于 ${CONTENT_MAX_CHARS} 字符）。请精简正文。`,
    );
  }
  if (bytes >= CONTENT_MAX_BYTES) {
    error(
      'content_too_large',
      `正文 ${(bytes / 1024).toFixed(1)} KB，超过微信 1MB 上限。请精简正文或减少内嵌图片数据（图片请用本机路径，插件上传后只保留微信 URL）。`,
    );
  }

  const tags = scanTags(content);
  const parentBackgrounds = ancestorBackgrounds(content);
  stats.tagCount = tags.length;

  let firstWrapperColorReported = false;
  let bodyTextColorReported = false;
  let whiteBackgroundReported = false;
  const white = parseColor(LIGHT_BG);
  const dark = parseColor(DARK_BG);

  for (const tag of tags) {
    if (tag.name === 'script') {
      error('script_tag', '正文包含 <script> 标签：微信投稿不支持脚本，请删除。');
    }
    if (tag.name === 'style') {
      error(
        'style_tag',
        '正文包含 <style> 标签：微信会去掉样式表，请把所有样式改写成元素的内联 style="..."。',
      );
    }
    if (tag.name === 'link') {
      error(
        'external_stylesheet',
        '正文包含 <link> 外链样式：请删除，并改成每个元素的内联 style="..."。',
      );
    }
    if (tag.name === 'iframe' || tag.name === 'object' || tag.name === 'embed' || tag.name === 'form') {
      error(
        'active_content_tag',
        `正文包含 <${tag.name}> 标签：这类嵌入 / 表单内容在公众号文章里不受支持，请删除或改成链接文本。`,
      );
    }

    for (const attr of tag.attrs) {
      if (attr.name === 'class') {
        error(
          'class_attribute',
          '正文使用了 class 属性：微信会去掉 class 与样式表，所有样式必须内联到元素的 style="..."，请移除 class。',
        );
      }
      if (/^on[a-z]+$/.test(attr.name)) {
        error('event_handler', `正文标签使用了事件属性 ${attr.name}：公众号不支持脚本，请删除。`);
      }
      if (/^\s*javascript:/i.test(attr.value)) {
        error('javascript_url', '正文包含 javascript: 链接：公众号不支持，请删除或替换成普通文字。');
      }
    }

    const style = getAttr(tag, 'style');
    if (style !== undefined && style.trim() !== '') stats.inlineStyleCount += 1;
    if (tag.name === 'img') stats.imageCount += 1;
    if (SKIP_BODY_TAGS.has(tag.name)) continue;
    if (style === undefined) continue;

    const declarations = parseStyle(style);
    const colorDecl = declarations.color;
    const rawBgDecl = declarations['background-color'] ?? declarations.background;
    const bgColor = rawBgDecl === undefined ? null : parseColor(rawBgDecl);
    if (bgColor !== null && isNearWhite(bgColor) && !whiteBackgroundReported) {
      whiteBackgroundReported = true;
      warn(
        'white_background_risk',
        '正文使用了接近纯白的固定背景色：微信暗色模式下可能形成刺眼的白色块。建议不设背景色，或用半透明底色（如 rgba(37,99,235,0.08)）。',
      );
    }

    if (colorDecl === undefined) continue;
    const fg = parseColor(colorDecl);
    if (fg === null) continue;

    const bg = bgColor !== null && bgColor.a >= 0.5 ? bgColor : parentBackgrounds.get(tag.index) ?? null;
    const entry = {
      tag: tag.name,
      color: normalizeColorInput(colorDecl),
      light: null,
      dark: null,
      background:
        rawBgDecl !== undefined
          ? normalizeColorInput(rawBgDecl)
          : bg !== null
            ? '继承的深 / 浅色背景'
            : null,
    };
    if (bg !== null) {
      const ratio = round2(contrastRatio(fg, bg));
      entry.light = ratio;
      entry.dark = ratio;
      if (ratio < 3) {
        warn(
          'low_contrast_on_background',
          `元素 <${tag.name}> 的文字颜色 ${entry.color} 与自身背景 ${entry.background} 对比度仅 ${ratio}:1，可能看不清；建议提高对比度。`,
        );
      }
    } else {
      entry.light = round2(contrastRatio(fg, white));
      entry.dark = round2(contrastRatio(fg, dark));
      const minRatio = Math.min(entry.light, entry.dark);
      if (minRatio < 2.2) {
        warn(
          'low_contrast',
          `元素 <${tag.name}> 的文字颜色 ${entry.color} 在亮色背景对比度 ${entry.light}:1、暗色背景 ${entry.dark}:1，至少一种模式下会看不清。` +
            '请改用中等亮度的强调色（避免纯黑、纯白、很浅或很深的灰）。',
        );
      } else if (minRatio < 3) {
        warn(
          'contrast_borderline',
          `元素 <${tag.name}> 的文字颜色 ${entry.color} 在亮色背景 ${entry.light}:1、暗色背景 ${entry.dark}:1，其中一种模式对比度偏低，建议加深或提亮到两种背景都 ≥3:1。`,
        );
      }
      if (isExtremeColor(fg)) {
        warn(
          'extreme_color',
          `元素 <${tag.name}> 使用了纯黑 / 纯白文字颜色（${entry.color}）：在亮色或暗色模式下会有一侧对比过强或不可读，请改用中等亮度颜色或交给微信默认颜色。`,
        );
      }
    }
    stats.colorCount += 1;
    colors.push(entry);

    const isContainer = tag.name === 'section' || tag.name === 'div' || tag.name === 'article';
    const looksLikeHeading =
      (declarations['font-size'] !== undefined &&
        parseFloat(declarations['font-size']) >= 18) ||
      (declarations['font-weight'] !== undefined &&
        (declarations['font-weight'] === 'bold' ||
          parseFloat(declarations['font-weight']) >= 600)) ||
      declarations['border-left'] !== undefined ||
      declarations['border-right'] !== undefined ||
      declarations['border-bottom'] !== undefined ||
      declarations['background'] !== undefined ||
      declarations['background-color'] !== undefined;
    if (isContainer && !looksLikeHeading && !firstWrapperColorReported) {
      firstWrapperColorReported = true;
      error(
        'body_color_set',
        `主体容器 <${tag.name}> 设置了 color: ${entry.color}。正文主体文字颜色不能自己设置（硬性规则）——交给微信自动适配亮色 / 暗色模式；只给标题、强调、引用、代码等局部元素设色。`,
      );
    }
    const isSpecialText = looksLikeHeading || declarations['text-align'] !== undefined;
    if ((tag.name === 'p' || tag.name === 'li') && !isSpecialText && !bodyTextColorReported) {
      bodyTextColorReported = true;
      error(
        'body_text_color',
        `段落 <${tag.name}> 直接设置了文字颜色 ${entry.color}：普通段落不能设色（硬性规则，微信会按亮 / 暗色自动调整）；如需强调请只用 <strong> / <span> 包住关键词，或改用加粗 / 自有背景等自定义美化。`,
      );
    }
  }

  if (content.trim() !== '') {
    if (stats.tagCount === 0) {
      const looksMarkdown =
        /(^|\n)\s*#{1,6}\s+\S/.test(content) ||
        /```/.test(content) ||
        /(^|\n)\s*[-*+]\s+\S/.test(content) ||
        /\[[^\]]+\]\([^)]+\)/.test(content);
      if (looksMarkdown) {
        error(
          'markdown_detected',
          '正文看起来是 Markdown，而不是 HTML。微信公众号投稿要求直接提交 HTML（样式内联）：请先转换为 HTML，再调用 validate_content 检查。',
        );
      }
      error(
        'not_html',
        '正文里没有任何 HTML 标签。请提交 HTML 正文（<section>/<p>/<h2> 等 + 每个元素的内联 style），不能用 Markdown 或纯文本。',
      );
    } else if (
      /(^|\n)\s*#{1,6}\s+\S/.test(content) ||
      /```/.test(content) ||
      /\[[^\]]+\]\([^)]+\)/.test(content)
    ) {
      warn(
        'markdown_residue',
        '正文里可能残留 Markdown 语法（# 标题 / ``` 代码块 / [文字](链接)）；公众号只渲染 HTML，请确认已转成 HTML 标签。',
      );
    }
    if (stats.tagCount > 0 && stats.inlineStyleCount === 0) {
      warn(
        'no_inline_style',
        '正文没有任何内联 style：公众号会丢掉 class / <style>，请给标题、段落、引用、代码等元素写内联 style，并做必要的美化。',
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats,
    colors,
  };
}

/**
 * 校验标题 / 作者 / 摘要 / 原文链接等元数据长度。
 * @param {{ title?: unknown, author?: unknown, digest?: unknown, contentSourceUrl?: unknown, requireTitle?: boolean }} input
 */
export function validateArticleMeta(input) {
  const errors = [];
  const warnings = [];
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const author = typeof input.author === 'string' ? input.author.trim() : '';
  const digest = typeof input.digest === 'string' ? input.digest.trim() : '';
  const sourceUrl =
    typeof input.contentSourceUrl === 'string' ? input.contentSourceUrl.trim() : '';

  if (input.requireTitle === true && title === '') {
    errors.push({ code: 'title_required', message: '标题不能为空（title，官方上限 32 个字）。' });
  }
  if (title.length > TITLE_MAX) {
    errors.push({
      code: 'title_too_long',
      message: `标题 ${title.length} 字，超过微信上限 ${TITLE_MAX} 字，请精简。`,
    });
  }
  if (author.length > AUTHOR_MAX) {
    errors.push({
      code: 'author_too_long',
      message: `作者 ${author.length} 字，超过微信上限 ${AUTHOR_MAX} 字，请精简。`,
    });
  }
  if (digest.length > DIGEST_MAX) {
    errors.push({
      code: 'digest_too_long',
      message: `摘要 ${digest.length} 字，超过微信上限 ${DIGEST_MAX} 字，请精简。`,
    });
  }
  if (sourceUrl !== '') {
    if (!/^https?:\/\/\S+$/i.test(sourceUrl)) {
      errors.push({
        code: 'invalid_source_url',
        message: '原文链接 content_source_url 必须是 http(s) 地址。',
      });
    } else if (Buffer.byteLength(sourceUrl, 'utf8') > 1024) {
      errors.push({
        code: 'source_url_too_long',
        message: '原文链接 content_source_url 超过 1KB 上限。',
      });
    }
  }
  if (digest === '' && title !== '') {
    warnings.push({
      code: 'digest_auto',
      message: '未填写摘要时，微信会默认抓取正文前 54 个字作为摘要。',
    });
  }
  return { errors, warnings };
}

/**
 * 分析正文里的 <img>：分类为 local（本机绝对路径）/ data / remote / relative / missing。
 * 纯函数，不访问文件系统。
 * @param {string} html
 */
export function analyzeImages(html) {
  const content = typeof html === 'string' ? html : '';
  const images = [];
  const re = /<img\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let match;
  while ((match = re.exec(content)) !== null) {
    const attrs = parseAttrs(match[1] ?? '');
    const src = attrs.find((attr) => attr.name === 'src')?.value ?? '';
    const alt = attrs.find((attr) => attr.name === 'alt')?.value ?? '';
    let srcType;
    if (src === '') srcType = 'missing';
    else if (/^data:/i.test(src)) srcType = 'data';
    else if (/^(https?:)?\/\//i.test(src)) srcType = 'remote';
    else if (
      src.startsWith('/') ||
      src.startsWith('file://') ||
      /^[A-Za-z]:[\\/]/.test(src)
    ) {
      srcType = 'local';
    } else srcType = 'relative';
    images.push({ src, alt, srcType });
  }
  return images;
}

/** 只把匹配的 <img src> 替换成新地址，不动其他 HTML。 */
export function replaceImageSrcs(html, replacements) {
  const content = typeof html === 'string' ? html : '';
  const map = replacements instanceof Map ? replacements : new Map(Object.entries(replacements ?? {}));
  return content.replace(/<img\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi, (full, attrText) => {
    const replacedAttrs = String(attrText).replace(
      /(\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i,
      (whole, prefix, dq, sq, uq) => {
        const value = dq ?? sq ?? uq ?? '';
        if (!map.has(value)) return whole;
        const quote = sq !== undefined ? "'" : '"';
        return `${prefix}${quote}${map.get(value)}${quote}`;
      },
    );
    return `<img${replacedAttrs}>`;
  });
}

/** 供测试或诊断使用：计算两个 CSS 颜色的 WCAG 对比度。 */
export function contrastRatioForTesting(colorA, colorB) {
  const a = parseColor(colorA);
  const b = parseColor(colorB);
  if (a === null || b === null) return null;
  return round2(contrastRatio(a, b));
}
