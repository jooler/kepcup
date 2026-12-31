/**
 * 左栏右侧（右上 / 右下）窗口圆角：半径与宿主操作系统的窗口默认圆角一致，
 * 圆角外露出右侧内容区背景（--background），视觉上左栏像一张圆角面板盖在
 * 内容区上层——纯视觉，不改布局。
 *
 * 半径（CSS px，按 window.kepcup.osPlatform 取；web 端点恒 0）：
 * - darwin：14。按本机窗口 2x 截图测量（左上系统圆角弧半径 28px → 14px，
 *   macOS 26 的窗口圆角）；macOS 11–15 的窗口圆角约 10px，这里不区分版本。
 * - win32：8。Windows 11 DWM 窗口默认圆角 8px（Win10 无圆角）。
 * - linux / 其它：0，不做圆角（保留直角）。
 *
 * 消费方：AppSidebar.svelte 把半径写进根元素的 --sidebar-window-corner-radius，
 * app.css 的 .sidebar-window-corners 负责裁角与楔形补色。
 */
export const WINDOW_CORNER_RADIUS_PX: Readonly<Record<string, number>> = {
  darwin: 14,
  win32: 8,
  linux: 0,
};

/** 宿主 OS（`window.kepcup.osPlatform`，web 端点为 `'web'`）→ 窗口圆角半径（px）。 */
export function windowCornerRadiusPx(osPlatform: string | null | undefined): number {
  if (typeof osPlatform !== 'string' || osPlatform === '') return 0;
  return WINDOW_CORNER_RADIUS_PX[osPlatform] ?? 0;
}
