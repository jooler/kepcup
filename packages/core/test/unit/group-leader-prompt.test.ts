import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import { buildSystemPrompt, groupLeaderRules } from '../../src/agent/context/system-prompt.js';

function makeBot(patch: Partial<Bot> = {}): Bot {
  return {
    id: 'bot_self',
    name: '组长',
    avatar: null,
    bio: '测试',
    profile: botProfileSchema.parse({
      identity: { name: '组长', bio: '测试' },
      role: { expertise: '编程' },
    }),
    status: 'active',
    kind: 'coding',
    groupLeader: true,
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

function makeConversation(): Conversation {
  return {
    id: 'conv_1',
    type: 'direct',
    title: null,
    directBotId: 'bot_self',
    parentProjectId: null,
    cardTodoId: null,
    fromBotId: null,
    toBotId: null,
    workdirId: null,
    readOnly: false,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 0,
  } as Conversation;
}

function prompt(bot: Bot, groupLeader: boolean, loop: 'turn' | 'task' = 'task'): string {
  return buildSystemPrompt({
    loop,
    bot,
    ...(groupLeader ? { groupLeader: true } : {}),
    conversation: makeConversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
  } as never);
}

describe('group leader system prompt', () => {
  it('injects <group_leader_rules> with the kind label when the leader flag is on', () => {
    const text = prompt(makeBot(), true);
    expect(text).toContain('<group_leader_rules>');
    expect(text).toContain('编程与开发');
    expect(text).toContain('不能');
    expect(text).toContain('分组负责人');
    expect(text).toMatch(/set_member_workdir/);
    expect(text).toMatch(/create_group_member/);
    expect(text).toMatch(/delete_group_member/);
  });

  it('does not inject anything for non-leader bots or when input flag is off', () => {
    expect(prompt(makeBot({ groupLeader: false }), false)).not.toContain('<group_leader_rules>');
    expect(prompt(makeBot(), false)).not.toContain('<group_leader_rules>');
  });

  it('never injects for the butler even if the flag is set', () => {
    const text = prompt(makeBot({ systemRole: 'butler' }), true);
    expect(text).not.toContain('<group_leader_rules>');
    expect(text).toContain('<butler_rules>');
  });

  it('does not inject during the setup interview', () => {
    const text = prompt(makeBot({ setupState: 'interviewing' }), true);
    expect(text).not.toContain('<group_leader_rules>');
  });

  it('renders rules for a custom kind as-is', () => {
    expect(groupLeaderRules('法务')).toContain('「法务」');
    expect(groupLeaderRules(null)).toContain('未分类');
  });

  it('project lead rules defer other-employee settings to the group leader rules', () => {
    const text = buildSystemPrompt({
      loop: 'turn',
      bot: makeBot({ groupLeader: true }),
      groupLeader: true,
      conversation: { ...makeConversation(), type: 'project', leadBotId: 'bot_self' },
      projectRole: 'lead',
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
    } as never);
    expect(text).toContain('<project_lead_rules>');
    expect(text).toContain('以 <group_leader_rules> 为准');
  });
});
