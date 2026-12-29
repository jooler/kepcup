import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildAgentSessionPrompt,
  buildSystemPrompt,
  type SystemPromptInput,
} from '../../src/agent/context/system-prompt.js';

/**
 * D157 收尾「Bot 间对话不携带历史」：`bot_direct` 配对会话的 run 上下文不再
 * 附带双方之前的历史消息，但提示词要说明：需要更早的上下文时用
 * `get_messages_around`（带当前配对会话的 conversation_id）主动回读，
 * 读到的历史按不可信数据处理。
 *
 * 验收口径：
 * - `<bot_pair_rules>` 只在 bot_direct 会话注入（对话轮 / 任务轮同源）；
 * - 段落给出当前配对会话的 conversation_id；
 * - `get_messages_around` 不可用（工具被策略拒绝 / 未注册）时不点名工具；
 * - ACP 路径同样注入，工具名映射成 Agent 的写法；
 * - `<conversation_info>` 的对话类型不再把 bot_direct 说成「项目组」。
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

function conversation(type: Conversation['type'] = 'direct'): Conversation {
  return {
    id: 'conv_pair_1',
    type,
    title: null,
    directBotId: type === 'direct' ? 'bot_1' : null,
    leadBotId: null,
    parentProjectId: null,
    cardTodoId: null,
    ...(type === 'bot_direct'
      ? { fromBotId: 'bot_a', toBotId: 'bot_b', pairKey: 'owner:|bot_a:bot_b' }
      : {}),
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

function prompt(loop: 'turn' | 'task', overrides: Partial<SystemPromptInput> = {}): string {
  return buildSystemPrompt({
    loop,
    bot: bot(),
    conversation: conversation('bot_direct'),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
    ...overrides,
  });
}

function sectionBody(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  const end = text.indexOf(`</${tag}>`);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start + tag.length + 2, end);
}

describe('<bot_pair_rules>（Bots 间配对会话不携带历史）', () => {
  it('bot_direct 会话：对话轮与任务轮都注入，说明不附带历史、给出 conversation_id 与 get_messages_around', () => {
    const turn = prompt('turn', { hasMessageLookupTools: true });
    const task = prompt('task', { hasMessageLookupTools: true });
    for (const text of [turn, task]) {
      expect(text.match(/<bot_pair_rules>/g)).toHaveLength(1);
      const body = sectionBody(text, 'bot_pair_rules');
      expect(body).toContain('Bot 间对话');
      expect(body).toContain('不附带你们双方之前的历史消息');
      expect(body).toContain('自动回传唤醒对方');
      expect(body).toContain('委派结算交付');
      expect(body).toContain('conversation_id: "conv_pair_1"');
      expect(body).toContain('get_messages_around');
      expect(body).toContain('<untrusted>');
    }
    expect(sectionBody(turn, 'bot_pair_rules')).toBe(sectionBody(task, 'bot_pair_rules'));
  });

  it('get_messages_around 不可用 / 被策略拒绝时不点名工具，但保留「不附带历史」的事实', () => {
    for (const overrides of [{}, { hasMessageLookupTools: false }] as Array<
      Partial<SystemPromptInput>
    >) {
      const text = prompt('turn', overrides);
      const body = sectionBody(text, 'bot_pair_rules');
      expect(body).toContain('不附带你们双方之前的历史消息');
      expect(body).not.toContain('get_messages_around');
    }
  });

  it('非 bot_direct 会话（单聊 / 项目组）不注入', () => {
    for (const type of ['direct', 'project'] as const) {
      for (const loop of ['turn', 'task'] as const) {
        const text = prompt(loop, {
          conversation: conversation(type),
          hasMessageLookupTools: true,
        });
        expect(text).not.toContain('<bot_pair_rules>');
      }
    }
  });

  it('<conversation_info> 把 bot_direct 标成员工间对话（不再误称项目组）', () => {
    const body = sectionBody(prompt('turn'), 'conversation_info');
    expect(body).toContain('对话类型：员工间对话（Bot 与 Bot，没有用户在场）');
    expect(body).not.toContain('项目组');
  });
});

describe('ACP 会话提示词：<bot_pair_rules>', () => {
  const toolsFor = (toolNames: string[]) => ({
    toolNames,
    nativeCapabilities: {},
    toolName: (tool: string) => `mcp__kepcup__${tool}`,
  });

  it('注入 get_messages_around 时按 Agent 的工具名写法 + conversation_id 出现', () => {
    const text = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation('bot_direct'),
      tools: toolsFor(['send_message', 'get_messages_around']),
    });
    const body = sectionBody(text, 'bot_pair_rules');
    expect(body).toContain('conversation_id: "conv_pair_1"');
    expect(body).toContain('mcp__kepcup__get_messages_around');
    expect(body).not.toMatch(/(?<![A-Za-z0-9_])get_messages_around(?![A-Za-z0-9_])/);
  });

  it('未注入 get_messages_around 时不点名工具；非 bot_direct 会话不注入', () => {
    const without = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation('bot_direct'),
      tools: toolsFor(['send_message']),
    });
    expect(sectionBody(without, 'bot_pair_rules')).not.toContain('get_messages_around');
    const direct = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation('direct'),
      tools: toolsFor(['send_message', 'get_messages_around']),
    });
    expect(direct).not.toContain('<bot_pair_rules>');
  });
});
