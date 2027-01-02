import { createHash } from 'node:crypto';
import type { RerankResult } from './types.js';

/**
 * 重排结果的进程内缓存（`MediaService.rerank` 单点持有，RPC 与记忆检索
 * 共用）：同一 query + 同一候选文档序列（截断后的正文）+ 同一 top_n + 同一
 * 模型 / 端点短时间内重复出现时直接复用上次的排序，不重复请求、不重复计费。
 * 不持久化，进程退出即清空。
 */
export const RERANK_CACHE_MAX_ENTRIES = 200;
export const RERANK_CACHE_TTL_MS = 10 * 60 * 1000;

export interface RerankCacheStats {
  size: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface RerankCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

type RerankRows = RerankResult['results'];

interface CacheEntry {
  rows: RerankRows;
  expiresAt: number;
}

/**
 * 极简 LRU + TTL 缓存。`get` 命中时刷新最近使用顺序；过期条目按未命中
 * 处理并移除；超过容量时淘汰最久未使用的条目。读写都复制行对象，调用方
 * 改写返回值不会污染缓存。
 */
export class RerankCache {
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, CacheEntry>();
  #hits = 0;
  #misses = 0;
  #evictions = 0;

  constructor(options: RerankCacheOptions = {}) {
    this.#maxEntries = Math.max(1, options.maxEntries ?? RERANK_CACHE_MAX_ENTRIES);
    this.#ttlMs = Math.max(0, options.ttlMs ?? RERANK_CACHE_TTL_MS);
    this.#now = options.now ?? Date.now;
  }

  get(key: string): RerankRows | null {
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      this.#misses += 1;
      return null;
    }
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      this.#misses += 1;
      return null;
    }
    // Refresh recency (Map preserves insertion order).
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    this.#hits += 1;
    return entry.rows.map((row) => ({ ...row }));
  }

  set(key: string, rows: readonly { index: number; score: number }[]): void {
    if (this.#entries.has(key)) this.#entries.delete(key);
    this.#entries.set(key, {
      rows: rows.map((row) => ({ ...row })),
      expiresAt: this.#now() + this.#ttlMs,
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
      this.#evictions += 1;
    }
  }

  /** 清空缓存条目并重置命中 / 未命中 / 淘汰计数（设置变更与测试用）。 */
  clear(): void {
    this.#entries.clear();
    this.#hits = 0;
    this.#misses = 0;
    this.#evictions = 0;
  }

  stats(): RerankCacheStats {
    return {
      size: this.#entries.size,
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
    };
  }
}

/** Stable sha256 hex digest of one string. */
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * 缓存键：query 截断后文本的哈希 + 候选文档（截断后正文，顺序敏感）的哈希 +
 * top_n + 模型端点标识。
 *
 * 候选正文参与哈希（不是只含 id）：记忆条目改了正文但 id 不变时必然换键，
 * 不会在 TTL 内拿到按旧正文算出的排序；正文已截断到 RERANK_DOCUMENT_MAX_CHARS
 * 再哈希，不把全文留在内存里。
 */
export function rerankCacheKey(input: {
  query: string;
  documents: readonly string[];
  topN: number;
  model: string;
}): string {
  const queryHash = digest(input.query);
  const documentsHash = digest(JSON.stringify(input.documents));
  const modelHash = digest(input.model);
  return `${queryHash}:${documentsHash}:${input.topN}:${modelHash}`;
}
