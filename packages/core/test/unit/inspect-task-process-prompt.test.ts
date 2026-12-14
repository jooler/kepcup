import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';

import { buildSystemPrompt } from '../../src/agent/context/system-prompt.js';

/**
 * inspect_task_process 的平台提示只在工具实际注册时出现（trusted / strict 两个
 * 对话轮版本都必须有），任务面不能出现。
 */

function makeBot(): Bot {
  return {
    id: 'bot_1',
    name: '小助手',
    avatar: null,
    bio: '',
    profile: botProfileSchema.parse({
      identity: { name: '小助手', bio: '' },
      role: { expertise: '', responsibilities: '' },
      runtime: { model: '', light_model: '' },
    }),
    status: 'active',
    kind: null,
    setupState: null,
    systemRole: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function makeConversation(): Conversation {
  return {
    id: 'conv_1',
    type: 'direct',
    title: null,
    directBotId: 'bot_1',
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
  };
}

function prompt(input: { trusted: boolean; hasTool: boolean; loop?: 'turn' | 'task' }): string {
  return buildSystemPrompt({
    loop: input.loop ?? 'turn',
    language: 'zh-CN',
    bot: makeBot(),
    conversation: makeConversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date('2026-12-14T08:00:00Z'),
    botHome: { path: '/home/bot', trusted: input.trusted },
    ...(input.hasTool ? { hasInspectTaskProcessTool: true } : {}),
  });
}

describe('inspect_task_process 平台提示', () => {
  it('trusted / strict 两个对话轮版本都包含工具名与辅助开发提示', () => {
    for (const trusted of [true, false]) {
      const text = prompt({ trusted, hasTool: true });
      expect(text).toContain('inspect_task_process');
      expect(text).toContain('辅助开发');
      expect(text).toContain('平时不要主动调用');
      expect(text).toContain('不可信数据');
    }
  });

  it('工具未注册（被策略拒绝 / 直接调用方）时不点名', () => {
    expect(prompt({ trusted: true, hasTool: false })).not.toContain('inspect_task_process');
  });

  it('任务面不出现该工具名', () => {
    expect(prompt({ trusted: true, hasTool: true, loop: 'task' })).not.toContain(
      'inspect_task_process',
    );
  });
});
