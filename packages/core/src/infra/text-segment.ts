/**
 * Chinese-aware segmentation for full-text search (docs/dev/03-data-model.md
 * "全文检索与中文"). SQLite's unicode61 tokenizer does not split CJK text, so
 * every FTS write and query must go through this module. The search index
 * implementation escapes the returned words for its own dialect; the
 * segmenter itself stays dialect-free.
 */
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

/** Splits text into space-separated words suitable for the unicode61 tokenizer. */
export function segmentForFts(text: string): string {
  if (text.length === 0) return '';
  const parts: string[] = [];
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (isWordLike !== true) continue;
    parts.push(segment);
  }
  return parts.join(' ');
}

/**
 * The distinct word-like segments of a query, for `SearchQuery.terms`.
 *
 * Deduplication does not change an AND composition (`"a" AND "a"` = `"a"`)
 * and is what the OR composition has always done. Chinese queries segment
 * differently from the stored text (e.g. query 「在优化什么」 vs stored
 * 「正在」+「优」+「化」), which makes AND composition miss most matches —
 * the 50-sample recall check measured AND 9/50 vs OR 38/50 top-1
 * (docs/dev/PROGRESS.md P07). Memory / wiki search therefore asks the index
 * for `mode: 'or'` and lets relevance ranking (bm25) restore precision;
 * conversation message search keeps `mode: 'and'` (P01 behaviour).
 */
export function segmentTerms(text: string): string[] {
  return [
    ...new Set(
      segmentForFts(text)
        .split(' ')
        .map((word) => word.trim())
        .filter((word) => word.length > 0),
    ),
  ];
}
