import { describe, expect, it } from 'vitest';
import {
  RERANK_DOCUMENT_MAX_CHARS,
  RERANK_MAX_DOCUMENTS,
  RERANK_MAX_TOP_N,
  RERANK_QUERY_MAX_CHARS,
  mediaRerankInputSchema,
} from '../../src/index.js';

/**
 * `media.rerank` 入参 schema 的成本上限（docs/design/16-capability-models.md
 * 「重排（rerank）」）：query / 单条文档字符数、文档条数、topN 都不得越界。
 */
describe('mediaRerankInputSchema 入参上限', () => {
  it('接受恰好在上限内的入参', () => {
    const parsed = mediaRerankInputSchema.safeParse({
      query: 'q'.repeat(RERANK_QUERY_MAX_CHARS),
      documents: Array.from({ length: RERANK_MAX_DOCUMENTS }, () =>
        'd'.repeat(RERANK_DOCUMENT_MAX_CHARS),
      ),
      topN: RERANK_MAX_TOP_N,
    });
    expect(parsed.success).toBe(true);
  });

  it('拒绝超长 query、超长文档、过多文档与越界 topN', () => {
    expect(
      mediaRerankInputSchema.safeParse({ query: 'q'.repeat(RERANK_QUERY_MAX_CHARS + 1), documents: ['a'] })
        .success,
    ).toBe(false);
    expect(
      mediaRerankInputSchema.safeParse({
        query: 'q',
        documents: ['d'.repeat(RERANK_DOCUMENT_MAX_CHARS + 1)],
      }).success,
    ).toBe(false);
    expect(
      mediaRerankInputSchema.safeParse({
        query: 'q',
        documents: Array.from({ length: RERANK_MAX_DOCUMENTS + 1 }, () => 'd'),
      }).success,
    ).toBe(false);
    expect(mediaRerankInputSchema.safeParse({ query: 'q', documents: ['a'], topN: RERANK_MAX_TOP_N + 1 }).success).toBe(
      false,
    );
    expect(mediaRerankInputSchema.safeParse({ query: 'q', documents: [] }).success).toBe(false);
  });

  it('上限常量与默认产品口径一致（512 / 300 / 20 / 8）', () => {
    expect([RERANK_QUERY_MAX_CHARS, RERANK_DOCUMENT_MAX_CHARS, RERANK_MAX_DOCUMENTS, RERANK_MAX_TOP_N]).toEqual([
      512, 300, 20, 8,
    ]);
  });
});
