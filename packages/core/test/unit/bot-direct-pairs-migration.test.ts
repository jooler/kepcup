import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/data/types.js';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { createSqliteProvider } from '../../src/data/provider.js';
import { pairConversationKey } from '../../src/domain/conversations.js';
import { migrateBotDirectConversationsAtStartup } from '../../src/domain/bot-direct-migration.js';
import { deriveKey, KEY_INFO, memoryDbKeyInfo } from '../../src/infra/crypto.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { resolvePaths, botMemoryDbPath, type AppPaths } from '../../src/infra/paths.js';
import { migrationsUrl } from '../../src/start.js';
import { memoryMigrationsUrl } from '../support/memory-migrations.js';

interface RawEnv {
  home: string;
  paths: AppPaths;
  masterKey: Buffer;
  rawMain: SqliteDatabase;
  rawRuns: SqliteDatabase;
}

const homes: string[] = [];
const afterClose: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of afterClose.splice(0).reverse()) await close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function rawEnv(): RawEnv {
  const home = mkdtempSync(path.join(tmpdir(), 'bot-direct-migration-'));
  homes.push(home);
  const paths = resolvePaths(home);
  const masterKey = Buffer.alloc(32, 11);
  const rawMain = openDatabase({
    path: paths.mainDbPath,
    key: deriveKey(masterKey, KEY_INFO.mainDb),
  });
  runMigrations(rawMain, migrationsUrl('main'));
  const rawRuns = openDatabase({
    path: paths.runsDbPath,
    key: deriveKey(masterKey, KEY_INFO.runsDb),
  });
  runMigrations(rawRuns, migrationsUrl('runs'));
  return { home, paths, masterKey, rawMain, rawRuns };
}

function wrapEnv(env: RawEnv): { main: Database; runs: Database } {
  const main = createSqliteDatabase(env.rawMain);
  const runs = createSqliteDatabase(env.rawRuns);
  afterClose.push(() => main.close());
  afterClose.push(() => runs.close());
  return { main, runs };
}

function insertBot(db: SqliteDatabase, id: string): void {
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values (?, ?, '{}', 'active', 0, 0)",
  ).run(id, id);
}

function insertDirectConversation(
  db: SqliteDatabase,
  input: { id: string; botId: string; owner?: string | null; createdAt?: number },
): void {
  db.prepare(
    "insert into conversations (id, type, direct_bot_id, owner_principal_id, read_only, created_at) values (?, 'direct', ?, ?, 0, ?)",
  ).run(input.id, input.botId, input.owner ?? null, input.createdAt ?? 1);
}

function insertBotDirectConversation(
  db: SqliteDatabase,
  input: {
    id: string;
    fromBot: string;
    toBot: string;
    createdAt: number;
    owner?: string | null;
    pairKey?: string | null;
    workdirId?: string | null;
    summary?: string | null;
    summaryUptoSeq?: number;
    lastSeq?: number;
    lastReadSeq?: number;
    lastMessageAt?: number | null;
  },
): void {
  db.prepare(
    `insert into conversations
       (id, type, from_bot_id, to_bot_id, owner_principal_id, pair_key, workdir_id,
        read_only, summary, summary_upto_seq, last_seq, last_read_seq, last_message_at, created_at)
     values (?, 'bot_direct', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.fromBot,
    input.toBot,
    input.owner ?? null,
    input.pairKey ?? null,
    input.workdirId ?? null,
    input.summary ?? null,
    input.summaryUptoSeq ?? 0,
    input.lastSeq ?? 0,
    input.lastReadSeq ?? 0,
    input.lastMessageAt ?? null,
    input.createdAt,
  );
  db.prepare(
    'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
  ).run(input.id, input.fromBot, input.createdAt);
  db.prepare(
    'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
  ).run(input.id, input.toBot, input.createdAt);
}

function insertDelegation(
  db: SqliteDatabase,
  input: {
    id: string;
    fromConversationId: string;
    exchangeConversationId: string;
    fromBot?: string;
    toBot?: string;
    createdAt?: number;
  },
): void {
  db.prepare(
    `insert into delegations
       (id, from_bot_id, to_bot_id, from_conversation_id, exchange_conversation_id,
        task_text, status, depth, intent, task_ids_json, created_at, updated_at)
     values (?, ?, ?, ?, ?, 'task', 'completed', 1, 'request', '[]', ?, ?)`,
  ).run(
    input.id,
    input.fromBot ?? 'bot_a',
    input.toBot ?? 'bot_b',
    input.fromConversationId,
    input.exchangeConversationId,
    input.createdAt ?? 100,
    input.createdAt ?? 100,
  );
}

function insertMessage(
  db: SqliteDatabase,
  input: {
    id: string;
    conversationId: string;
    seq: number;
    createdAt: number;
    text?: string;
    senderBotId?: string;
    kind?: string;
  },
): void {
  db.prepare(
    `insert into messages
       (id, conversation_id, seq, sender_type, sender_bot_id, kind, content_json, created_at)
     values (?, ?, ?, 'bot', ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.conversationId,
    input.seq,
    input.senderBotId ?? 'bot_a',
    input.kind ?? 'text',
    JSON.stringify({ text: input.text ?? input.id }),
    input.createdAt,
  );
}

function insertCompaction(
  db: SqliteDatabase,
  input: {
    id: string;
    conversationId: string;
    seq: number;
    summary: string;
    startSeq: number;
    endSeq: number;
    createdAt: number;
  },
): void {
  db.prepare(
    `insert into conversation_compactions
       (id, conversation_id, seq, summary, start_seq, end_seq, start_message_id,
        end_message_id, rounds, token_estimate, status, created_at)
     values (?, ?, ?, ?, ?, ?, null, null, 1, 10, 'ok', ?)`,
  ).run(
    input.id,
    input.conversationId,
    input.seq,
    input.summary,
    input.startSeq,
    input.endSeq,
    input.createdAt,
  );
}

function insertMemoryItem(
  env: RawEnv,
  botId: string,
  input: {
    id: string;
    originConversationId: string | null;
    evidenceJson?: string;
  },
): void {
  const dbPath = botMemoryDbPath(env.paths, botId);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openDatabase({
    path: dbPath,
    key: deriveKey(env.masterKey, memoryDbKeyInfo(botId)),
  });
  try {
    runMigrations(db, memoryMigrationsUrl());
    db.prepare(
      `insert into memory_items
         (id, kind, content, subject, source, evidence_json, origin, origin_conversation_id,
          confidence, sensitivity, status, created_at, updated_at)
       values (?, 'fact', '记忆', null, 'explicit', ?, 'private', ?, 1, 'normal', 'active', 0, 0)`,
    ).run(input.id, input.evidenceJson ?? '[]', input.originConversationId);
  } finally {
    db.close();
  }
}

async function tableColumns(main: Database, table: string): Promise<string[]> {
  const rows = await main.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return rows.map((row) => row.name);
}

describe('bot direct pair conversations migration (D157 stage 3)', () => {
  it('用空库启动不报错、不备份，写入 marker', async () => {
    const env = rawEnv();
    const { main, runs } = wrapEnv(env);
    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      paths: env.paths,
    });
    expect(result).toBeNull();
    expect(existsSync(env.paths.backupsDir)).toBe(false);
    const marker = await main
      .prepare("select value_json from settings where key = '__data_migration:bot_direct_pairs_v1'")
      .get<{ value_json: string }>();
    expect(JSON.parse(marker!.value_json)).toMatchObject({ done: true, pairsMigrated: 0 });
  });

  it('把同一 Bot 对的多个遗留交换会话按时间合并，重排 seq 并改指所有关联表', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });

    insertBotDirectConversation(db, {
      id: 'conv_1',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 100,
      lastSeq: 2,
      lastReadSeq: 1,
      lastMessageAt: 40,
      workdirId: 'wkd_1',
    });
    insertBotDirectConversation(db, {
      id: 'conv_2',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 200,
      lastSeq: 2,
      lastReadSeq: 1,
      lastMessageAt: 50,
      workdirId: 'wkd_2',
    });
    insertBotDirectConversation(db, {
      id: 'conv_3',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 300,
      lastSeq: 1,
      lastReadSeq: 1,
      lastMessageAt: 30,
    });
    // 多条 delegation 指向同一个旧交换会话。
    insertDelegation(db, {
      id: 'dlg_1',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_1',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_1b',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_1',
      createdAt: 110,
    });
    insertDelegation(db, {
      id: 'dlg_2',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_2',
      createdAt: 200,
    });
    insertDelegation(db, {
      id: 'dlg_3',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_3',
      createdAt: 300,
    });

    // 三个会话的消息时间交错，合并后应按时间重排为 m1..m5。
    insertMessage(db, { id: 'm1', conversationId: 'conv_1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'm4', conversationId: 'conv_1', seq: 2, createdAt: 40 });
    insertMessage(db, { id: 'm2', conversationId: 'conv_2', seq: 1, createdAt: 20 });
    insertMessage(db, { id: 'm5', conversationId: 'conv_2', seq: 2, createdAt: 50 });
    insertMessage(db, { id: 'm3', conversationId: 'conv_3', seq: 1, createdAt: 30 });
    db.prepare(
      "insert into messages_fts (segmented_text, message_id, conversation_id) values ('hello', 'm2', 'conv_2')",
    ).run();

    db.prepare(
      "insert into conversation_reads (conversation_id, principal_id, last_read_seq) values ('conv_1', 'p1', 1)",
    ).run();
    db.prepare(
      "insert into conversation_reads (conversation_id, principal_id, last_read_seq) values ('conv_2', 'p1', 1)",
    ).run();
    insertCompaction(db, {
      id: 'cc_1',
      conversationId: 'conv_1',
      seq: 1,
      summary: 's1',
      startSeq: 1,
      endSeq: 2,
      createdAt: 150,
    });
    insertCompaction(db, {
      id: 'cc_2',
      conversationId: 'conv_2',
      seq: 1,
      summary: 's2',
      startSeq: 1,
      endSeq: 2,
      createdAt: 250,
    });
    insertMessage(db, { id: 'm_post', conversationId: 'conv_1', seq: 3, createdAt: 45 });
    // m_post 重新按时间排序后成为第 5 条，覆盖上面的 compaction 映射检查。

    db.prepare(
      "insert into approvals (id, kind, conversation_id, payload_json, status, created_at) values ('apr_1', 'access', 'conv_2', '{}', 'pending', 1)",
    ).run();
    db.prepare(
      "insert into audit_log (id, conversation_id, action, detail_json, created_at) values ('aud_1', 'conv_2', 'x', '{}', 1)",
    ).run();
    db.prepare(
      "insert into jobs (id, type, bot_id, conversation_id, payload_json, priority, status, run_after, created_at, updated_at) values ('job_1', 'reflection', 'bot_a', 'conv_3', '{}', 2, 'pending', 0, 1, 1)",
    ).run();
    db.prepare(
      "insert into attachments (id, conversation_id, message_id, file_name, mime, size, sha256, rel_path, created_at) values ('att_1', 'conv_3', 'm3', 'a.txt', 'text/plain', 1, 'h', 'p', 1)",
    ).run();
    db.prepare(
      "insert into workdirs (id, path, name, protect_rules_json, status, created_at, last_used_at) values ('wkd_1', '/tmp/w1', 'w1', '{}', 'available', 1, 1)",
    ).run();
    db.prepare(
      "insert into workdirs (id, path, name, protect_rules_json, status, created_at, last_used_at) values ('wkd_2', '/tmp/w2', 'w2', '{}', 'available', 1, 1)",
    ).run();
    db.prepare(
      "insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values ('conv_1', 'wkd_1', 1, 1)",
    ).run();
    db.prepare(
      "insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values ('conv_2', 'wkd_2', 1, 1)",
    ).run();

    env.rawRuns
      .prepare(
        "insert into runs (id, conversation_id, loop_type, status, created_at) values ('run_1', 'conv_2', 'conversation', 'completed', 20)",
      )
      .run();
    insertMemoryItem(env, 'bot_a', { id: 'mem_1', originConversationId: 'conv_2' });

    const { main, runs } = wrapEnv(env);
    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      provider: createSqliteProvider({ paths: env.paths, masterKey: env.masterKey }),
      paths: env.paths,
      nowMs: () => 1_000,
    });
    expect(result).toMatchObject({
      pairsMigrated: 1,
      conversationsMerged: 2,
      messagesMoved: 3,
    });
    expect(result?.backupFile).toMatch(/^main\.db\.v\d+\.1000\.bak$/);
    expect(readdirSync(env.paths.backupsDir)).toHaveLength(1);

    const convs = await main
      .prepare("select id from conversations where type = 'bot_direct' order by id")
      .all<{ id: string }>();
    expect(convs).toEqual([{ id: 'conv_1' }]);

    const keeper = await main
      .prepare('select * from conversations where id = ?')
      .get<Record<string, unknown>>('conv_1');
    expect(keeper).toMatchObject({
      id: 'conv_1',
      from_bot_id: 'bot_a',
      to_bot_id: 'bot_b',
      owner_principal_id: null,
      pair_key: pairConversationKey('bot_a', 'bot_b', null),
      workdir_id: null,
      last_seq: 6,
      last_read_seq: 3,
      last_message_at: 50,
      summary: 's2',
    });
    // m1(10) m2(20) m3(30) m4(40) m_post(45) m5(50)
    const messages = await main
      .prepare('select id, seq from messages where conversation_id = ? order by seq')
      .all<{ id: string; seq: number }>('conv_1');
    expect(messages).toEqual([
      { id: 'm1', seq: 1 },
      { id: 'm2', seq: 2 },
      { id: 'm3', seq: 3 },
      { id: 'm4', seq: 4 },
      { id: 'm_post', seq: 5 },
      { id: 'm5', seq: 6 },
    ]);
    expect(
      await main
        .prepare('select count(*) as n from messages where conversation_id = ?')
        .get<{ n: number }>('conv_1'),
    ).toEqual({ n: 6 });
    expect(Number(keeper?.['summary_upto_seq'])).toBe(6);

    const delegations = await main
      .prepare('select id, exchange_conversation_id from delegations order by id')
      .all<{ id: string; exchange_conversation_id: string }>();
    expect(delegations).toEqual([
      { id: 'dlg_1', exchange_conversation_id: 'conv_1' },
      { id: 'dlg_1b', exchange_conversation_id: 'conv_1' },
      { id: 'dlg_2', exchange_conversation_id: 'conv_1' },
      { id: 'dlg_3', exchange_conversation_id: 'conv_1' },
    ]);
    const reads = await main
      .prepare('select conversation_id, principal_id, last_read_seq from conversation_reads')
      .all();
    expect(reads).toEqual([{ conversation_id: 'conv_1', principal_id: 'p1', last_read_seq: 2 }]);
    const compactions = await main
      .prepare(
        'select id, conversation_id, seq, start_seq, end_seq, summary from conversation_compactions order by seq',
      )
      .all();
    expect(compactions).toEqual([
      {
        id: 'cc_1',
        conversation_id: 'conv_1',
        seq: 1,
        start_seq: 1,
        end_seq: 4,
        summary: 's1',
      },
      {
        id: 'cc_2',
        conversation_id: 'conv_1',
        seq: 2,
        start_seq: 2,
        end_seq: 6,
        summary: 's2',
      },
    ]);
    expect(
      await main.prepare('select conversation_id from approvals where id = ?').get('apr_1'),
    ).toEqual({ conversation_id: 'conv_1' });
    expect(
      await main.prepare('select conversation_id from audit_log where id = ?').get('aud_1'),
    ).toEqual({ conversation_id: 'conv_1' });
    expect(
      await main.prepare('select conversation_id from jobs where id = ?').get('job_1'),
    ).toEqual({ conversation_id: 'conv_1' });
    expect(
      await main
        .prepare('select conversation_id, message_id from attachments where id = ?')
        .get('att_1'),
    ).toEqual({ conversation_id: 'conv_1', message_id: 'm3' });
    expect(await main.prepare('select conversation_id from conversation_workdirs').all()).toEqual(
      [],
    );
    expect(
      await main.prepare("select conversation_id from messages_fts where message_id = 'm2'").get(),
    ).toEqual({ conversation_id: 'conv_1' });
    expect(
      await runs.prepare('select conversation_id from runs where id = ?').get('run_1'),
    ).toEqual({ conversation_id: 'conv_1' });

    const memPath = botMemoryDbPath(env.paths, 'bot_a');
    const memRaw = openDatabase({
      path: memPath,
      key: deriveKey(env.masterKey, memoryDbKeyInfo('bot_a')),
      readonly: true,
    });
    try {
      expect(
        memRaw.prepare('select origin_conversation_id from memory_items where id = ?').get('mem_1'),
      ).toEqual({ origin_conversation_id: 'conv_1' });
    } finally {
      memRaw.close();
    }

    // 备份里旧的三条会话都还在。
    const backupPath = path.join(env.paths.backupsDir, result!.backupFile!);
    const backupRaw = openDatabase({
      path: backupPath,
      key: deriveKey(env.masterKey, KEY_INFO.mainDb),
      readonly: true,
    });
    try {
      const backupConvs = backupRaw
        .prepare("select id from conversations where type = 'bot_direct' order by id")
        .all();
      expect(backupConvs).toEqual([{ id: 'conv_1' }, { id: 'conv_2' }, { id: 'conv_3' }]);
    } finally {
      backupRaw.close();
    }

    // 再次执行是幂等的：不产生改动、不再备份。
    const second = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      provider: createSqliteProvider({ paths: env.paths, masterKey: env.masterKey }),
      paths: env.paths,
      nowMs: () => 2_000,
    });
    expect(second).toBeNull();
    expect(readdirSync(env.paths.backupsDir).filter((name) => name.endsWith('.bak'))).toHaveLength(
      1,
    );
    expect(
      await main
        .prepare("select count(*) as n from messages where conversation_id = 'conv_1'")
        .get<{ n: number }>(),
    ).toEqual({ n: 6 });
  });

  it('按 owner 分桶：同一 Bot 对来自不同成员的遗留会话不会被合并', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_u_p1', botId: 'bot_a', owner: 'p1' });
    insertDirectConversation(db, { id: 'conv_u_p2', botId: 'bot_a', owner: 'p2' });
    insertBotDirectConversation(db, {
      id: 'conv_p1',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 100,
    });
    insertBotDirectConversation(db, {
      id: 'conv_p2',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 200,
    });
    insertMessage(db, { id: 'mp1', conversationId: 'conv_p1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'mp2', conversationId: 'conv_p2', seq: 1, createdAt: 20 });
    insertDelegation(db, {
      id: 'dlg_p1',
      fromConversationId: 'conv_u_p1',
      exchangeConversationId: 'conv_p1',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_p2',
      fromConversationId: 'conv_u_p2',
      exchangeConversationId: 'conv_p2',
      createdAt: 200,
    });

    const { main, runs } = wrapEnv(env);
    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      paths: env.paths,
    });
    expect(result).toMatchObject({ pairsMigrated: 2, conversationsMerged: 0, messagesMoved: 0 });

    const rows = await main
      .prepare(
        "select id, owner_principal_id, pair_key, from_bot_id, to_bot_id from conversations where type = 'bot_direct' order by id",
      )
      .all();
    expect(rows).toEqual([
      {
        id: 'conv_p1',
        owner_principal_id: 'p1',
        pair_key: pairConversationKey('bot_a', 'bot_b', 'p1'),
        from_bot_id: 'bot_a',
        to_bot_id: 'bot_b',
      },
      {
        id: 'conv_p2',
        owner_principal_id: 'p2',
        pair_key: pairConversationKey('bot_a', 'bot_b', 'p2'),
        from_bot_id: 'bot_a',
        to_bot_id: 'bot_b',
      },
    ]);
    expect(
      await main.prepare('select id, conversation_id, seq from messages order by id').all(),
    ).toEqual([
      { id: 'mp1', conversation_id: 'conv_p1', seq: 1 },
      { id: 'mp2', conversation_id: 'conv_p2', seq: 1 },
    ]);
  });

  it('只有一条 delegation 时保留原会话只回填 pair_key；无 delegation 的遗留孤儿不动', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    insertBotDirectConversation(db, {
      id: 'conv_single',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 100,
      lastSeq: 1,
    });
    insertBotDirectConversation(db, {
      id: 'conv_orphan',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 50,
    });
    insertMessage(db, { id: 'ms1', conversationId: 'conv_single', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'mo1', conversationId: 'conv_orphan', seq: 1, createdAt: 5 });
    insertDelegation(db, {
      id: 'dlg_single',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_single',
      createdAt: 100,
    });

    const { main, runs } = wrapEnv(env);
    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      paths: env.paths,
    });
    expect(result).toMatchObject({
      pairsMigrated: 1,
      conversationsMerged: 0,
      messagesMoved: 0,
    });
    const rows = await main
      .prepare(
        "select id, pair_key, from_bot_id, to_bot_id from conversations where type = 'bot_direct' order by id",
      )
      .all();
    expect(rows).toEqual([
      {
        id: 'conv_orphan',
        pair_key: null,
        from_bot_id: 'bot_a',
        to_bot_id: 'bot_b',
      },
      {
        id: 'conv_single',
        pair_key: pairConversationKey('bot_a', 'bot_b', null),
        from_bot_id: 'bot_a',
        to_bot_id: 'bot_b',
      },
    ]);
    expect(
      await main.prepare('select id, conversation_id, seq from messages order by id').all(),
    ).toEqual([
      { id: 'mo1', conversation_id: 'conv_orphan', seq: 1 },
      { id: 'ms1', conversation_id: 'conv_single', seq: 1 },
    ]);
    expect(
      await main
        .prepare('select exchange_conversation_id from delegations where id = ?')
        .get('dlg_single'),
    ).toEqual({ exchange_conversation_id: 'conv_single' });
  });

  it('已有持久配对会话与更早的遗留会话并存时，取最早者并转移 pair_key', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    const key = pairConversationKey('bot_a', 'bot_b', null);
    insertBotDirectConversation(db, {
      id: 'conv_early',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 100,
    });
    insertBotDirectConversation(db, {
      id: 'conv_late',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 200,
      pairKey: key,
    });
    insertDelegation(db, {
      id: 'dlg_early',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_early',
      createdAt: 100,
    });
    insertMessage(db, { id: 'm_early', conversationId: 'conv_early', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'm_late', conversationId: 'conv_late', seq: 1, createdAt: 20 });

    const { main, runs } = wrapEnv(env);
    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      paths: env.paths,
    });
    expect(result).toMatchObject({ pairsMigrated: 1, conversationsMerged: 1, messagesMoved: 1 });
    expect(
      await main.prepare("select id, pair_key from conversations where type = 'bot_direct'").all(),
    ).toEqual([{ id: 'conv_early', pair_key: key }]);
    expect(
      await main.prepare('select id, conversation_id, seq from messages order by seq').all(),
    ).toEqual([
      { id: 'm_early', conversation_id: 'conv_early', seq: 1 },
      { id: 'm_late', conversation_id: 'conv_early', seq: 2 },
    ]);
  });

  it('事务失败时整体回滚：旧会话与消息保持原样且不写 marker', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    insertBotDirectConversation(db, {
      id: 'conv_fail_1',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 100,
    });
    insertBotDirectConversation(db, {
      id: 'conv_fail_2',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 200,
    });
    insertDelegation(db, {
      id: 'dlg_fail_1',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_fail_1',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_fail_2',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_fail_2',
      createdAt: 200,
    });
    insertMessage(db, { id: 'mf1', conversationId: 'conv_fail_1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'mf2', conversationId: 'conv_fail_2', seq: 1, createdAt: 20 });
    db.exec(
      "CREATE TRIGGER fail_delete BEFORE DELETE ON conversations WHEN OLD.id = 'conv_fail_2' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );

    const { main, runs } = wrapEnv(env);
    await expect(
      migrateBotDirectConversationsAtStartup({
        mainDb: main,
        runsDb: runs,
        paths: env.paths,
      }),
    ).rejects.toThrow(/boom/);

    expect(
      await main
        .prepare("select id, pair_key from conversations where type = 'bot_direct' order by id")
        .all(),
    ).toEqual([
      { id: 'conv_fail_1', pair_key: null },
      { id: 'conv_fail_2', pair_key: null },
    ]);
    expect(
      await main.prepare('select id, conversation_id, seq from messages order by id').all(),
    ).toEqual([
      { id: 'mf1', conversation_id: 'conv_fail_1', seq: 1 },
      { id: 'mf2', conversation_id: 'conv_fail_2', seq: 1 },
    ]);
    expect(
      await main
        .prepare("select 1 as hit from settings where key = '__data_migration:bot_direct_pairs_v1'")
        .get(),
    ).toBeUndefined();
    expect(await tableColumns(main, 'conversations')).toContain('pair_key');
  });

  it('main.db 事务失败时把 runs.db 与 memory.db 改回旧会话，重跑后收敛', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    insertBotDirectConversation(db, {
      id: 'conv_rb_1',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 100,
      lastSeq: 1,
    });
    insertBotDirectConversation(db, {
      id: 'conv_rb_2',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 200,
      lastSeq: 1,
    });
    insertDelegation(db, {
      id: 'dlg_rb_1',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_rb_1',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_rb_2',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_rb_2',
      createdAt: 200,
    });
    insertMessage(db, { id: 'mrb1', conversationId: 'conv_rb_1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'mrb2', conversationId: 'conv_rb_2', seq: 1, createdAt: 20 });
    env.rawRuns
      .prepare(
        "insert into runs (id, conversation_id, loop_type, status, created_at) values ('run_rb', 'conv_rb_2', 'conversation', 'completed', 20)",
      )
      .run();
    const evidence = JSON.stringify([
      { messageId: 'mrb2', conversationId: 'conv_rb_2', runId: 'run_rb' },
    ]);
    insertMemoryItem(env, 'bot_a', {
      id: 'mem_rb',
      originConversationId: 'conv_rb_2',
      evidenceJson: evidence,
    });
    db.exec(
      "CREATE TRIGGER fail_delete_rb BEFORE DELETE ON conversations WHEN OLD.id = 'conv_rb_2' BEGIN SELECT RAISE(ABORT, 'boom-rb'); END;",
    );

    const { main, runs } = wrapEnv(env);
    const provider = createSqliteProvider({ paths: env.paths, masterKey: env.masterKey });
    const readMemory = () => {
      const raw = openDatabase({
        path: botMemoryDbPath(env.paths, 'bot_a'),
        key: deriveKey(env.masterKey, memoryDbKeyInfo('bot_a')),
        readonly: true,
      });
      try {
        return raw
          .prepare('select origin_conversation_id, evidence_json from memory_items where id = ?')
          .get('mem_rb') as { origin_conversation_id: string | null; evidence_json: string };
      } finally {
        raw.close();
      }
    };

    await expect(
      migrateBotDirectConversationsAtStartup({
        mainDb: main,
        runsDb: runs,
        provider,
        paths: env.paths,
      }),
    ).rejects.toThrow(/boom-rb/);

    // 补偿：runs.db 与 memory.db 都回到旧会话 id，main.db 未提交。
    expect(
      await runs.prepare('select conversation_id from runs where id = ?').get('run_rb'),
    ).toEqual({ conversation_id: 'conv_rb_2' });
    expect(readMemory()).toEqual({
      origin_conversation_id: 'conv_rb_2',
      evidence_json: evidence,
    });

    // 去掉故障触发后重跑：改指完成且结果收敛。
    db.exec('DROP TRIGGER fail_delete_rb');
    const retry = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      provider,
      paths: env.paths,
      nowMs: () => 3_000,
    });
    expect(retry).toMatchObject({ pairsMigrated: 1, conversationsMerged: 1, messagesMoved: 1 });
    expect(
      await runs.prepare('select conversation_id from runs where id = ?').get('run_rb'),
    ).toEqual({ conversation_id: 'conv_rb_1' });
    expect(readMemory()).toEqual({
      origin_conversation_id: 'conv_rb_1',
      evidence_json: JSON.stringify([
        { messageId: 'mrb2', conversationId: 'conv_rb_1', runId: 'run_rb' },
      ]),
    });
  });

  it('团队部署下遗留会话源会话已删除时按同一 Bot 对回填 owner 并合并到已有配对会话', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    const p1Key = pairConversationKey('bot_a', 'bot_b', 'p1');
    insertBotDirectConversation(db, {
      id: 'conv_pair_p1',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      owner: 'p1',
      pairKey: p1Key,
      createdAt: 50,
      lastSeq: 1,
    });
    // 遗留交换会话 owner 为空，delegation 的源会话已不存在（source_owner 为 null）。
    insertBotDirectConversation(db, {
      id: 'conv_legacy_p1',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 100,
      lastSeq: 1,
    });
    insertDelegation(db, {
      id: 'dlg_deleted_src',
      fromConversationId: 'conv_deleted_source',
      exchangeConversationId: 'conv_legacy_p1',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 100,
    });
    insertMessage(db, { id: 'm_pair', conversationId: 'conv_pair_p1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'm_legacy', conversationId: 'conv_legacy_p1', seq: 1, createdAt: 20 });

    const { main, runs } = wrapEnv(env);
    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      paths: env.paths,
    });
    expect(result).toMatchObject({ pairsMigrated: 1, conversationsMerged: 1, messagesMoved: 1 });
    expect(
      await main
        .prepare(
          "select id, owner_principal_id, pair_key from conversations where type = 'bot_direct'",
        )
        .all(),
    ).toEqual([{ id: 'conv_pair_p1', owner_principal_id: 'p1', pair_key: p1Key }]);
  });

  it('团队部署下无法唯一回填 owner 时保持无主分桶并告警', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertBotDirectConversation(db, {
      id: 'conv_pair_p1',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      owner: 'p1',
      pairKey: pairConversationKey('bot_a', 'bot_b', 'p1'),
      createdAt: 50,
    });
    insertBotDirectConversation(db, {
      id: 'conv_pair_p2',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      owner: 'p2',
      pairKey: pairConversationKey('bot_a', 'bot_b', 'p2'),
      createdAt: 60,
    });
    insertBotDirectConversation(db, {
      id: 'conv_legacy_ambig',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 100,
      lastSeq: 1,
    });
    insertDelegation(db, {
      id: 'dlg_ambig',
      fromConversationId: 'conv_deleted_source',
      exchangeConversationId: 'conv_legacy_ambig',
      fromBot: 'bot_b',
      toBot: 'bot_a',
      createdAt: 100,
    });
    insertMessage(db, {
      id: 'm_ambig',
      conversationId: 'conv_legacy_ambig',
      seq: 1,
      createdAt: 10,
    });

    const warns: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const { main, runs } = wrapEnv(env);
    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      paths: env.paths,
      logger: {
        info: () => undefined,
        warn: (obj, msg) => warns.push({ obj: obj as Record<string, unknown>, msg }),
      },
    });
    expect(result).toMatchObject({ pairsMigrated: 1, conversationsMerged: 0 });
    expect(
      await main
        .prepare(
          "select owner_principal_id, pair_key from conversations where id = 'conv_legacy_ambig'",
        )
        .get(),
    ).toEqual({
      owner_principal_id: null,
      pair_key: pairConversationKey('bot_a', 'bot_b', null),
    });
    expect(warns.some((w) => w.obj['conversationId'] === 'conv_legacy_ambig')).toBe(true);
    expect(warns.find((w) => w.obj['conversationId'] === 'conv_legacy_ambig')?.msg).toContain(
      'no resolvable owner',
    );
  });

  it('sidebar 合并以 updated_at 最新的一行为准（旧会话行更新时覆盖保留会话）', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    db.prepare(
      "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at) values ('sec_old', '旧组', 1, 0, 0, 0)",
    ).run();
    db.prepare(
      "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at) values ('sec_new', '新组', 2, 0, 0, 0)",
    ).run();
    insertBotDirectConversation(db, {
      id: 'conv_sb_1',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 100,
    });
    insertBotDirectConversation(db, {
      id: 'conv_sb_2',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 200,
    });
    insertDelegation(db, {
      id: 'dlg_sb_1',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_sb_1',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_sb_2',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_sb_2',
      createdAt: 200,
    });
    insertMessage(db, { id: 'msb1', conversationId: 'conv_sb_1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'msb2', conversationId: 'conv_sb_2', seq: 1, createdAt: 20 });
    db.prepare(
      "insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at) values ('conv_sb_1', 'sec_old', 0, 1, 150)",
    ).run();
    db.prepare(
      "insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at) values ('conv_sb_2', 'sec_new', 1, 2, 300)",
    ).run();

    const { main, runs } = wrapEnv(env);
    await migrateBotDirectConversationsAtStartup({ mainDb: main, runsDb: runs, paths: env.paths });
    expect(
      await main
        .prepare(
          'select conversation_id, section_id, pinned, created_at, updated_at from conversation_sidebar',
        )
        .all(),
    ).toEqual([
      {
        conversation_id: 'conv_sb_1',
        section_id: 'sec_new',
        pinned: 1,
        created_at: 2,
        updated_at: 300,
      },
    ]);
  });

  it('sidebar：旧会话行更旧时保留会话自己的行', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    db.prepare(
      "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at) values ('sec_old', '旧组', 1, 0, 0, 0)",
    ).run();
    db.prepare(
      "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at) values ('sec_new', '新组', 2, 0, 0, 0)",
    ).run();
    insertBotDirectConversation(db, {
      id: 'conv_sb_1',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 100,
    });
    insertBotDirectConversation(db, {
      id: 'conv_sb_2',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 200,
    });
    insertDelegation(db, {
      id: 'dlg_sb_1',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_sb_1',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_sb_2',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_sb_2',
      createdAt: 200,
    });
    insertMessage(db, { id: 'msb1', conversationId: 'conv_sb_1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'msb2', conversationId: 'conv_sb_2', seq: 1, createdAt: 20 });
    db.prepare(
      "insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at) values ('conv_sb_1', 'sec_old', 0, 1, 500)",
    ).run();
    db.prepare(
      "insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at) values ('conv_sb_2', 'sec_new', 1, 2, 100)",
    ).run();

    const { main, runs } = wrapEnv(env);
    await migrateBotDirectConversationsAtStartup({ mainDb: main, runsDb: runs, paths: env.paths });
    expect(
      await main
        .prepare(
          'select conversation_id, section_id, pinned, created_at, updated_at from conversation_sidebar',
        )
        .all(),
    ).toEqual([
      {
        conversation_id: 'conv_sb_1',
        section_id: 'sec_old',
        pinned: 0,
        created_at: 1,
        updated_at: 500,
      },
    ]);
  });

  it('memory_items 与 profile_items 的 evidence_json 里的旧会话 id 一并刷新', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    insertBotDirectConversation(db, {
      id: 'conv_ev_1',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 100,
    });
    insertBotDirectConversation(db, {
      id: 'conv_ev_2',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 200,
    });
    insertDelegation(db, {
      id: 'dlg_ev_1',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_ev_1',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_ev_2',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_ev_2',
      createdAt: 200,
    });
    insertMessage(db, { id: 'mev1', conversationId: 'conv_ev_1', seq: 1, createdAt: 10 });
    insertMessage(db, { id: 'mev2', conversationId: 'conv_ev_2', seq: 1, createdAt: 20 });

    const evidenceOrigin = JSON.stringify([
      { messageId: 'mev2', conversationId: 'conv_ev_2', runId: 'run_ev' },
      { messageId: 'mev1', conversationId: 'conv_ev_1', runId: null },
      { messageId: null, conversationId: null, runId: null },
    ]);
    const evidenceOnly = JSON.stringify([
      { messageId: 'mev2', conversationId: 'conv_ev_2', runId: null },
    ]);
    const evidenceUntouched = JSON.stringify([
      { messageId: 'mx', conversationId: 'conv_other', runId: null },
    ]);
    insertMemoryItem(env, 'bot_a', {
      id: 'mem_ev_origin',
      originConversationId: 'conv_ev_2',
      evidenceJson: evidenceOrigin,
    });
    insertMemoryItem(env, 'bot_a', {
      id: 'mem_ev_only',
      originConversationId: null,
      evidenceJson: evidenceOnly,
    });
    insertMemoryItem(env, 'bot_a', {
      id: 'mem_ev_untouched',
      originConversationId: 'conv_other',
      evidenceJson: evidenceUntouched,
    });
    db.prepare(
      `insert into profile_items
         (id, category, content, source, evidence_json, contributed_by, confidence, valid_until, status, supersedes, principal_key, created_at, updated_at)
       values ('prof_ev', 'work', '画像', 'inferred', ?, null, 0.9, null, 'active', null, '', 0, 0)`,
    ).run(evidenceOnly);

    const { main, runs } = wrapEnv(env);
    await migrateBotDirectConversationsAtStartup({
      mainDb: main,
      runsDb: runs,
      provider: createSqliteProvider({ paths: env.paths, masterKey: env.masterKey }),
      paths: env.paths,
    });

    const memRaw = openDatabase({
      path: botMemoryDbPath(env.paths, 'bot_a'),
      key: deriveKey(env.masterKey, memoryDbKeyInfo('bot_a')),
      readonly: true,
    });
    try {
      const rows = memRaw
        .prepare('select id, origin_conversation_id, evidence_json from memory_items order by id')
        .all() as Array<{
        id: string;
        origin_conversation_id: string | null;
        evidence_json: string;
      }>;
      expect(rows).toEqual([
        {
          id: 'mem_ev_only',
          origin_conversation_id: null,
          evidence_json: JSON.stringify([
            { messageId: 'mev2', conversationId: 'conv_ev_1', runId: null },
          ]),
        },
        {
          id: 'mem_ev_origin',
          origin_conversation_id: 'conv_ev_1',
          evidence_json: JSON.stringify([
            { messageId: 'mev2', conversationId: 'conv_ev_1', runId: 'run_ev' },
            { messageId: 'mev1', conversationId: 'conv_ev_1', runId: null },
            { messageId: null, conversationId: null, runId: null },
          ]),
        },
        {
          id: 'mem_ev_untouched',
          origin_conversation_id: 'conv_other',
          evidence_json: evidenceUntouched,
        },
      ]);
    } finally {
      memRaw.close();
    }

    expect(
      await main.prepare('select evidence_json from profile_items where id = ?').get('prof_ev'),
    ).toEqual({
      evidence_json: JSON.stringify([
        { messageId: 'mev2', conversationId: 'conv_ev_1', runId: null },
      ]),
    });
  });

  it('WAL checkpoint busy 时只告警不阻断备份与迁移', async () => {
    const env = rawEnv();
    const db = env.rawMain;
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertDirectConversation(db, { id: 'conv_user', botId: 'bot_a' });
    insertBotDirectConversation(db, {
      id: 'conv_ck',
      fromBot: 'bot_a',
      toBot: 'bot_b',
      createdAt: 100,
    });
    insertDelegation(db, {
      id: 'dlg_ck',
      fromConversationId: 'conv_user',
      exchangeConversationId: 'conv_ck',
      createdAt: 100,
    });
    insertMessage(db, { id: 'mck', conversationId: 'conv_ck', seq: 1, createdAt: 10 });

    const { main, runs } = wrapEnv(env);
    const warns: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const proxied = new Proxy(main, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('wal_checkpoint')) {
              return { all: async () => [{ busy: 1, log: 7, checkpointed: 2 }] };
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Database;

    const result = await migrateBotDirectConversationsAtStartup({
      mainDb: proxied,
      runsDb: runs,
      paths: env.paths,
      logger: {
        info: () => undefined,
        warn: (obj, msg) => warns.push({ obj: obj as Record<string, unknown>, msg }),
      },
      nowMs: () => 4_000,
    });
    expect(result).toMatchObject({ pairsMigrated: 1 });
    expect(result?.backupFile).toMatch(/^main\.db\.v\d+\.4000\.bak$/);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.msg).toContain('wal_checkpoint');
    expect(warns[0]!.obj).toMatchObject({ busy: 1, log: 7, checkpointed: 2 });
  });
});
