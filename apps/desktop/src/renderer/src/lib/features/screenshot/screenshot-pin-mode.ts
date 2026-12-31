/**
 * 钉图窗口（把选区画面钉在桌面最上层）的渲染入口判定：主进程加载
 * `?kcWindow=screenshot-pin`，main.ts 据此分流到 ScreenshotPinApp。
 */
export const SCREENSHOT_PIN_QUERY_VALUE = 'screenshot-pin';

export function isScreenshotPinLocation(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
): boolean {
  return new URLSearchParams(search).get('kcWindow') === SCREENSHOT_PIN_QUERY_VALUE;
}
