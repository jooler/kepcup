import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import { MemoryService, type MemoryServiceDeps } from '../../src/memory/service.js';
import type { Embedder } from '../../src/memory/embedder.js';
import { resolvePaths } from '../../src/infra/paths.js';

/**
 * M4.5 P1: MemoryService.embedTexts feeds the Go vector rebuild engine
 * (`memory.embedBatch`). It must share embedQuery's failure semantics (null +
 * warn, never throw) while validating every vector of the batch, answer [] for
 * an empty input without touching the embedder, and record the observed dim
 * exactly like a single query embed.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'memory-embed-batch-'));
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

interface SettingsState {
  embedding: { source: '' | 'local' | 'provider'; dim: number | null };
  capabilityModels: { embedding: { provider: string; model: string } | null };
}

function settingsState(overrides?: Partial<SettingsState>): SettingsState {
  return {
    embedding: { source: '', dim: null },
    capabilityModels: { embedding: null },
    ...overrides,
  };
}

function depsFor(options: {
  settings: SettingsState;
  embedder?: Embedder | undefined;
  mediaEmbed?: ((texts: string[]) => Promise<number[][]>) | undefined;
  jobs?: { enqueue(job: unknown): void } | undefined;
}): MemoryServiceDeps {
  const state = options.settings;
  return {
    paths,
    masterKey: randomBytes(32),
    mainDb: { dialect: 'sqlite' } as never,
    runsDb: {} as never,
    clock: { now: () => 1_000_000 },
    logger: silentLogger,
    settings: {
      get: () => state,
      update: (patch: { embedding?: SettingsState['embedding'] }) => {
        if (patch.embedding !== undefined) state.embedding = patch.embedding;
      },
    },
    secrets: {} as never,
    bots: {} as never,
    conversations: {} as never,
    messages: {} as never,
    jobs: (options.jobs ?? {}) as never,
    runs: {} as never,
    timeZone: 'UTC',
    ...(options.embedder !== undefined ? { embedderOverride: options.embedder } : {}),
    ...(options.mediaEmbed !== undefined
      ? {
          media: {
            embeddingReady: () => true,
            embedTexts: async (
              _provider: string,
              _model: string,
              texts: string[],
            ): Promise<number[][]> => options.mediaEmbed!(texts),
          },
        }
      : {}),
  } as unknown as MemoryServiceDeps;
}

function serviceWith(embedder: Embedder | undefined, settings = settingsState()): MemoryService {
  return new MemoryService(depsFor({ settings, ...(embedder !== undefined ? { embedder } : {}) }));
}

/** Provider-source service (no embedderOverride ⇒ dim persistence is live). */
function providerService(options: {
  embed: (texts: string[]) => Promise<number[][]>;
  state?: SettingsState | undefined;
}): { service: MemoryService; state: SettingsState } {
  const state =
    options.state ??
    settingsState({
      embedding: { source: 'provider', dim: null },
      capabilityModels: { embedding: { provider: 'dashscope', model: 'text-embedding-v4' } },
    });
  const service = new MemoryService(depsFor({ settings: state, mediaEmbed: options.embed }));
  return { service, state };
}

describe('MemoryService.embedTexts (M4.5 rebuild batches)', () => {
  it('returns [] for an empty batch without calling the embedder', async () => {
    let calls = 0;
    const embedder: Embedder = {
      id: 'fake:8',
      dim: 8,
      ready: async () => true,
      embed: async () => {
        calls += 1;
        return [];
      },
    };
    const configured = serviceWith(embedder);
    expect(await configured.embedTexts([])).toEqual([]);
    expect(calls).toBe(0);
    await configured.closeAll();

    // Unconfigured must not turn the empty batch into null.
    const unconfigured = serviceWith(undefined);
    expect(await unconfigured.embedTexts([])).toEqual([]);
    await unconfigured.closeAll();
  });

  it('returns null (never throws) without a configured / ready embedder', async () => {
    const unconfigured = serviceWith(undefined);
    expect(await unconfigured.embedTexts(['一', '二'])).toBeNull();
    await unconfigured.closeAll();

    const notReady = serviceWith(fakeEmbedder(false));
    expect(await notReady.embedTexts(['一', '二'])).toBeNull();
    await notReady.closeAll();
  });

  it('returns one finite vector per text for a ready embedder', async () => {
    const service = serviceWith(fakeEmbedder());
    const vectors = await service.embedTexts(['用户偏好上午开会', '每周五交周报', '']);
    expect(vectors).not.toBeNull();
    expect(vectors).toHaveLength(3);
    for (const vector of vectors!) {
      expect(Array.isArray(vector)).toBe(true);
      expect(vector).toHaveLength(8);
      expect(vector.every((value) => Number.isFinite(value))).toBe(true);
    }
    await service.closeAll();
  });

  it('returns null when any vector has a wrong dimension or a non-finite value', async () => {
    const cases: Record<string, { dim: number | null; vectors: Float32Array[] }> = {
      'second vector wrong dimension': {
        dim: 8,
        vectors: [new Float32Array(8), new Float32Array(4)],
      },
      'second vector non-finite': {
        dim: 8,
        vectors: [new Float32Array(8), Float32Array.from([1, 0, 0, 0, 0, 0, 0, Number.NaN])],
      },
      'empty vector': { dim: 8, vectors: [new Float32Array(0)] },
      'wrong vector count': { dim: 8, vectors: [new Float32Array(8)] },
    };
    for (const [name, { dim, vectors }] of Object.entries(cases)) {
      const embedder: Embedder = {
        id: `fake:${name}`,
        dim,
        ready: async () => true,
        embed: async () => vectors,
      };
      const service = serviceWith(embedder);
      const input =
        name === 'wrong vector count' ? ['一', '二'] : ['一', '二'].slice(0, vectors.length);
      expect(await service.embedTexts(input), name).toBeNull();
      await service.closeAll();
    }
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
    expect(await service.embedTexts(['任意文本', '另一条'])).toBeNull();
    await service.closeAll();
  });

  it('records the observed dimension in settings (provider source, no override)', async () => {
    const { service, state } = providerService({
      // GatewayEmbedder normalizes [3, 4] to [0.6, 0.8]; dim becomes 2.
      embed: async (texts) => texts.map(() => [3, 4]),
    });
    expect((await service.embeddingStatus()).dim).toBeNull();

    const vectors = await service.embedTexts(['一', '二', '三']);
    expect(vectors).toHaveLength(3);
    expect(vectors![0]).toHaveLength(2);
    expect(state.embedding.dim).toBe(2);
    expect((await service.embeddingStatus()).dim).toBe(2);
    await service.closeAll();
  });

  it('never persists the dimension on the embedderOverride test path', async () => {
    const state = settingsState({ embedding: { source: 'provider', dim: null } });
    const service = serviceWith(fakeEmbedder(), state);
    expect(await service.embedTexts(['一'])).toHaveLength(1);
    expect(state.embedding.dim).toBeNull();
    await service.closeAll();
  });
});

describe('MemoryService.onEmbeddingModelChanged (M4.5 P1 厂商向量模型切换)', () => {
  /** Provider-source rig with a media gateway so embeddingStatus sees the persisted dim. */
  function modelChangeRig(state: SettingsState) {
    const jobs: unknown[] = [];
    const service = new MemoryService(
      depsFor({
        settings: state,
        mediaEmbed: async (texts) => texts.map(() => [1, 0]),
        jobs: { enqueue: (job) => jobs.push(job) },
      }),
    );
    return { service, state, jobs };
  }

  function vendorState(dim: number | null): SettingsState {
    return settingsState({
      embedding: { source: 'provider', dim },
      capabilityModels: { embedding: { provider: 'dashscope', model: 'text-embedding-v3' } },
    });
  }

  it('clears the old model dimension and enqueues one rebuild for the new model', async () => {
    const state = vendorState(1024);
    const { service, jobs } = modelChangeRig(state);
    expect((await service.embeddingStatus()).dim).toBe(1024);

    // 设置适配器先写入新的 capabilityModels.embedding，再调用本方法。
    state.capabilityModels.embedding = { provider: 'dashscope', model: 'text-embedding-v4' };
    const status = await service.onEmbeddingModelChanged();

    expect(state.embedding).toEqual({ source: 'provider', dim: null });
    expect(status).toMatchObject({
      source: 'provider',
      provider: 'dashscope',
      model: 'text-embedding-v4',
      dim: null,
    });
    expect(jobs).toEqual([
      {
        type: 'memory_vec_rebuild',
        payload: { modelId: 'provider:dashscope/text-embedding-v4' },
        priority: 2,
        dedupeKey: 'memory_vec_rebuild',
      },
    ]);
    await service.closeAll();
  });

  it('still enqueues when the dim is already null (dedupeKey merges repeats)', async () => {
    const state = vendorState(null);
    const { service, jobs } = modelChangeRig(state);
    await service.onEmbeddingModelChanged();
    await service.onEmbeddingModelChanged();
    expect(state.embedding.dim).toBeNull();
    expect(state.embedding.source).toBe('provider');
    expect(jobs).toHaveLength(2);
    expect(
      jobs.every((job) => (job as { dedupeKey?: string }).dedupeKey === 'memory_vec_rebuild'),
    ).toBe(true);
    await service.closeAll();
  });
});
