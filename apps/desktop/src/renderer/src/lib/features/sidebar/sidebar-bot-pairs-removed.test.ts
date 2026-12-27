import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const SIDEBAR_DIR = new URL('./', import.meta.url);

function read(relative: string): string {
  return readFileSync(new URL(relative, SIDEBAR_DIR), 'utf8');
}

/**
 * 2026-12-27 用户要求：Bot 与 Bot 之间的对话（`bot_direct` 配对会话）不出现在
 * 应用左栏。左栏曾有的「Bot 对话」分组（BotPairsSection + conversations.listPairs）
 * 必须保持移除；配对会话本身（BotPairView / DelegationDetailView / 回读工具）不受影响。
 */
describe('左栏不展示 Bot 间对话', () => {
  const appSidebar = read('./AppSidebar.svelte');

  test('AppSidebar 不再挂载 BotPairsSection，也不再订阅 botPairs store', () => {
    expect(appSidebar).not.toContain('BotPairsSection');
    expect(appSidebar).not.toContain('bot-pairs');
    expect(appSidebar).not.toContain('botPairs');
  });

  test('左栏空态判定不把配对会话算作可见对话', () => {
    const start = appSidebar.indexOf('const hasVisibleConversations');
    expect(start).toBeGreaterThan(-1);
    const snippet = appSidebar.slice(start, appSidebar.indexOf(');', start) + 2);
    expect(snippet).toContain('butlerConversations.length > 0');
    expect(snippet).toContain('sidebarPartition.others.length > 0');
    expect(snippet).not.toContain('botPairs');
  });

  test('BotPairsSection 组件已移除，左栏目录内没有配对会话列表入口', () => {
    expect(existsSync(new URL('../bot-pairs/BotPairsSection.svelte', import.meta.url))).toBe(false);
    expect(appSidebar).not.toContain('bot-pairs-section');
    expect(appSidebar).not.toContain('bot-pair-item');
  });
});
