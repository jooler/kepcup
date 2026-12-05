import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';

import { openDatabase, closeDatabase } from '../../src/infra/db.js';
import { deriveKey, memoryDbKeyInfo } from '../../src/infra/crypto.js';
import { createSqliteProvider } from '../../src/data/index.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { MemoryDbManager } from '../../src/memory/manager.js';
import { isNearDuplicate } from '../../src/memory/store.js';
import type { Embedder } from '../../src/memory/embedder.js';
import { retrieveRelevant } from '../../src/memory/retrieve.js';

const dir = mkdtempSync(path.join(tmpdir(), 'memory-store-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let tick = 0;
const clock = () => 1_000_000 + tick++;

/** Deterministic 8-dim embedder: same text ⇒ same unit vector. */
function fakeEmbedder(): Embedder {
  return {
    id: 'fake:8',
    dim: 8,
    ready: async () => true,
    embed: async (texts: string[]) =>
      texts.map((text) => {
        const vector = new Float32Array(8);
        for (let i = 0; i < text.length; i++) {
          vector[(text.charCodeAt(i) + i) % 8] += 1;
        }
        let sum = 0;
        for (const value of vector) sum += value * value;
        const norm = Math.sqrt(sum) || 1;
        for (let i = 0; i < 8; i++) vector[i] = vector[i]! / norm;
        return vector;
      }),
  };
}

function newManager(masterKey: Buffer = randomBytes(32)): MemoryDbManager {
  const paths = resolvePaths(dir);
  return new MemoryDbManager({
    paths,
    provider: createSqliteProvider({ paths, masterKey }),
    dialect: 'sqlite',
    clock,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
  });
}

describe('near-duplicate threshold (metric-dependent)', () => {
  it('uses L2² < 0.16 for sqlite-vec and cosine distance < 0.08 for pgvector', () => {
    // Cosine 0.92 ⇒ L2² 0.16 on normalized vectors; both are the same radius.
    expect(isNearDuplicate(0.39, 'l2')).toBe(true);
    expect(isNearDuplicate(0.4, 'l2')).toBe(false);
    expect(isNearDuplicate(0.079, 'cosine')).toBe(true);
    expect(isNearDuplicate(0.08, 'cosine')).toBe(false);
    // The scales are not interchangeable: cosine 0.39 (cos 0.61) is far away,
    // while L2 0.39 (cos 0.924) is a near-duplicate.
    expect(isNearDuplicate(0.39, 'cosine')).toBe(false);
    // Degenerate distances never match.
    expect(isNearDuplicate(Number.NaN, 'l2')).toBe(false);
    expect(isNearDuplicate(Number.NaN, 'cosine')).toBe(false);
    expect(isNearDuplicate(Number.POSITIVE_INFINITY, 'cosine')).toBe(false);
  });
});

describe('memory store (memory.db 领域层)', () => {
  it('creates an encrypted database, migrates it and keeps FTS in sync', async () => {
    const manager = newManager();
    const store = await manager.for('bot_a');
    const item = await store.insert({
      kind: 'fact',
      content: '用户是后端工程师，主要写 Go',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      originConversationId: 'conv_1',
      confidence: 1,
      sensitivity: 'normal',
    });
    expect(item.id.startsWith('mem_')).toBe(true);

    // Chinese OR-composition recall (Segmenter 结论语点的仓库内固化)。
    const hits = await store.searchFts('用户做什么工作', 20);
    expect(hits.map((entry) => entry.id)).toContain(item.id);
    expect(await store.searchFts('完全不相关的话题词组', 20)).toHaveLength(0);

    expect(await manager.exists('bot_a')).toBe(true);
    await manager.closeAll();
  });

  it('dedupes by cosine similarity when vectors are available, else exact text', async () => {
    const manager = newManager();
    const store = await manager.for('bot_b');
    const embedder = fakeEmbedder();
    const [vector] = await embedder.embed(['用户每周五开例会']);
    const stored = await store.insert({
      kind: 'fact',
      content: '用户每周五开例会',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    await store.ensureVecTable(embedder.id, 8);
    await store.upsertVec(stored.id, vector!);
    // Vector-backed store: cosine 1 with itself ⇒ dedupe hit.
    const similar = await store.findSimilar('用户每周五开例会', vector!);
    expect(similar).not.toBeNull();
    expect(similar!.id).toBe(stored.id);

    // Without vectors only the exact (trimmed) text matches.
    expect(await store.findSimilar('用户每周五开例会', null)).not.toBeNull();
    expect(await store.findSimilar('用户每周五开例会 ', null)).not.toBeNull();
    expect(await store.findSimilar('不同的内容', null)).toBeNull();
    await manager.closeAll();
  });

  it('creates memory_vec at the embedder dimension and recreates it on change', async () => {
    const manager = newManager();
    const store = await manager.for('bot_c');
    const embedder = fakeEmbedder();
    const [vector] = await embedder.embed(['向量条目内容']);
    expect(await store.ensureVecTable(embedder.id, 8)).toBe('created');
    expect(await store.ensureVecTable(embedder.id, 8)).toBe('exists');
    const created = await store.insert({
      kind: 'fact',
      content: '向量条目内容',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    await store.upsertVec(created.id, vector!);
    const knn = await store.knn(vector!, 3);
    expect(knn.map((entry) => entry.id)).toContain(created.id);
    // Changing the model id forces a rebuild (drop + recreate).
    expect(await store.ensureVecTable('fake:9', 8)).toBe('recreated');
    expect(await store.knn(vector!, 3)).toHaveLength(0);
    await manager.closeAll();
  });

  it('retrieves through the full hybrid path with the fake embedder', async () => {
    const manager = newManager();
    const store = await manager.for('bot_d');
    const embedder = fakeEmbedder();
    await store.insert({
      kind: 'preference',
      content: '用户偏好简洁的回复',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    // Make the vector side usable for the stored item.
    const stored = (await store.activeItems())[0]!;
    await store.ensureVecTable(embedder.id, 8);
    const [vector] = await embedder.embed([stored.content]);
    await store.upsertVec(stored.id, vector!);

    const result = await retrieveRelevant({
      store,
      embedder,
      queryText: '用户喜欢什么样的回复',
      filters: { isProject: false, now: clock() + 10_000 },
    });
    expect(result.items.map((entry) => entry.id)).toContain(stored.id);
    expect(stored.useCount).toBe(0); // markUsed mutates the DB, not the snapshot
    expect((await store.getItem(stored.id))!.useCount).toBe(1);
    await manager.closeAll();
  });

  it('voids commitments of a conversation', async () => {
    const manager = newManager();
    const store = await manager.for('bot_e');
    const commitment = await store.insert({
      kind: 'commitment',
      content: '下周三交报告',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      originConversationId: 'conv_9',
      confidence: 1,
      sensitivity: 'normal',
      dueAt: 2_000_000,
    });
    const other = await store.insert({
      kind: 'fact',
      content: '普通事实条目',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    // P10: returns the voided ids so the schedule linkage can cancel tasks.
    expect(await store.voidCommitmentsOfConversation('conv_9')).toEqual([commitment.id]);
    expect((await store.getItem(commitment.id))!.status).toBe('void');
    expect((await store.getItem(other.id))!.status).toBe('active');

    await manager.closeAll();
  });

  it('expires entries past valid_until directly (不过模型)', async () => {
    const manager = newManager();
    const store = await manager.for('bot_f');
    await store.insert({
      kind: 'fact',
      content: '有时效的条目',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
      validUntil: 1_500_000,
    });
    expect(await store.expirePastValidUntil(1_600_000)).toBe(1);
    expect(await store.activeItems()).toHaveLength(0);
    await manager.closeAll();
  });

  it('user edits: updateContent rewrites FTS (任务书任务 13)', async () => {
    const manager = newManager();
    const store = await manager.for('bot_edit');
    const item = await store.insert({
      kind: 'fact',
      content: '用户是后端工程师，主要写 Go',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    const edited = await store.updateContent(item.id, '用户居住在苏州工业园区');
    expect(edited.content).toBe('用户居住在苏州工业园区');
    expect((await store.searchFts('苏州', 20)).map((entry) => entry.id)).toContain(item.id);
    expect(await store.searchFts('后端', 20)).toHaveLength(0);
    await manager.closeAll();
  });

  it('similarity dedupe only touches updated_at: no new row, same content/status (BR-P07-008)', async () => {
    const manager = newManager();
    const store = await manager.for('bot_touch');
    const item = await store.insert({
      kind: 'preference',
      content: '用户偏好深色主题',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    const before = (await store.getItem(item.id))!;
    expect(before.updatedAt).toBeGreaterThan(0);
    // The clock advances per call, so a touch must move updated_at forward.
    await store.touch(item.id);
    const after = (await store.getItem(item.id))!;
    expect(await store.list({ status: 'active' })).toHaveLength(1); // 不新增条目
    expect(after.id).toBe(item.id);
    expect(after.content).toBe(before.content);
    expect(after.status).toBe('active');
    expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
    expect(after.createdAt).toBe(before.createdAt);
    await manager.closeAll();
  });

  it('pool: caps at 8 open connections, closes the LRU one, reopens evicted databases on demand', async () => {
    const manager = newManager();
    const first = await manager.for('bot_pool_0');
    await first.insert({
      kind: 'fact',
      content: '池化淘汰后应可重开的数据',
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    const stores = [first];
    for (let i = 1; i < 10; i++) {
      stores.push(await manager.for(`bot_pool_${i}`));
    }
    // The pool evicted internally: at most MEMORY_DB_POOL_MAX stay open.
    expect(manager.openCount).toBeLessThanOrEqual(8);
    // The oldest connection was closed — using the stale ref must throw...
    await expect(first.list()).rejects.toThrow();
    // ...and the evicted database reopens on the next access, data intact.
    const reopened = await manager.for('bot_pool_0');
    expect(manager.openCount).toBeLessThanOrEqual(8);
    expect((await reopened.list({ status: 'active' })).map((entry) => entry.content)).toEqual([
      '池化淘汰后应可重开的数据',
    ]);
    await stores[stores.length - 1]!.list(); // the most recent connection still works
    await manager.closeAll();
    expect(manager.openCount).toBe(0);
  });

  it('reopened connection loads vec0 before querying an existing memory_vec', async () => {
    const key = randomBytes(32);
    const manager = newManager(key);
    const store = await manager.for('bot_reopen');
    const embedder = fakeEmbedder();
    const content = '用户每周五开例会';
    const [vector] = await embedder.embed([content]);
    const stored = await store.insert({
      kind: 'fact',
      content,
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
    await store.ensureVecTable(embedder.id, 8);
    await store.upsertVec(stored.id, vector!);
    await manager.closeAll();

    // A new process (and a pool eviction) opens a connection that has never
    // called load(). Querying memory_vec first used to throw
    // "no such module: vec0" and fail the reflection run.
    const again = newManager(key);
    const reopened = await again.for('bot_reopen');
    expect((await reopened.findSimilar(content, vector!))?.id).toBe(stored.id);
    expect((await reopened.knn(vector!, 3)).map((entry) => entry.id)).toContain(stored.id);
    await expect(reopened.retract(stored.id)).resolves.toBeUndefined();
    expect((await reopened.getItem(stored.id))!.status).toBe('retracted');
    await again.closeAll();
  });

  it('memory.db cannot be opened without the derived key', async () => {
    const manager = newManager();
    await manager.for('bot_enc');
    await manager.closeAll();
    const dbPath = path.join(dir, 'bots', 'bot_enc', 'memory.db');
    let failed = false;
    try {
      const db = openDatabase({
        path: dbPath,
        key: deriveKey(randomBytes(32), memoryDbKeyInfo('bot_enc')),
      });
      closeDatabase(db);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });

  it('refuses a memory.db written by a newer build and opens no pooled store', async () => {
    const key = randomBytes(32);
    const manager = newManager(key);
    const botId = 'bot_newer_memory';
    await manager.for(botId);
    await manager.closeBot(botId);

    const dbPath = path.join(dir, 'bots', botId, 'memory.db');
    const bumped = openDatabase({
      path: dbPath,
      key: deriveKey(key, memoryDbKeyInfo(botId)),
    });
    bumped.pragma('user_version = 999');
    closeDatabase(bumped);

    await expect(manager.for(botId)).rejects.toThrow(/更新版本的 KepCup/);
    // The failed open is closed and never enters the pool; a retry behaves the
    // same instead of accumulating hidden connections.
    await expect(manager.for(botId)).rejects.toThrow(/更新版本的 KepCup/);
    expect(manager.openCount).toBe(0);
    await manager.closeAll();
  });
});
