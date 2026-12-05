import { createRequire } from 'node:module';
import type {
  MemoryEvidence,
  MemoryItem,
  MemoryKind,
  MemorySensitivity,
  MemorySource,
  MemoryStatus,
} from '@kepcup/shared';
import { newId } from '@kepcup/shared';
import type { SqliteDatabase } from '../infra/db.js';
import type { Database } from '../data/types.js';
import { sqliteRaw } from '../data/sqlite.js';
import type { CoreLogger } from '../infra/logger.js';
import { segmentForFts, buildFtsOrQuery } from '../infra/text-segment.js';
import { WikiIndexStore } from '../wiki/index-store.js';

const require = createRequire(import.meta.url);

/**
 * Best-first window of the dedupe KNN scan (#bestCosine): the principal filter
 * (memory_items column) cannot be pushed into the vec0 scan, so a window keeps
 * a same-principal near-duplicate findable behind a few closer cross-principal
 * rows. Near-duplicates (cosine > 0.92) rank at the very top in practice; 16
 * bounds the scan cost. Dormant installs match every row, so the first hit is
 * the global nearest — the old k = 1 behaviour.
 */
const VEC_DEDUPE_K = 16;

/**
 * sqlite-vec loads lazily, per connection, and degrades to full-text search
 * when it cannot (P13). The module is a devDependency, so packaged builds may
 * not contain it, and win32-arm64 has no upstream extension — a static import
 * would crash core at module-load time.
 *
 * The load has to happen before every vec0 statement, and synchronously
 * relative to them: memory_vec survives process restarts; a fresh connection
 * that selects from it before load() throws SQLite's "no such module: vec0".
 * `load` is SQLite-only and takes the raw better-sqlite3 connection, which is
 * what `sqliteRaw` unwraps (it throws `DB_DIALECT` on any other dialect, and
 * the caller treats that as "vec unavailable").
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

interface MemoryItemRow {
  id: string;
  kind: MemoryKind;
  content: string;
  subject: string | null;
  source: MemorySource;
  evidence_json: string;
  origin: 'private' | 'project';
  origin_conversation_id: string | null;
  source_principal_id: string | null;
  confidence: number;
  sensitivity: MemorySensitivity;
  due_at: number | null;
  valid_until: number | null;
  status: MemoryStatus;
  supersedes: string | null;
  last_used_at: number | null;
  use_count: number;
  created_at: number;
  updated_at: number;
}

/**
 * A memory item with its source principal (62.11 C12, docs/design/
 * 62-team-server/05-profile-and-memory.md §3): the principal whose run produced
 * the entry (`null` = shared / single-user status quo). The shared `MemoryItem`
 * type stays untouched (packages/shared is a fixed RPC contract); the field
 * travels as a core-local extension for the audience rules in retrieve.ts.
 */
export type ScopedMemoryItem = MemoryItem & { sourcePrincipalId: string | null };

function rowToItem(botId: string, row: MemoryItemRow): ScopedMemoryItem {
  return {
    id: row.id,
    botId,
    kind: row.kind,
    content: row.content,
    subject: row.subject,
    source: row.source,
    evidence: JSON.parse(row.evidence_json) as MemoryEvidence[],
    origin: row.origin,
    originConversationId: row.origin_conversation_id,
    sourcePrincipalId: row.source_principal_id,
    confidence: row.confidence,
    sensitivity: row.sensitivity,
    dueAt: row.due_at,
    validUntil: row.valid_until,
    status: row.status,
    supersedes: row.supersedes,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Keyset position in `(updated_at ASC, id ASC)` order (M4.5 P3 paging). */
export interface MemoryPageCursor {
  updatedAt: number;
  id: string;
}

export interface MemoryPageQuery {
  /** Inclusive lower bound on updated_at (incremental watermark). */
  since?: number | undefined;
  /** Exclusive keyset position: `(updated_at, id) > (after.updatedAt, after.id)`. */
  after?: MemoryPageCursor | undefined;
  /** 1..500; one extra row is read to compute hasMore. */
  limit: number;
}

export interface MemoryPage {
  rows: ScopedMemoryItem[];
  hasMore: boolean;
}

export interface NewMemoryItem {
  kind: MemoryKind;
  content: string;
  subject?: string | null;
  source: MemorySource;
  evidence: MemoryEvidence[];
  origin: 'private' | 'project';
  originConversationId?: string | null;
  /** C12: the principal whose conversation produced this entry (null = shared). */
  sourcePrincipalId?: string | null;
  confidence: number;
  sensitivity: MemorySensitivity;
  dueAt?: number | null;
  validUntil?: number | null;
  supersedes?: string | null;
}

export interface MemoryStoreDeps {
  db: Database;
  clock: () => number;
  logger?: CoreLogger;
}

/**
 * One bot's private memory (memory_items / memory_fts / memory_vec in
 * memory.db). All FTS writes go through text-segment; memory_vec (sqlite-vec
 * vec0) is created lazily once an embedding dimension is known and rebuilt
 * when it changes (docs/dev/03-data-model.md "memory.db").
 */
export class MemoryStore {
  readonly #db: Database;
  readonly #clock: () => number;
  readonly #logger: CoreLogger | undefined;
  #botId: string | null = null;
  /** sqlite-vec is load-once per connection. */
  #vecLoaded = false;
  /** load() failed on this connection; do not touch memory_vec again. */
  #vecLoadFailed = false;
  /** The wiki_fts slice lives in the same memory.db (P09); delegated, not duplicated. */
  readonly #wikiIndex: WikiIndexStore;

  constructor(deps: MemoryStoreDeps) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#wikiIndex = new WikiIndexStore(deps.db);
  }

  /** The owning bot (set by MemoryDbManager.for via withBot). */
  get botId(): string {
    if (this.#botId === null) throw new Error('MemoryStore used before setBot');
    return this.#botId;
  }

  setBot(botId: string): void {
    this.#botId = botId;
  }

  get #id(): string {
    return this.botId;
  }

  // --- basic CRUD -----------------------------------------------------------

  async getItem(id: string): Promise<ScopedMemoryItem | null> {
    const row = (await this.#db.prepare('select * from memory_items where id = ?').get(id)) as
      MemoryItemRow | undefined;
    return row ? rowToItem(this.#id, row) : null;
  }

  async list(
    options: { status?: MemoryStatus | undefined; kind?: MemoryKind | undefined } = {},
  ): Promise<ScopedMemoryItem[]> {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (options.status !== undefined) {
      clauses.push('status = ?');
      params.push(options.status);
    }
    if (options.kind !== undefined) {
      clauses.push('kind = ?');
      params.push(options.kind);
    }
    const where = clauses.length > 0 ? `where ${clauses.join(' and ')}` : '';
    const rows = (await this.#db
      .prepare(`select * from memory_items ${where} order by created_at desc`)
      .all(...params)) as MemoryItemRow[];
    return rows.map((row) => rowToItem(this.#id, row));
  }

  async activeItems(): Promise<ScopedMemoryItem[]> {
    return await this.list({ status: 'active' });
  }

  /**
   * One keyset page ordered by `(updated_at ASC, id ASC)` (M4.5 P3). `since`
   * is an inclusive watermark on updated_at; `after` skips everything at or
   * before the previous page's last row. One extra row is fetched to report
   * hasMore without a second query. The paging index lives in memory
   * migration 0006, so this query is read-only.
   */
  async listPage(options: MemoryPageQuery): Promise<MemoryPage> {
    const limit = options.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new RangeError(
        `memory listPage limit must be an integer in 1..500 (got ${String(limit)})`,
      );
    }
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const since =
      options.since !== undefined && Number.isFinite(options.since) ? options.since : undefined;
    if (since !== undefined) {
      clauses.push('updated_at >= ?');
      params.push(since);
    }
    const after = options.after;
    if (after !== undefined) {
      if (!Number.isFinite(after.updatedAt) || after.id.length === 0) {
        throw new RangeError('memory listPage after needs a finite updatedAt and a non-empty id');
      }
      clauses.push('(updated_at > ? or (updated_at = ? and id > ?))');
      params.push(after.updatedAt, after.updatedAt, after.id);
    }
    const where = clauses.length > 0 ? `where ${clauses.join(' and ')}` : '';
    const rows = (await this.#db
      .prepare(`select * from memory_items ${where} order by updated_at asc, id asc limit ?`)
      .all(...params, limit + 1)) as MemoryItemRow[];
    return {
      rows: rows.slice(0, limit).map((row) => rowToItem(this.#id, row)),
      hasMore: rows.length > limit,
    };
  }

  /** Total rows in this bot's memory.db (snapshot `total`). */
  async count(): Promise<number> {
    const row = (await this.#db.prepare('select count(*) as count from memory_items').get()) as {
      count: number;
    };
    return row.count;
  }

  /**
   * True when the exact `(updated_at, id)` keyset anchor still exists. A
   * missing row (hard delete or an update that moved updated_at) makes a
   * snapshot cursor stale: the caller must restart from the first page.
   */
  async hasAnchor(anchor: MemoryPageCursor): Promise<boolean> {
    const row = (await this.#db
      .prepare('select 1 as found from memory_items where updated_at = ? and id = ? limit 1')
      .get(anchor.updatedAt, anchor.id)) as { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Similarity dedupe (docs/dev/phases/P07-memory.md 写入校验 rule 6): with
   * vectors, cosine > 0.92 against active items; without, exact full-text
   * match. Returns the similar active item so the caller refreshes it instead
   * of inserting. Dedupe never crosses the source-principal boundary (62.11
   * C12): `sourcePrincipalId` groups the comparison — NULL matches NULL (the
   * shared / single-user bucket), so two principals writing the same sentence
   * keep two entries.
   */
  async findSimilar(
    content: string,
    embedding: Float32Array | null,
    sourcePrincipalId?: string | null,
  ): Promise<ScopedMemoryItem | null> {
    // Cosine only when THIS connection has vec0 loaded. Otherwise exact text:
    // querying a leftover memory_vec throws "no such module: vec0".
    if (embedding !== null && (await this.#vecQueryable())) {
      const best = await this.#bestCosine(embedding, sourcePrincipalId ?? null);
      if (best !== null) return await this.getItem(best);
      return null;
    }
    return await this.#exactActive(content, sourcePrincipalId ?? null);
  }

  async #exactActive(
    content: string,
    sourcePrincipalId: string | null,
  ): Promise<ScopedMemoryItem | null> {
    const row = (await this.#db
      .prepare(
        "select id from memory_items where status = 'active' and trim(content) = trim(?) and ifnull(source_principal_id, '') = ? order by rowid limit 1",
      )
      .get(content, sourcePrincipalId ?? '')) as { id: string } | undefined;
    return row ? await this.getItem(row.id) : null;
  }

  async #bestCosine(
    embedding: Float32Array,
    sourcePrincipalId: string | null,
  ): Promise<string | null> {
    if (!this.#vecLoaded || !(await this.#vecTableExists())) return null;
    // The principal filter lives on memory_items, so sqlite-vec cannot apply it
    // during the KNN scan (only constraints on the virtual table's own columns
    // are pushed down): with k = 1 the globally nearest vector of ANOTHER
    // principal would shadow a same-principal near-duplicate behind it. Fetch a
    // small best-first window instead and keep the nearest same-principal row
    // (dormant installs: the filter matches every row, so this is rows[0] of
    // the plain k = 1 query — identical behaviour).
    const rows = (await this.#db
      .prepare(
        `select v.item_rowid, v.distance from memory_vec v join memory_items m on m.rowid = v.item_rowid
         where v.embedding match ? and k = ${String(VEC_DEDUPE_K)} and ifnull(m.source_principal_id, '') = ?`,
      )
      .all(this.#toBlob(embedding), sourcePrincipalId ?? '')) as Array<{
      item_rowid: number;
      distance: number;
    }>;
    const best = rows[0];
    if (!best) return null;
    // vec0 default distance is L2; cosine > 0.92 ⇔ L2² < 2 - 2·0.92 = 0.16
    // for unit-normalized vectors, which every embedder input is normalized to.
    if (best.distance * best.distance >= 0.16) return null;
    const item = (await this.#db
      .prepare('select id from memory_items where rowid = ?')
      .get(best.item_rowid)) as { id: string } | undefined;
    if (!item) return null;
    const full = await this.getItem(item.id);
    return full !== null && full.status === 'active' ? full.id : null;
  }

  /**
   * The row just written, read back. Null only when the row vanished between
   * the write and the read, which is a broken invariant rather than a result:
   * it is reported instead of handed to the caller as a value.
   */
  async #readBack(id: string): Promise<ScopedMemoryItem> {
    const item = await this.getItem(id);
    if (item === null) throw new Error(`memory item ${id} is missing after its write`);
    return item;
  }

  /** Inserts an item; FTS via text-segment. Returns the created row. */
  async insert(input: NewMemoryItem): Promise<ScopedMemoryItem> {
    const now = this.#clock();
    const id = newId('mem');
    await this.#db
      .prepare(
        'insert into memory_items (id, kind, content, subject, source, evidence_json, origin, origin_conversation_id, source_principal_id, confidence, sensitivity, due_at, valid_until, status, supersedes, use_count, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
      )
      .run(
        id,
        input.kind,
        input.content,
        input.subject ?? null,
        input.source,
        JSON.stringify(input.evidence),
        input.origin,
        input.originConversationId ?? null,
        input.sourcePrincipalId ?? null,
        input.confidence,
        input.sensitivity,
        input.dueAt ?? null,
        input.validUntil ?? null,
        'active',
        input.supersedes ?? null,
        now,
        now,
      );
    await this.#writeFts(id, input.content);
    return await this.#readBack(id);
  }

  /** User edit / curation content update: rewrites FTS, marks updated. */
  async updateContent(id: string, content: string): Promise<ScopedMemoryItem> {
    await this.#db
      .prepare('update memory_items set content = ?, updated_at = ? where id = ?')
      .run(content, this.#clock(), id);
    await this.#db.prepare('delete from memory_fts where item_id = ?').run(id);
    await this.#writeFts(id, content);
    return await this.#readBack(id);
  }

  /**
   * Host-managed entry scope (C12 sourcePrincipalId; T10): set / clear the
   * entry's source principal — `null` moves the entry to the shared bucket
   * (the retrieval audience filter passes shared entries everywhere). The
   * vector row is keyed by item id and reads the source back on join, so no
   * vec-table write is needed here.
   */
  async setSource(id: string, sourcePrincipalId: string | null): Promise<ScopedMemoryItem> {
    await this.#db
      .prepare('update memory_items set source_principal_id = ?, updated_at = ? where id = ?')
      .run(sourcePrincipalId, this.#clock(), id);
    return await this.#readBack(id);
  }

  /** Only refreshes updated_at (similarity dedupe hit). */
  async touch(id: string): Promise<void> {
    await this.#db
      .prepare('update memory_items set updated_at = ? where id = ?')
      .run(this.#clock(), id);
  }

  async retract(id: string): Promise<void> {
    await this.#db
      .prepare("update memory_items set status = 'retracted', updated_at = ? where id = ?")
      .run(this.#clock(), id);
    await this.#deleteFts(id);
    await this.#deleteVecRow(id);
  }

  async supersede(id: string): Promise<void> {
    await this.#db
      .prepare("update memory_items set status = 'superseded', updated_at = ? where id = ?")
      .run(this.#clock(), id);
    await this.#deleteFts(id);
    await this.#deleteVecRow(id);
  }

  /**
   * Commitments voided by conversation deletion / group removal (P07 级联).
   * Returns the voided ids so the schedule linkage (P10) can cancel the
   * corresponding定时任务.
   */
  async voidCommitmentsOfConversation(conversationId: string): Promise<string[]> {
    const affected = (await this.#db
      .prepare(
        "select id from memory_items where kind = 'commitment' and origin_conversation_id = ? and status = 'active'",
      )
      .all(conversationId)) as Array<{ id: string }>;
    if (affected.length === 0) return [];
    const placeholders = affected.map(() => '?').join(',');
    await this.#db
      .prepare(
        `update memory_items set status = 'void', updated_at = ? where id in (${placeholders})`,
      )
      .run(this.#clock(), ...affected.map((row) => row.id));
    return affected.map((row) => row.id);
  }

  /**
   * D88 承诺随定时任务移交：来源 Bot 的这条承诺作废（不再进 `<my_state>`）。只动 active
   * 的；返回是否真的改了（已经 void = false，可重入）。
   */
  async voidItem(id: string): Promise<boolean> {
    const changed = (
      await this.#db
        .prepare(
          "update memory_items set status = 'void', updated_at = ? where id = ? and status = 'active'",
        )
        .run(this.#clock(), id)
    ).changes;
    if (changed === 0) return false;
    await this.#deleteFts(id);
    await this.#deleteVecRow(id);
    return true;
  }

  /**
   * D88 移交复制的幂等判据：这个库里由 `handoverId` 从 `fromItemId` 复制来的那条（任何
   * 状态，active 的优先、其次最新的；没有 = null）。来源记录在 `evidence_json` 的
   * `{handoverId, fromBotId, fromItemId}`。
   */
  async findHandoverCopy(handoverId: string, fromItemId: string): Promise<ScopedMemoryItem | null> {
    const row = (await this.#db
      .prepare(
        `select m.* from memory_items m
         where exists (
           select 1 from json_each(m.evidence_json) e
           where json_extract(e.value, '$.handoverId') = ?
             and json_extract(e.value, '$.fromItemId') = ?
         )
         order by (m.status = 'active') desc, m.rowid desc limit 1`,
      )
      .get(handoverId, fromItemId)) as MemoryItemRow | undefined;
    return row ? rowToItem(this.#id, row) : null;
  }

  /** Active, unexpired entry with exactly this content (trimmed), or null. */
  async activeWithContent(content: string): Promise<ScopedMemoryItem | null> {
    return await this.#exactActive(content, null);
  }

  /** Injected entries get their usage counters bumped (P07 任务 3). */
  async markUsed(ids: string[]): Promise<void> {
    const now = this.#clock();
    const stmt = this.#db.prepare(
      'update memory_items set last_used_at = ?, use_count = use_count + 1 where id = ?',
    );
    for (const id of ids) await stmt.run(now, id);
  }

  async commitments(): Promise<ScopedMemoryItem[]> {
    const rows = (await this.#db
      .prepare(
        "select * from memory_items where kind = 'commitment' and status = 'active' order by due_at is null, due_at",
      )
      .all()) as MemoryItemRow[];
    return rows.map((row) => rowToItem(this.#id, row));
  }

  /** Batches of one kind for consolidation (docs 任务 9, ≤50 per batch). */
  async activeByKind(kind: MemoryKind, limit: number): Promise<ScopedMemoryItem[]> {
    const rows = (await this.#db
      .prepare(
        "select * from memory_items where status = 'active' and kind = ? order by created_at limit ?",
      )
      .all(kind, limit)) as MemoryItemRow[];
    return rows.map((row) => rowToItem(this.#id, row));
  }

  /** Expired entries (valid_until passed) become superseded directly. */
  async expirePastValidUntil(now: number): Promise<number> {
    return (
      await this.#db
        .prepare(
          "update memory_items set status = 'superseded', updated_at = ? where status = 'active' and valid_until is not null and valid_until <= ?",
        )
        .run(this.#clock(), now)
    ).changes;
  }

  // --- retrieval -------------------------------------------------------------

  /** FTS candidates (bm25-ranked, OR composition), active & unexpired only. */
  async searchFts(queryText: string, limit: number): Promise<ScopedMemoryItem[]> {
    const query = buildFtsOrQuery(queryText);
    if (query === null) return [];
    const rows = (await this.#db
      .prepare(
        `select m.* from memory_fts f join memory_items m on m.id = f.item_id
         where memory_fts match ? and m.status = 'active'
           and (m.valid_until is null or m.valid_until > ?)
         order by bm25(memory_fts) limit ?`,
      )
      .all(query, this.#clock(), limit)) as MemoryItemRow[];
    return rows.map((row) => rowToItem(this.#id, row));
  }

  // --- meta ------------------------------------------------------------------

  async getMeta(key: string): Promise<string | null> {
    const row = (await this.#db.prepare('select value from meta where key = ?').get(key)) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.#db
      .prepare(
        'insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
      )
      .run(key, value);
  }

  // --- vectors (sqlite-vec, created when an embedder is ready) -----------------

  async vecDim(): Promise<number | null> {
    const stored = await this.getMeta('embedding_dim');
    return stored !== null ? Number(stored) : null;
  }

  async vecModelId(): Promise<string | null> {
    return await this.getMeta('embedding_model');
  }

  async #vecTableExists(): Promise<boolean> {
    const row = (await this.#db
      .prepare("select name from sqlite_master where type = 'table' and name = 'memory_vec'")
      .get()) as { name: string } | undefined;
    return row !== undefined;
  }

  /**
   * Creates / recreates memory_vec at the given dimension (vec0, docs 原文).
   * Recomputing existing rows is the caller's (rebuild job's) job. Returns
   * 'unavailable' when sqlite-vec cannot be loaded (packaged devDependency
   * exclusion, win32-arm64) — callers then degrade to full-text search.
   */
  async ensureVecTable(
    modelId: string,
    dim: number,
  ): Promise<'created' | 'exists' | 'recreated' | 'unavailable'> {
    if (!this.#ensureVecLoaded()) return 'unavailable';
    const currentDim = await this.vecDim();
    const currentModel = await this.vecModelId();
    if ((await this.#vecTableExists()) && currentDim === dim && currentModel === modelId) {
      return 'exists';
    }
    const firstCreation = currentDim === null;
    if (await this.#vecTableExists()) {
      // Model/dim changed: drop everything, the rebuild job recomputes.
      await this.#db.exec('drop table memory_vec');
    }
    await this.#db.exec(
      `create virtual table memory_vec using vec0(item_rowid integer primary key, embedding float[${dim}])`,
    );
    await this.setMeta('embedding_dim', String(dim));
    await this.setMeta('embedding_model', modelId);
    return firstCreation ? 'created' : 'recreated';
  }

  async upsertVec(itemRowid: number, embedding: Float32Array): Promise<void> {
    if (!(await this.#vecQueryable())) return;
    await this.#db.prepare('delete from memory_vec where item_rowid = ?').run(BigInt(itemRowid));
    await this.#db
      .prepare('insert into memory_vec(item_rowid, embedding) values (?, ?)')
      .run(BigInt(itemRowid), this.#toBlob(embedding));
  }

  /** KNN over memory_vec; returns item ids ordered by distance. */
  async knn(query: Float32Array, k: number): Promise<ScopedMemoryItem[]> {
    if (!(await this.#vecQueryable())) return [];
    const rows = (await this.#db
      .prepare(
        `select m.* from memory_vec v join memory_items m on m.rowid = v.item_rowid
         where v.embedding match ? and k = ? and m.status = 'active'
           and (m.valid_until is null or m.valid_until > ?)
         order by v.distance`,
      )
      .all(this.#toBlob(query), k, this.#clock())) as MemoryItemRow[];
    return rows.map((row) => rowToItem(this.#id, row));
  }

  /**
   * Exports the raw vectors keyed by memory item id (M4 bridge: the Go gateway
   * mirrors memory_vec into `bot_memories` / pgvector). `since` filters by the
   * item's updated_at (the same watermark as MemoryService.exportSnapshot); a
   * non-finite `since` means no watermark.
   *
   * A connection without a loadable / existing memory_vec exports an empty map
   * instead of throwing: packaged builds may not ship sqlite-vec, and a missing
   * vector index is the documented FTS-only degradation.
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

  /** rowid of an item (vec0 PK space). */
  async rowidOf(id: string): Promise<number | null> {
    const row = (await this.#db.prepare('select rowid from memory_items where id = ?').get(id)) as
      { rowid: number } | undefined;
    return row?.rowid ?? null;
  }

  async allActiveWithRowids(): Promise<Array<{ item: ScopedMemoryItem; rowid: number }>> {
    const rows = (await this.#db
      .prepare("select *, rowid as _rowid from memory_items where status = 'active'")
      .all()) as Array<MemoryItemRow & { _rowid: number }>;
    return rows.map((row) => ({ item: rowToItem(this.#id, row), rowid: row._rowid }));
  }

  /**
   * Loads sqlite-vec into this connection before any vec0 statement.
   * Failure is sticky for the connection and degrades to full text; it must
   * not escape into a conversation run.
   */
  #ensureVecLoaded(): boolean {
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

  /** True only when this connection can execute vec0 SQL against memory_vec. */
  async #vecQueryable(): Promise<boolean> {
    return this.#ensureVecLoaded() && (await this.#vecTableExists());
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

  async #writeFts(id: string, content: string): Promise<void> {
    await this.#db
      .prepare('insert into memory_fts (segmented_text, item_id) values (?, ?)')
      .run(segmentForFts(content), id);
  }

  async #deleteFts(id: string): Promise<void> {
    await this.#db.prepare('delete from memory_fts where item_id = ?').run(id);
  }

  async #deleteVecRow(id: string): Promise<void> {
    if (!(await this.#vecQueryable())) return;
    const rowid = await this.rowidOf(id);
    if (rowid === null) return;
    await this.#db.prepare('delete from memory_vec where item_rowid = ?').run(BigInt(rowid));
  }

  // --- wiki_fts (P09; delegated to WikiIndexStore, same memory.db) --------------

  /** Replaces the index row of one wiki page (incremental maintenance update). */
  async wikiUpsertPage(pagePath: string, title: string, content: string): Promise<void> {
    await this.#wikiIndex.wikiUpsertPage(pagePath, title, content);
  }

  async wikiDeletePage(pagePath: string): Promise<void> {
    await this.#wikiIndex.wikiDeletePage(pagePath);
  }

  /** Drops every wiki page row (rollback / full reindex). */
  async wikiClearPages(): Promise<void> {
    await this.#wikiIndex.wikiClearPages();
  }

  /** Wiki page search (wiki_search tool / wiki.search RPC). */
  async wikiSearch(
    queryText: string,
    limit: number,
  ): Promise<Array<{ path: string; title: string; snippet: string }>> {
    return await this.#wikiIndex.wikiSearch(queryText, limit);
  }

  /** Distinct indexed page count (bot-deletion dialog preview). */
  async wikiPageCount(): Promise<number> {
    return await this.#wikiIndex.wikiPageCount();
  }

  /** All indexed page paths (startup FTS reconciliation, BR-P09-009). */
  async wikiPagePaths(): Promise<string[]> {
    return await this.#wikiIndex.wikiPagePaths();
  }

  /**
   * Test/IPC surface: the raw connection stays internal otherwise. No
   * checkpoint of its own: the adapter's `close` runs the driver shutdown
   * (`closeDatabase`: a PASSIVE checkpoint, then the close, after which SQLite
   * removes the WAL of a cleanly closed last connection), and a checkpoint
   * would be a SQLite-only detail in dialect-neutral code.
   */
  async close(): Promise<void> {
    await this.#db.close();
  }
}
