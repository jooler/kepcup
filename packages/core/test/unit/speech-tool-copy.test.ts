import { describe, expect, it } from 'vitest';
import type { RunIdentity } from '../../src/agent/types.js';
import { buildDelegationTools } from '../../src/tools/delegation-tools.js';
import { buildTaskTools } from '../../src/tools/task-tools.js';

const identity: RunIdentity = {
  runId: 'run_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'turn',
};

function descriptions(): Record<string, string> {
  const tools = [
    ...buildTaskTools({
      identity,
      tasks: {
        start: () => {
          throw new Error('unused');
        },
        inject: () => {
          throw new Error('unused');
        },
        cancel: () => {
          throw new Error('unused');
        },
        list: async () => [],
      },
    }),
    ...buildDelegationTools({
      identity,
      delegation: {
        delegate: async () => ({ ok: true, message: '' }),
        relay: async () => ({ ok: true, message: '' }),
        cancelFromTool: async () => ({ ok: true, message: '' }),
        updateFromTool: async () => ({ ok: true, message: '' }),
        listFromTool: async () => ({ ok: true, message: '' }),
      },
    }),
  ];
  return Object.fromEntries(tools.map((tool) => [tool.name, tool.description]));
}

describe('routing tool copy (D148 status line)', () => {
  it('tells the model the pre-tool sentence is a temporary status, not a kept reply', () => {
    const copy = descriptions();
    expect(copy.start_task).toContain('调用前先写一句状态');
    expect(copy.start_task).toContain('不会留在对话里');
    expect(copy.delegate_to_bot).toContain('调用前的状态句会临时显示');
    expect(copy.delegate_to_bot).not.toContain('第一个参数 ack');
    for (const name of ['start_task', 'delegate_to_bot', 'inject_task', 'cancel_task']) {
      expect(copy[name]).not.toContain('第一个参数 ack');
    }
    expect(copy.inject_task).toContain('转入成功（delivered）后本轮自动结束');
    expect(copy.inject_task).toContain('continue_turn');
    for (const name of ['cancel_task', 'update_delegation']) {
      expect(copy[name]).toContain('最终回复');
    }
  });
});
