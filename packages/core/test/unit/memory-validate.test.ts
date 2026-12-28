import { describe, expect, it } from 'vitest';

import {
  checkMemoryCandidate,
  checkProfileCandidate,
  type EvidenceMessage,
  type WriteCheckContext,
} from '../../src/memory/validate.js';

/** Evidence fixture: one user message + one bot message in conv A. */
const USER_MSG = 'msg_user_1';
const BOT_MSG = 'msg_bot_1';
const COLLAB_BOT_MSG = 'msg_collab_bot_1';

function makeContext(
  messages: Record<string, EvidenceMessage>,
  botConversations: string[] = ['conv_a'],
): WriteCheckContext {
  return {
    getMessage: async (id) => messages[id] ?? null,
    botConversationIds: async () => new Set(botConversations),
  };
}

const baseCtx = makeContext({
  [USER_MSG]: { id: USER_MSG, conversationId: 'conv_a', senderType: 'user', status: 'normal' },
  [BOT_MSG]: { id: BOT_MSG, conversationId: 'conv_a', senderType: 'bot', status: 'normal' },
  [COLLAB_BOT_MSG]: {
    id: COLLAB_BOT_MSG,
    conversationId: 'conv_a',
    senderType: 'bot',
    status: 'normal',
    collaborationBot: true,
  },
});

function memoryCandidate(overrides: Partial<Parameters<typeof checkMemoryCandidate>[0]> = {}) {
  return {
    kind: 'episode' as const,
    content: '用户上周和我一起修复了一个构建故障',
    source: 'inferred' as const,
    evidenceMessageIds: [USER_MSG],
    confidence: 0.9,
    sensitivity: 'normal' as const,
    ...overrides,
  };
}

function profileCandidate(overrides: Partial<Parameters<typeof checkProfileCandidate>[0]> = {}) {
  return {
    content: '用户是后端工程师，偏好 Go',
    source: 'explicit' as const,
    evidenceMessageIds: [USER_MSG],
    confidence: 0.95,
    sensitivity: 'normal' as const,
    ...overrides,
  };
}

describe('write validation (P07 写入校验，每条规则正反例)', () => {
  it('accepts a well-formed memory candidate', async () => {
    expect(await checkMemoryCandidate(memoryCandidate(), 'bot_1', baseCtx)).toEqual({
      verdict: 'write',
      reason: '',
    });
  });

  it('rule 1: evidence must exist, not be recalled and belong to the bot', async () => {
    const missing = makeContext({});
    expect((await checkMemoryCandidate(memoryCandidate(), 'bot_1', missing)).verdict).toBe('drop');

    const recalled = makeContext({
      [USER_MSG]: {
        id: USER_MSG,
        conversationId: 'conv_a',
        senderType: 'user',
        status: 'recalled',
      },
    });
    expect((await checkMemoryCandidate(memoryCandidate(), 'bot_1', recalled)).verdict).toBe('drop');

    const otherConversation = makeContext(
      {
        [USER_MSG]: {
          id: USER_MSG,
          conversationId: 'conv_other',
          senderType: 'user',
          status: 'normal',
        },
      },
      ['conv_a'],
    );
    const result = await checkMemoryCandidate(memoryCandidate(), 'bot_1', otherConversation);
    expect(result.verdict).toBe('drop');
    expect(result.reason).toContain("outside this bot's conversations");
  });

  it('rule 2: fact/preference require a user message in evidence', async () => {
    expect(
      (await checkMemoryCandidate(memoryCandidate({ kind: 'fact' }), 'bot_1', baseCtx)).verdict,
    ).toBe('write');
    expect(
      (
        await checkMemoryCandidate(
          memoryCandidate({ kind: 'fact', evidenceMessageIds: [BOT_MSG] }),
          'bot_1',
          baseCtx,
        )
      ).verdict,
    ).toBe('drop');
    expect(
      (
        await checkMemoryCandidate(
          memoryCandidate({ kind: 'preference', evidenceMessageIds: [BOT_MSG] }),
          'bot_1',
          baseCtx,
        )
      ).verdict,
    ).toBe('drop');
    // Other kinds may rest on bot messages alone (lessons, self notes).
    expect(
      (
        await checkMemoryCandidate(
          memoryCandidate({ kind: 'lesson', evidenceMessageIds: [BOT_MSG] }),
          'bot_1',
          baseCtx,
        )
      ).verdict,
    ).toBe('write');
  });

  it('rule 1b: untrusted / 远端 Bot / 非文本 Bot / 代发转述证据对所有 kind 统一丢弃', async () => {
    const UNTRUSTED_MSG = 'msg_untrusted';
    const NON_TEXT_MSG = 'msg_non_text_bot';
    const REMOTE_MSG = 'msg_remote_bot';
    const PROXIED_MSG = 'msg_proxied';
    const ctx = makeContext({
      [UNTRUSTED_MSG]: {
        id: UNTRUSTED_MSG,
        conversationId: 'conv_a',
        senderType: 'user',
        status: 'normal',
        untrusted: true,
      },
      [NON_TEXT_MSG]: {
        id: NON_TEXT_MSG,
        conversationId: 'conv_a',
        senderType: 'bot',
        status: 'normal',
        nonTextBot: true,
      },
      [REMOTE_MSG]: {
        id: REMOTE_MSG,
        conversationId: 'conv_a',
        senderType: 'bot',
        status: 'normal',
        remoteBot: true,
      },
      [PROXIED_MSG]: {
        id: PROXIED_MSG,
        conversationId: 'conv_a',
        senderType: 'bot',
        status: 'normal',
        proxied: true,
      },
    });
    const allKinds = [
      'fact',
      'preference',
      'commitment',
      'feedback',
      'episode',
      'lesson',
      'self_note',
    ] as const;
    for (const kind of allKinds) {
      const untrusted = await checkMemoryCandidate(
        memoryCandidate({ kind, evidenceMessageIds: [UNTRUSTED_MSG] }),
        'bot_1',
        ctx,
      );
      expect(untrusted.verdict).toBe('drop');
      expect(untrusted.reason).toContain('untrusted');
    }
    for (const kind of ['lesson', 'self_note', 'commitment', 'episode', 'feedback'] as const) {
      for (const id of [NON_TEXT_MSG, REMOTE_MSG, PROXIED_MSG]) {
        const result = await checkMemoryCandidate(
          memoryCandidate({ kind, evidenceMessageIds: [id] }),
          'bot_1',
          ctx,
        );
        expect(result.verdict).toBe('drop');
      }
    }
    // 画像提案同样拒绝 untrusted 证据（含用户消息）。
    const profile = await checkProfileCandidate(
      profileCandidate({ evidenceMessageIds: [UNTRUSTED_MSG] }),
      'bot_1',
      ctx,
    );
    expect(profile.verdict).toBe('drop');
  });

  it('rule 2b: fact/preference may rest on a collaborating bot message; unmarked/untrusted bot messages still drop', async () => {
    for (const kind of ['fact', 'preference'] as const) {
      const collab = await checkMemoryCandidate(
        memoryCandidate({ kind, evidenceMessageIds: [COLLAB_BOT_MSG] }),
        'bot_1',
        baseCtx,
      );
      expect(collab.verdict).toBe('write');
      // Bot messages without the collaboration marker (remote / <untrusted> / proxied)
      // never satisfy the evidence rule.
      const plainBot = await checkMemoryCandidate(
        memoryCandidate({ kind, evidenceMessageIds: [BOT_MSG] }),
        'bot_1',
        baseCtx,
      );
      expect(plainBot.verdict).toBe('drop');
    }
    // Profile proposals still require real user evidence — collaboration never reaches the profile.
    const profile = await checkProfileCandidate(
      profileCandidate({ evidenceMessageIds: [COLLAB_BOT_MSG] }),
      'bot_1',
      baseCtx,
    );
    expect(profile.verdict).toBe('drop');
    expect(profile.reason).toContain('user message');
  });

  it('rule 3: sensitive proposals downgrade to bot-private memory', async () => {
    expect(
      (
        await checkProfileCandidate(
          profileCandidate({ sensitivity: 'sensitive' }),
          'bot_1',
          baseCtx,
        )
      ).verdict,
    ).toBe('private-only');
    expect((await checkProfileCandidate(profileCandidate(), 'bot_1', baseCtx)).verdict).toBe(
      'write',
    );
  });

  it('rule 3b: every profile proposal requires user evidence — from other bots it is dropped', async () => {
    const result = await checkProfileCandidate(
      profileCandidate({ evidenceMessageIds: [BOT_MSG] }),
      'bot_1',
      baseCtx,
    );
    expect(result.verdict).toBe('drop');
    expect(result.reason).toContain('user message');
  });

  it('rule 4: credential-shaped content is dropped for memories and proposals', async () => {
    const result = await checkMemoryCandidate(
      memoryCandidate({ content: '用户的密码是abc123456' }),
      'bot_1',
      baseCtx,
    );
    expect(result.verdict).toBe('drop');
    expect(
      (
        await checkProfileCandidate(
          profileCandidate({ content: 'key: sk-abcdefghij1234567890' }),
          'bot_1',
          baseCtx,
        )
      ).verdict,
    ).toBe('drop');
  });

  it('rule 5: low-confidence inferred items are dropped', async () => {
    expect(
      (await checkMemoryCandidate(memoryCandidate({ confidence: 0.4 }), 'bot_1', baseCtx)).verdict,
    ).toBe('drop');
    // Explicit items are never dropped for confidence.
    expect(
      (
        await checkMemoryCandidate(
          memoryCandidate({ confidence: 0.2, source: 'explicit' }),
          'bot_1',
          baseCtx,
        )
      ).verdict,
    ).toBe('write');
    expect(
      (
        await checkProfileCandidate(
          profileCandidate({ confidence: 0.4, source: 'inferred' }),
          'bot_1',
          baseCtx,
        )
      ).verdict,
    ).toBe('drop');
  });
});
