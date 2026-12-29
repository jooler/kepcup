import type { Option } from 'artplayer';
import { ESCAPE_PRIORITY } from '../shell/escape-layers';

/**
 * ArtPlayer 播放器公共配置（纯数据，供 ArtVideoPlayer 与定向单测共用）：
 * - 默认暂停态（autoplay: false）、点击即播放；
 * - 去掉画中画（pip）与浏览器原生全屏（fullscreen），改由 ArtPlayer 自带的
 *   窗口全屏（fullscreenWeb：fixed inset 0 铺满窗口）承担放大查看；
 * - 不启用 ArtPlayer 自带的倍速菜单（playbackRate / setting 均关闭）：倍速改为
 *   控制条直达按钮，点击直接弹出 VIDEO_PLAYBACK_RATES 常用档位列表。
 */
export const VIDEO_PLAYBACK_RATES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** 默认倍速（video / ArtPlayer 默认 1x；非法输入兜底也按 1x 展示）。 */
export const DEFAULT_PLAYBACK_RATE = 1;

/**
 * 倍速按钮展示文案：整数不带小数（1x），小数按两位小数四舍五入后去掉尾随 0
 * （六档常用值最多两位小数，显示不变，如 0.75x / 1.25x）。
 * 非有限数或 <= 0 是防御分支（HTMLMediaElement.playbackRate 不接受这些值），
 * 按默认 1x 展示。
 */
export function formatPlaybackRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return `${DEFAULT_PLAYBACK_RATE}x`;
  return `${Number(rate.toFixed(2))}x`;
}

/**
 * 是否为默认 1x 档：按实际速率值判定（与 DEFAULT_PLAYBACK_RATE 比较），不按展示文案
 * 判定——像 1.004 这种四舍五入后也显示成 1x 的速率仍走非默认文字态。非有限数或 <= 0
 * 是防御分支（HTMLMediaElement.playbackRate 不接受这些值），按默认 1x 展示、走图标态。
 */
export function isDefaultPlaybackRate(rate: number): boolean {
  if (!Number.isFinite(rate) || rate <= 0) return true;
  return rate === DEFAULT_PLAYBACK_RATE;
}

/**
 * 控制条倍速按钮的可访问名（aria-label / title）：1x 图标态也要能读出当前倍速，
 * 不能只剩一个无标签图标。
 */
export function formatPlaybackRateLabel(
  copy: Pick<ArtVideoCopy, 'playSpeed'>,
  rate: number,
): string {
  return `${copy.playSpeed} ${formatPlaybackRate(rate)}`;
}

/**
 * 控制条倍速按钮在默认 1x 档显示的速表图标（内联 SVG，viewBox 0 0 1024 1024）。
 * 颜色走 currentColor 跟随控制条前景色（含 hover / 全屏态），不要写死白色。
 */
export const VIDEO_SPEED_ICON_VIEWBOX = '0 0 1024 1024';
export const VIDEO_SPEED_ICON_PATHS: readonly string[] = [
  'M823.466667 364.088889L786.488889 412.444444c32.711111 51.2 52.622222 112.355556 52.622222 176.355556s-18.488889 122.311111-49.777778 173.511111h-554.666666c-31.288889-49.777778-49.777778-109.511111-49.777778-173.511111 0-177.777778 139.377778-321.422222 318.577778-327.111111 71.111111-1.422222 137.955556 18.488889 192 56.888889l48.355555-35.555556c-69.688889-52.622222-159.288889-82.488889-254.577778-76.8-192 11.377778-348.444444 166.4-359.822222 358.4-5.688889 83.911111 17.066667 163.555556 58.311111 228.977778 9.955556 15.644444 28.444444 25.6 48.355556 25.6h554.666667c19.911111 0 36.977778-9.955556 48.355555-25.6 36.977778-59.733333 58.311111-129.422222 58.311111-204.8-1.422222-83.911111-28.444444-162.133333-73.955555-224.711111z',
  'M457.955556 567.466667c-22.755556 22.755556-22.755556 58.311111 0 81.066666 22.755556 22.755556 58.311111 22.755556 81.066666 0L782.222222 324.266667 457.955556 567.466667z',
];

/**
 * 控制条三个自定义图标的渲染尺寸（px）。三者虽然共用 1024 viewBox，但路径内容占比不同：
 * - 速表约 75% × 60%，按 24px 渲染视觉宽约 18px（~18×14.4）；
 * - 窗口全屏「进入」态（向外展开的对角箭头）约 98.2% × 99.4%，初版 18px 后用户目测
 *   仍偏大，要求缩小为当前的 0.85 倍，即 15.3px（视觉宽约 15px）；
 * - 窗口全屏「退出」态（向内收缩的四角箭头）约 82.9% × 82.9%，为与进入态视觉尺寸
 *   一致、切换不跳动，按同一视觉宽 15.3×0.982 反推：15.3×0.982 / 0.829 ≈ 18.1px。
 */
export const VIDEO_SPEED_ICON_SIZE_PX = 24;
export const VIDEO_WINDOW_FULLSCREEN_ENTER_ICON_SIZE_PX = 15.3;
export const VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_SIZE_PX = 18.1;

/** 创建 1x 档速表图标的内联 SVG（注入 document 便于在无 DOM 环境按真实节点结构单测）。 */
export function createVideoSpeedIcon(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', VIDEO_SPEED_ICON_VIEWBOX);
  svg.setAttribute('class', 'kepcup-art-speed-icon-svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of VIDEO_SPEED_ICON_PATHS) {
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'currentColor');
    svg.append(path);
  }
  return svg;
}

/**
 * 窗口全屏（fullscreenWeb）控制条按钮的两态图标：用户提供的内联 SVG
 * （viewBox 0 0 1024 1024）。fill 走 currentColor 跟随控制条前景色，不要写死白色。
 * ArtPlayer 在进入 / 退出两态各用一次图标：fullscreenWebOn 是未全屏时显示的
 * 「向外展开的对角箭头」，fullscreenWebOff 是全屏后显示的「向内收缩的四角箭头」。
 * 两态内容占比不同，分别配不同 class 与渲染尺寸（见上方尺寸常量），视觉尺寸一致。
 */
export const VIDEO_WINDOW_FULLSCREEN_ICON_VIEWBOX = '0 0 1024 1024';
export const VIDEO_WINDOW_FULLSCREEN_ICON_PATH =
  'M460.8 940.8h-320l262.4-262.4c12.8-12.8 12.8-38.4 0-51.2-12.8-19.2-38.4-19.2-57.6 0l-262.4 262.4v-345.6c0-19.2-19.2-38.4-38.4-38.4s-38.4 19.2-38.4 38.4v364.8c0 51.2 38.4 115.2 96 115.2h358.4c19.2 0 38.4-19.2 38.4-38.4 0-25.6-19.2-44.8-38.4-44.8zM940.8 6.4h-377.6c-19.2 0-38.4 19.2-38.4 38.4s19.2 38.4 38.4 38.4h320l-268.8 262.4c-12.8 12.8-12.8 38.4 0 57.6 19.2 12.8 44.8 12.8 57.6 0l262.4-262.4v320c0 19.2 19.2 38.4 38.4 38.4s38.4-19.2 38.4-38.4v-352c6.4-64-25.6-102.4-70.4-102.4z';
export const VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH =
  'M428.224 564.608l0.64 0.064 1.024 0.064 0.832 0.128 0.64 0.064a32.064 32.064 0 0 1 1.28 0.192l0.192 0.064a33.408 33.408 0 0 1 1.152 0.256l0.384 0.064a32 32 0 0 1 0.96 0.256l0.64 0.192 0.96 0.32 0.448 0.128 0.768 0.32a33.792 33.792 0 0 1 0.832 0.32l0.512 0.256 0.832 0.32 0.768 0.384 0.64 0.384 0.576 0.256 0.896 0.512 0.256 0.192a31.488 31.488 0 0 1 1.088 0.64l0.192 0.192 1.024 0.704 0.32 0.32 0.896 0.64 0.576 0.512 0.64 0.512a32.256 32.256 0 0 1 2.176 2.24l0.576 0.64 0.448 0.512 0.64 0.896 0.32 0.32a32 32 0 0 1 1.536 2.304l0.192 0.32 0.512 0.896 0.32 0.512 0.32 0.64 0.384 0.768 0.384 0.832c0 0.192 0.128 0.32 0.192 0.512a31.424 31.424 0 0 1 0.32 0.832l0.32 0.768 0.128 0.448 0.32 1.024 0.192 0.64 0.256 0.896v0.128l0.32 1.152 0.256 1.792 0.128 0.64 0.064 0.832 0.064 0.96 0.128 2.24v307.2a32 32 0 1 1-64 0v-229.952l-221.056 221.056a32 32 0 0 1-45.248-45.312L349.44 628.608H119.488a32 32 0 0 1 0-64H428.16z m169.088-477.888a32 32 0 0 1 32 32v229.952l221.056-221.056a32 32 0 0 1 45.248 45.248L674.56 393.92h229.952a32 32 0 0 1 0 64H595.84l-0.64-0.064-0.96-0.064-0.896-0.128-0.64-0.064a32.064 32.064 0 0 1-1.28-0.256h-0.192l-0.256-0.064-1.216-0.256h-0.064a32 32 0 0 1-0.96-0.32l-0.64-0.128a31.744 31.744 0 0 1-0.96-0.32l-0.448-0.192a28.352 28.352 0 0 1-1.6-0.64c-0.192 0-0.384-0.128-0.512-0.192l-0.832-0.384-0.704-0.32-0.768-0.384a36.096 36.096 0 0 1-1.408-0.832l-0.256-0.128a31.552 31.552 0 0 1-1.088-0.704l-0.192-0.128a31.872 31.872 0 0 1-1.024-0.768l-0.32-0.256a30.912 30.912 0 0 1-0.896-0.64l-0.512-0.512-0.64-0.512a32.256 32.256 0 0 1-2.24-2.304l-0.576-0.64-0.448-0.512a32 32 0 0 1-0.64-0.832l-0.32-0.384a31.552 31.552 0 0 1-2.56-3.968l-0.32-0.704-0.384-0.768-0.384-0.768c0-0.192-0.128-0.384-0.192-0.512a32.832 32.832 0 0 1-0.32-0.832l-0.32-0.832-0.128-0.448a30.08 30.08 0 0 1-0.32-0.96l-0.192-0.64-0.256-0.896-0.064-0.384a31.936 31.936 0 0 1-0.512-2.688l-0.128-0.64-0.064-0.832-0.064-0.96a32.32 32.32 0 0 1-0.128-2.24v-307.2a32 32 0 0 1 32-32z';

function windowFullscreenIconHtml(className: string, path: string): string {
  return `<svg class="kepcup-art-fullscreen-icon-svg ${className}" xmlns="http://www.w3.org/2000/svg" viewBox="${VIDEO_WINDOW_FULLSCREEN_ICON_VIEWBOX}" aria-hidden="true" focusable="false"><path d="${path}" fill="currentColor"></path></svg>`;
}

export const VIDEO_WINDOW_FULLSCREEN_ICON_HTML = windowFullscreenIconHtml(
  'kepcup-art-fullscreen-icon-enter',
  VIDEO_WINDOW_FULLSCREEN_ICON_PATH,
);
export const VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML = windowFullscreenIconHtml(
  'kepcup-art-fullscreen-icon-exit',
  VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH,
);

export const VIDEO_WINDOW_FULLSCREEN_ICONS = {
  fullscreenWebOn: VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
  fullscreenWebOff: VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
} satisfies Partial<NonNullable<Option['icons']>>;

/** 窗口全屏浮层 z-index 9999，视觉上压过媒体灯箱（z-50），Esc 仲裁优先级相应更高。 */
export const VIDEO_FULLSCREEN_ESCAPE_PRIORITY = ESCAPE_PRIORITY.lightbox + 10;

/** 倍速弹层压在同播放器的窗口全屏之上：一次 Esc 只关弹层，不连带退出全屏。 */
export const VIDEO_SPEED_MENU_ESCAPE_PRIORITY = VIDEO_FULLSCREEN_ESCAPE_PRIORITY + 10;

export const ART_VIDEO_BASE_OPTIONS = {
  autoplay: false,
  autoSize: false,
  autoMini: false,
  loop: false,
  flip: false,
  playbackRate: false,
  aspectRatio: false,
  screenshot: false,
  setting: false,
  hotkey: false,
  pip: false,
  mutex: false,
  backdrop: true,
  fullscreen: false,
  fullscreenWeb: true,
  icons: VIDEO_WINDOW_FULLSCREEN_ICONS,
  miniProgressBar: true,
  playsInline: true,
  moreVideoAttr: {
    playsInline: true,
    preload: 'metadata',
    defaultPlaybackRate: DEFAULT_PLAYBACK_RATE,
  },
} satisfies Partial<Option>;

export type ArtVideoLang = 'zh-cn' | 'en';

export interface ArtVideoCopy {
  playSpeed: string;
  rate: string;
  windowFullscreen: string;
  exitWindowFullscreen: string;
}

/** ArtPlayer 内部菜单文案（跟随应用语言切换）：中文 / 英文。 */
export const ART_VIDEO_COPY: Record<ArtVideoLang, ArtVideoCopy> = {
  'zh-cn': {
    playSpeed: '播放速度',
    rate: '倍速',
    windowFullscreen: '窗口全屏',
    exitWindowFullscreen: '退出窗口全屏',
  },
  en: {
    playSpeed: 'Play speed',
    rate: 'Speed',
    windowFullscreen: 'Window fullscreen',
    exitWindowFullscreen: 'Exit window fullscreen',
  },
};
