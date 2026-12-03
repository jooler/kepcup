import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemoryKeystore } from '@kepcup/core';
import { createTestStack, makeBot, openDirect } from '@kepcup/testkit';

/**
 * main 0090：对话顶部权限级别的选择按对话持久化，重启后由
 * `permissions.mode.get` 恢复原级别，不回落「手动确认」；降回 manual 时删行，
 * 再次重启仍是 manual。
 */
describe('权限级别按对话持久化（main 0090）', () => {
  it('重启后恢复 auto，降回 manual 后重启仍为 manual', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-perm-mode-'));
    const keystore = createMemoryKeystore();
    try {
      const raise = async (): Promise<string> => {
        const stack = await createTestStack({ home, keystore });
        try {
          const bot = await makeBot(stack.core, '持久化重启');
          const conversationId = (await openDirect(stack.core, bot.id)).id;
          await stack.core.rpc.call('permissions.mode.set', {
            conversationId,
            mode: 'auto',
            acknowledgeRisk: true,
          });
          return conversationId;
        } finally {
          await stack.cleanup();
        }
      };
      const conversationId = await raise();

      const readAfterRestart = async (): Promise<string> => {
        const stack = await createTestStack({ home, keystore });
        try {
          const state = (await stack.core.rpc.call('permissions.mode.get', {
            conversationId,
          })) as { mode: string };
          return state.mode;
        } finally {
          await stack.cleanup();
        }
      };

      expect(await readAfterRestart()).toBe('auto');

      const clear = async (): Promise<void> => {
        const stack = await createTestStack({ home, keystore });
        try {
          await stack.core.rpc.call('permissions.mode.set', {
            conversationId,
            mode: 'manual',
          });
        } finally {
          await stack.cleanup();
        }
      };
      await clear();
      expect(await readAfterRestart()).toBe('manual');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
