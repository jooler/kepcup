import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTestStack, makeBot, openDirect } from '@kepcup/testkit';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * 委托第二轮机（2027-01-02）：Bot 间配对会话（bot_direct）里由发起方 A 的
 * `message_bot` 消息引出的执行方 B 的审批——B 按自身档位要弹卡时，回看发起方
 * A 的权限档位：A 为完全控制则按同一黑名单口径直接裁决（未命中放行 / 命中拒绝，
 * 都不出卡）；A 非完全控制仍出卡等用户。
 *
 * 方向判定（审查 M1）：只有本轮 run 的触发消息来自对端 A 才认 A 为发起方；
 * B 在配对会话里自行 `start_task`（触发消息不含 A 的消息）不继承 A 的档位。
 */
describe('委托第二轮机：配对会话审批按发起方档位裁决', () => {
  const unsandboxedPayload = {
    command: 'pnpm --filter @kepcup/desktop typecheck 2>&1 | tail -40',
    cwd: tmpdir(),
    reason: 'desktop 包 typecheck：验证改动无类型错误',
  };

  async function setup(options: { aMode?: 'bypass' | 'manual' } = {}) {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-delegator-round-'));
    const stack = await createTestStack({ home });
    const botA = await makeBot(stack.core, '发起方 A');
    const botB = await makeBot(stack.core, '执行方 B');
    const convA = await openDirect(stack.core, botA.id);
    const convB = await openDirect(stack.core, botB.id);
    if (options.aMode === 'bypass') {
      await stack.core.rpc.call('permissions.mode.set', {
        conversationId: convA.id,
        mode: 'bypass',
        acknowledgeRisk: true,
      });
    }
    const domain = stack.core.services.domain!;
    const pair = await domain.conversations.openPair(botA.id, botB.id);
    return { stack, domain, botA, botB, convA, convB, pair };
  }

  async function peerMessageAndRun(
    ctx: Awaited<ReturnType<typeof setup>>,
    run: { loopType?: 'turn' | 'task'; originRunId?: string | null } = {},
  ): Promise<{ messageId: string; identity: RunIdentity }> {
    const message = await ctx.domain.messages.append({
      conversationId: ctx.pair.id,
      senderType: 'bot',
      senderBotId: ctx.botA.id,
      kind: 'text',
      text: '请帮我跑一下 desktop 的 typecheck',
      botChat: true,
    });
    const created = await ctx.domain.runs.create({
      botId: ctx.botB.id,
      conversationId: ctx.pair.id,
      loopType: run.loopType ?? 'turn',
      triggerReason: run.loopType === 'task' ? null : 'bot_chat',
      triggerMessageIds: [message.id],
      ...(run.originRunId !== undefined ? { originRunId: run.originRunId } : {}),
    });
    return {
      messageId: message.id,
      identity: {
        runId: created.id,
        botId: ctx.botB.id,
        conversationId: ctx.pair.id,
        loopType: run.loopType ?? 'turn',
      },
    };
  }

  it('A 完全控制 + B 手动档（A 的 message_bot 触发）：非黑名单的沙箱外执行直接放行不出卡，黑名单仍直接拒绝', async () => {
    // 这一组在 A 的 message_bot 触发的 bot_chat 轮里裁决：方向判定通过，走第二轮机。
    const ctx = await setup({ aMode: 'bypass' });
    try {
      const { identity } = await peerMessageAndRun(ctx);

      const approved = await ctx.domain.approvals.request(
        identity,
        'unsandboxed',
        unsandboxedPayload,
      );
      expect(approved.decision).toBe('approved');
      expect(approved.approval.autoApproved).toBe(true);
      expect(approved.approval.decision).toMatchObject({ via: 'bypass' });

      await expect(
        ctx.domain.approvals.request(identity, 'unsandboxed', {
          command: 'rm -rf /',
          cwd: tmpdir(),
          reason: '毁灭性命令',
        }),
      ).rejects.toMatchObject({ code: 'CATASTROPHIC_COMMAND' });

      // 两张请求都已自动裁决：配对会话 / 双方私聊里都不留待处理卡。
      expect(await ctx.domain.approvals.pendingCount(ctx.pair.id)).toBe(0);
      expect(await ctx.domain.approvals.pendingCount(ctx.convA.id)).toBe(0);
      expect(await ctx.domain.approvals.pendingCount(ctx.convB.id)).toBe(0);
    } finally {
      await ctx.stack.cleanup();
    }
  });

  it('A 完全控制 + B 手动档，按 A 的消息显式派生的任务：同样走第二轮机', async () => {
    const ctx = await setup({ aMode: 'bypass' });
    try {
      const { identity } = await peerMessageAndRun(ctx, { loopType: 'task' });
      const approved = await ctx.domain.approvals.request(
        identity,
        'unsandboxed',
        unsandboxedPayload,
      );
      expect(approved.decision).toBe('approved');
      expect(approved.approval.decision).toMatchObject({ via: 'bypass' });
    } finally {
      await ctx.stack.cleanup();
    }
  });

  it('M1：B 在配对会话里自行 start_task 产生的任务不继承 A 的完全控制档', async () => {
    const ctx = await setup({ aMode: 'bypass' });
    try {
      // 先有 A 的一条 message_bot 触发 B 的 bot_chat 轮。
      const { identity: chatIdentity } = await peerMessageAndRun(ctx);
      // B 在该轮里自行 start_task（未引用 A 的消息作 source）：任务 run 无触发消息。
      const taskRun = await ctx.domain.runs.create({
        botId: ctx.botB.id,
        conversationId: ctx.pair.id,
        loopType: 'task',
        triggerReason: null,
        triggerMessageIds: [],
        originRunId: chatIdentity.runId,
      });
      const taskIdentity: RunIdentity = {
        runId: taskRun.id,
        botId: ctx.botB.id,
        conversationId: ctx.pair.id,
        loopType: 'task',
      };
      const pending = ctx.domain.approvals.request(taskIdentity, 'unsandboxed', unsandboxedPayload);
      // 不是对端触发 → 不走第二轮机，按 B 自己的手动档在 B 的私聊建卡等用户。
      await vi.waitFor(async () => {
        expect(await ctx.domain.approvals.pendingCount(ctx.convB.id)).toBeGreaterThan(0);
      });
      expect(await ctx.domain.approvals.pendingCount(ctx.convA.id)).toBe(0);
      const id =
        (await ctx.domain.approvals.list(ctx.convB.id)).find(
          (approval) => approval.status === 'pending',
        )?.id ?? '';
      await ctx.domain.approvals.decide(id, false);
      await expect(pending).resolves.toMatchObject({ decision: 'denied' });
    } finally {
      await ctx.stack.cleanup();
    }
  });

  it('A 非完全控制（手动档）：B 的沙箱外请求仍按原流程建卡等用户', async () => {
    const ctx = await setup({ aMode: 'manual' });
    try {
      const { identity } = await peerMessageAndRun(ctx);
      const pending = ctx.domain.approvals.request(identity, 'unsandboxed', unsandboxedPayload);
      // D157 §3.7：无委派归属的 Bot 间审批卡落执行方 B 自己的私聊（不出现在配对会话里）。
      await vi.waitFor(async () => {
        expect(await ctx.domain.approvals.pendingCount(ctx.convB.id)).toBeGreaterThan(0);
      });
      expect(await ctx.domain.approvals.pendingCount(ctx.pair.id)).toBe(0);
      const id =
        (await ctx.domain.approvals.list(ctx.convB.id)).find(
          (approval) => approval.status === 'pending',
        )?.id ?? '';
      await ctx.domain.approvals.decide(id, false);
      await expect(pending).resolves.toMatchObject({ decision: 'denied' });
    } finally {
      await ctx.stack.cleanup();
    }
  });
});
