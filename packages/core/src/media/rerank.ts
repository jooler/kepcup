import {
  RERANK_DOCUMENT_MAX_CHARS as SHARED_RERANK_DOCUMENT_MAX_CHARS,
  RERANK_MAX_DOCUMENTS as SHARED_RERANK_MAX_DOCUMENTS,
  RERANK_MAX_TOP_N as SHARED_RERANK_MAX_TOP_N,
  RERANK_QUERY_MAX_CHARS as SHARED_RERANK_QUERY_MAX_CHARS,
} from '@kepcup/shared';
import type { RerankResult, RerankUsage } from './types.js';

/**
 * 重排入参上限（成本控制，单一事实源在 shared `constants.ts`：`media.rerank`
 * RPC 的入参 schema 用同一组常量直接拒绝越界值，`MediaService.rerank` 对进程内
 * 调用方按同值截断 / 封顶 / 截条）。这里转出给 core 内部与测试引用。
 */
export const RERANK_QUERY_MAX_CHARS = SHARED_RERANK_QUERY_MAX_CHARS;
export const RERANK_DOCUMENT_MAX_CHARS = SHARED_RERANK_DOCUMENT_MAX_CHARS;
/** 单次送入重排的候选文档上限（超过的尾部文档不参与重排）。 */
export const RERANK_MAX_DOCUMENTS = SHARED_RERANK_MAX_DOCUMENTS;
/** 单次返回（top_n）上限。 */
export const RERANK_MAX_TOP_N = SHARED_RERANK_MAX_TOP_N;

/** 把重排输入文本截断到 maxChars 字符（不切坏代理对）。 */
export function truncateRerankText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  // 截断点落在高代理项上时回退一格，避免留下半个代理对。
  const last = text.charCodeAt(maxChars - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, end);
}

/**
 * 重排响应的共享解析：`results[].{index, relevance_score}` 结构
 * （百炼原生 text-rerank 端点即此形态），按 relevance_score 降序输出。
 */
export function parseRerankResults(payload: unknown): RerankResult['results'] {
  const rows =
    (payload as { results?: Array<{ index?: number; relevance_score?: number }> }).results ?? [];
  return rows
    .filter(
      (row): row is { index: number; relevance_score: number } =>
        typeof row.index === 'number' && typeof row.relevance_score === 'number',
    )
    .map((row) => ({ index: row.index, score: row.relevance_score }))
    .sort((a, b) => b.score - a.score);
}

/**
 * 解析各家 rerank 响应里的 usage（百炼原生 `usage.total_tokens`，部分接口给
 * `input_tokens` / camelCase 字段）；缺失或非法（字符串 / 负数 / NaN / Infinity）
 * 时返回 undefined——与既有媒体调用记账口径一致（不上报 token 时记 0）。
 */
export function parseRerankUsage(payload: unknown): RerankUsage | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const row = payload as Record<string, unknown>;
  const read = (keys: readonly string[]): number | undefined => {
    for (const key of keys) {
      const value = row[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return Math.round(value);
      }
    }
    return undefined;
  };
  const totalTokens = read(['total_tokens', 'totalTokens']);
  const inputTokens = read(['input_tokens', 'inputTokens']);
  if (totalTokens === undefined && inputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/**
 * 重排 usage → 记账用的输入 token：优先厂商上报的 totalTokens，其次
 * inputTokens；未上报时记 0（与既有媒体调用口径一致）。totalTokens 为 0 而
 * inputTokens > 0 时取 inputTokens（仍有正向消耗可记）。
 */
export function rerankUsageInputTokens(usage: RerankUsage | undefined): number {
  if (usage === undefined) return 0;
  const total = usage.totalTokens ?? 0;
  if (Number.isFinite(total) && total > 0) return Math.round(total);
  const input = usage.inputTokens ?? 0;
  return Number.isFinite(input) && input > 0 ? Math.round(input) : 0;
}
