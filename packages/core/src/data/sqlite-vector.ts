/**
 * The SQLite `VectorIndex`: the `memory_vec` vec0 table, with the SQL and
 * constants that used to live in `MemoryStore`.
 *
 * `memory_vec` is not a normal table: it is a sqlite-vec virtual table whose
 * PK is `memory_items.rowid`. The extension loads lazily, per connection, and
 * is a devDependency (packaged builds may not ship it, win32-arm64 has no
 * upstream build), so every method degrades to "no vectors" instead of
 * throwing when it cannot load. The load has to happen before every vec0
 * statement, synchronously relative to it: `memory_vec` survives process
 * restarts, and a fresh connection that selects from it before `load()`
 * throws SQLite's "no such module: vec0".
 *
 * The table is created lazily once an embedding dimension is known and
 * rebuilt when model or dimension changes; recomputing the vectors is the
 * rebuild job's work. Metadata lives in `meta` under `embedding_model` and
 * `embedding_dim` (the historical keys).
 *
 * This is the only non-test file that still reaches the raw driver
 * (`sqliteRaw`): loading an extension is a SQLite-only capability outside the
 * `Database` contract.
 */
import { createRequire } from 'node:module';
import type { SqliteDatabase } from '../infra/db.js';
import type { CoreLogger } from '../infra/logger.js';
import { sqliteRaw } from './sqlite.js';
import type { Database } from './types.js';
import type {
  VectorCapabilities,
  VectorHit,
  VectorIndex,
  VectorKnnOptions,
  VectorState,
} from './vector.js';

const require = createRequire(import.meta.url);

/** Distance of vec0's default (L2) reported against the table's vectors. */
const METRIC = 'l2' as const;

/**
 * sqlite-vec loads lazily, once per process for the module, once per
 * connection for the extension itself. A static import would crash core at
 * module-load time when the devDependency is absent from a packaged build.
 */
type VecLoad = (db: SqliteDatabase) => void;
let vecLoader: VecLoad | null | undefined; // undefined = not tried; null = unavailable
let vecLoaderError: unknown = null;
let vecUnavailableLogged = false;

function resolveVecLoader(): VecLoad | null {
  if (vecLoader !== undefined) return vecLoader;
  try {
    const mod = require('sqlite-vec') as { load?: VecLoad };
    if (typeof mod.load === 'function') {
      vecLoader = mod.load;
    } else {
      vecLoader = null;
      vecLoaderError = new Error('sqlite-vec did not export load()');
    }
  } catch (error) {
    vecLoader = null;
    vecLoaderError = error;
  }
  return vecLoader;
}

/** Options of `createSqliteVectorIndex`. */
export interface SqliteVectorIndexOptions {
  /** Owning Bot; the file is already scoped, the id only labels log records. */
  botId: string;
  logger?: CoreLogger;
}

export function createSqliteVectorIndex(
  db: Database,
  options: SqliteVectorIndexOptions,
): SqliteVectorIndex {
  return new SqliteVectorIndex(db, options);
}

/** Vector storage over one SQLite `memory.db` handle of one Bot. */
export class SqliteVectorIndex implements VectorIndex {
  readonly dialect = 'sqlite' as const;

  readonly #db: Database;
  readonly #botId: string;
  readonly #logger: CoreLogger | undefined;
  /** Constructor guard: this class only speaks SQLite's `meta` / vec0 SQL. */
  readonly #isSqlite: boolean;
  /** sqlite-vec is load-once per connection. */
  #vecLoaded = false;
  /** load() failed on this connection; do not touch memory_vec again. */
  #vecLoadFailed = false;

  constructor(db: Database, options: SqliteVectorIndexOptions) {
    this.#db = db;
    this.#botId = options.botId;
    this.#logger = options.logger;
    this.#isSqlite = db.dialect === 'sqlite';
  }

  async capabilities(): Promise<VectorCapabilities> {
    if (!this.#isSqlite || !this.#ensureVecLoaded()) {
      return { available: false, metric: METRIC };
    }
    const { dimensions } = await this.current();
    return dimensions === null
      ? { available: true, metric: METRIC }
      : { available: true, metric: METRIC, dimensions };
  }

  async current(): Promise<{ modelId: string | null; dimensions: number | null }> {
    if (!this.#isSqlite) return { modelId: null, dimensions: null };
    const storedDim = await this.#getMeta('embedding_dim');
    const modelId = await this.#getMeta('embedding_model');
    return { modelId, dimensions: storedDim !== null ? Number(storedDim) : null };
  }

  /**
   * Creates / recreates memory_vec at the given dimension (vec0, docs 原文).
   * Returns 'unavailable' when sqlite-vec cannot be loaded; callers then
   * degrade to full-text search.
   */
  async ensure(modelId: string, dimensions: number): Promise<VectorState> {
    if (!this.#isSqlite || !this.#ensureVecLoaded()) {
      return { status: 'unavailable', modelId: null, dimensions: null };
    }
    const { dimensions: currentDim, modelId: currentModel } = await this.current();
    if ((await this.#vecTableExists()) && currentDim === dimensions && currentModel === modelId) {
      return { status: 'exists', modelId, dimensions };
    }
    const firstCreation = currentDim === null;
    if (await this.#vecTableExists()) {
      // Model/dim changed: drop everything, the rebuild job recomputes.
      await this.#db.exec('drop table memory_vec');
    }
    await this.#db.exec(
      `create virtual table memory_vec using vec0(item_rowid integer primary key, embedding float[${dimensions}])`,
    );
    await this.#setMeta('embedding_dim', String(dimensions));
    await this.#setMeta('embedding_model', modelId);
    return { status: firstCreation ? 'created' : 'recreated', modelId, dimensions };
  }

  async upsert(itemId: string, embedding: Float32Array): Promise<void> {
    if (!(await this.#vecQueryable())) return;
    const itemRowid = await this.#rowidOf(itemId);
    if (itemRowid === null) return;
    await this.#db.prepare('delete from memory_vec where item_rowid = ?').run(BigInt(itemRowid));
    await this.#db
      .prepare('insert into memory_vec(item_rowid, embedding) values (?, ?)')
      .run(BigInt(itemRowid), this.#toBlob(embedding));
  }

  async delete(itemId: string): Promise<void> {
    if (!(await this.#vecQueryable())) return;
    const itemRowid = await this.#rowidOf(itemId);
    if (itemRowid === null) return;
    await this.#db.prepare('delete from memory_vec where item_rowid = ?').run(BigInt(itemRowid));
  }

  async knn(query: Float32Array, k: number, options: VectorKnnOptions = {}): Promise<VectorHit[]> {
    if (!(await this.#vecQueryable())) return [];
    // The principal filter lives on memory_items, so sqlite-vec cannot apply
    // it during the KNN scan (only constraints on the virtual table's own
    // columns are pushed down): with k = 1 the globally nearest vector of
    // ANOTHER principal would shadow a same-principal near-duplicate behind
    // it. Callers that dedupe pass a small best-first window and the
    // principal bucket; omitting principalKey scans every row (dormant
    // installs, retrieval).
    const principal = options.principalKey;
    const principalFilter =
      principal === undefined ? '' : " and ifnull(m.source_principal_id, '') = ?";
    const sql = `select m.id as id, v.distance as distance
         from memory_vec v join memory_items m on m.rowid = v.item_rowid
         where v.embedding match ? and k = ?${principalFilter}
         order by v.distance`;
    const params: unknown[] = [this.#toBlob(query), k];
    if (principal !== undefined) params.push(principal);
    const rows = (await this.#db.prepare(sql).all(...params)) as Array<{
      id: string;
      distance: number;
    }>;
    return rows.map((row) => ({ id: row.id, distance: row.distance }));
  }

  /**
   * Exports the raw vectors keyed by memory item id (M4 bridge: the Go
   * gateway mirrors memory_vec into `bot_memories` / pgvector). `since`
   * filters by the item's updated_at (the same watermark as
   * MemoryService.exportSnapshot); a non-finite `since` means no watermark.
   *
   * A connection without a loadable / existing memory_vec exports an empty
   * map instead of throwing: packaged builds may not ship sqlite-vec, and a
   * missing vector index is the documented FTS-only degradation.
   */
  async exportVectors(since?: number): Promise<Record<string, number[]>> {
    if (!(await this.#vecQueryable())) return {};
    // A non-finite watermark (NaN / ±Infinity) means "no watermark": comparing
    // it per row would drop every row (Infinity) and disagree with
    // MemoryService.exportSnapshot's item filter.
    const watermark = since !== undefined && Number.isFinite(since) ? since : undefined;
    const where = watermark === undefined ? '' : ' where m.updated_at >= ?';
    const rows = (await this.#db
      .prepare(
        `select m.id as id, v.embedding as embedding
           from memory_vec v join memory_items m on m.rowid = v.item_rowid${where}`,
      )
      .all(...(watermark === undefined ? [] : [watermark]))) as Array<{
      id: string;
      embedding: Buffer | Uint8Array;
    }>;
    return this.#decodeVectors(rows);
  }

  /**
   * Exports vectors for exactly the given ids (M4.5 P3 page sync): a page of
   * 100 items must not drag the whole memory_vec table through the IPC frame.
   * A missing vector table or empty id list answers an empty map.
   */
  async vectorsForIds(ids: string[]): Promise<Record<string, number[]>> {
    if (ids.length === 0 || !(await this.#vecQueryable())) return {};
    const unique = [...new Set(ids.filter((id) => id.length > 0))];
    if (unique.length === 0) return {};
    const placeholders = unique.map(() => '?').join(', ');
    const rows = (await this.#db
      .prepare(
        `select m.id as id, v.embedding as embedding
           from memory_vec v join memory_items m on m.rowid = v.item_rowid
          where m.id in (${placeholders})`,
      )
      .all(...unique)) as Array<{ id: string; embedding: Buffer | Uint8Array }>;
    return this.#decodeVectors(rows);
  }

  /**
   * Drops the vector table and the metadata that describes it (same keys the
   * Bot deletion path removes on PostgreSQL). A connection without a loadable
   * / existing memory_vec is a no-op: there is nothing this connection could
   * clear.
   */
  async clear(): Promise<void> {
    if (!(await this.#vecQueryable())) return;
    await this.#db.exec('drop table if exists memory_vec');
    await this.#db
      .prepare('delete from meta where key in (?, ?)')
      .run('embedding_dim', 'embedding_model');
  }

  // --- internals -------------------------------------------------------------

  /** rowid of an item (vec0 PK space); null when the item does not exist. */
  async #rowidOf(itemId: string): Promise<number | null> {
    const row = (await this.#db
      .prepare('select rowid from memory_items where id = ?')
      .get(itemId)) as { rowid: number } | undefined;
    return row?.rowid ?? null;
  }

  async #getMeta(key: string): Promise<string | null> {
    const row = (await this.#db.prepare('select value from meta where key = ?').get(key)) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  async #setMeta(key: string, value: string): Promise<void> {
    await this.#db
      .prepare(
        'insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
      )
      .run(key, value);
  }

  async #vecTableExists(): Promise<boolean> {
    const row = (await this.#db
      .prepare("select name from sqlite_master where type = 'table' and name = 'memory_vec'")
      .get()) as { name: string } | undefined;
    return row !== undefined;
  }

  /** True only when this connection can execute vec0 SQL against memory_vec. */
  async #vecQueryable(): Promise<boolean> {
    return this.#ensureVecLoaded() && (await this.#vecTableExists());
  }

  #decodeVectors(
    rows: Array<{ id: string; embedding: Buffer | Uint8Array }>,
  ): Record<string, number[]> {
    const vectors: Record<string, number[]> = {};
    let skipped = 0;
    for (const row of rows) {
      const bytes = row.embedding;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) {
        skipped += 1;
        continue;
      }
      // #toBlob writes native float32 bytes and every supported platform is
      // little-endian, so readFloatLE mirrors the write byte-for-byte.
      const view = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const vector = new Array<number>(view.byteLength / 4);
      for (let index = 0; index < vector.length; index += 1) {
        vector[index] = view.readFloatLE(index * 4);
      }
      vectors[row.id] = vector;
    }
    if (skipped > 0) {
      // Silent drops would make the mirror lose vectors without a trace.
      this.#logger?.warn(
        { botId: this.#botId, skipped },
        'memory vector export skipped malformed rows',
      );
    }
    return vectors;
  }

  /**
   * Loads sqlite-vec into this connection before any vec0 statement.
   * Failure is sticky for the connection and degrades to full text; it must
   * not escape into a conversation run.
   */
  #ensureVecLoaded(): boolean {
    if (!this.#isSqlite) return false;
    if (this.#vecLoaded) return true;
    if (this.#vecLoadFailed) return false;
    const load = resolveVecLoader();
    if (load === null) {
      this.#vecLoadFailed = true;
      this.#noteVecUnavailable(vecLoaderError ?? new Error('sqlite-vec is not installed'));
      return false;
    }
    try {
      // Loading into the encrypted (chacha20) connection is verified in PROGRESS.md P07.
      load(sqliteRaw(this.#db));
    } catch (error) {
      this.#vecLoadFailed = true;
      this.#noteVecUnavailable(error);
      return false;
    }
    this.#vecLoaded = true;
    return true;
  }

  #noteVecUnavailable(error: unknown): void {
    if (vecUnavailableLogged) return;
    vecUnavailableLogged = true;
    this.#logger?.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'sqlite-vec unavailable; vector search falls back to full text',
    );
  }

  #toBlob(vector: Float32Array): Buffer {
    return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  }
}
