import { GUIDE_META } from './sections.js';
export { GUIDE_META };
import {
  DIRECTIONS,
  directionById,
  directionIndex,
  directionIndexMarkdown,
  directionMarkdown,
} from './directions.js';
import { SIZE_PRESETS, sizeIndexMarkdown } from './sizes.js';
import { dslGuide } from './dsl.js';
import { REVIEW_GUIDE } from './review.js';
import { BUILTIN_FONTS } from './fonts.js';

/**
 * 渐进披露的唯一层级：10 个风格方向，每个方向一份独立方向卡。
 * 通用设计指导、尺寸、DSL、渲染前检查与字体都是「执行任务必读」，全部内联在
 * SKILL.md 提示词中，不再拆成按需读的章节文档。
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
渲染前确定性检查与 ${BUILTIN_FONTS.length} 款内置字体都是执行任务必读内容，已全部内联在技能提示词（SKILL.md）里，
不需要按需读。

只有风格方向按需读：可按需读一张或多张方向卡，只读当前任务需要的，不要无目的把 10 张全读进上下文。

${rows.join('\n')}

> 读法：\`poster_guide({direction:"festive"})\` 读一张；\`poster_guide({sections:["editorial","festive"]})\` 一次读多张；也可以直接读 references 里对应文件。方向文档彼此独立，不会合并成一份。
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
      `（没有风格方向「${id}」。可用方向：${DIRECTION_GUIDES.map((d) => d.id).join('、')}；用 poster_guide({direction:"<id>"}) 或 poster_guide({sections:[...]}) 读取）`,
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
 * Assemble the per-task brief: user intent, deterministic direction
 * suggestion, environment status and current time. Universal guidance, fonts,
 * size table, DSL, review checks and the direction index live inline in
 * SKILL.md and are intentionally NOT repeated here.
 */
export function buildBrief(input, direction, alternatives, env = {}) {
  const size = input.size;
  const preset = SIZE_PRESETS[size.id];
  const requirements = typeof input.requirements === 'string' ? input.requirements.trim() : '';
  const userLines = [
    `- 主题：${input.theme}`,
    `- 文案：${input.copy.trim() === '' ? '（未提供，按主题代拟）' : input.copy}`,
    `- 风格：${input.style.trim() === '' ? '（未指定：按主题、受众与用途选择；不要默认沿用上一张的套路）' : input.style}`,
    `- 用途：${input.purpose.trim() === '' ? '通用封面' : input.purpose}`,
    `- 画布：${size.id}${preset === undefined ? '' : `（预设）`} = ${size.width}×${size.height}px（stage 的 data-width="${size.width}" data-height="${size.height}" 与 style 的 width:${size.width}px;height:${size.height}px 必须逐字使用这对数值）`,
    ...(requirements === '' ? [] : [`- 补充要求（最高优先级）：${requirements}`]),
  ];
  const alt = alternatives.filter((d) => d.id !== direction.id).map((d) => d.name).join(' / ');
  const outputLine =
    typeof input.outputDir === 'string' && input.outputDir !== ''
      ? `- 保存位置：${input.outputDir}（PNG + 自带字体的 HTML）`
      : typeof env.outputNote === 'string' && env.outputNote !== ''
        ? `- 保存位置：${env.outputNote}`
        : '- 保存位置：未确定（调用 poster_brief 时传 bot_home 可解析输出目录）';
  const envLines = [
    outputLine,
    ...(typeof env.renderer === 'string' && env.renderer !== ''
      ? [`- 渲染桥：${env.renderer}`]
      : []),
    ...(typeof env.fonts === 'string' && env.fonts !== '' ? [`- 字体包：${env.fonts}`] : []),
    ...(Array.isArray(env.recent) && env.recent.length > 0
      ? [
          `- 最近保存：${env.recent
            .slice(0, 5)
            .map((p) => `${p.id}（${p.title}，${p.width}×${p.height}）`)
            .join('；')}`,
        ]
      : ['- 最近保存：无']),
  ];
  return `# 本次海报生成简报

## 用户意图
${userLines.join('\n')}

## 本次建议方向：${direction.name}（${direction.id}）

- 意图：${direction.intent}
- 适合：${direction.bestFor}
- 采用或改用时读方向卡：\`poster_guide({direction:"${direction.id}"})\` 或直接读 \`references/directions/${direction.id}.md\`；可按需一次读一张或多张方向卡，只读当前任务需要的，不要无目的把 10 张全读。
- 其他候选方向：${alt || '无'}（完整方向索引与摘要见技能提示词）

## 环境
${envLines.join('\n')}

## 当前时间
${beijingTime()}
（仅用于判断时效性与节日/档期；除非主题需要，不要在画面中展示日期或星期。）

> 通用设计指导、字体目录、尺寸预算表、DSL、渲染前检查与风格方向索引已内联在技能提示词（SKILL.md），本简报不再重复。`;
}

export { directionIndex, directionIndexMarkdown, directionMarkdown };
