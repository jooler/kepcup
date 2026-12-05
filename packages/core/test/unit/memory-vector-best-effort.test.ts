import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteProvider } from '../../src/data/index.js';
import type { DatabaseProvider } from '../../src/data/types.js';
import type { VectorIndex } from '../../src/data/vector.js';
import { MemoryService, type MemoryServiceDeps } from '../../src/memory/service.js';
import type { Embedder } from '../../src/memory/embedder.js';
import { resolvePaths } from '../../src/infra/paths.js';

/**
 * P3: vector storage is best-effort. A vector failure after the memory row is
 * inserted (unsupported dimension, broken pgvector table, I/O) must not turn
 * the successful write into an error; the entry stays full-text searchable and
 * `memory_vec_rebuild` fills the vector later.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'memory-vector-best-effort-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function unitEmbedder(): Embedder {
  return {
    id: 'fake:8',
    dim: 8,
    ready: async () => true,
    embed: async (texts: string[]) => texts.map(() => Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0])),
  };
}

function failingVectorIndex(): VectorIndex {
  return {
    dialect: 'sqlite',
    capabilities: async () => ({ available: true, metric: 'l2' }),
    current: async () => ({ modelId: null, dimensions: null }),
    ensure: async () => {
      throw new Error('vector backend failed');
    },
    upsert: async () => {},
    delete: async () => {},
    knn: async () => [],
    exportVectors: async () => ({}),
    vectorsForIds: async () => ({}),
    clear: async () => {},
  };
}

describe('MemoryService vector write is best-effort after the memory insert', () => {
  it('keeps the entry and logs when ensure/upsert fails', async () => {
    const paths = resolvePaths(dir);
    const base = createSqliteProvider({ paths, masterKey: randomBytes(32) });
    const search = base.indexes!;
    const provider: DatabaseProvider = {
      supportsFileBackup: base.supportsFileBackup,
      indexes: {
        createSearchIndex: (db) => search.createSearchIndex(db),
        createVectorIndex: () => failingVectorIndex(),
      },
      openMain: () => base.openMain(),
      openRuns: () => base.openRuns(),
      openMemory: (botId) => base.openMemory(botId),
      openWiki: (projectId) => base.openWiki(projectId),
      close: () => base.close(),
    };
    const warnings: string[] = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (_obj: object, message: string) => warnings.push(message),
      error: () => {},
    };
    const deps = {
      paths,
      provider,
      mainDb: { dialect: 'sqlite' } as never,
      runsDb: {} as never,
      clock: { now: () => 1_000 },
      logger,
      settings: {
        get: () => ({
          embedding: { source: '', dim: null },
          capabilityModels: { embedding: null },
        }),
        update: () => {},
      },
      secrets: {} as never,
      bots: {} as never,
      conversations: { listDirectByBot: async () => [] } as never,
      messages: {} as never,
      jobs: {} as never,
      runs: {} as never,
      timeZone: 'UTC',
      embedderOverride: unitEmbedder(),
    } as unknown as MemoryServiceDeps;

    try {
      const service = new MemoryService(deps);
      const result = await service.writeReflectionMemory('bot_vecfail', null, {
        kind: 'episode',
        content: '一次向量写入失败的记忆',
        source: 'inferred',
        evidenceMessageIds: [],
        confidence: 0.9,
        sensitivity: 'normal',
        evidenceRunId: null,
      });

      expect(result.ok).toBe(true);
      expect(result.item).not.toBeNull();
      expect(warnings).toContain(
        'vector write failed after the memory insert; keeping the entry FTS-only',
      );
      // The row is committed and full-text searchable despite the vector error.
      const store = await service.storeFor('bot_vecfail');
      expect((await store.searchFts('向量写入失败', 10)).map((item) => item.id)).toContain(
        result.item!.id,
      );
      expect(await store.vecDim()).toBeNull();
    } finally {
      await base.close();
    }
  });
});
