/**
 * The SQLite `SearchIndex`: the four FTS5 virtual tables core has always
 * used, with the SQL that used to live at every call site.
 *
 * `messages_fts` / `profile_fts` / `memory_fts` / `wiki_fts` are ordinary
 * FTS5 tables (no external content, no triggers): application code keeps them
 * in sync, which is exactly what the `upsert*` / `delete*` methods do, with
 * the historical statement text and order. Queries reproduce the previous
 * SQL, including the domain filters:
 *
 * - messages: `conversation_id`, `status != 'recalled'`, the Bot viewer filter,
 *   the forwarded-result exclusion, `order by m.seq`, then `limit`;
 * - memory: `status = 'active'` + unexpired, `order by bm25(...)`, then `limit`;
 * - wiki: `order by bm25(...)` with the FTS5 snippet.
 *
 * Scope fields (`botId`, `principalKey`, `ownerKind`/`ownerId`) are ignored:
 * a SQLite index is one file, already scoped to its Bot or project. The
 * PostgreSQL implementation must apply them.
 */
import {
  forwardedResultExcludeFilter,
  userVisibleFilter,
  viewerFilter,
} from './message-search-filters.js';
import type {
  MessageSearchRow,
  MemorySearchRow,
  ProfileSearchRow,
  SearchCapabilities,
  SearchHit,
  SearchIndex,
  SearchMode,
  SearchQuery,
  WikiSearchRow,
  WikiSearchScope,
} from './search.js';
import type { Database } from './types.js';

/**
 * SQLite always has FTS5 + snippets. `vector` stays false here: vectors are a
 * separate `VectorIndex` (sqlite-vec is an optional devDependency that may not
 * load), so this synchronous capability cannot promise them.
 */
const SQLITE_CAPABILITIES: SearchCapabilities = { fts: true, snippet: true, vector: false };

/**
 * FTS5 MATCH expression from pre-segmented terms: each term is double-quoted
 * and inner quotes are doubled, so user input cannot inject query syntax.
 * `null` when there is no term (the same empty-query result as before).
 */
function matchExpression(terms: readonly string[], mode: SearchMode): string | null {
  if (terms.length === 0) return null;
  const quoted = terms.map((term) => `"${term.replaceAll('"', '""')}"`);
  return quoted.join(mode === 'and' ? ' AND ' : ' OR ');
}

/**
 * Search index over one SQLite `Database` handle. Creating one is cheap: it
 * only remembers the handle. Every method accepts a trailing handle so a
 * caller inside a transaction can pass its `tx`.
 */
export class SqliteSearchIndex implements SearchIndex {
  readonly dialect = 'sqlite' as const;
  readonly capabilities = SQLITE_CAPABILITIES;

  constructor(private readonly db: Database) {}

  // --- messages --------------------------------------------------------------

  async upsertMessages(rows: readonly MessageSearchRow[], db: Database = this.db): Promise<void> {
    if (rows.length === 0) return;
    const statement = db.prepare(
      'insert into messages_fts (segmented_text, message_id, conversation_id) values (?, ?, ?)',
    );
    for (const row of rows) {
      await statement.run(row.segmentedText, row.messageId, row.conversationId);
    }
  }

  async deleteMessages(messageIds: readonly string[], db: Database = this.db): Promise<void> {
    if (messageIds.length === 0) return;
    const placeholders = messageIds.map(() => '?').join(', ');
    await db
      .prepare(`delete from messages_fts where message_id in (${placeholders})`)
      .run(...messageIds);
  }

  async deleteMessagesInConversation(
    conversationId: string,
    db: Database = this.db,
  ): Promise<void> {
    await db.prepare('delete from messages_fts where conversation_id = ?').run(conversationId);
  }

  // --- profile ---------------------------------------------------------------

  async upsertProfile(row: ProfileSearchRow, db: Database = this.db): Promise<void> {
    await db
      .prepare('insert into profile_fts (segmented_text, item_id) values (?, ?)')
      .run(row.segmentedText, row.itemId);
  }

  async deleteProfile(itemId: string, db: Database = this.db): Promise<void> {
    await db.prepare('delete from profile_fts where item_id = ?').run(itemId);
  }

  // --- memory ----------------------------------------------------------------

  async upsertMemory(row: MemorySearchRow, db: Database = this.db): Promise<void> {
    await db
      .prepare('insert into memory_fts (segmented_text, item_id) values (?, ?)')
      .run(row.segmentedText, row.itemId);
  }

  async deleteMemory(itemId: string, db: Database = this.db): Promise<void> {
    await db.prepare('delete from memory_fts where item_id = ?').run(itemId);
  }

  async clearMemory(_botId: string, db: Database = this.db): Promise<void> {
    // The file is one Bot's memory; the id is only a PostgreSQL scope.
    await db.prepare('delete from memory_fts').run();
  }

  // --- wiki ------------------------------------------------------------------

  async upsertWikiPage(row: WikiSearchRow, db: Database = this.db): Promise<void> {
    await db.prepare('delete from wiki_fts where page_path = ?').run(row.pagePath);
    await db
      .prepare('insert into wiki_fts (segmented_text, page_path, title) values (?, ?, ?)')
      .run(row.segmentedText, row.pagePath, row.title);
  }

  async deleteWikiPage(
    pagePath: string,
    _scope?: WikiSearchScope,
    db: Database = this.db,
  ): Promise<void> {
    await db.prepare('delete from wiki_fts where page_path = ?').run(pagePath);
  }

  async clearWiki(_scope?: WikiSearchScope, db: Database = this.db): Promise<void> {
    await db.prepare('delete from wiki_fts').run();
  }

  async wikiPagePaths(_scope?: WikiSearchScope, db: Database = this.db): Promise<string[]> {
    const rows = (await db.prepare('select distinct page_path from wiki_fts').all()) as Array<{
      page_path: string;
    }>;
    return rows.map((row) => row.page_path);
  }

  async wikiPageCount(_scope?: WikiSearchScope, db: Database = this.db): Promise<number> {
    const row = (await db.prepare('select count(distinct page_path) as n from wiki_fts').get()) as {
      n: number;
    };
    return row.n;
  }

  // --- query -----------------------------------------------------------------

  async search(query: SearchQuery, db: Database = this.db): Promise<SearchHit[]> {
    const match = matchExpression(query.terms, query.mode);
    if (match === null) return [];
    switch (query.kind) {
      case 'messages':
        return await this.#searchMessages(query, match, db);
      case 'memory':
        return await this.#searchMemory(query, match, db);
      case 'wiki':
        return await this.#searchWiki(query, match, db);
      case 'profile':
        // Profile search has no reader (P07 lists entries instead); P3B may add it.
        return [];
    }
  }

  async #searchMessages(query: SearchQuery, match: string, db: Database): Promise<SearchHit[]> {
    const viewer = viewerFilter(query.viewerBotId ?? null, 'm.');
    const forwarded = forwardedResultExcludeFilter('sqlite', 'm.');
    const visible = query.userVisibleOnly === true ? userVisibleFilter('sqlite', 'm.') : null;
    const filters = visible === null ? [viewer, forwarded] : [viewer, forwarded, visible];
    const filterSql = filters.map((part) => `and ${part.sql}`).join(' ');
    const filterParams = filters.flatMap((part) => part.params);
    if (query.conversationId !== undefined) {
      const rows = (await db
        .prepare(
          'select m.id as id, m.seq as score from messages_fts f join messages m on m.id = f.message_id ' +
            "where f.conversation_id = ? and messages_fts match ? and m.status != 'recalled' " +
            `${filterSql} order by m.seq limit ?`,
        )
        .all(query.conversationId, match, ...filterParams, query.limit)) as Array<{
        id: string;
        score: number;
      }>;
      return rows.map((row) => ({ id: row.id, score: row.score }));
    }
    const conversationIds = query.conversationIds;
    if (conversationIds === undefined || conversationIds.length === 0) return [];
    const placeholders = conversationIds.map(() => '?').join(', ');
    const rows = (await db
      .prepare(
        'select m.id as id, m.seq as score from messages_fts f join messages m on m.id = f.message_id ' +
          `where f.conversation_id in (${placeholders}) and messages_fts match ? and m.status != 'recalled' ` +
          `${filterSql} order by coalesce(m.created_at, 0) desc, m.seq desc, m.conversation_id desc, m.id desc limit ?`,
      )
      .all(...conversationIds, match, ...filterParams, query.limit)) as Array<{
      id: string;
      score: number;
    }>;
    return rows.map((row) => ({ id: row.id, score: row.score }));
  }

  async #searchMemory(query: SearchQuery, match: string, db: Database): Promise<SearchHit[]> {
    // The caller's clock, never one of the index's own: the memory store's
    // tests drive expiry with a deterministic clock.
    const now = query.now ?? Date.now();
    const rows = (await db
      .prepare(
        `select m.id as id, -bm25(memory_fts) as score
         from memory_fts f join memory_items m on m.id = f.item_id
         where memory_fts match ? and m.status = 'active'
           and (m.valid_until is null or m.valid_until > ?)
         order by bm25(memory_fts) limit ?`,
      )
      .all(match, now, query.limit)) as Array<{ id: string; score: number }>;
    return rows.map((row) => ({ id: row.id, score: row.score }));
  }

  async #searchWiki(query: SearchQuery, match: string, db: Database): Promise<SearchHit[]> {
    const rows = (await db
      .prepare(
        `select page_path, title, -bm25(wiki_fts) as score,
                snippet(wiki_fts, 0, '「', '」', ' … ', 24) as snippet
         from wiki_fts where wiki_fts match ? order by bm25(wiki_fts) limit ?`,
      )
      .all(match, query.limit)) as Array<{
      page_path: string;
      title: string;
      score: number;
      snippet: string;
    }>;
    return rows.map((row) => ({
      id: row.page_path,
      score: row.score,
      title: row.title,
      snippet: row.snippet,
    }));
  }
}

/** An index over one SQLite handle. */
export function createSqliteSearchIndex(db: Database): SearchIndex {
  return new SqliteSearchIndex(db);
}
