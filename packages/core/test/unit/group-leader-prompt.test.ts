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

function prompt(
  bot: Bot,
  groupLeaderGroupName: string | null,
  loop: 'turn' | 'task' = 'task',
): string {
  return buildSystemPrompt({
    loop,
    bot,
    ...(groupLeaderGroupName !== null ? { groupLeaderGroupName } : {}),
    conversation: makeConversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
  } as never);
}

describe('group leader system prompt', () => {
  it('injects <group_leader_rules> with the left-sidebar group name when the leader group is set', () => {
    const text = prompt(makeBot(), '研发');
    expect(text).toContain('<group_leader_rules>');
    expect(text).toContain('「研发」分组');
    expect(text).toContain('同一分组');
    expect(text).toContain('不能');
    expect(text).toContain('分组负责人');
    expect(text).toMatch(/set_member_workdir/);
    expect(text).toMatch(/create_group_member/);
    expect(text).toMatch(/delete_group_member/);
    // 领域分类仍是 bot.kind，在 <identity> 里以「领域分类」标注，避免与左栏分组混淆。
    expect(text).toContain('领域分类：编程与开发');
  });

  it('does not inject anything for non-leader bots', () => {
    expect(prompt(makeBot(), null)).not.toContain('<group_leader_rules>');
    expect(prompt(makeBot(), '')).not.toContain('<group_leader_rules>');
  });

  it('never injects for the butler even if a group name is set', () => {
    const text = prompt(makeBot({ systemRole: 'butler' }), '研发');
    expect(text).not.toContain('<group_leader_rules>');
    expect(text).toContain('<butler_rules>');
  });

  it('does not inject during the setup interview', () => {
    const text = prompt(makeBot({ setupState: 'interviewing' }), '研发');
    expect(text).not.toContain('<group_leader_rules>');
  });

  it('renders rules for the group name as-is and falls back when missing', () => {
    expect(groupLeaderRules('法务')).toContain('「法务」');
    expect(groupLeaderRules(null)).toContain('未分组');
  });

  it('project lead rules defer other-employee settings to the group leader rules', () => {
    const text = buildSystemPrompt({
      loop: 'turn',
      bot: makeBot(),
      groupLeaderGroupName: '研发',
      conversation: { ...makeConversation(), type: 'project', leadBotId: 'bot_self' },
      projectRole: 'lead',
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
    } as never);
    expect(text).toContain('<project_lead_rules>');
    expect(text).toContain('以 <group_leader_rules> 为准');
  });
});
