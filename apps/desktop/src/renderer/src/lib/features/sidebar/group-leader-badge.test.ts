import { describe, expect, it } from 'vitest';
import { groupLeaderBadgePlacement, isGroupLeaderBot } from './group-leader-badge';

describe('group leader sidebar badge', () => {
  it('only shows for active bots flagged as group leader', () => {
    expect(isGroupLeaderBot({ status: 'active', groupLeader: true })).toBe(true);
    expect(isGroupLeaderBot({ status: 'deleted', groupLeader: true })).toBe(false);
    expect(isGroupLeaderBot({ status: 'active', groupLeader: false })).toBe(false);
    expect(isGroupLeaderBot({ status: 'active' })).toBe(false);
    expect(isGroupLeaderBot(null)).toBe(false);
    expect(isGroupLeaderBot(undefined)).toBe(false);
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
