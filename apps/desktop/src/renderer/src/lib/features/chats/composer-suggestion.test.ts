import { describe, expect, test } from 'vitest';
import type { ResolvedPos } from '@tiptap/pm/model';
import {
  MENTION_ALLOWED_PREFIXES,
  MENTION_MATCH_WINDOW,
  findBoundedSuggestionMatch,
} from './composer-suggestion';

function posWithText(text: string): ResolvedPos {
  // 段落内文本从 doc position 1 开始；光标在文本末尾。
  return {
    pos: 1 + text.length,
    nodeBefore: { isText: true, text },
  } as unknown as ResolvedPos;
}

function matchAt(text: string) {
  return findBoundedSuggestionMatch({
    char: '@',
    $position: posWithText(text),
    allowedPrefixes: [' ', '\n'],
  });
}

describe('findBoundedSuggestionMatch（@ 提及有界匹配）', () => {
  test('段落开头 / 空格 / 换行后都能触发，范围与查询正确', () => {
    expect(matchAt('@')).toEqual({
      range: { from: 1, to: 2 },
      query: '',
      text: '@',
    });
    const spaced = matchAt('hello @bo');
    expect(spaced).toEqual({
      range: { from: 7, to: 10 },
      query: 'bo',
      text: '@bo',
    });
    const afterNewline = matchAt('line1\nline2 @bot');
    expect(afterNewline?.query).toBe('bot');
    expect(afterNewline?.range.to).toBe(1 + 'line1\nline2 @bot'.length);
    // 同一大文本节点里换行后直接 @ 也可触发（粘贴大文本后常见）。
    expect(matchAt('pasted line\n@bot')?.query).toBe('bot');
  });

  test('查询含空白 / @ 或前一个字符不是允许边界时不触发（与默认行为一致）', () => {
    expect(matchAt('no prefix@bot')).toBeNull();
    expect(matchAt('hi @b c')).toBeNull();
    expect(matchAt('@a@b')).toBeNull();
    expect(matchAt('')).toBeNull();
  });

  test('大文本（几十万字符、成千上万个 @）只回看末尾有限窗口', () => {
    const huge = `${'@a'.repeat(150_000)} tail @bot`;
    expect(huge.length).toBeGreaterThan(300_000);
    const match = matchAt(huge);
    expect(match).not.toBeNull();
    expect(match?.query).toBe('bot');
    expect(match?.text).toBe('@bot');
    expect(match?.range.to).toBe(1 + huge.length);
  });

  test('查询片段超过回看窗口时不匹配', () => {
    const longQuery = `@${'q'.repeat(MENTION_MATCH_WINDOW + 1)}`;
    expect(matchAt(longQuery)).toBeNull();
    const atLimit = `@${'q'.repeat(MENTION_MATCH_WINDOW)}`;
    expect(matchAt(atLimit)?.query.length).toBe(MENTION_MATCH_WINDOW);
  });

  test('默认边界集合包含空格与换行', () => {
    expect(MENTION_ALLOWED_PREFIXES).toContain(' ');
    expect(MENTION_ALLOWED_PREFIXES).toContain('\n');
  });
});
