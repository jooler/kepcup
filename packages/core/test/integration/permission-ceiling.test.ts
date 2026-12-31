import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestStack, makeBot, openDirect, type TestStack } from '@kepcup/testkit';

/**
 * 62.11 C14（CoreServicesOptions.permissionCeiling）：授权级别超宿主上限拒绝设置
 * （PERMISSION_CEILING）、上限内的照常；都不传 = 现状（bypass 可设置）。
 * （全局无人值守模式已移除，其效果等价于把会话设为完全控制。）
 */

describe('62.11 C14 授权级别上限', () => {
  let stack: TestStack;
  let conversationId: string;

  beforeAll(async () => {
    stack = await createTestStack({ permissionCeiling: 'auto' });
    const bot = await makeBot(stack.core, '上限甲');
    conversationId = (await openDirect(stack.core, bot.id)).id;
  });

  afterAll(async () => {
    await stack.cleanup();
  });

  it('set bypass 超上限抛 PERMISSION_CEILING', async () => {
    await expect(
      stack.core.rpc.call('permissions.mode.set', {
        conversationId,
        mode: 'bypass',
        acknowledgeRisk: true,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CEILING' });
  });

  it('set auto 在上限内照常生效（可再降回 manual）', async () => {
    const raised = (await stack.core.rpc.call('permissions.mode.set', {
      conversationId,
      mode: 'auto',
      acknowledgeRisk: true,
    })) as { mode: string };
    expect(raised.mode).toBe('auto');
    const cleared = (await stack.core.rpc.call('permissions.mode.set', {
      conversationId,
      mode: 'manual',
    })) as { mode: string };
    expect(cleared.mode).toBe('manual');
  });

  it('set manual（降级 / 清除）不受上限约束', async () => {
    const result = (await stack.core.rpc.call('permissions.mode.set', {
      conversationId,
      mode: 'manual',
    })) as { mode: string };
    expect(result.mode).toBe('manual');
  });
});

describe('62.11 C14 都不传 = 现状', () => {
  let stack: TestStack;
  let conversationId: string;

  beforeAll(async () => {
    stack = await createTestStack();
    const bot = await makeBot(stack.core, '无上限丙');
    conversationId = (await openDirect(stack.core, bot.id)).id;
  });

  afterAll(async () => {
    await stack.cleanup();
  });

  it('bypass 可设置（无上限）', async () => {
    const raised = (await stack.core.rpc.call('permissions.mode.set', {
      conversationId,
      mode: 'bypass',
      acknowledgeRisk: true,
    })) as { mode: string };
    expect(raised.mode).toBe('bypass');
    await stack.core.rpc.call('permissions.mode.set', { conversationId, mode: 'manual' });
  });
});
