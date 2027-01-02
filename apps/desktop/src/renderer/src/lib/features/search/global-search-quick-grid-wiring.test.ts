import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(new URL('./GlobalSearchDialog.svelte', import.meta.url), 'utf8');

/** 默认列表（未输入查询）分支源码：从 `{:else}`（rows.length 之后）到 rowsList snippet 结束。 */
const DEFAULT_BRANCH = SOURCE.slice(
  SOURCE.indexOf('{#if quickBotRows.length > 0}'),
  SOURCE.indexOf('{#snippet scopePanel()}'),
);

/** 网格项 snippet：从 `{#snippet quickRowButton` 到下一个 `{/snippet}`。 */
const QUICK_ROW = SOURCE.slice(
  SOURCE.indexOf('{#snippet quickRowButton'),
  SOURCE.indexOf('{/snippet}', SOURCE.indexOf('{#snippet quickRowButton')) + '{/snippet}'.length,
);

/** 搜索结果列表分支：`{:else if isSearching}` 到默认列表 `{:else}` 之前。 */
const SEARCH_BRANCH = SOURCE.slice(
  SOURCE.indexOf('{:else if isSearching}'),
  SOURCE.indexOf('{#if quickBotRows.length > 0}'),
);

/** 网格类：最小列宽 7rem（宽屏 576px 弹框约 4 列、每列文字区 ≈125px，可完整显示「KepCup开发主力」这类 10 字名称）。 */
const GRID_CLASS = 'grid-cols-[repeat(auto-fill,minmax(min(7rem,100%),1fr))]';

describe('GlobalSearchDialog 默认列表网格布局', () => {
  it('未输入查询的默认列表用自适应网格渲染（快速 Bot / 快捷设置两组）', () => {
    expect(DEFAULT_BRANCH.split(GRID_CLASS).length - 1).toBe(2);
    expect(DEFAULT_BRANCH).not.toContain('min(5rem,100%)');
    expect(DEFAULT_BRANCH).toContain('data-testid="global-search-quick-bots-grid"');
    expect(DEFAULT_BRANCH).toContain('data-testid="global-search-quick-settings-grid"');
    expect(DEFAULT_BRANCH).toContain('{@render quickRowButton(row, index)}');
    expect(DEFAULT_BRANCH).toContain('{@render quickRowButton(row, quickBotRows.length + index)}');
    // 默认列表不再使用列表行渲染。
    expect(DEFAULT_BRANCH).not.toContain('rowButton(');
  });

  it('快捷设置组为空时不渲染空分组（标题与网格都在守卫内）', () => {
    const settingsGuard = DEFAULT_BRANCH.indexOf('{#if quickSettingRows.length > 0}');
    const settingsGrid = DEFAULT_BRANCH.indexOf('global-search-quick-settings-grid');
    const settingsHeading = DEFAULT_BRANCH.indexOf("t('search.quickSettings')");
    expect(settingsGuard).toBeGreaterThan(-1);
    expect(settingsHeading).toBeGreaterThan(settingsGuard);
    expect(settingsGrid).toBeGreaterThan(settingsGuard);
  });

  it('网格项只显示 icon / 头像与名称，不显示简介、副标题与可见快捷键元素', () => {
    expect(QUICK_ROW).toContain('<BotAvatar');
    expect(QUICK_ROW).toContain("row.kind === 'settings'");
    expect(QUICK_ROW).toContain('{label}');
    expect(QUICK_ROW).not.toContain('row.bot.bio');
    expect(QUICK_ROW).not.toContain('row.target.subtitle');
    expect(QUICK_ROW).not.toContain('<kbd');
    // 名称允许两行并断词，不再单行截断；hover title 保留完整文本 + ⌘N 提示（仅前 9 项）。
    expect(QUICK_ROW).toContain('line-clamp-2');
    expect(QUICK_ROW).toContain('break-words');
    expect(QUICK_ROW).not.toContain('truncate');
    expect(QUICK_ROW).toContain('title={itemTitle}');
    expect(QUICK_ROW).toContain(
      '{@const itemTitle = index < 9 ? `${label} · ${shortcutHint(index)}` : label}',
    );
  });

  it('网格项保留点击激活、高亮与测试钩子', () => {
    expect(QUICK_ROW).toContain('onclick={() => activate(row)}');
    expect(QUICK_ROW).toContain('onmousemove={() => (activeIndex = index)}');
    expect(QUICK_ROW).toContain('data-active={activeIndex === index}');
    expect(QUICK_ROW).toContain('data-testid={`global-search-item-${row.key}`}');
  });

  it('rows 串联顺序与 DOM 两组网格顺序一致（键盘 / ⌘N 定位不串位）', () => {
    expect(SOURCE).toContain('[...quickBotRows, ...quickSettingRows]');
    const botsGrid = DEFAULT_BRANCH.slice(
      DEFAULT_BRANCH.indexOf('global-search-quick-bots-grid'),
      DEFAULT_BRANCH.indexOf('{#if quickSettingRows.length > 0}'),
    );
    const settingsGrid = DEFAULT_BRANCH.slice(
      DEFAULT_BRANCH.indexOf('global-search-quick-settings-grid'),
    );
    expect(botsGrid).toContain('{#each quickBotRows as row, index (row.key)}');
    expect(botsGrid).toContain('{@render quickRowButton(row, index)}');
    expect(settingsGrid).toContain('{#each quickSettingRows as row, index (row.key)}');
    expect(settingsGrid).toContain('{@render quickRowButton(row, quickBotRows.length + index)}');

    // 逻辑核对：两组网格渲染出的 (row → index) 与 rows 平铺顺序逐一对应。
    const quickBotRows = ['b0', 'b1', 'b2'];
    const quickSettingRows = ['s0', 's1'];
    const rows = [...quickBotRows, ...quickSettingRows];
    const rendered = [
      ...quickBotRows.map((key, index) => ({ key, index })),
      ...quickSettingRows.map((key, index) => ({ key, index: quickBotRows.length + index })),
    ];
    expect(rendered.map((item) => item.key)).toEqual(rows);
    rendered.forEach((item) => expect(rows[item.index]).toBe(item.key));
  });

  it('搜索结果仍保持列表布局（rowButton）', () => {
    expect(SEARCH_BRANCH).toContain('{@render rowButton(row, searchRows.indexOf(row))}');
    expect(SEARCH_BRANCH).not.toContain('quickRowButton');
    expect(SOURCE).toContain('{#snippet rowButton(row: Row, index: number)}');
  });
});
