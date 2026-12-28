import { describe, expect, it } from 'vitest';
import { buildMessageSearchSnippet } from '../../src/domain/message-search-snippet.js';

describe('buildMessageSearchSnippet', () => {
  it('centers a Chinese match with ellipses and collapses whitespace', () => {
    const text = `${'前面的内容 '.repeat(20)}核心优化方案在这里\n第二行${' 后面的内容'.repeat(20)}`;
    const snippet = buildMessageSearchSnippet(text, '优化方案');
    expect(snippet).toContain('核心优化方案在这里 第二行');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).not.toContain('\n');
  });

  it('matches case-insensitively and falls back to segmented terms', () => {
    expect(buildMessageSearchSnippet('Version Update is READY', 'update')).toBe(
      'Version Update is READY',
    );
    // Query segmented differently from the stored phrase still centers on a term.
    expect(buildMessageSearchSnippet('这个优化方案不错', '优化方')).toBe('这个优化方案不错');
  });

  it('truncates unmatched text from the start and handles empty inputs', () => {
    const long = 'a'.repeat(300);
    const snippet = buildMessageSearchSnippet(long, 'zzz', 40);
    expect(snippet.startsWith('a'.repeat(40))).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet.length).toBe(41);
    expect(buildMessageSearchSnippet('', 'x')).toBe('');
    expect(buildMessageSearchSnippet('纯文本', '')).toBe('纯文本');
  });
});
