import { describe, expect, it } from 'vitest';
import { canManageProjectPermissions, resolveLeadBotOwner } from './project-lead-authority';

/**
 * 权限盾牌的前端可操作性：真人负责人 / 唯一真人继承 / 负责人 Bot 所有者继承。
 * 服务端裁决仍是最终边界，本函数只决定菜单还是提示。
 */
describe('canManageProjectPermissions', () => {
  it('已有真人负责人：只有负责人本人可操作', () => {
    expect(
      canManageProjectPermissions({
        selfMemberId: 'mbr_a',
        leadMemberId: 'mbr_a',
        humanMemberIds: ['mbr_a', 'mbr_b'],
        leadBotOwnerMemberId: 'mbr_b',
      }),
    ).toBe(true);
    expect(
      canManageProjectPermissions({
        selfMemberId: 'mbr_b',
        leadMemberId: 'mbr_a',
        humanMemberIds: ['mbr_a', 'mbr_b'],
        leadBotOwnerMemberId: 'mbr_b',
      }),
    ).toBe(false);
  });

  it('无真人负责人且只有一个真人：该真人继承（优先于 Bot 所有者）', () => {
    const base = {
      selfMemberId: 'mbr_b',
      leadMemberId: null,
      humanMemberIds: ['mbr_b'],
      leadBotOwnerMemberId: 'mbr_a',
    };
    expect(canManageProjectPermissions(base)).toBe(true);
    expect(canManageProjectPermissions({ ...base, selfMemberId: 'mbr_a' })).toBe(false);
  });

  it('无真人负责人且有多个真人：负责人 Bot 的所有者继承', () => {
    const base = {
      selfMemberId: 'mbr_a',
      leadMemberId: null,
      humanMemberIds: ['mbr_b', 'mbr_c'],
      leadBotOwnerMemberId: 'mbr_a',
    };
    expect(canManageProjectPermissions(base)).toBe(true);
    expect(canManageProjectPermissions({ ...base, selfMemberId: 'mbr_b' })).toBe(false);
    expect(
      canManageProjectPermissions({ ...base, selfMemberId: 'mbr_b', leadBotOwnerMemberId: null }),
    ).toBe(false);
  });

  it('身份 / 名册 / Bot 列表未结算时不拦（fail-open，服务端兜底）', () => {
    expect(
      canManageProjectPermissions({
        selfMemberId: null,
        leadMemberId: null,
        humanMemberIds: [],
      }),
    ).toBe(true);
    expect(
      canManageProjectPermissions({
        selfMemberId: 'mbr_b',
        leadMemberId: undefined,
        humanMemberIds: undefined,
      }),
    ).toBe(true);
    expect(
      canManageProjectPermissions({
        selfMemberId: 'mbr_b',
        leadMemberId: null,
        humanMemberIds: ['mbr_b', 'mbr_c'],
        leadBotOwnerMemberId: undefined,
      }),
    ).toBe(true);
  });
});

describe('resolveLeadBotOwner', () => {
  it('Bot 列表未加载 = 未知（undefined），失败不能折叠成无 owner', () => {
    expect(
      resolveLeadBotOwner('bot_lead', { loaded: false, bots: [] }),
    ).toBeUndefined();
  });

  it('已加载：找到返回 owner，缺失 / 无 owner 返回 null', () => {
    expect(
      resolveLeadBotOwner('bot_lead', {
        loaded: true,
        bots: [{ id: 'bot_lead', ownerMemberId: 'mbr_a' }],
      }),
    ).toBe('mbr_a');
    expect(resolveLeadBotOwner('bot_lead', { loaded: true, bots: [] })).toBeNull();
    expect(resolveLeadBotOwner(null, { loaded: true, bots: [] })).toBeNull();
  });
});
