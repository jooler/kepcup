import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Approval } from '@kepcup/shared';
import { approvalSourceNamesOf } from './approval-source';

const pairSource: NonNullable<Approval['sourceConversation']> = {
  conversationId: 'conv_pair',
  participants: [
    { botId: 'bot_a', name: '小甲' },
    { botId: 'bot_b', name: '小乙' },
  ],
};

function approval(patch: Partial<Approval> = {}): Approval {
  return {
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
    ...patch,
  };
}

describe('approvalSourceNamesOf', () => {
  it('uses the projected participant names when present', () => {
    expect(approvalSourceNamesOf(approval({ sourceConversation: pairSource }))).toEqual({
      first: '小甲',
      second: '小乙',
      conversationId: 'conv_pair',
    });
  });

  it('falls back to the lookup, then to the bot id, when names are missing', () => {
    const noNames = {
      conversationId: 'conv_pair',
      participants: [{ botId: 'bot_a' }, { botId: 'bot_b', name: '  ' }],
    };
    expect(
      approvalSourceNamesOf(approval({ sourceConversation: noNames }), (id) =>
        id === 'bot_a' ? '联系人甲' : undefined,
      ),
    ).toEqual({ first: '联系人甲', second: 'bot_b', conversationId: 'conv_pair' });
  });

  it('returns null for plain approvals or malformed legacy data', () => {
    expect(approvalSourceNamesOf(approval())).toBeNull();
    expect(
      approvalSourceNamesOf(
        approval({
          sourceConversation: { conversationId: 'conv_pair', participants: [{ botId: 'bot_a' }] },
        }),
      ),
    ).toBeNull();
  });
});

describe('ApprovalCard source label wiring', () => {
  const card = readFileSync(new URL('./ApprovalCard.svelte', import.meta.url), 'utf8');

  it('renders the source conversation line only when the approval carries one', () => {
    expect(card).toContain("import { approvalSourceNamesOf } from './approval-source'");
    expect(card).toContain(
      "t('approvals.sourceConversation', { a: source.first, b: source.second })",
    );
    expect(card).toMatch(
      /\{#if sourceConversationLabel !== null\}[\s\S]*?data-testid="approval-source-conversation"[\s\S]*?\{sourceConversationLabel\}[\s\S]*?\{\/if\}/,
    );
    expect(card).toContain('title={sourceConversationLabel}');
    expect(card).toContain('min-w-0 truncate');
  });
});
