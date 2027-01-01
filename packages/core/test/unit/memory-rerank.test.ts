import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import { MemoryService, type MemoryServiceDeps } from '../../src/memory/service.js';
import type { MediaService } from '../../src/media/service.js';
import type { RerankResult } from '../../src/media/types.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { RETRIEVAL_RERANK_TOP_N } from '../../src/memory/retrieve.js';

/**
 * M4.5 P2: MemoryService.rerank is the core half of the worker's
 * `memory.rerank` op (Go hybrid retrieval rerank step). It reuses the same
 * `#retrievalReranker` as recall, answers null whenever rerank is unavailable
 * (unconfigured model, missing media, call failure, empty/single document,
 * invalid indexes), and never throws — a rerank failure must only keep the
 * caller's original order.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'memory-rerank-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const paths = resolvePaths(dir);

interface WarningRecord {
  fields: Record<string, unknown>;
  message: string;
}

function captureLogger(): {
  logger: {
    debug(): void;
    info(): void;
    warn(fields: Record<string, unknown>, message: string): void;
    error(): void;
  };
  warnings: WarningRecord[];
} {
  const warnings: WarningRecord[] = [];
  return {
    warnings,
    logger: {
      debug: () => {},
      info: () => {},
      warn: (fields, message) => {
        warnings.push({ fields, message });
      },
      error: () => {},
    },
  };
}

interface SettingsState {
  embedding: { source: '' | 'local' | 'provider'; dim: number | null };
  capabilityModels: { rerank: { provider: string; model: string } | null };
}

function configuredSettings(): SettingsState {
  return {
    embedding: { source: '', dim: null },
    capabilityModels: { rerank: { provider: 'dashscope', model: 'gte-rerank-v2' } },
  };
}

type RerankCall = (
  input: {
    query: string;
    documents: string[];
    topN?: number;
  },
  usage?: unknown,
) => Promise<RerankResult>;

function mediaWith(rerank: RerankCall | undefined): MediaService {
  return (rerank === undefined ? {} : { rerank }) as unknown as MediaService;
}

function depsFor(
  options: {
    settings?: SettingsState;
    media?: MediaService | undefined;
  } = {},
): MemoryServiceDeps {
  const state = options.settings ?? configuredSettings();
  return {
    paths,
    masterKey: randomBytes(32),
    mainDb: { dialect: 'sqlite' } as never,
    runsDb: {} as never,
    clock: { now: () => 1_000_000 },
    logger: captureLogger().logger,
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
    jobs: {} as never,
    runs: {} as never,
    timeZone: 'UTC',
    ...(options.media !== undefined ? { media: options.media } : {}),
  } as unknown as MemoryServiceDeps;
}

function serviceWith(options: Parameters<typeof depsFor>[0] = {}): MemoryService {
  return new MemoryService(depsFor(options));
}

describe('MemoryService.rerank', () => {
  it('returns null without a configured rerank model (media never called)', async () => {
    let calls = 0;
    const service = serviceWith({
      settings: {
        embedding: { source: '', dim: null },
        capabilityModels: { rerank: null },
      },
      media: mediaWith(async () => {
        calls += 1;
        return { results: [] };
      }),
    });
    expect(await service.rerank('query', ['一', '二'])).toBeNull();
    expect(calls).toBe(0);
    await service.closeAll();
  });

  it('returns null when no media service is wired', async () => {
    const service = serviceWith();
    expect(await service.rerank('query', ['一', '二'])).toBeNull();
    await service.closeAll();
  });

  it('returns null when the media adapter has no rerank capability', async () => {
    const service = serviceWith({ media: mediaWith(undefined) });
    expect(await service.rerank('query', ['一', '二'])).toBeNull();
    await service.closeAll();
  });

  it('returns the relevance order and sends exactly query + documents', async () => {
    const calls: Array<{ query: string; documents: string[]; topN?: number }> = [];
    const service = serviceWith({
      media: mediaWith(async (input) => {
        calls.push(input);
        return {
          results: [
            { index: 2, score: 0.9 },
            { index: 0, score: 0.5 },
            { index: 1, score: 0.1 },
          ],
        };
      }),
    });
    expect(await service.rerank('上午开会', ['文档一', '文档二', '文档三'])).toEqual([2, 0, 1]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toBe('上午开会');
    expect(calls[0]!.documents).toEqual(['文档一', '文档二', '文档三']);
    expect(calls[0]!.topN).toBe(3);
    await service.closeAll();
  });

  it('returns null (never throws) when the rerank call fails', async () => {
    const { logger, warnings } = captureLogger();
    const service = new MemoryService({
      ...depsFor({
        media: mediaWith(async () => {
          throw new Error('provider down');
        }),
      }),
      logger,
    } as unknown as MemoryServiceDeps);
    await expect(service.rerank('query', ['一', '二'])).resolves.toBeNull();
    expect(warnings.some((warning) => warning.message.includes('memory rerank failed'))).toBe(true);
    await service.closeAll();
  });

  it('answers null for empty or single-document input without calling media', async () => {
    let calls = 0;
    const service = serviceWith({
      media: mediaWith(async () => {
        calls += 1;
        return { results: [] };
      }),
    });
    expect(await service.rerank('query', [])).toBeNull();
    expect(await service.rerank('query', ['只有一条'])).toBeNull();
    expect(calls).toBe(0);
    await service.closeAll();
  });

  it('rejects invalid indexes (non-integer / out of range / duplicate) with null + warn', async () => {
    const cases: Array<{ name: string; results: unknown }> = [
      { name: 'negative', results: [{ index: -1, score: 1 }] },
      { name: 'out of range', results: [{ index: 3, score: 1 }] },
      { name: 'non-integer', results: [{ index: 0.5, score: 1 }] },
      {
        name: 'duplicate',
        results: [
          { index: 1, score: 1 },
          { index: 1, score: 0.5 },
        ],
      },
      { name: 'non-number', results: [{ index: '1', score: 1 }] },
    ];
    for (const testCase of cases) {
      const { logger, warnings } = captureLogger();
      const service = new MemoryService({
        ...depsFor({
          media: mediaWith(async () => ({ results: testCase.results as RerankResult['results'] })),
        }),
        logger,
      } as unknown as MemoryServiceDeps);
      expect(await service.rerank('query', ['一', '二', '三']), testCase.name).toBeNull();
      expect(
        warnings.some((warning) => warning.message.includes('invalid order')),
        testCase.name,
      ).toBe(true);
      await service.closeAll();
    }
  });

  it('never logs candidate content', async () => {
    const { logger, warnings } = captureLogger();
    const secret = '候选正文不应出现在日志里';
    const service = new MemoryService({
      ...depsFor({
        media: mediaWith(async () => ({ results: [{ index: 5, score: 1 }] })),
      }),
      logger,
    } as unknown as MemoryServiceDeps);
    await service.rerank('查询正文', [secret, '另一条']);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain(secret);
    expect(JSON.stringify(warnings)).not.toContain('查询正文');
    await service.closeAll();
  });

  it('delegates truncation / caching to MediaService and caps top_n at 8', async () => {
    const calls: Array<{ query: string; documents: string[]; topN?: number }> = [];
    const usages: unknown[] = [];
    const documents = Array.from({ length: 12 }, (_, i) => `${'甲'.repeat(1000)}-${String(i)}`);
    const longQuery = '问'.repeat(2000);
    const service = serviceWith({
      media: mediaWith((input, usage) => {
        calls.push(input);
        usages.push(usage);
        return Promise.resolve({
          results: documents.map((_, i) => ({ index: i, score: 1 - i * 0.01 })),
        });
      }),
    });
    await service.rerank(longQuery, documents);
    expect(calls).toHaveLength(1);
    // 截断 / 候选条数 / top_n 封顶都在 MediaService.rerank 内统一生效：这里原样
    // 透传正文，只把 top_n 收到 RETRIEVAL_RERANK_TOP_N（≤ 8）。
    expect(calls[0]!.query).toBe(longQuery);
    expect(calls[0]!.documents).toEqual(documents);
    expect(calls[0]!.topN).toBe(RETRIEVAL_RERANK_TOP_N);
    expect(RETRIEVAL_RERANK_TOP_N).toBe(8);
    // 显式 memory.rerank（worker op）无 run / bot 归属：只记 loopType。
    expect(usages[0]).toEqual({ loopType: 'memory' });
    await service.closeAll();
  });
});
