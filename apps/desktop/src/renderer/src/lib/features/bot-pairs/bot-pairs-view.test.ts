import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Conversation } from '@kepcup/shared';
import {
  formatPairTime,
  isPairProcessing,
  pairActivityOf,
  pairParticipantIds,
  pairViewState,
  showBotPairsSetting,
  sidebarHasVisibleConversations,
  sortBotPairs,
  type BotPairItem,
} from './bot-pairs-view';

function pair(id: string, overrides: Partial<Conversation> = {}, active = 0): BotPairItem {
  return {
    conversation: {
      id,
      type: 'bot_direct',
      title: null,
      directBotId: null,
      leadBotId: null,
      parentProjectId: null,
      cardTodoId: null,
      fromBotId: 'bot_a',
      toBotId: 'bot_b',
      pairKey: 'owner:|bot_a:bot_b',
      workdirId: null,
      readOnly: false,
      archivedAt: null,
      summary: null,
      summaryUptoSeq: 0,
      lastSeq: 0,
      lastReadSeq: 0,
      lastMessageAt: null,
      createdAt: 1,
      ...overrides,
    } as Conversation,
    activeDelegationCount: active,
  };
}

describe('sortBotPairs / pairActivityOf', () => {
  it('按最近消息时间倒序，没有消息时用创建时间，稳定排序', () => {
    const items = [
      pair('old', { lastMessageAt: 100, createdAt: 500 }),
      pair('new', { lastMessageAt: 300, createdAt: 10 }),
      pair('created', { lastMessageAt: null, createdAt: 200 }),
      pair('tie_a', { lastMessageAt: 100, createdAt: 1 }),
    ];
    expect(pairActivityOf(items[0]!)).toBe(100);
    expect(pairActivityOf(items[2]!)).toBe(200);
    expect(sortBotPairs(items).map((item) => item.conversation.id)).toEqual([
      'new',
      'created',
      'old',
      'tie_a',
    ]);
    // 不改原数组
    expect(items.map((item) => item.conversation.id)).toEqual(['old', 'new', 'created', 'tie_a']);
  });
});

describe('pairParticipantIds / isPairProcessing', () => {
  it('返回字典序的 from / to 两个 Bot；缺一方返回 null', () => {
    expect(pairParticipantIds({ fromBotId: 'bot_a', toBotId: 'bot_b' })).toEqual([
      'bot_a',
      'bot_b',
    ]);
    expect(pairParticipantIds({ fromBotId: null, toBotId: 'bot_b' })).toBeNull();
    expect(pairParticipantIds({ fromBotId: 'bot_a', toBotId: null })).toBeNull();
  });

  it('有进行中委托或在执行的轮次都算处理中', () => {
    expect(isPairProcessing(pair('p1', {}, 1))).toBe(true);
    expect(isPairProcessing(pair('p1', { runningBotIds: ['bot_a'] }, 0))).toBe(true);
    expect(isPairProcessing(pair('p1', { runningBotIds: [] }, 0))).toBe(false);
  });
});

describe('pairViewState', () => {
  it('缺失 / 加载中 / 空 / 有消息四态', () => {
    expect(
      pairViewState({
        hasConversation: false,
        openSettled: false,
        openFailed: false,
        messageCount: 0,
      }),
    ).toBe('unavailable');
    expect(
      pairViewState({
        hasConversation: true,
        openSettled: false,
        openFailed: false,
        messageCount: 0,
      }),
    ).toBe('loading');
    expect(
      pairViewState({
        hasConversation: true,
        openSettled: true,
        openFailed: true,
        messageCount: 3,
      }),
    ).toBe('unavailable');
    expect(
      pairViewState({
        hasConversation: true,
        openSettled: true,
        openFailed: false,
        messageCount: 0,
      }),
    ).toBe('empty');
    expect(
      pairViewState({
        hasConversation: true,
        openSettled: true,
        openFailed: false,
        messageCount: 2,
      }),
    ).toBe('messages');
  });
});

describe('showBotPairsSetting', () => {
  it('默认关闭：缺字段 / null / 显式 false 都不显示，只有 true 才显示', () => {
    expect(showBotPairsSetting(null)).toBe(false);
    expect(showBotPairsSetting(undefined)).toBe(false);
    expect(showBotPairsSetting({})).toBe(false);
    expect(showBotPairsSetting({ showBotPairs: undefined })).toBe(false);
    expect(showBotPairsSetting({ showBotPairs: false })).toBe(false);
    expect(showBotPairsSetting({ showBotPairs: true })).toBe(true);
  });
});

describe('sidebarHasVisibleConversations', () => {
  it('配对会话只在 showBotPairs 打开时算作左栏可见对话', () => {
    // 只有配对会话：关闭开关按空态处理，打开才算可见。
    expect(
      sidebarHasVisibleConversations({
        butlerCount: 0,
        otherCount: 0,
        showBotPairs: false,
        pairCount: 2,
      }),
    ).toBe(false);
    expect(
      sidebarHasVisibleConversations({
        butlerCount: 0,
        otherCount: 0,
        showBotPairs: true,
        pairCount: 2,
      }),
    ).toBe(true);
    // 开关打开但没有配对会话仍是空态。
    expect(
      sidebarHasVisibleConversations({
        butlerCount: 0,
        otherCount: 0,
        showBotPairs: true,
        pairCount: 0,
      }),
    ).toBe(false);
    // 其它可见会话 / 管家会话照旧让左栏非空，与开关无关。
    expect(
      sidebarHasVisibleConversations({
        butlerCount: 1,
        otherCount: 0,
        showBotPairs: false,
        pairCount: 0,
      }),
    ).toBe(true);
    expect(
      sidebarHasVisibleConversations({
        butlerCount: 0,
        otherCount: 1,
        showBotPairs: false,
        pairCount: 0,
      }),
    ).toBe(true);
  });
});

describe('BotPairView 顶部（D157 收尾：去掉旧的委托状态徽标）', () => {
  const view = readFileSync(new URL('./BotPairView.svelte', import.meta.url), 'utf8');

  it('保留两个 Bot 药丸按钮，右侧不再渲染委托状态（处理中徽标 / 依赖 activeDelegationCount）', () => {
    expect(view).toContain('data-testid="bot-pair-open-from"');
    expect(view).toContain('data-testid="bot-pair-open-to"');
    expect(view).not.toContain('bot-pair-status');
    expect(view).not.toContain('sidebar.botPairsActive');
    expect(view).not.toContain('isPairProcessing');
  });

  it('挂载 ApprovalDock：配对会话里的待审批卡可在该视图就地确认/拒绝', () => {
    expect(view).toContain(
      "import ApprovalDock from '$lib/features/approvals/ApprovalDock.svelte';",
    );
    expect(view).toContain('<ApprovalDock {conversationId} />');
  });
});

describe('formatPairTime', () => {
  const now = new Date(2026, 11, 26, 15, 30, 0).getTime();
  it('当天 HH:mm，当年 M/D，跨年 YYYY/M/D，无效值空串', () => {
    expect(formatPairTime(new Date(2026, 11, 26, 9, 5, 0).getTime(), now)).toBe('09:05');
    expect(formatPairTime(new Date(2026, 0, 3, 12, 0, 0).getTime(), now)).toBe('1/3');
    expect(formatPairTime(new Date(2025, 4, 9, 12, 0, 0).getTime(), now)).toBe('2025/5/9');
    expect(formatPairTime(null, now)).toBe('');
    expect(formatPairTime(0, now)).toBe('');
    expect(formatPairTime(Number.NaN, now)).toBe('');
  });
});
