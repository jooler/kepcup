/**
 * 截图框选 overlay 窗口的渲染入口判定：主进程为 overlay 加载
 * `?kcWindow=screenshot`，main.ts 据此把挂载点分流到 ScreenshotOverlayApp
 * （不挂主壳 / store / 路由）。
 */
export const SCREENSHOT_OVERLAY_QUERY_KEY = 'kcWindow';
export const SCREENSHOT_OVERLAY_QUERY_VALUE = 'screenshot';

export function isScreenshotOverlayLocation(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
): boolean {
  return (
    new URLSearchParams(search).get(SCREENSHOT_OVERLAY_QUERY_KEY) === SCREENSHOT_OVERLAY_QUERY_VALUE
  );
}
