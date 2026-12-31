import { describe, expect, it } from 'vitest';
import { approvalSchema, approvalSourceConversationSchema } from '../../src/index.js';

const base = {
  id: 'apv_1',
  kind: 'access',
  botId: 'bot_b',
  conversationId: 'conv_a',
  runId: 'run_1',
  payload: { path: '/tmp/x', access: 'read' },
  status: 'pending',
  decision: null,
  autoApproved: false,
  messageId: null,
  createdAt: 1,
  decidedAt: null,
};

describe('approval sourceConversation schema', () => {
  it('old approvals without a source conversation still parse', () => {
    const parsed = approvalSchema.parse(base);
    expect(parsed.sourceConversation).toBeUndefined();
    expect(approvalSchema.parse({ ...base, visibleConversationIds: ['conv_b'] })).toMatchObject({
      visibleConversationIds: ['conv_b'],
    });
  });

  it('round-trips the optional Bot↔Bot source conversation (ids + names)', () => {
    const sourceConversation = {
      conversationId: 'conv_pair',
      participants: [{ botId: 'bot_a', name: '甲' }, { botId: 'bot_b' }],
    };
    const parsed = approvalSchema.parse({ ...base, sourceConversation });
    expect(parsed.sourceConversation).toEqual(sourceConversation);
    expect(
      JSON.parse(JSON.stringify(approvalSchema.parse({ ...base, sourceConversation }))),
    ).toEqual({ ...base, sourceConversation });
  });

  it('rejects malformed source conversations (missing conversation id or fewer than two participants)', () => {
    expect(approvalSourceConversationSchema.safeParse({ participants: [] }).success).toBe(false);
    expect(
      approvalSourceConversationSchema.safeParse({
        conversationId: 'conv_pair',
        participants: [{ botId: 'bot_a', name: '甲' }],
      }).success,
    ).toBe(false);
    expect(
      approvalSourceConversationSchema.safeParse({
        conversationId: 'conv_pair',
        participants: [{ botId: 'bot_a' }, { botId: 'bot_b' }],
      }).success,
    ).toBe(true);
  });
});
