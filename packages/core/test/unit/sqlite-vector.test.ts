import Database from 'better-sqlite3-multiple-ciphers';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import type { SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase, createSqliteProvider } from '../../src/data/index.js';
import { resolveVectorIndex, UnsupportedVectorIndex } from '../../src/data/search-index.js';
import { createSqliteVectorIndex, SqliteVectorIndex } from '../../src/data/sqlite-vector.js';
import type { Database as ContractDatabase } from '../../src/data/types.js';
import { MemoryStore } from '../../src/memory/store.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { migrationsUrl } from '../../src/start.js';
import type { CoreLogger } from '../../src/infra/logger.js';

/**
 * P3V-A: the SQLite `VectorIndex` carries the vec0 behaviour exactly as
 * `MemoryStore` used to. The pre-P3V-A statements are kept as the oracle and
 * compared against the new methods (knn hydration, dedupe window, export), so
 * the move cannot silently change SQLite semantics.
 */

const DIM = 8;
const NOW = 2_000_000;

/** e0, e1, …: orthogonal unit vectors with a distance of √2 between them. */
function axis(index: number): Float32Array {
  const vector = new Float32Array(DIM);
  vector[index % DIM] = 1;
  return vector;
}

/** cosine 0.95 with e0: L2² = 0.0025 + 0.0975 = 0.1 < 0.16 (a near-duplicate). */
function nearAxis0(): Float32Array {
  return Float32Array.from([0.95, 0.312_249_9, 0, 0, 0, 0, 0, 0]);
}

function blob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

function memoryDb(): SqliteDatabase {
  const raw = new Database(':memory:') as SqliteDatabase;
  runMigrations(raw, migrationsUrl('memory'));
  return raw;
}

interface ItemOptions {
  status?: string;
  validUntil?: number | null;
  principal?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

function insertItem(
  raw: SqliteDatabase,
  id: string,
  content: string,
  options: ItemOptions = {},
): void {
  raw
    .prepare(
      `insert into memory_items
         (id, kind, content, subject, source, evidence_json, origin, origin_conversation_id,
          source_principal_id, confidence, sensitivity, due_at, valid_until, status, supersedes,
          last_used_at, use_count, created_at, updated_at)
       values (?, 'fact', ?, null, 'explicit', '[]', 'private', null, ?, 1, 'normal', null, ?, ?,
               null, null, 0, ?, ?)`,
    )
    .run(
      id,
      content,
      options.principal ?? null,
      options.validUntil ?? null,
      options.status ?? 'active',
      options.createdAt ?? 1_000,
      options.updatedAt ?? 1_000,
    );
}

/** Pre-P3V-A store KNN (the SQL moved into SqliteVectorIndex.knn). */
function legacyActiveKnn(
  raw: SqliteDatabase,
  query: Float32Array,
  k: number,
  now: number,
): string[] {
  const rows = raw
    .prepare(
      `select m.id as id from memory_vec v join memory_items m on m.rowid = v.item_rowid
       where v.embedding match ? and k = ? and m.status = 'active'
         and (m.valid_until is null or m.valid_until > ?)
       order by v.distance`,
    )
    .all(blob(query), k, now) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Pre-P3V-A dedupe window (the SQL moved into SqliteVectorIndex.knn). */
function legacyDedupeWindow(
  raw: SqliteDatabase,
  query: Float32Array,
  principalKey: string,
): Array<{ id: string; distance: number }> {
  return raw
    .prepare(
      `select m.id as id, v.distance as distance
         from memory_vec v join memory_items m on m.rowid = v.item_rowid
        where v.embedding match ? and k = 16 and ifnull(m.source_principal_id, '') = ?`,
    )
    .all(blob(query), principalKey) as Array<{ id: string; distance: number }>;
}

/** Pre-P3V-A export (the SQL moved into SqliteVectorIndex.exportVectors). */
function legacyExport(raw: SqliteDatabase, since?: number): Record<string, number[]> {
  const where = since === undefined ? '' : ' where m.updated_at >= ?';
  const rows = raw
    .prepare(
      `select m.id as id, v.embedding as embedding
         from memory_vec v join memory_items m on m.rowid = v.item_rowid${where}`,
    )
    .all(...(since === undefined ? [] : [since])) as Array<{
    id: string;
    embedding: Buffer | Uint8Array;
  }>;
  const vectors: Record<string, number[]> = {};
  for (const row of rows) {
    const view = Buffer.isBuffer(row.embedding)
      ? row.embedding
      : Buffer.from(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength);
    const vector: number[] = [];
    for (let offset = 0; offset < view.byteLength; offset += 4) {
      vector.push(view.readFloatLE(offset));
    }
    vectors[row.id] = vector;
  }
  return vectors;
}

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as CoreLogger;

function vectorIndex(raw: SqliteDatabase, botId = 'bot_vec'): SqliteVectorIndex {
  return createSqliteVectorIndex(createSqliteDatabase(raw), { botId, logger: silentLogger });
}

describe('SqliteVectorIndex.ensure / current', () => {
  it('creates, reuses and recreates the vec0 table and records the historical meta keys', async () => {
    const raw = memoryDb();
    const index = vectorIndex(raw);
    expect(await index.current()).toEqual({ modelId: null, dimensions: null });
    expect(await index.capabilities()).toMatchObject({ available: true, metric: 'l2' });

    expect(await index.ensure('fake:8', 8)).toEqual({
      status: 'created',
      modelId: 'fake:8',
      dimensions: 8,
    });
    expect(
      raw
        .prepare(
          "select key, value from meta where key in ('embedding_dim', 'embedding_model') order by key",
        )
        .all(),
    ).toEqual([
      { key: 'embedding_dim', value: '8' },
      { key: 'embedding_model', value: 'fake:8' },
    ]);
    expect(await index.current()).toEqual({ modelId: 'fake:8', dimensions: 8 });
    expect(await index.capabilities()).toEqual({ available: true, metric: 'l2', dimensions: 8 });

    // Same model + dimension: keep the table (and its rows).
    insertItem(raw, 'mem_keep', '保留的条目');
    await index.upsert('mem_keep', axis(0));
    expect(await index.ensure('fake:8', 8)).toEqual({
      status: 'exists',
      modelId: 'fake:8',
      dimensions: 8,
    });
    expect(await index.knn(axis(0), 1)).toHaveLength(1);

    // Model change: drop + recreate (the rebuild job recomputes).
    expect(await index.ensure('fake:9', 8)).toMatchObject({
      status: 'recreated',
      modelId: 'fake:9',
    });
    expect(await index.knn(axis(0), 1)).toEqual([]);
    expect(await index.current()).toEqual({ modelId: 'fake:9', dimensions: 8 });
  });
});

describe('SqliteVectorIndex.upsert / knn / delete / clear', () => {
  it('stores by item id, ranks by distance and removes rows', async () => {
    const raw = memoryDb();
    const index = vectorIndex(raw);
    insertItem(raw, 'mem_near', '近的条目');
    insertItem(raw, 'mem_far', '远的条目');
    await index.ensure('fake:8', DIM);
    await index.upsert('mem_near', axis(0));
    await index.upsert('mem_far', axis(1));

    const hits = await index.knn(axis(0), 10);
    expect(hits.map((hit) => hit.id)).toEqual(['mem_near', 'mem_far']);
    expect(hits[0]!.distance).toBeCloseTo(0, 6);
    expect(hits[1]!.distance).toBeCloseTo(Math.SQRT2, 6);

    // Upsert replaces the vector of the same item.
    await index.upsert('mem_far', axis(0));
    expect((await index.knn(axis(0), 10)).map((hit) => hit.id)).toContain('mem_far');
    expect((await index.knn(axis(0), 10)).every((hit) => hit.distance < 0.001)).toBe(true);

    await index.delete('mem_near');
    expect((await index.knn(axis(0), 10)).map((hit) => hit.id)).toEqual(['mem_far']);

    await index.clear();
    expect(
      raw
        .prepare("select name from sqlite_master where type = 'table' and name = 'memory_vec'")
        .get(),
    ).toBeUndefined();
    expect(
      raw.prepare("select count(*) as n from meta where key like 'embedding_%'").get(),
    ).toEqual({ n: 0 });
    expect(await index.current()).toEqual({ modelId: null, dimensions: null });
    expect(await index.knn(axis(0), 10)).toEqual([]);
    // A cleared index can be created again from scratch.
    expect(await index.ensure('fake:8', DIM)).toMatchObject({ status: 'created' });
  });

  it('filters the KNN window by source-principal bucket', async () => {
    const raw = memoryDb();
    const index = vectorIndex(raw);
    insertItem(raw, 'mem_shared', '共享条目');
    insertItem(raw, 'mem_p1', '主体一条目', { principal: 'p1' });
    insertItem(raw, 'mem_p2', '主体二条目', { principal: 'p2' });
    await index.ensure('fake:8', DIM);
    for (const id of ['mem_shared', 'mem_p1', 'mem_p2']) await index.upsert(id, axis(0));

    expect((await index.knn(axis(0), 16)).map((hit) => hit.id).sort()).toEqual([
      'mem_p1',
      'mem_p2',
      'mem_shared',
    ]);
    expect((await index.knn(axis(0), 16, { principalKey: '' })).map((hit) => hit.id)).toEqual([
      'mem_shared',
    ]);
    expect((await index.knn(axis(0), 16, { principalKey: 'p1' })).map((hit) => hit.id)).toEqual([
      'mem_p1',
    ]);
    expect(await index.knn(axis(0), 16, { principalKey: 'p3' })).toEqual([]);
  });
});

describe('SqliteVectorIndex.exportVectors / vectorsForIds', () => {
  it('exports by item id, honours the updated_at watermark and the id list', async () => {
    const raw = memoryDb();
    const index = vectorIndex(raw);
    insertItem(raw, 'mem_old', '旧条目', { createdAt: 1_000, updatedAt: 1_000 });
    insertItem(raw, 'mem_new', '新条目', { createdAt: 2_000, updatedAt: 2_000 });
    await index.ensure('fake:8', DIM);
    await index.upsert('mem_old', axis(0));
    await index.upsert('mem_new', axis(1));

    expect(await index.exportVectors()).toEqual({
      mem_old: [...axis(0)],
      mem_new: [...axis(1)],
    });
    expect(await index.exportVectors(1_500)).toEqual({ mem_new: [...axis(1)] });
    // Non-finite watermark = no watermark (same rule as exportSnapshot).
    expect(Object.keys(await index.exportVectors(Number.NaN)).sort()).toEqual([
      'mem_new',
      'mem_old',
    ]);
    expect(await index.vectorsForIds(['mem_old'])).toEqual({ mem_old: [...axis(0)] });
    expect(await index.vectorsForIds(['mem_old', 'mem_old', 'mem_missing'])).toEqual({
      mem_old: [...axis(0)],
    });
    expect(await index.vectorsForIds([])).toEqual({});
  });
});

describe('旧实现 vs VectorIndex（oracle 对照）', () => {
  it('MemoryStore.knn / exportVectors match the pre-P3V-A SQL', async () => {
    const raw = memoryDb();
    const db = createSqliteDatabase(raw);
    const store = new MemoryStore({ db, clock: () => NOW, logger: silentLogger });
    store.setBot('bot_oracle');
    insertItem(raw, 'mem_a', '条目 A');
    insertItem(raw, 'mem_b', '条目 B');
    insertItem(raw, 'mem_c', '条目 C', { validUntil: 1_500_000 }); // expired
    insertItem(raw, 'mem_d', '条目 D', { status: 'retracted' });
    insertItem(raw, 'mem_e', '条目 E', { updatedAt: 1_200 });

    expect(await store.ensureVecTable('fake:8', DIM)).toBe('created');
    await store.upsertVec('mem_a', axis(0));
    await store.upsertVec('mem_b', axis(1));
    await store.upsertVec('mem_c', axis(2));
    await store.upsertVec('mem_d', axis(3));
    await store.upsertVec('mem_e', nearAxis0());

    const query = axis(0);
    expect((await store.knn(query, 10)).map((item) => item.id)).toEqual(
      legacyActiveKnn(raw, query, 10, NOW),
    );
    // Active-only filtering drops the retracted and expired candidates.
    expect((await store.knn(query, 10)).map((item) => item.id)).not.toContain('mem_c');
    expect((await store.knn(query, 10)).map((item) => item.id)).not.toContain('mem_d');

    expect(await store.exportVectors()).toEqual(legacyExport(raw));
    expect(await store.exportVectors(1_100)).toEqual(legacyExport(raw, 1_100));

    // Dedupe window: same candidate set as the old k = 16 principal query,
    // and the near-duplicate is accepted while an orthogonal vector is not.
    const index = vectorIndex(raw, 'bot_oracle');
    const byId = (
      rows: Array<{ id: string; distance: number }>,
    ): Array<{
      id: string;
      distance: number;
    }> => [...rows].sort((left, right) => left.id.localeCompare(right.id));
    expect(byId(await index.knn(query, 16, { principalKey: '' }))).toEqual(
      byId(legacyDedupeWindow(raw, query, '')),
    );
    expect((await store.findSimilar('条目 E 的近似说法', nearAxis0(), null))?.id).toBe('mem_e');
    expect(await store.findSimilar('完全不相似的条目', axis(4), null)).toBeNull();
  });
});

describe('SqliteVectorIndex 降级', () => {
  it('reports unavailable and no-ops every method when vec0 cannot load', async () => {
    // A SQLite-dialect handle the adapter did not create: sqliteRaw() rejects
    // it, which is the same catch branch as "sqlite-vec is not installed".
    const broken = {
      dialect: 'sqlite',
      prepare: () => {
        throw new Error('no connection');
      },
    } as unknown as ContractDatabase;
    const index = createSqliteVectorIndex(broken, { botId: 'bot_broken', logger: silentLogger });

    expect(await index.capabilities()).toEqual({ available: false, metric: 'l2' });
    expect(await index.ensure('fake:8', DIM)).toEqual({
      status: 'unavailable',
      modelId: null,
      dimensions: null,
    });
    await expect(index.upsert('mem_x', axis(0))).resolves.toBeUndefined();
    await expect(index.delete('mem_x')).resolves.toBeUndefined();
    expect(await index.knn(axis(0), 5)).toEqual([]);
    expect(await index.exportVectors()).toEqual({});
    expect(await index.vectorsForIds(['mem_x'])).toEqual({});
    await expect(index.clear()).resolves.toBeUndefined();
  });

  it('UnsupportedVectorIndex is the explicit degradation for PostgreSQL until P3C', async () => {
    const index = new UnsupportedVectorIndex('postgres');
    expect(await index.capabilities()).toEqual({ available: false, metric: 'l2' });
    // Stale embedding_dim metadata never makes current() report a dimension.
    expect(await index.current()).toEqual({ modelId: null, dimensions: null });
    expect(await index.ensure('fake:8', DIM)).toEqual({
      status: 'unavailable',
      modelId: null,
      dimensions: null,
    });
    await expect(index.upsert('mem_x', axis(0))).resolves.toBeUndefined();
    await expect(index.delete('mem_x')).resolves.toBeUndefined();
    expect(await index.knn(axis(0), 5)).toEqual([]);
    expect(await index.exportVectors()).toEqual({});
    expect(await index.vectorsForIds(['mem_x'])).toEqual({});
    await expect(index.clear()).resolves.toBeUndefined();
  });

  it('resolveVectorIndex prefers the provider factory and passes the Bot scope', async () => {
    const db = { dialect: 'postgres' } as unknown as ContractDatabase;
    const seen: string[] = [];
    const replacement = new UnsupportedVectorIndex('postgres');
    const indexes = {
      createSearchIndex: () => {
        throw new Error('search index is not part of this test');
      },
      createVectorIndex: (_db: ContractDatabase, scope: { botId: string }) => {
        seen.push(scope.botId);
        return replacement;
      },
    };
    expect(resolveVectorIndex(db, indexes, 'bot_scope')).toBe(replacement);
    expect(seen).toEqual(['bot_scope']);

    // No factory: SQLite falls back to the SQLite implementation, PostgreSQL
    // to the unsupported one.
    const sqlite = { dialect: 'sqlite' } as unknown as ContractDatabase;
    expect(resolveVectorIndex(sqlite, undefined, 'bot_sqlite')).toBeInstanceOf(SqliteVectorIndex);
    expect(resolveVectorIndex(db, undefined, 'bot_pg')).toBeInstanceOf(UnsupportedVectorIndex);
  });

  it('the SQLite provider exposes the optional vector member of its index factory', () => {
    const paths = resolvePaths('/tmp/kepcup-p3v-a-provider');
    const provider = createSqliteProvider({ paths, masterKey: randomBytes(32) });
    const db = createSqliteDatabase(memoryDb());
    expect(provider.indexes).toBeDefined();
    const index = provider.indexes?.createVectorIndex?.(db, { botId: 'bot_factory' });
    expect(index).toBeInstanceOf(SqliteVectorIndex);
    expect(index?.dialect).toBe('sqlite');
  });
});
