import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CORE_SECTIONS, GUIDE_META } from '../src/guidance/sections.js';
import { GUIDE_SECTIONS, buildBrief, guideIndexMarkdown, readGuide } from '../src/guidance/index.js';
import { DIRECTIONS, directionById, resolveDirection } from '../src/guidance/directions.js';
import { SIZE_BUDGETS, SIZE_PRESETS, sizeBrief, sizeFor } from '../src/guidance/sizes.js';
import { BUILTIN_FONTS, fontCatalogCompact, fontCatalogText } from '../src/guidance/fonts.js';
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

test('guide index lists every section with title, summary and read hint', () => {
  const index = guideIndexMarkdown();
  assert.match(index, /指导只是参考，不是决议/);
  assert.match(index, /用户明确要求是第一权重/);
  for (const section of GUIDE_SECTIONS) {
    assert.match(index, new RegExp(`\\b${section.id}\\b`));
    assert.ok(index.includes(section.title));
  }
  assert.equal(GUIDE_SECTIONS.length, 13);
});

test('readGuide reads one section without dumping the whole guide', () => {
  const one = readGuide({ sections: ['typography'] });
  assert.match(one, /中文排版/);
  assert.ok(!one.includes('反套路清单'), 'should not include unrelated sections');
  const dsl = readGuide({ sections: ['dsl'] });
  assert.match(dsl, /文档骨架/);
  assert.match(dsl, /权威白名单/);
  const full = readGuide({ full: true });
  assert.ok(full.includes(GUIDE_META.full));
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
  assert.match(sizeBrief(1080, 1440), /安全区/);
  assert.match(sizeBrief(800, 600), /非标准尺寸/);
  assert.equal(SIZE_PRESETS['video-cover'].width, 1920);
});

test('font catalog keeps all 23 families and weight metadata', () => {
  assert.equal(BUILTIN_FONTS.length, 23);
  const catalog = fontCatalogText();
  assert.match(catalog, /id:noto-sans-sc 族名:"Noto Sans SC"/);
  assert.match(catalog, /id:inter 族名:"Inter".*范围:仅拉丁/);
  assert.match(catalog, /字体选择方法/);
});

test('compact font catalog stays smaller than the detailed guide', () => {
  const compact = fontCatalogCompact();
  const full = fontCatalogText();
  assert.ok(compact.length < full.length / 2);
  assert.equal((compact.match(/^- \`/gm) ?? []).length, 23);
  assert.match(full, /字体选择方法/);
});

test('review guide documents the actual MCP text+image result', () => {
  assert.match(REVIEW_GUIDE, /MCP content/);
  assert.match(REVIEW_GUIDE, /image content block/);
  assert.ok(!REVIEW_GUIDE.includes('pngPath'), 'no fake JSON contract');
});

test('brief carries the priority order, direction card, size budget and DSL', () => {
  const direction = resolveDirection({ theme: '春节团圆家宴', style: '喜庆红金' });
  const brief = buildBrief(
    {
      theme: '春节团圆家宴',
      copy: '大年三十，回家吃饭',
      style: '喜庆红金',
      purpose: '活动海报',
      requirements: '必须出现「年夜饭」',
      size: { id: 'xhs-vertical', width: 1080, height: 1440 },
    },
    direction,
    DIRECTIONS,
  );
  assert.match(brief, /用户明确要求/);
  assert.match(brief, /用户内容的适用性/);
  assert.match(brief, /节庆红金/);
  assert.match(brief, /尺寸预算/);
  assert.match(brief, /文档骨架/);
  assert.match(brief, /必须出现「年夜饭」/);
  assert.match(brief, /何时读/);
  assert.ok(brief.length < 10_000, 'brief should stay small enough for the loop');
  assert.match(brief, /poster_guide\(\{sections:\["fonts"\]\}\)/);
});
