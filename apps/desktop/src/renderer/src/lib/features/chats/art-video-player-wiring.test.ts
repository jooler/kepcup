import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ESCAPE_PRIORITY } from '../shell/escape-layers';
import { shouldAutoLoadAttachment } from './attachment-autoload';
import {
  ART_VIDEO_BASE_OPTIONS,
  ART_VIDEO_COPY,
  DEFAULT_PLAYBACK_RATE,
  formatPlaybackRate,
  isDefaultPlaybackRate,
  VIDEO_FULLSCREEN_ESCAPE_PRIORITY,
  VIDEO_PLAYBACK_RATES,
  VIDEO_SPEED_ICON_PATHS,
  VIDEO_SPEED_ICON_VIEWBOX,
  VIDEO_SPEED_MENU_ESCAPE_PRIORITY,
  VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
  VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH,
  VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
  VIDEO_WINDOW_FULLSCREEN_ICON_PATH,
  VIDEO_WINDOW_FULLSCREEN_ICON_VIEWBOX,
  VIDEO_WINDOW_FULLSCREEN_ICONS,
} from './art-video-options';

/**
 * 对话内联视频接线：MessageAttachments 与 ConnectAttachment 的视频分支都改走
 * ArtVideoPlayer（ArtPlayer 封装），默认即展示播放器（挂载自动解析地址、暂停态
 * 点击播放），不再先显示占位按钮；右上角放大按钮已移除；原有错误/过期/重试链路保留。
 */
describe('ArtVideoPlayer 接线', () => {
  const player = readFileSync(new URL('./ArtVideoPlayer.svelte', import.meta.url), 'utf8');
  const messageAttachments = readFileSync(
    new URL('./MessageAttachments.svelte', import.meta.url),
    'utf8',
  );
  const connectAttachment = readFileSync(
    new URL('../connect-im/ConnectAttachment.svelte', import.meta.url),
    'utf8',
  );

  it('ArtVideoPlayer 封装 ArtPlayer：卸载/换源 destroy，按原始尺寸 + 容器宽度计算', () => {
    expect(player).toContain("import Artplayer from 'artplayer'");
    expect(player).toContain('new Artplayer(');
    expect(player).toContain('art.destroy()');
    expect(player).toContain('ResizeObserver');
    expect(player).toContain('fitVideoBox(');
    expect(player).toContain("art.on('video:loadedmetadata'");
    expect(player).toContain("art.on('video:error'");
    expect(player).toContain('max-width="100%"');
  });

  it('控制项：去掉画中画与原生全屏，启用窗口全屏与控制条直达倍速按钮，并接入 Esc 层级', () => {
    expect(ART_VIDEO_BASE_OPTIONS.pip).toBe(false);
    expect(ART_VIDEO_BASE_OPTIONS.fullscreen).toBe(false);
    expect(ART_VIDEO_BASE_OPTIONS.fullscreenWeb).toBe(true);
    expect(ART_VIDEO_BASE_OPTIONS.playbackRate).toBe(false);
    expect(ART_VIDEO_BASE_OPTIONS.setting).toBe(false);
    expect(ART_VIDEO_BASE_OPTIONS.autoplay).toBe(false);
    expect(ART_VIDEO_BASE_OPTIONS.moreVideoAttr.defaultPlaybackRate).toBe(DEFAULT_PLAYBACK_RATE);
    expect([...VIDEO_PLAYBACK_RATES]).toEqual([0.5, 0.75, 1, 1.25, 1.5, 2]);
    expect(formatPlaybackRate(0.5)).toBe('0.5x');
    expect(formatPlaybackRate(0.75)).toBe('0.75x');
    expect(formatPlaybackRate(1)).toBe('1x');
    expect(formatPlaybackRate(1.25)).toBe('1.25x');
    expect(formatPlaybackRate(2)).toBe('2x');
    expect(VIDEO_FULLSCREEN_ESCAPE_PRIORITY).toBeGreaterThan(ESCAPE_PRIORITY.lightbox);
    expect(VIDEO_SPEED_MENU_ESCAPE_PRIORITY).toBeGreaterThan(VIDEO_FULLSCREEN_ESCAPE_PRIORITY);
    expect(player).toContain('...ART_VIDEO_BASE_OPTIONS');
    expect(player).toContain('Artplayer.PLAYBACK_RATE = [...VIDEO_PLAYBACK_RATES]');
    expect(player).toContain('Artplayer.DBCLICK_FULLSCREEN = false');
    expect(player).not.toContain('pip: true');
    expect(player).not.toContain('fullscreen: true');
    expect(player).not.toContain('fullscreenWeb: false');
    expect(player).toContain('art.controls.add(');
    expect(player).toContain("name: 'playbackRate'");
    expect(player).toContain("from './art-video-speed-menu'");
    expect(player).toContain('new VideoSpeedMenuController(');
    expect(player).toContain('content: speedContent.classList');
    expect(player).toContain('speedController.attachControl(element)');
    expect(player).toContain('click: () => speedController.toggle()');
    expect(player).toContain('getRate: () => art.playbackRate');
    expect(player).toContain('art.playbackRate = rate');
    expect(player).toContain('kepcup-art-speed-menu');
    // 1x 图标态：控制条按钮在默认倍速时显示速表图标（内联 SVG，currentColor）
    // 而不显示 1x 文字；菜单条目仍为文字倍速（text.textContent = formatPlaybackRate(rate)）。
    expect(isDefaultPlaybackRate(1)).toBe(true);
    expect(isDefaultPlaybackRate(1.25)).toBe(false);
    expect(isDefaultPlaybackRate(1.004)).toBe(false);
    expect(VIDEO_SPEED_ICON_VIEWBOX).toBe('0 0 1024 1024');
    expect(VIDEO_SPEED_ICON_PATHS).toHaveLength(2);
    expect(VIDEO_SPEED_ICON_PATHS.every((d) => d.startsWith('M'))).toBe(true);
    expect(player).toContain('createVideoSpeedIcon');
    expect(player).toContain('createVideoSpeedIcon(document)');
    expect(player).toContain('html: speedContent');
    expect(player).toContain('kepcup-art-speed-content');
    expect(player).toContain('is-default-rate');
    expect(player).toContain('width: 34px');
    expect(player).toContain('fill: currentColor');
    expect(player).not.toContain('@lucide/svelte');
    expect(player).not.toContain('#ffffff');
    expect(player).toContain('text.textContent = formatPlaybackRate(rate)');
    expect(player).toContain("art.on('video:ratechange', () => speedController.sync())");
    expect(player).toContain('registerEscape: registerEscapeLayer');
    expect(player).toContain('speedController.destroy()');
    expect(player).not.toContain('setting.toggle');
    // 行为（开合 / 键盘焦点 / 外部点击 / 指针移出 / Esc 优先级 / 销毁清理）见
    // art-video-speed-menu.test.ts，直接驱动 VideoSpeedMenuController。
    // 窗口全屏按钮图标：进入态用向外展开的对角箭头 SVG，退出态用向内收缩的四角箭头 SVG；
    // fill 走 currentColor，不写死 #ffffff，也不保留 width/height/t/p-id 等冗余属性。
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_VIEWBOX).toBe('0 0 1024 1024');
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_PATH.startsWith('M460.8 940.8')).toBe(true);
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_PATH).toContain('M940.8 6.4');
    expect(VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH.startsWith('M428.224 564.608')).toBe(true);
    expect(VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH).not.toBe(VIDEO_WINDOW_FULLSCREEN_ICON_PATH);
    for (const html of [
      VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
      VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
    ]) {
      expect(html).toContain('kepcup-art-fullscreen-icon-svg');
      expect(html).toContain('viewBox="0 0 1024 1024"');
      expect(html).toContain('fill="currentColor"');
      expect(html).not.toContain('#ffffff');
      expect(html).not.toContain('width="200"');
      expect(html).not.toContain('p-id');
      expect(html).not.toContain('class="icon"');
    }
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_HTML).toContain('kepcup-art-fullscreen-icon-enter');
    expect(VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML).toContain('kepcup-art-fullscreen-icon-exit');
    expect(ART_VIDEO_BASE_OPTIONS.icons).toEqual({
      fullscreenWebOn: VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
      fullscreenWebOff: VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
    });
    expect(VIDEO_WINDOW_FULLSCREEN_ICONS.fullscreenWebOn).toBe(VIDEO_WINDOW_FULLSCREEN_ICON_HTML);
    expect(VIDEO_WINDOW_FULLSCREEN_ICONS.fullscreenWebOff).toBe(
      VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
    );
    expect(player).toContain('.kepcup-art-fullscreen-icon-svg');
    expect(player).toContain('.kepcup-art-fullscreen-icon-enter');
    expect(player).toContain('.kepcup-art-fullscreen-icon-exit');
    expect(player).toContain('fill: currentColor');
    expect(player).toContain("art.on('fullscreenWeb'");
    expect(player).toContain('registerEscapeLayer');
    expect(player).toContain('art.fullscreenWeb = false');
    expect(player).toContain('app-no-drag');
    expect(player).toContain('data-window-overlay');
    expect(player).toContain('ART_VIDEO_COPY[lang]');
    expect(player).toContain("i18n.locale === 'en-US'");
    expect(ART_VIDEO_COPY['zh-cn']).toEqual({
      playSpeed: '播放速度',
      rate: '倍速',
      windowFullscreen: '窗口全屏',
      exitWindowFullscreen: '退出窗口全屏',
    });
    expect(ART_VIDEO_COPY.en).toEqual({
      playSpeed: 'Play speed',
      rate: 'Speed',
      windowFullscreen: 'Window fullscreen',
      exitWindowFullscreen: 'Exit window fullscreen',
    });
  });

  it('MessageAttachments 视频默认自动进入 ArtVideoPlayer，移除占位卡与右上角放大按钮', () => {
    expect(messageAttachments).toContain("import ArtVideoPlayer from './ArtVideoPlayer.svelte'");
    expect(messageAttachments).toContain('<ArtVideoPlayer src={state.url} />');
    expect(messageAttachments).not.toContain('<video');
    expect(messageAttachments).not.toContain('max-h-64 max-w-80');
    expect(messageAttachments).toContain('data-testid="attachment-video"');
    expect(messageAttachments).toContain('shouldAutoLoadAttachment(');
    expect(messageAttachments).not.toContain('attachment-video-expand');
    expect(messageAttachments).not.toContain('attachment-video-placeholder');
    expect(messageAttachments).toContain('data-testid="attachment-video-loading"');
  });

  it('附件自动加载规则：图片与视频挂载即加载，音频 / 文件保持手动', () => {
    expect(shouldAutoLoadAttachment('image')).toBe(true);
    expect(shouldAutoLoadAttachment('video')).toBe(true);
    expect(shouldAutoLoadAttachment('audio')).toBe(false);
    expect(shouldAutoLoadAttachment('file')).toBe(false);
  });

  it('ConnectAttachment 视频默认自动解析并展示播放器（不自动起播），保留错误/过期/重试链路', () => {
    expect(connectAttachment).toContain('ArtVideoPlayer');
    expect(connectAttachment).toContain('resolveConnectVideoStage');
    expect(connectAttachment).toContain('src={videoSrc}');
    expect(connectAttachment).not.toContain('<video');
    expect(connectAttachment).not.toContain('max-h-72 max-w-72');
    expect(connectAttachment).not.toContain('data-testid="connect-im-video-play"');
    expect(connectAttachment).not.toMatch(/\bautoplay\b/);
    expect(connectAttachment).toContain('void startPlayback();');
    expect(connectAttachment).toContain('onDestroy');
    expect(connectAttachment).toContain('data-testid="connect-im-video-player"');
    expect(connectAttachment).toContain('data-testid="connect-im-video-attachment"');
    expect(connectAttachment).toContain('data-testid="connect-im-video-loading"');
    expect(connectAttachment).toContain('data-testid="connect-im-video-expired"');
    expect(connectAttachment).toContain('data-testid="connect-im-video-expired-hint"');
    expect(connectAttachment).toContain('data-testid="connect-im-attachment-error"');
    expect(connectAttachment).toContain('data-testid="connect-im-attachment-retry"');
    expect(connectAttachment).toContain('connectIm.videoExpired');
    expect(connectAttachment).toContain('connectIm.videoPlayFailed');
  });
});
