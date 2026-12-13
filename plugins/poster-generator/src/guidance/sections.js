import { POSTER_GUIDE, GUIDE_VERSION, GUIDE_HASH } from '../vendor/design/guide.js';

/** Split at `### N.` headings, keeping the preamble as `intro`. */
function splitGuide(text) {
  const lines = text.split('\n');
  const intro = [];
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const m = /^###\s+(\d+)\.\s*(.*)$/.exec(line);
    if (m) {
      if (current !== null) blocks.push(current);
      current = { num: Number(m[1]), title: m[2].trim(), lines: [] };
    } else if (current !== null) {
      current.lines.push(line);
    } else {
      intro.push(line);
    }
  }
  if (current !== null) blocks.push(current);
  return { intro: intro.join('\n').trim(), blocks };
}

const { intro, blocks } = splitGuide(POSTER_GUIDE);
const byNum = new Map(blocks.map((b) => [b.num, b]));

function blockText(nums) {
  return nums
    .map((n) => {
      const b = byNum.get(n);
      return b === undefined ? '' : `### ${b.num}. ${b.title}\n${b.lines.join('\n').trim()}`;
    })
    .filter(Boolean)
    .join('\n\n');
}

const section = (id, title, summary, readWhen, body) => ({ id, title, summary, readWhen, body });

export const CORE_SECTIONS = [
  section(
    'judgment',
    '判断优先级与先定一件事',
    '用户明确要求 > 事实与可读性 > 内容本身 > 建议方向 > 自己的设计判断；先写一句话主张、定受众与签名，再动手排版。',
    '每次生成都先读；决定方向和取舍时必读。',
    `${intro}\n\n${blockText([0])}`,
  ),
  section(
    'layout',
    '版式骨架与构图',
    '六种常用骨架（字体主角 / 网格分栏 / 色域满版 / 分割 / 居中仪式 / 列表信息图）、主轴、层级 ≤3、留白 35–70%、一个主视觉、安全区硬规则。',
    '开始排布前读；不确定结构时读。',
    blockText([1]),
  ),
  section(
    'typography',
    '中文排版',
    '字族 1–2、字重 ≤3、字号 ≤3 级；标题行高 1.05–1.25、正文 1.5–1.7；字距、断行、中文标点、中英混排与字体气质。',
    '决定字体与字号体系时读。',
    blockText([2]),
  ),
  section(
    'color',
    '颜色与对比度',
    '5–7 角色色板、正文 ≥4.5:1 / 大字 ≥3:1、避免纯黑纯白、强调色克制、渐变与光斑的边界。',
    '定色板与背景时读。',
    blockText([3]),
  ),
  section(
    'graphics',
    '图形语言（无图片素材）',
    '禁止图片与具体物象；视觉只能来自字体图形、几何、真实数据、材质与版式装置；装饰面积 ≤30%。',
    '需要主视觉/装饰但不想用图片时读。',
    blockText([4]),
  ),
  section(
    'copy',
    '文案纪律',
    '具体名词 + 动作 + 数字；用户文案逐字使用；不编造价格/日期/销量/奖项；禁中文空话与无事实眉标。',
    '写标题、副标题与辅助信息时读。',
    blockText([5]),
  ),
  section(
    'anti-patterns',
    '反套路清单',
    '默认不要：米色纸 + 陶土红 + 宋体、暗底荧光色、SaaS 卡片堆叠、字距小标签、通用印章/纸纹、五段式。用户点名或方向明确要求时可以放行。',
    '定方向后、动手前扫一眼；怀疑自己在套模板时读。',
    blockText([6]),
  ),
  section(
    'self-check',
    '输出前自检与自由度',
    '十步自检（一句话、镜像测试、第一眼、骨架、字体、颜色、装饰、文案、边界、差异）与允许偏离的边界。',
    'HTML 写完后、调用渲染前必读。',
    blockText([7, 8]),
  ),
];

export const GUIDE_META = {
  version: GUIDE_VERSION,
  hash: GUIDE_HASH,
  chars: POSTER_GUIDE.length,
  full: POSTER_GUIDE,
};

export function coreSection(id) {
  return CORE_SECTIONS.find((s) => s.id === id) ?? null;
}

export function coreSectionIds() {
  return CORE_SECTIONS.map((s) => s.id);
}
