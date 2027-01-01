import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const SIDEBAR_DIR = new URL('./', import.meta.url);

function read(relative: string): string {
  return readFileSync(new URL(relative, SIDEBAR_DIR), 'utf8');
}

/**
 * 2026-12-27 用户要求：设置 → 通用 增加「显示数字员工之间的对话」开关（默认关闭）。
 * 关闭时左栏不挂载 Bot 对话分组、不预热配对会话 store、空态不计配对会话；
 * 打开后才恢复「Bot 对话」分组（BotPairsSection + conversations.listPairs）。
 */
describe('左栏 Bot 间对话分组由「显示数字员工之间的对话」开关控制', () => {
  const appSidebar = read('./AppSidebar.svelte');

  test('AppSidebar 按 showBotPairs 订阅 botPairs store 并挂载 BotPairsSection', () => {
    expect(appSidebar).toContain(
      "import BotPairsSection from '$lib/features/bot-pairs/BotPairsSection.svelte'",
    );
    expect(appSidebar).toContain("import { botPairs } from '$lib/stores/bot-pairs.svelte'");
    expect(appSidebar).toMatch(
      /import \{\s*showBotPairsSetting,\s*sidebarHasVisibleConversations,\s*\} from '\$lib\/features\/bot-pairs\/bot-pairs-view'/,
    );
    expect(appSidebar).toMatch(
      /const showBotPairs = \$derived\(showBotPairsSetting\(settingsStore\.settings\)\)/,
    );
  });

  test('BotPairsSection 两处挂载（图标模式与展开模式）都在 {#if showBotPairs} 之内', () => {
    const mounts = [
      ...appSidebar.matchAll(/\{#if showBotPairs\}\s*(?:<!--[\s\S]*?-->\s*)?<BotPairsSection/g),
    ];
    expect(mounts).toHaveLength(2);
    expect([...appSidebar.matchAll(/<BotPairsSection\b/g)]).toHaveLength(2);
  });

  test('showBotPairs 声明在消费它的 $effect 之前，且仅打开时激活并预热 store', () => {
    const derivedAt = appSidebar.indexOf('const showBotPairs = $derived(');
    const effectAt = appSidebar.indexOf('botPairs.setActive(true);');
    expect(derivedAt).toBeGreaterThan(-1);
    expect(effectAt).toBeGreaterThan(derivedAt);
    const snippet = appSidebar.slice(derivedAt, effectAt + 200);
    expect(snippet).toMatch(
      /if \(showBotPairs\) \{\s*botPairs\.setActive\(true\);\s*botPairs\.start\(\);\s*void botPairs\.refresh\(\);\s*\} else \{\s*botPairs\.setActive\(false\);\s*\}/,
    );
  });

  test('左栏空态判定交给 sidebarHasVisibleConversations（配对会话仅开关打开时计入）', () => {
    const start = appSidebar.indexOf('const hasVisibleConversations');
    expect(start).toBeGreaterThan(-1);
    const snippet = appSidebar.slice(start, appSidebar.indexOf(');', start) + 2);
    expect(snippet).toContain('sidebarHasVisibleConversations({');
    expect(snippet).toContain('butlerCount: butlerConversations.length');
    expect(snippet).toContain('otherCount: sidebarPartition.others.length');
    expect(snippet).toContain('showBotPairs');
    expect(snippet).toContain('pairCount: botPairs.pairs.length');
  });

  test('BotPairsSection 组件恢复存在，保留原有分组结构与测试锚点', () => {
    const sectionPath = new URL('../bot-pairs/BotPairsSection.svelte', import.meta.url);
    expect(existsSync(sectionPath)).toBe(true);
    const section = readFileSync(sectionPath, 'utf8');
    expect(section).toContain('data-testid="bot-pairs-section"');
    expect(section).toContain('sidebar.botPairs');
    expect(section).toContain('botPairs.open(');
  });

  test('Bot 对话折叠标题数字用 sr-only 文案承载无障碍名称，数字 span aria-hidden 并保留 title', () => {
    const section = readFileSync(
      new URL('../bot-pairs/BotPairsSection.svelte', import.meta.url),
      'utf8',
    );
    expect(section).toMatch(
      /<span\s+class="sr-only"\s*>\s*\{t\('sidebar\.botPairsFoldedCount',\s*\{\s*count:\s*pairs\.length,?\s*\}\)\}\s*<\/span\s*>/,
    );
    const markerAt = section.indexOf('data-testid="bot-pairs-count"');
    expect(markerAt).toBeGreaterThan(-1);
    const tagStart = section.lastIndexOf('<span', markerAt);
    const badgeTag = section.slice(tagStart, section.indexOf('>', markerAt) + 1);
    expect(badgeTag).toContain('aria-hidden="true"');
    expect(badgeTag).toContain("title={t('sidebar.botPairsFoldedCount', { count: pairs.length })}");
    expect(badgeTag).not.toContain('aria-label');
    expect(section).not.toContain("aria-label={t('sidebar.botPairsFoldedCount'");
  });
});
