import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageSearchHit } from '@kepcup/shared';
import {
  formatSearchHitTime,
  highlightParts,
  jumpToSearchHit,
  MessageSearchController,
  type MessageSearchResult,
} from './message-search';

function hit(id: string, text = 'snippet'): MessageSearchHit {
  return {
    messageId: id,
    conversationId: 'conv_1',
    conversationType: 'direct',
    conversationTitle: '小艾',
    seq: 1,
    senderType: 'user',
    senderBotId: null,
    senderName: null,
    createdAt: 1,
    snippet: text,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('MessageSearchController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces typing and only searches the latest query', async () => {
    const calls: Array<{ query: string; limit: number }> = [];
    const results: MessageSearchResult[] = [];
    const pending: boolean[] = [];
    const controller = new MessageSearchController({
      search: async (query, limit) => {
        calls.push({ query, limit });
        return [hit(query)];
      },
      onResult: (result) => results.push(result),
      onPendingChange: (value) => pending.push(value),
      debounceMs: 100,
      limit: 5,
    });

    controller.update('a');
    vi.advanceTimersByTime(50);
    controller.update('ab');
    vi.advanceTimersByTime(99);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([{ query: 'ab', limit: 5 }]);
    expect(results).toEqual([{ query: 'ab', hits: [hit('ab')] }]);
    expect(pending).toEqual([true, false]);
  });

  it('drops stale responses when a newer query has started', async () => {
    const first = deferred<MessageSearchHit[]>();
    const second = deferred<MessageSearchHit[]>();
    const results: MessageSearchResult[] = [];
    const controller = new MessageSearchController({
      search: (query) => (query === 'first' ? first.promise : second.promise),
      onResult: (result) => results.push(result),
      debounceMs: 10,
    });

    controller.update('first');
    await vi.advanceTimersByTimeAsync(10);
    controller.update('second');
    await vi.advanceTimersByTimeAsync(10);

    // Newer query returns first; older response arrives afterwards and is ignored.
    second.resolve([hit('second')]);
    await Promise.resolve();
    expect(results).toEqual([{ query: 'second', hits: [hit('second')] }]);
    first.resolve([hit('first')]);
    await Promise.resolve();
    expect(results).toEqual([{ query: 'second', hits: [hit('second')] }]);
  });

  it('clears immediately for an empty query and turns failures into no results', async () => {
    const results: MessageSearchResult[] = [];
    const search = vi.fn(async (query: string) => {
      if (query === 'boom') throw new Error('failed');
      return [hit(query)];
    });
    const controller = new MessageSearchController({
      search,
      onResult: (result) => results.push(result),
      debounceMs: 20,
    });

    controller.update('q');
    controller.update('   ');
    expect(results).toEqual([{ query: '', hits: [] }]);
    await vi.advanceTimersByTimeAsync(50);
    expect(search).not.toHaveBeenCalled();

    controller.update('boom');
    await vi.advanceTimersByTimeAsync(20);
    expect(results.at(-1)).toEqual({ query: 'boom', hits: [] });
  });

  it('clamps queries to the RPC max length before searching', async () => {
    const calls: Array<{ query: string; limit: number }> = [];
    const results: MessageSearchResult[] = [];
    const controller = new MessageSearchController({
      search: async (query, limit) => {
        calls.push({ query, limit });
        return [hit(query)];
      },
      onResult: (result) => results.push(result),
      debounceMs: 5,
    });
    const tooLong = `  ${'长'.repeat(250)}  `;
    controller.update(tooLong);
    await vi.advanceTimersByTimeAsync(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toHaveLength(200);
    expect(calls[0]?.query).toBe('长'.repeat(200));
    expect(results.at(-1)?.query).toBe('长'.repeat(200));
  });

  it('dispose cancels the pending timer and ignores in-flight results', async () => {
    const pending = deferred<MessageSearchHit[]>();
    const results: MessageSearchResult[] = [];
    const controller = new MessageSearchController({
      search: () => pending.promise,
      onResult: (result) => results.push(result),
      debounceMs: 5,
    });
    controller.update('later');
    controller.dispose();
    await vi.advanceTimersByTimeAsync(20);
    expect(results).toEqual([]);

    controller.update('now');
    await vi.advanceTimersByTimeAsync(5);
    controller.dispose();
    pending.resolve([hit('late')]);
    await Promise.resolve();
    expect(results).toEqual([]);
  });
});

describe('highlightParts', () => {
  it('splits matches case-insensitively and prefers the longest match', () => {
    expect(highlightParts('Version Update ready', 'update')).toEqual([
      { text: 'Version ', match: false },
      { text: 'Update', match: true },
      { text: ' ready', match: false },
    ]);
    expect(highlightParts('优化方案优化方', '优化方')).toEqual([
      { text: '优化方', match: true },
      { text: '案', match: false },
      { text: '优化方', match: true },
    ]);
  });

  it('keeps HTML-looking input as plain text parts (no markup is produced)', () => {
    const parts = highlightParts('<script>alert(1)</script> target', 'target');
    expect(parts).toEqual([
      { text: '<script>alert(1)</script> ', match: false },
      { text: 'target', match: true },
    ]);
    expect(parts.every((part) => typeof part.text === 'string' && !('html' in part))).toBe(true);
  });

  it('returns plain text for empty queries and empty input for empty text', () => {
    expect(highlightParts('abc', '')).toEqual([{ text: 'abc', match: false }]);
    expect(highlightParts('', 'abc')).toEqual([]);
  });
});

describe('jumpToSearchHit', () => {
  it('jumps with the hit seq and preserves stale / not-found outcomes', async () => {
    const jump = vi.fn(async () => true);
    await expect(
      jumpToSearchHit({ conversationId: 'c1', messageId: 'm1', seq: 7 }, jump),
    ).resolves.toBe('ok');
    expect(jump).toHaveBeenCalledWith('c1', 'm1', { seq: 7 });

    await expect(
      jumpToSearchHit({ conversationId: 'c1', messageId: 'm1', seq: 7 }, async () => 'stale'),
    ).resolves.toBe('stale');
    await expect(
      jumpToSearchHit({ conversationId: 'c1', messageId: 'm1', seq: 7 }, async () => 'not-found'),
    ).resolves.toBe('not-found');
    await expect(
      jumpToSearchHit({ conversationId: 'c1', messageId: 'm1', seq: 7 }, async () => false),
    ).resolves.toBe('not-found');

    const failing = vi.fn(async () => {
      throw new Error('gone');
    });
    await expect(
      jumpToSearchHit({ conversationId: 'c1', messageId: 'm1', seq: 7 }, failing),
    ).resolves.toBe('not-found');
  });
});

describe('formatSearchHitTime', () => {
  it('shows only the time for today and includes the date otherwise', () => {
    const now = new Date(2026, 11, 28, 15, 30).getTime();
    const today = new Date(2026, 11, 28, 9, 5).getTime();
    const earlier = new Date(2026, 11, 27, 9, 5).getTime();
    const todayLabel = formatSearchHitTime(today, now, 'zh-CN');
    expect(todayLabel).toMatch(/09:05/);
    expect(todayLabel).not.toMatch(/12\/28|12-28|12\/28/);
    const earlierLabel = formatSearchHitTime(earlier, now, 'zh-CN');
    expect(earlierLabel).toMatch(/09:05/);
    expect(earlierLabel.length).toBeGreaterThan(todayLabel.length);
    expect(formatSearchHitTime(Number.NaN, now, 'zh-CN')).toBe('');
  });
});
