import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteProvider } from '../../src/data/index.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { MemoryService, type MemoryServiceDeps } from '../../src/memory/service.js';
import { runReflectionJob, type ReflectionJobDeps } from '../../src/memory/reflection.js';
import type { MediaService } from '../../src/media/service.js';
import type { RerankResult } from '../../src/media/types.js';

/**
 * Rerank cost-control policy at the memory layer: recall filters by kind before
 * the threshold, `skipRerank` bypasses rerank (reflection path), and the usage
 * attribution (bot / conversation / run) is forwarded to MediaService.rerank —
 * where truncation, top_n cap, caching and in-flight coalescing live.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'memory-rerank-policy-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

interface RerankRequest {
  query: string;
  documents: string[];
  topN?: number;
}

function makeService(
  rerankCalls: Array<{ input: RerankRequest; usage: unknown }>,
): MemoryService {
  const paths = resolvePaths(dir);
  const provider = createSqliteProvider({ paths, masterKey: randomBytes(32) });
  const state = {
    embedding: { source: '', dim: null },
    capabilityModels: { rerank: { provider: 'dashscope', model: 'gte-rerank-v2' } },
  };
  const media = {
    rerank: async (input: RerankRequest, usage: unknown): Promise<RerankResult> => {
      rerankCalls.push({ input, usage });
      // Reverse the top 8 candidates so the reranked order is visibly different
      // from the local RRF order without changing the candidate set.
      return {
        results: Array.from({ length: 8 }, (_, rank) => ({
          index: 7 - rank,
          score: 1 - rank * 0.01,
        })),
      };
    },
  } as unknown as MediaService;
  return new MemoryService({
    paths,
    provider,
    mainDb: { dialect: 'sqlite' } as never,
    runsDb: {} as never,
    clock: { now: () => 1_000_000 },
    logger: LOGGER,
    settings: { get: () => state, update: async () => {} } as never,
    secrets: {} as never,
    bots: {} as never,
    conversations: { get: async () => null } as never,
    messages: {} as never,
    jobs: {} as never,
    runs: {} as never,
    timeZone: 'UTC',
    media,
  } as unknown as MemoryServiceDeps);
}

async function seed(
  service: MemoryService,
  botId: string,
  kind: 'fact' | 'lesson',
  count: number,
  prefix: string,
): Promise<void> {
  const store = await service.storeFor(botId);
  for (let i = 0; i < count; i += 1) {
    await store.insert({
      kind,
      content: `alpha ${prefix} ${String(i)}`,
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
  }
}

describe('MemoryService recall rerank policy', () => {
  it('skips rerank for reflection, filters kind first, and forwards run attribution', async () => {
    const calls: Array<{ input: RerankRequest; usage: unknown }> = [];
    const service = makeService(calls);
    try {
      const botId = 'bot_policy';
      await seed(service, botId, 'fact', 12, 'fact');
      await seed(service, botId, 'lesson', 2, 'lesson');

      // Reflection path: local RRF order, no rerank call.
      const local = await service.recall(botId, 'conv_1', 'alpha', undefined, null, false, {
        skipRerank: true,
      });
      expect(calls).toHaveLength(0);
      expect(local.items).toHaveLength(8);

      // run injection / recall_memory: 14 candidates ≥ threshold → rerank applies,
      // attributed to the bot / conversation / run of this recall.
      const reranked = await service.recall(botId, 'conv_1', 'alpha', undefined, null, false, {
        runId: 'run_42',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input.topN).toBe(8);
      expect(calls[0]!.input.documents).toHaveLength(14);
      expect(calls[0]!.usage).toEqual({
        loopType: 'memory',
        botId,
        conversationId: 'conv_1',
        runId: 'run_42',
      });
      expect(reranked.items.map((item) => item.id)).toEqual(
        [...local.items].reverse().map((item) => item.id),
      );

      // No runId option → run stays null (usage ledger falls back to a synthetic media_ id).
      await service.recall(botId, 'conv_1', 'alpha');
      expect(calls).toHaveLength(2);
      expect(calls[1]!.usage).toEqual({
        loopType: 'memory',
        botId,
        conversationId: 'conv_1',
        runId: null,
      });

      // kind filter happens before the threshold: only 2 lessons remain → no rerank.
      const lessons = await service.recall(botId, 'conv_1', 'alpha', 'lesson', null, false);
      expect(calls).toHaveLength(2);
      expect(lessons.items).toHaveLength(2);
      expect(lessons.items.every((item) => item.kind === 'lesson')).toBe(true);
    } finally {
      await service.closeAll();
    }
  });

  it('reflection job recalls existing memories with skipRerank (0 rerank calls)', async () => {
    const recallArgs: unknown[][] = [];
    const runUpdates: unknown[][] = [];
    const deps = {
      engine: {
        complete: async () => {
          // Stop right after the existing-memory recall; this test only checks
          // the recall options the reflection job passes.
          throw new Error('stop-after-recall');
        },
      },
      settings: { get: async () => ({ defaultLightModel: 'mock/light' }) },
      jobs: {},
      conversations: { get: async () => ({ id: 'conv_1' }) },
      messages: { getById: async () => null },
      usage: {},
      runs: {
        get: async (id: string) => ({
          id,
          botId: 'bot_1',
          conversationId: 'conv_1',
          outputMessageIds: [],
        }),
        principalOf: async () => null,
        stepsFor: async () => [],
        create: async () => ({ id: 'run_refl' }),
        update: async (...args: unknown[]) => {
          runUpdates.push(args);
        },
      },
      memory: {
        recall: async (...args: unknown[]) => {
          recallArgs.push(args);
          return { items: [], text: '', truncated: false };
        },
        profileCardSection: async () => '',
      },
      logger: LOGGER,
      job: {
        bot_id: 'bot_1',
        conversation_id: 'conv_1',
        payload_json: JSON.stringify({ runId: 'run_1', triggerMessageIds: [] }),
      },
    } as unknown as ReflectionJobDeps;

    await expect(runReflectionJob(deps)).rejects.toThrow('stop-after-recall');
    expect(recallArgs).toHaveLength(1);
    expect(recallArgs[0]![6]).toEqual({ skipRerank: true });
    expect(runUpdates.some((args) => args[1] !== null && typeof args[1] === 'object' && (args[1] as { status?: string }).status === 'failed')).toBe(true);
  });
});
