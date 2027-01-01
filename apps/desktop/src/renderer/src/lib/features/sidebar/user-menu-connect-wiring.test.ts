import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sidebar = readFileSync(new URL('./AppSidebar.svelte', import.meta.url), 'utf8');
const labels = readFileSync(
  new URL('../settings/settings-section-labels.ts', import.meta.url),
  'utf8',
);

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
