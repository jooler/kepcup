import type { MessageSearchHit } from '@kepcup/shared';

/** Debounce window for message-content searches while typing. */
export const MESSAGE_SEARCH_DEBOUNCE_MS = 180;
/** RPC `messages.search` hard limit for the query length; longer input is clamped. */
export const MESSAGE_SEARCH_MAX_QUERY = 200;
/** Max hits requested from `messages.search` (RPC hard cap is 50). */
export const MESSAGE_SEARCH_LIMIT = 20;
/** Max message rows rendered in the search dialog. */
export const MESSAGE_SEARCH_RESULT_CAP = 20;

export interface MessageSearchResult<T extends MessageSearchHit = MessageSearchHit> {
  /** The trimmed query that produced `hits`. */
  query: string;
  hits: T[];
}

export interface MessageSearchControllerDeps<T extends MessageSearchHit = MessageSearchHit> {
  search: (query: string, limit: number) => Promise<T[]>;
  onResult: (result: MessageSearchResult<T>) => void;
  onPendingChange?: (pending: boolean) => void;
  debounceMs?: number;
  limit?: number;
}

/**
 * Debounced message search with stale-response protection: every query change
 * bumps a generation; a response from an older generation is dropped, so a
 * slow request can never overwrite a newer query's results. Empty input
 * clears results immediately without debouncing.
 */
export class MessageSearchController<T extends MessageSearchHit = MessageSearchHit> {
  readonly #deps: MessageSearchControllerDeps<T>;
  readonly #debounceMs: number;
  readonly #limit: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  #pending = false;

  constructor(deps: MessageSearchControllerDeps<T>) {
    this.#deps = deps;
    this.#debounceMs = deps.debounceMs ?? MESSAGE_SEARCH_DEBOUNCE_MS;
    this.#limit = deps.limit ?? MESSAGE_SEARCH_LIMIT;
  }

  update(rawQuery: string): void {
    const query = rawQuery.trim().slice(0, MESSAGE_SEARCH_MAX_QUERY);
    const generation = (this.#generation += 1);
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (query.length === 0) {
      this.#setPending(false);
      this.#deps.onResult({ query: '', hits: [] });
      return;
    }
    this.#setPending(true);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run(query, generation);
    }, this.#debounceMs);
  }

  dispose(): void {
    this.#generation += 1;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#pending = false;
  }

  async #run(query: string, generation: number): Promise<void> {
    let hits: T[];
    try {
      hits = await this.#deps.search(query, this.#limit);
    } catch {
      hits = [];
    }
    if (generation !== this.#generation) return;
    this.#setPending(false);
    this.#deps.onResult({ query, hits: hits.slice(0, MESSAGE_SEARCH_RESULT_CAP) });
  }

  #setPending(pending: boolean): void {
    if (this.#pending === pending) return;
    this.#pending = pending;
    this.#deps.onPendingChange?.(pending);
  }
}

export interface HighlightPart {
  text: string;
  match: boolean;
}

/**
 * Splits plain text into highlighted / plain segments for pure-text rendering
 * (no HTML is produced; callers interpolate each part as a text node). The
 * whole query and each whitespace-separated token are matched
 * case-insensitively; overlapping candidates prefer the longest match.
 */
export function highlightParts(text: string, query: string): HighlightPart[] {
  if (text.length === 0) return [];
  const trimmed = query.trim();
  if (trimmed.length === 0) return [{ text, match: false }];
  const needles = [...new Set([trimmed, ...trimmed.split(/\s+/).filter((part) => part.length > 0)])]
    .map((needle) => needle.toLowerCase())
    .filter((needle) => needle.length > 0)
    .sort((a, b) => b.length - a.length);
  if (needles.length === 0) return [{ text, match: false }];
  const lower = text.toLowerCase();
  const parts: HighlightPart[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let bestIndex = -1;
    let bestLength = 0;
    for (const needle of needles) {
      const index = lower.indexOf(needle, cursor);
      if (index < 0) continue;
      if (index < bestIndex || bestIndex < 0) {
        bestIndex = index;
        bestLength = needle.length;
      } else if (index === bestIndex && needle.length > bestLength) {
        bestLength = needle.length;
      }
    }
    if (bestIndex < 0 || bestLength === 0) break;
    if (bestIndex > cursor) parts.push({ text: text.slice(cursor, bestIndex), match: false });
    parts.push({ text: text.slice(bestIndex, bestIndex + bestLength), match: true });
    cursor = bestIndex + bestLength;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts.length > 0 ? parts : [{ text, match: false }];
}

/** Compact timestamp for a search hit: time only for today, date + time otherwise. */
export function formatSearchHitTime(at: number, now: number, locale: string): string {
  const date = new Date(at);
  const current = new Date(now);
  if (Number.isNaN(date.getTime())) return '';
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  if (sameDay) return time;
  const sameYear = date.getFullYear() === current.getFullYear();
  const day = new Intl.DateTimeFormat(locale, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'numeric',
    day: 'numeric',
  }).format(date);
  return `${day} ${time}`;
}

export type SearchHitJumpResult = 'ok' | 'stale' | 'not-found';

export type SearchHitJump = (
  conversationId: string,
  messageId: string,
  options: { seq: number },
) => Promise<boolean | SearchHitJumpResult>;

/**
 * Activates a message hit: jumps to the conversation/message. `'stale'` (the
 * jump was superseded by a newer jump / conversation switch) passes through so
 * callers do not show an error toast; legacy boolean `false` and errors are
 * reported as `'not-found'`.
 */
export async function jumpToSearchHit(
  hit: Pick<MessageSearchHit, 'conversationId' | 'messageId' | 'seq'>,
  jump: SearchHitJump,
): Promise<SearchHitJumpResult> {
  try {
    const result = await jump(hit.conversationId, hit.messageId, { seq: hit.seq });
    if (result === true) return 'ok';
    if (result === false) return 'not-found';
    return result;
  } catch {
    return 'not-found';
  }
}
