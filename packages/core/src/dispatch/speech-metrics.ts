/**
 * Per-turn speech observability (D148). Persisted to logs and `run_steps`
 * (`event: 'speech'`). Status lines are not messages: coverage and latency
 * describe the narration overlay, not chat bubbles.
 */
export interface SpeechRunMetrics {
  visible_messages_per_run: number;
  duplicate_reply: boolean;
  /** The turn started a background task or a delegation (its card is the visible output). */
  started_async_work: boolean;
  /**
   * 有状态句、却没有任何可见产出：没有气泡、没派任务 / 委派。含合法的 `skip_reply`，
   * 所以是「答案被写在工具旁而丢掉」的上界信号——用来判断要不要加宿主兜底。
   */
  status_only: boolean;
  /**
   * Share of this run's tool-calling assistant messages whose text was
   * non-empty. Null when the run had no tool-calling assistant message.
   */
  narration_coverage: number | null;
  /** Milliseconds from run start to the first status line. Null when none was published. */
  first_status_ms: number | null;
  /** Times a pre-send check absorbed new input and continued the turn. */
  pre_send_continuations: number;
}

/** Computes the speech metrics for a settled or unwinding turn run. */
export function computeSpeechRunMetrics(input: {
  visibleMessagesCount: number;
  hasRepliedDuplicate: boolean;
  startedAsyncWork: boolean;
  toolUseMessages: number;
  toolUseWithText: number;
  startedAt: number;
  firstStatusAt: number | null;
  /** Omitted counts as 0 so older call sites stay valid. */
  preSendContinuations?: number;
}): SpeechRunMetrics {
  return {
    visible_messages_per_run: input.visibleMessagesCount,
    duplicate_reply: input.hasRepliedDuplicate,
    started_async_work: input.startedAsyncWork,
    status_only:
      input.firstStatusAt !== null && input.visibleMessagesCount === 0 && !input.startedAsyncWork,
    narration_coverage:
      input.toolUseMessages === 0 ? null : input.toolUseWithText / input.toolUseMessages,
    first_status_ms:
      input.firstStatusAt !== null ? Math.max(0, input.firstStatusAt - input.startedAt) : null,
    pre_send_continuations: input.preSendContinuations ?? 0,
  };
}
