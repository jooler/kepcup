import { describe, expect, it } from 'vitest';
import { createTestStack, makeBot } from '@kepcup/testkit';
import { untrustedBlock } from '../../src/infra/data-boundary.js';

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
});
