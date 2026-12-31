import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const RIGHT_PANEL_DIR = new URL('./', import.meta.url);

function read(relative: string): string {
  return readFileSync(new URL(relative, RIGHT_PANEL_DIR), 'utf8');
}

/**
 * 分组负责人右栏接线的守卫。
 *
 * 覆盖边界（仓库没有 DOM / 组件挂载测试设施，不引入 jsdom）：
 * - 这里的源码字符串断言只保证模板与脚本之间「接线没被改断」（条件表达式、回调名、
 *   loader 方法被调用）；判断逻辑本身不在这里验证。
 * - 纯判断一律由真实单测覆盖：`group-leader-config.test.ts`（行状态 / 分组文案 /
 *   开关回填 / 旧 core 识别 / 失败后是否重试 / 重试按钮可见性 / toast）与
 *   `bot-group.svelte.test.ts`（BotGroupLoader 的切换清空、布局重拉、失败重试、
 *   staleCore）。
 * - 分组负责人接线抽成共享 `BotGroupLeaderController`（RightPanel 与通讯录
 *   BotContactDetail 共用，避免两处漂移）；这里同时守卫两处都走共享 controller。
 * - 不能声称这里验证了 DOM 渲染结果或真实的用户交互。
 *
 * 守卫要点：
 * - BotMenu：重试按钮可见性走 `shouldShowGroupLeaderRetry`，点击调用重试；旧 core 缺
 *   RPC（需要重启应用）的提示不显示重试按钮；开关由 busy 防重入。
 * - BotGroupLeaderController：读取交给 BotGroupLoader（切换 Bot 清空旧值、布局变化
 *   重拉、旧 core 走 staleCore 提示）；负责人切换失败时只在仍停在原 Bot 且布局引用未变
 *   才显式重试，避免与 store reload 触发的 effect 重拉造成两次 RPC。
 */
describe('分组负责人右栏接线', () => {
  const botMenu = read('./BotMenu.svelte');
  const rightPanel = read('./RightPanel.svelte');
  const controller = read('./bot-group-leader.svelte.ts');
  const botDetail = read('../contacts/BotContactDetail.svelte');

  it('BotMenu 读取失败且需要重试时渲染重试按钮并调用 onRetryGroupLeader', () => {
    const start = botMenu.indexOf('data-testid="bot-group-leader-retry"');
    expect(start).toBeGreaterThan(-1);
    const before = botMenu.slice(0, start);
    // 重试按钮可见性由纯函数判定（条件分支的语义见 group-leader-config.test.ts）。
    expect(before).toContain('{#if showGroupLeaderRetry}');
    expect(botMenu).toContain('shouldShowGroupLeaderRetry({');
    expect(botMenu).toContain('hasRetryHandler: onRetryGroupLeader !== undefined,');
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

  it('共享 BotGroupLeaderController 用 BotGroupLoader 拉取并 watch 左栏布局，旧 core 透传 staleCore', () => {
    expect(controller).toContain("import { BotGroupLoader } from './bot-group.svelte'");
    expect(controller).toContain('readonly loader = new BotGroupLoader();');
    expect(controller).toContain(
      'this.loader.sync(this.#input.botId(), this.#input.teamConversation(), sidebarSections.state);',
    );
    expect(controller).toContain(
      'readonly staleCore = $derived(this.readFailed && this.loader.staleCore);',
    );
    expect(controller).not.toContain("core.call('sidebar.botGroup'");
  });

  it('RightPanel 与 BotContactDetail 都使用共享 controller（不再各自 new BotGroupLoader）', () => {
    for (const source of [rightPanel, botDetail]) {
      expect(source).toContain('BotGroupLeaderController');
      expect(source).not.toContain('new BotGroupLoader');
      expect(source).not.toContain("core.call('sidebar.botGroup'");
    }
    expect(rightPanel).toContain('const botGroupLeader = new BotGroupLeaderController({');
    expect(rightPanel).toContain('botGroupLeader.sync();');
    expect(rightPanel).toContain('groupLoaded={botGroupLeader.loaded}');
    expect(rightPanel).toContain('groupFailed={botGroupLeader.readFailed}');
    expect(rightPanel).toContain('groupStaleCore={botGroupLeader.staleCore}');
    expect(rightPanel).toContain('onRetryGroupLeader={() => botGroupLeader.retry()}');
    expect(rightPanel).toContain(
      'onSetGroupLeader={(enabled) => botGroupLeader.setLeader(enabled)}',
    );
    expect(botDetail).toContain('const botGroupLeader = new BotGroupLeaderController({');
    expect(botDetail).toContain('botGroupLeader.sync();');
    expect(botDetail).toContain(
      'onSetGroupLeader={(enabled) => botGroupLeader.setLeader(enabled)}',
    );
    // 开关在右栏已提升到配置首页；通讯录详情复用 details 页，需显式保留该行。
    expect(botDetail).toContain('view="details"');
    expect(botDetail).toContain('groupLeaderInDetails');
  });

  it('controller 中切换 Bot 时归属/负责人以 loader 的 ownerBotId 判定，不沿用上一个 Bot 的分组', () => {
    expect(controller).toContain('this.loader.ownerBotId === id');
    expect(controller).toContain('this.loader.failed');
    expect(controller).toContain('this.loader.group');
    // 成功后用返回 layout 即时回填 loader.group。
    expect(controller).toContain('this.loader.group = next;');
  });

  it('负责人切换失败只在仍停在原 Bot 且 store reload 未替换 layout 时显式重试（避免重复 RPC）', () => {
    const catchStart = controller.indexOf('async setLeader(enabled: boolean)');
    const catchSlice = controller.slice(catchStart, controller.indexOf('\n  }\n', catchStart));
    expect(controller).toContain('const layoutBeforeCall = sidebarSections.state;');
    expect(catchSlice).toContain('shouldRetryBotGroupAfterFailure({');
    expect(catchSlice).toContain('currentBotId,');
    expect(catchSlice).toContain('activeBotId: this.#input.botId(),');
    expect(catchSlice).toContain('layoutBefore: layoutBeforeCall,');
    expect(catchSlice).toContain('layoutAfter: sidebarSections.state,');
    // 失败分支不是无条件 retry()。
    const retryCount = catchSlice.split('this.retry()').length - 1;
    expect(retryCount).toBe(1);
  });
});
