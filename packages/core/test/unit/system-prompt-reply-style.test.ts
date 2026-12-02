import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import { buildSystemPrompt } from '../../src/agent/context/system-prompt.js';

/**
 * 用户 2026-12-02 的回复口径（所有 Bot 通用）：任务 / 改动做完后默认只回一句
 * 结果结论，细节等追问；push、发布等对外动作不主动询问。对话轮与任务轮共用
 * 同一组条款；present 的 report 卡只留给确实需要长内容的场合。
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

function prompt(overrides: Record<string, unknown> = {}): string {
  return buildSystemPrompt({
    loop: 'turn',
    bot: bot(),
    conversation: conversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
    ...overrides,
  });
}

describe('buildSystemPrompt 回复口径', () => {
  it('对话轮：任务 / 改动完成后默认只给一句结论，并给出用户的原例', () => {
    const text = prompt();
    expect(text).toContain('默认只给一句结果结论');
    expect(text).toContain('完成，圆角已改为 4px');
    expect(text).toContain('不罗列改动文件、自检项、验证证据、设计取舍或下一步建议');
  });

  it('对话轮：push 等对外动作不主动询问或提醒', () => {
    const text = prompt();
    expect(text).toContain('不要主动询问或提醒（如「要不要 push」）');
    expect(text).toContain('只在用户单独提出时执行');
  });

  it('任务轮：同一组结论与 push 口径，任务结果默认一句结论', () => {
    const text = prompt({ loop: 'task' });
    expect(text).toContain('默认只给一句结果结论');
    expect(text).toContain('只在用户单独提出时执行');
    expect(text).toContain('只有失败 / 未完成、有风险或需要用户决定、补充信息时');
  });

  it('任务轮：验证结果也压成一句，不再要求罗列验证命令与结果', () => {
    const text = prompt({ loop: 'task' });
    expect(text).toContain('最终结果用一句话说明验证是否通过');
    expect(text).toContain('失败或确实无法验证时写清命令、原因与风险');
    expect(text).not.toContain('并在最终结果里写明验证命令与结果');
    // 日常成功汇报优先一句结论，report 卡只留给确实需要长文的场合。
    expect(text).toContain('日常成功结果按结论规则压成一句');
    expect(text).not.toContain('结果文字超过约 200 字就先用 present');
  });

  it('对话轮的派单质量条款不再要求任务结果罗列改动文件与证据', () => {
    const text = prompt();
    expect(text).toContain('任务结果成功时按一句结论压短');
    expect(text).toContain('失败 / 有风险时才写清原因、关键证据与剩余风险与未做项');
    expect(text).not.toContain('任务结果按「改了哪些文件 / 为什么、结论与证据、剩余风险与未做项」');
  });

  it('present 的 report 卡保留给确实需要长内容的场合，旧「高度总结」措辞已移除', () => {
    const text = prompt();
    expect(text).toContain('失败分析、多方案对比');
    expect(text).toContain('日常成功汇报按结论规则压成一句');
    expect(text).not.toContain('高度总结执行结果');
    expect(text).not.toContain('超过约 200 字的汇报');
  });

  it('语音模式也遵守不主动询问 push', () => {
    const text = prompt({ voiceMode: true });
    expect(text).toContain('push、发布、部署等对外动作不要主动询问或提醒');
  });
});
