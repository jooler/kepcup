import { describe, expect, it } from 'vitest';
import {
  buildRounds,
  computeCompactEnd,
  isRoundClosed,
  shouldCompact,
  type CompactionMessage,
  type CompactionRunEvidence,
} from '../../src/agent/context/compaction-rules.js';

/**
 * D151 P1 压缩规则（纯函数）：用户轮切分、闭环判定、放弃阈值、keepRecentRounds、
 * maxRoundsPerJob 切分与 shouldCompact 阈值。
 */

const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);
const HOUR = 60 * 60 * 1000;

function message(seq: number, over: Partial<CompactionMessage> = {}): CompactionMessage {
  return {
    id: `msg_${seq}`,
    seq,
    kind: 'text',
    senderType: 'user',
    senderBotId: null,
    content: { text: `消息 ${seq}` },
    createdAt: BASE + seq * 1000,
    taskId: null,
    runId: null,
    status: 'normal',
    ...over,
  } as CompactionMessage;
}

const user = (seq: number, over: Partial<CompactionMessage> = {}): CompactionMessage =>
  message(seq, { senderType: 'user', ...over });
const bot = (
  seq: number,
  text = `回复 ${seq}`,
  over: Partial<CompactionMessage> = {},
): CompactionMessage =>
  message(seq, { senderType: 'bot', senderBotId: 'bot_x', content: { text }, ...over });
const card = (seq: number): CompactionMessage =>
  message(seq, {
    senderType: 'bot',
    senderBotId: 'bot_y',
    kind: 'card',
    content: { cardType: 'present', text: `卡片 ${seq}` },
  });
const systemEvent = (seq: number, over: Partial<CompactionMessage> = {}): CompactionMessage =>
  message(seq, {
    senderType: 'system',
    kind: 'system_event',
    content: { event: 'workdir', text: `系统 ${seq}` },
    ...over,
  });
const question = (seq: number, answer?: string): CompactionMessage =>
  message(seq, {
    senderType: 'system',
    senderBotId: 'bot_x',
    kind: 'system_event',
    content: {
      event: 'conversation_question',
      text: '选哪个？',
      questionBotId: 'bot_x',
      ...(answer !== undefined ? { answer } : {}),
    },
  });
const taskQuestion = (seq: number, answer?: string): CompactionMessage =>
  message(seq, {
    senderType: 'system',
    kind: 'system_event',
    content: {
      event: 'task_question',
      text: '任务要查哪个洲？',
      taskId: 'run_t1',
      ...(answer !== undefined ? { answer } : {}),
    },
    taskId: 'run_t1',
  });
const taskResult = (seq: number, phase: 'result' | 'failure' = 'result'): CompactionMessage =>
  message(seq, {
    senderType: 'system',
    kind: 'task_event',
    content: { taskId: 'run_t1', phase, text: `任务${phase}` },
    taskId: 'run_t1',
  });

function run(
  id: string,
  status: CompactionRunEvidence['status'],
  triggerMessageIds: string[],
  loopType: CompactionRunEvidence['loopType'] = 'turn',
): CompactionRunEvidence {
  return { id, status, loopType, triggerMessageIds };
}

function plan(
  messages: CompactionMessage[],
  runs: CompactionRunEvidence[] = [],
  over: {
    marker?: number;
    now?: number;
    keepRecentRounds?: number;
    abandonedMs?: number;
    maxRoundsPerJob?: number;
  } = {},
) {
  return computeCompactEnd({
    marker: over.marker ?? 0,
    messages,
    runs,
    now: over.now ?? BASE + 2 * HOUR,
    keepRecentRounds: over.keepRecentRounds ?? 0,
    abandonedMs: over.abandonedMs,
    maxRoundsPerJob: over.maxRoundsPerJob,
  });
}

describe('buildRounds / 用户轮口径', () => {
  it('代发 / 委派 / 工作台 / 组件 / 分身来源的 user 都算一轮；卡片、system_event、Bot 消息不构成轮次', () => {
    const messages = [
      user(1, { content: { text: '代发', origin: 'delegation' } }),
      bot(2),
      card(3),
      systemEvent(4),
      user(5, { content: { text: '工作台', origin: 'workbench' } }),
      bot(6),
      user(7, { content: { text: '组件', origin: 'widget' } }),
      user(8, { content: { text: '分身', origin: 'persona' } }),
      bot(9),
    ];
    const rounds = buildRounds(messages);
    expect(rounds).toHaveLength(3);
    expect(rounds.map((round) => [round.startSeq, round.endSeq])).toEqual([
      [1, 4],
      [5, 6],
      [7, 9],
    ]);
  });

  it('撤回行整行跳过（既不构成轮次，也不打断相邻 user）', () => {
    const messages = [user(1), user(2, { status: 'recalled' }), user(3), bot(4)];
    expect(buildRounds(messages)).toHaveLength(1);
  });
});

describe('isRoundClosed / 闭环判定', () => {
  it('Bot 文本回复 → 闭环', () => {
    const [round] = buildRounds([user(1), bot(2)]);
    expect(isRoundClosed(round!, [])).toBe(true);
  });

  it('任务终态条目（result / failure）→ 闭环', () => {
    const [result] = buildRounds([user(1), taskResult(2, 'result')]);
    const [failure] = buildRounds([user(1), taskResult(2, 'failure')]);
    expect(isRoundClosed(result!, [])).toBe(true);
    expect(isRoundClosed(failure!, [])).toBe(true);
  });

  it('该轮派出的 run 已终态 → 闭环（无 Bot 文本也可以）', () => {
    const [round] = buildRounds([user(1)]);
    expect(isRoundClosed(round!, [run('run_1', 'completed', ['msg_1'])])).toBe(true);
    expect(isRoundClosed(round!, [run('run_1', 'failed', ['msg_1'], 'task')])).toBe(true);
  });

  it('无 Bot 回复也无终态 run → 未闭环', () => {
    const [round] = buildRounds([user(1)]);
    expect(isRoundClosed(round!, [])).toBe(false);
    expect(isRoundClosed(round!, [run('run_1', 'cancelled', ['msg_other'])])).toBe(false);
  });

  it('任务过程进度（interim）不算 Bot 回复', () => {
    const progress = bot(2, '进度 50%', {
      content: { text: '进度 50%', origin: 'task', taskId: 'run_t1', interim: true },
      runId: 'run_t1',
    });
    const [round] = buildRounds([user(1), progress]);
    expect(isRoundClosed(round!, [])).toBe(false);
  });

  it('进行中的对话轮 / 任务 run → 未闭环（即使已有 Bot 回复）', () => {
    const [round] = buildRounds([user(1), bot(2)]);
    expect(isRoundClosed(round!, [run('run_1', 'running', ['msg_1'])])).toBe(false);
    expect(isRoundClosed(round!, [run('run_t', 'running', ['msg_1'], 'task')])).toBe(false);
  });

  it('问题卡待答（conversation_question / task_question）→ 未闭环；有 answer 后闭环', () => {
    const [pending] = buildRounds([user(1), bot(2), question(3)]);
    expect(isRoundClosed(pending!, [])).toBe(false);
    const [taskPending] = buildRounds([user(1), bot(2), taskQuestion(3)]);
    expect(isRoundClosed(taskPending!, [])).toBe(false);
    const [answered] = buildRounds([user(1), bot(2), question(3, '选 A')]);
    expect(isRoundClosed(answered!, [])).toBe(true);
    const [taskAnswered] = buildRounds([user(1), bot(2), taskQuestion(3, '非洲')]);
    expect(isRoundClosed(taskAnswered!, [])).toBe(true);
  });

  it('快照开头的非 user 行只并入范围，不作为闭环证据（旧 run 不能误判本轮闭环）', () => {
    const messages = [bot(1), user(2)];
    const [round] = buildRounds(messages);
    expect(round!.messageIds).toEqual(['msg_1', 'msg_2']);
    expect(round!.evidenceMessageIds).toEqual(['msg_2']);
    // 前一条 Bot 消息是上一轮（marker 之前 / 未覆盖残留）的旧 run 触发消息：
    // 它终态不能替本轮的用户消息作证。
    expect(isRoundClosed(round!, [run('run_old', 'completed', ['msg_1'])])).toBe(false);
    const result = plan(messages, [run('run_old', 'completed', ['msg_1'])]);
    expect(result.endSeq).toBe(0);
    expect(result.rounds).toBe(0);
    // 本轮自己的 user 消息命中的终态 run 才是证据。
    expect(isRoundClosed(round!, [run('run_new', 'completed', ['msg_2'])])).toBe(true);
  });

  it('放弃阈值按本轮 user 消息的时间算，不被更早的 leading 行带偏', () => {
    const old = BASE;
    const recent = BASE + 23 * HOUR;
    // leading 系统事件是 25 小时前的残留，但用户这一轮是 23 小时前才开始的
    // （未超过 24h）——必须继续挡住压缩，不能因为 leading 行而判放弃。
    const messages = [systemEvent(1, { createdAt: old }), user(2, { createdAt: recent })];
    const result = plan(messages, [], {
      now: recent + 1 * HOUR,
      abandonedMs: 24 * HOUR,
    });
    expect(result.endSeq).toBe(0);
    expect(result.abandoned).toBe(false);
    // 同一轮超过 24h（从 user 消息起算）才放弃。
    const abandoned = plan(messages, [], {
      now: recent + 24 * HOUR,
      abandonedMs: 24 * HOUR,
    });
    expect(abandoned.endSeq).toBe(2);
    expect(abandoned.abandoned).toBe(true);
  });
});

describe('computeCompactEnd / 可压缩段', () => {
  it('endSeq 落在最后一个闭环轮的最后一条消息（不切半轮）', () => {
    const result = plan([user(1), bot(2), user(3), bot(4)]);
    expect(result.endSeq).toBe(4);
    expect(result.endMessageId).toBe('msg_4');
    expect(result.rounds).toBe(2);
    expect(result.includedMessages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  it('遇未闭环轮停在它之前', () => {
    const result = plan([user(1), bot(2), user(3), bot(4), user(5)]);
    expect(result.endSeq).toBe(4);
    expect(result.rounds).toBe(2);
  });

  it('最早的未闭环轮超过放弃阈值 → 包含它并标 abandoned', () => {
    const old = BASE;
    const result = plan(
      [user(1, { createdAt: old }), bot(2, { createdAt: old }), user(3, { createdAt: old })],
      [],
      {
        now: old + 24 * HOUR + 1,
        abandonedMs: 24 * HOUR,
      },
    );
    expect(result.endSeq).toBe(3);
    expect(result.abandoned).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.abandonedRounds).toHaveLength(1);
    expect(result.abandonedRounds[0]).toMatchObject({
      startSeq: 3,
      endSeq: 3,
      startMessageId: 'msg_3',
    });
  });

  it('未超过放弃阈值的未闭环轮仍然挡住压缩', () => {
    const result = plan([user(1), bot(2), user(3)], [], {
      now: BASE + 23 * HOUR,
      abandonedMs: 24 * HOUR,
    });
    expect(result.endSeq).toBe(2);
    expect(result.abandoned).toBe(false);
  });

  it('keepRecentRounds 从尾部留 N 个闭环轮不压（只影响 endSeq）', () => {
    const messages = [user(1), bot(2), user(3), bot(4), user(5), bot(6)];
    expect(plan(messages, [], { keepRecentRounds: 1 }).endSeq).toBe(4);
    expect(plan(messages, [], { keepRecentRounds: 2 }).endSeq).toBe(2);
    // 闭环轮不足 N 个 → 无可压缩段。
    expect(plan(messages, [], { keepRecentRounds: 3 }).endSeq).toBe(0);
    expect(plan(messages, [], { keepRecentRounds: 4 }).endSeq).toBe(0);
  });

  it('超过 maxRoundsPerJob：更早轮次确定性摘录，模型只看最近 N 轮，标 partial', () => {
    const messages: CompactionMessage[] = [];
    for (let i = 1; i <= 5; i += 1) {
      messages.push(user(i * 2 - 1), bot(i * 2));
    }
    const result = plan(messages, [], { maxRoundsPerJob: 2 });
    expect(result.partial).toBe(true);
    expect(result.rounds).toBe(5);
    expect(result.endSeq).toBe(10);
    expect(result.olderExcerpts).toHaveLength(3);
    expect(result.olderExcerpts[0]).toContain('轮 1');
    expect(result.olderExcerpts[0]).toContain('msg_1');
    expect(result.modelMessages[0]?.seq).toBe(7);
    expect(result.modelMessages.at(-1)?.seq).toBe(10);
  });

  it('marker 之后没有可压缩段时 endSeq = marker', () => {
    const result = plan([], [], { marker: 42 });
    expect(result.endSeq).toBe(42);
    expect(result.rounds).toBe(0);
    expect(result.modelMessages).toEqual([]);
  });

  it('快照开头的非 user 行并入第一轮范围（不单独成轮、不作为闭环证据）', () => {
    const messages = [systemEvent(1), user(2), bot(3)];
    const rounds = buildRounds(messages);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.startSeq).toBe(1);
    const result = plan(messages);
    expect(result.endSeq).toBe(3);
    expect(result.rounds).toBe(1);
  });
});

describe('shouldCompact / 阈值', () => {
  it('轮数达标即触发', () => {
    expect(
      shouldCompact({
        roundsSinceMarker: 50,
        contextTokens: null,
        contextWindow: null,
        maxRounds: 50,
      }),
    ).toBe(true);
    expect(
      shouldCompact({
        roundsSinceMarker: 49,
        contextTokens: null,
        contextWindow: null,
        maxRounds: 50,
      }),
    ).toBe(false);
  });

  it('窗口占比达标即触发', () => {
    expect(
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: 600,
        contextWindow: 1000,
        maxRounds: 50,
        contextRatio: 0.5,
      }),
    ).toBe(true);
    expect(
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: 499,
        contextWindow: 1000,
        maxRounds: 50,
        contextRatio: 0.5,
      }),
    ).toBe(false);
  });

  it('窗口未知（null / ≤ 0）时只按轮数，绝不按占比', () => {
    expect(
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: 999_999,
        contextWindow: null,
        maxRounds: 50,
      }),
    ).toBe(false);
    expect(
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: 999_999,
        contextWindow: 0,
        maxRounds: 50,
      }),
    ).toBe(false);
    expect(
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: null,
        contextWindow: 1000,
        maxRounds: 50,
      }),
    ).toBe(false);
  });

  it('设置值边界兜底：轮数阈值 0 / 负数夹到 1', () => {
    expect(
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: null,
        contextWindow: null,
        maxRounds: 0,
      }),
    ).toBe(true);
    expect(
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: null,
        contextWindow: null,
        maxRounds: -5,
      }),
    ).toBe(true);
  });

  it('设置值边界兜底：占比 ≤ 0 / 非有限数回落默认 0.5，> 1 夹到 1', () => {
    const at = (ratio: number, tokens: number) =>
      shouldCompact({
        roundsSinceMarker: 1,
        contextTokens: tokens,
        contextWindow: 1000,
        maxRounds: 50,
        contextRatio: ratio,
      });
    // 0 / 负数 / NaN 不等于「每次都触发」。
    for (const ratio of [0, -1, Number.NaN]) {
      expect(at(ratio, 1), String(ratio)).toBe(false);
      expect(at(ratio, 600), String(ratio)).toBe(true);
    }
    // > 1 夹到 1：只有满窗才按占比触发。
    expect(at(1.5, 999)).toBe(false);
    expect(at(1.5, 1000)).toBe(true);
  });
});
