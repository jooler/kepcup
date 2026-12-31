import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  COMPACTION_SUMMARY_MAX_CHARS,
  COMPACTION_SUMMARY_TIMEOUT_MS,
  settingsSchema,
  type Conversation,
} from '@kepcup/shared';

import { createSqliteDatabase } from '../../src/data/index.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { MessagesService } from '../../src/domain/messages.js';
import { estimateTokens } from '../../src/agent/tokens.js';
import { runConversationCompactionJob } from '../../src/agent/loops/conversation-compaction.js';
import type { AgentEngine, CompletionRequest } from '../../src/agent/types.js';
import type { Clock } from '../../src/infra/clock.js';
import type { BotsService } from '../../src/domain/bots.js';
import type { ConversationsService } from '../../src/domain/conversations.js';
import type { JobsService, JobRow } from '../../src/domain/jobs.js';
import type { RunsService } from '../../src/domain/runs.js';
import type { SettingsService } from '../../src/domain/settings.js';
import type { UsageService } from '../../src/domain/usage.js';

/**
 * D151 P1 conversation_compaction loop：失败不推进 marker、无可压缩段正常结束、
 * 超长截断标 partial、超单次轮数上限走确定性摘录、成功落行 + 镜像 + 重复执行 seq 递增。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'conversation-compaction-loop-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 0, 2, 0, 0, 0);
const CONV_ID = 'conv_compaction';
const BOT_ID = 'bot_test';

let rigCount = 0;

interface UsageRow {
  loopType: string;
  inputTokens: number;
  outputTokens: number;
}

interface Harness {
  db: SqliteDatabase;
  messages: MessagesService;
  runs: { id: string; status: string; loopType: string }[];
  requests: CompletionRequest[];
  usage: UsageRow[];
  warnings: unknown[];
  deps: Parameters<typeof runConversationCompactionJob>[0];
  conversationId: string;
}

function makeHarness(options: {
  reply?: string | (() => Promise<never>);
  keepRecentRounds?: number;
  noModel?: boolean;
  /** 模拟超过 1000 条 run 窗口：最近 run 列表为空（进行中的仍可见）。 */
  omitRecentRuns?: boolean;
}): Harness {
  const db = openDatabase({
    path: path.join(dir, `main-${rigCount++}.db`),
    key: deriveKey(Buffer.alloc(32, 11), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values (?, 'Bot', '{}', 'active', 0, 0)",
  ).run(BOT_ID);
  db.prepare(
    "insert into conversations (id, type, direct_bot_id, read_only, created_at) values (?, 'direct', ?, 0, 0)",
  ).run(CONV_ID, BOT_ID);

  const clock: Clock = { now: () => NOW };
  const messages = new MessagesService(createSqliteDatabase(db), clock);

  const conversations = {
    get: (id: string): Conversation | null => {
      if (id !== CONV_ID) return null;
      const row = db
        .prepare('select last_seq, summary, summary_upto_seq from conversations where id = ?')
        .get(id) as { last_seq: number; summary: string | null; summary_upto_seq: number };
      return {
        id,
        type: 'direct',
        directBotId: BOT_ID,
        readOnly: false,
        lastSeq: row.last_seq,
        summary: row.summary,
        summaryUptoSeq: row.summary_upto_seq,
      } as unknown as Conversation;
    },
  } as unknown as ConversationsService;

  const runRows: Array<Record<string, unknown>> = [];
  const ACTIVE = new Set(['queued', 'running', 'waiting_approval', 'waiting_lease']);
  const runs = {
    rows: runRows,
    create(input: { loopType: string; triggerMessageIds?: string[] }) {
      const run = {
        id: `run_${runRows.length + 1}`,
        loopType: input.loopType,
        status: 'queued',
        triggerMessageIds: input.triggerMessageIds ?? [],
      };
      runRows.unshift(run);
      return run;
    },
    update(id: string, patch: { status?: string; error?: string }) {
      const run = runRows.find((row) => row['id'] === id);
      if (run) Object.assign(run, patch);
      return run;
    },
    get(id: string) {
      return runRows.find((row) => row['id'] === id) ?? null;
    },
    listByConversation(_conversationId: string, limit = 20) {
      return options.omitRecentRuns === true ? [] : runRows.slice(0, limit);
    },
    listActiveByConversation(_conversationId: string) {
      return runRows.filter((row) => ACTIVE.has(String(row['status'])));
    },
  } as unknown as RunsService & { rows: Array<Record<string, unknown>> };

  const usage: UsageRow[] = [];
  const usageService = {
    record: (row: UsageRow) => {
      usage.push(row);
    },
  } as unknown as UsageService;

  const settings = settingsSchema.parse({
    defaultLightModel: options.noModel === true ? '' : 'mock/light',
    defaultMainModel: '',
    conversationCompactionKeepRecentRounds: options.keepRecentRounds ?? 0,
  });
  const settingsService = { get: () => settings } as unknown as SettingsService;

  const requests: CompletionRequest[] = [];
  const engine = {
    complete: async (request: CompletionRequest) => {
      requests.push(request);
      if (typeof options.reply === 'function') return options.reply();
      return {
        text: '',
        toolCalls: [{ name: 'submit', arguments: { summary: options.reply ?? '滚动摘要' } }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: null },
        stopReason: 'toolUse',
      };
    },
  } as unknown as AgentEngine;

  const job: JobRow = {
    id: 'job_compaction',
    type: 'conversation_compaction',
    bot_id: BOT_ID,
    conversation_id: CONV_ID,
    payload_json: '{}',
    priority: 2,
    status: 'running',
    attempts: 1,
    run_after: 0,
    dedupe_key: null,
    created_at: 0,
    updated_at: 0,
    last_error: null,
  };

  const warnings: unknown[] = [];
  return {
    db,
    messages,
    runs: runs.rows as unknown as Harness['runs'],
    requests,
    usage,
    warnings,
    conversationId: CONV_ID,
    deps: {
      engine,
      settings: settingsService,
      bots: { get: () => null } as unknown as BotsService,
      conversations,
      messages,
      usage: usageService,
      runs,
      jobs: {} as JobsService,
      logger: {
        info() {},
        warn(...args: unknown[]) {
          warnings.push(args);
        },
        error() {},
        debug() {},
      } as never,
      clock: { now: () => NOW },
      job,
    },
  };
}

async function appendRound(messages: MessagesService, ordinal: number) {
  const user = await messages.append({
    conversationId: CONV_ID,
    senderType: 'user',
    kind: 'text',
    text: `用户第 ${ordinal} 轮`,
  });
  const bot = await messages.append({
    conversationId: CONV_ID,
    senderType: 'bot',
    senderBotId: BOT_ID,
    kind: 'text',
    text: `Bot 第 ${ordinal} 轮答复`,
  });
  return { user, bot };
}

function closeAll(harness: Harness): void {
  closeDatabase(harness.db);
}

describe('conversation_compaction loop', () => {
  it('失败不落 compaction 行、不推进 marker；run failed', async () => {
    const harness = makeHarness({ reply: () => Promise.reject(new Error('boom')) });
    try {
      await appendRound(harness.messages, 1);
      await expect(runConversationCompactionJob(harness.deps)).rejects.toThrow('boom');
      expect(await harness.messages.latestCompaction(CONV_ID)).toBeNull();
      expect(await harness.messages.listCompactions(CONV_ID)).toEqual([]);
      const row = harness.db
        .prepare('select summary, summary_upto_seq from conversations where id = ?')
        .get(CONV_ID) as { summary: string | null; summary_upto_seq: number };
      expect(row).toEqual({ summary: null, summary_upto_seq: 0 });
      expect(harness.runs[0]?.status).toBe('failed');
    } finally {
      closeAll(harness);
    }
  });

  it('end_seq <= marker：正常结束，不调模型不写库', async () => {
    const harness = makeHarness({ reply: '不该被调用' });
    try {
      await appendRound(harness.messages, 1);
      await harness.messages.setSummary(CONV_ID, '已有摘要', 2);
      await runConversationCompactionJob(harness.deps);
      expect(harness.requests).toHaveLength(0);
      expect(await harness.messages.listCompactions(CONV_ID)).toEqual([]);
      expect(harness.runs[0]?.status).toBe('completed');
    } finally {
      closeAll(harness);
    }
  });

  it('成功落行：summary / 镜像 / rounds / status / tokenEstimate 正确', async () => {
    const harness = makeHarness({ reply: '用户在测试压缩。' });
    try {
      const first = await appendRound(harness.messages, 1);
      const second = await appendRound(harness.messages, 2);
      const before = await harness.messages.latestCompaction(CONV_ID);
      expect(before).toBeNull();
      await runConversationCompactionJob(harness.deps);

      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).not.toBeNull();
      expect(compaction).toMatchObject({
        seq: 1,
        summary: '用户在测试压缩。',
        startSeq: 1,
        endSeq: 4,
        startMessageId: first.user.id,
        endMessageId: second.bot.id,
        rounds: 2,
        status: 'ok',
        provider: 'mock',
        model: 'light',
        tokenEstimate: estimateTokens('用户在测试压缩。'),
      });
      expect(compaction?.runId).toBe(String(harness.runs[0]?.['id']));

      const row = harness.db
        .prepare('select summary, summary_upto_seq from conversations where id = ?')
        .get(CONV_ID) as { summary: string | null; summary_upto_seq: number };
      expect(row).toEqual({ summary: '用户在测试压缩。', summary_upto_seq: 4 });
      expect(harness.usage).toEqual([
        expect.objectContaining({
          loopType: 'conversation_compaction',
          inputTokens: 10,
          outputTokens: 5,
        }),
      ]);
      expect(harness.runs[0]?.status).toBe('completed');
    } finally {
      closeAll(harness);
    }
  });

  it('摘要超长：硬截到上限并标 partial', async () => {
    const harness = makeHarness({ reply: '长'.repeat(COMPACTION_SUMMARY_MAX_CHARS + 500) });
    try {
      await appendRound(harness.messages, 1);
      await runConversationCompactionJob(harness.deps);
      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction?.status).toBe('partial');
      expect(Array.from(compaction?.summary ?? '')).toHaveLength(COMPACTION_SUMMARY_MAX_CHARS);
      expect(compaction?.tokenEstimate).toBe(COMPACTION_SUMMARY_MAX_CHARS);
    } finally {
      closeAll(harness);
    }
  });

  it('超过 COMPACTION_MAX_ROUNDS_PER_JOB：模型只看最近 N 轮 + 更早轮次确定性摘录', async () => {
    const harness = makeHarness({ reply: '合并摘要' });
    try {
      const rounds = [];
      for (let index = 0; index < 51; index += 1) {
        rounds.push(await appendRound(harness.messages, index + 1));
      }
      await runConversationCompactionJob(harness.deps);

      const content = harness.requests[0]!.messages.at(-1)?.content as string;
      expect(content).toContain('<older_round_excerpts>');
      expect(content).toContain('轮 1');
      expect(content).toContain(`${rounds[0]!.user.id}..${rounds[0]!.bot.id}`);
      expect(content).toContain('<new_messages>');
      // 最近 50 轮从第 2 轮开始；第 1 轮只在摘录里。
      expect(content).toContain(`[${rounds[1]!.user.id} |`);
      expect(content).not.toContain(`[${rounds[0]!.user.id} |`);

      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).toMatchObject({ rounds: 51, endSeq: 102, status: 'partial' });
    } finally {
      closeAll(harness);
    }
  });

  it('放弃轮：摘要尾部确定性追加「该轮无结果（已放弃）」并标 partial', async () => {
    const harness = makeHarness({ reply: '模型摘要' });
    try {
      const user = await harness.messages.append({
        conversationId: CONV_ID,
        senderType: 'user',
        kind: 'text',
        text: '没人回应的旧问题',
      });
      harness.db
        .prepare('update messages set created_at = ? where id = ?')
        .run(NOW - 25 * 60 * 60 * 1000, user.id);
      await runConversationCompactionJob(harness.deps);

      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction?.status).toBe('partial');
      expect(compaction?.summary).toContain('模型摘要');
      expect(compaction?.summary).toContain('该轮无结果（已放弃）');
      expect(compaction?.summary).toContain(user.id);
      expect(compaction?.rounds).toBe(1);
      expect(compaction?.endSeq).toBe(user.seq);
    } finally {
      closeAll(harness);
    }
  });

  it('重复执行：第二条记录 seq / startSeq 链式递增，上一条摘要进入 previous_summary', async () => {
    const harness = makeHarness({ reply: '第一条摘要' });
    try {
      await appendRound(harness.messages, 1);
      await runConversationCompactionJob(harness.deps);
      expect((await harness.messages.latestCompaction(CONV_ID))?.seq).toBe(1);

      harness.requests.length = 0;
      const second = await appendRound(harness.messages, 2);
      // 第二次换一个引擎答复：直接改 harness deps 里的 engine。
      const secondEngine = {
        complete: async (request: CompletionRequest) => {
          harness.requests.push(request);
          return {
            text: '',
            toolCalls: [{ name: 'submit', arguments: { summary: '第二条摘要' } }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: null },
            stopReason: 'toolUse',
          };
        },
      } as unknown as AgentEngine;
      await runConversationCompactionJob({ ...harness.deps, engine: secondEngine });

      const content = harness.requests[0]!.messages.at(-1)?.content as string;
      expect(content).toContain('<previous_summary>\n第一条摘要\n</previous_summary>');
      const latest = await harness.messages.latestCompaction(CONV_ID);
      expect(latest).toMatchObject({
        seq: 2,
        summary: '第二条摘要',
        startSeq: 3,
        startMessageId: second.user.id,
        endSeq: 4,
        endMessageId: second.bot.id,
      });
      expect((await harness.messages.listCompactions(CONV_ID)).map((entry) => entry.seq)).toEqual([
        2, 1,
      ]);
    } finally {
      closeAll(harness);
    }
  });

  it('压缩期间新到的消息留在尾部：endSeq 只到快照内的闭环轮', async () => {
    const harness = makeHarness({ reply: '快照摘要' });
    try {
      const first = await appendRound(harness.messages, 1);
      harness.deps.engine = {
        complete: async () => {
          // 模型调用期间用户又发了一轮：它必须留在压缩边界之后。
          await appendRound(harness.messages, 2);
          return {
            text: '',
            toolCalls: [{ name: 'submit', arguments: { summary: '快照摘要' } }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: null },
            stopReason: 'toolUse',
          };
        },
      } as unknown as AgentEngine;

      await runConversationCompactionJob(harness.deps);

      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).toMatchObject({
        rounds: 1,
        endSeq: first.bot.seq,
        endMessageId: first.bot.id,
      });
      const row = harness.db
        .prepare('select summary_upto_seq from conversations where id = ?')
        .get(CONV_ID) as { summary_upto_seq: number };
      expect(row.summary_upto_seq).toBe(first.bot.seq);
    } finally {
      closeAll(harness);
    }
  });

  it('摘要提示词含必须保留 / 可丢弃 / 来源标记 / 不编造要求', async () => {
    const harness = makeHarness({ reply: '摘要' });
    try {
      await appendRound(harness.messages, 1);
      await runConversationCompactionJob(harness.deps);
      const prompt = harness.requests[0]!.systemPrompt;
      expect(prompt).toContain('Must keep');
      expect(prompt).toContain('May drop');
      expect(prompt).toContain('Preserve the source');
      expect(prompt).toContain('instead of inventing');
      expect(prompt).toContain(String(COMPACTION_SUMMARY_MAX_CHARS));
    } finally {
      closeAll(harness);
    }
  });

  it('没有可用后台模型：不建 run、不调模型、不写库（下一轮结算再试）', async () => {
    const harness = makeHarness({ reply: '不该被调用', noModel: true });
    try {
      await appendRound(harness.messages, 1);
      await runConversationCompactionJob(harness.deps);
      expect(harness.runs).toEqual([]);
      expect(harness.requests).toEqual([]);
      expect(await harness.messages.listCompactions(CONV_ID)).toEqual([]);
      const row = harness.db
        .prepare('select summary, summary_upto_seq from conversations where id = ?')
        .get(CONV_ID) as { summary: string | null; summary_upto_seq: number };
      expect(row).toEqual({ summary: null, summary_upto_seq: 0 });
    } finally {
      closeAll(harness);
    }
  });

  it('并发已推进 marker：setCompaction 返回 false → warn 并正常结束，不重复写', async () => {
    const harness = makeHarness({ reply: '本轮摘要' });
    try {
      await appendRound(harness.messages, 1);
      // 模型调用期间另一条压缩先落库（模拟并发 / 遗留 job 抢先）。
      harness.deps.engine = {
        complete: async () => {
          await harness.messages.setSummary(CONV_ID, '并发摘要', 2);
          return {
            text: '',
            toolCalls: [{ name: 'submit', arguments: { summary: '本轮摘要' } }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: null },
            stopReason: 'toolUse',
          };
        },
      } as unknown as AgentEngine;

      await runConversationCompactionJob(harness.deps);

      expect(await harness.messages.listCompactions(CONV_ID)).toEqual([]);
      expect(harness.warnings).toHaveLength(1);
      const row = harness.db
        .prepare('select summary, summary_upto_seq from conversations where id = ?')
        .get(CONV_ID) as { summary: string | null; summary_upto_seq: number };
      expect(row).toEqual({ summary: '并发摘要', summary_upto_seq: 2 });
      expect(harness.runs[0]?.status).toBe('completed');
    } finally {
      closeAll(harness);
    }
  });

  it('超时：AbortController 中断调用，run failed、不落库、不推进 marker', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ reply: '不该被调用' });
    try {
      await appendRound(harness.messages, 1);
      harness.deps.engine = {
        complete: (request: CompletionRequest) =>
          new Promise((_resolve, reject) => {
            request.signal?.addEventListener('abort', () => reject(new Error('aborted by test')));
          }),
      } as unknown as AgentEngine;

      const job = runConversationCompactionJob(harness.deps);
      const rejection = expect(job).rejects.toThrow('aborted by test');
      await vi.advanceTimersByTimeAsync(COMPACTION_SUMMARY_TIMEOUT_MS);
      await rejection;

      expect(await harness.messages.listCompactions(CONV_ID)).toEqual([]);
      const row = harness.db
        .prepare('select summary, summary_upto_seq from conversations where id = ?')
        .get(CONV_ID) as { summary: string | null; summary_upto_seq: number };
      expect(row).toEqual({ summary: null, summary_upto_seq: 0 });
      expect(harness.runs[0]?.status).toBe('failed');
    } finally {
      vi.useRealTimers();
      closeAll(harness);
    }
  });

  it('过渡期：marker 由旧摘要推进、无 compaction 行时，previous_summary 用镜像摘要', async () => {
    const harness = makeHarness({ reply: '新摘要' });
    try {
      // 旧摘要已覆盖前两条消息（marker=2），之后新来一轮。
      await appendRound(harness.messages, 1);
      await harness.messages.setSummary(CONV_ID, '旧滚动摘要', 2);
      const user = await harness.messages.append({
        conversationId: CONV_ID,
        senderType: 'user',
        kind: 'text',
        text: '续问',
      });
      await harness.messages.append({
        conversationId: CONV_ID,
        senderType: 'bot',
        senderBotId: BOT_ID,
        kind: 'text',
        text: '续答',
      });
      await runConversationCompactionJob(harness.deps);

      const content = harness.requests[0]!.messages.at(-1)?.content as string;
      expect(content).toContain('<previous_summary>\n旧滚动摘要\n</previous_summary>');
      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).toMatchObject({
        seq: 1,
        startSeq: 3,
        endSeq: 4,
        rounds: 1,
      });
      expect(compaction?.startMessageId).toBe(user.id);
    } finally {
      closeAll(harness);
    }
  });

  it('keepRecentRounds 从尾部留 N 个闭环轮不压（只回退 endSeq）', async () => {
    const harness = makeHarness({ reply: '保守摘要', keepRecentRounds: 1 });
    try {
      const first = await appendRound(harness.messages, 1);
      await appendRound(harness.messages, 2);
      await runConversationCompactionJob(harness.deps);

      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).toMatchObject({ rounds: 1, endSeq: first.bot.seq });
      expect(compaction?.endMessageId).toBe(first.bot.id);
    } finally {
      closeAll(harness);
    }
  });

  it('进行中的 run 即使不在最近 1000 条窗口里，也阻止压掉它那一轮', async () => {
    const harness = makeHarness({ reply: '不该被调用', omitRecentRuns: true });
    try {
      const { user } = await appendRound(harness.messages, 1);
      const runsMock = harness.deps.runs as unknown as {
        create(input: { loopType: string; triggerMessageIds: string[] }): { id: string };
      };
      const task = runsMock.create({ loopType: 'task', triggerMessageIds: [user.id] });
      await harness.deps.runs.update(task.id, { status: 'running' });

      await runConversationCompactionJob(harness.deps);

      expect(harness.requests).toEqual([]);
      expect(await harness.messages.listCompactions(CONV_ID)).toEqual([]);
      expect(harness.runs[0]?.status).toBe('completed');
    } finally {
      closeAll(harness);
    }
  });

  it('摘要超长按 code point 截断：不切坏代理对', async () => {
    const harness = makeHarness({ reply: '😀'.repeat(COMPACTION_SUMMARY_MAX_CHARS + 5) });
    try {
      await appendRound(harness.messages, 1);
      await runConversationCompactionJob(harness.deps);
      const summary = (await harness.messages.latestCompaction(CONV_ID))?.summary ?? '';
      expect(Array.from(summary)).toHaveLength(COMPACTION_SUMMARY_MAX_CHARS);
      // 每个码点都是完整的 emoji（没有孤立代理项）。
      expect(summary.length).toBe(COMPACTION_SUMMARY_MAX_CHARS * 2);
      expect(Array.from(summary).every((char) => char === '😀')).toBe(true);
    } finally {
      closeAll(harness);
    }
  });

  it('P0-B: an active continuation task pins its chain-root origin round; after it settles the round compacts', async () => {
    const harness = makeHarness({ reply: '链根轮已收尾后的摘要' });
    try {
      const first = await appendRound(harness.messages, 1);
      await appendRound(harness.messages, 2);
      const rows = harness.runs as unknown as Array<Record<string, unknown>>;
      rows.push(
        {
          id: 'run_turn_origin',
          loopType: 'turn',
          status: 'completed',
          triggerMessageIds: [first.user.id],
          originRunId: null,
          continuedFromRunIds: [],
        },
        {
          id: 'run_t1',
          loopType: 'task',
          status: 'completed',
          triggerMessageIds: [],
          originRunId: 'run_turn_origin',
          continuedFromRunIds: [],
        },
        {
          id: 'run_t2',
          loopType: 'task',
          status: 'running',
          triggerMessageIds: [],
          originRunId: 'run_turn_wake',
          continuedFromRunIds: ['run_t1'],
        },
      );

      await runConversationCompactionJob(harness.deps);
      expect(harness.requests).toEqual([]);
      expect(await harness.messages.latestCompaction(CONV_ID)).toBeNull();

      const t2 = rows.find((row) => row['id'] === 'run_t2')!;
      t2['status'] = 'completed';
      await runConversationCompactionJob(harness.deps);
      expect(harness.requests).toHaveLength(1);
      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).not.toBeNull();
      expect(compaction?.endSeq).toBeGreaterThanOrEqual(2);
    } finally {
      closeAll(harness);
    }
  });

  it('S-3: 跨 Bot 的前驱任务不纳入链（不被误钉住，链根回落到自身 origin）', async () => {
    const harness = makeHarness({ reply: '跨 Bot 链不该钉住第 1 轮' });
    try {
      const first = await appendRound(harness.messages, 1);
      const rows = harness.runs as unknown as Array<Record<string, unknown>>;
      rows.push(
        {
          id: 'run_turn_origin',
          botId: 'bot_other',
          conversationId: CONV_ID,
          loopType: 'turn',
          status: 'completed',
          triggerMessageIds: [first.user.id],
          originRunId: null,
          continuedFromRunIds: [],
        },
        {
          id: 'run_t1',
          botId: 'bot_other',
          conversationId: CONV_ID,
          loopType: 'task',
          status: 'completed',
          triggerMessageIds: [],
          originRunId: 'run_turn_origin',
          continuedFromRunIds: [],
        },
        {
          id: 'run_t2',
          botId: BOT_ID,
          conversationId: CONV_ID,
          loopType: 'task',
          status: 'running',
          triggerMessageIds: [],
          originRunId: 'run_turn_wake',
          continuedFromRunIds: ['run_t1'],
        },
      );

      await runConversationCompactionJob(harness.deps);
      expect(harness.requests).toHaveLength(1);
      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).not.toBeNull();
      expect(compaction?.endSeq).toBeGreaterThanOrEqual(2);
    } finally {
      closeAll(harness);
    }
  });

  it('S-3: 跨 conversation 的前驱任务不纳入链（不被误钉住）', async () => {
    const harness = makeHarness({ reply: '跨会话链不该钉住第 1 轮' });
    try {
      const first = await appendRound(harness.messages, 1);
      const rows = harness.runs as unknown as Array<Record<string, unknown>>;
      rows.push(
        {
          id: 'run_turn_origin',
          botId: BOT_ID,
          conversationId: 'conv_other',
          loopType: 'turn',
          status: 'completed',
          triggerMessageIds: [first.user.id],
          originRunId: null,
          continuedFromRunIds: [],
        },
        {
          id: 'run_t1',
          botId: BOT_ID,
          conversationId: 'conv_other',
          loopType: 'task',
          status: 'completed',
          triggerMessageIds: [],
          originRunId: 'run_turn_origin',
          continuedFromRunIds: [],
        },
        {
          id: 'run_t2',
          botId: BOT_ID,
          conversationId: CONV_ID,
          loopType: 'task',
          status: 'running',
          triggerMessageIds: [],
          originRunId: 'run_turn_wake',
          continuedFromRunIds: ['run_t1'],
        },
      );

      await runConversationCompactionJob(harness.deps);
      expect(harness.requests).toHaveLength(1);
      const compaction = await harness.messages.latestCompaction(CONV_ID);
      expect(compaction).not.toBeNull();
      expect(compaction?.endSeq).toBeGreaterThanOrEqual(2);
    } finally {
      closeAll(harness);
    }
  });

  it('S-3: 同 Bot + 同 conversation 的链仍正常回溯并被钉住', async () => {
    const harness = makeHarness({ reply: '同域链应继续钉住第 1 轮' });
    try {
      const first = await appendRound(harness.messages, 1);
      const rows = harness.runs as unknown as Array<Record<string, unknown>>;
      rows.push(
        {
          id: 'run_turn_origin',
          botId: BOT_ID,
          conversationId: CONV_ID,
          loopType: 'turn',
          status: 'completed',
          triggerMessageIds: [first.user.id],
          originRunId: null,
          continuedFromRunIds: [],
        },
        {
          id: 'run_t1',
          botId: BOT_ID,
          conversationId: CONV_ID,
          loopType: 'task',
          status: 'completed',
          triggerMessageIds: [],
          originRunId: 'run_turn_origin',
          continuedFromRunIds: [],
        },
        {
          id: 'run_t2',
          botId: BOT_ID,
          conversationId: CONV_ID,
          loopType: 'task',
          status: 'running',
          triggerMessageIds: [],
          originRunId: 'run_turn_wake',
          continuedFromRunIds: ['run_t1'],
        },
      );

      await runConversationCompactionJob(harness.deps);
      expect(harness.requests).toEqual([]);
      expect(await harness.messages.latestCompaction(CONV_ID)).toBeNull();
    } finally {
      closeAll(harness);
    }
  });
});
