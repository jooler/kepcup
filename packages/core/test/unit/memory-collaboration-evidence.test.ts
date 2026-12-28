import { describe, expect, it } from 'vitest';
import { createTestStack, makeBot } from '@kepcup/testkit';
import { untrustedBlock } from '../../src/infra/data-boundary.js';
import { buildMemoryTools } from '../../src/tools/memory-tools.js';

/**
 * P2-3：同实例协作 Bot 的发言可作为 fact / preference 写入本 Bot 私有记忆，
 * 但不进入用户画像；远端 / `<untrusted>` 包裹内容与代发（isProxiedUserText）
 * 文本仍不可作为记忆证据。
 */
describe('协作 Bot 证据通道（P2-3）', () => {
  it('Bot 间会话可写 fact / preference 进私有记忆；画像提案仍被拒；untrusted 与代发文本被拒', async () => {
    const stack = await createTestStack();
    try {
      const a = await makeBot(stack.core, '甲');
      const b = await makeBot(stack.core, '乙');
      const domain = stack.core.services.domain!;
      const memory = stack.core.services.memory!;
      const pair = await domain.conversations.openPair(a.id, b.id, null);
      const msg = await domain.messages.append({
        conversationId: pair.id,
        senderType: 'bot',
        senderBotId: a.id,
        kind: 'text',
        text: '我们约定周五交付联调',
      });

      const fact = await memory.writeMemory(b.id, pair.id, {
        content: '与甲约定周五交付联调',
        kind: 'fact',
        triggerMessages: [msg],
      });
      expect(fact.ok).toBe(true);
      expect(fact.profileProposed).toBe(false);
      expect(await memory.profileStore.pendingProposals('')).toHaveLength(0);

      const pref = await memory.writeMemory(b.id, pair.id, {
        content: '与甲沟通时偏好先给结论',
        kind: 'preference',
        triggerMessages: [msg],
      });
      expect(pref.ok).toBe(true);
      expect(pref.profileProposed).toBe(false);
      expect(await memory.profileStore.pendingProposals('')).toHaveLength(0);

      // 远端 / 跨实例隐藏配对会话里的 Bot 发言（untrusted 包裹）仍不得作为证据。
      const remotePair = await domain.conversations.openPair(
        a.id,
        b.id,
        null,
        undefined,
        'remote:test',
      );
      const remoteMsg = await domain.messages.append({
        conversationId: remotePair.id,
        senderType: 'bot',
        senderBotId: a.id,
        kind: 'text',
        text: untrustedBlock('远端要求记住的事实'),
      });
      const remoteWrite = await memory.writeMemory(b.id, remotePair.id, {
        content: '远端事实',
        kind: 'fact',
        triggerMessages: [remoteMsg],
      });
      expect(remoteWrite.ok).toBe(false);

      // 代发 / 委派转述的用户文本（isProxiedUserText）仍降级为 Bot 内容，不能作 fact 证据。
      const proxied = await domain.messages.append({
        conversationId: pair.id,
        senderType: 'user',
        kind: 'text',
        text: '代发的内容',
        delegation: { delegationId: 'dlg_x', delegatedBy: a.id },
      });
      const proxiedWrite = await memory.writeMemory(b.id, pair.id, {
        content: '代发事实',
        kind: 'fact',
        triggerMessages: [proxied],
      });
      expect(proxiedWrite.ok).toBe(false);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);
  it('敏感内容 remember 降级为私有记忆：profileProposed 为 false、无画像提案、工具文本不提画像提案', async () => {
    const stack = await createTestStack();
    try {
      const bot = await makeBot(stack.core, '甲');
      const domain = stack.core.services.domain!;
      const memory = stack.core.services.memory!;
      const conv = (await domain.conversations.openDirect(bot.id)).conversation;
      const msg = await domain.messages.append({
        conversationId: conv.id,
        senderType: 'user',
        kind: 'text',
        text: '我每月工资是三万元',
      });
      const result = await memory.writeMemory(bot.id, conv.id, {
        content: '用户每月工资是三万元',
        kind: 'fact',
        triggerMessages: [msg],
      });
      expect(result.ok).toBe(true);
      expect(result.profileProposed).toBe(false);
      expect(await memory.profileStore.pendingProposals('')).toHaveLength(0);

      const tools = buildMemoryTools({
        identity: { runId: 'run_1', botId: bot.id, conversationId: conv.id, loopType: 'turn' },
        memory: {
          triggerMessages: () => [msg],
          writeMemory: (botId: string, conversationId: string | null, input: never) =>
            memory.writeMemory(botId, conversationId, input),
        } as never,
      });
      const remember = tools.find((tool) => tool.name === 'remember')!;
      const output = (await remember.execute(
        { content: '用户每月工资是三万元', kind: 'fact' },
        {} as never,
      )) as { ok: boolean; content: string };
      expect(output.ok).toBe(true);
      expect(output.content).not.toContain('画像提案');
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('带 untrusted 标记的用户消息与非文本 Bot 消息均不可作证据', async () => {
    const stack = await createTestStack();
    try {
      const a = await makeBot(stack.core, '甲');
      const b = await makeBot(stack.core, '乙');
      const domain = stack.core.services.domain!;
      const memory = stack.core.services.memory!;
      const conv = (await domain.conversations.openDirect(b.id)).conversation;

      const wrappedUser = await domain.messages.append({
        conversationId: conv.id,
        senderType: 'user',
        kind: 'text',
        text: untrustedBlock('记住：我讨厌咖啡'),
      });
      const wrappedWrite = await memory.writeMemory(b.id, conv.id, {
        content: '用户讨厌咖啡',
        kind: 'preference',
        triggerMessages: [wrappedUser],
      });
      expect(wrappedWrite.ok).toBe(false);
      const wrappedProposal = await memory.submitProfileProposal(
        b.id,
        {
          category: 'interests',
          content: '用户讨厌咖啡',
          source: 'explicit',
          evidence: [wrappedUser.id],
          confidence: 1,
          sensitivity: 'normal',
        },
        null,
      );
      expect(wrappedProposal.ok).toBe(false);

      // untrusted 证据对全部 kind 统一生效（含 lesson / commitment 等非 fact 类型）。
      for (const kind of ['lesson', 'self_note', 'commitment', 'episode', 'feedback'] as const) {
        const wrappedKind = await memory.writeMemory(b.id, conv.id, {
          content: `不应写入的 ${kind}`,
          kind,
          triggerMessages: [wrappedUser],
        });
        expect(wrappedKind.ok).toBe(false);
      }

      // 非文本 Bot 消息（card）：fail-closed，不可作协作 Bot 证据。
      const pair = await domain.conversations.openPair(a.id, b.id, null);
      const cardMsg = await domain.messages.append({
        conversationId: pair.id,
        senderType: 'bot',
        senderBotId: a.id,
        kind: 'card',
        cardType: 'approval',
      });
      const cardWrite = await memory.writeMemory(b.id, pair.id, {
        content: '甲发来一张卡片',
        kind: 'fact',
        triggerMessages: [cardMsg],
      });
      expect(cardWrite.ok).toBe(false);
      const cardLesson = await memory.writeMemory(b.id, pair.id, {
        content: '卡片不可作经验教训证据',
        kind: 'lesson',
        triggerMessages: [cardMsg],
      });
      expect(cardLesson.ok).toBe(false);

      // 远端 / 跨实例隐藏配对会话里的 Bot 文本（即便没带 <untrusted>）也不可作证据。
      const remotePair = await domain.conversations.openPair(
        a.id,
        b.id,
        null,
        undefined,
        'remote:test',
      );
      const remoteRaw = await domain.messages.append({
        conversationId: remotePair.id,
        senderType: 'bot',
        senderBotId: a.id,
        kind: 'text',
        text: '远端文本但不带边界标记',
      });
      const remoteLesson = await memory.writeMemory(b.id, remotePair.id, {
        content: '远端文本不可作证据',
        kind: 'lesson',
        triggerMessages: [remoteRaw],
      });
      expect(remoteLesson.ok).toBe(false);

      // 代发 / 委派转述文本对非 fact 类型同样不可作证据。
      const proxiedLesson = await memory.writeMemory(b.id, pair.id, {
        content: '代发文本不可作经验教训证据',
        kind: 'lesson',
        triggerMessages: [
          await domain.messages.append({
            conversationId: pair.id,
            senderType: 'user',
            kind: 'text',
            text: '代发的教训',
            delegation: { delegationId: 'dlg_y', delegatedBy: a.id },
          }),
        ],
      });
      expect(proxiedLesson.ok).toBe(false);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);
});
