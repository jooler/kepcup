import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import type { SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { MessagesService } from '../../src/domain/messages.js';
import { insertProjectConversation } from '../support/projects.js';

/**
 * Cross-conversation user-facing message search (`MessagesService.
 * searchAcrossConversations`): one SQLite FTS query restricted to accessible
 * conversations, filters applied in SQL before `limit`, newest-first ordering,
 * and the Chinese substring fallback for queries the word segmenter misses.
 */

function mainDb(): SqliteDatabase {
  const raw = new Database(':memory:') as SqliteDatabase;
  runMigrations(raw, migrationsUrl('main'));
  return raw;
}

function addBot(raw: SqliteDatabase, id: string, name: string): void {
  raw
    .prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values (?, ?, '{}', 'active', 0, 0)",
    )
    .run(id, name);
}

function addConversation(raw: SqliteDatabase, id: string, botId: string): void {
  raw
    .prepare(
      "insert into conversations (id, type, direct_bot_id, last_seq, created_at) values (?, 'direct', ?, 0, 0)",
    )
    .run(id, botId);
}

describe('MessagesService.searchAcrossConversations', () => {
  it('searches across conversations, newest first, and caps after filters', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addBot(raw, 'bot_b', '小贝');
    addBot(raw, 'bot_c', '小丙');
    addConversation(raw, 'conv_a', 'bot_a');
    insertProjectConversation(raw, { id: 'conv_p', title: '发布组', leadBotId: 'bot_b' });
    addConversation(raw, 'conv_other', 'bot_c');

    let tick = 1_000_000;
    const messages = new MessagesService(db, { now: () => (tick += 1_000) });
    const older = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '部署脚本已经就绪',
    });
    const newer = await messages.append({
      conversationId: 'conv_p',
      senderType: 'bot',
      senderBotId: 'bot_b',
      kind: 'text',
      text: '部署脚本 评审通过',
    });
    const unrelated = await messages.append({
      conversationId: 'conv_other',
      senderType: 'user',
      kind: 'text',
      text: '部署脚本 不应被搜到',
    });

    const all = await messages.searchAcrossConversations('部署脚本', {
      conversationIds: ['conv_a', 'conv_p'],
      limit: 20,
    });
    expect(all.map((message) => message.id)).toEqual([newer.id, older.id]);
    expect(all.map((message) => message.id)).not.toContain(unrelated.id);

    const limited = await messages.searchAcrossConversations('部署脚本', {
      conversationIds: ['conv_a', 'conv_p'],
      limit: 1,
    });
    expect(limited.map((message) => message.id)).toEqual([newer.id]);
  });

  it('excludes private rows, internal events, interim bubbles, recalled rows and forwarded results before limit', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addBot(raw, 'bot_b', '小贝');
    addBot(raw, 'bot_x', '小X');
    addConversation(raw, 'conv_a', 'bot_a');
    addConversation(raw, 'conv_b', 'bot_b');

    let tick = 2_000_000;
    const messages = new MessagesService(db, { now: () => (tick += 1_000) });
    // Newer invisible rows must not eat the single returned slot.
    await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '斑马 内部中间状态',
      taskOrigin: { taskId: 'task_1', interim: true },
    });
    await messages.append({
      conversationId: 'conv_a',
      senderType: 'system',
      kind: 'system_event',
      event: 'wiki_ingested',
      internal: true,
      text: '斑马 内部事务',
    });
    await messages.appendTaskEvent({
      conversationId: 'conv_a',
      ownerBotId: 'bot_x',
      taskId: 'task_1',
      phase: 'brief',
      text: '斑马 私有任务条目',
    });
    await messages.append({
      conversationId: 'conv_a',
      senderType: 'bot',
      senderBotId: 'bot_x',
      kind: 'text',
      text: '斑马 转发结果',
      taskOrigin: { taskId: 'task_f' },
      runId: 'run_forwarder',
    });
    const recalled = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '斑马 已撤回',
    });
    await messages.recall(recalled.id);
    const middle = await messages.append({
      conversationId: 'conv_b',
      senderType: 'user',
      kind: 'text',
      text: '帮我找斑马',
    });
    const oldest = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '再次找斑马',
    });

    const hits = await messages.searchAcrossConversations('斑马', {
      conversationIds: ['conv_a', 'conv_b'],
      limit: 10,
    });
    expect(hits.map((message) => message.id)).toEqual([oldest.id, middle.id]);

    const limited = await messages.searchAcrossConversations('斑马', {
      conversationIds: ['conv_a', 'conv_b'],
      limit: 1,
    });
    expect(limited.map((message) => message.id)).toEqual([oldest.id]);
  });

  it('supports English and Chinese partial phrases (LIKE fallback) and escapes wildcards', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addConversation(raw, 'conv_a', 'bot_a');
    const messages = new MessagesService(db, { now: () => 3_000_000 });
    const partialChinese = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '这个优化方案不错',
    });
    const english = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: 'Version Update is ready',
    });
    const literal = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '进度 100% 完成了吗',
    });

    // 「优化方」 segments differently from the stored 「优化 方案」 tokens → LIKE fallback hits it.
    const chineseHits = await messages.searchAcrossConversations('优化方', {
      conversationIds: ['conv_a'],
      limit: 10,
    });
    expect(chineseHits.map((message) => message.id)).toContain(partialChinese.id);

    const englishHits = await messages.searchAcrossConversations('version update', {
      conversationIds: ['conv_a'],
      limit: 10,
    });
    expect(englishHits.map((message) => message.id)).toEqual([english.id]);

    // Wildcards are literal; `%` must not match every row.
    const percentHits = await messages.searchAcrossConversations('%', {
      conversationIds: ['conv_a'],
      limit: 10,
    });
    expect(percentHits.map((message) => message.id)).toEqual([literal.id]);
    const underscoreHits = await messages.searchAcrossConversations('_', {
      conversationIds: ['conv_a'],
      limit: 10,
    });
    expect(underscoreHits).toEqual([]);

    // SQL-injection-looking input returns no hits and never throws.
    await expect(
      messages.searchAcrossConversations(`' OR 1=1 --`, {
        conversationIds: ['conv_a'],
        limit: 10,
      }),
    ).resolves.toEqual([]);
    await expect(
      messages.searchAcrossConversations('"version" AND (', {
        conversationIds: ['conv_a'],
        limit: 10,
      }),
    ).resolves.toEqual([]);
  });

  it('LIKE fallback excludes recalled and forwarded-result rows and caps after filters', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addBot(raw, 'bot_b', '小贝');
    addConversation(raw, 'conv_a', 'bot_a');
    addConversation(raw, 'conv_b', 'bot_b');

    let tick = 5_000_000;
    const messages = new MessagesService(db, { now: () => (tick += 1_000) });
    // 「优化方」 segment misses the stored 「优化 方案」 tokens → LIKE fallback path.
    const visible = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '优化方案 可见',
    });
    const recalled = await messages.append({
      conversationId: 'conv_b',
      senderType: 'user',
      kind: 'text',
      text: '优化方案 已撤回',
    });
    await messages.recall(recalled.id);
    await messages.append({
      conversationId: 'conv_b',
      senderType: 'bot',
      senderBotId: 'bot_b',
      kind: 'text',
      text: '优化方案 转发结果',
      taskOrigin: { taskId: 'task_f' },
      runId: 'run_forwarder',
    });

    const hits = await messages.searchAcrossConversations('优化方', {
      conversationIds: ['conv_a', 'conv_b'],
      limit: 10,
    });
    expect(hits.map((message) => message.id)).toEqual([visible.id]);

    // The newer invisible rows (recalled / forwarded) must not consume the single slot.
    const limited = await messages.searchAcrossConversations('优化方', {
      conversationIds: ['conv_a', 'conv_b'],
      limit: 1,
    });
    expect(limited.map((message) => message.id)).toEqual([visible.id]);
  });

  it('orders equal created_at and seq hits deterministically across conversations (FTS and LIKE)', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addBot(raw, 'bot_b', '小贝');
    addConversation(raw, 'conv_a', 'bot_a');
    addConversation(raw, 'conv_b', 'bot_b');

    const messages = new MessagesService(db, { now: () => 6_000_000 });
    const first = await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '优化方案 并列',
    });
    const second = await messages.append({
      conversationId: 'conv_b',
      senderType: 'user',
      kind: 'text',
      text: '优化方案 并列',
    });
    expect(first.seq).toBe(second.seq);
    expect(first.createdAt).toBe(second.createdAt);

    // FTS path (exact tokens) and LIKE fallback path both break ties by conversation_id desc.
    for (const query of ['优化方案 并列', '优化方']) {
      const hits = await messages.searchAcrossConversations(query, {
        conversationIds: ['conv_a', 'conv_b'],
        limit: 10,
      });
      expect(hits.map((message) => message.id)).toEqual([second.id, first.id]);
    }
  });

  it('returns nothing for empty queries or an empty conversation set', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addConversation(raw, 'conv_a', 'bot_a');
    const messages = new MessagesService(db, { now: () => 4_000_000 });
    await messages.append({
      conversationId: 'conv_a',
      senderType: 'user',
      kind: 'text',
      text: '任意文本',
    });
    expect(
      await messages.searchAcrossConversations('   ', { conversationIds: ['conv_a'] }),
    ).toEqual([]);
    expect(await messages.searchAcrossConversations('任意', { conversationIds: [] })).toEqual([]);
  });
});
