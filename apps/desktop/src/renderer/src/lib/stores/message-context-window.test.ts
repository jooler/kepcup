import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@kepcup/shared';
import { loadMessageContextWindow } from './message-context-window';

function message(seq: number, id = `m_${seq}`): Message {
  return {
    id,
    conversationId: 'conv_1',
    seq,
    senderType: 'user',
    senderBotId: null,
    kind: 'text',
    content: { text: `text ${seq}` },
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: seq,
    attachments: [],
    ownerBotId: null,
    taskId: null,
  } as Message;
}

describe('loadMessageContextWindow', () => {
  it('fetches the page ending at the target plus the page after it and merges by seq', async () => {
    const beforePage = [message(8), message(9), message(10)];
    const afterPage = [message(11), message(12)];
    const call = vi.fn(async (method: string, input?: unknown) => {
      expect(method).toBe('messages.list');
      const params = input as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq === 11) {
        expect(params.limit).toBe(3);
        return { messages: beforePage };
      }
      if (params.afterSeq === 10) {
        expect(params.limit).toBe(2);
        return { messages: afterPage };
      }
      throw new Error('unexpected params');
    });

    const loaded = await loadMessageContextWindow(call, 'conv_1', 'm_10', 10, {
      before: 3,
      after: 2,
    });
    expect(loaded.messages.map((item) => item.seq)).toEqual([8, 9, 10, 11, 12]);
    expect(loaded.containsTarget).toBe(true);
    // Both pages reached their limits, so more messages may exist on either side.
    expect(loaded.hasEarlier).toBe(true);
    expect(loaded.hasLater).toBe(true);
  });

  it('marks boundaries false when a page is short and reports a missing target', async () => {
    const call = vi.fn(async (_method: string, input?: unknown) => {
      const params = input as { beforeSeq?: number; afterSeq?: number };
      if (params.beforeSeq !== undefined) {
        return { messages: [message(2), message(3)] };
      }
      if (params.afterSeq !== undefined) {
        return { messages: [message(4)] };
      }
      return { messages: [] };
    });
    const loaded = await loadMessageContextWindow(call, 'conv_1', 'm_3', 3, {
      before: 30,
      after: 60,
    });
    expect(loaded.messages.map((item) => item.seq)).toEqual([2, 3, 4]);
    expect(loaded.hasEarlier).toBe(false);
    expect(loaded.hasLater).toBe(false);
    expect(loaded.containsTarget).toBe(true);

    const missing = await loadMessageContextWindow(call, 'conv_1', 'm_999', 999, {
      before: 30,
      after: 60,
    });
    expect(missing.messages.map((item) => item.seq)).toEqual([2, 3, 4]);
    expect(missing.containsTarget).toBe(false);
  });
});
