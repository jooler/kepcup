import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import type { SqliteDatabase } from '../../src/infra/db.js';
import {
  createSqliteDatabase,
  createSqliteSearchIndex,
  UnsupportedSearchIndex,
  type SearchIndex,
} from '../../src/data/index.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { segmentForFts, segmentTerms } from '../../src/infra/text-segment.js';
import { MessagesService } from '../../src/domain/messages.js';
import { MemoryStore } from '../../src/memory/store.js';
import { ProfileStore } from '../../src/memory/profile-store.js';
import { WikiIndexStore } from '../../src/wiki/index-store.js';
import { insertProjectConversation } from '../support/projects.js';

/**
 * P3A: the SQLite `SearchIndex` behaves exactly like the SQL it replaced.
 * The tests keep the old statements as the oracle and compare result sets
 * (ids, and the wiki snippet rows) for the four kinds, plus the contract
 * details: transaction handle, empty input, unsupported dialect.
 */

function memoryDb(): SqliteDatabase {
  return new Database(':memory:') as SqliteDatabase;
}

function mainDb(): SqliteDatabase {
  const raw = memoryDb();
  runMigrations(raw, migrationsUrl('main'));
  return raw;
}

function botMemoryDb(): SqliteDatabase {
  const raw = memoryDb();
  runMigrations(raw, migrationsUrl('memory'));
  return raw;
}

/** Legacy message search, copied from the pre-P3A statement. */
function legacyMessageSearch(
  db: SqliteDatabase,
  conversationId: string,
  match: string,
  viewerBotId: string | null,
  limit: number,
): string[] {
  const viewer =
    viewerBotId === null
      ? 'm.owner_bot_id is null'
      : '(m.owner_bot_id is null or m.owner_bot_id = ?)';
  const params = viewerBotId === null ? [] : [viewerBotId];
  const rows = db
    .prepare(
      'select m.id as id from messages_fts f join messages m on m.id = f.message_id ' +
        "where f.conversation_id = ? and messages_fts match ? and m.status != 'recalled' " +
        `and ${viewer} and not (m.kind = 'text' and coalesce(json_extract(m.content_json, '$.origin'), '') = 'task' ` +
        `and json_extract(m.content_json, '$.taskId') is not null ` +
        `and m.run_id is not null and m.run_id != json_extract(m.content_json, '$.taskId')) ` +
        'order by m.seq limit ?',
    )
    .all(conversationId, match, ...params, limit) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

describe('SqliteSearchIndex：messages', () => {
  it('搜索语义与旧 SQL 一致（viewer / recalled / 转发排除 / seq 排序 / limit）', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    raw
      .prepare(
        "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_lead', 'lead', '{}', 'active', 0, 0)",
      )
      .run();
    raw
      .prepare(
        "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_x', 'x', '{}', 'active', 0, 0)",
      )
      .run();
    insertProjectConversation(raw, { id: 'conv_s', leadBotId: 'bot_lead' });
    let tick = 0;
    const messages = new MessagesService(db, { now: () => 1_000_000 + tick++ });
    const conversationId = 'conv_s';
    // The first match by seq is private to bot_x: a limit applied before the
    // viewer filter would return nothing to a shared-only viewer.
    const privateX = await messages.appendTaskEvent({
      conversationId,
      ownerBotId: 'bot_x',
      taskId: 'run_tx',
      phase: 'brief',
      text: 'X 去找斑马',
    });
    const shared = await messages.append({
      conversationId,
      senderType: 'user',
      kind: 'text',
      text: '帮我找斑马',
    });
    const privateY = await messages.appendTaskEvent({
      conversationId,
      ownerBotId: 'bot_lead',
      taskId: 'run_ty',
      phase: 'brief',
      text: 'Y 也去找斑马',
    });
    const forwarded = await messages.append({
      conversationId,
      senderType: 'bot',
      senderBotId: 'bot_x',
      kind: 'text',
      text: '转发的斑马结果',
      taskOrigin: { taskId: 'task_f' },
      runId: 'run_forwarder',
    });
    const recalled = await messages.append({
      conversationId,
      senderType: 'user',
      kind: 'text',
      text: '斑马已撤回',
    });
    await messages.recall(recalled.id);

    const index = createSqliteSearchIndex(db);
    const term = segmentTerms('斑马');
    const cases: Array<{ viewer: string | null; limit: number }> = [
      { viewer: 'bot_x', limit: 20 },
      { viewer: 'bot_lead', limit: 20 },
      { viewer: null, limit: 20 },
      { viewer: 'bot_x', limit: 1 },
      // The first match by seq is private to bot_x, so this one only holds if
      // the filters run before the limit.
      { viewer: null, limit: 1 },
    ];
    for (const { viewer, limit } of cases) {
      const expected = legacyMessageSearch(
        raw,
        conversationId,
        `"${term.join('" AND "')}"`,
        viewer,
        limit,
      );
      const actual = (
        await index.search({
          kind: 'messages',
          text: '斑马',
          terms: term,
          mode: 'and',
          limit,
          conversationId,
          viewerBotId: viewer,
        })
      ).map((hit) => hit.id);
      expect(actual).toEqual(expected);
    }

    // Sanity: the fixtures really exercise each filter.
    const xHits = (await messages.search(conversationId, '斑马', { viewerBotId: 'bot_x' })).map(
      (message) => message.id,
    );
    expect(xHits).toEqual([privateX.message.id, shared.id]);
    expect(xHits).not.toContain(privateY.message.id);
    expect(xHits).not.toContain(forwarded.id);
    expect(xHits).not.toContain(recalled.id);
    const sharedOnly = (await messages.search(conversationId, '斑马', { viewerBotId: null })).map(
      (message) => message.id,
    );
    expect(sharedOnly).toEqual([shared.id]);
    // Limit applies after the filters, not before: bot_x's limit-1 is its own
    // first match, the shared viewer's is the shared row behind it.
    const limited = await messages.search(conversationId, '斑马', {
      viewerBotId: 'bot_x',
      limit: 1,
    });
    expect(limited.map((message) => message.id)).toEqual([privateX.message.id]);
    const limitedShared = await messages.search(conversationId, '斑马', {
      viewerBotId: null,
      limit: 1,
    });
    expect(limitedShared.map((message) => message.id)).toEqual([shared.id]);
  });

  it('写入与删除保持语句顺序，空列表是 no-op', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    raw
      .prepare(
        "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_lead', 'lead', '{}', 'active', 0, 0)",
      )
      .run();
    insertProjectConversation(raw, { id: 'conv_i', leadBotId: 'bot_lead' });
    const index = createSqliteSearchIndex(db);
    await index.upsertMessages([]);
    await index.deleteMessages([]);
    await index.upsertMessages([
      { messageId: 'm1', conversationId: 'conv_i', segmentedText: segmentForFts('甲') },
      { messageId: 'm2', conversationId: 'conv_i', segmentedText: segmentForFts('乙') },
    ]);
    expect(raw.prepare('select message_id from messages_fts order by message_id').all()).toEqual([
      { message_id: 'm1' },
      { message_id: 'm2' },
    ]);
    await index.deleteMessages(['m1']);
    expect(raw.prepare('select message_id from messages_fts').all()).toEqual([
      { message_id: 'm2' },
    ]);
    await index.deleteMessagesInConversation('conv_i');
    expect(raw.prepare('select count(*) as n from messages_fts').get()).toEqual({ n: 0 });
  });

  it('事务内用 tx 句柄写入：提交后可见，回滚后不留行', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    const index = createSqliteSearchIndex(db);
    await db.transaction(async (tx) => {
      await index.upsertMessages(
        [{ messageId: 'm_tx', conversationId: 'conv_tx', segmentedText: '事务' }],
        tx,
      );
    });
    expect(raw.prepare('select count(*) as n from messages_fts').get()).toEqual({ n: 1 });
    await expect(
      db.transaction(async (tx) => {
        await index.deleteMessages(['m_tx'], tx);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(raw.prepare('select count(*) as n from messages_fts').get()).toEqual({ n: 1 });
  });
});

describe('SqliteSearchIndex：memory', () => {
  it('active / 未过期 / bm25 排序与旧 SQL 一致', async () => {
    const raw = botMemoryDb();
    const db = createSqliteDatabase(raw);
    let tick = 0;
    const now = 1_000_000;
    const store = new MemoryStore({
      db,
      clock: () => now + tick++,
    });
    store.setBot('bot_mem');
    const first = await store.insert({
      kind: 'fact',
      content: '用户在苏州工作',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 0.9,
      sensitivity: 'normal',
    });
    const second = await store.insert({
      kind: 'fact',
      content: '苏州的天气潮湿',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 0.9,
      sensitivity: 'normal',
    });
    const expired = await store.insert({
      kind: 'fact',
      content: '用户以前在苏州',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 0.9,
      sensitivity: 'normal',
      validUntil: now - 1,
    });
    const retracted = await store.insert({
      kind: 'fact',
      content: '用户可能在苏州',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 0.9,
      sensitivity: 'normal',
    });
    await store.retract(retracted.id);

    const term = segmentTerms('苏州');
    const legacy = (
      raw
        .prepare(
          `select m.id as id from memory_fts f join memory_items m on m.id = f.item_id
           where memory_fts match ? and m.status = 'active'
             and (m.valid_until is null or m.valid_until > ?)
           order by bm25(memory_fts) limit ?`,
        )
        .all(term.length > 0 ? `"${term.join('" OR "')}"` : '', now, 20) as Array<{ id: string }>
    ).map((row) => row.id);
    const hits = (await store.searchFts('苏州', 20)).map((item) => item.id);
    expect(hits).toEqual(legacy);
    expect(hits).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(hits).not.toContain(expired.id);
    expect(hits).not.toContain(retracted.id);
  });
});

describe('SqliteSearchIndex：wiki', () => {
  it('bm25 + snippet + title 与旧 SQL 一致；delete / clear 生效', async () => {
    const raw = botMemoryDb();
    const db = createSqliteDatabase(raw);
    const store = new WikiIndexStore(db);
    await store.wikiUpsertPage(
      'pages/deploy.md',
      '部署指南',
      '# 部署指南\n\n构建、推送、发布三步。',
    );
    await store.wikiUpsertPage('pages/go-generics.md', 'Go 泛型', '# Go 泛型\n\n类型参数与约束。');
    // 同一路径重写：替换而不是重复。
    await store.wikiUpsertPage(
      'pages/deploy.md',
      '部署指南',
      '# 部署指南\n\n构建、推送、发布与回滚。',
    );

    const term = segmentTerms('构建 约束');
    const legacy = raw
      .prepare(
        `select page_path, title, snippet(wiki_fts, 0, '「', '」', ' … ', 24) as snippet
         from wiki_fts where wiki_fts match ? order by bm25(wiki_fts) limit ?`,
      )
      .all(`"${term.join('" OR "')}"`, 10) as Array<{
      page_path: string;
      title: string;
      snippet: string;
    }>;
    const hits = await store.wikiSearch('构建 约束', 10);
    expect(hits).toEqual(
      legacy.map((row) => ({ path: row.page_path, title: row.title, snippet: row.snippet })),
    );
    expect(await store.wikiPageCount()).toBe(2);
    expect([...(await store.wikiPagePaths())].sort()).toEqual([
      'pages/deploy.md',
      'pages/go-generics.md',
    ]);

    await store.wikiDeletePage('pages/go-generics.md');
    expect(await store.wikiPageCount()).toBe(1);
    await store.wikiClearPages();
    expect(await store.wikiPageCount()).toBe(0);
  });
});

describe('SqliteSearchIndex：profile', () => {
  it('insert / updateContent / supersede / retract 与旧 FTS 行一致', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    const store = new ProfileStore({ db, clock: () => 1 });
    const item = await store.insert({
      category: 'basic',
      content: '用户是后端工程师',
      source: 'explicit',
      evidence: [],
      contributedBy: null,
      confidence: 0.9,
    });
    expect(raw.prepare('select segmented_text, item_id from profile_fts').all()).toEqual([
      { segmented_text: segmentForFts('用户是后端工程师'), item_id: item.id },
    ]);

    await store.updateContent(item.id, '用户是前端工程师');
    expect(raw.prepare('select segmented_text, item_id from profile_fts').all()).toEqual([
      { segmented_text: segmentForFts('用户是前端工程师'), item_id: item.id },
    ]);

    await store.supersede(item.id);
    expect(raw.prepare('select count(*) as n from profile_fts').get()).toEqual({ n: 0 });

    const other = await store.insert({
      category: 'basic',
      content: '用户喜欢深色主题',
      source: 'explicit',
      evidence: [],
      contributedBy: null,
      confidence: 0.9,
    });
    await store.retract(other.id);
    expect(raw.prepare('select count(*) as n from profile_fts').get()).toEqual({ n: 0 });
  });
});

describe('UnsupportedSearchIndex（PostgreSQL 在 P3B 之前的降级）', () => {
  it('写入 no-op、查询空、capability 全关', async () => {
    const index: SearchIndex = new UnsupportedSearchIndex('postgres');
    expect(index.dialect).toBe('postgres');
    expect(index.capabilities).toEqual({ fts: false, snippet: false, vector: false });
    await index.upsertMessages([{ messageId: 'm', conversationId: 'c', segmentedText: 'x' }]);
    await index.deleteMessages(['m']);
    await index.deleteMessagesInConversation('c');
    await index.upsertProfile({ itemId: 'p', segmentedText: 'x' });
    await index.deleteProfile('p');
    await index.upsertMemory({ itemId: 'm', segmentedText: 'x', botId: 'b' });
    await index.deleteMemory('m');
    await index.clearMemory('b');
    await index.upsertWikiPage({ pagePath: 'pages/a.md', title: 'A', segmentedText: 'x' });
    await index.deleteWikiPage('pages/a.md', { ownerKind: 'bot', ownerId: 'b' });
    await index.clearWiki({ ownerKind: 'bot', ownerId: 'b' });
    expect(await index.wikiPagePaths({ ownerKind: 'bot', ownerId: 'b' })).toEqual([]);
    expect(await index.wikiPageCount({ ownerKind: 'bot', ownerId: 'b' })).toBe(0);
    expect(
      await index.search({
        kind: 'messages',
        text: 'x',
        terms: ['x'],
        mode: 'and',
        limit: 20,
        conversationId: 'c',
        viewerBotId: null,
      }),
    ).toEqual([]);
  });
});
