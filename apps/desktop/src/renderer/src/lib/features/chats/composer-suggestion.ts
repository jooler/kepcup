/**
 * @ 提及 suggestion 的有界匹配器（替代 @tiptap/suggestion 的默认实现）。
 *
 * 默认 `findSuggestionMatch` 会对光标前**整个文本节点**跑 `matchAll` 并
 * `Array.from(...).pop()`：大文本粘贴后（单文本节点，几十万字符）每次击键
 * / 光标移动都要全量扫描并构造全部匹配对象，文本里 `@` 多时会产生海量临时
 * 对象而卡顿。提及查询本身不可能是一个几百字符长的无空白 token，只回看
 * 光标前最近 `MENTION_MATCH_WINDOW` 个字符即可，行为在正常输入下完全一致，
 * 并兼容粘贴后同一文本节点里换行后的新行（`\n` 作为边界）。
 */

import type { ResolvedPos } from '@tiptap/pm/model';

const WHITESPACE = /\s/;

/** 最大回看窗口：查询（@ 之后到光标的无空白片段）超过该长度不再匹配。 */
export const MENTION_MATCH_WINDOW = 512;

/** 允许出现在触发符前的边界字符（默认空格；大文本单节点里换行同样是边界）。 */
export const MENTION_ALLOWED_PREFIXES: readonly string[] = [' ', '\n'];

export interface SuggestionMatchInput {
  char: string;
  $position: ResolvedPos;
  readonly allowedPrefixes?: readonly string[] | null;
  readonly allowSpaces?: boolean;
  readonly allowToIncludeChar?: boolean;
  readonly startOfLine?: boolean;
}

export interface SuggestionMatch {
  range: { from: number; to: number };
  query: string;
  text: string;
}

/**
 * 仅在光标前最近 512 字符窗口内找触发符匹配。
 * 只实现 Composer 的提及配置（allowSpaces / allowToIncludeChar 为 false）。
 */
export function findBoundedSuggestionMatch(config: SuggestionMatchInput): SuggestionMatch | null {
  const { char, $position } = config;
  const nodeBefore = $position.nodeBefore;
  if (nodeBefore === null || !nodeBefore.isText) return null;
  const text = nodeBefore.text ?? '';
  if (text.length === 0 || char.length === 0) return null;

  const windowStart = Math.max(0, text.length - (MENTION_MATCH_WINDOW + char.length));
  const window = windowStart === 0 ? text : text.slice(windowStart);
  const indexInWindow = window.lastIndexOf(char);
  if (indexInWindow < 0) return null;
  const absoluteIndex = windowStart + indexInWindow;
  const query = text.slice(absoluteIndex + char.length);
  // 查询片段里不能再有空白或另一个触发符（与默认正则一致：匹配必须在光标处结束）。
  if (query.length > MENTION_MATCH_WINDOW) return null;
  for (let i = 0; i < query.length; i += 1) {
    if (WHITESPACE.test(query.charAt(i)) || query.startsWith(char, i)) return null;
  }
  const prefix = absoluteIndex > 0 ? text.charAt(absoluteIndex - 1) : '';
  const allowed = config.allowedPrefixes ?? MENTION_ALLOWED_PREFIXES;
  // 文本节点开头（prefix 为空）永远允许；其余字符必须在允许边界集合内。
  if (allowed !== null && prefix !== '' && !allowed.includes(prefix)) return null;
  const from = $position.pos - (query.length + char.length);
  const to = $position.pos;
  return { range: { from, to }, query, text: text.slice(absoluteIndex) };
}

/** 兼容 @tiptap/suggestion 的 `findSuggestionMatch` 配置形状。 */
export function findComposerSuggestionMatch(config: SuggestionMatchInput): SuggestionMatch | null {
  return findBoundedSuggestionMatch(config);
}
