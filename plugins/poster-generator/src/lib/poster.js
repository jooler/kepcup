/**
 * Poster validation pipeline: the same sanitize → normalize → validate → lint
 * chain as poster_generator's server (vendored, see ../vendor/), plus the AI
 * generation rules (≤30 elements, no <img>, strict fonts).
 */
import {
  findStage,
  getAttr,
  normalizeDocument,
  parseDeclarations,
  parseDocument,
  SIZE_PRESETS,
  walkElements,
} from '../vendor/html-doc/index.js';
import { lintPoster } from '../vendor/design/lint.js';
import { BUILTIN_FONT_BY_FAMILY, BUILTIN_FONT_FAMILIES } from '../guidance/fonts.js';
import { DSL_LIMITS } from '../guidance/dsl.js';
import { byteLength } from './text.js';

const GENERIC_FAMILIES = new Set(['sans-serif', 'serif', 'monospace', 'system-ui', 'cursive', 'fantasy']);
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
const INJECTED_STYLE_RE =
  /<style\b[^>]*data-kepcup-render\s*=\s*["'](?:1|fonts)["'][^>]*>[\s\S]*?<\/style>/gi;

function stripInjectedStyles(html) {
  return html.replace(INJECTED_STYLE_RE, '');
}

/** Extract a complete HTML document from model output (strip markdown fences). */
export function extractHtml(raw) {
  const s = typeof raw === 'string' ? raw : '';
  const stripped = s
    .replace(/^\s*```(?:html)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();
  const m = /<html[\s\S]*<\/html>/i.exec(stripped);
  return m ? m[0] : null;
}

function fontFamilies(raw) {
  return raw
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter((s) => s !== '' && !GENERIC_FAMILIES.has(s.toLowerCase()));
}

function elementText(el) {
  let out = '';
  for (const child of el.children) {
    if (child.type === 'text') out += child.value;
    else if (child.type === 'element') out += elementText(child);
  }
  return out;
}

/** Strict font errors (ported from poster_generator@3519ec1 pipeline.ts). */
function fontDeclarations(el) {
  const decls = parseDeclarations(getAttr(el, 'style') ?? '');
  let family = '';
  let weight = '';
  for (const d of decls) {
    const prop = d.prop.toLowerCase();
    if (prop === 'font-family') family = d.value;
    if (prop === 'font-weight') weight = d.value.trim();
  }
  return { family, weight };
}

function aiFontErrors(root) {
  const errors = [];

  const visit = (el, inherited) => {
    const own = fontDeclarations(el);
    const familyRaw = own.family !== '' ? own.family : inherited.family;
    const weightRaw = own.weight !== '' ? own.weight : inherited.weight;
    const elId = getAttr(el, 'data-el-id') ?? '?';

    if (getAttr(el, 'data-el-type') === 'text') {
      const families = fontFamilies(familyRaw);
      if (families.length === 0) {
        if (familyRaw.trim() === '') {
          errors.push(
            `文字元素 ${elId} 没有可用的 font-family：请显式设置或从父元素继承白名单字体（如 "Noto Sans SC"）`,
          );
        } else {
          errors.push(
            `字体「${familyRaw.trim()}」不是白名单族名（元素 ${elId}）：请使用字体目录里的精确族名，如 "Noto Sans SC"`,
          );
        }
      } else {
        for (const family of families.slice(1)) {
          if (!BUILTIN_FONT_BY_FAMILY.has(family.toLowerCase())) {
            errors.push(`fallback 字体「${family}」不在白名单（元素 ${elId}）`);
          }
        }
        const first = families[0];
        const font = BUILTIN_FONT_BY_FAMILY.get(first.toLowerCase());
        if (font === undefined) {
          errors.push(`字体「${first}」不在白名单（元素 ${elId}）：请改用字体目录里的族名`);
        } else {
          const weight =
            weightRaw === 'bold'
              ? 700
              : weightRaw === 'normal' || weightRaw === ''
                ? 400
                : Number(weightRaw);
          if (Number.isFinite(weight) && !font.weights.includes(weight)) {
            errors.push(
              `字体「${font.family}」不支持字重 ${weight}（元素 ${elId}），该族可用字重：[${font.weights.join('/')}]`,
            );
          }
          if (font.latinOnly && CJK_RE.test(elementText(el))) {
            const hasCjkFallback = families.some((f) => {
              const candidate = BUILTIN_FONT_BY_FAMILY.get(f.toLowerCase());
              return candidate !== undefined && !candidate.latinOnly;
            });
            if (!hasCjkFallback) {
              errors.push(
                `仅拉丁字体「${font.family}」用于中日韩/全角文本（元素 ${elId}）：请追加中文字体 fallback，如 'Noto Sans SC'`,
              );
            }
          }
        }
      }
    }

    for (const child of el.children) {
      if (child.type === 'element') visit(child, { family: familyRaw, weight: weightRaw });
    }
  };

  for (const child of root.children) {
    if (child.type === 'element') visit(child, { family: '', weight: '' });
  }
  return [...new Set(errors)];
}

function aiRuleErrors(root) {
  const errors = [];
  let elementCount = 0;
  let imageCount = 0;
  walkElements(root, (el) => {
    if (getAttr(el, 'data-el-type')) elementCount++;
    if (el.tagName === 'img') imageCount++;
  });
  if (elementCount > DSL_LIMITS.maxElements) {
    errors.push(
      `元素数量 ${elementCount} 超过上限 ${DSL_LIMITS.maxElements}，请精简到 ≤${DSL_LIMITS.maxElements} 个元素`,
    );
  }
  if (imageCount > 0) {
    errors.push(
      `输出了 ${imageCount} 个 <img>：本场景无图片素材可用，视觉图形请改用 shape/decor 的 CSS/SVG 表达`,
    );
  }
  return { errors, elementCount, imageCount };
}

/** Register a synthetic preset so custom sizes pass html-doc's preset check. */
const CUSTOM_PRESET_KEYS = [];
const MAX_CUSTOM_PRESETS = 64;
function ensurePreset(width, height) {
  const key = `plugin-${width}x${height}`;
  if (!(key in SIZE_PRESETS)) {
    SIZE_PRESETS[key] = { width, height };
    CUSTOM_PRESET_KEYS.push(key);
    if (CUSTOM_PRESET_KEYS.length > MAX_CUSTOM_PRESETS) {
      delete SIZE_PRESETS[CUSTOM_PRESET_KEYS.shift()];
    }
  }
  return key;
}

function issueText(issue) {
  if (issue === null || typeof issue !== 'object') return String(issue);
  const elId = typeof issue.elId === 'string' && issue.elId !== '' ? `（元素 ${issue.elId}）` : '';
  return `${issue.message ?? issue.code ?? '未知问题'}${elId}`;
}

/**
 * @param {object} input
 * @param {string} input.html
 * @param {number} input.width
 * @param {number} input.height
 * @param {boolean} [input.allowEmoji]
 * @returns {{ok:boolean, html?:string, normalizedHtml?:string, errors:string[], warnings:string[], lint:object[], fonts:string[], stage:object|null, report:object|null}}
 */
export function validatePoster(input) {
  const errors = [];
  const warnings = [];
  const structuralErrors = [];
  const lintErrors = [];
  const width = input.width;
  const height = input.height;
  const strict = input.strict !== false;
  const raw = typeof input.html === 'string' ? input.html : '';

  if (raw.trim() === '') {
    return { ok: false, errors: ['HTML 为空：请输出完整的 <html>…</html> 文档。'], structuralErrors: ['HTML 为空：请输出完整的 <html>…</html> 文档。'], lintErrors: [], warnings, lint: [], fonts: [], stage: null, report: null };
  }
  const authoredRaw = stripInjectedStyles(raw);
  if (byteLength(authoredRaw) > DSL_LIMITS.maxHtmlBytes) {
    errors.push(
      `HTML 长度超过 ${DSL_LIMITS.maxHtmlBytes / 1024}KB 上限（当前 ${(byteLength(authoredRaw) / 1024).toFixed(1)}KB，不含插件内嵌字体样式），请精简样式与元素`,
    );
  }
  const extracted = extractHtml(raw);
  if (extracted !== null) {
    // Our own renderer injects marked <style> blocks (reset + self-contained
    // fonts); ignore those when checking. Any other <style> is a silent
    // style-loss trap: the DSL sanitizer drops it.
    const authored = stripInjectedStyles(extracted);
    if (/<style\b/i.test(authored)) {
      errors.push('禁止 <style> 块：DSL 只支持内联样式，样式请写在元素的 style 属性里。');
    }
    if (/<script\b/i.test(authored)) {
      errors.push('禁止 <script>：海报是静态图片，不能包含脚本。');
    }
    for (const match of authored.matchAll(/position\s*:\s*(fixed|sticky)\b/gi)) {
      errors.push(
        `不支持 position:${match[1]}（元素）：海报是固定画布，请用 position:absolute 定位。`,
      );
    }
    for (const match of authored.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)) {
      const ref = (match[2] ?? '').trim();
      if (ref === '' || ref.startsWith('#')) continue;
      errors.push(
        `禁止图片 / 外部资源引用：url(${ref})。本场景没有素材，视觉请用 CSS 渐变、SVG 或字体图形表达。`,
      );
    }
    for (const match of authored.matchAll(/\bclass\s*=\s*("([^"]*)"|'([^']*)')/gi)) {
      const value = match[2] ?? match[3] ?? '';
      const bad = value
        .split(/\s+/)
        .filter((token) => token !== '' && !/^pg-[a-z0-9-]+$/.test(token));
      if (bad.length > 0) {
        errors.push(
          `class「${bad.join(' ')}」不能承载样式：DSL 的 class 只允许 pg-* 内部标记，请把样式写进 style 属性。`,
        );
      }
    }
  }
  if (extracted === null) {
    errors.push('输出未包含完整 HTML 文档（必须以 <html> 开头 </html> 结尾，禁止 markdown 包裹）');
    return { ok: false, errors, structuralErrors: [...errors], lintErrors: [], warnings, lint: [], fonts: [], stage: null, report: null };
  }
  if (errors.length > 0) {
    return { ok: false, errors, structuralErrors: [...errors], lintErrors: [], warnings, lint: [], fonts: [], stage: null, report: null };
  }

  ensurePreset(width, height);
  // Font checks run on the RAW document too: normalization clamps unknown
  // families to sans-serif with only a warning, which would silently lose the
  // model's font choice. The guidance promises a hard error here.
  let rawParsed;
  try {
    rawParsed = parseDocument(extracted);
  } catch {
    rawParsed = null;
  }
  if (rawParsed !== null) {
    const rawFontErrors = aiFontErrors(rawParsed);
    errors.push(...rawFontErrors);
    structuralErrors.push(...rawFontErrors);
    const stage = findStage(rawParsed);
    if (stage !== null) {
      const htmlEl = rawParsed.children.find(
        (node) => node.type === 'element' && node.tagName === 'html',
      );
      const body = htmlEl?.children.find((node) => node.type === 'element' && node.tagName === 'body');
      const stray = (body?.children ?? []).filter((node) => {
        if (node === stage) return false;
        if (node.type === 'element') return true;
        return node.type === 'text' && node.value.trim() !== '';
      });
      if (stray.length > 0) {
        const labels = stray.map((node) =>
          node.type === 'text' ? '#text' : `<${node.tagName}>`,
        );
        const message = `stage 外还有 ${stray.length} 个节点（${labels.join('、')}）：所有内容必须放在 .pg-stage 内，否则会被裁掉。`;
        errors.push(message);
        structuralErrors.push(message);
      }
    }
  }
  let normalized;
  try {
    normalized = normalizeDocument(extracted, {
      width,
      height,
      fontWhitelist: [...BUILTIN_FONT_FAMILIES],
    });
  } catch (error) {
    const message = `HTML 解析失败：${error instanceof Error ? error.message : String(error)}`;
    return {
      ok: false,
      errors: [message],
      structuralErrors: [message],
      lintErrors: [],
      warnings,
      lint: [],
      fonts: [],
      stage: null,
      report: null,
    };
  }

  const reportErrors = normalized.report.errors.map(issueText);
  const reportWarnings = normalized.report.warnings.map(issueText);
  errors.push(...reportErrors);
  structuralErrors.push(...reportErrors);
  warnings.push(...reportWarnings);

  let parsed;
  try {
    parsed = parseDocument(normalized.html);
  } catch {
    parsed = null;
  }

  if (parsed !== null) {
    const rules = aiRuleErrors(parsed);
    errors.push(...rules.errors);
    structuralErrors.push(...rules.errors);
    const fontErrors = aiFontErrors(parsed);
    errors.push(...fontErrors);
    structuralErrors.push(...fontErrors);

    const lint = lintPoster(parsed, {
      width,
      height,
      fontWhitelist: [...BUILTIN_FONT_FAMILIES],
      allowEmoji: input.allowEmoji === true,
    });
    const lintBlocking = lint.filter((i) => i.severity === 'error');
    lintErrors.push(...lintBlocking.map((i) => i.message));
    // Strict mode is off for this plugin: blocking design lint (contrast,
    // safe area) becomes a warning and the user gives visual acceptance.
    (strict ? errors : warnings).push(...lintBlocking.map((i) => i.message));
    warnings.push(...lint.filter((i) => i.severity !== 'error').map((i) => i.message));
    const stageEl = findStage(parsed);
    const stage = stageEl
      ? {
          elId: getAttr(stageEl, 'data-el-id') ?? null,
          width: Number.parseInt(getAttr(stageEl, 'data-width') ?? '', 10) || width,
          height: Number.parseInt(getAttr(stageEl, 'data-height') ?? '', 10) || height,
        }
      : null;
    const uniqueErrors = [...new Set(errors)];
    const uniqueStructural = [...new Set(structuralErrors)];
    const uniqueLint = [...new Set(lintErrors)];
    return {
      ok: uniqueStructural.length === 0 && (!strict || uniqueLint.length === 0),
      html: extracted,
      normalizedHtml: normalized.html,
      errors: uniqueErrors,
      structuralErrors: uniqueStructural,
      lintErrors: uniqueLint,
      warnings: [...new Set(warnings)],
      lint,
      fonts: normalized.fonts,
      stage,
      report: {
        errors: normalized.report.errors.length,
        warnings: normalized.report.warnings.length,
      },
    };
  }

  const uniqueErrors = [...new Set(errors)];
  const uniqueStructural = [...new Set(structuralErrors)];
  return {
    ok: uniqueStructural.length === 0,
    html: extracted,
    normalizedHtml: normalized.html,
    errors: uniqueErrors,
    structuralErrors: uniqueStructural,
    lintErrors: [],
    warnings: [...new Set(warnings)],
    lint: [],
    fonts: normalized.fonts,
    stage: null,
    report: null,
  };
}
