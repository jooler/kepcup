import { ACK_MAX_CHARS, ACK_MAX_PER_RUN, AppError } from '@kepcup/shared';
import type { RunIdentity } from '../agent/types.js';
import type { TriggerBatch, TriggerReason } from '../scheduler/mailbox.js';
import { triggerParts } from '../scheduler/mailbox.js';

/**
 * Trigger reasons where a human is actively waiting on the bot's reply in the
 * conversation (`todo/bot-speech-model.md` §3.3). Background / automation /
 * inter-bot triggers are excluded.
 */
const USER_WAITING_REASONS: ReadonlySet<TriggerReason> = new Set([
  'direct',
  'mention',
  'reply',
  'continuation',
  'routed',
  'routed_also',
  'lead_fallback',
]);

/** Whether a single trigger reason represents a waiting user turn. */
export function isUserWaitingReason(reason: TriggerReason): boolean {
  return USER_WAITING_REASONS.has(reason);
}

/** Whether any source part in the batch has a user waiting on the reply. */
export function isUserWaitingBatch(batch: TriggerBatch): boolean {
  return triggerParts(batch).some((part) => isUserWaitingReason(part.reason));
}

/** Per-turn speech observability metrics persisted to logs and `run_steps` (`event: 'speech'`). */
export interface SpeechRunMetrics {
  visible_messages_per_run: number;
  interim_dropped: number;
  ack_latency_ms: number | null;
  silent_wait: boolean;
  duplicate_reply: boolean;
  /** Times `ack` was rejected (missing or over-long) before a later attempt in this run. */
  ack_rejected: number;
  /** Times a pre-send check absorbed new input and continued the turn. */
  pre_send_continuations: number;
}

/** Computes the P0 baseline speech metrics for a settled or unwinding turn run. */
export function computeSpeechRunMetrics(input: {
  batch: TriggerBatch;
  startedAt: number;
  firstVisibleAt: number | null;
  visibleMessagesCount: number;
  interimDropped: number;
  startedAsyncWork: boolean;
  hasRepliedDuplicate: boolean;
  /** Omitted counts as 0 so older call sites stay valid. */
  ackRejected?: number;
  preSendContinuations?: number;
}): SpeechRunMetrics {
  return {
    visible_messages_per_run: input.visibleMessagesCount,
    interim_dropped: input.interimDropped,
    ack_latency_ms:
      input.firstVisibleAt !== null ? Math.max(0, input.firstVisibleAt - input.startedAt) : null,
    silent_wait:
      isUserWaitingBatch(input.batch) &&
      input.startedAsyncWork &&
      input.visibleMessagesCount === 0,
    duplicate_reply: input.hasRepliedDuplicate,
    ack_rejected: input.ackRejected ?? 0,
    pre_send_continuations: input.preSendContinuations ?? 0,
  };
}

/**
 * Resolves the P2 speech model internal switch (`speechModelV2`):
 * explicit option wins, else `KEPCUP_SPEECH_MODEL=1|true`, defaulting `false`.
 */
export function resolveSpeechModelV2(
  option: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (option !== undefined) return option;
  return env.KEPCUP_SPEECH_MODEL === '1' || env.KEPCUP_SPEECH_MODEL === 'true';
}

/** Plan returned after validating an optional/required `ack` argument on `start_task` / `delegate_to_bot`. */
export interface SpeechAckPlan {
  /** Validated trimmed ack text to emit before the card, or null if omitted/suppressed. */
  trimmed: string | null;
  /** True when a non-empty ack was provided after `ACK_MAX_PER_RUN` was already reached. */
  suppressed: boolean;
}

/** Narrow host seam injected into `TaskHost` and `DelegationHost` for promise `ack`. */
export interface SpeechAckHost {
  validate(runId: string, rawAck: string | undefined): SpeechAckPlan;
  emit(identity: RunIdentity, text: string): void;
}

/** Validates and plans promise `ack` emission for `start_task` and `delegate_to_bot`. */
export function planTurnAck(input: {
  enabled: boolean;
  rawAck: string | undefined;
  userWaiting: boolean;
  hasVisibleOutput: boolean;
  ackCount: number;
}): SpeechAckPlan {
  if (!input.enabled) return { trimmed: null, suppressed: false };
  const trimmed =
    typeof input.rawAck === 'string' && input.rawAck.trim().length > 0 ? input.rawAck.trim() : null;
  if (trimmed !== null && trimmed.length > ACK_MAX_CHARS) {
    throw new AppError(
      'INVALID_INPUT',
      `ack 确认过长（${trimmed.length} 字），请精简到 ${ACK_MAX_CHARS} 字以内`,
    );
  }
  if (input.userWaiting && !input.hasVisibleOutput && trimmed === null) {
    throw new AppError('INVALID_INPUT', '用户在等你，请在 ack 里先对他说一句');
  }
  if (trimmed !== null && input.ackCount >= ACK_MAX_PER_RUN) {
    return { trimmed: null, suppressed: true };
  }
  return { trimmed, suppressed: false };
}
