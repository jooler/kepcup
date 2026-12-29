<script lang="ts">
  import Artplayer from 'artplayer';
  import { untrack } from 'svelte';
  import { i18n } from '$lib/i18n';
  import { registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import {
    ART_VIDEO_BASE_OPTIONS,
    ART_VIDEO_COPY,
    type ArtVideoLang,
    formatPlaybackRate,
    VIDEO_FULLSCREEN_ESCAPE_PRIORITY,
    VIDEO_PLAYBACK_RATES,
    VIDEO_SPEED_ICON_PATHS,
    VIDEO_SPEED_ICON_VIEWBOX,
  } from './art-video-options';
  import { VideoSpeedMenuController, type SpeedMenuItemHandle } from './art-video-speed-menu';
  import {
    FALLBACK_VIDEO_ASPECT_RATIO,
    FALLBACK_VIDEO_WIDTH,
    fitVideoBox,
    isPositiveVideoSize,
    videoAspectRatio,
  } from './art-video-size';

  /**
   * 对话内联视频播放器（ArtPlayer 封装）。
   *
   * 容器尺寸规则：宽度 = min(原始视频宽度, 消息容器可用宽度)，高度按原始宽高比
   * 等比计算（见 art-video-size.ts）。外层 frame 用「首选宽度 = 原始宽度」+
   * max-width: 100% 让消息气泡的收缩布局自然把宽度钳到消息容器可用宽度，再由
   * ResizeObserver 读取实际宽度，按同一规则算出播放器容器的像素宽高；元数据
   * 就绪前用 16:9（或调用方传入的初始尺寸）占位，避免加载时跳动。
   *
   * 地址原样交给 ArtPlayer（原生 video 加载）：kepcup-chat: 协议与 blob: 都由
   * 渲染层 CSP 的 media-src 放行，不放宽 CSP、不改用裸预签名 URL。
   */
  let {
    src,
    poster,
    autoplay = false,
    initialWidth,
    initialHeight,
    onError,
  }: {
    src: string;
    poster?: string;
    autoplay?: boolean;
    /** 调用方已知的原始视频尺寸（可选；元数据就绪前即可按原始比例占位）。 */
    initialWidth?: number;
    initialHeight?: number;
    /** 播放失败（video:error / error）时通知宿主（宿主据此展示错误态与重试）。 */
    onError?: () => void;
  } = $props();

  let rootEl = $state<HTMLDivElement | null>(null);
  let hostEl = $state<HTMLDivElement | null>(null);
  let rootWidth = $state(0);
  let natural = $state<{ width: number; height: number } | null>(null);

  // 倍速档位与「双击不触发浏览器原生全屏」是 ArtPlayer 的全局静态配置：
  // 本项目只提供窗口全屏（fullscreenWeb），不保留原生全屏能力。
  Artplayer.PLAYBACK_RATE = [...VIDEO_PLAYBACK_RATES];
  Artplayer.DBCLICK_FULLSCREEN = false;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  // 1x 档速表图标：内联 SVG，fill 走 currentColor 跟随控制条前景色。
  const createSpeedIcon = (): SVGSVGElement => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', VIDEO_SPEED_ICON_VIEWBOX);
    svg.setAttribute('class', 'kepcup-art-speed-icon-svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const d of VIDEO_SPEED_ICON_PATHS) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'currentColor');
      svg.append(path);
    }
    return svg;
  };

  const dimensions = $derived.by(() => {
    if (natural !== null) return natural;
    if (
      initialWidth !== undefined &&
      initialHeight !== undefined &&
      isPositiveVideoSize(initialWidth, initialHeight)
    ) {
      return { width: initialWidth, height: initialHeight };
    }
    return null;
  });

  const preferredWidth = $derived(dimensions?.width ?? FALLBACK_VIDEO_WIDTH);
  const aspectRatio = $derived(
    dimensions !== null
      ? videoAspectRatio(dimensions.width, dimensions.height)
      : FALLBACK_VIDEO_ASPECT_RATIO,
  );

  const box = $derived.by(() => {
    const dims = dimensions;
    if (dims === null) return null;
    const available = rootWidth > 0 ? rootWidth : dims.width;
    return fitVideoBox(dims.width, dims.height, available);
  });

  // 观察外层 frame 的实际宽度（已受 max-width: 100% / 消息容器宽度约束）：
  // 窗口或消息容器宽度变化时重新按同一规则计算播放器容器尺寸。
  $effect(() => {
    const el = rootEl;
    if (el === null) return;
    const apply = (width: number) => {
      if (width > 0) rootWidth = Math.floor(width);
    };
    apply(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) apply(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  // 创建 / 销毁 ArtPlayer 实例：单实例绑定当前 src；src 变化或卸载时 destroy，
  // 不留定时器 / 事件监听；同一 src 不重复创建（依赖仅在 src / 容器 / 语言变化时重跑）。
  $effect(() => {
    const host = hostEl;
    const source = src;
    if (host === null || source === '') return;
    const lang: ArtVideoLang = i18n.locale === 'en-US' ? 'en' : 'zh-cn';
    const autoPlay = untrack(() => autoplay);
    const posterUrl = untrack(() => poster);
    const errorCallback = untrack(() => onError);

    natural = null;
    let disposed = false;
    let failed = false;
    const copy = ART_VIDEO_COPY[lang];
    const translations = {
      Rate: copy.rate,
      'Web Fullscreen': copy.windowFullscreen,
      'Exit Web Fullscreen': copy.exitWindowFullscreen,
    };
    const art = new Artplayer({
      container: host,
      url: source,
      poster: posterUrl ?? '',
      lang,
      i18n: { 'zh-cn': translations, en: translations },
      ...ART_VIDEO_BASE_OPTIONS,
      autoplay: autoPlay,
      volume: 0.8,
      theme: '#3b82f6',
    });

    // 控制条直达倍速按钮：点击弹出常用档位列表（不再走设置二级菜单）。
    // 弹层挂在播放器容器内（同 ArtPlayer 自带设置面板的定位口径，避免被外层圆角
    // 裁掉）；开合、键盘操作（tabindex + Enter/Space、方向键/Home/End）、点击外部 /
    // 指针移出播放器关闭、Esc 只关弹层不退出全屏与销毁清理统一由
    // VideoSpeedMenuController 负责。
    // 按钮内容：默认 1x 档只显示速度图标（is-default-rate 由控制器切换），非 1x
    // 档位显示当前倍速文字；菜单内条目始终是文字倍速（1x / 1.25x …）。
    const speedContent = document.createElement('span');
    speedContent.className = 'kepcup-art-speed-content';
    const speedIconHost = document.createElement('span');
    speedIconHost.className = 'kepcup-art-speed-icon';
    speedIconHost.setAttribute('aria-hidden', 'true');
    speedIconHost.append(createSpeedIcon());
    const speedLabel = document.createElement('span');
    speedLabel.className = 'kepcup-art-speed-label';
    speedContent.append(speedIconHost, speedLabel);
    const speedMenu = document.createElement('div');
    speedMenu.className = 'kepcup-art-speed-menu';
    const speedItems: SpeedMenuItemHandle[] = [];
    for (const rate of VIDEO_PLAYBACK_RATES) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'kepcup-art-speed-item';
      item.dataset.rate = String(rate);
      const text = document.createElement('span');
      text.textContent = formatPlaybackRate(rate);
      const check = document.createElement('span');
      check.className = 'kepcup-art-speed-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';
      item.append(text, check);
      speedMenu.append(item);
      speedItems.push({ rate, el: item });
    }
    art.template.$player.append(speedMenu);
    const speedController = new VideoSpeedMenuController({
      menu: speedMenu,
      label: speedLabel,
      content: speedContent.classList,
      items: speedItems,
      player: art.template.$player,
      doc: document,
      getRate: () => art.playbackRate,
      setRate: (rate) => {
        art.playbackRate = rate;
      },
      registerEscape: registerEscapeLayer,
      copy,
    });
    speedController.sync();
    art.controls.add({
      name: 'playbackRate',
      position: 'right',
      index: 55,
      tooltip: copy.playSpeed,
      style: { minWidth: 'auto', padding: '0 8px' },
      html: speedContent,
      click: () => speedController.toggle(),
      mounted: (element) => {
        speedController.attachControl(element);
      },
    });
    art.on('video:ratechange', () => speedController.sync());

    // 窗口全屏（fullscreenWeb）铺满窗口时接入全局 Esc 层级：优先级高于媒体灯箱，
    // 一次 Esc 只退出窗口全屏，不连带关闭下层浮层；退出时自动注销。
    // 同步 app-no-drag / data-window-overlay，与媒体灯箱同口径处理窗口拖拽带。
    let removeFullscreenEscape: (() => void) | null = null;
    const syncFullscreenLayer = (active: boolean) => {
      const playerEl = art.template.$player;
      playerEl.classList.toggle('app-no-drag', active);
      if (active) playerEl.setAttribute('data-window-overlay', '');
      else playerEl.removeAttribute('data-window-overlay');
      if (active && removeFullscreenEscape === null) {
        removeFullscreenEscape = registerEscapeLayer({
          priority: VIDEO_FULLSCREEN_ESCAPE_PRIORITY,
          onEscape: () => {
            if (disposed || !art.fullscreenWeb) return false;
            art.fullscreenWeb = false;
            return true;
          },
        });
      } else if (!active && removeFullscreenEscape !== null) {
        removeFullscreenEscape();
        removeFullscreenEscape = null;
      }
    };
    art.on('fullscreenWeb', syncFullscreenLayer);

    const readNaturalSize = () => {
      if (disposed) return;
      const { videoWidth, videoHeight } = art.video;
      if (isPositiveVideoSize(videoWidth, videoHeight)) {
        natural = { width: videoWidth, height: videoHeight };
      }
    };
    art.on('video:loadedmetadata', readNaturalSize);
    art.on('video:loadeddata', readNaturalSize);
    if (art.video.readyState >= 1) readNaturalSize();

    const handleError = () => {
      if (disposed || failed) return;
      failed = true;
      errorCallback?.();
    };
    art.on('video:error', handleError);
    art.on('error', handleError);

    return () => {
      disposed = true;
      speedController.destroy();
      speedMenu.remove();
      syncFullscreenLayer(false);
      try {
        art.destroy();
      } catch {
        // 卸载过程中元素已被移除时忽略销毁异常
      }
    };
  });
</script>

<div
  bind:this={rootEl}
  class="art-video-frame max-w-full overflow-hidden rounded-xl bg-black ring-1 ring-border/60"
  style:width="{preferredWidth}px"
  style:max-width="100%"
>
  <div
    bind:this={hostEl}
    class="art-video-host block"
    style:width={box !== null ? `${box.width}px` : '100%'}
    style:height={box !== null ? `${box.height}px` : undefined}
    style:aspect-ratio={box !== null ? undefined : `${aspectRatio}`}
  ></div>
</div>

<style>
  :global(.kepcup-art-speed-content) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    /* 固定内容宽度，1x 图标态与非 1x 文字态切换时按钮宽度不抖。 */
    min-width: 34px;
    height: 100%;
  }

  :global(.kepcup-art-speed-icon) {
    display: none;
    align-items: center;
    justify-content: center;
  }

  :global(.kepcup-art-speed-content.is-default-rate .kepcup-art-speed-icon) {
    display: inline-flex;
  }

  :global(.kepcup-art-speed-content.is-default-rate .kepcup-art-speed-label) {
    display: none;
  }

  /* 两个类选择器压过 ArtPlayer 自带的 `.art-video-player svg { fill: var(--art-font-color) }`，
     让图标跟随控制条当前前景色（currentColor）。 */
  :global(.kepcup-art-speed-icon .kepcup-art-speed-icon-svg) {
    display: block;
    width: 20px;
    height: 20px;
    fill: currentColor;
  }

  /* 窗口全屏控制条图标（ArtPlayer icons 覆盖后的内联 SVG）：与 1x 倍速图标同口径，
     fill 走 currentColor 跟随控制条前景色；两个类选择器压过 ArtPlayer 自带的
     `.art-video-player svg { fill: var(--art-font-color) }`。 */
  :global(.art-icon .kepcup-art-fullscreen-icon-svg) {
    display: block;
    width: 20px;
    height: 20px;
    fill: currentColor;
  }

  :global(.kepcup-art-speed-label) {
    font-size: 13px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  :global(.kepcup-art-speed-menu) {
    position: absolute;
    right: var(--art-padding, 10px);
    bottom: calc(var(--art-control-height, 46px) + 4px);
    z-index: 90;
    display: none;
    flex-direction: column;
    min-width: 88px;
    max-height: calc(100% - var(--art-control-height, 46px) - 10px);
    overflow-y: auto;
    padding: 4px 0;
    border-radius: var(--art-border-radius, 6px);
    background-color: rgba(0, 0, 0, 0.86);
    color: #fff;
    font-size: 12px;
    line-height: 1.4;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
  }

  :global(.kepcup-art-speed-menu.is-open) {
    display: flex;
  }

  :global(.kepcup-art-speed-item) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
    padding: 5px 12px;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
  }

  :global(.kepcup-art-speed-item:hover) {
    background-color: rgba(255, 255, 255, 0.12);
  }

  :global(.kepcup-art-speed-item.is-active) {
    color: #3b82f6;
  }

  :global(.kepcup-art-speed-check) {
    visibility: hidden;
  }

  :global(.kepcup-art-speed-item.is-active .kepcup-art-speed-check) {
    visibility: visible;
  }
</style>
