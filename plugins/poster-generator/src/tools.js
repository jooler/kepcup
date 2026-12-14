/** MCP tool definitions and handlers. */
import { readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { botOutput, resolveBotHome } from './lib/bot-home.js';
import {
  GUIDE_META,
  buildBrief,
  guideIndexMarkdown,
  readGuide,
} from './guidance/index.js';
import { directionById, directionCandidates, resolveDirection } from './guidance/directions.js';
import { SIZE_PRESET_IDS, SIZE_PRESETS, sizeFor } from './guidance/sizes.js';
import { fontCatalogText } from './guidance/fonts.js';
import { validatePoster } from './lib/poster.js';
import { buildSavedHtml, fontPackStatus } from './lib/fonts.js';
import { RENDER_TIMEOUT_MS, discoverRenderBridge, renderPoster } from './lib/render.mjs';
import { findPoster, listPosters, readPng, savePoster } from './lib/store.js';
import { byteLength, clampText, expandHome, text } from './lib/text.js';

const MAX_COPY = 50_000;
const MAX_THEME = 500;
const MAX_STYLE = 120;
const MAX_PURPOSE = 120;
const MAX_REQUIREMENTS = 1000;

const BOT_HOME_DESCRIPTION =
  '你的 Bot Home 绝对路径：把系统提示 <bot_home> 里的 path 原样传进来（通常以 /home 结尾）。插件会在其中创建 generator/plugins/poster-generator 保存 PNG 与 HTML；省略时只会尝试从唯一 Bot Home 推断。';

const sizeSchema = {
  size_preset: {
    type: 'string',
    enum: SIZE_PRESET_IDS,
    description:
      '尺寸预设。优先按用户对话里的用途选择；用户没说就看用途推断，仍不确定就询问用户。render_poster 省略时会读取 HTML stage 的 data-width/data-height。',
  },
  width: { type: 'integer', minimum: 120, maximum: 8192, description: '自定义画布宽（px）；与 height 同时给出。' },
  height: { type: 'integer', minimum: 120, maximum: 8192, description: '自定义画布高（px）。' },
};

function tool(name, title, description, properties, required = []) {
  return {
    name,
    title,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}

function inferSizeFromPurpose(purpose) {
  const p = text(purpose);
  if (/公众号|头图|wechat/i.test(p)) return 'wechat-cover';
  if (/视频|B\s*站|bilibili|youtube|封面视频/i.test(p)) return 'video-cover';
  if (/小红书.*(长图|笔记)|笔记长图/i.test(p)) return 'xhs-note';
  if (/小红书|竖版|手机海报/i.test(p)) return 'xhs-vertical';
  if (/方形|朋友圈|方图|1:1/i.test(p)) return 'square-1080';
  if (/文章|横版|4:3|发布页/i.test(p)) return 'classic-4-3';
  return null;
}

function extractStageSize(html) {
  const tag = /<[^>]*\bdata-stage\b[^>]*>/i.exec(html)?.[0];
  if (tag === undefined) return null;
  const attr = (name) => new RegExp(`\\b${name}\\s*=\\s*["']?(\\d+)`, 'i').exec(tag)?.[1];
  const width = Number(attr('data-width'));
  const height = Number(attr('data-height'));
  if (Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) {
    return { width, height };
  }
  const style = /style\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? '';
  const sw = Number(/width\s*:\s*(\d+)px/i.exec(style)?.[1]);
  const sh = Number(/height\s*:\s*(\d+)px/i.exec(style)?.[1]);
  if (Number.isInteger(sw) && Number.isInteger(sh) && sw > 0 && sh > 0) {
    return { width: sw, height: sh };
  }
  return null;
}

function resolveSize(args, options = {}) {
  const width = Number.isInteger(args.width) ? args.width : undefined;
  const height = Number.isInteger(args.height) ? args.height : undefined;
  if ((width === undefined) !== (height === undefined)) {
    return { size: null, preset: null, source: null, error: 'width 与 height 必须同时给出（或改用 size_preset）。' };
  }
  if (
    width !== undefined &&
    (width < 120 || height < 120 || width > 8192 || height > 8192)
  ) {
    return { size: null, preset: null, source: null, error: 'width / height 必须在 120–8192 之间。' };
  }
  if (width !== undefined) {
    return { size: sizeFor('custom', width, height), preset: null, source: 'explicit' };
  }
  const presetArg = typeof args.size_preset === 'string' ? args.size_preset.trim() : '';
  if (presetArg !== '') {
    const size = sizeFor(presetArg);
    if (size === null) {
      return {
        size: null,
        preset: null,
        source: null,
        error: `未知尺寸预设「${presetArg}」；可用：${SIZE_PRESET_IDS.join('、')}，或同时给 width/height。`,
      };
    }
    return { size, preset: presetArg, source: 'explicit' };
  }
  const inferred = inferSizeFromPurpose(options.purpose);
  if (inferred !== null) {
    return { size: sizeFor(inferred), preset: inferred, source: 'purpose' };
  }
  if (options.stage !== undefined && options.stage !== null) {
    const sw = options.stage.width;
    const sh = options.stage.height;
    if (sw < 120 || sh < 120 || sw > 8192 || sh > 8192) {
      return {
        size: null,
        preset: null,
        source: null,
        error: `stage 尺寸 ${sw}×${sh} 超出 120–8192 范围。`,
      };
    }
    return {
      size: sizeFor('custom', sw, sh),
      preset: null,
      source: 'stage',
    };
  }
  return { size: null, preset: null, source: null, error: null };
}

function textResult(content, isError = false) {
  return { content: [{ type: 'text', text: content }], ...(isError ? { isError: true } : {}) };
}

function issuesBlock(errors, warnings) {
  const lines = [];
  if (errors.length > 0) {
    lines.push('阻塞问题（必须修正）：');
    for (const e of errors) lines.push(`- ${e}`);
  }
  if (warnings.length > 0) {
    lines.push('警告（可自行判断，用户视觉验收为准）：');
    for (const w of warnings.slice(0, 12)) lines.push(`- ${w}`);
    if (warnings.length > 12) lines.push(`- …另有 ${warnings.length - 12} 条警告`);
  }
  return lines.join('\n');
}

function sizeHelp() {
  return SIZE_PRESET_IDS.map((id) => {
    const s = SIZE_PRESETS[id];
    return `- \`${id}\`：${s.width}×${s.height}`;
  }).join('\n');
}

export const TOOLS = [
  tool(
    'poster_context',
    '海报生成环境与用法',
    '读取海报生成环境：Bot Home 输出目录、应用内置 Electron 渲染桥、内置字体包、已保存海报与风格方向文档索引。第一次生成前调用一次；不需要登录、API Key 或浏览器配置。' +
      '调用时传 bot_home（系统提示 <bot_home> 的 path），插件会在其中创建 generator/plugins/poster-generator。',
    {
      bot_home: { type: 'string', description: BOT_HOME_DESCRIPTION },
      include_posters: { type: 'boolean', description: '是否附带最近保存的海报（默认 true）。' },
    },
  ),
  tool(
    'poster_brief',
    '组装海报生成简报',
    '根据主题、文案、风格、用途与尺寸，确定性地选一个风格方向，并返回本次生成简报：决策优先级、用户意图、建议方向（名称 + 摘要 + 方向卡读法）、尺寸预算、完整字体目录、输出规范与 10 个风格方向文档索引。生成前先调用它；通用指导与字体已在技能提示词与简报中，决定采用或改用某个风格方向时，再用 poster_guide 读对应的一张方向卡。' +
      '用户没说尺寸时按 purpose 推断；仍无法判断就请先询问用户，不要随便选一个默认值。',
    {
      theme: { type: 'string', description: '海报主题 / 主标题（必填）。' },
      content: { type: 'string', description: '用户给的文案 / 正文 / 要点；逐字使用，可空（由你代拟表达，但不编事实）。' },
      style: { type: 'string', description: '用户点名的风格、颜色、参考方向或禁用项（可选）。' },
      purpose: { type: 'string', description: '用途：文章封面 / 视频封面 / 活动海报 / 小红书配图 / 公众号头图等（可选）。' },
      requirements: { type: 'string', description: '补充要求：必须出现的文字、品牌色、构图限制、禁用元素（可选；优先级最高）。' },
      bot_home: { type: 'string', description: BOT_HOME_DESCRIPTION },
      ...sizeSchema,
    },
    ['theme'],
  ),
  tool(
    'poster_guide',
    '读取风格方向卡',
    '读取单张风格方向卡。无参数时返回 10 个风格方向文档的标题 + 摘要索引；direction 传方向 id（editorial / swiss / dark-signal / literary / pop / festive / fresh / mono / data / zine）读对应的一张方向卡；sections 也可传方向 id。通用设计指导、尺寸预算、DSL、渲染前检查与 23 款字体已全部内联在技能提示词与海报简报中，不需要按需读；一次只读一张方向卡。',
    {
      sections: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 10,
        description: '方向 id（如 editorial）；通常直接用 direction 参数即可。',
      },
      direction: { type: 'string', description: '方向 id（editorial / swiss / dark-signal / literary / pop / festive / fresh / mono / data / zine）。' },
    },
    [],
  ),
  tool(
    'render_poster',
    '渲染海报为 PNG',
    '把完整 HTML 海报渲染成 PNG 并保存到 Bot Home：校验（结构/字体/DSL）→ 应用内置 Electron 浏览器出图 → 保存 PNG + 自带字体的自包含 HTML + 元数据。对比度/安全区等 lint 只作为 warning，不阻塞（用户视觉验收）。成功后返回图片、PNG 与 HTML 路径。',
    {
      html: { type: 'string', description: '完整 HTML 文档（<html>…</html>）。与 html_path 二选一。' },
      html_path: { type: 'string', description: 'Bot Home 内的 HTML 文件绝对路径；跨目录内容请用 html 内联传入。' },
      title: { type: 'string', description: '海报标题（用于文件名与元数据；省略时取文档 <title>）。' },
      direction: { type: 'string', description: '本次采用的风格方向 id（可选，写入元数据）。' },
      allow_emoji: { type: 'boolean', description: '用户原文含 emoji 时设为 true，避免 emoji 警告。' },
      bot_home: { type: 'string', description: BOT_HOME_DESCRIPTION },
      ...sizeSchema,
      scale: {
        type: 'integer',
        minimum: 1,
        maximum: 3,
        description: '输出倍率；默认 1（不要询问，也不要主动改）。只有用户明确要求高清/2x 时才传 2 或 3。',
      },
    },
    ['bot_home'],
  ),
  tool(
    'list_posters',
    '列出已保存海报',
    '列出 Bot Home 输出目录里已保存的海报（id、标题、尺寸、时间、PNG/HTML 绝对路径），按时间倒序。',
    {
      bot_home: { type: 'string', description: BOT_HOME_DESCRIPTION },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数（默认 10）。' },
    },
    ['bot_home'],
  ),
  tool(
    'get_poster',
    '取回已保存海报',
    '按 id、文件名或输出目录内的 PNG 绝对路径取回一张已保存的海报，返回图片与路径。',
    {
      bot_home: { type: 'string', description: BOT_HOME_DESCRIPTION },
      id_or_path: { type: 'string', description: '海报 id、文件名或 PNG 绝对路径。' },
    },
    ['bot_home', 'id_or_path'],
  ),
];

async function posterContext(args) {
  const target = await botOutput(args.bot_home);
  const includePosters = args.include_posters !== false;
  const posters = includePosters && target.error === undefined ? await listPosters(target.outputDir, 5) : [];
  const bridge = await discoverRenderBridge(1_500);
  const fonts = await fontPackStatus();
  const lines = [
    '# 海报生成环境',
    '- 生成方式：由当前 Bot 的模型设计并写出 HTML，插件负责校验、渲染、保存；不需要登录，也不需要 API Key。',
    '- 生成模型：当前 Bot 的模型（插件不直接调用模型；换模型请在 Bot 设置里切换）。',
    `- 渲染：${bridge.ok ? '应用内置 Electron 浏览器（已发现渲染桥描述文件；首次出图时验证连接）' : `不可用（${bridge.error}）`}`,
    `- 保存位置：${target.error ?? target.outputDir}`,
    ...(target.home === undefined ? [] : [`- Bot Home：${target.home}`]),
    `- 输出倍率：1x（默认；只有用户明确要求时才用 2x/3x）`,
    '- 严格模式：关闭（对比度 / 安全区等 lint 只返回 warning，用户视觉验收）',
    `- 字体：内置 ${fonts.total} 款 OFL 字体，随插件打包、本地加载，不访问 CDN${fonts.ok ? '' : `（缺少 ${fonts.missing.length} 个文件）`}`,
    `- 指导版本：v${GUIDE_META.version}（${GUIDE_META.chars} 字符）；方向库：10 个`,
    `- 可用尺寸：${SIZE_PRESET_IDS.map((id) => `${id} ${SIZE_PRESETS[id].width}×${SIZE_PRESETS[id].height}`).join(' / ')}`,
    '',
    '## 生成流程',
    '1. 确认主题、文案、风格、用途与尺寸；用户没说尺寸就按用途判断，判断不了就问用户。',
    '2. 调 `poster_brief` 组装简报（含确定性方向与尺寸预算）。',
    '3. 通用指导、DSL、渲染前检查与字体目录已内联在技能提示词与下面；只有换风格方向时用 `poster_guide({direction:"<id>"})` 只读对应的一张方向卡。',
    '4. 写完整 HTML；调 `render_poster`，并传 bot_home（系统提示 <bot_home> 的 path）。',
    '5. 有阻塞错误时按清单逐条修正再渲染；成功后把图片与路径告诉用户。',
  ];
  if (posters.length > 0) {
    lines.push('', '## 最近保存', ...posters.map((p) => `- ${p.id}：${p.title}（${p.width}×${p.height}）${p.png}`));
  }
  lines.push('', fontCatalogText());
  lines.push('', guideIndexMarkdown());
  return textResult(lines.join('\n'));
}

async function posterBrief(args) {
  const theme = text(args.theme).trim();
  if (theme === '') return textResult('theme（主题）不能为空。', true);
  if (theme.length > MAX_THEME) return textResult(`theme 过长（${theme.length} 字），请压到 ${MAX_THEME} 字以内。`, true);
  const copyRaw = text(args.content);
  const copy = copyRaw.length > MAX_COPY ? copyRaw.slice(0, MAX_COPY) : copyRaw;
  const style = clampText(args.style, MAX_STYLE);
  const purpose = clampText(args.purpose, MAX_PURPOSE);
  const requirements = clampText(args.requirements, MAX_REQUIREMENTS);
  const resolved = resolveSize(args, { purpose });
  if (resolved.size === null) {
    if (resolved.error !== null) return textResult(resolved.error, true);
    return textResult(
      [
        '尚未确定尺寸：用户没有明确说，purpose 也无法推断。',
        '请先根据用户对话的上下文选择，或直接询问用户想要哪种用途；确认后再次调用 poster_brief 并传 size_preset（或 width/height）。',
        '',
        '可用尺寸：',
        sizeHelp(),
        '',
        '不要不询问就默认用某一个尺寸。',
      ].join('\n'),
    );
  }
  const size = resolved.size;
  const input = { theme, copy, style, purpose, requirements, size };
  const direction = resolveDirection({ theme, style, purpose, sizePreset: size.id });
  const alternatives = directionCandidates({ theme, style, purpose, sizePreset: size.id });
  const target = args.bot_home === undefined ? null : await resolveBotHome(args.bot_home);
  const brief = buildBrief(
    { ...input, ...(target?.outputDir === undefined ? {} : { outputDir: target.outputDir }) },
    direction,
    alternatives,
  );
  const header = [
    `direction=${direction.id}`,
    `direction_name=${direction.name}`,
    `size=${size.id}`,
    `width=${size.width}`,
    `height=${size.height}`,
    `size_source=${resolved.source ?? 'explicit'}`,
    ...(target?.outputDir === undefined ? [] : [`output_dir=${target.outputDir}`]),
    ...(copyRaw.length > MAX_COPY ? [`note=content 已按 ${MAX_COPY} 字截断`] : []),
  ].join('；');
  return textResult(`${header}\n\n${brief}`);
}

async function posterGuide(args) {
  const sections = args.sections;
  const out = readGuide({
    sections,
    direction: text(args.direction),
  });
  if (out.length > 120_000) return textResult(out.slice(0, 120_000) + '\n\n（输出已截断）');
  return textResult(out);
}

function insideDir(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function readHtmlArg(args, allowedRoot) {
  if (typeof args.html === 'string' && args.html.trim() !== '') {
    return { html: args.html, source: 'inline' };
  }
  const rawPath = text(args.html_path).trim();
  if (rawPath === '') return { error: '需要提供 html（完整文档）或 html_path（Bot Home 内的 HTML 文件）。' };
  const absolute = path.resolve(expandHome(rawPath, os.homedir()));
  if (typeof allowedRoot !== 'string' || allowedRoot === '') {
    return { error: 'html_path 需要先确定 Bot Home；请传 bot_home。' };
  }
  const rootReal = await realpath(allowedRoot).catch(() => null);
  const fileReal = await realpath(absolute).catch(() => null);
  if (rootReal === null || fileReal === null || !insideDir(rootReal, fileReal)) {
    return { error: `html_path 必须是 Bot Home 内的文件：${absolute}` };
  }
  let info;
  try {
    info = await stat(fileReal);
  } catch {
    return { error: `html_path 不存在：${absolute}` };
  }
  if (!info.isFile()) return { error: `html_path 不是文件：${absolute}` };
  if (info.size > 40 * 1024 * 1024) {
    return { error: `HTML 文件过大（${(info.size / 1024 / 1024).toFixed(1)}MB），上限 40MB（含内嵌字体）` };
  }
  try {
    return { html: await readFile(fileReal, 'utf8'), source: fileReal };
  } catch (error) {
    return { error: `读取 html_path 失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

let renderQueue = Promise.resolve();

async function renderPosterTool(args) {
  const target = await botOutput(args.bot_home);
  if (target.error !== undefined) return textResult(target.error, true);
  const loaded = await readHtmlArg(args, target.home);
  if (loaded.error !== undefined) return textResult(loaded.error, true);
  const stage = extractStageSize(loaded.html);
  const resolved = resolveSize(args, { stage, purpose: '' });
  if (resolved.size === null) {
    return textResult(
      resolved.error ??
        '未指定尺寸，也无法从 HTML 的 stage 读取 data-width/data-height。请传 size_preset，或给 stage 加上 data-width/data-height。',
      true,
    );
  }
  const size = resolved.size;
  const scale = Number.isInteger(args.scale) ? Math.min(3, Math.max(1, args.scale)) : 1;
  if (
    size.width * scale > 8192 ||
    size.height * scale > 8192 ||
    size.width * size.height * scale * scale > 32_000_000
  ) {
    return textResult('输出像素过大：请降低画布尺寸或倍率（单边 ≤8192px，总像素 ≤32MP）。', true);
  }
  const allowEmoji = args.allow_emoji === true;
  // Strict mode is intentionally off: contrast / safe-area lint is advice;
  // the user gives the visual acceptance. DSL/structure/font errors still block.
  const validation = validatePoster({
    html: loaded.html,
    width: size.width,
    height: size.height,
    strict: false,
    allowEmoji,
  });
  if (!validation.ok) {
    const hint =
      (validation.structuralErrors?.length ?? 0) > 0
        ? '按上面的清单逐条修正 HTML，然后再次调用 render_poster；不要整份重写，除非结构本身错了。'
        : '按上面的清单逐条修正后重试；如果这是用户明确要求的风格且可读性没问题，可以保留当前设计。';
    return textResult(`渲染前校验未通过。\n\n${issuesBlock(validation.errors, validation.warnings)}\n\n${hint}`, true);
  }

  const run = async () => {
    const rendered = await renderPoster({
      html: validation.normalizedHtml,
      width: size.width,
      height: size.height,
      scale,
      // 与 render.mjs 的默认/上限同一口径（5 分钟）：宁可慢也不要中途判失败。
      timeoutMs: RENDER_TIMEOUT_MS,
    });
    if (!rendered.ok) {
      return textResult(
        `渲染失败：${rendered.error ?? '未知错误'}\n\n` +
          '插件使用 KepCup 应用内置的 Electron 浏览器，不依赖系统 Chrome。' +
          '请确认桌面端正在运行，且当前版本包含内置渲染桥；若刚升级应用，重启后再试。',
        true,
      );
    }
    const saved = await buildSavedHtml(validation.normalizedHtml);
    const title =
      clampText(args.title, 120).trim() ||
      /<title>([\s\S]*?)<\/title>/i.exec(validation.normalizedHtml)?.[1]?.trim() ||
      '海报';
    const direction = directionById(text(args.direction)) ?? null;
    const warnings = [...new Set([...validation.warnings, ...rendered.warnings, ...saved.warnings])];
    const hasFontLink = /<link\b[^>]*href\s*=\s*["']\/fonts\//i.test(saved.html);
    const hasEmbeddedFont = saved.html.includes('data:font/woff2;base64,');
    if (!hasFontLink && saved.fontIds.length > 0 && !hasEmbeddedFont) {
      warnings.push('字体资源没有成功内嵌，保存的 HTML 可能回落到系统字体。');
    }
    const htmlSelfContained = !hasFontLink && (saved.fontIds.length === 0 || hasEmbeddedFont);
    const meta = await savePoster({
        png: rendered.png,
        html: saved.html,
        title,
        direction: direction?.id ?? null,
        directionName: direction?.name ?? null,
        preset: size.id.startsWith('custom-') ? null : resolved.preset,
        width: size.width,
        height: size.height,
        pixelWidth: rendered.width,
        pixelHeight: rendered.height,
        scale,
        warnings,
        outputDir: target.outputDir,
        renderer: rendered.renderer,
        htmlSelfContained,
        htmlFonts: saved.fontIds,
        htmlBytes: byteLength(saved.html),
      });
    const htmlLabel = saved.fontIds.length > 0 && htmlSelfContained ? 'HTML（字体已内嵌）' : 'HTML';
    const lines = [
      '海报已生成并保存。',
      `- 标题：${meta.title}`,
      `- PNG：${meta.png}`,
      `- ${htmlLabel}：${meta.html ?? '（未保存）'}`,
      `- 尺寸：${size.width}×${size.height}（输出 ${meta.pixelWidth}×${meta.pixelHeight}，${scale}x）`,
      `- 渲染：应用内置 Electron 浏览器`,
      `- 字体：${saved.fontIds.length > 0 ? `${saved.fontIds.join('、')}${hasEmbeddedFont ? '（已内嵌）' : '（未内嵌）'}` : '未使用白名单字体'}`,
      ...(direction ? [`- 方向：${direction.name}（${direction.id}）`] : []),
      ...(meta.warnings.length > 0 ? ['', issuesBlock([], meta.warnings)] : []),
      '',
      '图片已作为 image 内容块返回，可直接展示给用户；后续可用 list_posters / get_poster 取回，HTML 可继续改文案再渲染。',
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (rendered.png.length <= 12 * 1024 * 1024) {
      content.push({ type: 'image', data: rendered.png.toString('base64'), mimeType: 'image/png' });
    } else {
      content[0].text += `\n\n（图片 ${(rendered.png.length / 1024 / 1024).toFixed(1)}MB 超过内联上限，只返回路径。）`;
    }
    return { content };
  };

  const result = renderQueue.then(run, run);
  renderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function listPostersTool(args) {
  const target = await botOutput(args.bot_home);
  if (target.error !== undefined) return textResult(target.error, true);
  const limit = Number.isInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 10;
  const posters = await listPosters(target.outputDir, limit);
  if (posters.length === 0) {
    return textResult(`输出目录里还没有海报：${target.outputDir}`);
  }
  const lines = [`# 已保存海报（${posters.length} 条，目录 ${target.outputDir}）`];
  for (const p of posters) {
    lines.push(
      `- ${p.id}｜${p.title}｜${p.width}×${p.height}｜${p.createdAtText ?? ''}${p.directionName ? `｜${p.directionName}` : ''}`,
      `  PNG: ${p.png}`,
      ...(p.html ? [`  HTML: ${p.html}`] : []),
    );
  }
  return textResult(lines.join('\n'));
}

async function getPosterTool(args) {
  const target = await botOutput(args.bot_home);
  if (target.error !== undefined) return textResult(target.error, true);
  const found = await findPoster(target.outputDir, text(args.id_or_path));
  if (found === null) {
    return textResult(`没有找到海报「${args.id_or_path}」。先用 list_posters 查看已保存的 id / 路径。`, true);
  }
  const png = await readPng(found.png);
  if (png === null) return textResult(`图片不可读或过大：${found.png}`, true);
  const content = [
    {
      type: 'text',
      text: `# ${found.title}\n- PNG：${found.png}${found.html ? `\n- HTML：${found.html}` : ''}${
        found.width ? `\n- 尺寸：${found.width}×${found.height}` : ''
      }${found.createdAtText ? `\n- 创建：${found.createdAtText}` : ''}`,
    },
  ];
  if (png.length <= 12 * 1024 * 1024) {
    content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  }
  return { content };
}

const HANDLERS = {
  poster_context: posterContext,
  poster_brief: posterBrief,
  poster_guide: posterGuide,
  render_poster: renderPosterTool,
  list_posters: listPostersTool,
  get_poster: getPosterTool,
};

export async function callTool(name, args) {
  const handler = HANDLERS[name];
  if (handler === undefined) {
    return textResult(`未知工具：${name}`, true);
  }
  try {
    return await handler(args !== null && typeof args === 'object' ? args : {});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return textResult(`工具执行失败：${message}`, true);
  }
}

