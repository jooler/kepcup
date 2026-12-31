import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildSystemPrompt,
  type SystemPromptInput,
} from '../../src/agent/context/system-prompt.js';

/**
 * P1 提示词门控：多步任务链 / 结果消费门规则只在对话轮且工具面确有
 * `start_task` 时注入；任务轮与没有 start_task 的轮次不点名不存在的工具。
 */

function bot(): Bot {
  return {
    id: 'bot_1',
    name: '助手',
    avatar: null,
    bio: '',
    profile: botProfileSchema.parse({
      identity: { name: '助手', bio: '' },
      persona: { personality: '' },
      role: { expertise: '' },
      boundaries: [],
      runtime: { model: '', light_model: '' },
    }),
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
  };
}

function conversation(): Conversation {
  return {
    id: 'conv_1',
    type: 'direct',
    title: '助手',
    directBotId: 'bot_1',
    leadBotId: null,
    parentProjectId: null,
    cardTodoId: null,
    workdirId: null,
    readOnly: false,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 0,
  };
}

function prompt(loop: 'turn' | 'task', overrides: Partial<SystemPromptInput> = {}): string {
  return buildSystemPrompt({
    loop,
    bot: bot(),
    conversation: conversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
    ...overrides,
  });
}

describe('多步任务链提示词规则门控', () => {
  it('注入对话轮（带 start_task 的工具面）', () => {
    const text = prompt('turn', {
      availableToolNames: ['start_task', 'inject_task', 'send_message'],
    });
    expect(text).toContain('多步任务链与结果消费门');
    expect(text).toContain('continues_task_id');
    expect(text).toContain('<task_chain>');
    expect(text).toContain('<task_origin>');
  });

  it('工具面没有 start_task 时不注入（不点名不存在的工具）', () => {
    const text = prompt('turn', { availableToolNames: ['send_message', 'skip_reply'] });
    expect(text).not.toContain('多步任务链与结果消费门');
  });

  it('任务轮不注入（任务不能再派任务）', () => {
    const text = prompt('task');
    expect(text).not.toContain('多步任务链与结果消费门');
    expect(text).not.toContain('<task_chain>');
  });
});
