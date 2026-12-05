/**
 * Schema that the SQLite provider embeds instead of reading it from a
 * migration directory. It lives here, below the domain modules, so that the
 * provider does not have to import `wiki/` or `memory/`.
 */

/**
 * The `wiki_fts` table of a project wiki index, applied by `openWiki` when the
 * database is opened (D92 T1b WP9). The DDL is identical to
 * `migrations/memory/0002_p09_wiki_fts.sql`, which creates the same table in
 * every Bot's memory.db: `WikiIndexStore` serves both, and the project index
 * must never land in a member bot's private memory.db (design 41 §8.3). There
 * is no separate migration directory for it (it would risk being missed by
 * packaging); the two are kept consistent by `test/unit/wiki-index-store.test.ts`.
 */
export const WIKI_FTS_DDL = [
  'CREATE VIRTUAL TABLE IF NOT EXISTS wiki_fts USING fts5(',
  "  segmented_text, page_path UNINDEXED, title UNINDEXED, tokenize = 'unicode61'",
  ')',
].join('\n');

/** `user_version` stamped on a project wiki index when it is opened. */
export const WIKI_DB_USER_VERSION = 1;
