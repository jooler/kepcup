import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildAgentSessionPrompt,
  buildSystemPrompt,
} from '../../src/agent/context/system-prompt.js';
import { CREATE_SKILL_TOOL_DESCRIPTION } from '../../src/tools/index.js';
import { REFLECTION_PROMPT } from '../../src/memory/reflection.js';

/**
 * 技能创建判定标准（用户 2026-12-02：自建技能过于细节，具体到「某个功能怎么改代码」，
 * 不该沉淀成技能）。同一口径落在三处：
 * - 系统提示词 `<skill_criteria>`（对话轮 / 任务轮同一份，紧随 `<notes>`，ACP 不注入）
 * - `create_skill` 的工具描述（带「不该建」反例边界）
 * - 反思 loop 的 `skillSuggestion` 提示（一次性任务 / 单次改动的具体做法不构成建议）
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

function prompt(loop: 'turn' | 'task'): string {
  return buildSystemPrompt({
    loop,
    bot: bot(),
    conversation: conversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
  });
}

function sectionBody(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  const end = text.indexOf(`</${tag}>`);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start + tag.length + 2, end);
}

describe('<skill_criteria>', () => {
  it('两轮都注入，且段只出现一次（另一处提到标签的是 <self_management> 的指引）', () => {
    for (const loop of ['turn', 'task'] as const) {
      expect(prompt(loop).match(/<\/skill_criteria>/g)?.length).toBe(1);
    }
  });

  it('给出「该建」：同类任务 ≥2 次独立成功 / 用户明确要求固化流程，先补充现有技能', () => {
    const body = sectionBody(prompt('turn'), 'skill_criteria');
    expect(body).toContain('同一类任务已独立成功 ≥2 次');
    expect(body).toContain('用户明确要求固化流程');
    expect(body).toContain('<skills>');
    expect(body).toContain('能覆盖就补充它，不新建');
  });

  it('给出「不该建」：一次性任务、单次改动的具体做法、已有文档 / 技能覆盖的流程', () => {
    const body = sectionBody(prompt('task'), 'skill_criteria');
    expect(body).toContain('不该建');
    expect(body).toContain('一次性任务');
    expect(body).toContain('单次功能改动的具体做法');
    expect(body).toContain('仓库文档 / 提交信息');
    expect(body).toContain('AGENTS.md');
    expect(body).toContain('记忆 / Wiki');
  });

  it('要求 description 写清「做什么 + 何时使用」', () => {
    const body = sectionBody(prompt('turn'), 'skill_criteria');
    expect(body).toContain('description');
    expect(body).toContain('做什么 + 何时使用');
    expect(body).toContain('第三人称');
  });

  it('位置：在 </notes> 之后、<identity> 之前，不产生三连换行', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop);
      expect(text.indexOf('<skill_criteria>')).toBeGreaterThan(text.indexOf('</notes>'));
      expect(text.indexOf('<skill_criteria>')).toBeLessThan(text.indexOf('<identity>'));
      expect(text.includes('\n\n\n')).toBe(false);
    }
  });

  it('ACP 外部智能体路径不注入 <skill_criteria>', () => {
    const text = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation(),
      tools: {
        toolNames: ['send_message'],
        nativeCapabilities: {},
        toolName: (tool: string) => `mcp__kepcup__${tool}`,
      },
    });
    expect(text).not.toContain('<skill_criteria>');
  });
});

describe('create_skill 工具描述', () => {
  it('保留触发条件，并写明「不该建」的反例边界', () => {
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('用户明确要求固化流程');
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('同一类任务已独立成功多次');
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('一次性任务');
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('单次功能改动的具体做法');
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('不建技能');
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('能补充现有技能就不新建');
    // 生成 loop 的既有承诺不变。
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('失败时保留草稿不打扰用户');
    expect(CREATE_SKILL_TOOL_DESCRIPTION).toContain('不会在对话里播报');
  });
});

describe('反思 loop 的 skillSuggestion 提示', () => {
  it('保留 ≥2 次独立成功的门槛', () => {
    expect(REFLECTION_PROMPT).toContain('at least 2 separate times');
    expect(REFLECTION_PROMPT).toContain('DISTINCT runs');
  });

  it('一次性任务与单次改动的具体做法不构成建议', () => {
    expect(REFLECTION_PROMPT).toContain('not a reusable procedure');
    expect(REFLECTION_PROMPT).toContain('one-off task');
    expect(REFLECTION_PROMPT).toContain('single code change');
    expect(REFLECTION_PROMPT).toContain('repo docs / commit');
  });

  it('用户明确要求固化流程仍走 create_skill', () => {
    expect(REFLECTION_PROMPT).toContain("create_skill's path");
  });
});
