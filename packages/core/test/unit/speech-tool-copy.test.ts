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

function descriptions(speechModelV2: boolean): Record<string, string> {
  const tools = [
    ...buildTaskTools({
      identity,
      speechModelV2,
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
        list: () => [],
      },
    }),
    ...buildDelegationTools({
      identity,
      speechModelV2,
      delegation: {
        delegate: () => ({ ok: true, message: '' }),
        cancelFromTool: () => ({ ok: true, message: '' }),
        updateFromTool: () => ({ ok: true, message: '' }),
        listFromTool: () => ({ ok: true, message: '' }),
      },
    }),
  ];
  return Object.fromEntries(tools.map((tool) => [tool.name, tool.description]));
}

describe('speechModelV2 routing tool copy', () => {
  it('points inject, cancel and update at the final reply when tool prose is suppressed', () => {
    const v2 = descriptions(true);
    for (const name of ['inject_task', 'cancel_task', 'update_delegation']) {
      expect(v2[name]).not.toContain('同一条回复');
      expect(v2[name]).toContain('最终回复');
    }
  });

  it('keeps the same-reply wording when the switch is off', () => {
    const legacy = descriptions(false);
    for (const name of ['inject_task', 'cancel_task', 'update_delegation']) {
      expect(legacy[name]).toContain('同一条回复');
    }
  });
});
