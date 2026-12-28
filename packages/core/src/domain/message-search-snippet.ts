import { segmentTerms } from '../infra/text-segment.js';

/** Target length of a rendered search-hit excerpt (plain text). */
export const MESSAGE_SEARCH_SNIPPET_MAX_CHARS = 140;

/** How much context to keep before the first match. */
const SNIPPET_LEAD_CHARS = 40;

/**
 * Builds a one-line plain-text excerpt of `text` around the first occurrence of
 * `query` (or, failing that, one of its segmented terms for Chinese queries).
 * The excerpt is data only — the renderer highlights matches with text nodes,
 * never HTML — and keeps the surrounding context when the haystack is long.
 */
export function buildMessageSearchSnippet(
  text: string,
  query: string,
  maxChars = MESSAGE_SEARCH_SNIPPET_MAX_CHARS,
): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return '';
  const limit = Math.max(20, maxChars);
  const trimmedQuery = query.trim();
  const lower = normalized.toLowerCase();
  const needles = [trimmedQuery, ...segmentTerms(trimmedQuery)]
    .map((term) => term.toLowerCase())
    .filter((term) => term.length > 0);
  let matchIndex = -1;
  let matchLength = 0;
  for (const needle of needles) {
    const index = lower.indexOf(needle);
    if (index < 0) continue;
    // Prefer the earliest occurrence; on a tie prefer the longer needle (the
    // raw query over its segmented words) so the excerpt centers on the phrase.
    if (
      matchIndex < 0 ||
      index < matchIndex ||
      (index === matchIndex && needle.length > matchLength)
    ) {
      matchIndex = index;
      matchLength = needle.length;
    }
  }
  let start = 0;
  let end = Math.min(normalized.length, limit);
  if (matchIndex >= 0) {
    const maxStart = Math.max(0, normalized.length - limit);
    start = Math.max(0, Math.min(maxStart, matchIndex - SNIPPET_LEAD_CHARS));
    // Keep the whole match inside the window when it fits.
    end = Math.min(normalized.length, Math.max(start + limit, matchIndex + matchLength));
    if (end - start > limit && matchLength <= limit) {
      start = Math.max(0, end - limit);
    }
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}
