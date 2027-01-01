import { describe, expect, it } from 'vitest';
import { RerankCache, rerankCacheKey } from '../../src/media/rerank-cache.js';

describe('RerankCache (LRU + TTL)', () => {
  it('returns copies and tracks hits / misses', () => {
    const cache = new RerankCache({ maxEntries: 4, ttlMs: 1_000, now: () => 1_000 });
    expect(cache.get('missing')).toBeNull();
    expect(cache.stats()).toEqual({ size: 0, hits: 0, misses: 1, evictions: 0 });

    cache.set('a', [
      { index: 2, score: 0.9 },
      { index: 0, score: 0.5 },
      { index: 1, score: 0.1 },
    ]);
    const hit = cache.get('a');
    expect(hit).toEqual([
      { index: 2, score: 0.9 },
      { index: 0, score: 0.5 },
      { index: 1, score: 0.1 },
    ]);
    // Cached rows must not be polluted by a caller mutating the returned array / rows.
    hit![0]!.score = -1;
    hit!.push({ index: 9, score: 0 });
    const again = cache.get('a');
    expect(again).toHaveLength(3);
    expect(again![0]).toEqual({ index: 2, score: 0.9 });
    expect(cache.stats()).toMatchObject({ size: 1, hits: 2, misses: 1 });
  });

  it('evicts the least recently used entry when over capacity', () => {
    const cache = new RerankCache({ maxEntries: 2, ttlMs: 60_000, now: () => 0 });
    cache.set('a', [{ index: 0, score: 1 }]);
    cache.set('b', [{ index: 1, score: 1 }]);
    expect(cache.get('a')).toEqual([{ index: 0, score: 1 }]); // refresh 'a' → 'b' is now the oldest
    cache.set('c', [{ index: 2, score: 1 }]);
    expect(cache.get('b')).toBeNull();
    expect(cache.get('a')).toEqual([{ index: 0, score: 1 }]);
    expect(cache.get('c')).toEqual([{ index: 2, score: 1 }]);
    expect(cache.stats().evictions).toBe(1);
  });

  it('expires entries after the TTL and clear() empties the cache and resets stats', () => {
    let now = 0;
    const cache = new RerankCache({ maxEntries: 4, ttlMs: 500, now: () => now });
    cache.set('a', [{ index: 0, score: 1 }]);
    now = 499;
    expect(cache.get('a')).toEqual([{ index: 0, score: 1 }]);
    now = 500;
    expect(cache.get('a')).toBeNull();
    expect(cache.stats()).toMatchObject({ size: 0, hits: 1, misses: 1 });

    cache.set('b', [{ index: 1, score: 1 }]);
    cache.get('b');
    cache.get('miss');
    expect(cache.stats()).toMatchObject({ size: 1, hits: 2, misses: 2 });
    cache.clear();
    expect(cache.stats()).toEqual({ size: 0, hits: 0, misses: 0, evictions: 0 });
    expect(cache.get('b')).toBeNull();
  });
});

describe('rerankCacheKey', () => {
  const base = {
    query: '问题',
    documents: ['甲', '乙'],
    topN: 8,
    model: 'dashscope:gte-rerank-v2:https://dashscope.aliyuncs.com/compatible-mode/v1',
  };

  it('is stable for identical inputs and sensitive to every component', () => {
    expect(rerankCacheKey(base)).toBe(rerankCacheKey({ ...base }));
    expect(rerankCacheKey({ ...base, query: '另一个问题' })).not.toBe(rerankCacheKey(base));
    expect(rerankCacheKey({ ...base, topN: 5 })).not.toBe(rerankCacheKey(base));
    expect(
      rerankCacheKey({ ...base, model: 'dashscope:qwen3.7-text-rerank:https://x' }),
    ).not.toBe(rerankCacheKey(base));
    // 同一模型换端点（baseUrl / workspace）必须换键。
    expect(
      rerankCacheKey({
        ...base,
        model: 'dashscope:gte-rerank-v2:https://ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      }),
    ).not.toBe(rerankCacheKey(base));
    // 候选顺序敏感（返回下标对应输入顺序）。
    expect(rerankCacheKey({ ...base, documents: ['乙', '甲'] })).not.toBe(rerankCacheKey(base));
  });

  it('includes the candidate document text, not only ids or order', () => {
    // 候选正文变化（同一批 id、同顺序）必须换键，避免 TTL 内命中按旧正文算出的排序。
    expect(rerankCacheKey({ ...base, documents: ['甲', '丙'] })).not.toBe(rerankCacheKey(base));
    expect(rerankCacheKey({ ...base, documents: ['甲改写了', '乙'] })).not.toBe(
      rerankCacheKey(base),
    );
  });
});
