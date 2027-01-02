import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const sidebar = readFileSync(new URL('./AppSidebar.svelte', import.meta.url), 'utf8');
const labels = readFileSync(
  new URL('../settings/settings-section-labels.ts', import.meta.url),
  'utf8',
);
const connectLogic = readFileSync(new URL('./sidebar-connect.ts', import.meta.url), 'utf8');

function userMenuSource(): string {
  const start = sidebar.indexOf('{#snippet userMenu');
  const end = sidebar.indexOf('{/snippet}', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return sidebar.slice(start, end);
}

describe('用户头像菜单：KepCup Connect 条目（静态守卫）', () => {
  it('菜单含 KepCup Connect 条目：点击打开设置 connect 分区，图标 Cable，文案复用设置分区标题', () => {
    const menu = userMenuSource();
    expect(menu).toContain('data-testid="menu-kepcup-connect"');
    expect(menu).toContain("shell.openSettings('connect')");
    expect(menu).toContain('<Cable');
    expect(menu).toContain("t('settings.navConnect')");
    // 桌面端点专属 + 设置页分区同一可用性 helper（不另写一套判断）。
    const derived = sidebar.match(/const connectMenuVisible = \$derived\(([\s\S]*?)\);/);
    expect(derived).not.toBeNull();
    expect(derived![1]).toContain("ENDPOINT_KIND === 'desktop'");
    expect(derived![1]).toContain('isConnectSectionAvailable()');
    expect(sidebar).toMatch(
      /import\s*\{[^}]*\bisConnectSectionAvailable\b[^}]*\}\s*from\s*'\$lib\/features\/settings\/settings-section-labels';/,
    );
    expect(labels).toContain('export function isConnectSectionAvailable(): boolean');
    expect(labels).toContain('if (isConnectSectionAvailable()) {');
  });

  it('位置：团队服务器之后、离开条件项与分隔线之前，且由 {#if} 块完整包裹', () => {
    const menu = userMenuSource();
    const teamServerAt = menu.indexOf('data-testid="menu-team-server"');
    const guardAt = menu.indexOf('{#if connectMenuVisible}');
    const connectAt = menu.indexOf('data-testid="menu-kepcup-connect"');
    const awayAt = menu.indexOf('data-testid="menu-away"');
    const settingsAt = menu.indexOf('data-testid="menu-settings"');
    expect(teamServerAt).toBeGreaterThan(-1);
    expect(connectAt).toBeGreaterThan(teamServerAt);
    expect(awayAt).toBeGreaterThan(connectAt);
    expect(settingsAt).toBeGreaterThan(connectAt);
    // 条目由 connectMenuVisible 门控（能力不可用时不渲染）。
    expect(guardAt).toBeGreaterThan(teamServerAt);
    expect(guardAt).toBeLessThan(connectAt);
    // {#if} 作用域：条目整块（含结尾 </DropdownMenu.Item>）在 {#if} 块内，
    // 闭合 {/if} 落在条目之后、离开条件项之前——否则会把后续菜单项一起吞掉。
    const closeAt = menu.indexOf('{/if}', guardAt);
    const itemEndAt = menu.indexOf('</DropdownMenu.Item>', connectAt);
    expect(closeAt).toBeGreaterThan(connectAt);
    expect(itemEndAt).toBeGreaterThan(connectAt);
    expect(itemEndAt).toBeLessThan(closeAt);
    expect(closeAt).toBeLessThan(awayAt);
  });
});

describe('用户头像菜单：系统消息条目（静态守卫）', () => {
  it('菜单含系统消息条目：点击打开官方会话，文案走 menu.systemMessages，图标 Bell', () => {
    const menu = userMenuSource();
    expect(menu).toContain('data-testid="menu-system-messages"');
    expect(menu).toContain('openConnectConversation(official.conversationId)');
    expect(menu).toContain("t('menu.systemMessages')");
    expect(menu).toContain('<Bell');
    // 目标取自官方会话派生值（不看未读数：已读完通知圆钮隐藏后入口仍可用）。
    expect(menu).toContain('{@const official = officialMessagesTarget}');
  });

  it('条目位置：KepCup Connect 之后、离开条件项与分隔线之前，且整块包裹在 {#if} 内', () => {
    const menu = userMenuSource();
    const connectAt = menu.indexOf('data-testid="menu-kepcup-connect"');
    const guardAt = menu.indexOf('{#if officialMessagesTarget !== null}');
    const itemAt = menu.indexOf('data-testid="menu-system-messages"');
    const awayAt = menu.indexOf('data-testid="menu-away"');
    const settingsAt = menu.indexOf('data-testid="menu-settings"');
    expect(connectAt).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(connectAt);
    expect(itemAt).toBeGreaterThan(guardAt);
    expect(awayAt).toBeGreaterThan(itemAt);
    expect(settingsAt).toBeGreaterThan(itemAt);
    // {#if} 作用域：闭合 {/if} 落在条目之后、离开条件项之前，不会吞掉后续菜单项。
    const closeAt = menu.indexOf('{/if}', guardAt);
    const itemEndAt = menu.indexOf('</DropdownMenu.Item>', itemAt);
    expect(itemEndAt).toBeGreaterThan(itemAt);
    expect(closeAt).toBeGreaterThan(itemEndAt);
    expect(closeAt).toBeLessThan(awayAt);
  });

  it('门控与 KepCup Connect 同口径，且不依赖「有未读」（officialNotification 口径）', () => {
    const derived = sidebar.match(/const officialMessagesTarget = \$derived\(([\s\S]*?)\);/);
    expect(derived).not.toBeNull();
    expect(derived![1]).toContain('connectMenuVisible');
    expect(derived![1]).toContain('officialMessagesTargetOf(connectSidebarViews)');
    // 不复用有未读才返回的 officialNotificationOf 作为条目门控。
    expect(derived![1]).not.toContain('officialNotification');
    expect(sidebar).toMatch(
      /import\s*\{[^}]*\bofficialMessagesTargetOf\b[^}]*\}\s*from\s*'\.\/sidebar-connect';/,
    );
    // 逻辑层：无未读时仍返回官方会话，无官方会话才返回 null；目标只带会话 id（不显示角标）。
    expect(connectLogic).toContain('export function officialMessagesTargetOf(');
    expect(connectLogic).toContain(
      'if (notification !== null) return { conversationId: notification.conversationId };',
    );
    expect(connectLogic).toContain(
      "export type OfficialMessagesTarget = Pick<OfficialNotificationEntry, 'conversationId'>;",
    );
  });

  it('底部官方通知圆钮与菜单条目同口径门控（团队隐藏 connect 时两者一起隐藏）', () => {
    const derived = sidebar.match(/const officialNotification = \$derived\(([\s\S]*?)\);/);
    expect(derived).not.toBeNull();
    expect(derived![1]).toContain('connectMenuVisible');
    expect(derived![1]).toContain('officialNotificationOf(connectSidebarViews)');
  });

  it('i18n：中英文均有系统消息文案（键序一致由 locales.test.ts 覆盖）', () => {
    expect(zhCN['menu.systemMessages']).toBe('系统消息');
    expect(enUS['menu.systemMessages']).toBeTruthy();
    expect(enUS['menu.systemMessages']).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
