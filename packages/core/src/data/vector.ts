/**
 * The vector-search contract of core's data layer (P3V-A).
 *
 * Memory entries carry an embedding next to their full-text index row. SQLite
 * keeps the embeddings in a `memory_vec` vec0 virtual table made by
 * sqlite-vec; PostgreSQL keeps them in pgvector tables (P3C). This module is
 * the seam between `MemoryStore` and that storage: types only, no driver, no
 * SQLite escape hatch, and nothing that imports `better-sqlite3` or `pg`, so
 * `@kepcup/core-postgres` can implement the interface without loading core's
 * runtime.
 *
 * ## Item ids, not rowids
 *
 * The SQLite vec0 table keys a row by `memory_items.rowid`, which only exists
 * on SQLite. Every method here speaks memory item ids instead; the SQLite
 * implementation resolves the rowid internally. That is what lets the
 * PostgreSQL implementation scope rows by `(bot_id, item_id)` without leaking
 * SQLite's insertion order into core.
 *
 * ## No transactions
 *
 * Embedding writes have never joined a transaction (the embed happens outside
 * the write path that would own one), and no method takes a transaction
 * handle. An implementation must not open a transaction of its own either: the
 * historical vector statements stay single statements.
 *
 * ## Degradation
 *
 * An implementation may be unavailable (sqlite-vec missing from a packaged
 * build, pgvector not installed). `capabilities().available` reports it, writes
 * become no-ops and queries return empty results, exactly like the full-text
 * `UnsupportedSearchIndex`. Unlike that index, `current()` for a dialect
 * without a vector implementation stays null even when stale `embedding_dim`
 * metadata exists: the metadata only says some past build wrote a dimension,
 * not that KNN can answer, and callers gate an expensive query embedding on
 * `vecDim()`.
 */

import type { SqlDialect } from './types.js';

/** Distance function of a vector index; lower distance means closer. */
export type VectorMetric = 'l2' | 'cosine';

/** What a vector implementation can do. No capability is assumed. */
export interface VectorCapabilities {
  /** KNN and vector writes work on this handle. */
  available: boolean;
  /**
   * Distance function the implementation compares with. sqlite-vec's vec0
   * default (and therefore the SQLite implementation) is `l2`; PostgreSQL's
   * pgvector tables use cosine. Core's near-duplicate threshold reads this
   * metric (unit vectors: cosine > 0.92 ⇔ L2² < 0.16), never a dialect name.
   */
  metric: VectorMetric;
  /** Dimension of the active vector table, when one exists and records it. */
  dimensions?: number | undefined;
}

/** Result of `VectorIndex.ensure`. */
export interface VectorState {
  status: 'exists' | 'created' | 'recreated' | 'unavailable';
  /** Embedding model the storage is (now) keyed by; null when unavailable. */
  modelId: string | null;
  /** Embedding dimension the storage is (now) keyed by; null when unavailable. */
  dimensions: number | null;
}

/** One nearest-neighbour hit. */
export interface VectorHit {
  /** Memory item id. */
  id: string;
  /** Distance in `VectorCapabilities.metric`; lower is closer. */
  distance: number;
}

/** Options of `VectorIndex.knn`. */
export interface VectorKnnOptions {
  /**
   * Restrict the scan to entries of this source-principal bucket
   * (`ifnull(source_principal_id, '') = principalKey` on SQLite). An empty
   * string is the shared / single-user bucket, so passing `''` is a real
   * filter; omitting the option does not filter by principal at all.
   */
  principalKey?: string | undefined;
}

/**
 * The vector index of one data home (one Bot's memory storage). Creating one
 * is cheap; it is bound to the `Database` handle and the Bot scope it was
 * created for.
 */
export interface VectorIndex {
  readonly dialect: SqlDialect;

  /** Whether vector storage works on this handle. */
  capabilities(): Promise<VectorCapabilities>;

  /**
   * Persisted metadata of the active vector storage (`embedding_model` /
   * `embedding_dim`). Nulls mean "no vector index exists" — never stale
   * values from a different model.
   */
  current(): Promise<{ modelId: string | null; dimensions: number | null }>;

  /**
   * Creates (or, on a per-owner table like SQLite's `memory_vec`, recreates)
   * the vector storage for this model and dimension, and records the metadata.
   * A recreating implementation drops every stored vector; the rebuild job is
   * the caller's. A shared table (PostgreSQL's per-dimension tables belong to
   * every Bot) is never dropped: only the owner's state row moves.
   */
  ensure(modelId: string, dimensions: number): Promise<VectorState>;

  /** Stores (or replaces) one item's embedding. No-op when unavailable. */
  upsert(itemId: string, embedding: Float32Array): Promise<void>;

  /** Removes one item's embedding. No-op when absent / unavailable. */
  delete(itemId: string): Promise<void>;

  /**
   * Item ids ordered by distance, nearest first. `k` caps the candidate
   * window. Nothing else is filtered here: active / unexpired / audience
   * rules stay in the caller that owns the clock and the item rows.
   */
  knn(query: Float32Array, k: number, options?: VectorKnnOptions): Promise<VectorHit[]>;

  /**
   * Exports the raw vectors keyed by memory item id. `since` filters by the
   * item's `updated_at` (same watermark as the memory snapshot); a
   * non-finite value means "no watermark".
   */
  exportVectors(since?: number): Promise<Record<string, number[]>>;

  /** Exports the vectors of exactly these ids; an empty list answers `{}`. */
  vectorsForIds(ids: string[]): Promise<Record<string, number[]>>;

  /**
   * Removes every vector row of this (already scoped) owner plus the metadata
   * that describes its active storage (the SQLite table is dropped; a shared
   * PostgreSQL table keeps the rows of other owners). A no-op when no vector
   * storage exists.
   */
  clear(): Promise<void>;
}
