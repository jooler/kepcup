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
 * the direction card(s) it needs. Direction docs stay independent and may be
 * read one or several at a time.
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
description: 生成封面 / 海报 / 社交媒体配图（公众号头图、视频封面、小红书配图、活动海报、文章封面等）。当用户要求做封面/海报/配图，或任务、文章、视频、活动需要一张封面图时使用；内置 ${BUILTIN_FONTS.length} 款字体与 10 个风格方向索引（决定方向后按需读对应方向卡），按主题、文案、风格与尺寸写 HTML，用应用内置浏览器渲染成 PNG，保存到 Bot Home。
---

# 海报设计（封面 / 海报 / 配图）

> 本提示词已内联任务必读的全部通用指导（设计判断、版式、排版、颜色、图形、文案、反套路、自检、尺寸预算、DSL、渲染前检查）与 ${BUILTIN_FONTS.length} 款字体目录。**只有风格方向卡按需读**：需要时读对应的一张或多张方向卡；方向卡彼此独立，不整合。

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

1. **确认意图**：主题、必须出现的文案与事实、风格或禁用项、用途、尺寸。用户没说尺寸时按用途判断；判断不了就直接问用户，不要默认套一个尺寸。**不限制宽高比**：下面 6 个只是可选常用预设（快捷写法），不是白名单；用户给出任意比例（如 9:16、2:1、21:9）时，换算成整数像素后通过 \`poster_brief\` 的 \`width\` + \`height\` 传入（120–8192px，输出总像素 ≤ 32MP），不要勉强套一个不相干的预设：
   - 公众号头图 900×383（\`wechat-cover\`）
   - 小红书 / 竖版 3:4 1080×1440（\`xhs-vertical\`）
   - 小红书笔记长图 1242×1660（\`xhs-note\`）
   - 方形 / 朋友圈 1:1 1080×1080（\`square-1080\`）
   - 视频封面 / B 站 16:9 1920×1080（\`video-cover\`）
   - 文章封面 / 横版 4:3 1200×900（\`classic-4-3\`）
   - 自由比例示例：9:16 → 1080×1920；16:9 → 1600×900；2:1 → 1600×800；21:9 → 2100×900（由 \`width\` / \`height\` 直接指定，不依赖预设）
2. **调 \`poster_brief\`（传 \`bot_home\`）**：它按主题 / 风格 / 用途确定性地给出一个建议方向（名称 + 摘要 + 方向卡读法），并返回本次用户意图、环境信息（保存位置、渲染桥、字体包、最近保存）与当前时间；不重复通用指导、字体目录、DSL、检查与方向索引（这些已在本提示词中）。不要跳过它自己猜方向。
3. **按需读风格方向卡**：通用指导、DSL、检查、字体与方向索引已全部内联在本提示词，不需要另读；需要某个方向时读对应方向卡（可按需一次读一张或多张）：\`poster_guide({direction:"<id>"})\`、\`poster_guide({sections:["id1","id2"]})\` 或直接读 \`references/directions/<id>.md\`。只读当前需要的方向卡，不要无目的把 10 张全读。
4. **写完整 HTML**：\`<html data-doc-version="1">\` + 恰好一个 \`.pg-stage\`；元素 ≤30、文档 ≤64KB、无图片、只用白名单字体、样式全部内联。
5. **调 \`render_poster\`**（传完整 HTML，或先写到 Bot Home 再传 \`html_path\`），并传 \`bot_home\`（系统提示 \`<bot_home>\` 里的 path）。插件用**应用内置 Electron 浏览器**出图，保存 PNG 与自带字体的 HTML（\`<bot_home>/generator/plugins/poster-generator\`）；\`scale\` 默认 1x，只有用户明确要求高清 / 2x 时才传 2 或 3；对比度 / 安全区 warning 由用户视觉验收，结构错误按清单修正。
6. **交付**：成功后把图片与保存路径告诉用户。后续可用 \`list_posters\` / \`get_poster\` 取回；保存的 HTML 可以继续改文案再渲染。

${universalGuidanceMarkdown()}

## 内置字体白名单（${BUILTIN_FONTS.length} 款，不需要按需读；只能逐字使用下列族名与字重）

${fontTableMarkdown()}

## 风格方向文档（${DIRECTION_GUIDES.length} 个方向，每个方向一份独立文档；需要时读对应方向卡，可一次读一个或多个）

| id | 风格 | 摘要 | 何时读 | 文件 |
|---|---|---|---|---|
${directionRows}

读法：\`poster_guide({direction:"festive"})\` 读一张；\`poster_guide({sections:["editorial","festive"]})\` 一次读多张方向卡；也可以直接读 references 里对应文件。只读当前任务需要的方向卡，不要无目的把 10 张全读。

## 工具（随插件提供）

| 工具 | 作用 |
|---|---|
| \`poster_brief\` | 本次简报：用户意图、建议方向（名称+摘要+方向卡读法）、环境信息（保存位置/渲染桥/字体包/最近保存）与当前时间；不重复提示词里的通用指导/字体/DSL/索引 |
| \`poster_guide\` | 读风格方向卡：\`direction\` 读一张，\`sections\` 可传一个或多个方向 id 一次读多张；无参数返回 10 个方向的标题 + 摘要索引 |
| \`render_poster\` | 校验 + 应用内置浏览器渲染 PNG + 保存自带字体的 HTML（返回图片与路径） |
| \`list_posters\` / \`get_poster\` | 列出 / 取回已保存海报 |

不需要登录、账号、API Key 或浏览器配置：设计由**当前 Bot 的模型**完成（插件不直接调用模型；换模型请在 Bot 设置切换）；渲染用应用内置 Electron 浏览器（需要 KepCup ≥0.6.19 的桌面渲染桥，不依赖系统 Chrome；渲染桥不可用时确认桌面端正在运行并在升级后重启）；字体随插件内置（${BUILTIN_FONTS.length} 款 OFL），本地加载，不访问 CDN。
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
