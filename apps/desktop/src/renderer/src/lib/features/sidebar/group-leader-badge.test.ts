import { describe, expect, it } from 'vitest';
import type { SidebarLayout } from '@kepcup/shared';
import { groupLeaderBadgePlacement, isConversationGroupLeader } from './group-leader-badge';

function layout(overrides: Partial<SidebarLayout> = {}): SidebarLayout {
  return {
    sections: [{ id: 'sec_a', name: '研发' }],
    order: ['sec_a', 'unassigned'],
    assignments: { conv_a: 'sec_a' },
    collapsed: {},
    pinned: {},
    leaders: { sec_a: 'bot_a' },
    ...overrides,
  };
}

const direct = {
  id: 'conv_a',
  type: 'direct',
  readOnly: false,
  directBotId: 'bot_a',
  bot: { id: 'bot_a', status: 'active' },
};

describe('group leader sidebar badge', () => {
  it('shows only when the bot leads its direct conversation’s named sidebar group', () => {
    expect(isConversationGroupLeader(layout(), direct)).toBe(true);
    // 同组负责人换成别的 Bot → 当前 Bot 不显示。
    expect(isConversationGroupLeader(layout({ leaders: { sec_a: 'bot_other' } }), direct)).toBe(
      false,
    );
    // 「未指定」分组不显示负责人。
    expect(isConversationGroupLeader(layout({ assignments: {} }), direct)).toBe(false);
    expect(isConversationGroupLeader(layout({ leaders: {} }), direct)).toBe(false);
  });

  it('ignores deleted bots, non-direct conversations and read-only conversations', () => {
    expect(
      isConversationGroupLeader(layout(), {
        ...direct,
        bot: { id: 'bot_a', status: 'deleted' },
      }),
    ).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, bot: null })).toBe(false);
    // 附带 Bot 与对话的 directBotId 不匹配时不显示徽标。
    expect(isConversationGroupLeader(layout(), { ...direct, directBotId: 'bot_other' })).toBe(
      false,
    );
    expect(isConversationGroupLeader(layout(), { ...direct, directBotId: null })).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, type: 'project' })).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, type: 'bot_direct' })).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, readOnly: true })).toBe(false);
    expect(isConversationGroupLeader(null, direct)).toBe(false);
    expect(isConversationGroupLeader(layout(), null)).toBe(false);
  });

  it('tolerates layouts missing leaders / assignments / sections (old core payloads)', () => {
    const noLeaders = {
      sections: [{ id: 'sec_a', name: '研发' }],
      assignments: { conv_a: 'sec_a' },
    } as unknown as SidebarLayout;
    expect(isConversationGroupLeader(noLeaders, direct)).toBe(false);
    const noFields = {} as unknown as SidebarLayout;
    expect(isConversationGroupLeader(noFields, direct)).toBe(false);
  });

  it('hides placement when the bot is not a leader', () => {
    expect(
      groupLeaderBadgePlacement({ expanded: true, hasPendingCard: false, groupLeader: false }),
    ).toEqual({
      visible: false,
      positionClass: '',
    });
  });

  it('keeps the top-right corner when there is no pending permission card', () => {
    expect(
      groupLeaderBadgePlacement({ expanded: true, hasPendingCard: false, groupLeader: true }),
    ).toEqual({
      visible: true,
      positionClass: '-top-1 -right-1',
    });
    expect(
      groupLeaderBadgePlacement({ expanded: false, hasPendingCard: false, groupLeader: true }),
    ).toEqual({
      visible: true,
      positionClass: '-top-0.5 -right-0.5',
    });
  });

  it('shifts left of the pending permission card when both appear on the same avatar', () => {
    const expanded = groupLeaderBadgePlacement({
      expanded: true,
      hasPendingCard: true,
      groupLeader: true,
    });
    expect(expanded.visible).toBe(true);
    expect(expanded.positionClass).toMatch(/right-/);
    expect(expanded.positionClass).not.toBe('-top-1 -right-1');

    const icon = groupLeaderBadgePlacement({
      expanded: false,
      hasPendingCard: true,
      groupLeader: true,
    });
    expect(icon.visible).toBe(true);
    expect(icon.positionClass).not.toBe('-top-0.5 -right-0.5');
  });
});
