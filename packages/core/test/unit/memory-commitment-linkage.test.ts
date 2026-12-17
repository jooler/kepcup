import { describe, expect, it } from 'vitest';

import { REFLECTION_PROMPT } from '../../src/memory/reflection.js';
import { buildMemoryTools } from '../../src/tools/memory-tools.js';

describe('commitment guidance (reflection vs explicit remember)', () => {
  it('REFLECTION_PROMPT restricts commitment semantics and dueAt, and says reflection creates no schedule', () => {
    expect(REFLECTION_PROMPT).toContain(
      'kind=commitment is only for promises you explicitly made to the user, or future deliverables the user explicitly asked you to track',
    );
    expect(REFLECTION_PROMPT).toContain('never record a one-off immediate request');
    expect(REFLECTION_PROMPT).toContain('an already-completed task');
    expect(REFLECTION_PROMPT).toContain(
      'Commitment dueAt is ISO 8601 and only for a deadline stated explicitly in the conversation',
    );
    expect(REFLECTION_PROMPT).toContain('never invent or default a time');
    expect(REFLECTION_PROMPT).toContain('omit dueAt when no deadline was stated');
    expect(REFLECTION_PROMPT).toContain('do NOT create scheduled tasks');
    expect(REFLECTION_PROMPT).toContain('only an explicit remember tool call creates one');
  });

  it('remember tool explains the one-shot schedule side effect and forbids inventing dueAt', () => {
    const tools = buildMemoryTools({
      identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'turn' },
      memory: {} as never,
    });
    const remember = tools.find((tool) => tool.name === 'remember')!;
    expect(remember.description).toContain('kind=commitment（承诺）且带 due_at');
    expect(remember.description).toContain('在本对话自动创建一条一次性定时任务');
    expect(remember.description).toContain('不要自行编造默认时间');
    const schema = JSON.stringify(remember.parameters);
    expect(schema).toContain('在本对话自动创建一条一次性定时任务');
    expect(schema).toContain('不要自行编造默认时间');
  });
});
