/**
 * The full-text search contract of core's data layer (P3A).
 *
 * Four kinds of search index exist in the data home: conversation messages
 * (`main.db`), the shared profile (`main.db`), one Bot's memory and one wiki
 * owner's pages (`memory.db` / project `wiki.db`). SQLite keeps them in FTS5
 * virtual tables; PostgreSQL keeps them in `*_search` tables (P3B). This
 * module is the seam between the call sites and those tables: no SQL, no
 * driver, and nothing that imports `better-sqlite3` or `pg`, so the PostgreSQL
 * package can implement the interfaces without loading core's runtime.
 *
 * ## Tokenization stays in core
 *
 * Text is segmented by `infra/text-segment.ts` before it reaches an index:
 * writes carry the segmented text (`segmentedText`), queries carry the
 * segmenter's words (`terms`) plus the composition mode. Each implementation
 * escapes the terms for its own dialect (`SearchIndex.upsert*` and `search`);
 * the PostgreSQL adapter never imports the segmenter.
 *
 * ## Scope
 *
 * SQLite indexes are file-scoped (`memory.db` = one Bot, `wiki.db` = one
 * project, `main.db` = the whole install), so the SQLite implementation
 * ignores the scope fields. The PostgreSQL implementation must use them:
 * `botId`, `principalKey`, `conversationId`, and `ownerKind`/`ownerId` select
 * the rows one index row belongs to in the shared schemas.
 *
 * ## Transactions
 *
 * Every method takes an optional trailing `Database` handle. It defaults to
 * the handle the index was created for, and callers that already hold a
 * transaction handle pass it so the index write joins the same transaction
 * (e.g. `MessagesService.append`). An index call never opens a transaction of
 * its own: the existing single-statement writes stay single statements.
 */

import type { Database, SqlDialect } from './types.js';
import type { VectorIndex } from './vector.js';

/** The four indexed domains. */
export type SearchKind = 'messages' | 'profile' | 'memory' | 'wiki';

/**
 * How a query's terms combine.
 *
 * - `and`: every term must occur (conversation message search, P01 semantics).
 * - `or`: any term may occur, ranked by relevance (memory / wiki retrieval,
 *   P07 semantics: Chinese segmentation differs between query and stored text,
 *   so an AND composition misses most matches).
 */
export type SearchMode = 'and' | 'or';

/** What an index implementation can do. No optional capability is assumed. */
export interface SearchCapabilities {
  /** Full-text matching is available. */
  fts: boolean;
  /** `SearchHit.snippet` is populated with a highlighted excerpt. */
  snippet: boolean;
  /**
   * Vector recall is available on this deployment (see `VectorIndex`). The
   * PostgreSQL provider fills it from its pgvector probe; SQLite keeps it
   * false because sqlite-vec is optional and loaded per connection — use
   * `VectorIndex.capabilities().available` for the actual answer there.
   */
  vector: boolean;
  /** Vector dimension of the active vector index, when `vector` is true. */
  vectorDimensions?: number | undefined;
}

/**
 * One search result. `score` orders hits within one query and one
 * implementation only. For relevance-ranked kinds (memory, wiki) higher means
 * a better hit; for conversation messages it is `seq` (their historical
 * `order by seq`, chronological rather than relevance). No caller exposes the
 * value (bm25 differs between SQLite and PostgreSQL).
 */
export interface SearchHit {
  /** Message id, profile/memory item id, or wiki page path, by `kind`. */
  id: string;
  /**
   * Ordering value: higher = better relevance (memory / wiki), `seq` for
   * messages (ascending chronological).
   */
  score: number;
  /** Highlighted excerpt; wiki hits today, `undefined` when not supported. */
  snippet?: string | undefined;
  /** Wiki page title; `undefined` for the other kinds. */
  title?: string | undefined;
}

/** Scope of a wiki owner: one Bot's memory.db or one project's wiki.db. */
export interface WikiSearchScope {
  ownerKind: 'bot' | 'project';
  ownerId: string;
}

/**
 * A search request. `terms` is required for every implementation: it is what
 * the segmenter produced from `text`, deduplicated, and what the index
 * escapes for its dialect. `text` is kept for implementations that store or
 * highlight the original (and for diagnostics); SQLite quotes `terms` only.
 */
export interface SearchQuery {
  kind: SearchKind;
  /** The user's raw query text. */
  text: string;
  /** `segmentForFts(text)` split into non-empty, deduplicated words. */
  terms: readonly string[];
  mode: SearchMode;
  /** Hard cap on returned hits; applied after every filter. */
  limit: number;
  /** Conversation message search: the conversation to search in. */
  conversationId?: string | undefined;
  /**
   * Cross-conversation message search: restrict hits to these conversations
   * (the caller resolves the accessible set). Used when `conversationId` is
   * absent; ordering switches to newest first (`created_at desc, seq desc`).
   */
  conversationIds?: readonly string[] | undefined;
  /**
   * Conversation message search: shared rows plus this Bot's private ones;
   * `null` = shared rows only. Same rule as the message read paths (D75).
   */
  viewerBotId?: string | null | undefined;
  /**
   * Conversation message search: apply the user-facing visibility filter
   * (`userVisibleFilter`) in the index query, so internal system events /
   * interim bubbles / ephemeral cards are excluded before `limit` applies.
   * Bot-facing tool search keeps the default (false).
   */
  userVisibleOnly?: boolean | undefined;
  /** Memory search: the Bot whose memory is searched (PostgreSQL scope). */
  botId?: string | undefined;
  /** Profile search: the principal bucket (PostgreSQL scope). */
  principalKey?: string | undefined;
  /** Wiki search: the owner whose pages are searched (PostgreSQL scope). */
  ownerKind?: 'bot' | 'project' | undefined;
  /** Wiki search: the owner id (PostgreSQL scope). */
  ownerId?: string | undefined;
  /**
   * Memory search: current UTC milliseconds. Only active rows whose
   * `valid_until` is null or in the future match. SQLite must receive the
   * caller's clock value, not read a clock of its own.
   */
  now?: number | undefined;
}

/** One message index row. `segmentedText` is `segmentForFts` output. */
export interface MessageSearchRow {
  messageId: string;
  conversationId: string;
  segmentedText: string;
}

/** One profile index row. */
export interface ProfileSearchRow {
  itemId: string;
  segmentedText: string;
  /** Principal bucket of the entry (PostgreSQL scope; SQLite ignores it). */
  principalKey?: string | undefined;
}

/** One memory index row. */
export interface MemorySearchRow {
  itemId: string;
  segmentedText: string;
  /** Owning Bot (PostgreSQL scope; SQLite ignores it). */
  botId?: string | undefined;
}

/** One wiki page index row. */
export interface WikiSearchRow {
  pagePath: string;
  title: string;
  segmentedText: string;
  /** Owning wiki (PostgreSQL scope; SQLite ignores it). */
  ownerKind?: 'bot' | 'project' | undefined;
  /** Owning wiki id (PostgreSQL scope; SQLite ignores it). */
  ownerId?: string | undefined;
}

/**
 * The search index of one data home. Writes mirror the FTS tables' historical
 * statement order on SQLite (an upsert that replaces a page deletes before it
 * inserts); a dialect with a native upsert (PostgreSQL) may replace the row in
 * one statement. None of them opens a transaction.
 *
 * `db` is the optional transaction/connection handle; when omitted the index
 * uses the handle it was created for.
 */
export interface SearchIndex {
  readonly dialect: SqlDialect;
  readonly capabilities: SearchCapabilities;

  // --- messages --------------------------------------------------------------

  /** Inserts one index row per message; an empty list is a no-op. */
  upsertMessages(rows: readonly MessageSearchRow[], db?: Database): Promise<void>;
  /** Deletes the index rows of these messages; an empty list is a no-op. */
  deleteMessages(messageIds: readonly string[], db?: Database): Promise<void>;
  /** Deletes every index row of one conversation (conversation deletion). */
  deleteMessagesInConversation(conversationId: string, db?: Database): Promise<void>;

  // --- profile ---------------------------------------------------------------

  /** Inserts one profile index row (new entry). */
  upsertProfile(row: ProfileSearchRow, db?: Database): Promise<void>;
  /** Deletes one profile index row (edit / supersede / retract). */
  deleteProfile(itemId: string, db?: Database): Promise<void>;

  // --- memory ----------------------------------------------------------------

  /** Inserts one memory index row. */
  upsertMemory(row: MemorySearchRow, db?: Database): Promise<void>;
  /** Deletes one memory index row (edit / retract / supersede). */
  deleteMemory(itemId: string, db?: Database): Promise<void>;
  /** Deletes every memory index row of one Bot (PostgreSQL deletion cascade). */
  clearMemory(botId: string, db?: Database): Promise<void>;

  // --- wiki ------------------------------------------------------------------

  /**
   * Replaces the index row of one wiki page. SQLite deletes by `page_path`
   * then inserts (the historical `wikiUpsertPage` statement order); a dialect
   * with a native upsert may replace the row in one statement.
   */
  upsertWikiPage(row: WikiSearchRow, db?: Database): Promise<void>;
  /** Deletes one page's index row. */
  deleteWikiPage(pagePath: string, scope?: WikiSearchScope, db?: Database): Promise<void>;
  /** Deletes every page row of one wiki owner. */
  clearWiki(scope?: WikiSearchScope, db?: Database): Promise<void>;
  /** Distinct indexed page paths (startup FTS reconciliation). */
  wikiPagePaths(scope?: WikiSearchScope, db?: Database): Promise<string[]>;
  /** Distinct indexed page count (bot-deletion dialog). */
  wikiPageCount(scope?: WikiSearchScope, db?: Database): Promise<number>;

  // --- query -----------------------------------------------------------------

  /**
   * Runs one query. Messages additionally join `messages` for the recalled /
   * viewer / forwarded-result filters and order by `seq`; memory filters
   * active & unexpired rows and ranks by bm25; wiki ranks by bm25 and adds a
   * snippet. `limit` applies after every filter.
   */
  search(query: SearchQuery, db?: Database): Promise<SearchHit[]>;
}

/**
 * Factory of search and vector indexes, one per `Database` handle and Bot
 * scope. A `DatabaseProvider` exposes it when its dialect has an
 * implementation. The SQLite provider implements both members; the PostgreSQL
 * provider implements `createSearchIndex` (P3B) and `createVectorIndex` (P3C).
 * Without a factory `resolveSearchIndex` / `resolveVectorIndex` return the
 * explicit unsupported implementations (writes skipped, queries empty) instead
 * of failing the main path.
 *
 * `createVectorIndex` is optional and additive: a provider that predates
 * P3V-A (or a dialect without vectors) simply omits it. The `VectorIndex` is
 * bound to `db` and the Bot scope; it never takes a transaction handle.
 */
export interface DatabaseIndexFactory {
  /** Index bound to `db` (root or transaction handle, same dialect). */
  createSearchIndex(db: Database): SearchIndex;
  /** Vector index bound to `db` for one Bot; omitted when the dialect has none. */
  createVectorIndex?(db: Database, scope: { botId: string }): VectorIndex;
}
