import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildAgentSessionPrompt,
  buildSystemPrompt,
  TASK_LOOP_GLOBAL_PROMPT,
  type SystemPromptInput,
} from '../../src/agent/context/system-prompt.js';

/**
 * 用户 2026-12-27 要求：任务执行 Loop 要有自己的全局提示词——代码中可配置
 * （`TASK_LOOP_GLOBAL_PROMPT` 数组），所有任务轮默认都带；对话轮不注入。
 * 本次追加的条目是「优先使用 codemode」。
 *
 * 验收口径：
 * - `<task_loop_rules>` 只在任务轮注入（对话轮整段不出现）；
 * - 所有任务轮默认都有（与 hasCodemodeTool 等逐 run 标志无关），文案自带
 *   「没有 codemode 工具时忽略本条」的条件式措辞；
 * - 外部智能体只跑任务，ACP 会话提示词同样注入；
 * - 段位紧跟在 `<notes>` 之后、`<compacted_history>` / `<identity>` 之前。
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

function sectionBody(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf(`</${tag}>`, start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start + tag.length + 2, end).trim();
}

describe('<task_loop_rules>（任务执行 Loop 全局提示词）', () => {
  it('任务轮默认注入一次，含「优先使用 codemode」及无工具时的条件式措辞', () => {
    for (const overrides of [{}, { hasCodemodeTool: true }, { hasCodemodeTool: false }] as Array<
      Partial<SystemPromptInput>
    >) {
      const text = prompt('task', overrides);
      expect(text.match(/<task_loop_rules>/g)).toHaveLength(1);
      const body = sectionBody(text, 'task_loop_rules');
      expect(body).toBe(TASK_LOOP_GLOBAL_PROMPT);
      expect(body).toContain('优先使用 codemode');
      expect(body).toContain('没有 codemode 工具时忽略本条');
    }
  });

  it('对话轮不注入', () => {
    const text = prompt('turn', { hasCodemodeTool: true });
    expect(text).not.toContain('<task_loop_rules>');
    expect(text).not.toContain(TASK_LOOP_GLOBAL_PROMPT);
  });

  it('紧跟在 <notes> 之后、<identity> 之前', () => {
    const text = prompt('task');
    const notes = text.indexOf('<notes>');
    const taskLoop = text.indexOf('<task_loop_rules>');
    const identity = text.indexOf('<identity>');
    expect(notes).toBeGreaterThan(-1);
    expect(taskLoop).toBeGreaterThan(notes);
    expect(identity).toBeGreaterThan(taskLoop);
  });

  it('ACP 外部智能体（只跑任务）会话提示词同样注入', () => {
    const text = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation(),
      tools: {
        toolNames: ['send_message'],
        nativeCapabilities: {},
        toolName: (tool: string) => `mcp__kepcup__${tool}`,
      },
    });
    expect(text.match(/<task_loop_rules>/g)).toHaveLength(1);
    expect(sectionBody(text, 'task_loop_rules')).toBe(TASK_LOOP_GLOBAL_PROMPT);
  });
});
