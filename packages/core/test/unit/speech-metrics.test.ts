import { describe, expect, it } from 'vitest';
import { computeSpeechRunMetrics } from '../../src/dispatch/speech-metrics.js';

describe('computeSpeechRunMetrics', () => {
  it('keeps visible messages and duplicate replies, and reports narration coverage', () => {
    expect(
      computeSpeechRunMetrics({
        visibleMessagesCount: 2,
        hasRepliedDuplicate: false,
        startedAsyncWork: false,
        toolUseMessages: 4,
        toolUseWithText: 3,
        startedAt: 1_000,
        firstStatusAt: 1_250,
      }),
    ).toEqual({
      visible_messages_per_run: 2,
      duplicate_reply: false,
      started_async_work: false,
      status_only: false,
      narration_coverage: 0.75,
      first_status_ms: 250,
      pre_send_continuations: 0,
    });

    expect(
      computeSpeechRunMetrics({
        visibleMessagesCount: 0,
        hasRepliedDuplicate: true,
        startedAsyncWork: false,
        toolUseMessages: 0,
        toolUseWithText: 0,
        startedAt: 1_000,
        firstStatusAt: null,
        preSendContinuations: 2,
      }),
    ).toEqual({
      visible_messages_per_run: 0,
      duplicate_reply: true,
      started_async_work: false,
      status_only: false,
      narration_coverage: null,
      first_status_ms: null,
      pre_send_continuations: 2,
    });
  });

  it('status_only: 有状态句却没有气泡、也没派任务 / 委派（答案可能被写在工具旁而丢了）', () => {
    const base = {
      hasRepliedDuplicate: false,
      toolUseMessages: 1,
      toolUseWithText: 1,
      startedAt: 1_000,
      firstStatusAt: 1_100,
    };
    expect(
      computeSpeechRunMetrics({ ...base, visibleMessagesCount: 0, startedAsyncWork: false })
        .status_only,
    ).toBe(true);
    // 派了任务：任务卡就是可见产出，不算。
    expect(
      computeSpeechRunMetrics({ ...base, visibleMessagesCount: 0, startedAsyncWork: true })
        .status_only,
    ).toBe(false);
    // 有最终回复：不算。
    expect(
      computeSpeechRunMetrics({ ...base, visibleMessagesCount: 1, startedAsyncWork: false })
        .status_only,
    ).toBe(false);
  });

  it('clamps a clock skew so first_status_ms is never negative', () => {
    expect(
      computeSpeechRunMetrics({
        visibleMessagesCount: 0,
        hasRepliedDuplicate: false,
        startedAsyncWork: false,
        toolUseMessages: 1,
        toolUseWithText: 1,
        startedAt: 5_000,
        firstStatusAt: 4_000,
      }).first_status_ms,
    ).toBe(0);
  });
});
