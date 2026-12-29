import type { Option } from 'artplayer';
import { ESCAPE_PRIORITY } from '../shell/escape-layers';

/**
 * ArtPlayer 播放器公共配置（纯数据，供 ArtVideoPlayer 与定向单测共用）：
 * - 默认暂停态（autoplay: false）、点击即播放；
 * - 去掉画中画（pip）与浏览器原生全屏（fullscreen），改由 ArtPlayer 自带的
 *   窗口全屏（fullscreenWeb：fixed inset 0 铺满窗口）承担放大查看；
 * - 打开 ArtPlayer 自带倍速选择菜单（playbackRate + setting 齿轮入口，
 *   档位读取静态 PLAYBACK_RATE）。
 */
export const VIDEO_PLAYBACK_RATES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** 窗口全屏浮层 z-index 9999，视觉上压过媒体灯箱（z-50），Esc 仲裁优先级相应更高。 */
export const VIDEO_FULLSCREEN_ESCAPE_PRIORITY = ESCAPE_PRIORITY.lightbox + 10;

export const ART_VIDEO_BASE_OPTIONS = {
  autoplay: false,
  autoSize: false,
  autoMini: false,
  loop: false,
  flip: false,
  playbackRate: true,
  aspectRatio: false,
  screenshot: false,
  setting: true,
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
  speedNormal: string;
  windowFullscreen: string;
  exitWindowFullscreen: string;
}

/** ArtPlayer 内部菜单文案（跟随应用语言切换）：中文 / 英文。 */
export const ART_VIDEO_COPY: Record<ArtVideoLang, ArtVideoCopy> = {
  'zh-cn': {
    playSpeed: '播放速度',
    speedNormal: '正常',
    windowFullscreen: '窗口全屏',
    exitWindowFullscreen: '退出窗口全屏',
  },
  en: {
    playSpeed: 'Play speed',
    speedNormal: 'Normal',
    windowFullscreen: 'Window fullscreen',
    exitWindowFullscreen: 'Exit window fullscreen',
  },
};
