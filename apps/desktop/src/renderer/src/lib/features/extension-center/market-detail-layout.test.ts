import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * 市场插件详情页的阅读宽度：详情内容限宽并居中（与设置「模型」「智能体」分区同宽
 * max-w-5xl），窗口继续变宽时不把描述 / 元数据无限拉长；滚动容器保持全宽，
 * 滚动条仍贴应用右缘；首页 / 类别 / 搜索等其它视图不受影响。
 */
const SOURCE = readFileSync(new URL('./ExtensionMarket.svelte', import.meta.url), 'utf8');

describe('扩展中心市场：插件详情页内容限宽并居中', () => {
  test('详情内容包在 mx-auto + max-w-5xl 的限宽容器里', () => {
    const start = SOURCE.indexOf('data-testid="plugins-market-detail-frame"');
    expect(start).toBeGreaterThan(-1);
    const tagStart = SOURCE.lastIndexOf('<div', start);
    const tag = SOURCE.slice(tagStart, start);
    expect(tag).toContain('mx-auto');
    expect(tag).toContain('w-full');
    expect(tag).toContain('max-w-5xl');
    // 顶部留大号 padding（40px），不要退回只有顶栏下方的 mb-3。
    expect(tag).toContain('pt-10');

    // 详情正文与缺失态都在限宽容器内。
    const end = SOURCE.indexOf('{/if}', SOURCE.indexOf('{@render detail(detailEntry)}'));
    const frameOpenEnd = SOURCE.indexOf('>', start);
    const frameClose = SOURCE.indexOf('</div>', SOURCE.indexOf('{@render detailMissing()}'));
    expect(SOURCE.indexOf('{@render detail(detailEntry)}')).toBeGreaterThan(frameOpenEnd);
    expect(SOURCE.indexOf('{@render detailMissing()}')).toBeGreaterThan(frameOpenEnd);
    expect(frameClose).toBeGreaterThan(end);
  });

  test('滚动容器仍然全宽（限宽只落在详情内容容器上）', () => {
    const start = SOURCE.indexOf('data-testid="extension-market"');
    const tagStart = SOURCE.lastIndexOf('<div', start);
    const tag = SOURCE.slice(tagStart, start);
    expect(tag).not.toContain('max-w-');
    expect(tag).not.toContain('mx-auto');
  });

  test('顶栏不再有与面包屑功能重复的返回按钮，保留面包屑', () => {
    expect(SOURCE).not.toContain('plugins-market-back');
    expect(SOURCE).toContain('data-testid="plugins-market-breadcrumb"');
  });
});
