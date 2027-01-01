import { describe, expect, it } from 'vitest';
import {
  parseRerankUsage,
  rerankUsageInputTokens,
  truncateRerankText,
} from '../../src/media/rerank.js';

describe('truncateRerankText', () => {
  it('keeps short text unchanged and slices long text to the limit', () => {
    expect(truncateRerankText('短文本', 10)).toBe('短文本');
    expect(truncateRerankText('题'.repeat(20), 5)).toHaveLength(5);
    expect(truncateRerankText('abc', 0)).toBe('');
  });

  it('never leaves a lone high surrogate when cutting an emoji in half', () => {
    const emoji = '😀'; // 一对代理项
    const text = `${'a'.repeat(4)}${emoji}b`;
    const cut = truncateRerankText(text, 5); // 截断点正好落在高代理项上
    expect(cut).toBe('aaaa');
    expect(cut.length).toBe(4);
    // 低代理项开头（截断点在上限处但前一个不是高代理项）时按原长截断。
    expect(truncateRerankText(text, 6)).toBe(`aaaa${emoji}`);
  });
});

describe('parseRerankUsage', () => {
  it('reads total_tokens first, then input_tokens / camelCase aliases', () => {
    expect(parseRerankUsage({ total_tokens: 120, input_tokens: 110 })).toEqual({
      inputTokens: 110,
      totalTokens: 120,
    });
    expect(parseRerankUsage({ input_tokens: 80 })).toEqual({ inputTokens: 80 });
    expect(parseRerankUsage({ totalTokens: 9.6 })).toEqual({ totalTokens: 10 });
    expect(parseRerankUsage({ total_tokens: 0 })).toEqual({ totalTokens: 0 });
  });

  it('rejects non-numeric / negative / non-finite values', () => {
    for (const bad of ['120', -5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, {}]) {
      expect(parseRerankUsage({ total_tokens: bad, input_tokens: bad })).toBeUndefined();
    }
    // 坏值后面还有合法别名时仍取合法者。
    expect(parseRerankUsage({ total_tokens: '120', totalTokens: 50 })).toEqual({
      totalTokens: 50,
    });
  });

  it('returns undefined for missing / non-object payloads', () => {
    expect(parseRerankUsage(null)).toBeUndefined();
    expect(parseRerankUsage(undefined)).toBeUndefined();
    expect(parseRerankUsage('usage')).toBeUndefined();
    expect(parseRerankUsage({})).toBeUndefined();
  });
});

describe('rerankUsageInputTokens', () => {
  it('prefers positive totalTokens, falls back to inputTokens, else 0', () => {
    expect(rerankUsageInputTokens(undefined)).toBe(0);
    expect(rerankUsageInputTokens({})).toBe(0);
    expect(rerankUsageInputTokens({ totalTokens: 120, inputTokens: 110 })).toBe(120);
    // totalTokens 为 0 而 inputTokens 有值 → 取 inputTokens（不是 0）。
    expect(rerankUsageInputTokens({ totalTokens: 0, inputTokens: 110 })).toBe(110);
    expect(rerankUsageInputTokens({ inputTokens: 80 })).toBe(80);
    expect(rerankUsageInputTokens({ totalTokens: 0, inputTokens: 0 })).toBe(0);
    expect(rerankUsageInputTokens({ totalTokens: -1 })).toBe(0);
  });
});
