import { CORE_SECTIONS, GUIDE_META } from './sections.js';
export { GUIDE_META };
import {
  DIRECTIONS,
  directionById,
  directionIndex,
  directionIndexMarkdown,
  directionMarkdown,
} from './directions.js';
import { SIZE_PRESETS, sizeBrief, sizeIndexMarkdown } from './sizes.js';
import { fontCatalogText } from './fonts.js';
import { dslGuide, SYSTEM_SPEC } from './dsl.js';
import { REVIEW_GUIDE } from './review.js';

/**
 * 渐进披露的唯一层级：10 个风格方向，每个方向一份独立方向卡。
 * 通用设计指导、尺寸、DSL、渲染前检查与字体都是「执行任务必读」，全部内联在
 * SKILL.md 提示词 / poster_brief / poster_context 中，不再拆成按需读的章节文档。
 */
export const DIRECTION_GUIDES = DIRECTIONS.map((direction) => ({
  id: direction.id,
  title: direction.name,
  summary: `${direction.intent}适合：${direction.bestFor}。`,
  readWhen: '决定采用或改用这个风格方向时，读它的方向卡（色板 / 字体 / 构图 / 材质 / 签名动作）。',
  file: `references/directions/${direction.id}.md`,
}));

export const GUIDANCE_DOCS = DIRECTION_GUIDES;

export function guideIndexMarkdown() {
  const rows = DIRECTION_GUIDES.map(
    (d) =>
      `- **${d.title}**（\`${d.id}\`）：${d.summary}\n  - 何时读：${d.readWhen}\n  - 读法：\`poster_guide({direction:"${d.id}"})\` 或直接读 \`${d.file}\``,
  );
  return `# 风格方向文档索引（${DIRECTION_GUIDES.length} 个方向，每个方向一份独立文档）

通用设计指导（判断、版式、中文排版、颜色、图形、文案、反套路、自检）、尺寸预算、输出规范（DSL）、
渲染前确定性检查与 23 款内置字体都是执行任务必读内容，已全部内联在技能提示词（SKILL.md）与
海报生成简报里，不需要按需读。

只有风格方向按需读：决定方向后只读对应的一张方向卡，不要一次把 10 张全读进上下文。

${rows.join('\n')}

> 读法：\`poster_guide({direction:"festive"})\` 一次只读一张方向卡；\`poster_guide({sections:["editorial"]})\` 等价。
`;
}

/** 通用设计指导（任务必读，全部内联进 SKILL.md 提示词，不需要按需读）。 */
export function universalGuidanceMarkdown() {
  return `## 设计判断与审美起点（通用指导，必读）

${GUIDE_META.full}

## 尺寸预算（按画布尺寸查）

${sizeIndexMarkdown().replace(/^#\s+.*\n+/, '')}

## 输出规范（DSL，写 HTML 前必读）

${dslGuide()}

## 渲染前确定性检查

${REVIEW_GUIDE.replace(/^#\s+.*\n+/, '')}
`;
}

export function readGuide(input = {}) {
  const parts = [];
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
    if (id === 'directions' || id === 'guide') {
      parts.push(guideIndexMarkdown());
      continue;
    }
    const prefixed = /^direction:(.+)$/.exec(id)?.[1];
    const direction =
      directionById(id) ?? (prefixed !== undefined ? directionById(prefixed) : null);
    if (direction !== null) {
      parts.push(directionMarkdown(direction.id));
      continue;
    }
    parts.push(
      `（没有风格方向「${id}」。可用方向：${DIRECTION_GUIDES.map((d) => d.id).join('、')}；用 poster_guide({direction:"<id>"}) 一次只读一张方向卡）`,
    );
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
 * + full font catalog + output spec + direction-doc index. Universal guidance
 * lives inline in SKILL.md; only style direction cards are read on demand.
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
  const directionIndexList = DIRECTION_GUIDES.map(
    (d) =>
      `- ${d.title}（\`${d.id}\`）：${d.summary}\n  - 何时读：${d.readWhen}；读法：\`poster_guide({direction:"${d.id}"})\` 或 \`${d.file}\``,
  ).join('\n');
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

## 本次建议方向：${direction.name}（${direction.id}）

- 意图：${direction.intent}
- 适合：${direction.bestFor}

这只是建议，不是决议。决定采用这个方向后，再读它的方向卡：\`poster_guide({direction:"${direction.id}"})\` 或 \`references/directions/${direction.id}.md\`。如果内容或用户要求更适合别的方向，改用那个方向，并且只读那一张方向卡。
- 其他可选方向：${alt || '无'}

${sizeBrief(size.width, size.height)}

${fontCatalogText()}

## 输出规范
${SYSTEM_SPEC}

## 风格方向文档（10 个方向，各 1 份独立文档；决定方向后只读对应 1 份）
${directionIndexList}

> 通用设计指导（判断、版式、排版、颜色、图形、文案、反套路、自检）、尺寸预算、完整 DSL 与渲染前检查已全部内联在技能提示词（SKILL.md）里；字体目录已在上方给出。只有风格方向卡按需读，一次只读一张。

## 生成流程
1. 先定一句话主张、受众、语气、签名（不要输出解释）。
2. 决定方向后，只读对应的一张方向卡，再建立视觉系统；内容明显更适合另一个方向时改到「${alt || '其他方向'}」，并只读那一张。
3. 按技能提示词里的通用设计指导执行；换方向时只用 \`poster_guide({direction:"<id>"})\` 读那一张方向卡，一次只读一张。字体目录已在上方给出，不需要另读。
4. 写完整 HTML（≤30 元素、≤64KB、无图片、只用白名单字体；尺寸用 stage 的 data-width/data-height 写死）。
5. 调 \`render_poster\`，并传 \`bot_home\`（系统提示 \`<bot_home>\` 的 path）。插件用应用内置 Electron 浏览器出图，保存 PNG 与自带字体的 HTML；对比度 / 安全区 warning 由用户视觉验收。
6. 成功后在回复里给出图片与保存路径；需要复用 HTML 时用 \`list_posters\` / \`get_poster\`。

## 当前时间
${beijingTime()}
（仅用于判断时效性与节日/档期；除非主题需要，不要在画面中展示日期或星期。）`;
}

export { directionIndex, directionIndexMarkdown, directionMarkdown };
