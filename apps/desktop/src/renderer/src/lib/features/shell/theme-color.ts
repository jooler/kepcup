/**
 * 移动端浏览器 / PWA / 原生壳的 <meta name="theme-color"> 同步。
 *
 * index.web.html 需要给浏览器一个初始主题色（默认亮色底），但应用自身可以强制
 * 亮 / 暗主题（不受系统外观影响）：固定写死一个值会让状态栏、浏览器顶栏与
 * iOS 26 滚动边缘按错误颜色着色——原先固定 #000000 在亮色模式下会在顶部渲染出
 * 暗色渐变。这里跟随 mode-watcher 解析后的实际主题更新 meta。
 *
 * 颜色与 app.css 的 --background（亮 oklch(0.975 0 0) / 暗 oklch(0.15 0 0)）一致；
 * 桌面 Electron 的 index.html 没有 theme-color meta，调用为空操作。
 */
export const THEME_COLORS = {
  light: '#f7f7f7',
  dark: '#0b0b0b',
} as const;

export type ResolvedTheme = keyof typeof THEME_COLORS;

export function syncThemeColorMeta(
  theme: ResolvedTheme,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): void {
  const meta = doc?.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;
  const color = THEME_COLORS[theme];
  if (meta.getAttribute('content') !== color) meta.setAttribute('content', color);
}
