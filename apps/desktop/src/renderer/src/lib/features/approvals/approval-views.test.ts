import { describe, expect, it } from 'vitest';
import { groupLeaderApprovalView } from './group-leader-approval';
import { profileChangeApprovalView } from './profile-change-approval';

/** ApprovalCard 的纯展示视图：group_leader_action / profile_change 卡片渲染的输入。 */

describe('groupLeaderApprovalView (ApprovalCard group_leader_action branch)', () => {
  it('parses a create_member payload into the card fields', () => {
    const view = groupLeaderApprovalView({
      action: 'create_member',
      actorBotId: 'bot_leader',
      targetBotName: '新成员',
      summary: '在本分组（编程与开发）新建成员「新成员」',
      details: ['自动归入分组：编程与开发（coding）'],
      newMember: { name: '新成员', bio: '', expertise: '', responsibilities: '' },
    });
    expect(view).toEqual({
      action: 'create_member',
      summary: '在本分组（编程与开发）新建成员「新成员」',
      targetBotName: '新成员',
      targetBotId: null,
      details: ['自动归入分组：编程与开发（coding）'],
    });
  });

  it('keeps the target bot id for member actions and returns null for malformed payloads', () => {
    const view = groupLeaderApprovalView({
      action: 'set_plugins',
      actorBotId: 'bot_leader',
      targetBotId: 'bot_peer',
      targetBotName: '组员',
      summary: '把成员「组员」启用的插件设为 1 个',
      details: ['插件：p1'],
      pluginIds: ['p1'],
    });
    expect(view).toMatchObject({ targetBotId: 'bot_peer', targetBotName: '组员' });
    expect(groupLeaderApprovalView({})).toBeNull();
    expect(groupLeaderApprovalView(null)).toBeNull();
  });
});

describe('profileChangeApprovalView (ApprovalCard profile_change branch)', () => {
  it('renders self proposals without a target member', () => {
    const view = profileChangeApprovalView({
      changes: [{ field: 'persona.tone', value: '更正式' }],
      reason: '用户要求',
    });
    expect(view).toEqual({
      crossBot: false,
      targetBotId: null,
      targetBotName: null,
      changes: [{ field: 'persona.tone', value: '更正式' }],
      reason: '用户要求',
    });
  });

  it('shows the target member name for cross-bot proposals and falls back to botId for old payloads', () => {
    expect(
      profileChangeApprovalView({
        changes: [{ field: 'identity.bio', value: '新简介' }],
        reason: '整理',
        botId: 'bot_peer',
        botName: '组员',
      }),
    ).toMatchObject({
      crossBot: true,
      targetBotId: 'bot_peer',
      targetBotName: '组员',
    });
    expect(
      profileChangeApprovalView({
        changes: [{ field: 'identity.bio', value: '新简介' }],
        reason: '',
        botId: 'bot_peer',
      }),
    ).toMatchObject({ crossBot: true, targetBotId: 'bot_peer', targetBotName: 'bot_peer' });
    expect(profileChangeApprovalView({ changes: [], reason: '' })).toBeNull();
  });
});
