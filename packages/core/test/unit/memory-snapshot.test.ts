import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteProvider } from '../../src/data/index.js';
import { MemoryService, type MemoryServiceDeps } from '../../src/memory/service.js';
import type { Embedder } from '../../src/memory/embedder.js';
import { resolvePaths } from '../../src/infra/paths.js';

/**
 * M4 memory bridge surfaces: MemoryService.embedQuery (query vectors for the
 * Go pgvector search) and exportSnapshot (memory.db rows + memory_vec vectors).
 * Both are deliberately failure-tolerant: a missing embedder / vector table
 * degrades instead of throwing, so an agent run never breaks on the bridge.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'memory-snapshot-'));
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

let clockTick = 1_000_000;
function serviceWith(embedder: Embedder | undefined): MemoryService {
  const deps = {
    paths,
    provider: createSqliteProvider({ paths, masterKey: randomBytes(32) }),
    mainDb: { dialect: 'sqlite' } as never,
    runsDb: {} as never,
    clock: { now: () => clockTick++ },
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
): Promise<{ id: string }> {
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

describe('MemoryService.embedQuery (M4 bridge)', () => {
  it('returns the current embedder vector', async () => {
    const service = serviceWith(fakeEmbedder());
    const vector = await service.embedQuery('用户偏好上午开会');
    expect(vector).toHaveLength(8);
    expect(vector!.every((value) => Number.isFinite(value))).toBe(true);
    await service.closeAll();
  });

  it('returns null (never throws) without a configured / ready embedder', async () => {
    const unconfigured = serviceWith(undefined);
    expect(await unconfigured.embedQuery('任意文本')).toBeNull();
    await unconfigured.closeAll();

    const notReady = serviceWith(fakeEmbedder(false));
    expect(await notReady.embedQuery('任意文本')).toBeNull();
    await notReady.closeAll();
  });

  it('returns null when the embed call itself fails', async () => {
    const failing: Embedder = {
      id: 'fake:8',
      dim: 8,
      ready: async () => true,
      embed: async () => {
        throw new Error('provider down');
      },
    };
    const service = serviceWith(failing);
    expect(await service.embedQuery('任意文本')).toBeNull();
    await service.closeAll();
  });

  it('returns null for empty, wrong-dimension and non-finite vectors', async () => {
    const vectors: Record<string, { dim: number | null; vector: Float32Array }> = {
      empty: { dim: 8, vector: new Float32Array(0) },
      'wrong-dimension': { dim: 4, vector: new Float32Array(8) },
      'non-finite': { dim: 8, vector: Float32Array.from([1, 0, 0, 0, 0, 0, 0, Number.NaN]) },
    };
    for (const [name, { dim, vector }] of Object.entries(vectors)) {
      const embedder: Embedder = {
        id: `fake:${name}`,
        dim,
        ready: async () => true,
        embed: async () => [vector],
      };
      const service = serviceWith(embedder);
      expect(await service.embedQuery('任意文本')).toBeNull();
      await service.closeAll();
    }
  });
});

describe('MemoryService.exportSnapshot (M4 bridge)', () => {
  it('returns null when the bot has no memory.db', async () => {
    const service = serviceWith(fakeEmbedder());
    expect(await service.exportSnapshot('bot_missing')).toBeNull();
    await service.closeAll();
  });

  it('exports items and decodes memory_vec float32 vectors', async () => {
    const embedder = fakeEmbedder();
    const service = serviceWith(embedder);
    const created = await insertFact(service, 'bot_snapshot', '用户每周五交周报');
    const store = await service.storeFor('bot_snapshot');
    const [vector] = await embedder.embed(['用户每周五交周报']);
    expect(await store.ensureVecTable(embedder.id, 8)).not.toBe('unavailable');
    await store.upsertVec((await store.rowidOf(created.id))!, vector!);

    const snapshot = await service.exportSnapshot('bot_snapshot');
    expect(snapshot).not.toBeNull();
    expect(snapshot!.items.map((item) => item.id)).toEqual([created.id]);
    expect(snapshot!.items[0]!.sourcePrincipalId).toBeNull();
    const exported = snapshot!.vectors[created.id];
    expect(exported).toBeDefined();
    expect(exported).toHaveLength(8);
    for (let index = 0; index < 8; index += 1) {
      expect(exported![index]).toBeCloseTo(vector![index]!, 5);
    }
    await service.closeAll();
  });

  it('degrades to an empty vector map without a vector table', async () => {
    const service = serviceWith(fakeEmbedder());
    await insertFact(service, 'bot_no_vec', '没有向量表的条目');
    const snapshot = await service.exportSnapshot('bot_no_vec');
    expect(snapshot!.items).toHaveLength(1);
    expect(snapshot!.vectors).toEqual({});
    await service.closeAll();
  });

  it('applies the since watermark to items and vectors', async () => {
    const embedder = fakeEmbedder();
    const service = serviceWith(embedder);
    const created = await insertFact(service, 'bot_since', '水位之前的条目');
    const store = await service.storeFor('bot_since');
    const [vector] = await embedder.embed(['水位之前的条目']);
    expect(await store.ensureVecTable(embedder.id, 8)).not.toBe('unavailable');
    await store.upsertVec((await store.rowidOf(created.id))!, vector!);
    const updatedAt = (await store.getItem(created.id))!.updatedAt;

    const fresh = await service.exportSnapshot('bot_since', updatedAt);
    expect(fresh!.items).toHaveLength(1);
    expect(Object.keys(fresh!.vectors)).toEqual([created.id]);

    const stale = await service.exportSnapshot('bot_since', updatedAt + 1);
    expect(stale!.items).toHaveLength(0);
    expect(stale!.vectors).toEqual({});
    await service.closeAll();
  });

  it('treats a non-finite since as no watermark for items and vectors alike', async () => {
    const embedder = fakeEmbedder();
    const service = serviceWith(embedder);
    const created = await insertFact(service, 'bot_nonfinite', '非有限水位的条目');
    const store = await service.storeFor('bot_nonfinite');
    const [vector] = await embedder.embed(['非有限水位的条目']);
    expect(await store.ensureVecTable(embedder.id, 8)).not.toBe('unavailable');
    await store.upsertVec((await store.rowidOf(created.id))!, vector!);

    for (const since of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const snapshot = await service.exportSnapshot('bot_nonfinite', since);
      expect(snapshot!.items).toHaveLength(1);
      expect(Object.keys(snapshot!.vectors)).toEqual([created.id]);
    }
    await service.closeAll();
  });
});
