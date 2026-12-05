import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteProvider } from '../../src/data/index.js';
import { MemoryService, type MemoryServiceDeps } from '../../src/memory/service.js';
import { runMemoryMigrations } from '../support/memory-migrations.js';
import type { ScopedMemoryItem } from '../../src/memory/store.js';
import type { Embedder } from '../../src/memory/embedder.js';
import { deriveKey, memoryDbKeyInfo } from '../../src/infra/crypto.js';
import { openDatabase } from '../../src/infra/db.js';
import { botMemoryDbPath, resolvePaths } from '../../src/infra/paths.js';

/**
 * M4.5 P3: paginated memory export. `listPage` is the keyset read
 * `(updated_at ASC, id ASC)`; `exportSnapshotPage` adds vectors for the page
 * and a cursor, and refuses to serve a stale cursor (the row moved or was
 * hard-deleted) instead of silently skipping entries. The legacy full
 * `exportSnapshot` stays byte-for-byte compatible.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'memory-snapshot-page-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const paths = resolvePaths(dir);

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Deterministic 8-dim unit vector (same text ⇒ same vector). */
function fakeEmbedder(ready = true): Embedder {
  return {
    id: 'fake:8',
    dim: 8,
    ready: async () => ready,
    embed: async (texts: string[]) =>
      texts.map((text) => {
        const vector = new Float32Array(8);
        for (let index = 0; index < text.length; index += 1) {
          const slot = (text.charCodeAt(index) + index) % 8;
          vector[slot] = (vector[slot] ?? 0) + 1;
        }
        let sum = 0;
        for (const value of vector) sum += value * value;
        const norm = Math.sqrt(sum) || 1;
        for (let index = 0; index < 8; index += 1) vector[index] = vector[index]! / norm;
        return vector;
      }),
  };
}

const clock = { value: 1_000_000 };
function serviceWith(embedder: Embedder | undefined): MemoryService {
  const deps = {
    paths,
    provider: createSqliteProvider({ paths, masterKey: randomBytes(32) }),
    mainDb: { dialect: 'sqlite' } as never,
    runsDb: {} as never,
    clock: { now: () => clock.value },
    logger: silentLogger,
    settings: {
      get: () => ({ embedding: { source: '', dim: null }, capabilityModels: { embedding: null } }),
      update: () => {},
    },
    secrets: {} as never,
    bots: {} as never,
    conversations: {} as never,
    messages: {} as never,
    jobs: {} as never,
    runs: {} as never,
    timeZone: 'UTC',
    ...(embedder !== undefined ? { embedderOverride: embedder } : {}),
  } as unknown as MemoryServiceDeps;
  return new MemoryService(deps);
}

async function insertFact(
  service: MemoryService,
  botId: string,
  content: string,
): Promise<ScopedMemoryItem> {
  clock.value += 1;
  return (await await service.storeFor(botId)).insert({
    kind: 'fact',
    content,
    source: 'explicit',
    evidence: [],
    origin: 'private',
    originConversationId: 'conv_1',
    confidence: 1,
    sensitivity: 'normal',
  });
}

describe('MemoryStore.listPage (M4.5 P3)', () => {
  it('walks every row in (updated_at, id) order with hasMore at page boundaries', async () => {
    const service = serviceWith(undefined);
    const store = await service.storeFor('bot_page');
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push((await insertFact(service, 'bot_page', `条目 ${index}`)).id);
    }

    const first = await store.listPage({ limit: 2 });
    expect(first.rows.map((row) => row.id)).toEqual(ids.slice(0, 2));
    expect(first.hasMore).toBe(true);

    const second = await store.listPage({
      after: { updatedAt: first.rows[1]!.updatedAt, id: first.rows[1]!.id },
      limit: 2,
    });
    expect(second.rows.map((row) => row.id)).toEqual(ids.slice(2, 4));
    expect(second.hasMore).toBe(true);

    const last = await store.listPage({
      after: { updatedAt: second.rows[1]!.updatedAt, id: second.rows[1]!.id },
      limit: 2,
    });
    expect(last.rows.map((row) => row.id)).toEqual(ids.slice(4));
    expect(last.hasMore).toBe(false);

    // Exact boundary: limit == row count is not "has more".
    expect((await store.listPage({ limit: 5 })).hasMore).toBe(false);
    expect((await store.listPage({ limit: 4 })).hasMore).toBe(true);
    expect(await store.count()).toBe(5);
    await service.closeAll();
  });

  it('breaks updated_at ties by id and includes the since watermark', async () => {
    const service = serviceWith(undefined);
    const store = await service.storeFor('bot_ties');
    clock.value = 2_000_000;
    const ids = await Promise.all(
      Array.from(
        { length: 3 },
        async (_, index) =>
          (
            await store.insert({
              kind: 'fact',
              content: `同一毫秒 ${index}`,
              source: 'explicit',
              evidence: [],
              origin: 'private',
              originConversationId: 'conv_1',
              confidence: 1,
              sensitivity: 'normal',
            })
          ).id,
      ),
    );
    const stamp = (await store.getItem(ids[0]!))!.updatedAt;
    expect(stamp).toBe(2_000_000);
    const expected = [...ids].sort();
    const seen: string[] = [];
    let cursor: { updatedAt: number; id: string } | undefined;
    for (;;) {
      const page = await store.listPage({
        ...(cursor !== undefined ? { after: cursor } : {}),
        limit: 1,
      });
      seen.push(...page.rows.map((row) => row.id));
      if (!page.hasMore) break;
      const last = page.rows[0]!;
      cursor = { updatedAt: last.updatedAt, id: last.id };
    }
    expect(seen).toEqual(expected);
    expect((await store.listPage({ since: stamp, limit: 10 })).rows).toHaveLength(3);
    expect((await store.listPage({ since: stamp + 1, limit: 10 })).rows).toHaveLength(0);
    await service.closeAll();
  });

  it('combines since and cursor (cursor is the stricter position)', async () => {
    const service = serviceWith(undefined);
    const store = await service.storeFor('bot_since_cursor');
    const items: ScopedMemoryItem[] = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(await insertFact(service, 'bot_since_cursor', `条目 ${index}`));
    }
    const first = await store.listPage({ limit: 2 });
    const page = await store.listPage({
      since: items[2]!.updatedAt,
      after: { updatedAt: first.rows[1]!.updatedAt, id: first.rows[1]!.id },
      limit: 10,
    });
    expect(page.rows.map((row) => row.id)).toEqual([items[2]!.id, items[3]!.id, items[4]!.id]);
    expect(page.hasMore).toBe(false);
    await service.closeAll();
  });

  it('rejects invalid limits and cursor shapes', async () => {
    const service = serviceWith(undefined);
    const store = await service.storeFor('bot_invalid_page');
    await insertFact(service, 'bot_invalid_page', '一');
    await expect(store.listPage({ limit: 0 })).rejects.toThrow(RangeError);
    await expect(store.listPage({ limit: 501 })).rejects.toThrow(RangeError);
    await expect(store.listPage({ limit: 1.5 })).rejects.toThrow(RangeError);
    await expect(
      store.listPage({ after: { updatedAt: Number.NaN, id: 'x' }, limit: 1 }),
    ).rejects.toThrow(RangeError);
    await expect(store.listPage({ after: { updatedAt: 1, id: '' }, limit: 1 })).rejects.toThrow(
      RangeError,
    );
    await service.closeAll();
  });

  it('answers hasAnchor from the exact (updated_at, id) pair', async () => {
    const service = serviceWith(undefined);
    const store = await service.storeFor('bot_anchor');
    const item = await insertFact(service, 'bot_anchor', '锚点');
    expect(await store.hasAnchor({ updatedAt: item.updatedAt, id: item.id })).toBe(true);
    expect(await store.hasAnchor({ updatedAt: item.updatedAt, id: 'mem_missing' })).toBe(false);
    expect(await store.hasAnchor({ updatedAt: item.updatedAt + 1, id: item.id })).toBe(false);
    await service.closeAll();
  });
});

describe('MemoryStore.vectorsForIds (M4.5 P3)', () => {
  it('exports only the requested ids and tolerates missing vectors', async () => {
    const embedder = fakeEmbedder();
    const service = serviceWith(embedder);
    const store = await service.storeFor('bot_vec_ids');
    const first = await insertFact(service, 'bot_vec_ids', '第一条');
    const second = await insertFact(service, 'bot_vec_ids', '第二条');
    await insertFact(service, 'bot_vec_ids', '没有向量');
    const [vector] = await embedder.embed(['第一条']);
    expect(await store.ensureVecTable(embedder.id, 8)).not.toBe('unavailable');
    await store.upsertVec((await store.rowidOf(first.id))!, vector!);

    const exported = await store.vectorsForIds([first.id, second.id]);
    expect(Object.keys(exported)).toEqual([first.id]);
    expect(exported[first.id]).toHaveLength(8);
    expect(await store.vectorsForIds([])).toEqual({});
    await service.closeAll();
  });

  it('answers an empty map without a vector table', async () => {
    const service = serviceWith(fakeEmbedder());
    const store = await service.storeFor('bot_no_vec_ids');
    const item = await insertFact(service, 'bot_no_vec_ids', '无向量表');
    expect(await store.vectorsForIds([item.id])).toEqual({});
    await service.closeAll();
  });
});

describe('MemoryService.exportSnapshotPage (M4.5 P3)', () => {
  it('returns null without a memory.db', async () => {
    const service = serviceWith(fakeEmbedder());
    expect(await service.exportSnapshotPage('bot_missing_page')).toBeNull();
    await service.closeAll();
  });

  it('serves bounded pages with per-page vectors and a next cursor', async () => {
    const embedder = fakeEmbedder();
    const service = serviceWith(embedder);
    const items: ScopedMemoryItem[] = [];
    for (let index = 0; index < 3; index += 1) {
      items.push(await insertFact(service, 'bot_page_export', `分页 ${index}`));
    }
    const store = await service.storeFor('bot_page_export');
    const [vector] = await embedder.embed(['分页 0']);
    expect(await store.ensureVecTable(embedder.id, 8)).not.toBe('unavailable');
    await store.upsertVec((await store.rowidOf(items[0]!.id))!, vector!);

    const first = await service.exportSnapshotPage('bot_page_export', { limit: 2 });
    expect(first).not.toBeNull();
    expect(first!.items.map((item) => item.id)).toEqual([items[0]!.id, items[1]!.id]);
    expect(first!.total).toBe(3);
    expect(first!.hasMore).toBe(true);
    expect(first!.nextCursor).toEqual({
      updatedAt: items[1]!.updatedAt,
      id: items[1]!.id,
    });
    expect(Object.keys(first!.vectors)).toEqual([items[0]!.id]);
    expect(first!.staleCursor).toBeUndefined();

    const second = await service.exportSnapshotPage('bot_page_export', {
      cursor: first!.nextCursor!,
      limit: 2,
    });
    expect(second!.items.map((item) => item.id)).toEqual([items[2]!.id]);
    expect(second!.hasMore).toBe(false);
    expect(second!.nextCursor).toBeNull();
    expect(second!.vectors).toEqual({});
    await service.closeAll();
  });

  it('marks a cursor stale when the anchor row moved or disappeared', async () => {
    const service = serviceWith(fakeEmbedder());
    const items: ScopedMemoryItem[] = [];
    for (let index = 0; index < 3; index += 1) {
      items.push(await insertFact(service, 'bot_stale', `陈旧 ${index}`));
    }
    const missing = await service.exportSnapshotPage('bot_stale', {
      cursor: { updatedAt: items[0]!.updatedAt, id: 'mem_removed' },
      limit: 2,
    });
    expect(missing).toEqual({
      items: [],
      vectors: {},
      nextCursor: null,
      hasMore: false,
      total: 3,
      staleCursor: true,
    });
    const moved = await service.exportSnapshotPage('bot_stale', {
      cursor: { updatedAt: items[0]!.updatedAt + 1, id: items[0]!.id },
      limit: 2,
    });
    expect(moved!.staleCursor).toBe(true);
    await service.closeAll();
  });

  it('applies since and defaults the page size to 100', async () => {
    const service = serviceWith(fakeEmbedder());
    const items: ScopedMemoryItem[] = [];
    for (let index = 0; index < 105; index += 1) {
      items.push(await insertFact(service, 'bot_default_page', `条目 ${index}`));
    }
    const first = await service.exportSnapshotPage('bot_default_page');
    expect(first!.items).toHaveLength(100);
    expect(first!.hasMore).toBe(true);
    expect(first!.total).toBe(105);
    const sincePage = await service.exportSnapshotPage('bot_default_page', {
      since: items[104]!.updatedAt,
    });
    expect(sincePage!.items.map((item) => item.id)).toEqual([items[104]!.id]);

    await expect(service.exportSnapshotPage('bot_default_page', { limit: 0 })).rejects.toThrow(
      /1-500/,
    );
    await expect(service.exportSnapshotPage('bot_default_page', { limit: 501 })).rejects.toThrow(
      /1-500/,
    );
    await service.closeAll();
  });

  it('keeps the legacy exportSnapshot returning the full set', async () => {
    const service = serviceWith(fakeEmbedder());
    const items: ScopedMemoryItem[] = [];
    for (let index = 0; index < 105; index += 1) {
      items.push(await insertFact(service, 'bot_legacy_full', `旧接口 ${index}`));
    }
    const snapshot = await service.exportSnapshot('bot_legacy_full');
    expect(snapshot).not.toBeNull();
    expect(snapshot!.items).toHaveLength(105);
    expect(new Set(snapshot!.items.map((item) => item.id))).toEqual(
      new Set(items.map((i) => i.id)),
    );
    // The same store still pages: >100 rows means the legacy call really is
    // the unbounded surface, not a renamed first page.
    const page = await service.exportSnapshotPage('bot_legacy_full');
    expect(page!.items).toHaveLength(100);
    expect(page!.hasMore).toBe(true);
    await service.closeAll();
  });

  it('skips the count(*) diagnostic on follow-up pages when includeTotal is false', async () => {
    const service = serviceWith(fakeEmbedder());
    for (let index = 0; index < 5; index += 1) {
      await insertFact(service, 'bot_total_skip', `条目 ${index}`);
    }
    const first = await service.exportSnapshotPage('bot_total_skip', {
      limit: 2,
      includeTotal: false,
    });
    expect(first!.total).toBe(0);
    const second = await service.exportSnapshotPage('bot_total_skip', {
      cursor: first!.nextCursor!,
      limit: 2,
      includeTotal: false,
    });
    expect(second!.items).toHaveLength(2);
    expect(second!.total).toBe(0);
    // The default stays true for direct callers.
    expect((await service.exportSnapshotPage('bot_total_skip'))!.total).toBe(5);
    await service.closeAll();
  });
});

describe('memory paging schema (M4.5 P3)', () => {
  it('creates the (updated_at, id) index in the memory migration', () => {
    const botId = 'bot_paging_index';
    const databasePath = botMemoryDbPath(paths, botId);
    mkdirSync(path.dirname(databasePath), { recursive: true });
    const key = deriveKey(randomBytes(32), memoryDbKeyInfo(botId));
    const indexOf = (db: ReturnType<typeof openDatabase>): { sql: string } | undefined =>
      db
        .prepare(
          "select sql from sqlite_master where type = 'index' and name = 'memory_items_updated'",
        )
        .get() as { sql: string } | undefined;

    let db = openDatabase({ path: databasePath, key });
    try {
      runMemoryMigrations(db);
      expect(indexOf(db)?.sql).toContain('memory_items(updated_at, id)');
      // Simulate a memory.db written by the pre-migration P3 build (runtime
      // DDL index + user_version 5): reopening must apply 0006 and recreate it.
      db.exec('drop index memory_items_updated');
      db.pragma('user_version = 5');
    } finally {
      db.close();
    }

    db = openDatabase({ path: databasePath, key });
    try {
      runMemoryMigrations(db);
      expect(indexOf(db)?.sql).toContain('memory_items(updated_at, id)');
      expect(db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(6);
    } finally {
      db.close();
    }
  });
});
