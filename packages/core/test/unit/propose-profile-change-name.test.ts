import { describe, expect, it } from 'vitest';
import type { RunIdentity } from '../../src/agent/types.js';
import {
  buildMemoryTools,
  PROFILE_CHANGE_FIELDS,
  type MemoryToolFacade,
} from '../../src/tools/memory-tools.js';

const identity: RunIdentity = {
  runId: 'run',
  botId: 'bot',
  conversationId: 'conv',
  loopType: 'turn',
};

function proposeTool(memory: Partial<MemoryToolFacade>) {
  return buildMemoryTools({ identity, memory: memory as MemoryToolFacade }).find(
    (entry) => entry.name === 'propose_profile_change',
  )!;
}

describe('propose_profile_change name', () => {
  it('whitelists identity.name and trims the submitted name', async () => {
    let submitted: Array<{ field: string; value: string }> | null = null;
    const tool = proposeTool({
      submitProfileChange: (_identity, changes) => {
        submitted = changes;
      },
    });

    expect(PROFILE_CHANGE_FIELDS).toContain('identity.name');
    const result = await tool.execute(
      { changes: [{ field: 'identity.name', value: ' 小启 ' }], reason: '用户要求改名' },
      { signal: new AbortController().signal } as never,
    );
    expect(result).toMatchObject({ ok: true });
    expect(submitted).toEqual([{ field: 'identity.name', value: '小启' }]);
  });

  it('rejects blank and over-long names before submitting the proposal', async () => {
    let calls = 0;
    const tool = proposeTool({
      submitProfileChange: () => {
        calls += 1;
      },
    });

    for (const value of ['   ', 'x'.repeat(51)]) {
      const result = await tool.execute(
        {
          changes: [
            { field: 'identity.name', value },
            { field: 'persona.tone', value: '温和' },
          ],
          reason: '改名',
        },
        { signal: new AbortController().signal } as never,
      );
      expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
      expect(String(result.content)).toMatch(/员工名称/);
    }
    expect(calls).toBe(0);
  });
});
