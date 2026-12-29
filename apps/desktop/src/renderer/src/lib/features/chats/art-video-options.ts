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
  miniProgressBar: true,
  playsInline: true,
  moreVideoAttr: { playsInline: true, preload: 'metadata', defaultPlaybackRate: 1 },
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
