import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RERANK_DOCUMENT_MAX_CHARS,
  RERANK_MAX_DOCUMENTS,
  RERANK_MAX_TOP_N,
  RERANK_QUERY_MAX_CHARS,
} from '@kepcup/shared';
import { createTestStack, type TestStack } from '@kepcup/testkit';

/**
 * `media.rerank` RPC（M4.5 P2 worker op `memory.rerank` 的 RPC 半边）：
 * - 入参 schema 在 RPC 边界就拒绝越界的 query / documents / topN（成本上限）；
 * - 绑定层把调用落到 `MediaService.rerank` 并带上用量上下文（loopType=memory），
 *   不再是不记账的旁路；截断 / top_n 上限 / 缓存都在 MediaService 内统一生效。
 */

let stack: TestStack;

beforeAll(async () => {
  stack = await createTestStack();
}, 60_000);

afterAll(() => stack.cleanup());

describe('media.rerank RPC', () => {
  it('passes the usage context (loopType=memory) to MediaService.rerank', async () => {
    const media = stack.core.services.media!;
    const original = media.rerank.bind(media);
    const calls: Array<{ input: unknown; usage: unknown }> = [];
    media.rerank = async (input, usage) => {
      calls.push({ input, usage });
      return { results: [{ index: 0, score: 0.5 }] };
    };
    try {
      const out = (await stack.core.rpc.call('media.rerank', {
        query: 'q',
        documents: ['a', 'b'],
        topN: 2,
      })) as { results: Array<{ index: number; score: number }> };
      expect(out).toEqual({ results: [{ index: 0, score: 0.5 }] });
      expect(calls).toEqual([
        {
          input: { query: 'q', documents: ['a', 'b'], topN: 2 },
          usage: { loopType: 'memory' },
        },
      ]);
    } finally {
      media.rerank = original;
    }
  });

  it('rejects oversized inputs at the RPC schema boundary', async () => {
    const oversized = [
      { query: 'q'.repeat(RERANK_QUERY_MAX_CHARS + 1), documents: ['a'] },
      { query: 'q', documents: ['d'.repeat(RERANK_DOCUMENT_MAX_CHARS + 1)] },
      {
        query: 'q',
        documents: Array.from({ length: RERANK_MAX_DOCUMENTS + 1 }, () => 'd'),
      },
      { query: 'q', documents: ['a'], topN: RERANK_MAX_TOP_N + 1 },
    ];
    for (const input of oversized) {
      await expect(stack.core.rpc.call('media.rerank', input)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    }
  });
});
