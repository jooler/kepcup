import {
  COMPACTION_ABANDONED_ROUND_MS,
  COMPACTION_CONTEXT_RATIO,
  COMPACTION_MAX_ROUNDS_PER_JOB,
  COMPACTION_ROUNDS_THRESHOLD,
  CONVERSATION_QUESTION_EVENT,
  TERMINAL_TASK_EVENT_PHASES,
  type LoopType,
  type Message,
  type RunStatus,
  type TaskEventPhase,
} from '@kepcup/shared';
import { isTaskInterimProgress, TASK_QUESTION_EVENT } from './conversation.js';
import { isTaskPinExpired, type TaskPinLimits } from './task-pin.js';

/**
 * D151 对话压缩的纯规则（不碰 DB、不调模型，便于单测）：
 * 用户轮切分、闭环判定、可压缩段终点（`end_seq`）、`keepRecentRounds` 保守度、
 * `maxRoundsPerJob` 切分，以及阈值判定 `shouldCompact`。
 *
 * 轮口径与 `MessagesService.countRoundsSince` 一致：一条 `sender_type='user'`
 * 消息且其**前一条**消息不是 user = 新的一轮；卡片 / system_event / Bot 消息
 * 既不构成轮次也不打散。两者都只使用**共享行**（`owner_bot_id is null`、排除
 * 转发的任务结果全文），与 `unsummarized` 的输入一致——私有 `task_event` 夹在
 * 两条用户消息之间时不算新轮，触发与压缩看到的是同一个轮数。
 */

/** 压缩规则的输入消息（`unsummarized` 的共享行，seq 升序）。 */
export type CompactionMessage = Pick<
  Message,
  | 'id'
  | 'seq'
  | 'kind'
  | 'senderType'
  | 'senderBotId'
  | 'content'
  | 'createdAt'
  | 'taskId'
  | 'runId'
  | 'status'
>;

/**
 * run 证据：`turn` run 的 `triggerMessageIds` 是本轮用户消息；`task` run 的
 * 触发批（含它被交代的那条用户消息）同样可用。`conversation_compaction`
 * 自身不在候选里（调用方只传 turn / task 等）。
 */
export interface CompactionRunEvidence {
  id: string;
  loopType: LoopType;
  status: RunStatus;
  triggerMessageIds: readonly string[];
  /**
   * 任务 run 的来源轮（`runs.origin_run_id`）：拉起它的那一次对话轮。
   * P0-B：非终态任务通过它把「来源轮所在的轮」钉住，不参与压缩。
   */
  originRunId?: string | null;
  /**
   * 任务链根（沿 `continuedFromRunIds` 回溯到首个任务）的来源轮。
   * 接续任务的 originRunId 是「任务结果唤醒轮」（其 trigger 是私有终态条目，不在
   * 共享消息快照里），无法直接对到用户轮；链根来源轮才能对上根用户消息。
   */
  chainOriginRunId?: string | null;
}

const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'queued',
  'running',
  'waiting_approval',
  'waiting_lease',
]);

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

/** 一段用户轮在快照里的范围与闭环证据。 */
export interface CompactionRound {
  /** 快照内的轮序号（1 起，与摘要里的「轮 N」一致）。 */
  index: number;
  /** 快照数组里的首 / 末位置（含）。 */
  startIndex: number;
  endIndex: number;
  startSeq: number;
  endSeq: number;
  startMessageId: string;
  endMessageId: string;
  /** 轮首消息的时间（用户消息落库时间）。 */
  startedAt: number;
  /** 轮范围（含并入首轮的快照开头非 user 行）。 */
  messageIds: string[];
  /**
   * 闭环证据可匹配的消息 id：从该轮自己的 user 消息开始，**不含**并入范围的
   * 快照开头非 user 行——那些行属于 marker 之前的残留（或上一轮结果），其
   * 终态 run / trigger id 不能把本轮误判成闭环。
   */
  evidenceMessageIds: string[];
  /** 该轮 user 消息（摘录用）。 */
  firstUserText: string;
  /** 该轮最后一条 Bot 文本（排除任务过程进度）。 */
  lastBotText: string;
  /** 该轮最后一条终态 task_event 的正文（result / failure）。 */
  lastTerminalTaskText: string;
  hasBotReply: boolean;
  hasTerminalTaskEvent: boolean;
  /** 该轮内（含尾部）有问题卡还没回答。 */
  hasPendingQuestion: boolean;
}

export interface AbandonedRoundInfo {
  startSeq: number;
  endSeq: number;
  startMessageId: string;
  endMessageId: string;
  startedAt: number;
}

export interface CompactPlan {
  /** 压缩区间起点（= marker + 1）。 */
  startSeq: number;
  startMessageId: string | null;
  /** 可压缩段终点；无可压缩段时等于 marker。 */
  endSeq: number;
  endMessageId: string | null;
  /** 区间内（被压缩的）用户轮次数。 */
  rounds: number;
  /** 区间内是否含放弃轮（摘要里要记「该轮无结果（已放弃）」）。 */
  abandoned: boolean;
  /** 区间过大：更早轮次只走确定性摘录，模型只看最近 N 轮。 */
  partial: boolean;
  /** `seq <= endSeq` 的全部共享消息（升序）。 */
  includedMessages: CompactionMessage[];
  /** 更早轮次的确定性摘录，逐轮一行（无则为空）。 */
  olderExcerpts: string[];
  /** 交给模型的最近 N 轮消息（升序）。 */
  modelMessages: CompactionMessage[];
  /** 区间内被放弃的轮（摘要尾部确定性追加用）。 */
  abandonedRounds: AbandonedRoundInfo[];
}

export interface ComputeCompactEndInput {
  /** 当前压缩边界（`conversations.summary_upto_seq`）。 */
  marker: number;
  /** `unsummarized(conversationId, snapshotSeq)` 的结果：共享行，seq 升序。 */
  messages: readonly CompactionMessage[];
  /** run 证据（turn / task 等；可全量，只是匹配 triggerMessageIds）。 */
  runs: readonly CompactionRunEvidence[];
  now: number;
  keepRecentRounds: number;
  abandonedMs?: number;
  maxRoundsPerJob?: number;
}

function contentOf(message: CompactionMessage): Record<string, unknown> {
  return (message.content ?? {}) as Record<string, unknown>;
}

function textOf(message: CompactionMessage): string {
  const text = contentOf(message).text;
  return typeof text === 'string' ? text : '';
}

function isPendingQuestion(message: CompactionMessage): boolean {
  if (message.kind !== 'system_event') return false;
  const content = contentOf(message);
  const event = content.event;
  if (event !== CONVERSATION_QUESTION_EVENT && event !== TASK_QUESTION_EVENT) return false;
  const answer = content.answer;
  // 空字符串同样视为未答（作废 / 跳过也走 setSystemEventAnswer('')）。
  return typeof answer !== 'string' || answer.trim().length === 0;
}

function isBotReply(message: CompactionMessage): boolean {
  if (message.senderType !== 'bot' || message.kind !== 'text') return false;
  return !isTaskInterimProgress(message as Message);
}

function isTerminalTaskEvent(message: CompactionMessage): boolean {
  if (message.kind !== 'task_event') return false;
  const phase = contentOf(message).phase;
  return typeof phase === 'string' && TERMINAL_TASK_EVENT_PHASES.has(phase as TaskEventPhase);
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : flat;
}

/**
 * 按「用户轮」切分快照。快照开头若先有非 user 行（上一轮被 marker 切剩的
 * 尾部 / 系统事件），它们并入第一轮的范围（不单独成轮），保证任意可压缩
 * 区间都能覆盖它们。
 */
export function buildRounds(messages: readonly CompactionMessage[]): CompactionRound[] {
  const rounds: CompactionRound[] = [];
  const firstActive = messages.findIndex((message) => message.status !== 'recalled');
  let current: CompactionRound | null = null;
  let previousSender: string | null = null;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    // 与 countRoundsSince 一致：撤回行整行跳过，既不构成轮次也不参与「前一条」判定。
    if (message.status === 'recalled') continue;
    const startsRound = message.senderType === 'user' && previousSender !== 'user';
    if (startsRound) {
      const leading = rounds.length === 0 && i > firstActive;
      const first = leading ? messages[firstActive]! : message;
      current = {
        index: rounds.length + 1,
        startIndex: leading ? firstActive : i,
        endIndex: i,
        startSeq: first.seq,
        endSeq: message.seq,
        startMessageId: first.id,
        endMessageId: message.id,
        // 放弃阈值以**本轮 user 消息**的时间为准；leading 行可能比它早得多
        // （marker 之后残留的系统事件），不能把一个刚开口的轮次判成放弃。
        startedAt: message.createdAt,
        messageIds: [],
        evidenceMessageIds: [],
        firstUserText: textOf(message),
        lastBotText: '',
        lastTerminalTaskText: '',
        hasBotReply: false,
        hasTerminalTaskEvent: false,
        hasPendingQuestion: false,
      };
      if (leading) {
        // 只并入范围，不把 marker 前的残留 / 开场通知当成第一轮的闭环证据。
        for (const earlier of messages.slice(firstActive, i)) {
          if (earlier.status === 'recalled') continue;
          current.messageIds.push(earlier.id);
        }
      }
      rounds.push(current);
    }
    if (current !== null) {
      current.endIndex = i;
      current.endSeq = message.seq;
      current.endMessageId = message.id;
      current.messageIds.push(message.id);
      // 轮首 user 消息及其后的消息才是本轮的证据；leading 行只并入范围。
      current.evidenceMessageIds.push(message.id);
      if (isBotReply(message)) {
        current.hasBotReply = true;
        current.lastBotText = textOf(message);
      }
      if (isTerminalTaskEvent(message)) {
        current.hasTerminalTaskEvent = true;
        current.lastTerminalTaskText = textOf(message);
      }
      if (isPendingQuestion(message)) current.hasPendingQuestion = true;
    }
    previousSender = message.senderType;
  }
  return rounds;
}

/**
 * P0-B：该轮是否是「未收尾任务链」的来源轮——本轮相关 run 触发的任务（含沿
 * 任务链延续的任务，按链根来源轮对齐）仍有非终态在跑 / 排队。这种轮不能被
 * 压缩（压缩摘要只读共享行，私有 task_event 不进摘要；一旦越过，任务结果
 * 唤醒时模型就看不到根用户原话与原始交代了）。
 *
 * 审查 I-1：钉住有上限（时间 TASK_PIN_MAX_AGE_MS / 其后轮数
 * TASK_PIN_MAX_ROUNDS，见 task-pin.ts）——长任务期间穿插大量闲聊时不能把
 * 会话永久锁死。到期后按普通轮判定（limits 缺省 = 不过期，直接调用方保持
 * 纯函数口径）；任务来源仍由常驻 task_chain 段与 task_origin 兜底。
 */
export function isRoundPinnedByActiveTask(
  round: CompactionRound,
  runs: readonly CompactionRunEvidence[],
  limits?: TaskPinLimits,
): boolean {
  const evidenceIds = new Set(round.evidenceMessageIds);
  const relatedIds = new Set<string>();
  for (const run of runs) {
    if (run.triggerMessageIds.some((id) => evidenceIds.has(id))) relatedIds.add(run.id);
  }
  if (relatedIds.size === 0) return false;
  const anchored = runs.some(
    (run) =>
      run.loopType === 'task' &&
      ACTIVE_RUN_STATUSES.has(run.status) &&
      ((run.originRunId != null && relatedIds.has(run.originRunId)) ||
        (run.chainOriginRunId != null && relatedIds.has(run.chainOriginRunId))),
  );
  if (!anchored) return false;
  // 钉住到期：不再保护这一轮（照常按是否闭环 / 是否放弃判定）。
  return !isTaskPinExpired(round.startedAt, limits);
}

/**
 * 该轮是否闭环（闭环证据在本轮自己的消息 / 本轮派出的 run 里；并入范围的
 * leading 行不算。进行中的 run 与待答问题卡优先判否）。
 */
export function isRoundClosed(
  round: CompactionRound,
  runs: readonly CompactionRunEvidence[],
  limits?: TaskPinLimits,
): boolean {
  if (round.hasPendingQuestion) return false;
  // P0-B：未收尾任务链的来源轮不压缩（到期后释放，见 task-pin.ts）。
  if (isRoundPinnedByActiveTask(round, runs, limits)) return false;
  const evidenceIds = new Set(round.evidenceMessageIds);
  const related = runs.filter((run) => run.triggerMessageIds.some((id) => evidenceIds.has(id)));
  // 任务在跑且该轮是它的交代 / 对话轮还在进行：不压缩。
  if (related.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) return false;
  if (round.hasBotReply || round.hasTerminalTaskEvent) return true;
  return related.some((run) => TERMINAL_RUN_STATUSES.has(run.status));
}

/** 逐轮一行的确定性摘录（不追问模型；用于超单次上限的更早轮次）。 */
export function roundExcerpt(round: CompactionRound, abandoned: boolean): string {
  const outcome =
    round.lastBotText.length > 0
      ? round.lastBotText
      : round.lastTerminalTaskText.length > 0
        ? round.lastTerminalTaskText
        : '';
  const user = oneLine(round.firstUserText, 120);
  const result =
    outcome.length > 0
      ? `结果「${oneLine(outcome, 120)}」`
      : abandoned
        ? '无结果（已放弃）'
        : '无文字结果';
  return `轮 ${round.index}（${round.startMessageId}..${round.endMessageId}，seq ${round.startSeq}..${round.endSeq}，${new Date(round.startedAt).toISOString()}）：用户「${user}」；${result}`;
}

/**
 * 算出本次可压缩段：从 marker 之后扫到最后一轮闭环 / 放弃轮。
 * - 遇未闭环且未超 `abandonedMs` 的轮：停在该轮之前（不切半轮）。
 * - 放弃轮：包含它（摘要里记「该轮无结果（已放弃）」）。
 * - `keepRecentRounds`：从尾部至少留 N 个**闭环**轮不压；不足 N 个 → 无可压缩段。
 * - 超过 `maxRoundsPerJob` 轮：模型只看最近 N 轮，更早轮次给确定性摘录并标 `partial`。
 */
export function computeCompactEnd(input: ComputeCompactEndInput): CompactPlan {
  const abandonedMs = input.abandonedMs ?? COMPACTION_ABANDONED_ROUND_MS;
  const maxRoundsPerJob = Math.max(
    1,
    Math.floor(input.maxRoundsPerJob ?? COMPACTION_MAX_ROUNDS_PER_JOB),
  );
  const keepRecent = Math.max(0, Math.floor(input.keepRecentRounds));
  const active = input.messages.filter(
    (message) => message.status !== 'recalled' && message.seq > input.marker,
  );
  const rounds = buildRounds(active);
  const empty: CompactPlan = {
    startSeq: input.marker + 1,
    startMessageId: active[0]?.id ?? null,
    endSeq: input.marker,
    endMessageId: null,
    rounds: 0,
    abandoned: false,
    partial: false,
    includedMessages: [],
    olderExcerpts: [],
    modelMessages: [],
    abandonedRounds: [],
  };
  if (rounds.length === 0) return empty;

  const closed: boolean[] = [];
  let lastIncluded = -1;
  for (let i = 0; i < rounds.length; i += 1) {
    const round = rounds[i]!;
    // P0-B：未收尾任务链的来源轮钉住（不压缩、也不按放弃阈值移出）——但有上限
    // （审查 I-1）：超过时间 / 其后轮数上限后释放，否则长任务期间会话永远压不了。
    const limits: TaskPinLimits = { now: input.now, roundsAfter: rounds.length - 1 - i };
    const pinned = isRoundPinnedByActiveTask(round, input.runs, limits);
    const isClosed = pinned ? false : isRoundClosed(round, input.runs, limits);
    closed.push(isClosed);
    if (isClosed) {
      lastIncluded = i;
      continue;
    }
    if (!pinned && input.now - round.startedAt >= abandonedMs) {
      lastIncluded = i;
      continue;
    }
    break;
  }
  if (lastIncluded < 0) return empty;

  if (keepRecent > 0) {
    const closedIndices: number[] = [];
    for (let i = 0; i <= lastIncluded; i += 1) if (closed[i] === true) closedIndices.push(i);
    if (closedIndices.length < keepRecent) return empty;
    const firstKept = closedIndices[closedIndices.length - keepRecent]!;
    lastIncluded = firstKept - 1;
    if (lastIncluded < 0) return empty;
  }

  const endRound = rounds[lastIncluded]!;
  const includedMessages = active.slice(0, endRound.endIndex + 1);
  const includedRoundCount = lastIncluded + 1;
  // 只取区间内的放弃轮（keepRecent 可能把它们留在尾部）。
  const abandonedRounds = rounds
    .slice(0, includedRoundCount)
    .filter((round) => closed[round.index - 1] === false)
    .map((round) => ({
      startSeq: round.startSeq,
      endSeq: round.endSeq,
      startMessageId: round.startMessageId,
      endMessageId: round.endMessageId,
      startedAt: round.startedAt,
    }));

  let modelMessages = includedMessages;
  let olderExcerpts: string[] = [];
  let partial = false;
  if (includedRoundCount > maxRoundsPerJob) {
    const exhausted = includedRoundCount - maxRoundsPerJob;
    const older = rounds.slice(0, exhausted);
    olderExcerpts = older.map((round) => roundExcerpt(round, closed[round.index - 1] === false));
    modelMessages = includedMessages.slice(rounds[exhausted]!.startIndex);
    partial = true;
  }

  return {
    startSeq: input.marker + 1,
    startMessageId: active[0]?.id ?? null,
    endSeq: endRound.endSeq,
    endMessageId: endRound.endMessageId,
    rounds: includedRoundCount,
    abandoned: abandonedRounds.length > 0,
    partial,
    includedMessages,
    olderExcerpts,
    modelMessages,
    abandonedRounds,
  };
}

export interface ShouldCompactInput {
  roundsSinceMarker: number;
  contextTokens: number | null;
  contextWindow: number | null;
  /** 设置项 `conversationCompactionMaxRounds`（缺省用 `COMPACTION_ROUNDS_THRESHOLD`）。 */
  maxRounds?: number;
  /** 设置项 `conversationCompactionContextRatio`（缺省用 `COMPACTION_CONTEXT_RATIO`）。 */
  contextRatio?: number;
}

/**
 * 轮数或窗口占比任一达标即触发。窗口未知（null / ≤ 0）时**只**按轮数——
 * 绝不按未知窗口压缩。
 *
 * 设置值的边界兜底（设置层 schema 已限 1..1000 / 0.3..0.9，这里防御被直接
 * 传入的越界值）：轮数阈值最小 1；占比 ≤ 0 / 非有限数回落到默认 0.5（避免
 * 「0 占比 = 每次结算都触发」），> 1 夹到 1（只在满窗时触发）。
 */
export function shouldCompact(input: ShouldCompactInput): boolean {
  const maxRounds = Math.max(1, Math.floor(input.maxRounds ?? COMPACTION_ROUNDS_THRESHOLD));
  const rawRatio = input.contextRatio ?? COMPACTION_CONTEXT_RATIO;
  const contextRatio =
    Number.isFinite(rawRatio) && rawRatio > 0 ? Math.min(rawRatio, 1) : COMPACTION_CONTEXT_RATIO;
  if (input.roundsSinceMarker >= maxRounds) return true;
  if (input.contextTokens === null || input.contextWindow === null || input.contextWindow <= 0) {
    return false;
  }
  return input.contextTokens / input.contextWindow >= contextRatio;
}
