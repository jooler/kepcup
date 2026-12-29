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

/** 是否为默认 1x 档（按展示文案判定：1x 与兜底非法值都走图标态）。 */
export function isDefaultPlaybackRate(rate: number): boolean {
  return formatPlaybackRate(rate) === `${DEFAULT_PLAYBACK_RATE}x`;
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
 * 窗口全屏（fullscreenWeb）控制条按钮图标：用户提供的对角箭头内联 SVG
 * （viewBox 0 0 1024 1024）。fill 走 currentColor 跟随控制条前景色，不要写死白色。
 * ArtPlayer 内置控制项在进入 / 退出两态各用一个图标（fullscreenWebOn /
 * fullscreenWebOff），这里统一替换为同一图标；点击切换全屏与 tooltip 文案不变。
 */
export const VIDEO_WINDOW_FULLSCREEN_ICON_VIEWBOX = '0 0 1024 1024';
export const VIDEO_WINDOW_FULLSCREEN_ICON_PATH =
  'M460.8 940.8h-320l262.4-262.4c12.8-12.8 12.8-38.4 0-51.2-12.8-19.2-38.4-19.2-57.6 0l-262.4 262.4v-345.6c0-19.2-19.2-38.4-38.4-38.4s-38.4 19.2-38.4 38.4v364.8c0 51.2 38.4 115.2 96 115.2h358.4c19.2 0 38.4-19.2 38.4-38.4 0-25.6-19.2-44.8-38.4-44.8zM940.8 6.4h-377.6c-19.2 0-38.4 19.2-38.4 38.4s19.2 38.4 38.4 38.4h320l-268.8 262.4c-12.8 12.8-12.8 38.4 0 57.6 19.2 12.8 44.8 12.8 57.6 0l262.4-262.4v320c0 19.2 19.2 38.4 38.4 38.4s38.4-19.2 38.4-38.4v-352c6.4-64-25.6-102.4-70.4-102.4z';

export const VIDEO_WINDOW_FULLSCREEN_ICON_HTML = `<svg class="kepcup-art-fullscreen-icon-svg" xmlns="http://www.w3.org/2000/svg" viewBox="${VIDEO_WINDOW_FULLSCREEN_ICON_VIEWBOX}" aria-hidden="true" focusable="false"><path d="${VIDEO_WINDOW_FULLSCREEN_ICON_PATH}" fill="currentColor"></path></svg>`;

export const VIDEO_WINDOW_FULLSCREEN_ICONS = {
  fullscreenWebOn: VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
  fullscreenWebOff: VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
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
