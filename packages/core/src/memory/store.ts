import type {
  MemoryEvidence,
  MemoryItem,
  MemoryKind,
  MemorySensitivity,
  MemorySource,
  MemoryStatus,
} from '@kepcup/shared';
import { newId } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { DatabaseIndexFactory, SearchIndex } from '../data/search.js';
import { resolveSearchIndex, resolveVectorIndex } from '../data/search-index.js';
import type { VectorIndex, VectorMetric } from '../data/vector.js';
import type { CoreLogger } from '../infra/logger.js';
import { segmentForFts, segmentTerms } from '../infra/text-segment.js';
import { WikiIndexStore } from '../wiki/index-store.js';

/**
 * Best-first window of the dedupe KNN scan (findSimilar): the principal
 * filter (memory_items column) cannot be pushed into the vec0 scan, so a
 * window keeps a same-principal near-duplicate findable behind a few closer
 * cross-principal rows. Near-duplicates (cosine > 0.92) rank at the very top
 * in practice; 16 bounds the scan cost. Dormant installs match every row, so
 * the first hit is the global nearest — the old k = 1 behaviour.
 */
const VEC_DEDUPE_K = 16;

/**
 * L2² of a cosine-0.92 near-duplicate for unit-normalized vectors (every
 * embedder input is normalized): 2 - 2·0.92 = 0.16. sqlite-vec's distance is
 * L2.
 */
const VEC_DEDUPE_MAX_DISTANCE_SQUARED = 0.16;

/**
 * Cosine distance of a cosine-0.92 near-duplicate: 1 - 0.92 = 0.08. pgvector's
 * `<=>` returns cosine distance, so the raw L2² threshold above would mean
 * cosine ≤ 0.6 there (a much wider radius) — the metric decides which one
 * applies.
 */
const VEC_DEDUPE_MAX_COSINE_DISTANCE = 0.08;

/**
 * Whether a raw KNN distance counts as a near-duplicate (write-validation rule
 * 6): cosine similarity > 0.92 for normalized vectors, equivalently L2² < 0.16
 * (2 - 2·0.92). The two metrics use different scales, so the comparison goes
 * through `VectorIndex.capabilities().metric` rather than assuming sqlite-vec's
 * L2 (the PostgreSQL adapter returns cosine distance).
 *
 * Exported for the threshold unit tests; the memory store's dedupe policy.
 */
export function isNearDuplicate(distance: number, metric: VectorMetric): boolean {
  return metric === 'cosine'
    ? distance < VEC_DEDUPE_MAX_COSINE_DISTANCE
    : distance * distance < VEC_DEDUPE_MAX_DISTANCE_SQUARED;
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
  /** Index factory of the provider (search P3A, vectors P3V-A); absent = dialect fallback. */
  indexes?: DatabaseIndexFactory | undefined;
}

/**
 * One bot's private memory (memory_items plus its full-text and vector index
 * rows). On PostgreSQL the same rows live in the shared memory schema, where
 * every statement carries `bot_id`; the full-text rows go through
 * `SearchIndex` (`PgSearchIndex`, `memory_search` / `wiki_search`) and the
 * vectors through `VectorIndex` (`PgVectorIndex`, pgvector). On SQLite both
 * are the historical FTS5 / sqlite-vec tables.
 * FTS writes go through text-segment; the vector storage (sqlite-vec vec0 on
 * SQLite) is created lazily once an embedding dimension is known and rebuilt
 * when it changes (docs/dev/03-data-model.md "memory.db"). P3V-A moved the
 * vec0 DDL, rowid association, blob codec and metadata into `VectorIndex`
 * implementations (`data/sqlite-vector.ts`); this class keeps item rows and
 * the dedupe policy.
 */
export class MemoryStore {
  readonly #db: Database;
  readonly #clock: () => number;
  readonly #logger: CoreLogger | undefined;
  /**
   * PostgreSQL keeps every bot's rows in one shared schema, so each statement
   * must carry `bot_id`; SQLite opens one file per bot and needs no filter.
   */
  readonly #pg: boolean;
  #botId: string | null = null;
  /** The wiki_fts slice lives in the same memory.db (P09); delegated, not duplicated. */
  readonly #wikiIndex: WikiIndexStore;
  /** The memory FTS index; `botId` is a PostgreSQL scope, the file is the SQLite one. */
  readonly #search: SearchIndex;
  /** Factory the vector index is created from (P3V-A); absent = dialect fallback. */
  readonly #indexes: DatabaseIndexFactory | undefined;
  /**
   * The vector index, created lazily: its Bot scope is only known after
   * `setBot`, which the manager calls right after construction. Null until
   * first use; reset when the Bot changes.
   */
  #vectors: VectorIndex | null = null;

  constructor(deps: MemoryStoreDeps) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#pg = deps.db.dialect === 'postgres';
    this.#indexes = deps.indexes;
    this.#search = resolveSearchIndex(deps.db, deps.indexes);
    this.#wikiIndex = new WikiIndexStore(deps.db, {
      ...(deps.indexes !== undefined ? { indexes: deps.indexes } : {}),
      scope: () => (this.#botId === null ? null : { ownerKind: 'bot', ownerId: this.#botId }),
    });
  }

  /** The owning bot (set by MemoryDbManager.for via withBot). */
  get botId(): string {
    if (this.#botId === null) throw new Error('MemoryStore used before setBot');
    return this.#botId;
  }

  setBot(botId: string): void {
    // The vector index is bound to the Bot scope; a different Bot needs one.
    if (this.#botId !== botId) this.#vectors = null;
    this.#botId = botId;
  }

  /** The vector index of this store's Bot (lazy: `setBot` runs after construction). */
  #vectorIndex(): VectorIndex {
    // An unbound store (test fixtures reading only SQLite tables) has no Bot
    // scope; the SQLite index only uses the id in log records, while a
    // PostgreSQL store is always bound before its vector methods run.
    this.#vectors ??= resolveVectorIndex(this.#db, this.#indexes, this.#botId ?? '', this.#logger);
    return this.#vectors;
  }

  get #id(): string {
    return this.botId;
  }

  /**
   * Parameters of a bot-scoped statement: the bot id comes first on
   * PostgreSQL, nothing is added on SQLite. A statement that puts `bot_id` in
   * the middle of its value list orders the parameters to match.
   */
  #scoped(...values: unknown[]): unknown[] {
    return this.#pg ? [this.#id, ...values] : values;
  }

  // --- basic CRUD -----------------------------------------------------------

  async getItem(id: string): Promise<ScopedMemoryItem | null> {
    const sql = this.#pg
      ? 'select * from memory_items where bot_id = ? and id = ?'
      : 'select * from memory_items where id = ?';
    const row = (await this.#db.prepare(sql).get(...this.#scoped(id))) as MemoryItemRow | undefined;
    return row ? rowToItem(this.#id, row) : null;
  }

  async list(
    options: { status?: MemoryStatus | undefined; kind?: MemoryKind | undefined } = {},
  ): Promise<ScopedMemoryItem[]> {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (this.#pg) {
      clauses.push('bot_id = ?');
      params.push(this.#id);
    }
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
    if (this.#pg) {
      clauses.push('bot_id = ?');
      params.push(this.#id);
    }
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
    const sql = this.#pg
      ? 'select count(*) as count from memory_items where bot_id = ?'
      : 'select count(*) as count from memory_items';
    const row = (await this.#db.prepare(sql).get(...this.#scoped())) as { count: number };
    return row.count;
  }

  /**
   * True when the exact `(updated_at, id)` keyset anchor still exists. A
   * missing row (hard delete or an update that moved updated_at) makes a
   * snapshot cursor stale: the caller must restart from the first page.
   */
  async hasAnchor(anchor: MemoryPageCursor): Promise<boolean> {
    const sql = this.#pg
      ? 'select 1 as found from memory_items where bot_id = ? and updated_at = ? and id = ? limit 1'
      : 'select 1 as found from memory_items where updated_at = ? and id = ? limit 1';
    const row = (await this.#db.prepare(sql).get(...this.#scoped(anchor.updatedAt, anchor.id))) as
      { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Similarity dedupe (docs/dev/phases/P07-memory.md 写入校验 rule 6): with
   * vectors, cosine > 0.92 against active items; without, exact full-text
   * match. Returns the similar active item so the caller refreshes it instead
   * of inserting. Dedupe never crosses the source-principal boundary (62.11
   * C12): `sourcePrincipalId` groups the comparison — NULL matches NULL (the
   * shared / single-user bucket), so two principals writing the same sentence
   * keep two entries. `kind` scopes the match to one memory kind when given
   * (explicit commitment writes dedupe only against commitments).
   */
  async findSimilar(
    content: string,
    embedding: Float32Array | null,
    sourcePrincipalId?: string | null,
    kind?: MemoryKind,
  ): Promise<ScopedMemoryItem | null> {
    // Cosine only when THIS connection has a usable vector index. Otherwise
    // exact text: querying a leftover vec0 table without the module throws
    // "no such module: vec0".
    const principalKey = sourcePrincipalId ?? '';
    if (embedding !== null) {
      const vectors = this.#vectorIndex();
      const capabilities = await vectors.capabilities();
      // The metric decides the near-duplicate scale (L2 on sqlite-vec, cosine
      // on pgvector); a vector index that is present but has no recorded
      // dimension cannot answer KNN, so dedupe falls back to exact text.
      if (capabilities.available && (await vectors.current()).dimensions !== null) {
        const hits = await vectors.knn(embedding, VEC_DEDUPE_K, { principalKey });
        for (const hit of hits) {
          if (!isNearDuplicate(hit.distance, capabilities.metric)) break;
          const item = await this.getItem(hit.id);
          if (
            item !== null &&
            item.status === 'active' &&
            (kind === undefined || item.kind === kind)
          ) {
            return item;
          }
        }
        return null;
      }
    }
    return await this.#exactActive(content, sourcePrincipalId ?? null, kind);
  }

  async #exactActive(
    content: string,
    sourcePrincipalId: string | null,
    kind?: MemoryKind,
  ): Promise<ScopedMemoryItem | null> {
    const kindClause = kind === undefined ? '' : ' and kind = ?';
    // PostgreSQL has no rowid; created_at/id is the stable insertion order.
    const sql = this.#pg
      ? `select id from memory_items where bot_id = ? and status = 'active' and trim(content) = trim(?) and coalesce(source_principal_id, '') = ?${kindClause} order by created_at, id limit 1`
      : `select id from memory_items where status = 'active' and trim(content) = trim(?) and ifnull(source_principal_id, '') = ?${kindClause} order by rowid limit 1`;
    const row = (await this.#db
      .prepare(sql)
      .get(
        ...this.#scoped(
          content,
          sourcePrincipalId ?? '',
          ...(kind === undefined ? [] : [kind]),
        ),
      )) as { id: string } | undefined;
    return row ? await this.getItem(row.id) : null;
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
    const sql = this.#pg
      ? 'insert into memory_items (bot_id, id, kind, content, subject, source, evidence_json, origin, origin_conversation_id, source_principal_id, confidence, sensitivity, due_at, valid_until, status, supersedes, use_count, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)'
      : 'insert into memory_items (id, kind, content, subject, source, evidence_json, origin, origin_conversation_id, source_principal_id, confidence, sensitivity, due_at, valid_until, status, supersedes, use_count, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)';
    await this.#db
      .prepare(sql)
      .run(
        ...this.#scoped(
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
        ),
      );
    await this.#writeFts(id, input.content);
    return await this.#readBack(id);
  }

  /** User edit / curation content update: rewrites FTS, marks updated. */
  async updateContent(id: string, content: string): Promise<ScopedMemoryItem> {
    const sql = this.#pg
      ? 'update memory_items set content = ?, updated_at = ? where bot_id = ? and id = ?'
      : 'update memory_items set content = ?, updated_at = ? where id = ?';
    await this.#db.prepare(sql).run(content, this.#clock(), ...this.#scoped(id));
    await this.#deleteFts(id);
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
    const sql = this.#pg
      ? 'update memory_items set source_principal_id = ?, updated_at = ? where bot_id = ? and id = ?'
      : 'update memory_items set source_principal_id = ?, updated_at = ? where id = ?';
    await this.#db.prepare(sql).run(sourcePrincipalId, this.#clock(), ...this.#scoped(id));
    return await this.#readBack(id);
  }

  /** Explicit remember refresh of a commitment's due date (dedupe hit). */
  async updateDueAt(id: string, dueAt: number | null): Promise<ScopedMemoryItem> {
    const sql = this.#pg
      ? 'update memory_items set due_at = ?, updated_at = ? where bot_id = ? and id = ?'
      : 'update memory_items set due_at = ?, updated_at = ? where id = ?';
    await this.#db.prepare(sql).run(dueAt, this.#clock(), ...this.#scoped(id));
    return await this.#readBack(id);
  }

  /** Only refreshes updated_at (similarity dedupe hit). */
  async touch(id: string): Promise<void> {
    const sql = this.#pg
      ? 'update memory_items set updated_at = ? where bot_id = ? and id = ?'
      : 'update memory_items set updated_at = ? where id = ?';
    await this.#db.prepare(sql).run(this.#clock(), ...this.#scoped(id));
  }

  async retract(id: string): Promise<void> {
    const sql = this.#pg
      ? "update memory_items set status = 'retracted', updated_at = ? where bot_id = ? and id = ?"
      : "update memory_items set status = 'retracted', updated_at = ? where id = ?";
    await this.#db.prepare(sql).run(this.#clock(), ...this.#scoped(id));
    await this.#deleteFts(id);
    await this.#vectorIndex().delete(id);
  }

  async supersede(id: string): Promise<void> {
    const sql = this.#pg
      ? "update memory_items set status = 'superseded', updated_at = ? where bot_id = ? and id = ?"
      : "update memory_items set status = 'superseded', updated_at = ? where id = ?";
    await this.#db.prepare(sql).run(this.#clock(), ...this.#scoped(id));
    await this.#deleteFts(id);
    await this.#vectorIndex().delete(id);
  }

  /**
   * Commitments voided by conversation deletion / group removal (P07 级联).
   * Returns the voided ids so the schedule linkage (P10) can cancel the
   * corresponding定时任务.
   */
  async voidCommitmentsOfConversation(conversationId: string): Promise<string[]> {
    const select = this.#pg
      ? "select id from memory_items where bot_id = ? and kind = 'commitment' and origin_conversation_id = ? and status = 'active'"
      : "select id from memory_items where kind = 'commitment' and origin_conversation_id = ? and status = 'active'";
    const affected = (await this.#db
      .prepare(select)
      .all(...this.#scoped(conversationId))) as Array<{ id: string }>;
    if (affected.length === 0) return [];
    const placeholders = affected.map(() => '?').join(',');
    const update = this.#pg
      ? `update memory_items set status = 'void', updated_at = ? where bot_id = ? and id in (${placeholders})`
      : `update memory_items set status = 'void', updated_at = ? where id in (${placeholders})`;
    await this.#db
      .prepare(update)
      .run(this.#clock(), ...this.#scoped(...affected.map((row) => row.id)));
    return affected.map((row) => row.id);
  }

  /**
   * D88 承诺随定时任务移交：来源 Bot 的这条承诺作废（不再进 `<my_state>`）。只动 active
   * 的；返回是否真的改了（已经 void = false，可重入）。
   */
  async voidItem(id: string): Promise<boolean> {
    const sql = this.#pg
      ? "update memory_items set status = 'void', updated_at = ? where bot_id = ? and id = ? and status = 'active'"
      : "update memory_items set status = 'void', updated_at = ? where id = ? and status = 'active'";
    const changed = (await this.#db.prepare(sql).run(this.#clock(), ...this.#scoped(id))).changes;
    if (changed === 0) return false;
    await this.#deleteFts(id);
    await this.#vectorIndex().delete(id);
    return true;
  }

  /**
   * D88 移交复制的幂等判据：这个库里由 `handoverId` 从 `fromItemId` 复制来的那条（任何
   * 状态，active 的优先、其次最新的；没有 = null）。来源记录在 `evidence_json` 的
   * `{handoverId, fromBotId, fromItemId}`。
   */
  async findHandoverCopy(handoverId: string, fromItemId: string): Promise<ScopedMemoryItem | null> {
    // PostgreSQL stores evidence_json as text, so the SQLite json_each scan
    // becomes jsonb_array_elements over a cast; created_at/id replaces rowid
    // as the deterministic "latest" tie-breaker.
    const sql = this.#pg
      ? `select m.* from memory_items m
         where m.bot_id = ?
           and exists (
             select 1 from jsonb_array_elements(m.evidence_json::jsonb) e
             where e->>'handoverId' = ? and e->>'fromItemId' = ?
           )
         order by (m.status = 'active') desc, m.created_at desc, m.id desc limit 1`
      : `select m.* from memory_items m
         where exists (
           select 1 from json_each(m.evidence_json) e
           where json_extract(e.value, '$.handoverId') = ?
             and json_extract(e.value, '$.fromItemId') = ?
         )
         order by (m.status = 'active') desc, m.rowid desc limit 1`;
    const row = (await this.#db.prepare(sql).get(...this.#scoped(handoverId, fromItemId))) as
      MemoryItemRow | undefined;
    return row ? rowToItem(this.#id, row) : null;
  }

  /** Active, unexpired entry with exactly this content (trimmed), or null. */
  async activeWithContent(content: string): Promise<ScopedMemoryItem | null> {
    return await this.#exactActive(content, null);
  }

  /** Injected entries get their usage counters bumped (P07 任务 3). */
  async markUsed(ids: string[]): Promise<void> {
    const now = this.#clock();
    const sql = this.#pg
      ? 'update memory_items set last_used_at = ?, use_count = use_count + 1 where bot_id = ? and id = ?'
      : 'update memory_items set last_used_at = ?, use_count = use_count + 1 where id = ?';
    const stmt = this.#db.prepare(sql);
    for (const id of ids) await stmt.run(now, ...this.#scoped(id));
  }

  async commitments(): Promise<ScopedMemoryItem[]> {
    const sql = this.#pg
      ? "select * from memory_items where bot_id = ? and kind = 'commitment' and status = 'active' order by due_at is null, due_at"
      : "select * from memory_items where kind = 'commitment' and status = 'active' order by due_at is null, due_at";
    const rows = (await this.#db.prepare(sql).all(...this.#scoped())) as MemoryItemRow[];
    return rows.map((row) => rowToItem(this.#id, row));
  }

  /** Batches of one kind for consolidation (docs 任务 9, ≤50 per batch). */
  async activeByKind(kind: MemoryKind, limit: number): Promise<ScopedMemoryItem[]> {
    const sql = this.#pg
      ? "select * from memory_items where bot_id = ? and status = 'active' and kind = ? order by created_at limit ?"
      : "select * from memory_items where status = 'active' and kind = ? order by created_at limit ?";
    const rows = (await this.#db.prepare(sql).all(...this.#scoped(kind, limit))) as MemoryItemRow[];
    return rows.map((row) => rowToItem(this.#id, row));
  }

  /** Expired entries (valid_until passed) become superseded directly. */
  async expirePastValidUntil(now: number): Promise<number> {
    const sql = this.#pg
      ? "update memory_items set status = 'superseded', updated_at = ? where bot_id = ? and status = 'active' and valid_until is not null and valid_until <= ?"
      : "update memory_items set status = 'superseded', updated_at = ? where status = 'active' and valid_until is not null and valid_until <= ?";
    return (await this.#db.prepare(sql).run(this.#clock(), ...this.#scoped(now))).changes;
  }

  // --- retrieval -------------------------------------------------------------

  /**
   * FTS candidates (bm25-ranked, OR composition), active & unexpired only.
   * The index applies the active / expiry filters and the limit before it
   * returns; hits are hydrated back into rows, preserving the index order.
   */
  async searchFts(queryText: string, limit: number): Promise<ScopedMemoryItem[]> {
    const hits = await this.#search.search(
      {
        kind: 'memory',
        text: queryText,
        terms: segmentTerms(queryText),
        mode: 'or',
        limit,
        botId: this.#id,
        now: this.#clock(),
      },
      this.#db,
    );
    if (hits.length === 0) return [];
    const placeholders = hits.map(() => '?').join(', ');
    const sql = this.#pg
      ? `select * from memory_items where bot_id = ? and id in (${placeholders})`
      : `select * from memory_items where id in (${placeholders})`;
    const rows = (await this.#db
      .prepare(sql)
      .all(...this.#scoped(...hits.map((hit) => hit.id)))) as MemoryItemRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const items: ScopedMemoryItem[] = [];
    for (const hit of hits) {
      const row = byId.get(hit.id);
      if (row !== undefined) items.push(rowToItem(this.#id, row));
    }
    return items;
  }

  // --- meta ------------------------------------------------------------------

  async getMeta(key: string): Promise<string | null> {
    const sql = this.#pg
      ? 'select value from memory_meta where bot_id = ? and key = ?'
      : 'select value from meta where key = ?';
    const row = (await this.#db.prepare(sql).get(...this.#scoped(key))) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    const sql = this.#pg
      ? 'insert into memory_meta (bot_id, key, value) values (?, ?, ?) on conflict(bot_id, key) do update set value = excluded.value'
      : 'insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value';
    await this.#db.prepare(sql).run(...this.#scoped(key, value));
  }

  // --- vectors (VectorIndex; sqlite-vec / pgvector behind it) ------------------

  async vecDim(): Promise<number | null> {
    return (await this.#vectorIndex().current()).dimensions;
  }

  async vecModelId(): Promise<string | null> {
    return (await this.#vectorIndex().current()).modelId;
  }

  /**
   * Creates / recreates the vector storage at the given dimension (vec0 on
   * SQLite; the dimension's shared pgvector table on PostgreSQL). Recomputing
   * existing rows is the caller's (rebuild job's) job. Returns 'unavailable'
   * when there is no usable vector backend (sqlite-vec missing, pgvector not
   * installed); callers then degrade to full-text search.
   */
  async ensureVecTable(
    modelId: string,
    dim: number,
  ): Promise<'created' | 'exists' | 'recreated' | 'unavailable'> {
    return (await this.#vectorIndex().ensure(modelId, dim)).status;
  }

  /** Upserts one item's embedding (P3V-A: keyed by item id, not SQLite rowid). */
  async upsertVec(itemId: string, embedding: Float32Array): Promise<void> {
    await this.#vectorIndex().upsert(itemId, embedding);
  }

  /**
   * KNN over the vector index; returns active, unexpired items ordered by
   * distance. The index only supplies ids and distances: the item rows and
   * the caller's clock stay here (the index has no clock of its own). Same
   * candidate set as the historical join: the KNN window is `k` rows, the
   * filters drop rows from it afterwards.
   */
  async knn(query: Float32Array, k: number): Promise<ScopedMemoryItem[]> {
    const hits = await this.#vectorIndex().knn(query, k);
    if (hits.length === 0) return [];
    const placeholders = hits.map(() => '?').join(', ');
    const sql = this.#pg
      ? `select * from memory_items where bot_id = ? and id in (${placeholders})`
      : `select * from memory_items where id in (${placeholders})`;
    const rows = (await this.#db
      .prepare(sql)
      .all(...this.#scoped(...hits.map((hit) => hit.id)))) as MemoryItemRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const now = this.#clock();
    const items: ScopedMemoryItem[] = [];
    for (const hit of hits) {
      const row = byId.get(hit.id);
      if (row === undefined || row.status !== 'active') continue;
      if (row.valid_until !== null && row.valid_until <= now) continue;
      items.push(rowToItem(this.#id, row));
    }
    return items;
  }

  /**
   * Exports the raw vectors keyed by memory item id (M4 bridge: the Go gateway
   * mirrors them into `bot_memories` / pgvector). `since` filters by the
   * item's updated_at (the same watermark as MemoryService.exportSnapshot); a
   * non-finite `since` means no watermark.
   *
   * A connection without a loadable / existing vector index exports an empty
   * map instead of throwing: packaged builds may not ship sqlite-vec, and a
   * missing vector index is the documented FTS-only degradation.
   */
  async exportVectors(since?: number): Promise<Record<string, number[]>> {
    return await this.#vectorIndex().exportVectors(since);
  }

  /**
   * Exports vectors for exactly the given ids (M4.5 P3 page sync): a page of
   * 100 items must not drag the whole vector table through the IPC frame.
   * A missing vector table or empty id list answers an empty map.
   */
  async vectorsForIds(ids: string[]): Promise<Record<string, number[]>> {
    return await this.#vectorIndex().vectorsForIds(ids);
  }

  /**
   * Active entries with their item id (vector rebuild input). P3V-A: vectors
   * are keyed by item id, so SQLite rowids stay inside the vector index.
   * PostgreSQL shares one schema across Bots, so the scan carries `bot_id`:
   * without it a rebuild would re-embed every Bot's memory into the caller's
   * vector table (P3D fixed the P3C-stage empty answer).
   */
  async allActiveIds(): Promise<Array<{ id: string; item: ScopedMemoryItem }>> {
    const sql = this.#pg
      ? "select * from memory_items where bot_id = ? and status = 'active'"
      : "select * from memory_items where status = 'active'";
    const rows = (await this.#db.prepare(sql).all(...this.#scoped())) as MemoryItemRow[];
    return rows.map((row) => ({ id: row.id, item: rowToItem(this.#id, row) }));
  }

  async #writeFts(id: string, content: string): Promise<void> {
    await this.#search.upsertMemory(
      { itemId: id, segmentedText: segmentForFts(content), botId: this.#id },
      this.#db,
    );
  }

  async #deleteFts(id: string): Promise<void> {
    await this.#search.deleteMemory(id, this.#db);
  }

  // --- wiki_fts (P09; delegated to WikiIndexStore, same memory.db) --------------
  // The wiki index goes through the same SearchIndex (P3A): SQLite's `wiki_fts`
  // or PostgreSQL's shared `wiki_search` (P3B), scoped to this bot's owner id.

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
   * Removes every row of this bot from the shared production schema
   * (PostgreSQL): its full-text rows (`memory_search` / `wiki_search`, in the
   * transaction with the item rows) and its vectors / vector state (after the
   * transaction, because `VectorIndex` has no transaction handle by contract —
   * P3V-A). SQLite is a no-op here: the per-bot `memory.db` file is deleted
   * with the bot directory by the deletion cascade. Bot ids are never reused,
   * so the rows would otherwise stay unreachable but retained forever.
   */
  async deleteAll(): Promise<void> {
    if (!this.#pg) return;
    await this.#db.transaction(async (tx) => {
      await this.#search.clearMemory(this.#id, tx);
      await this.#search.clearWiki({ ownerKind: 'bot', ownerId: this.#id }, tx);
      await tx.prepare('delete from memory_items where bot_id = ?').run(this.#id);
      await tx.prepare('delete from memory_meta where bot_id = ?').run(this.#id);
    });
    await this.#vectorIndex().clear();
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
