import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const RIGHT_PANEL_DIR = new URL('./', import.meta.url);

function read(relative: string): string {
  return readFileSync(new URL(relative, RIGHT_PANEL_DIR), 'utf8');
}

/**
 * 分组负责人右栏接线的守卫（无 DOM 环境，渲染分支以源码断言 + 纯函数 / store 测试覆盖）：
 * - BotMenu：读取失败且有重试回调时渲染 `bot-group-leader-retry` 按钮，点击调用重试；
 *   旧 core 缺 RPC（需要重启应用）的提示不显示重试按钮；开关由 busy 防重入。
 * - RightPanel：`sidebar.botGroup` 读取交给 BotGroupLoader（切换 Bot 清空旧值、布局变化
 *   重拉、旧 core 走 staleCore 提示）；负责人切换失败时只在布局引用未变才显式重试，
 *   避免与 store reload 触发的 effect 重拉造成两次 RPC。
 */
describe('分组负责人右栏接线', () => {
  const botMenu = read('./BotMenu.svelte');
  const rightPanel = read('./RightPanel.svelte');

  it('BotMenu 读取失败且需要重试时渲染重试按钮并调用 onRetryGroupLeader', () => {
    const start = botMenu.indexOf('data-testid="bot-group-leader-retry"');
    expect(start).toBeGreaterThan(-1);
    const before = botMenu.slice(0, start);
    // 重试按钮的条件：失败且不是旧 core（staleCore）且有回调。
    expect(before).toContain(
      '{#if groupFailed && !groupStaleCore && onRetryGroupLeader !== undefined}',
    );
    const button = botMenu.slice(start, botMenu.indexOf('</button>', start) + '</button>'.length);
    expect(button).toContain('onclick={onRetryGroupLeader}');
    expect(button).toContain("t('rightPanel.groupLeader.retry')");
  });

  it('BotMenu 把 groupStaleCore 交给行状态判定，开关点击受 busy 防护', () => {
    expect(botMenu).toContain('groupStaleCore = false,');
    expect(botMenu).toContain('groupStaleCore?: boolean;');
    // groupLeaderRowState 的入参包含 groupStaleCore（旧 core 提示重启应用）。
    const rowCallStart = botMenu.indexOf('const groupLeaderRow = $derived(');
    const rowCall = botMenu.slice(rowCallStart, botMenu.indexOf(');', rowCallStart));
    expect(rowCall).toContain('groupStaleCore,');
    expect(botMenu).toContain('if (groupLeaderBusy) return;');
    expect(botMenu).toContain('await onSetGroupLeader?.(checked);');
  });

  it('RightPanel 用 BotGroupLoader 拉取并 watch 左栏布局，旧 core 透传 staleCore', () => {
    expect(rightPanel).toContain("import { BotGroupLoader } from './bot-group.svelte'");
    expect(rightPanel).toContain('const botGroupLoader = new BotGroupLoader();');
    expect(rightPanel).toContain(
      'botGroupLoader.sync(bot?.id ?? null, teamConversation, sidebarSections.state);',
    );
    expect(rightPanel).toContain('groupLoaded={botGroupLoaded}');
    expect(rightPanel).toContain('groupFailed={botGroupReadFailed}');
    expect(rightPanel).toContain('groupStaleCore={botGroupStaleCore}');
    expect(rightPanel).toContain('onRetryGroupLeader={retryBotGroup}');
    // staleCore 仅在读取失败且旧 core 错误时成立。
    expect(rightPanel).toContain(
      'const botGroupStaleCore = $derived(botGroupReadFailed && botGroupLoader.staleCore);',
    );
    // 不再直接调用 sidebar.botGroup（读取逻辑已收进 loader）。
    expect(rightPanel).not.toContain("core.call('sidebar.botGroup'");
  });

  it('切换 Bot 时归属/负责人以 loader 的 ownerBotId 判定，不沿用上一个 Bot 的分组', () => {
    expect(rightPanel).toContain('botGroupLoader.ownerBotId === bot.id');
    expect(rightPanel).toContain('botGroupLoader.failed');
    expect(rightPanel).toContain('botGroupLoader.group');
    // 成功后用返回 layout 即时回填 loader.group。
    expect(rightPanel).toContain('botGroupLoader.group = next;');
  });

  it('负责人切换失败只在 store reload 未替换 layout 时显式重试（避免重复 RPC）', () => {
    const catchStart = rightPanel.indexOf('function setGroupLeader');
    const catchSlice = rightPanel.slice(catchStart, rightPanel.indexOf('\n  }\n', catchStart));
    expect(rightPanel).toContain('const layoutBeforeCall = sidebarSections.state;');
    expect(catchSlice).toContain(
      'shouldRefetchBotGroupAfterFailure(layoutBeforeCall, sidebarSections.state)',
    );
    // 失败分支不是无条件 retryBotGroup()。
    const retryCount = catchSlice.split('retryBotGroup()').length - 1;
    expect(retryCount).toBe(1);
    expect(catchSlice).toMatch(/if \(\s*bot\?\.id === currentBot\.id &&/);
  });
});
