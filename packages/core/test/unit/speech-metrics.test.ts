import { describe, expect, it } from 'vitest';
import { createInterimTexts } from '../../src/dispatch/interim-texts.js';
import {
  computeSpeechRunMetrics,
  isUserWaitingBatch,
  isUserWaitingReason,
  planTurnAck,
  resolveSpeechModelV2,
} from '../../src/dispatch/speech-metrics.js';
import type { TriggerBatch, TriggerReason } from '../../src/scheduler/mailbox.js';
import type { Message } from '@kepcup/shared';

function makeBatch(reason: TriggerReason, senderType: Message['senderType'] = 'user'): TriggerBatch {
  return {
    conversationId: 'conv_1',
    botId: 'bot_1',
    reason,
    messages: [
      {
        id: 'msg_1',
        conversationId: 'conv_1',
        seq: 1,
        senderType,
        senderBotId: senderType === 'bot' ? 'bot_2' : null,
        kind: senderType === 'system' ? 'task_event' : 'text',
        content: { text: 'hello' },
        mentions: [],
        replyTo: null,
        batchId: null,
        runId: null,
        taskId: null,
        createdAt: 1000,
      } as Message,
    ],
  };
}

describe('speech metrics & helpers', () => {
  it('identifies user-waiting trigger reasons distinctly from background/inter-bot triggers', () => {
    const waiting: TriggerReason[] = [
      'direct',
      'mention',
      'reply',
      'continuation',
      'routed',
      'routed_also',
      'lead_fallback',
    ];
    for (const reason of waiting) {
      expect(isUserWaitingReason(reason)).toBe(true);
      expect(isUserWaitingBatch(makeBatch(reason))).toBe(true);
    }

    const nonWaiting: TriggerReason[] = [
      'bot_mention',
      'delegation',
      'task',
      'scheduled',
      'event',
      'watch',
      'trigger',
      'mail',
      'im',
    ];
    for (const reason of nonWaiting) {
      expect(isUserWaitingReason(reason)).toBe(false);
      expect(isUserWaitingBatch(makeBatch(reason, 'system'))).toBe(false);
    }

    // Merged batch becomes user-waiting if any source part has a waiting user.
    const merged: TriggerBatch = {
      ...makeBatch('task', 'system'),
      parts: [
        { reason: 'task', messages: [] },
        { reason: 'direct', messages: [] },
      ],
    };
    expect(isUserWaitingBatch(merged)).toBe(true);
  });

  it('tracks dropped interim families accurately in createInterimTexts', () => {
    const texts = createInterimTexts(2);
    expect(texts.droppedCount()).toBe(0);

    // 1st family: preamble + toolUse tail
    expect(texts.preamble('正在查看')).toBe('正在查看');
    expect(texts.messageEnd('正在查看', 'toolUse')).toEqual({ turn: null, task: '正在查看' });
    // 2nd family: toolUse text only
    expect(texts.messageEnd('继续查', 'toolUse')).toEqual({ turn: '继续查', task: '继续查' });
    expect(texts.droppedCount()).toBe(0);

    // 3rd family: preamble blocked AND messageEnd blocked -> counts once for the family
    expect(texts.preamble('第三条')).toBeNull();
    expect(texts.messageEnd('第三条，补充', 'toolUse')).toEqual({ turn: null, task: '第三条，补充' });
    expect(texts.droppedCount()).toBe(1);

    // 4th family: no preamble, messageEnd blocked -> increments once more
    expect(texts.messageEnd('第四条', 'toolUse')).toEqual({ turn: null, task: '第四条' });
    expect(texts.droppedCount()).toBe(2);

    // max = 0 blocks every non-empty interim family
    const zero = createInterimTexts(0);
    expect(zero.preamble('被抑')).toBeNull();
    expect(zero.messageEnd('被抑，后续', 'toolUse')).toEqual({ turn: null, task: '被抑，后续' });
    expect(zero.droppedCount()).toBe(1);
  });

  it('computes visible_messages_per_run, ack_latency_ms, silent_wait, duplicate_reply', () => {
    expect(
      computeSpeechRunMetrics({
        batch: makeBatch('direct'),
        startedAt: 1000,
        firstVisibleAt: 1250,
        visibleMessagesCount: 2,
        interimDropped: 1,
        startedAsyncWork: true,
        hasRepliedDuplicate: false,
      }),
    ).toEqual({
      visible_messages_per_run: 2,
      interim_dropped: 1,
      ack_latency_ms: 250,
      silent_wait: false,
      duplicate_reply: false,
      ack_rejected: 0,
      pre_send_continuations: 0,
    });

    // User waiting + task started + 0 visible output -> silent_wait=true, ack_latency_ms=null
    expect(
      computeSpeechRunMetrics({
        batch: makeBatch('direct'),
        startedAt: 1000,
        firstVisibleAt: null,
        visibleMessagesCount: 0,
        interimDropped: 0,
        startedAsyncWork: true,
        hasRepliedDuplicate: false,
      }),
    ).toEqual({
      visible_messages_per_run: 0,
      interim_dropped: 0,
      ack_latency_ms: null,
      silent_wait: true,
      duplicate_reply: false,
      ack_rejected: 0,
      pre_send_continuations: 0,
    });

    // Scheduled turn starting a task without user-facing output is not silent_wait
    expect(
      computeSpeechRunMetrics({
        batch: makeBatch('scheduled', 'system'),
        startedAt: 1000,
        firstVisibleAt: null,
        visibleMessagesCount: 0,
        interimDropped: 0,
        startedAsyncWork: true,
        hasRepliedDuplicate: false,
      }).silent_wait,
    ).toBe(false);

    // Duplicate reply flag propagates cleanly
    expect(
      computeSpeechRunMetrics({
        batch: makeBatch('direct'),
        startedAt: 1000,
        firstVisibleAt: 1100,
        visibleMessagesCount: 1,
        interimDropped: 0,
        startedAsyncWork: false,
        hasRepliedDuplicate: true,
      }).duplicate_reply,
    ).toBe(true);
  });

  it('resolves speechModelV2 flag from option or KEPCUP_SPEECH_MODEL env', () => {
    expect(resolveSpeechModelV2(undefined, {})).toBe(false);
    expect(resolveSpeechModelV2(undefined, { KEPCUP_SPEECH_MODEL: '1' })).toBe(true);
    expect(resolveSpeechModelV2(undefined, { KEPCUP_SPEECH_MODEL: 'true' })).toBe(true);
    expect(resolveSpeechModelV2(false, { KEPCUP_SPEECH_MODEL: '1' })).toBe(false);
    expect(resolveSpeechModelV2(true, {})).toBe(true);
  });

  it('planTurnAck enforces required/length/cap rules cleanly', () => {
    expect(
      planTurnAck({
        enabled: false,
        rawAck: undefined,
        userWaiting: true,
        hasVisibleOutput: false,
        ackCount: 0,
      }),
    ).toEqual({ trimmed: null, suppressed: false });

    expect(() =>
      planTurnAck({
        enabled: true,
        rawAck: '   ',
        userWaiting: true,
        hasVisibleOutput: false,
        ackCount: 0,
      }),
    ).toThrow(/请在 ack 里先对他说一句/);

    expect(() =>
      planTurnAck({
        enabled: true,
        rawAck: 'a'.repeat(301),
        userWaiting: true,
        hasVisibleOutput: false,
        ackCount: 0,
      }),
    ).toThrow(/ack 确认过长/);

    // Optional when non-waiting or already produced visible output
    expect(
      planTurnAck({
        enabled: true,
        rawAck: undefined,
        userWaiting: false,
        hasVisibleOutput: false,
        ackCount: 0,
      }),
    ).toEqual({ trimmed: null, suppressed: false });

    expect(
      planTurnAck({
        enabled: true,
        rawAck: undefined,
        userWaiting: true,
        hasVisibleOutput: true,
        ackCount: 1,
      }),
    ).toEqual({ trimmed: null, suppressed: false });

    // Allowed within cap, suppressed past ACK_MAX_PER_RUN
    expect(
      planTurnAck({
        enabled: true,
        rawAck: '  正在查询中  ',
        userWaiting: true,
        hasVisibleOutput: false,
        ackCount: 0,
      }),
    ).toEqual({ trimmed: '正在查询中', suppressed: false });

    expect(
      planTurnAck({
        enabled: true,
        rawAck: '第三次多余确认',
        userWaiting: true,
        hasVisibleOutput: true,
        ackCount: 2,
      }),
    ).toEqual({ trimmed: null, suppressed: true });
  });
});
