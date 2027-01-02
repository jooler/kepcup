import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDebouncedSearch } from './market-search';

/**
 * 市场 tab 服务端搜索的输入防抖（设计 72 §3.1）：停顿后才发一次请求、只发最后一次输入、
 * 空白输入与 cancel() 不发请求。用假时钟验证真实调度时序（不再依赖源码字符串断言）。
 */
describe('createDebouncedSearch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires once with the last input after the debounce window', () => {
    const onSearch = vi.fn<(term: string) => void>();
    const search = createDebouncedSearch({ debounceMs: 250, onSearch });

    search.schedule('g');
    vi.advanceTimersByTime(100);
    search.schedule('gi');
    vi.advanceTimersByTime(100);
    search.schedule('git');
    expect(onSearch).not.toHaveBeenCalled();

    vi.advanceTimersByTime(249);
    expect(onSearch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith('git');
  });

  it('trims the query and ignores blank input (cancels a pending search)', () => {
    const onSearch = vi.fn<(term: string) => void>();
    const search = createDebouncedSearch({ debounceMs: 250, onSearch });

    search.schedule('  github  ');
    vi.advanceTimersByTime(250);
    expect(onSearch).toHaveBeenCalledWith('github');

    search.schedule('doc');
    // 清空输入：取消待发请求，不请求空白关键词。
    search.schedule('   ');
    vi.advanceTimersByTime(1000);
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it('cancel() discards the pending search (leaving the search view / unmount)', () => {
    const onSearch = vi.fn<(term: string) => void>();
    const search = createDebouncedSearch({ debounceMs: 250, onSearch });

    search.schedule('github');
    vi.advanceTimersByTime(200);
    search.cancel();
    vi.advanceTimersByTime(1000);
    expect(onSearch).not.toHaveBeenCalled();
    // 没有待发请求时 cancel() 为空操作，之后的输入照常调度。
    search.cancel();
    search.schedule('github');
    vi.advanceTimersByTime(250);
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it('a completed search does not block or double-fire the next one', () => {
    const onSearch = vi.fn<(term: string) => void>();
    const search = createDebouncedSearch({ debounceMs: 250, onSearch });

    search.schedule('alpha');
    vi.advanceTimersByTime(250);
    search.schedule('beta');
    vi.advanceTimersByTime(250);
    expect(onSearch.mock.calls).toEqual([['alpha'], ['beta']]);
  });
});
