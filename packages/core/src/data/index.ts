export * from './types.js';
export type {
  DatabaseIndexFactory,
  MessageSearchRow,
  MemorySearchRow,
  ProfileSearchRow,
  SearchCapabilities,
  SearchHit,
  SearchIndex,
  SearchKind,
  SearchMode,
  SearchQuery,
  WikiSearchRow,
  WikiSearchScope,
} from './search.js';
export { UnsupportedSearchIndex, resolveSearchIndex } from './search-index.js';
export { SqliteSearchIndex, createSqliteSearchIndex } from './sqlite-search.js';
export { createSqliteDatabase, sqliteRaw, type SqliteDatabaseOptions } from './sqlite.js';
export { createSqliteProvider, type SqliteProviderOptions } from './provider.js';
export { isForeignKeyViolation, isUniqueViolation } from './sql-errors.js';
