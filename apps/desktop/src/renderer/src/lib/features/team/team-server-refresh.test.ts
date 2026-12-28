import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

/**
 * 团队服务器条目「刷新」按钮（静态结构守卫 + 文案）：
 * 桌面渲染层没有 DOM 测试环境，组件接线按仓库惯例用源码断言守住；行为逻辑由
 * connections.svelte.test.ts 的 reconnect 用例与 team-server-connect.test.ts
 * 的 serverRefreshState / runServerRefresh 用例覆盖。
 */

const card = readFileSync(new URL('./TeamServerConnectCard.svelte', import.meta.url), 'utf8');

describe('团队服务器条目「刷新」按钮', () => {
  it('每个条目渲染带刷新图标 + 文案的按钮，点击走 connections.reconnect', () => {
    expect(card).toContain("import { RefreshCw } from '@lucide/svelte'");
    expect(card).toContain('serverRefreshState');
    expect(card).toContain('runServerRefresh');
    expect(card).toContain('data-testid={`team-server-refresh-${server.serverHash}`}');
    expect(card).toContain('connections.reconnect(serverHash)');
    expect(card).toContain("{t('team.serverRefresh')}");
    expect(card).toContain('<RefreshCw');
    expect(card).toContain('animate-spin');
    // 刷新请求走 runServerRefresh：按 hash 记录 pending，失败结果转 toast（不吞错）。
    expect(card).toMatch(
      /async function refreshServer\(server: TeamServerEntry\): Promise<void> \{[\s\S]*?runServerRefresh\([\s\S]*?connections\.reconnect\(serverHash\)[\s\S]*?result\.outcome === 'failed'[\s\S]*?toast\.error\(errorTextOf\(result\.error\)\)/,
    );
  });

  it('未启用 / 连接中 / 本地占用时禁用按钮，并在未启用时给出可访问的原因提示', () => {
    expect(card).toContain('serverRefreshState(server, isServerBusy(server.serverHash))');
    expect(card).toContain("disabled={refreshState !== 'ready'}");
    expect(card).toContain('data-refresh-state={refreshState}');
    expect(card).toContain("aria-busy={refreshState === 'loading'}");
    // title 挂在包裹 span 上（disabled 按钮本身收不到 hover），aria-label 同步带上原因。
    expect(card).toMatch(
      /<span\s+class="inline-flex"\s+title=\{refreshState === 'disabled'\s*\? t\('team\.serverRefreshDisabledHint'\)\s*: t\('team\.serverRefreshHint'\)\}/,
    );
    expect(card).toContain("refreshState === 'disabled'");
    expect(card).toContain("t('team.serverRefreshDisabledHint')");
    expect(card).toContain("t('team.serverRefreshHint')");
    // 刷新进行时同一服务器的其他操作互斥（统一经 isServerBusy 判定）。
    expect(card).toContain('function isServerBusy(serverHash: string): boolean');
    expect(card).toContain('refreshingHashes.has(serverHash)');
  });

  it('中英文文案补齐', () => {
    expect(zhCN['team.serverRefresh']).toBe('刷新');
    expect(zhCN['team.serverRefreshHint']).toBeTruthy();
    expect(zhCN['team.serverRefreshDisabledHint']).toBeTruthy();
    expect(enUS['team.serverRefresh']).toBe('Refresh');
    expect(enUS['team.serverRefreshHint']).toBeTruthy();
    expect(enUS['team.serverRefreshDisabledHint']).toBeTruthy();
  });
});
