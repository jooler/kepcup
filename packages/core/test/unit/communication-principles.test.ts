import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildAgentSessionPrompt,
  buildSystemPrompt,
} from '../../src/agent/context/system-prompt.js';

/**
 * 用户 2026-12-02 要求系统化的两段规则：
 * - `<communication_principles>`：任务只看结果 / 决策先内容后理由 / 方案先核心再用 report 卡。
 * - `<notes>`：注意事项，对话轮要求把「任务结束时自行删除临时文件」写进 start_task 的
 *   instruction，任务轮负责执行端。
 * 两段都在 `<host_rules>` 之后、`<identity>` 之前，对话轮与任务轮同位置注入；
 * ACP 外部智能体路径不注入。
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

function prompt(loop: 'turn' | 'task', hostRules?: string): string {
  return buildSystemPrompt({
    loop,
    bot: bot(),
    conversation: conversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
    ...(hostRules === undefined ? {} : { hostRules }),
  });
}

/** 取某个段的正文（含标签）。 */
function sectionBody(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf(`</${tag}>`, start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end + `</${tag}>`.length);
}

describe('<communication_principles>', () => {
  it.each(['turn', 'task'] as const)('%s 轮注入一次，三条原则的关键措辞都在', (loop) => {
    const text = prompt(loop);
    expect(text.match(/<communication_principles>/g)?.length).toBe(1);
    const body = sectionBody(text, 'communication_principles');
    expect(body).toContain('关于任务：用户更看重结果');
    expect(body).toContain('关于决策：用户要最明确的方案');
    expect(body).toContain('先直接给出决策内容，再给理由');
    expect(body).toContain('关于方案：用户先要方案全貌再深究细节');
    expect(body).toContain('present 的 report');
  });

  it('位置：在 </platform_rules> 与 </host_rules> 之后、<identity> 之前', () => {
    const text = prompt('turn', '宿主规则正文');
    const platformEnd = text.indexOf('</platform_rules>');
    const hostEnd = text.indexOf('</host_rules>');
    const sectionStart = text.indexOf('<communication_principles>');
    const identityStart = text.indexOf('<identity>');
    expect(sectionStart).toBeGreaterThan(platformEnd);
    expect(sectionStart).toBeGreaterThan(hostEnd);
    expect(sectionStart).toBeLessThan(identityStart);
  });

  it('不引入空行异常（全文无三连换行）', () => {
    expect(prompt('turn').includes('\n\n\n')).toBe(false);
    expect(prompt('task').includes('\n\n\n')).toBe(false);
  });

  it('ACP 会话路径不注入 <communication_principles> / <notes>', () => {
    const text = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation(),
      tools: {
        toolNames: ['send_message'],
        nativeCapabilities: {},
        toolName: (tool: string) => `mcp__kepcup__${tool}`,
      },
    });
    expect(text).not.toContain('<communication_principles>');
    expect(text).not.toContain('<notes>');
  });
});

describe('<notes>', () => {
  it('对话轮：要求把「任务结束自行删除临时文件」写进 start_task 的 instruction', () => {
    const body = sectionBody(prompt('turn'), 'notes');
    expect(body).toContain('start_task');
    expect(body).toContain('instruction');
    expect(body).toContain('临时文件');
    expect(body).toContain('任务结束后自行删除');
  });

  it('任务轮：自己生成的临时文件在任务结束前删除，确需保留写明路径与原因', () => {
    const body = sectionBody(prompt('task'), 'notes');
    expect(body).toContain('临时文件');
    expect(body).toContain('任务结束前自行删除');
    expect(body).toContain('确需保留的在结果里写明路径与原因');
  });

  it('两轮都只出现一次，且排在 <identity> 之前', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop);
      expect(text.match(/<notes>/g)?.length).toBe(1);
      expect(text.indexOf('<notes>')).toBeLessThan(text.indexOf('<identity>'));
    }
  });

  it('跨 Bot 交接：两轮都要求交代已实现的部分，避免对方重新确认或重复执行', () => {
    const turnBody = sectionBody(prompt('turn'), 'notes');
    expect(turnBody).toContain('向其他 Bot 发出委派或消息时');
    const taskBody = sectionBody(prompt('task'), 'notes');
    // 任务轮不能委派（任务版 platform_rules 硬约束）：只说结果贴回委派方，不写「发出委派」。
    expect(taskBody).toContain('你的最终回复 / 任务结果会贴回给委派方（其他 Bot）时');
    expect(taskBody).not.toContain('发出委派');
    for (const body of [turnBody, taskBody]) {
      expect(body).toContain('如果对方需要在你已完成的工作基础上继续');
      expect(body).toContain('准确交代自己已经实现的部分');
      expect(body).toContain('改了哪些文件、做了什么、已验证了什么');
      expect(body).toContain('避免对方重新确认或错误地重复执行');
    }
  });

  it('跨 Bot 交接：Bot 间配对会话（bot_direct）两轮都可见，ACP 会话路径不注入', () => {
    const botDirect: Conversation = {
      ...conversation(),
      id: 'conv_pair_1',
      type: 'bot_direct',
      title: null,
      directBotId: null,
      fromBotId: 'bot_a',
      toBotId: 'bot_b',
      pairKey: 'owner:|bot_a:bot_b',
    } as Conversation;
    for (const loop of ['turn', 'task'] as const) {
      const text = buildSystemPrompt({
        loop,
        bot: bot(),
        conversation: botDirect,
        timeZone: 'Asia/Shanghai',
        now: new Date(0),
      });
      expect(sectionBody(text, 'notes')).toContain('准确交代自己已经实现的部分');
    }
    const acp = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation(),
      tools: {
        toolNames: ['send_message'],
        nativeCapabilities: {},
        toolName: (tool: string) => `mcp__kepcup__${tool}`,
      },
    });
    expect(acp).not.toContain('准确交代自己已经实现的部分');
  });
});
