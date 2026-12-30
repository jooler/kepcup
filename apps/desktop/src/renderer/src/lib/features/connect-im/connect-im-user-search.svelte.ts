import type { ImUserSearchResult, ImUserSummary } from '@kepcup/chat-store';
import {
  USER_SEARCH_DEBOUNCE_MS,
  normalizeSearchQuery,
  searchQueryState,
} from './connect-im-users';

export type UserSearchStatus =
  'idle' | 'too-short' | 'too-long' | 'searching' | 'results' | 'empty' | 'error';

export type UserSearchFn = (q: string, cursor?: string) => Promise<ImUserSearchResult>;

/**
 * 用户搜索选择器的状态与防抖逻辑：
 * - 输入变化后 300ms 防抖发起搜索（2–32 字符才发请求）；
 * - 仅采纳最新一次查询的响应（代次号丢弃过期结果）；
 * - 状态机：idle / too-short / too-long / searching / results / empty / error。
 */
export class UserSearchController {
  query = $state('');
  items = $state<ImUserSummary[]>([]);
  searching = $state(false);
  error = $state<string | null>(null);
  searchedQuery = $state<string | null>(null);
  nextCursor = $state<string | null>(null);

  #search: UserSearchFn;
  #debounceMs: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  #disposed = false;

  constructor(search: UserSearchFn, options: { debounceMs?: number } = {}) {
    this.#search = search;
    this.#debounceMs = options.debounceMs ?? USER_SEARCH_DEBOUNCE_MS;
  }

  get status(): UserSearchStatus {
    const state = searchQueryState(this.query);
    if (state === 'empty') return 'idle';
    if (state === 'too-short') return 'too-short';
    if (state === 'too-long') return 'too-long';
    if (this.searching) return 'searching';
    if (this.error !== null) return 'error';
    const q = normalizeSearchQuery(this.query);
    if (this.searchedQuery === q) return this.items.length > 0 ? 'results' : 'empty';
    return 'searching';
  }

  setQuery(value: string): void {
    this.query = value;
    this.#schedule();
  }

  retry(): void {
    if (this.#disposed) return;
    const state = searchQueryState(this.query);
    if (state !== 'valid') return;
    this.#clearTimer();
    void this.#run(normalizeSearchQuery(this.query));
  }

  async loadMore(): Promise<void> {
    if (this.#disposed || this.searching || this.nextCursor === null) return;
    if (searchQueryState(this.query) !== 'valid') return;
    const q = normalizeSearchQuery(this.query);
    const cursor = this.nextCursor;
    const generation = ++this.#generation;
    this.searching = true;
    this.error = null;
    try {
      const page = await this.#search(q, cursor);
      if (generation !== this.#generation || this.#disposed) return;
      const seen = this.items.map((item) => item.userId);
      const appended: ImUserSummary[] = [];
      for (const item of page.items) {
        if (seen.includes(item.userId)) continue;
        seen.push(item.userId);
        appended.push(item);
      }
      this.items = [...this.items, ...appended];
      this.nextCursor = page.nextCursor;
      this.searchedQuery = q;
    } catch (error) {
      if (generation !== this.#generation || this.#disposed) return;
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (generation === this.#generation && !this.#disposed) this.searching = false;
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#generation += 1;
    this.#clearTimer();
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule(): void {
    this.#clearTimer();
    this.#generation += 1;
    const state = searchQueryState(this.query);
    if (state !== 'valid') {
      this.items = [];
      this.nextCursor = null;
      this.error = null;
      this.searching = false;
      this.searchedQuery = null;
      return;
    }
    const q = normalizeSearchQuery(this.query);
    this.error = null;
    this.searching = false;
    // 新查询在防抖 / 请求期间清掉上一轮结果，避免展示过期且仍可点击的条目。
    if (this.searchedQuery !== q) {
      this.items = [];
      this.nextCursor = null;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run(q);
    }, this.#debounceMs);
  }

  async #run(q: string): Promise<void> {
    if (this.#disposed) return;
    const generation = ++this.#generation;
    this.searching = true;
    this.error = null;
    this.searchedQuery = null;
    this.nextCursor = null;
    this.items = [];
    try {
      const page = await this.#search(q);
      if (generation !== this.#generation || this.#disposed) return;
      this.items = page.items;
      this.nextCursor = page.nextCursor;
      this.searchedQuery = q;
    } catch (error) {
      if (generation !== this.#generation || this.#disposed) return;
      this.items = [];
      this.nextCursor = null;
      this.searchedQuery = q;
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (generation === this.#generation && !this.#disposed) this.searching = false;
    }
  }
}
