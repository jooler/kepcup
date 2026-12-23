import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CORE_SECTIONS, GUIDE_META } from '../src/guidance/sections.js';
import {
  DIRECTION_GUIDES,
  GUIDANCE_DOCS,
  buildBrief,
  guideIndexMarkdown,
  readGuide,
  universalGuidanceMarkdown,
} from '../src/guidance/index.js';
import { DIRECTIONS, directionById, resolveDirection } from '../src/guidance/directions.js';
import { SIZE_BUDGETS, SIZE_PRESETS, sizeBrief, sizeFor, sizeIndexMarkdown } from '../src/guidance/sizes.js';
import { BUILTIN_FONTS, fontTableMarkdown } from '../src/guidance/fonts.js';
import { REVIEW_GUIDE } from '../src/guidance/review.js';

test('guide keeps all eight core sections and the priority statement', () => {
  assert.deepEqual(
    CORE_SECTIONS.map((s) => s.id),
    ['judgment', 'layout', 'typography', 'color', 'graphics', 'copy', 'anti-patterns', 'self-check'],
  );
  assert.equal(GUIDE_META.version, 2);
  assert.match(GUIDE_META.full, /用户明确要求的内容/);
  assert.match(GUIDE_META.full, /事实与可读性/);
  assert.match(GUIDE_META.full, /海报设计指南（建议，不是决议）/);
  for (const section of CORE_SECTIONS) {
    assert.ok(section.body.length > 300, `${section.id} body too short`);
    assert.ok(section.summary.length > 10);
    assert.ok(section.readWhen.length > 4);
  }
});

test('universal guidance is a single inline prompt body, not split into progressive docs', () => {
  const mandatory = universalGuidanceMarkdown();
  for (const phrase of [
    '版式骨架',
    '中文排版',
    '颜色',
    '图形语言',
    '文案',
    '反套路清单',
    '输出前自检',
    '尺寸预算',
    '文档骨架',
    '样式白名单（消毒器实际执行',
    '渲染前确定性检查',
  ]) {
    assert.ok(mandatory.includes(phrase), `universal guidance missing ${phrase}`);
  }
  assert.ok(!mandatory.includes('旧版'), 'old rollback rules must not be in the prompt');
  assert.ok(!mandatory.includes('回滚'), 'rollback wording must not be in the prompt');
  assert.ok(!mandatory.includes('禁止任何解释文字'), 'stale upstream output contract must be adapted');
  assert.ok(mandatory.includes('render_poster'), 'DSL output requirement should describe the tool flow');
  assert.equal(
    (mandatory.match(/^## 样式白名单/gm) ?? []).length,
    1,
    'CSS whitelist must appear once as one canonical list',
  );
  assert.equal(DIRECTION_GUIDES.length, 10);
  assert.equal(GUIDANCE_DOCS.length, 10);
  assert.ok(!GUIDANCE_DOCS.some((doc) => ['judgment', 'layout', 'fonts', 'dsl', 'review'].includes(doc.id)));
});

test('direction index lists all ten docs with title, summary and read instructions', () => {
  const index = guideIndexMarkdown();
  assert.match(index, /风格方向文档索引/);
  assert.match(index, /不需要按需读/);
  assert.match(index, /可按需读一张或多张方向卡/);
  assert.ok(index.includes('海报生成简报') === false, 'index must not claim the brief carries universal guidance');
  for (const direction of DIRECTION_GUIDES) {
    assert.match(index, new RegExp(`\\b${direction.id}\\b`));
    assert.ok(index.includes(direction.title));
    assert.ok(index.includes(direction.summary));
    assert.ok(index.includes(direction.file));
    assert.ok(index.includes(`poster_guide({direction:"${direction.id}"})`));
  }
  assert.equal((index.match(/^- \*\*/gm) ?? []).length, 10);
});

test('readGuide reads one or multiple independent direction cards and defaults to the index', () => {
  assert.match(readGuide({}), /风格方向文档索引/);
  for (const direction of DIRECTIONS) {
    const card = readGuide({ direction: direction.id });
    assert.ok(card.includes(`（\`${direction.id}\`）`), `card for ${direction.id} missing id`);
    assert.ok(card.includes(direction.name));
  }
  const festive = readGuide({ sections: ['festive'] });
  assert.match(festive, /节庆红金/);
  assert.ok(!festive.includes('报刊编辑'), 'single direction read must not merge other direction cards');
  const both = readGuide({ sections: ['festive', 'editorial'] });
  assert.match(both, /节庆红金/);
  assert.match(both, /报刊编辑/);
  const missing = readGuide({ direction: 'nope' });
  assert.match(missing, /没有方向/);
});

test('ten directions are deterministic and respect explicit style', () => {
  assert.equal(DIRECTIONS.length, 10);
  assert.equal(resolveDirection({ theme: '春节团圆家宴' }).id, 'festive');
  assert.equal(resolveDirection({ theme: '任意主题', style: '报刊编辑' }).id, 'editorial');
  assert.equal(resolveDirection({ theme: '任意主题', style: '瑞士网格' }).id, 'swiss');
  assert.equal(resolveDirection({ theme: '任意主题', style: '不要暗色信号' }).id !== 'dark-signal', true);
  assert.equal(resolveDirection({ theme: '任意主题', style: '节庆红金' }).id, 'festive');
  const a = resolveDirection({ theme: '人工智能与教育', purpose: '文章封面' });
  const b = resolveDirection({ theme: '人工智能与教育', purpose: '文章封面' });
  assert.equal(a.id, b.id);
});

test('direction card exposes palette, fonts and do-not list', () => {
  const d = directionById('festive');
  assert.ok(d);
  assert.match(d.palette.paper, /^#[0-9a-f]{6}$/i);
  assert.ok(d.fonts.display.includes('Ma Shan Zheng'));
  assert.ok(d.doNot.length > 0);
  assert.equal(directionById('nope'), null);
});

test('size presets and budgets match the upstream table', () => {
  assert.deepEqual(
    SIZE_BUDGETS.map((b) => b.preset),
    ['wechat-cover', 'xhs-note', 'xhs-vertical', 'square-1080', 'video-cover', 'classic-4-3'],
  );
  assert.deepEqual(sizeFor('wechat-cover'), { id: 'wechat-cover', width: 900, height: 383 });
  assert.deepEqual(sizeFor('custom', 800, 600), { id: 'custom-800x600', width: 800, height: 600 });
  assert.deepEqual(sizeFor('custom', 1080, 1920), { id: 'custom-1080x1920', width: 1080, height: 1920 });
  assert.match(sizeBrief(1080, 1440), /安全区/);
  assert.match(sizeBrief(800, 600), /非标准尺寸/);
  assert.match(sizeBrief(1080, 1920), /非标准尺寸 1080×1920px/);
  assert.match(sizeBrief(1080, 1920), /≥43px/);
  assert.match(sizeBrief(1080, 1920), /≥77px/);
  assert.match(sizeIndexMarkdown(), /不是白名单、不限制宽高比/);
  assert.equal(SIZE_PRESETS['video-cover'].width, 1920);
});

test('font table lists all 29 families with weights, mood and usage', () => {
  assert.equal(BUILTIN_FONTS.length, 29);
  const table = fontTableMarkdown();
  assert.match(table, /Noto Sans SC/);
  assert.match(table, /仅拉丁/);
  assert.match(table, /字体选择方法/);
  assert.match(table, /气质/);
  for (const id of ['lxgw-marker-gothic', 'baocanmou-huiting', 'xiaolai', 'lxgw-975-yuan', 'bungee', 'alfa-slab-one']) {
    assert.ok(table.includes(`\`${id}\``), `table missing new font ${id}`);
  }
  for (const font of BUILTIN_FONTS) {
    assert.ok(table.includes(`\`${font.id}\``), `table missing ${font.id}`);
    assert.ok(table.includes(font.family), `table missing family ${font.family}`);
    assert.ok(table.includes(font.mood), `table missing mood for ${font.id}`);
    assert.ok(table.includes(font.usage), `table missing usage for ${font.id}`);
  }
});

test('review guide documents the actual MCP text+image result', () => {
  assert.match(REVIEW_GUIDE, /MCP content/);
  assert.match(REVIEW_GUIDE, /image content block/);
  assert.ok(!REVIEW_GUIDE.includes('pngPath'), 'no fake JSON contract');
});

test('brief carries only task-specific deltas and environment info, not repeated prompt guidance', () => {
  const direction = resolveDirection({ theme: '春节团圆家宴', style: '喜庆红金' });
  const brief = buildBrief(
    {
      theme: '春节团圆家宴',
      copy: '大年三十，回家吃饭',
      style: '喜庆红金',
      purpose: '活动海报',
      requirements: '必须出现「年夜饭」',
      size: { id: 'xhs-vertical', width: 1080, height: 1440 },
      outputDir: '/tmp/bot-home/generator/plugins/poster-generator',
    },
    direction,
    DIRECTIONS,
    {
      renderer: '可用（应用内置 Electron 浏览器）',
      fonts: '内置 29 款 OFL 字体，本地就绪',
      recent: [{ id: 'poster-1', title: '年夜饭', width: 1080, height: 1440 }],
    },
  );
  assert.match(brief, /## 本次建议方向：节庆红金（festive）/);
  assert.match(brief, /必须出现「年夜饭」/);
  assert.match(brief, /poster_guide\(\{direction:"festive"\}\)/);
  assert.match(brief, /references\/directions\/festive\.md/);
  assert.match(brief, /一次读一张或多张方向卡/);
  assert.match(brief, /保存位置：\/tmp\/bot-home\/generator\/plugins\/poster-generator/);
  assert.match(brief, /渲染桥：可用/);
  assert.match(brief, /字体包：内置 29 款 OFL 字体，本地就绪/);
  assert.match(brief, /最近保存：poster-1（年夜饭，1080×1440）/);
  assert.match(brief, /当前时间/);
  assert.ok(brief.length < 3000, 'brief should stay a small task-specific delta');
  for (const forbidden of [
    '## 决策优先级',
    '用户明确要求是第一权重',
    '## 输出规范',
    '文档骨架',
    '你是一名海报设计引擎',
    '字体白名单',
    'Noto Sans SC',
    '## 尺寸预算',
    '样式白名单',
    '具体指导',
    '旧版',
  ]) {
    assert.ok(!brief.includes(forbidden), `brief must not repeat prompt guidance: ${forbidden}`);
  }
  for (const doc of DIRECTION_GUIDES) {
    if (doc.id === direction.id) continue;
    assert.ok(!brief.includes(doc.summary), `brief repeated unrelated direction summary: ${doc.id}`);
  }
  assert.ok(!brief.includes('poster_brief({sections'), 'universal docs should not be read through poster_guide');
});
