import { CORE_SECTIONS, GUIDE_META } from './sections.js';
export { GUIDE_META };
import {
  directionBrief,
  directionById,
  directionIndex,
  directionIndexMarkdown,
  directionMarkdown,
} from './directions.js';
import { SIZE_PRESETS, sizeBrief, sizeIndexMarkdown } from './sizes.js';
import { fontCatalogCompact, fontCatalogText, fontIndexMarkdown } from './fonts.js';
import { dslGuide, SYSTEM_SPEC } from './dsl.js';
import { REVIEW_GUIDE } from './review.js';

const EXTRA_SECTIONS = [
  {
    id: 'size',
    title: '尺寸预算',
    summary: '6 个尺寸预设的字号区间、文本块、字数与安全区 px；未知尺寸按 4% 安全区计算。',
    readWhen: '确定画布后、定字号前读。',
  },
  {
    id: 'fonts',
    title: '字体白名单与选型',
    summary: '23 款内置 OFL 字体：id、精确族名、字重、气质与适合；含仅拉丁字体的 fallback 规则。',
    readWhen: '定字体角色时读；不确定某字体是否可用时读。',
  },
  {
    id: 'dsl',
    title: '输出规范（DSL）',
    summary: '完整 HTML 骨架、注解、权威 CSS/标签白名单、单位与数量上限；写 HTML 时必读。',
    readWhen: '开始写 HTML 前必读。',
  },
  {
    id: 'review',
    title: '渲染前确定性检查',
    summary: '插件会执行的阻塞项与警告项：结构、图片、字体、对比度、安全区、AI 味与文案预算。',
    readWhen: '写完 HTML、调用 render_poster 前读。',
  },
  {
    id: 'directions',
    title: '风格方向库',
    summary: '10 个方向（报刊编辑 / 瑞士网格 / 暗色信号 / 手写人文 / 高饱和波普 / 节庆红金 / 清新自然 / 极简单色 / 数据图谱 / 孔版拼贴）的意图、适合与关键词。',
    readWhen: '建议方向不合适、想换一个时读。',
  },
];

export const GUIDE_SECTIONS = [
  ...CORE_SECTIONS.map(({ id, title, summary, readWhen }) => ({ id, title, summary, readWhen })),
  ...EXTRA_SECTIONS,
];

export function guideIndexMarkdown() {
  const rows = GUIDE_SECTIONS.map(
    (s) => `- **${s.title}**（\`${s.id}\`）：${s.summary}\n  - 何时读：${s.readWhen}`,
  );
  return `# 海报设计指导索引（v${GUIDE_META.version}）

指导只是参考，不是决议。生成时，**用户明确要求是第一权重，用户内容的适用性是第二权重**；在这个前提下选择下面的指导做参考，并在此基础上细化、优化。用户点名要某种风格/颜色/版式时，照做，即使与默认审美相反。

${rows.join('\n')}

> 需要全文时调用 \`poster_guide({ sections: ["layout","typography","color","self-check"] })\`；只需要一个方向时调用 \`poster_guide({ direction: "festive" })\`。不要一次把全部指导读进上下文。
`;
}

function coreBody(id) {
  const section = CORE_SECTIONS.find((s) => s.id === id);
  if (section === undefined) return null;
  const body = section.body.replace(/^###\s+\d+\.\s+.*\n/, '');
  return `# ${section.title}\n\n${body}`;
}

export function readGuide(input = {}) {
  const parts = [];
  if (input.full === true) {
    parts.push(`# 海报设计指南（完整版，v${GUIDE_META.version}）\n\n${GUIDE_META.full}`);
  }
  const sections = Array.isArray(input.sections)
    ? input.sections
    : typeof input.sections === 'string'
      ? [input.sections]
      : [];
  const seen = new Set();
  for (const raw of sections) {
    const id = String(raw).trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    if (id === 'size') {
      parts.push(sizeIndexMarkdown());
      continue;
    }
    if (id === 'fonts') {
      parts.push(fontIndexMarkdown());
      continue;
    }
    if (id === 'dsl') {
      parts.push(dslGuide());
      continue;
    }
    if (id === 'review') {
      parts.push(REVIEW_GUIDE);
      continue;
    }
    if (id === 'directions') {
      parts.push(directionIndexMarkdown());
      continue;
    }
    if (id === 'guide') {
      parts.push(guideIndexMarkdown());
      continue;
    }
    const core = coreBody(id);
    if (core !== null) {
      parts.push(core);
      continue;
    }
    const prefixed = /^direction:(.+)$/.exec(id)?.[1];
    const direction =
      directionById(id) ??
      (prefixed !== undefined ? directionById(prefixed) : null) ??
      (id === 'direction' ? directionById(input.direction) : null);
    if (direction !== null) {
      parts.push(directionMarkdown(direction.id));
      continue;
    }
    parts.push(`（没有指导「${id}」。可用：${GUIDE_SECTIONS.map((s) => s.id).join('、')}、direction:<id>）`);
  }
  const directionId = typeof input.direction === 'string' ? input.direction.trim() : '';
  if (parts.length === 0 && directionId !== '') {
    const d = directionById(directionId);
    parts.push(d === null ? `（没有方向「${directionId}」）` : directionMarkdown(d.id));
  }
  if (parts.length === 0) return guideIndexMarkdown();
  return parts.join('\n\n---\n\n');
}

function beijingTime(now = Date.now()) {
  const d = new Date(now + 8 * 3600_000);
  const pad = (n) => String(n).padStart(2, '0');
  const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}（北京时间，星期${weekdays[d.getUTCDay()]}）`;
}

/**
 * Assemble the generation brief: user intent + dealt direction + size budget
 * + font catalog + output spec + progressive-disclosure index. This is the
 * local equivalent of poster_generator's system+user prompt assembly.
 */
export function buildBrief(input, direction, alternatives) {
  const size = input.size;
  const preset = SIZE_PRESETS[size.id];
  const userLines = [
    `- 主题：${input.theme}`,
    `- 文案：${input.copy.trim() === '' ? '（未提供，按主题代拟）' : input.copy}`,
    `- 风格：${input.style.trim() === '' ? '（未指定：按主题、受众与用途选择；不要默认沿用上一张的套路）' : input.style}`,
    `- 用途：${input.purpose.trim() === '' ? '通用封面' : input.purpose}`,
    `- 画布：${size.id}${preset === undefined ? '' : `（预设）`} = ${size.width}×${size.height}px（stage 的 data-width="${size.width}" data-height="${size.height}" 与 style 的 width:${size.width}px;height:${size.height}px 必须逐字使用这对数值）`,
    ...(input.requirements.trim() === '' ? [] : [`- 补充要求（最高优先级）：${input.requirements}`]),
    ...(typeof input.outputDir === 'string' && input.outputDir !== ''
      ? [`- 保存位置：${input.outputDir}（PNG + 自带字体的 HTML）`]
      : []),
  ];
  const alt = alternatives.filter((d) => d.id !== direction.id).map((d) => d.name).join(' / ');
  return `# 本次海报生成简报

## 决策优先级（冲突时从高到低）
1. **用户明确要求**：文案、事实、风格、品牌色、参考图、禁用项、必须出现的文字。用户说“就要紫蓝渐变”“就要喜庆红金”，照做，即使与默认审美相反。
2. **用户内容的适用性**：主题、受众、用途、媒介、必须传达的信息。内容明显更适合另一个方向时，换方向并执行到底。
3. **本次建议方向与下面的指导**：起点和兜底，不是天花板。
4. **你自己的设计判断**：在不违反前三条时，鼓励做出更大胆、更具体、更像“人做的”选择。

指导只是参考，不是决议。宁可把一个方向执行到 80%，也不要把五个方向各试 30%。如果你要偏离默认审美，理由必须是内容或用户要求，而不是“这样更安全/更省事”。

## 用户意图
${userLines.join('\n')}

## 外部事实与参考图
- 主题涉及实时或外部事实（节日日期、品牌活动、时事、行业数据、地域信息）时，先核实；当前环境有 web_search 时同一任务最多检索 3 次。检索结果的 URL、来源与检索过程不得出现在海报画面中。
- 用户提供参考图时：只借鉴其配色、构图、材质、图形语言与氛围，不照抄其中的文字、品牌、logo，也不要把参考图本身作为画面元素。

${directionBrief(direction, alternatives)}

${sizeBrief(size.width, size.height)}

${fontCatalogCompact()}

## 输出规范
${SYSTEM_SPEC}

## 可用指导（按需读详情，不要一次全读）
${GUIDE_SECTIONS.map((s) => `- ${s.title}（\`${s.id}\`）：${s.summary}\n  - 何时读：${s.readWhen}`).join('\n')}

## 生成流程
1. 先定一句话主张、受众、语气、签名（不要输出解释）。
2. 按建议方向建立视觉系统；内容明显更适合另一个方向时改到「${alt || '其他方向'}」。
3. 只读你需要的指导：\`poster_guide({ sections: [...] })\`；写 HTML 前至少读 \`layout\`、\`typography\`、\`color\`、\`dsl\`、\`review\` 中与本次相关的部分。
4. 写完整 HTML（≤30 元素、≤64KB、无图片、只用白名单字体；尺寸用 stage 的 data-width/data-height 写死）。
5. 调 \`render_poster\`，并传 \`bot_home\`（系统提示 \`<bot_home>\` 的 path）。插件用应用内置 Electron 浏览器出图，保存 PNG 与自带字体的 HTML；对比度 / 安全区 warning 由用户视觉验收。
6. 成功后在回复里给出图片与保存路径；需要复用 HTML 时用 \`list_posters\` / \`get_poster\`。

## 当前时间
${beijingTime()}
（仅用于判断时效性与节日/档期；除非主题需要，不要在画面中展示日期或星期。）`;
}

export { directionIndex, directionIndexMarkdown, directionMarkdown };
