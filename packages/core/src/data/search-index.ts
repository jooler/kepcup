/**
 * Resolves the `SearchIndex` / `VectorIndex` of a `Database` handle.
 *
 * Production wiring hands in `provider.indexes`; a provider without the
 * factory (e.g. a dialect with no search implementation yet) degrades
 * explicitly: writes are skipped and queries return empty results. Degrading
 * must never throw, because the index writes share the main write paths —
 * losing search must not lose a message or a memory write.
 *
 * A raw SQLite handle without a factory gets the SQLite implementation. That
 * is the shape of the unit tests and of small embedders, which open an
 * in-memory SQLite database directly instead of a provider; it keeps their
 * FTS / vector behaviour byte-identical. A raw PostgreSQL handle cannot fall
 * back to SQLite SQL, so it gets the unsupported implementation.
 */
import type { CoreLogger } from '../infra/logger.js';
import type {
  DatabaseIndexFactory,
  MessageSearchRow,
  MemorySearchRow,
  ProfileSearchRow,
  SearchCapabilities,
  SearchHit,
  SearchIndex,
  SearchQuery,
  WikiSearchRow,
  WikiSearchScope,
} from './search.js';
import { createSqliteSearchIndex } from './sqlite-search.js';
import { createSqliteVectorIndex } from './sqlite-vector.js';
import type { Database, SqlDialect } from './types.js';
import type {
  VectorCapabilities,
  VectorHit,
  VectorIndex,
  VectorKnnOptions,
  VectorState,
} from './vector.js';

/** Capabilities of a dialect without a search implementation. */
const NO_CAPABILITIES: SearchCapabilities = { fts: false, snippet: false, vector: false };

/**
 * The explicit "no search index" implementation: a dialect / provider whose
 * factory is absent. Every write is a no-op and every read is empty; callers
 * keep working, search is simply unavailable (PostgreSQL has its own
 * `PgSearchIndex` once `provider.indexes` exists).
 */
export class UnsupportedSearchIndex implements SearchIndex {
  readonly capabilities = NO_CAPABILITIES;

  constructor(readonly dialect: SqlDialect) {}

  async upsertMessages(_rows: readonly MessageSearchRow[], _db?: Database): Promise<void> {
    return;
  }

  async deleteMessages(_messageIds: readonly string[], _db?: Database): Promise<void> {
    return;
  }

  async deleteMessagesInConversation(_conversationId: string, _db?: Database): Promise<void> {
    return;
  }

  async upsertProfile(_row: ProfileSearchRow, _db?: Database): Promise<void> {
    return;
  }

  async deleteProfile(_itemId: string, _db?: Database): Promise<void> {
    return;
  }

  async upsertMemory(_row: MemorySearchRow, _db?: Database): Promise<void> {
    return;
  }

  async deleteMemory(_itemId: string, _db?: Database): Promise<void> {
    return;
  }

  async clearMemory(_botId: string, _db?: Database): Promise<void> {
    return;
  }

  async upsertWikiPage(_row: WikiSearchRow, _db?: Database): Promise<void> {
    return;
  }

  async deleteWikiPage(_pagePath: string, _scope?: WikiSearchScope, _db?: Database): Promise<void> {
    return;
  }

  async clearWiki(_scope?: WikiSearchScope, _db?: Database): Promise<void> {
    return;
  }

  async wikiPagePaths(_scope?: WikiSearchScope, _db?: Database): Promise<string[]> {
    return [];
  }

  async wikiPageCount(_scope?: WikiSearchScope, _db?: Database): Promise<number> {
    return 0;
  }

  async search(_query: SearchQuery, _db?: Database): Promise<SearchHit[]> {
    return [];
  }
}

/**
 * The index an index-using service should hold for `db`. See the module doc
 * for the factory-absent rules.
 */
export function resolveSearchIndex(
  db: Database,
  indexes?: DatabaseIndexFactory | undefined,
): SearchIndex {
  if (indexes !== undefined) return indexes.createSearchIndex(db);
  return db.dialect === 'sqlite'
    ? createSqliteSearchIndex(db)
    : new UnsupportedSearchIndex(db.dialect);
}

/** Capabilities of a dialect without a vector implementation. */
const NO_VECTOR_CAPABILITIES: VectorCapabilities = { available: false, metric: 'l2' };

/**
 * The explicit "no vector index" implementation (no provider factory and a
 * non-SQLite dialect). Every write is a no-op and every read is empty.
 * `current()` deliberately answers nulls instead of reading `embedding_dim`
 * metadata: a database can carry a stale dimension from an earlier build, and
 * callers use `vecDim()` to decide whether to pay for a query embedding — a
 * dimension that KNN can never answer would only waste that embed (the P2
 * leftover this replaces). PostgreSQL's `PgVectorIndex` reads its own state
 * table instead.
 */
export class UnsupportedVectorIndex implements VectorIndex {
  constructor(readonly dialect: SqlDialect) {}

  async capabilities(): Promise<VectorCapabilities> {
    return NO_VECTOR_CAPABILITIES;
  }

  async current(): Promise<{ modelId: string | null; dimensions: number | null }> {
    return { modelId: null, dimensions: null };
  }

  async ensure(_modelId: string, _dimensions: number): Promise<VectorState> {
    return { status: 'unavailable', modelId: null, dimensions: null };
  }

  async upsert(_itemId: string, _embedding: Float32Array): Promise<void> {
    return;
  }

  async delete(_itemId: string): Promise<void> {
    return;
  }

  async knn(_query: Float32Array, _k: number, _options?: VectorKnnOptions): Promise<VectorHit[]> {
    return [];
  }

  async exportVectors(_since?: number): Promise<Record<string, number[]>> {
    return {};
  }

  async vectorsForIds(_ids: string[]): Promise<Record<string, number[]>> {
    return {};
  }

  async clear(): Promise<void> {
    return;
  }
}

/**
 * The vector index a vector-using service should hold for one Bot's `db`.
 *
 * A provider factory wins (P3C implements the PostgreSQL member). Without one,
 * a SQLite handle gets the SQLite implementation — the shape of the unit tests
 * and of small embedders opening SQLite directly — and any other dialect gets
 * the explicit unsupported implementation. `logger` is only a diagnostic
 * channel for the load / decode warnings; it never changes behaviour.
 */
export function resolveVectorIndex(
  db: Database,
  indexes: DatabaseIndexFactory | undefined,
  botId: string,
  logger?: CoreLogger | undefined,
): VectorIndex {
  if (indexes !== undefined) {
    const create = indexes.createVectorIndex;
    if (create !== undefined) return create.call(indexes, db, { botId });
  }
  return db.dialect === 'sqlite'
    ? createSqliteVectorIndex(db, { botId, ...(logger !== undefined ? { logger } : {}) })
    : new UnsupportedVectorIndex(db.dialect);
}
