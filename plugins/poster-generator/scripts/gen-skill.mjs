#!/usr/bin/env node
/**
 * Generate skills/poster-design/** from the single guidance sources in src/.
 *
 *   node scripts/gen-skill.mjs          # write
 *   node scripts/gen-skill.mjs --check  # verify tracked files are current
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_SECTIONS, GUIDE_META } from '../src/guidance/sections.js';
import { GUIDE_SECTIONS } from '../src/guidance/index.js';
import { sizeIndexMarkdown } from '../src/guidance/sizes.js';
import { fontIndexMarkdown } from '../src/guidance/fonts.js';
import { dslGuide } from '../src/guidance/dsl.js';
import { REVIEW_GUIDE } from '../src/guidance/review.js';
import { DIRECTIONS, directionIndexMarkdown, directionMarkdown } from '../src/guidance/directions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const skillDir = path.join(root, 'skills', 'poster-design');
const refsDir = path.join(skillDir, 'references');
const check = process.argv.includes('--check');

const coreFiles = {
  judgment: '00-judgment.md',
  layout: '01-layout.md',
  typography: '02-typography.md',
  color: '03-color.md',
  graphics: '04-graphics.md',
  copy: '05-copy.md',
  'anti-patterns': '06-anti-patterns.md',
  'self-check': '07-self-check.md',
};

const files = new Map();
for (const section of CORE_SECTIONS) {
  const body = section.body.replace(/^###\s+\d+\.\s+.*\n/, '');
  files.set(
    `references/${coreFiles[section.id]}`,
    `# ${section.title}\n\n> 摘要：${section.summary}\n\n${body}\n`,
  );
}
files.set('references/08-size.md', `${sizeIndexMarkdown()}\n`);
files.set('references/09-fonts.md', `${fontIndexMarkdown()}\n`);
files.set('references/10-dsl.md', `${dslGuide()}\n`);
files.set('references/11-review.md', `${REVIEW_GUIDE}\n`);
files.set('references/directions.md', `${directionIndexMarkdown()}\n`);
for (const direction of DIRECTIONS) {
  files.set(`references/directions/${direction.id}.md`, `${directionMarkdown(direction.id)}\n`);
}

const indexRows = GUIDE_SECTIONS.map((s) => {
  const file =
    coreFiles[s.id] ??
    ({ size: '08-size.md', fonts: '09-fonts.md', dsl: '10-dsl.md', review: '11-review.md', directions: 'directions.md' })[s.id] ??
    '';
  return `| \`${s.id}\` | ${s.title} | ${s.summary} | ${s.readWhen} | \`references/${file}\` |`;
}).join('\n');

files.set(
  'SKILL.md',
  `---
name: poster-design
description: 生成封面 / 海报 / 社交媒体配图（公众号头图、视频封面、小红书配图、活动海报、文章封面等）。当用户要求做封面/海报/配图，或任务、文章、视频、活动需要一张封面图时使用；按主题、文案、风格与尺寸写 HTML，用应用内置浏览器渲染成 PNG，保存到 Bot Home。
---

# 海报设计（封面 / 海报 / 配图）

## 优先级（先读，冲突时按这个顺序）

**指导只是参考，不是决议。**

1. **用户明确要求是第一权重**：文案、事实、风格、品牌色、必须出现的文字、禁用项。用户说“就要紫蓝渐变”“就要喜庆红金”，照做，即使与下面的默认审美相反。
2. **用户内容的适用性是第二权重**：主题、受众、用途、媒介、必须传达的信息。内容明显更适合另一个方向时，换方向并执行到底。
3. **在这个前提下**，选择合适的指导做参考，并在其基础上细化、优化。要偏离默认审美，理由必须是内容或用户要求，而不是“更安全/更省事”。

宁可把一个方向执行到 80%，也不要把五个方向各试 30%。

## 外部事实与参考图

- 主题涉及实时或外部事实（节日日期、品牌活动、时事、行业数据、地域信息）时，先核实；当前环境有 web_search 时同一任务最多检索 3 次。检索结果的 URL、来源与检索过程**不得**出现在海报画面中。
- 用户提供参考图时：只借鉴其配色、构图、材质、图形语言与氛围，不照抄其中的文字、品牌、logo，也不要把参考图本身作为画面元素。

## 何时用

- 用户要封面 / 海报 / 配图 / 头图 / 社交图 / 活动图 / 宣传图；
- 任务、文章、视频、活动需要一张封面；
- 用户要改已有海报的文案 / 尺寸 / 风格（用保存的 HTML 继续改再渲染）。

## 流程（不要跳步）

1. **确认意图**：主题、必须出现的文案与事实、风格或禁用项、用途、尺寸。用户没说尺寸时按用途判断；判断不了就直接问用户，不要默认套一个尺寸。常用预设：
   - 公众号头图 900×383（\`wechat-cover\`）
   - 小红书 / 竖版 1080×1440（\`xhs-vertical\`）
   - 小红书笔记长图 1242×1660（\`xhs-note\`）
   - 方形 / 朋友圈 1080×1080（\`square-1080\`）
   - 视频封面 / B 站 1920×1080（\`video-cover\`）
   - 文章封面 / 横版 4:3 1200×900（\`classic-4-3\`）
2. **调 \`poster_brief\`**：它按主题 / 风格 / 用途确定性地发一个方向卡，并返回尺寸预算、字体目录、输出规范与指导索引。不要跳过它自己猜方向。
3. **按需读指导**（渐进披露，不要一次全读）：写 HTML 前至少读 \`dsl\`；建议读 \`layout\`、\`typography\`、\`color\`、\`review\`；换方向时读 \`directions\` 或 \`poster_guide({direction:"<id>"})\`。可以用 \`poster_guide({sections:[...]})\`，也可以直接读本技能目录下的 references 文件（见下表）。
4. **写完整 HTML**：\`<html data-doc-version="1">\` + 恰好一个 \`.pg-stage\`；元素 ≤30、文档 ≤64KB、无图片、只用白名单字体、样式全部内联。
5. **调 \`render_poster\`**（传完整 HTML，或先写到 Bot Home 再传 \`html_path\`），并传 \`bot_home\`（系统提示 \`<bot_home>\` 里的 path）。插件用**应用内置 Electron 浏览器**出图，保存 PNG 与自带字体的 HTML；对比度 / 安全区 warning 由用户视觉验收，结构错误按清单修正。
6. **交付**：成功后把图片与保存路径告诉用户。后续可用 \`list_posters\` / \`get_poster\` 取回；保存的 HTML 可以继续改文案再渲染。

## 指导索引（标题 + 摘要；详情按需读）

| id | 标题 | 摘要 | 何时读 | 文件 |
|---|---|---|---|---|
${indexRows}

方向卡：\`references/directions/<id>.md\`（editorial / swiss / dark-signal / literary / pop / festive / fresh / mono / data / zine）。

## 工具（随插件提供）

| 工具 | 作用 |
|---|---|
| \`poster_context\` | Bot Home 输出目录、应用内置渲染桥、内置字体包、最近海报与指导索引 |
| \`poster_brief\` | 本次生成简报：优先级、意图、方向卡、尺寸预算、字体目录、输出规范、指导索引 |
| \`poster_guide\` | 按需读指导章节 / 方向卡 / 完整指南 |
| \`render_poster\` | 校验 + 应用内置浏览器渲染 PNG + 保存自带字体的 HTML（返回图片与路径） |
| \`list_posters\` / \`get_poster\` | 列出 / 取回已保存海报 |

不需要登录、账号、API Key 或浏览器配置：设计由**当前 Bot 的模型**完成；渲染用应用内置 Electron 浏览器，字体随插件内置，不访问 CDN。

## 硬规则（设计目标；渲染时结构错误阻塞，对比度/安全区为 warning）

- 不编造价格、日期、销量、奖项、评价、品牌 logo、门店地址；用户没给的事实不写。
- 正文对比度 ≥4.5:1；大字（≥24px 或 ≥18.66px 且 ≥700）≥3:1。
- 文字在安全区内（左右 / 上边距 ≥画布 4%），不被不透明元素遮挡。
- 无图片素材：不要 \`<img>\`、外链图、data 图；视觉用字体、几何、真实数据、材质表达。
- 元素 ≤30、文档 ≤64KB、字体只用白名单、单个文件完整 HTML。
- 保存到 Bot Home：\`<bot_home>/generator/plugins/poster-generator\`；调用工具时传 \`bot_home\`。

> 指导版本 v${GUIDE_META.version}（FULL ${GUIDE_META.chars} 字符）。这套指导移植自 poster_generator 的生成管线，见 NOTICE。
`,
);

// One trailing newline for every generated file (guidance sources already end
// with one; without normalization the template adds a blank line at EOF).
for (const [rel, content] of files) {
  files.set(rel, content.replace(/\n+$/, '\n'));
}

if (check) {
  let failed = 0;
  for (const [rel, expected] of files) {
    const absolute = path.join(skillDir, rel);
    if (!existsSync(absolute)) {
      console.error(`missing ${path.join('skills/poster-design', rel)}`);
      failed++;
      continue;
    }
    if (readFileSync(absolute, 'utf8') !== expected) {
      console.error(`stale ${path.join('skills/poster-design', rel)}`);
      failed++;
    }
  }
  if (failed > 0) {
    console.error(`\n技能文件与 src/guidance 不一致（${failed} 个）。运行：node scripts/gen-skill.mjs`);
    process.exit(1);
  }
  console.log(`skills/poster-design 已是最新（${files.size} 个文件）`);
  process.exit(0);
}

rmSync(refsDir, { recursive: true, force: true });
mkdirSync(path.join(refsDir, 'directions'), { recursive: true });
for (const [rel, content] of files) {
  const absolute = path.join(skillDir, rel);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}
console.log(`generated skills/poster-design（${files.size} 个文件）`);
