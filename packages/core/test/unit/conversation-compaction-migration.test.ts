import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteDatabase } from '../../src/data/index.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import {
  MessagesService,
  type AppendMessageInput,
  type SetCompactionInput,
} from '../../src/domain/messages.js';
import type { Clock } from '../../src/infra/clock.js';

/**
 * D151 P0：conversation_compactions 迁移 + MessagesService 压缩记录 / 轮次计数。
 * 行为（压缩 loop、上下文装配）不在本测试范围。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'conversation-compactions-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Rig {
  db: SqliteDatabase;
  messages: MessagesService;
  conversationId: string;
}

let rigCount = 0;

function makeRig(): Rig {
  const db = openDatabase({
    path: path.join(dir, `main-${rigCount++}.db`),
    key: deriveKey(Buffer.alloc(32, 11), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_test', 'Bot', '{}', 'active', 0, 0)",
  ).run();
  const conversationId = `conv_${rigCount}`;
  db.prepare(
    "insert into conversations (id, type, direct_bot_id, read_only, created_at) values (?, 'direct', 'bot_test', 0, 0)",
  ).run(conversationId);
  let tick = 0;
  const clock: Clock = { now: () => 1_000_000 + tick++ };
  return { db, messages: new MessagesService(createSqliteDatabase(db), clock), conversationId };
}

async function withRig(fn: (rig: Rig) => void | Promise<void>): Promise<void> {
  const rig = makeRig();
  try {
    await fn(rig);
  } finally {
    closeDatabase(rig.db);
  }
}

async function appendUser(rig: Rig, text: string) {
  return await rig.messages.append({
    conversationId: rig.conversationId,
    senderType: 'user',
    kind: 'text',
    text,
  });
}

function compactionInput(
  conversationId: string,
  overrides: Partial<SetCompactionInput> = {},
): SetCompactionInput {
  return {
    conversationId,
    seq: 1,
    summary: 'summary 1',
    startSeq: 1,
    endSeq: 5,
    startMessageId: 'msg_a',
    endMessageId: 'msg_b',
    rounds: 2,
    tokenEstimate: 120,
    provider: 'openai',
    model: 'gpt-test',
    runId: 'run_compaction',
    status: 'ok',
    ...overrides,
  };
}

function conversationRow(db: SqliteDatabase, conversationId: string) {
  return db
    .prepare('select summary, summary_upto_seq from conversations where id = ?')
    .get(conversationId);
}

function compactionCount(db: SqliteDatabase, conversationId: string): number {
  return (
    db
      .prepare('select count(*) as n from conversation_compactions where conversation_id = ?')
      .get(conversationId) as { n: number }
  ).n;
}

describe('0089 conversation_compactions migration', () => {
  it('creates the table, indexes and CHECK, and round-trips a row', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      const columns = (
        db.prepare('pragma table_info(conversation_compactions)').all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(columns).toEqual([
        'id',
        'conversation_id',
        'seq',
        'summary',
        'start_seq',
        'end_seq',
        'start_message_id',
        'end_message_id',
        'rounds',
        'token_estimate',
        'provider',
        'model',
        'run_id',
        'status',
        'created_at',
      ]);

      const indexes = (
        db
          .prepare(
            "select name from sqlite_master where type = 'index' and tbl_name = 'conversation_compactions' and name not like 'sqlite_autoindex%' order by name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toEqual(['conversation_compactions_recent', 'conversation_compactions_seq']);

      db.prepare(
        `insert into conversation_compactions
           (id, conversation_id, seq, summary, start_seq, end_seq, start_message_id,
            end_message_id, rounds, token_estimate, provider, model, run_id, status, created_at)
         values ('cc_one', ?, 1, '摘要', 1, 7, 'msg_start', 'msg_end', 3, 88, 'openai', 'gpt-test',
                 'run_1', 'partial', 1234)`,
      ).run(conversationId);

      expect(await messages.latestCompaction(conversationId)).toEqual({
        id: 'cc_one',
        conversationId,
        seq: 1,
        summary: '摘要',
        startSeq: 1,
        endSeq: 7,
        startMessageId: 'msg_start',
        endMessageId: 'msg_end',
        rounds: 3,
        tokenEstimate: 88,
        provider: 'openai',
        model: 'gpt-test',
        runId: 'run_1',
        status: 'partial',
        createdAt: 1234,
      });

      expect(() =>
        db
          .prepare(
            `insert into conversation_compactions
               (id, conversation_id, seq, summary, start_seq, end_seq, status, created_at)
             values ('cc_bad', ?, 2, 'x', 8, 9, 'failed', 1)`,
          )
          .run(conversationId),
      ).toThrow();
    });
  });

  it('declares only the conversation FK (cascade) and leaves message ids unconstrained', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      const fks = db.prepare('pragma foreign_key_list(conversation_compactions)').all() as Array<{
        from: string;
        table: string;
        on_delete: string;
      }>;
      // start_message_id / end_message_id deliberately have no FK: the ids must
      // survive message deletion for audit / lookups.
      expect(fks).toHaveLength(1);
      expect(fks[0]).toMatchObject({
        from: 'conversation_id',
        table: 'conversations',
        on_delete: 'CASCADE',
      });

      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { startMessageId: 'msg_gone', endMessageId: 'msg_gone' }),
        ),
      ).toBe(true);
      expect(compactionCount(db, conversationId)).toBe(1);

      // Deleting the conversation removes its compaction rows (docs/dev/03-data-model.md
      // 删除级联: conversation-scoped rows cascade with the conversation).
      db.prepare('delete from conversations where id = ?').run(conversationId);
      expect(compactionCount(db, conversationId)).toBe(0);
    });
  });

  it('setCompaction writes the record and the conversation mirror in one transaction', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      const user = await appendUser({ db, messages, conversationId }, '第一条');
      const bot = await messages.append({
        conversationId,
        senderType: 'bot',
        kind: 'text',
        text: '回复',
        senderBotId: 'bot_test',
      });

      expect(
        await messages.setCompaction(
          compactionInput(conversationId, {
            startSeq: user.seq,
            endSeq: bot.seq,
            startMessageId: user.id,
            endMessageId: bot.id,
            summary: '滚动摘要',
          }),
        ),
      ).toBe(true);

      expect(conversationRow(db, conversationId)).toEqual({
        summary: '滚动摘要',
        summary_upto_seq: bot.seq,
      });
      expect(await messages.latestCompaction(conversationId)).toMatchObject({
        seq: 1,
        summary: '滚动摘要',
        startSeq: user.seq,
        endSeq: bot.seq,
        startMessageId: user.id,
        endMessageId: bot.id,
        status: 'ok',
      });
    });
  });

  it('rejects an unknown conversation with NOT_FOUND and writes nothing', async () => {
    await withRig(async ({ db, messages }) => {
      await expect(messages.setCompaction(compactionInput('conv_missing'))).rejects.toThrow(
        /does not exist/,
      );
      expect(compactionCount(db, 'conv_missing')).toBe(0);
    });
  });

  it('advances a legacy summary marker (no compaction rows yet) and rejects the covered range', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      // Transition period: an existing rolling summary already advanced the marker.
      await messages.setSummary(conversationId, '旧摘要', 3);

      expect(await messages.setCompaction(compactionInput(conversationId, { endSeq: 3 }))).toBe(
        false,
      );
      expect(compactionCount(db, conversationId)).toBe(0);
      expect(await messages.latestCompaction(conversationId)).toBeNull();
      expect(conversationRow(db, conversationId)).toEqual({
        summary: '旧摘要',
        summary_upto_seq: 3,
      });

      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { seq: 1, startSeq: 4, endSeq: 8, summary: '新摘要' }),
        ),
      ).toBe(true);
      expect(await messages.latestCompaction(conversationId)).toMatchObject({
        seq: 1,
        startSeq: 4,
        endSeq: 8,
        summary: '新摘要',
      });
      expect(conversationRow(db, conversationId)).toEqual({
        summary: '新摘要',
        summary_upto_seq: 8,
      });
    });
  });

  it('keeps records scoped to their conversation', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      db.prepare(
        "insert into conversations (id, type, direct_bot_id, read_only, created_at) values ('conv_other', 'direct', 'bot_test', 1, 0)",
      ).run();

      expect(
        await messages.setCompaction(compactionInput(conversationId, { endSeq: 5, summary: 's1' })),
      ).toBe(true);
      expect(
        await messages.setCompaction(
          compactionInput('conv_other', { endSeq: 3, summary: 'other' }),
        ),
      ).toBe(true);

      expect((await messages.latestCompaction(conversationId))?.summary).toBe('s1');
      expect((await messages.latestCompaction('conv_other'))?.summary).toBe('other');
      expect((await messages.listCompactions(conversationId)).map((row) => row.summary)).toEqual([
        's1',
      ]);
      expect((await messages.listCompactions('conv_other')).map((row) => row.summary)).toEqual([
        'other',
      ]);
      expect(conversationRow(db, conversationId)).toEqual({ summary: 's1', summary_upto_seq: 5 });
      expect(conversationRow(db, 'conv_other')).toEqual({ summary: 'other', summary_upto_seq: 3 });
    });
  });

  it('returns false and writes nothing when endSeq is at or below the current marker', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      expect(await messages.setCompaction(compactionInput(conversationId, { endSeq: 5 }))).toBe(
        true,
      );

      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { seq: 2, endSeq: 5, summary: '重复覆盖' }),
        ),
      ).toBe(false);
      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { seq: 2, endSeq: 4, summary: '更旧区间' }),
        ),
      ).toBe(false);

      expect(compactionCount(db, conversationId)).toBe(1);
      expect(conversationRow(db, conversationId)).toEqual({
        summary: 'summary 1',
        summary_upto_seq: 5,
      });
    });
  });

  it('rolls the whole transaction back on a duplicate (conversation_id, seq)', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { endSeq: 5, summary: 'summary 1' }),
        ),
      ).toBe(true);

      // endSeq 已越过 marker，因此会走到 insert；唯一索引拒绝后镜像必须保持原值。
      await expect(
        (async () =>
          messages.setCompaction(
            compactionInput(conversationId, { endSeq: 9, summary: 'summary 2' }),
          ))(),
      ).rejects.toThrow();

      expect(compactionCount(db, conversationId)).toBe(1);
      expect(conversationRow(db, conversationId)).toEqual({
        summary: 'summary 1',
        summary_upto_seq: 5,
      });
      expect(await messages.latestCompaction(conversationId)).toMatchObject({
        seq: 1,
        summary: 'summary 1',
        endSeq: 5,
      });
    });
  });

  it('latestCompaction / listCompactions order by seq desc', async () => {
    await withRig(async ({ messages, conversationId }) => {
      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { seq: 1, endSeq: 5, summary: 's1' }),
        ),
      ).toBe(true);
      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { seq: 2, endSeq: 9, summary: 's2' }),
        ),
      ).toBe(true);
      expect(
        await messages.setCompaction(
          compactionInput(conversationId, { seq: 3, endSeq: 12, summary: 's3' }),
        ),
      ).toBe(true);

      expect((await messages.latestCompaction(conversationId))?.seq).toBe(3);
      expect((await messages.listCompactions(conversationId)).map((row) => row.seq)).toEqual([
        3, 2, 1,
      ]);
      expect((await messages.listCompactions(conversationId, 2)).map((row) => row.seq)).toEqual([
        3, 2,
      ]);
      expect(await messages.latestCompaction('conv_missing')).toBeNull();
      expect(await messages.listCompactions('conv_missing')).toEqual([]);
    });
  });
});

describe('countRoundsSince', () => {
  it('counts consecutive user messages as one round and honours afterSeq', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      await appendUser({ db, messages, conversationId }, 'u1');
      await appendUser({ db, messages, conversationId }, 'u2');
      await appendUser({ db, messages, conversationId }, 'u3');

      expect(await messages.countRoundsSince(conversationId, 0)).toBe(1);
      expect(await messages.countRoundsSince(conversationId, 1)).toBe(0);
    });
  });

  it('counts a new round after a bot, card or system_event message', async () => {
    for (const middle of ['bot', 'card', 'system_event'] as const) {
      await withRig(async ({ db, messages, conversationId }) => {
        await appendUser({ db, messages, conversationId }, '第一轮');
        if (middle === 'bot') {
          await messages.append({
            conversationId,
            senderType: 'bot',
            kind: 'text',
            text: '回复',
            senderBotId: 'bot_test',
          });
        } else if (middle === 'card') {
          await messages.append({
            conversationId,
            senderType: 'system',
            kind: 'card',
            cardType: 'info',
          });
        } else {
          await messages.append({
            conversationId,
            senderType: 'system',
            kind: 'system_event',
            event: 'status',
            text: '状态',
          });
        }
        await appendUser({ db, messages, conversationId }, '第二轮');

        expect(await messages.countRoundsSince(conversationId, 0)).toBe(2);
      });
    }
  });

  it('ignores recalled user messages: they neither count nor break a round', async () => {
    await withRig(async ({ db, messages, conversationId }) => {
      await appendUser({ db, messages, conversationId }, 'u1');
      const recalled = await appendUser({ db, messages, conversationId }, '撤回');
      await appendUser({ db, messages, conversationId }, 'u3');
      await messages.recall(recalled.id);

      expect(await messages.countRoundsSince(conversationId, 0)).toBe(1);
    });

    await withRig(async ({ db, messages, conversationId }) => {
      const recalled = await appendUser({ db, messages, conversationId }, '只有撤回');
      await messages.recall(recalled.id);
      expect(await messages.countRoundsSince(conversationId, 0)).toBe(0);
    });
  });

  it('counts user messages from every origin as rounds (代发 / 委派 / 工作台 / 组件 / 分身)', async () => {
    const origins: Array<[string, Partial<AppendMessageInput>]> = [
      [
        'relay',
        { relay: { fromBotId: 'bot_sender', fromBotName: '发送方', fromRunId: 'run_relay' } },
      ],
      ['delegation', { delegation: { delegationId: 'dlg_1', delegatedBy: 'bot_sender' } }],
      ['workbench', { workbench: { todoId: 'todo_1', todoRunId: 'tdr_1' } }],
      ['widget', { widgetOrigin: { widgetId: 'wgt_1', version: 2 } }],
      ['avatar', { avatar: { botName: '我的分身' } }],
    ];
    for (const [label, input] of origins) {
      await withRig(async ({ messages, conversationId }) => {
        await messages.append({
          conversationId,
          senderType: 'user',
          kind: 'text',
          text: label,
          ...input,
        });
        expect(await messages.countRoundsSince(conversationId, 0), label).toBe(1);
      });
    }
  });

  it('只数共享行：私有 task_event / 转发的任务结果既不构成新轮也不打散相邻 user', async () => {
    await withRig(async ({ messages, conversationId }) => {
      await appendUser({ messages, conversationId }, '第一轮');
      await messages.appendTaskEvent({
        conversationId,
        ownerBotId: 'bot_test',
        taskId: 'run_t',
        phase: 'brief',
        text: '交给任务的交代（私有）',
      });
      await appendUser({ messages, conversationId }, '第二轮');
      // 私有行不参与轮次判定：两条 user 仍是同一轮（与压缩 loop 的共享输入一致）。
      expect(await messages.countRoundsSince(conversationId, 0)).toBe(1);
      expect(
        (await messages.unsummarized(conversationId, 999)).map((message) => message.senderType),
      ).toEqual(['user', 'user']);

      // 转发的任务结果全文（origin=task 的 bot 文本）也排除在共享行之外。
      await messages.append({
        conversationId,
        senderType: 'bot',
        senderBotId: 'bot_test',
        kind: 'text',
        text: '任务结果全文',
        taskOrigin: { taskId: 'run_t' },
        runId: 'run_turn',
      });
      await appendUser({ messages, conversationId }, '第三轮');
      expect(await messages.countRoundsSince(conversationId, 0)).toBe(1);
      expect(
        (await messages.unsummarized(conversationId, 999)).map((message) => message.senderType),
      ).toEqual(['user', 'user', 'user']);
    });
  });
});
