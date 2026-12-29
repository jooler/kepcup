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
    VIDEO_SPEED_MENU_ESCAPE_PRIORITY,
  } from './art-video-options';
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
    // 弹层挂在播放器容器内（同 ArtPlayer 自带设置面板的定位口径，避免被外层圆角裁掉），
    // 打开时注册 Esc 层级，优先级高于窗口全屏，Esc 只关弹层不退出全屏。
    const speedLabel = document.createElement('span');
    speedLabel.className = 'kepcup-art-speed-label';
    speedLabel.textContent = formatPlaybackRate(art.playbackRate);
    const speedMenu = document.createElement('div');
    speedMenu.className = 'kepcup-art-speed-menu';
    speedMenu.setAttribute('role', 'menu');
    speedMenu.setAttribute('aria-label', copy.playSpeed);
    speedMenu.setAttribute('aria-hidden', 'true');

    let speedOpen = false;
    let removeSpeedEscape: (() => void) | null = null;
    const speedItems: { rate: number; el: HTMLButtonElement }[] = [];

    const syncSpeedState = () => {
      const current = art.playbackRate;
      speedLabel.textContent = formatPlaybackRate(current);
      for (const { rate, el } of speedItems) {
        const active = Math.abs(rate - current) < 0.001;
        el.classList.toggle('is-active', active);
        el.setAttribute('aria-checked', active ? 'true' : 'false');
      }
    };

    let speedControl: HTMLElement | undefined;
    const onDocPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (speedMenu.contains(target) || speedControl?.contains(target)) return;
      setSpeedOpen(false);
    };

    const setSpeedOpen = (open: boolean) => {
      if (speedOpen === open) return;
      speedOpen = open;
      speedMenu.classList.toggle('is-open', open);
      speedMenu.setAttribute('aria-hidden', open ? 'false' : 'true');
      speedControl?.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        syncSpeedState();
        document.addEventListener('pointerdown', onDocPointerDown, true);
        if (removeSpeedEscape === null) {
          removeSpeedEscape = registerEscapeLayer({
            priority: VIDEO_SPEED_MENU_ESCAPE_PRIORITY,
            onEscape: () => {
              if (!speedOpen) return false;
              setSpeedOpen(false);
              return true;
            },
          });
        }
      } else {
        document.removeEventListener('pointerdown', onDocPointerDown, true);
        if (removeSpeedEscape !== null) {
          removeSpeedEscape();
          removeSpeedEscape = null;
        }
      }
    };

    for (const rate of VIDEO_PLAYBACK_RATES) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'kepcup-art-speed-item';
      item.setAttribute('role', 'menuitemradio');
      item.dataset.rate = String(rate);
      const text = document.createElement('span');
      text.textContent = formatPlaybackRate(rate);
      const check = document.createElement('span');
      check.className = 'kepcup-art-speed-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';
      item.append(text, check);
      item.addEventListener('click', () => {
        art.playbackRate = rate;
        syncSpeedState();
        setSpeedOpen(false);
      });
      speedItems.push({ rate, el: item });
      speedMenu.append(item);
    }
    art.template.$player.append(speedMenu);
    speedControl = art.controls.add({
      name: 'playbackRate',
      position: 'right',
      index: 55,
      tooltip: copy.playSpeed,
      style: { minWidth: 'auto', padding: '0 8px' },
      html: speedLabel,
      click: () => setSpeedOpen(!speedOpen),
      mounted: (element) => {
        element.setAttribute('role', 'button');
        element.setAttribute('aria-haspopup', 'menu');
        element.setAttribute('aria-expanded', 'false');
        element.setAttribute('aria-label', copy.playSpeed);
      },
    });
    syncSpeedState();
    art.on('video:ratechange', syncSpeedState);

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
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      if (removeSpeedEscape !== null) {
        removeSpeedEscape();
        removeSpeedEscape = null;
      }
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
