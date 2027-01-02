/**
 * 扩展中心 →「市场」页服务端搜索的输入防抖调度（纯逻辑，组件与单测共用；设计 72 §3.1）。
 *
 * 市场 tab 输入关键词时不按键发请求：`schedule()` 取消上一次待发定时器并重新计时，
 * 停顿 `debounceMs` 后才以去空白后的关键词调 `onSearch`；空白输入只取消、不请求。
 * `cancel()` 用于离开搜索视图 / 组件卸载时丢掉待发请求。
 */

export interface DebouncedSearchOptions {
  /** 输入停顿多久后才触发（毫秒）。 */
  debounceMs: number;
  /** 触发服务端搜索（入参已去掉首尾空白且非空）。 */
  onSearch: (term: string) => void;
  /** 定时器注入（单测用）；缺省为全局 `setTimeout` / `clearTimeout`。 */
  setTimer?: (handler: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface DebouncedSearch {
  /** 记一次输入：清掉待发定时器后重新计时；空白输入只取消、不发请求。 */
  schedule(value: string): void;
  /** 取消待发请求（离开搜索视图 / 组件卸载）；没有待发请求时为空操作。 */
  cancel(): void;
}

export function createDebouncedSearch(options: DebouncedSearchOptions): DebouncedSearch {
  const setTimer =
    options.setTimer ?? ((handler: () => void, ms: number) => setTimeout(handler, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let handle: unknown = null;

  const cancel = (): void => {
    if (handle === null) return;
    clearTimer(handle);
    handle = null;
  };

  return {
    schedule(value: string): void {
      cancel();
      const term = value.trim();
      if (term.length === 0) return;
      handle = setTimer(() => {
        handle = null;
        options.onSearch(term);
      }, options.debounceMs);
    },
    cancel,
  };
}
