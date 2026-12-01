import { describe, expect, it } from 'vitest';
import { mergeCoalescedRunProgress } from '../../src/rpc/events.js';

describe('mergeCoalescedRunProgress（D148）', () => {
  it('后帧没带 narration 时沿用前帧的，其余字段取后帧', () => {
    const merged = mergeCoalescedRunProgress(
      { runId: 'r1', conversationId: 'c', narration: '我先看一下文档', text: '旧自报' },
      { runId: 'r1', conversationId: 'c', toolName: 'read' },
    );
    expect(merged).toEqual({
      runId: 'r1',
      conversationId: 'c',
      toolName: 'read',
      narration: '我先看一下文档',
    });
  });

  it('后帧自带 narration 时以后帧为准', () => {
    const next = { runId: 'r1', conversationId: 'c', narration: '改查日志' };
    expect(
      mergeCoalescedRunProgress({ runId: 'r1', conversationId: 'c', narration: '先看文档' }, next),
    ).toBe(next);
  });

  it('前帧没有（或为空）narration 时原样返回后帧', () => {
    const next = { runId: 'r1', conversationId: 'c', toolName: 'read' };
    expect(mergeCoalescedRunProgress({ runId: 'r1', conversationId: 'c', text: 'x' }, next)).toBe(
      next,
    );
    expect(
      mergeCoalescedRunProgress({ runId: 'r1', conversationId: 'c', narration: '' }, next),
    ).toBe(next);
  });

  it('非对象 payload 不处理', () => {
    expect(mergeCoalescedRunProgress(null, { runId: 'r1' })).toEqual({ runId: 'r1' });
    expect(mergeCoalescedRunProgress({ narration: 'a' }, 'oops')).toBe('oops');
  });
});
