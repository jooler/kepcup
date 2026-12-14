#!/usr/bin/env node
/**
 * Generate skills/poster-design/** from the single guidance sources in src/.
 *
 *   node scripts/gen-skill.mjs          # write
 *   node scripts/gen-skill.mjs --check  # verify tracked files are current
 *
 * Progressive disclosure only applies to the 10 style direction cards. Every
 * mandatory piece (design guide, size budgets, DSL, review checks, fonts) is
 * inlined into SKILL.md so the Bot reads it as the task prompt and only fetches
 * the one direction card it decided to use.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUIDE_META } from '../src/guidance/sections.js';
import { DIRECTION_GUIDES, universalGuidanceMarkdown } from '../src/guidance/index.js';
import { BUILTIN_FONTS, fontTableMarkdown } from '../src/guidance/fonts.js';
import { DIRECTIONS, directionMarkdown } from '../src/guidance/directions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const skillDir = path.join(root, 'skills', 'poster-design');
const refsDir = path.join(skillDir, 'references');
const check = process.argv.includes('--check');

const files = new Map();
for (const direction of DIRECTIONS) {
  const doc = DIRECTION_GUIDES.find((entry) => entry.id === direction.id);
  if (doc === undefined) throw new Error(`缺少方向文档定义：${direction.id}`);
  files.set(doc.file, `${directionMarkdown(direction.id)}\n`);
}

const directionRows = DIRECTION_GUIDES.map(
  (d) =>
    `| \`${d.id}\` | ${d.title} | ${d.summary} | ${d.readWhen} | \`${d.file}\` |`,
).join('\n');

files.set(
  'SKILL.md',
  `---
name: poster-design
description: 生成封面 / 海报 / 社交媒体配图（公众号头图、视频封面、小红书配图、活动海报、文章封面等）。当用户要求做封面/海报/配图，或任务、文章、视频、活动需要一张封面图时使用；内置 10 个风格方向与 23 款字体，按主题、文案、风格与尺寸写 HTML，用应用内置浏览器渲染成 PNG，保存到 Bot Home。
---

# 海报设计（封面 / 海报 / 配图）

> 本提示词已内联执行任务必读的全部通用指导（设计判断、版式、排版、颜色、图形、文案、反套路、自检、尺寸预算、DSL、渲染前检查）与 23 款字体目录。**只有风格方向卡按需读**：决定用哪个方向后，只读对应的一张方向卡。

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
2. **调 \`poster_brief\`**：它按主题 / 风格 / 用途确定性地给出一个建议方向（名称 + 摘要），并返回尺寸预算、完整字体目录、输出规范与方向文档索引。不要跳过它自己猜方向。
3. **按需读风格方向卡**：通用指导、DSL、检查与字体已全部内联在本提示词与简报里，不需要另读；只有决定采用或改用某个风格方向时，才读对应的一张方向卡：\`poster_guide({direction:"<id>"})\` 或直接读 \`references/directions/<id>.md\`。一次只读一张，不要一次把 10 张全读。
4. **写完整 HTML**：\`<html data-doc-version="1">\` + 恰好一个 \`.pg-stage\`；元素 ≤30、文档 ≤64KB、无图片、只用白名单字体、样式全部内联。
5. **调 \`render_poster\`**（传完整 HTML，或先写到 Bot Home 再传 \`html_path\`），并传 \`bot_home\`（系统提示 \`<bot_home>\` 里的 path）。插件用**应用内置 Electron 浏览器**出图，保存 PNG 与自带字体的 HTML；对比度 / 安全区 warning 由用户视觉验收，结构错误按清单修正。
6. **交付**：成功后把图片与保存路径告诉用户。后续可用 \`list_posters\` / \`get_poster\` 取回；保存的 HTML 可以继续改文案再渲染。

${universalGuidanceMarkdown()}

## 内置字体白名单（${BUILTIN_FONTS.length} 款，不需要按需读；只能逐字使用下列族名与字重）

${fontTableMarkdown()}

## 风格方向文档（${DIRECTION_GUIDES.length} 个方向，每个方向一份独立文档；决定方向后只读对应 1 份）

| id | 风格 | 摘要 | 何时读 | 文件 |
|---|---|---|---|---|
${directionRows}

读法：\`poster_guide({direction:"festive"})\` 一次只读一张方向卡；\`poster_guide({sections:["editorial"]})\` 等价；也可以直接读 references 里对应文件。不要一次把 10 张方向卡都读进上下文。

## 工具（随插件提供）

| 工具 | 作用 |
|---|---|
| \`poster_context\` | Bot Home 输出目录、应用内置渲染桥、内置字体包、最近海报与方向文档索引 |
| \`poster_brief\` | 本次生成简报：优先级、意图、方向卡、尺寸预算、完整字体目录、输出规范、方向文档索引 |
| \`poster_guide\` | 读单张风格方向卡；无参数返回 10 个方向的标题 + 摘要索引 |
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
  const expectedFiles = new Set(files.keys());
  if (existsSync(refsDir)) {
    const walk = (relativeDir) => {
      for (const entry of readdirSync(path.join(skillDir, relativeDir), { withFileTypes: true })) {
        const rel = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(rel);
        } else if (!expectedFiles.has(rel)) {
          console.error(`unexpected ${path.join('skills/poster-design', rel)}`);
          failed++;
        }
      }
    };
    walk('references');
  }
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
