import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * 设计 72 §7 第 3、4 条：市场卡片不再直接安装（改为进详情页操作）；详情页展示 README
 * markdown、截图媒体，并为加密插件提供解锁密码输入。
 */
const SOURCE = readFileSync(new URL('./ExtensionMarket.svelte', import.meta.url), 'utf8');
const DIALOG = readFileSync(
  new URL('../plugins/PluginInstallDialog.svelte', import.meta.url),
  'utf8',
);
const PENDING = readFileSync(new URL('../plugins/pending-installs.ts', import.meta.url), 'utf8');
const CONFIRM = readFileSync(
  new URL('../chats/ConfirmPluginInstallBody.svelte', import.meta.url),
  'utf8',
);

function snippet(name: string): string {
  const marker = `{#snippet ${name}(`;
  const start = SOURCE.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const next = SOURCE.indexOf('{/snippet}', start);
  return SOURCE.slice(start, next);
}

describe('market card / detail connect changes', () => {
  test('market card has no direct install button (opens detail page)', () => {
    const card = snippet('card');
    expect(card).toContain('openDetail(entry)');
    expect(card).not.toContain('openInstall(entry)');
    expect(card).not.toContain('plugins-market-install');
  });

  test('detail page shows README markdown, screenshot media and unlock password for encrypted plugins', () => {
    const detail = snippet('detail');
    expect(detail).toContain('plugins-market-detail-readme');
    expect(detail).toContain('<Markdown content={detailInfo.readmeMarkdown}');
    expect(detail).toContain('plugins-market-detail-media');
    expect(detail).toContain('plugins-market-unlock-password');
    expect(detail).toContain('entry.encrypted');
    expect(detail).toContain('openInstall(entry)');
  });

  test('install dialog supports encrypted unlock password and does not persist it', () => {
    expect(DIALOG).toContain('plugins-install-password');
    expect(DIALOG).toContain('plugins-install-unlock-download');
    expect(DIALOG).toContain('encrypted && password.length > 0 ? { password }');
    // 解锁密码不落待安装记录（仅内存穿过 RPC）。
    expect(PENDING).not.toContain('password');
  });

  test('检视 / 安装失败的错误文案带 core 的具体原因（下载地址与原因），不只显示错误码通用文案', () => {
    expect(DIALOG).toContain('errorReasonText(');
    expect(DIALOG).not.toContain('errorText(');
    expect(CONFIRM).toContain('errorReasonText(');
    expect(CONFIRM).not.toContain('errorText(');
  });
});

describe('market community default & backend search', () => {
  test('market shows community plugins by default (toggle hides them)', () => {
    expect(SOURCE).toContain('let showCommunity = $state(true);');
    expect(SOURCE).toContain('visibleMarketEntries(plugins.market, showCommunity)');
    expect(SOURCE).toContain('plugins-market-community-toggle');
  });

  test('market search debounces a backend search via plugins.searchMarket', () => {
    // 防抖时序本身在 `market-search.test.ts` 用假时钟做行为断言；这里只核对组件接线。
    expect(SOURCE).toContain('const remoteSearch = createDebouncedSearch(');
    expect(SOURCE).toContain('void plugins.searchMarket(term);');
    expect(SOURCE).toContain('remoteSearch.schedule(value)');
    // 离开搜索视图（navigate）与组件卸载都取消待发请求。
    expect(SOURCE).toContain('remoteSearch.cancel()');
    expect(SOURCE).toContain('return () => remoteSearch.cancel();');
  });
});
