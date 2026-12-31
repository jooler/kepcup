import { describe, expect, it } from 'vitest';
import type { Message, TaskEventContent } from '@kepcup/shared';
import { isPureTaskResultBatch } from '../../src/dispatch/orchestrator.js';
import { isTaskDeclaredInOutput } from '../../src/dispatch/tasks.js';
import type { TriggerBatch } from '../../src/scheduler/mailbox.js';

/**
 * P1 结果消费门的两处判定（审查 I-2 / I-3）：
 * - 「显式宣告」判定：短标题 / 泛词标题不误命中，否定句不算放弃；
 * - 「纯单条结果批」判定：同批多条终态结果不合规（否则消费门被绕过）。
 */

function terminal(
  phase: TaskEventContent['phase'],
  taskId = 'run_t1',
  id = `msg_${phase}`,
): Message {
  return {
    id,
    conversationId: 'conv_1',
    seq: 1,
    senderType: 'system',
    senderBotId: null,
    kind: 'task_event',
    content: { taskId, phase, text: `${phase} ${taskId}` },
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: 0,
    attachments: [],
    ownerBotId: 'bot_a',
    taskId,
  } as Message;
}

function resultBatch(messages: Message[]): TriggerBatch {
  return {
    conversationId: 'conv_1',
    botId: 'bot_a',
    messages,
    reason: 'task',
  };
}

describe('isPureTaskResultBatch（审查 I-3）', () => {
  it('accepts a single terminal result message', () => {
    expect(isPureTaskResultBatch(resultBatch([terminal('result')]))).toBe(true);
    expect(isPureTaskResultBatch(resultBatch([terminal('failure')]))).toBe(true);
  });

  it('rejects a batch carrying two terminal results (merged results must go through the gate)', () => {
    expect(
      isPureTaskResultBatch(
        resultBatch([terminal('result', 'run_t1'), terminal('result', 'run_t2', 'msg_r2')]),
      ),
    ).toBe(false);
    expect(
      isPureTaskResultBatch(
        resultBatch([terminal('result', 'run_t1'), terminal('failure', 'run_t2', 'msg_f2')]),
      ),
    ).toBe(false);
  });

  it('rejects a batch merged with a user message or with non-terminal events', () => {
    const user = {
      ...terminal('result'),
      id: 'msg_u',
      kind: 'text',
      senderType: 'user',
    } as Message;
    const batch: TriggerBatch = {
      ...resultBatch([terminal('result'), user]),
      parts: [
        { reason: 'task', messages: [terminal('result')] },
        { reason: 'direct', messages: [user] },
      ],
    };
    expect(isPureTaskResultBatch(batch)).toBe(false);
    expect(isPureTaskResultBatch(resultBatch([terminal('brief')]))).toBe(false);
  });
});

describe('isTaskDeclaredInOutput（审查 I-2）', () => {
  it('matches a task id or a long enough title', () => {
    expect(
      isTaskDeclaredInOutput([{ id: 'run_abc123', title: '写评测报告' }], 'run_abc123 已完成'),
    ).toBe(true);
    expect(
      isTaskDeclaredInOutput([{ id: 'run_abc123', title: '写评测报告' }], '写评测报告已完成'),
    ).toBe(true);
  });

  it('ignores 2-char generic titles that ordinary replies hit by accident', () => {
    expect(
      isTaskDeclaredInOutput([{ id: 'run_abc123', title: '审查' }], '已审查完代码，没问题'),
    ).toBe(false);
    expect(
      isTaskDeclaredInOutput([{ id: 'run_abc123', title: '调研' }], '我调研了一下，没有更多资料'),
    ).toBe(false);
    expect(
      isTaskDeclaredInOutput([{ id: 'run_abc123', title: '修复' }], '这个修复需要再确认'),
    ).toBe(false);
  });

  it('ignores generic 4-char titles', () => {
    expect(
      isTaskDeclaredInOutput([{ id: 'run_abc123', title: '代码审查' }], '已经做了代码审查，没问题'),
    ).toBe(false);
  });

  it('does not treat negated abandon phrases as a declaration', () => {
    const task = { id: 'run_abc123', title: '写评测报告' };
    expect(isTaskDeclaredInOutput([task], '不要取消任务，继续等结果')).toBe(false);
    expect(isTaskDeclaredInOutput([task], '还没有放弃这个任务')).toBe(false);
    expect(isTaskDeclaredInOutput([task], '先不终止任务')).toBe(false);
  });

  it('accepts explicit abandon declarations that name the task', () => {
    const task = { id: 'run_abc123', title: '写评测报告' };
    expect(isTaskDeclaredInOutput([task], '我决定放弃这个任务')).toBe(true);
    expect(isTaskDeclaredInOutput([task], '已取消任务，后面不再继续')).toBe(true);
  });
});
