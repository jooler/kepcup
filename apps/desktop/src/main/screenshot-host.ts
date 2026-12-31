import { writeFile as writeFileToDisk } from 'node:fs/promises';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeImage,
  screen,
  systemPreferences,
  type DesktopCapturerSource,
  type Display,
  type NativeImage,
} from 'electron';
import { DEVTOOLS_ENABLED } from './devtools';
import {
  buildScreenshotOverlayTarget,
  capturePhysicalSize,
  computePinWindowBounds,
  isMainWindowWebContentsId,
  parseScreenshotOverlayDone,
  parseScreenshotPngPayload,
  pickDisplaySource,
  pngDataUrlToBytes,
  SCREENSHOT_CHANNEL_CAPTURE,
  SCREENSHOT_CHANNEL_OVERLAY_BEGIN,
  SCREENSHOT_CHANNEL_OVERLAY_DONE,
  SCREENSHOT_CHANNEL_OVERLAY_END,
  SCREENSHOT_CHANNEL_OVERLAY_INIT,
  SCREENSHOT_CHANNEL_OVERLAY_PIN,
  SCREENSHOT_CHANNEL_OVERLAY_READY,
  SCREENSHOT_CHANNEL_OVERLAY_SAVE,
  SCREENSHOT_CHANNEL_OVERLAY_WINDOWS,
  SCREENSHOT_CHANNEL_PIN_CLOSE,
  SCREENSHOT_CHANNEL_PIN_INIT,
  SCREENSHOT_CHANNEL_PIN_READY,
  SCREENSHOT_MAX_PINS,
  SCREENSHOT_PIN_SHOW_FALLBACK_MS,
  SCREENSHOT_SESSION_TIMEOUT_MS,
  screenshotCanceledResult,
  screenshotDefaultFileName,
  screenshotErrorResult,
  type ScreenshotCaptureResult,
  type ScreenshotOverlaySessionConfig,
  type ScreenshotPinConfig,
  type ScreenshotPinResult,
  type ScreenshotPngPayload,
  type ScreenshotSaveResult,
  type ScreenshotWindowCandidate,
} from './screenshot-capture';
import {
  BITMAP_FORMAT_SAMPLE_PNG_BASE64,
  detectBitmapPixelFormat,
  encodeBitmapToPngDataUrl,
  MAX_ENCODE_PIXELS,
  type ScreenshotBitmapPixelFormat,
} from './screenshot-encode';
import {
  createScreenshotWindowEnumerator,
  type ScreenshotWindowEnumerator,
} from './screenshot-windows';

/**
 * Composer 截图（`+ → 截图`）的主进程装配：
 * - `prewarm()`：应用启动且主窗口就绪后空闲时预热——抓屏子系统初始化、窗口枚举
 *   预热、按显示器预创建隐藏的 overlay 窗口（渲染入口只加载一次并常驻复用）；
 * - `capture()`：抓每块屏幕 → 把截图推给已预热的 overlay 窗口（begin）→ overlay
 *   首帧就绪（ready）后显示，避免现建窗口 + 加载渲染入口的延迟；
 * - overlay 支持悬停应用窗口选区、8 个控制点、标注工具栏；保存 / 钉图经 IPC 回
 *   主进程（原生保存对话框 / 置顶钉图窗口），确认结果仍走 `screenshot-overlay:done`；
 * - 并发：同一时间只允许一次截图（重复调用返回 `busy`）；预热失败自动降级为
 *   按需创建窗口（`#tryEnsureOverlay`）。
 *
 * 安全约束不放松：`screenshot:capture` 只接受主窗口来源；overlay 禁止导航 / 新
 * 窗口；overlay 回传的选区、保存 / 钉图载荷都在主进程重新校验（PNG 头、尺寸、
 * 截屏边界）；钉图 / 保存只接受当前活跃 overlay 窗口的调用。
 */
export interface ScreenshotHostOptions {
  preloadPath: string;
  rendererIndexPath: string;
  devRendererUrl?: string;
  isPackaged: boolean;
  getParentWindow: () => BrowserWindow | null;
  /** 单次截图会话超时（默认 SCREENSHOT_SESSION_TIMEOUT_MS；测试可缩短）。 */
  sessionTimeoutMs?: number;
  /** 预热窗口加载等待上限（抓屏完成后等渲染入口就绪；默认 3000ms）。 */
  overlayLoadTimeoutMs?: number;
  /** begin 发出后等待 overlay ready 的兜底显示延迟（默认 350ms）。 */
  overlayReadyFallbackMs?: number;
  /** overlay 已显示但渲染层仍未 ready / active 的收口时限（默认 5000ms）。 */
  overlayActiveTimeoutMs?: number;
  /** 钉图窗显示兜底延迟（渲染层未回 ready 时；默认 1500ms）。 */
  pinShowFallbackMs?: number;
  /** 窗口枚举器（测试可注入）。 */
  windowEnumerator?: ScreenshotWindowEnumerator;
  /** 保存对话框默认目录（默认 app.getPath('pictures')）。 */
  getPicturesDir?: () => string;
  /** 写文件实现（测试可注入）。 */
  writeFile?: (path: string, data: Buffer) => Promise<void>;
  /**
   * 钉图窗创建成功后的异步加载失败 / 渲染进程崩溃时的用户提示（默认弹警告对话框；
   * 测试可注入）。
   */
  notifyPinFailed?: (reason: string) => void;
  /** 保存对话框实现（测试可注入）。 */
  showSaveDialog?: (
    parent: BrowserWindow | null,
    options: {
      title: string;
      defaultPath: string;
      filters: Array<{ name: string; extensions: string[] }>;
    },
  ) => Promise<{ canceled: boolean; filePath?: string }>;
}

interface CapturedDisplay {
  display: Display;
  dataUrl: string;
  imageWidth: number;
  imageHeight: number;
}

interface OverlayEntry {
  displayId: number;
  window: BrowserWindow;
  wcId: number;
  loaded: boolean;
  failed: boolean;
  loadPromise: Promise<boolean>;
  resolveLoad: (ok: boolean) => void;
  loadTimer: ReturnType<typeof setTimeout> | null;
}

interface ScreenshotSession {
  entries: Map<number, OverlayEntry>;
  configs: Map<number, ScreenshotOverlaySessionConfig>;
  shown: Set<number>;
  /** 已回报 ready 的 overlay 窗口 id（用于判断兜底显示后是否真的活过来）。 */
  ready: Set<number>;
  readyTimers: Map<number, ReturnType<typeof setTimeout>>;
  /** 已 show 但尚未 ready 的 overlay 的收口定时器（避免全屏黑窗长期关不掉）。 */
  activeTimers: Map<number, ReturnType<typeof setTimeout>>;
  resolve: (result: ScreenshotCaptureResult) => void;
  settled: boolean;
  /** 会话级超时定时器（finishSession 清理）。 */
  timer: ReturnType<typeof setTimeout> | null;
}

interface PinEntry {
  window: BrowserWindow;
  config: ScreenshotPinConfig;
  showTimer: ReturnType<typeof setTimeout> | null;
}

export class ScreenshotHost {
  readonly #options: ScreenshotHostOptions;
  #session: ScreenshotSession | null = null;
  #capturing = false;
  #disposed = false;
  /** 预创建并复用的 overlay 窗口（按显示器 id 索引）。 */
  #pool = new Map<number, OverlayEntry>();
  /** 钉在桌面最上层的图像窗口（允许多张）。 */
  #pins = new Map<number, PinEntry>();
  #enumerator: ScreenshotWindowEnumerator;
  #displayListenersRegistered = false;
  #prewarmed = false;
  /** 池窗口机制已启用（prewarm 过或按需建过池窗口）：显示器重插后需要补建。 */
  #poolArmed = false;
  #displayListenerCleanup: Array<() => void> = [];
  /** 原始位图通道顺序（首次抓屏时探测并缓存；null = 不可用，回落 toDataURL）。 */
  #bitmapFormat: ScreenshotBitmapPixelFormat | null | undefined = undefined;
  /** 原始位图编码回落 toDataURL 只记一条 warn（避免刷屏）。 */
  #encodeFallbackLogged = false;

  constructor(options: ScreenshotHostOptions) {
    this.#options = options;
    // 不再按自身 pid 排除窗口：KepCup 主窗口要作为正常悬停候选（否则悬停主窗口区域
    // 会命中下层应用、候选框与截到的像素不一致）。截图工具自身的 overlay / 钉图窗
    // 按窗口标题排除（两窗都锁定了标题，见 #createOverlayEntry / #openPinWindow 的
    // page-title-updated preventDefault，避免被页面 <title>KepCup</title> 覆盖）；
    // 两窗层级（screen-saver / floating）非 0，也会被枚举的 layer 过滤兜底。
    this.#enumerator = options.windowEnumerator ?? createScreenshotWindowEnumerator();
  }

  registerIpc(): void {
    ipcMain.handle(SCREENSHOT_CHANNEL_CAPTURE, (event) => {
      if (!this.#isMainWindowSender(event.sender.id)) {
        return screenshotErrorResult(
          'unsupported',
          'screenshot is only available from the main window',
        );
      }
      return this.capture();
    });
    // overlay 窗口初始化：新流程走 begin 推送；按需创建 / 重载窗口仍可主动拉取当前会话配置。
    ipcMain.handle(SCREENSHOT_CHANNEL_OVERLAY_INIT, (event) => this.#configFor(event.sender.id));
    ipcMain.on(SCREENSHOT_CHANNEL_OVERLAY_READY, (event) =>
      this.#handleOverlayReady(event.sender.id),
    );
    ipcMain.on(SCREENSHOT_CHANNEL_OVERLAY_DONE, (event, raw) =>
      this.#handleOverlayDone(event.sender.id, raw),
    );
    ipcMain.handle(SCREENSHOT_CHANNEL_OVERLAY_WINDOWS, async (event) => {
      if (!this.#isActiveOverlaySender(event.sender.id)) return [];
      return await this.#listWindows();
    });
    ipcMain.handle(SCREENSHOT_CHANNEL_OVERLAY_SAVE, (event, raw) =>
      this.#handleOverlaySave(event.sender.id, raw),
    );
    ipcMain.handle(SCREENSHOT_CHANNEL_OVERLAY_PIN, (event, raw) =>
      this.#handleOverlayPin(event.sender.id, raw),
    );
    ipcMain.handle(SCREENSHOT_CHANNEL_PIN_INIT, (event) => this.#pinConfigFor(event.sender.id));
    ipcMain.on(SCREENSHOT_CHANNEL_PIN_READY, (event) => this.#showPinFor(event.sender.id));
    ipcMain.handle(SCREENSHOT_CHANNEL_PIN_CLOSE, (event) => this.#closePinFor(event.sender.id));
  }

  /**
   * 预热（应用启动且主窗口首屏就绪后的空闲时机调用；失败静默降级）：
   * 1. **先**同步按当前显示器预创建隐藏 overlay 窗口并加载渲染入口（不等待任何抓屏）；
   * 2. 预热窗口枚举（悬停吸附用，后台跑）；
   * 3. 最后按整屏物理像素真实抓一次（1×1 缩略图走不到整屏像素管线；这一步在
   *    窗口池就绪之后才 await，慢或挂起都不影响池窗口可用；macOS 未授权时跳过，
   *    避免启动即弹权限框）。
   */
  async prewarm(): Promise<void> {
    if (this.#disposed || this.#prewarmed) return;
    this.#registerDisplayListeners();
    this.#prewarmed = true;
    this.#poolArmed = true;
    const displays = screen.getAllDisplays();
    // 池窗口必须先建好：之前先 await 1×1 抓屏，抓屏慢 / 挂起时点击截图会退化成
    // 按需建窗 + 加载整页（「预热没生效」的主因之一）。
    for (const display of displays) {
      this.#tryEnsureOverlay(display);
    }
    try {
      this.#enumerator.prewarm();
    } catch {
      // 窗口枚举只是增强，失败降级为手动框选。
    }
    const status = this.#checkScreenPermission();
    if (process.platform !== 'darwin' || status === 'granted') {
      const warmSize = { width: 0, height: 0 };
      for (const display of displays) {
        const size = capturePhysicalSize({
          widthDip: display.size.width,
          heightDip: display.size.height,
          scaleFactor: display.scaleFactor,
        });
        warmSize.width = Math.max(warmSize.width, size.width);
        warmSize.height = Math.max(warmSize.height, size.height);
      }
      if (warmSize.width > 0 && warmSize.height > 0) {
        try {
          await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: warmSize,
            fetchWindowIcons: false,
          });
        } catch {
          // 预热失败不影响正常截图（按需抓屏会重试并给出错误）。
        }
      }
    }
  }

  /** 应用退出收尾：关掉 overlay 池窗口与所有钉图窗口（不再抢焦点回主窗口）。 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#capturing = false;
    const session = this.#session;
    if (session !== null) {
      this.#finishSession(session, screenshotCanceledResult(), false);
    }
    for (const cleanup of this.#displayListenerCleanup.splice(0)) cleanup();
    this.#displayListenersRegistered = false;
    for (const entry of [...this.#pool.values()]) this.#destroyOverlayEntry(entry);
    this.#pool.clear();
    for (const pin of [...this.#pins.values()]) {
      if (pin.showTimer !== null) clearTimeout(pin.showTimer);
      if (!pin.window.isDestroyed()) pin.window.close();
    }
    this.#pins.clear();
    this.#enumerator.dispose();
  }

  #isMainWindowSender(senderWebContentsId: unknown): boolean {
    const parent = this.#options.getParentWindow();
    if (parent === null || parent.isDestroyed()) return false;
    return isMainWindowWebContentsId(senderWebContentsId, parent.webContents.id);
  }

  #isActiveOverlaySender(senderWebContentsId: number): boolean {
    return this.#session?.entries.has(senderWebContentsId) === true;
  }

  async capture(): Promise<ScreenshotCaptureResult> {
    if (this.#disposed) {
      return screenshotErrorResult('unsupported', 'screenshot host is disposed');
    }
    if (this.#capturing || this.#session !== null) {
      return screenshotErrorResult('busy', 'a screenshot is already in progress');
    }
    // 保证显示器监听已注册（不依赖 prewarm：主窗口就绪后 1.5s 内点截图也要跟踪）。
    this.#registerDisplayListeners();
    this.#capturing = true;
    try {
      const permission = this.#checkScreenPermission();
      if (permission === 'denied' || permission === 'restricted') {
        return screenshotErrorResult('permission-denied', 'screen recording permission is denied');
      }

      const displays = screen.getAllDisplays();
      if (displays.length === 0) {
        return screenshotErrorResult('capture-failed', 'no display is available');
      }

      // 悬停窗口列表与抓屏并行（命中预热缓存，overlay 首次请求不用等 osascript）。
      void this.#enumerator.list().catch(() => undefined);
      const captured = await this.#captureDisplays(displays);
      // dispose() 可能在 await getSources 期间发生：不再开 overlay。
      if (this.#disposed) {
        return screenshotErrorResult('unsupported', 'screenshot host is disposed');
      }
      if (captured.length === 0) {
        if (process.platform === 'darwin' && permission !== 'granted') {
          return screenshotErrorResult(
            'permission-denied',
            'screen recording permission is not granted',
          );
        }
        return screenshotErrorResult('capture-failed', 'no screen thumbnail could be captured');
      }

      const promise = this.#openOverlays(captured);
      if (promise === null) {
        return screenshotErrorResult('overlay-failed', 'failed to open screenshot overlay');
      }
      return await promise;
    } catch (error) {
      return screenshotErrorResult(
        'capture-failed',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.#capturing = false;
    }
  }

  #checkScreenPermission(): string {
    if (process.platform !== 'darwin') return 'granted';
    try {
      return systemPreferences.getMediaAccessStatus('screen');
    } catch {
      return 'unknown';
    }
  }

  #registerDisplayListeners(): void {
    if (this.#displayListenersRegistered) return;
    const emitter = screen as unknown as {
      on?: (event: string, listener: (...args: never[]) => void) => void;
      removeListener?: (event: string, listener: (...args: never[]) => void) => void;
    };
    if (typeof emitter.on !== 'function') return;
    this.#displayListenersRegistered = true;
    const onAdded = (_event: unknown, display: Display): void => {
      if (this.#disposed) return;
      // 池空也可能是预热后 / 按需截图后显示器休眠 / 断开被全部移除：只要池机制启用过就补建。
      if (this.#poolArmed) this.#tryEnsureOverlay(display);
    };
    const onRemoved = (_event: unknown, display: Display): void => {
      const entry = this.#pool.get(display.id);
      if (entry === undefined) return;
      this.#destroyOverlayEntry(entry);
    };
    const onMetrics = (_event: unknown, display: Display): void => {
      const entry = this.#pool.get(display.id);
      if (entry === undefined || entry.window.isDestroyed()) return;
      const inSession = this.#session?.entries.has(entry.wcId) === true;
      if (!inSession) {
        try {
          entry.window.setBounds(display.bounds);
        } catch {
          // 窗口正在销毁 / 平台不支持：忽略，下次会话前会重新同步。
        }
      }
    };
    emitter.on('display-added', onAdded as (...args: never[]) => void);
    emitter.on('display-removed', onRemoved as (...args: never[]) => void);
    emitter.on('display-metrics-changed', onMetrics as (...args: never[]) => void);
    this.#displayListenerCleanup.push(() => {
      emitter.removeListener?.('display-added', onAdded as (...args: never[]) => void);
      emitter.removeListener?.('display-removed', onRemoved as (...args: never[]) => void);
      emitter.removeListener?.('display-metrics-changed', onMetrics as (...args: never[]) => void);
    });
  }

  async #captureDisplays(displays: Display[]): Promise<CapturedDisplay[]> {
    const sizes = new Map<string, { width: number; height: number }>();
    const sizesPerDisplay = displays.map((display) => {
      const size = capturePhysicalSize({
        widthDip: display.size.width,
        heightDip: display.size.height,
        scaleFactor: display.scaleFactor,
      });
      const cacheKey = `${size.width}x${size.height}`;
      if (!sizes.has(cacheKey)) sizes.set(cacheKey, size);
      return { key: cacheKey, size };
    });
    // 同物理尺寸的显示器共用一次 getSources；不同尺寸并行抓取（多屏混合缩放更快）。
    const sourcesByKey = new Map<string, DesktopCapturerSource[]>();
    await Promise.all(
      [...sizes.entries()].map(async ([key, size]) => {
        try {
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: size,
            fetchWindowIcons: false,
          });
          sourcesByKey.set(key, sources);
        } catch {
          sourcesByKey.set(key, []);
        }
      }),
    );
    const matchedItems: Array<{
      display: Display;
      thumbnail: NativeImage;
      imageWidth: number;
      imageHeight: number;
    }> = [];
    for (let index = 0; index < displays.length; index++) {
      const display = displays[index]!;
      const sources = sourcesByKey.get(sizesPerDisplay[index]!.key) ?? [];
      const matched = pickDisplaySource({
        displayId: display.id,
        displayIndex: index,
        displayCount: displays.length,
        sources: sources.map((source) => ({
          displayId: source.display_id ?? '',
          name: source.name,
          source,
        })),
      });
      if (matched === null) continue;
      const thumbnail = matched.source.thumbnail;
      if (thumbnail == null || thumbnail.isEmpty()) continue;
      const imageSize = thumbnail.getSize();
      if (imageSize.width < 1 || imageSize.height < 1) continue;
      matchedItems.push({
        display,
        thumbnail,
        imageWidth: imageSize.width,
        imageHeight: imageSize.height,
      });
    }
    // 逐屏编码（不并行）：单屏就有位图 + RGBA 中转 + 扫描线多份大缓冲，多屏并行会
    // 成倍抬高主进程内存峰值；deflate 本身在 libuv 线程池异步执行，主进程不阻塞。
    const captured: CapturedDisplay[] = [];
    for (const item of matchedItems) {
      const dataUrl = await this.#encodeThumbnail(
        item.thumbnail,
        item.imageWidth,
        item.imageHeight,
      );
      if (dataUrl.length === 0) continue;
      captured.push({
        display: item.display,
        dataUrl,
        imageWidth: item.imageWidth,
        imageHeight: item.imageHeight,
      });
    }
    return captured;
  }

  /** 探测原始位图通道顺序（用内嵌的 1×1 已知颜色 PNG 往返 nativeImage）；失败返回 null。 */
  #detectBitmapFormat(): ScreenshotBitmapPixelFormat | null {
    if (this.#bitmapFormat !== undefined) return this.#bitmapFormat;
    try {
      if (typeof nativeImage?.createFromBuffer !== 'function') {
        this.#bitmapFormat = null;
        return null;
      }
      const sampleImage = nativeImage.createFromBuffer(
        Buffer.from(BITMAP_FORMAT_SAMPLE_PNG_BASE64, 'base64'),
      );
      const sample = sampleImage.toBitmap();
      this.#bitmapFormat = detectBitmapPixelFormat(sample);
    } catch {
      this.#bitmapFormat = null;
    }
    return this.#bitmapFormat;
  }

  /**
   * 缩略图 → PNG data URL：优先原始像素 + 异步 zlib（等级 1）编码（不阻塞主进程、
   * 比同步 Skia PNG 快），任何条件不满足都回落到 NativeImage.toDataURL()（首次回落
   * 打一条 warn 便于排查）。
   *
   * 注：`toBitmap()` 默认按 sRGB 输出（Electron 未暴露源图原始色彩空间，无法显式
   * 透传），宽色域（P3）/ HDR 屏颜色可能与 `toDataURL()` 略有差异，需真机对比。
   */
  async #encodeThumbnail(thumbnail: NativeImage, width: number, height: number): Promise<string> {
    const pixelCount = width * height;
    const format = this.#detectBitmapFormat();
    if (format === null) {
      this.#logEncodeFallback('bitmap pixel format not detected');
    } else if (
      typeof thumbnail.toBitmap === 'function' &&
      Number.isSafeInteger(pixelCount) &&
      pixelCount <= MAX_ENCODE_PIXELS
    ) {
      try {
        const bitmap = thumbnail.toBitmap();
        // 必须严格等于 w*h*4：字节数对不上说明 NativeImage 的表示缩放和 getSize 不一致，
        // 宁可直接回落 toDataURL，避免把像素按错误步长编码成花屏。
        if (bitmap.byteLength === pixelCount * 4) {
          const dataUrl = await encodeBitmapToPngDataUrl({
            pixels: bitmap,
            width,
            height,
            pixelFormat: format,
          });
          if (dataUrl !== null) return dataUrl;
          this.#logEncodeFallback('png encoder returned null');
        } else {
          this.#logEncodeFallback(
            `bitmap size mismatch (${bitmap.byteLength} != ${pixelCount * 4})`,
          );
        }
      } catch (error) {
        this.#logEncodeFallback(error instanceof Error ? error.message : String(error));
      }
    } else {
      this.#logEncodeFallback('bitmap encode unavailable or oversize');
    }
    const fallback = thumbnail.toDataURL();
    return typeof fallback === 'string' ? fallback : '';
  }

  /** 原始位图编码回落 toDataURL 只记一条 warn（避免每屏 / 每次截图刷屏）。 */
  #logEncodeFallback(reason: string): void {
    if (this.#encodeFallbackLogged) return;
    this.#encodeFallbackLogged = true;
    console.warn('[screenshot] bitmap encode unavailable, falling back to toDataURL:', reason);
  }

  /** 取（或按需创建）某显示器的 overlay 窗口；失败返回 null（降级继续其它屏）。 */
  #tryEnsureOverlay(display: Display): OverlayEntry | null {
    if (this.#disposed) return null;
    const existing = this.#pool.get(display.id);
    if (existing !== undefined) {
      if (!existing.window.isDestroyed() && !existing.failed) return existing;
      this.#destroyOverlayEntry(existing);
    }
    try {
      const entry = this.#createOverlayEntry(display);
      this.#pool.set(display.id, entry);
      this.#poolArmed = true;
      return entry;
    } catch (error) {
      console.warn(
        '[screenshot] warm overlay creation failed:',
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  }

  #createOverlayEntry(display: Display): OverlayEntry {
    const target = buildScreenshotOverlayTarget({
      isPackaged: this.#options.isPackaged,
      devRendererUrl: this.#options.devRendererUrl,
      rendererIndexPath: this.#options.rendererIndexPath,
    });
    const win = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      useContentSize: true,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      enableLargerThanScreen: true,
      backgroundColor: '#000000',
      acceptFirstMouse: true,
      show: false,
      title: 'KepCup Screenshot',
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.#options.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // 隐藏态页面默认被节流（rAF / 定时器暂停或降到 1s），会拖慢 ready → show。
        backgroundThrottling: false,
        devTools: DEVTOOLS_ENABLED,
      },
    });
    let resolveLoad: (ok: boolean) => void = () => {};
    const loadPromise = new Promise<boolean>((resolve) => {
      resolveLoad = resolve;
    });
    const entry: OverlayEntry = {
      displayId: display.id,
      window: win,
      wcId: win.webContents.id,
      loaded: false,
      failed: false,
      loadPromise,
      resolveLoad,
      loadTimer: null,
    };
    // 渲染入口 index.html 的 <title>KepCup</title> 会触发 page-title-updated 把窗口
    // 标题改成与主窗口同名，窗口枚举按标题排除工具窗就失准了：锁定构造时的标题。
    win.webContents.on('page-title-updated', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('did-finish-load', () => {
      if (entry.loaded || entry.failed) return;
      entry.loaded = true;
      entry.resolveLoad(true);
    });
    win.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
      // 忽略子资源与主动中止（-3 ABORTED，如收口时正关闭中的加载）。
      if (!isMainFrame || errorCode === -3) return;
      this.#handleOverlayBroken(entry, 'screenshot overlay failed to load');
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      const reason =
        typeof details?.reason === 'string' && details.reason.length > 0
          ? details.reason
          : 'unknown';
      this.#handleOverlayBroken(entry, `screenshot overlay process gone (${reason})`);
    });
    win.on('closed', () => {
      entry.failed = true;
      entry.resolveLoad(false);
      this.#removeOverlayEntry(entry);
      const session = this.#session;
      if (session === null || session.settled) return;
      if (!session.entries.has(entry.wcId)) return;
      session.entries.delete(entry.wcId);
      session.configs.delete(entry.wcId);
      session.shown.delete(entry.wcId);
      session.ready.delete(entry.wcId);
      this.#clearActiveTimer(session, entry.wcId);
      if (session.entries.size === 0) {
        this.#finishSession(session, screenshotCanceledResult(), true);
      }
    });
    if (process.platform === 'darwin') {
      // skipTransformProcessType：否则 Electron 会把整个进程翻成 UIElement（accessory），
      // 应用会从 Dock 消失、只剩托盘图标（开发实例预热约 1.5s 后必现）。
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    win.setAlwaysOnTop(true, 'screen-saver');
    if (target.kind === 'url') {
      void win.loadURL(target.url).catch(() => undefined);
    } else {
      void win.loadFile(target.path, { query: target.query }).catch(() => undefined);
    }
    return entry;
  }

  /** overlay 加载失败 / 渲染进程崩溃：移出池、销毁，活跃会话按 overlay-failed 收口。 */
  #handleOverlayBroken(entry: OverlayEntry, message: string): void {
    const session = this.#session;
    const wasActive = session?.entries.has(entry.wcId) === true;
    entry.failed = true;
    entry.resolveLoad(false);
    this.#removeOverlayEntry(entry);
    // 先按 overlay-failed 收口会话（此时 entry 仍在 session.entries 里发给它 end 并结算），
    // 再销毁窗口——否则 closed 事件会先把会话按 canceled 收口。
    if (wasActive && session !== null && !session.settled) {
      this.#finishSession(session, screenshotErrorResult('overlay-failed', message), true);
    }
    if (!entry.window.isDestroyed()) entry.window.destroy();
  }

  #destroyOverlayEntry(entry: OverlayEntry): void {
    entry.failed = true;
    entry.resolveLoad(false);
    this.#removeOverlayEntry(entry);
    if (!entry.window.isDestroyed()) entry.window.close();
  }

  #removeOverlayEntry(entry: OverlayEntry): void {
    if (entry.loadTimer !== null) {
      clearTimeout(entry.loadTimer);
      entry.loadTimer = null;
    }
    if (this.#pool.get(entry.displayId) === entry) this.#pool.delete(entry.displayId);
  }

  #openOverlays(captured: CapturedDisplay[]): Promise<ScreenshotCaptureResult> | null {
    let resolveSession: (result: ScreenshotCaptureResult) => void = () => {};
    const session: ScreenshotSession = {
      entries: new Map(),
      configs: new Map(),
      shown: new Set(),
      ready: new Set(),
      readyTimers: new Map(),
      activeTimers: new Map(),
      resolve: (result) => resolveSession(result),
      settled: false,
      timer: null,
    };
    const promise = new Promise<ScreenshotCaptureResult>((resolve) => {
      resolveSession = resolve;
    });
    this.#session = session;

    for (const item of captured) {
      const entry = this.#tryEnsureOverlay(item.display);
      if (entry === null) continue;
      session.entries.set(entry.wcId, entry);
      session.configs.set(entry.wcId, {
        dataUrl: item.dataUrl,
        imageWidth: item.imageWidth,
        imageHeight: item.imageHeight,
        displayId: item.display.id,
        displayBounds: {
          x: item.display.bounds.x,
          y: item.display.bounds.y,
          width: item.display.bounds.width,
          height: item.display.bounds.height,
        },
        displayScaleFactor: item.display.scaleFactor,
      });
    }
    if (session.entries.size === 0) {
      if (this.#session === session) this.#session = null;
      return null;
    }

    // 会话级超时兜底：preload 未注入 / 渲染层无响应 / window.kepcup 缺失时，
    // 主进程仍会在超时后隐藏 overlay 并返回 overlay-failed，避免 busy 永不释放。
    const timeoutMs =
      typeof this.#options.sessionTimeoutMs === 'number' &&
      Number.isFinite(this.#options.sessionTimeoutMs) &&
      this.#options.sessionTimeoutMs > 0
        ? this.#options.sessionTimeoutMs
        : SCREENSHOT_SESSION_TIMEOUT_MS;
    session.timer = setTimeout(() => {
      if (this.#session !== session || session.settled) return;
      this.#finishSession(
        session,
        screenshotErrorResult('overlay-failed', 'screenshot overlay timed out'),
        true,
      );
    }, timeoutMs);

    const loadTimeoutMs =
      typeof this.#options.overlayLoadTimeoutMs === 'number' &&
      Number.isFinite(this.#options.overlayLoadTimeoutMs) &&
      this.#options.overlayLoadTimeoutMs > 0
        ? this.#options.overlayLoadTimeoutMs
        : 3000;
    for (const [wcId, entry] of [...session.entries.entries()]) {
      const beginForEntry = (ok: boolean): void => {
        if (this.#session !== session || session.settled) return;
        if (!ok) {
          session.entries.delete(wcId);
          session.configs.delete(wcId);
          if (session.entries.size === 0) {
            this.#finishSession(
              session,
              screenshotErrorResult('overlay-failed', 'screenshot overlay failed to load'),
              true,
            );
          }
          return;
        }
        const config = session.configs.get(wcId);
        if (config === undefined || entry.window.isDestroyed()) return;
        if (!entry.window.isDestroyed()) {
          try {
            entry.window.setBounds(config.displayBounds);
          } catch {
            // 忽略平台差异，继续发送 begin。
          }
          entry.window.webContents.send(SCREENSHOT_CHANNEL_OVERLAY_BEGIN, config);
        }
        const fallbackMs =
          typeof this.#options.overlayReadyFallbackMs === 'number' &&
          Number.isFinite(this.#options.overlayReadyFallbackMs) &&
          this.#options.overlayReadyFallbackMs >= 0
            ? this.#options.overlayReadyFallbackMs
            : 350;
        const timer = setTimeout(() => {
          session.readyTimers.delete(wcId);
          this.#showOverlayEntry(entry, session);
        }, fallbackMs);
        session.readyTimers.set(wcId, timer);
      };
      if (entry.loaded) {
        beginForEntry(true);
      } else if (entry.failed) {
        beginForEntry(false);
      } else {
        let settledLoad = false;
        const onLoad = (ok: boolean): void => {
          if (settledLoad) return;
          settledLoad = true;
          clearTimeout(waitTimer);
          entry.loadTimer = null;
          beginForEntry(ok);
        };
        const waitTimer = setTimeout(() => onLoad(false), loadTimeoutMs);
        entry.loadTimer = waitTimer;
        void entry.loadPromise.then((ok) => onLoad(ok));
      }
    }
    return promise;
  }

  #showOverlayEntry(entry: OverlayEntry, session: ScreenshotSession): void {
    if (this.#session !== session || session.settled) return;
    if (!session.entries.has(entry.wcId)) return;
    if (session.shown.has(entry.wcId)) return;
    if (entry.window.isDestroyed()) return;
    session.shown.add(entry.wcId);
    const pending = session.readyTimers.get(entry.wcId);
    if (pending !== undefined) {
      clearTimeout(pending);
      session.readyTimers.delete(entry.wcId);
    }
    const config = session.configs.get(entry.wcId);
    if (config === undefined) return;
    try {
      entry.window.setBounds(config.displayBounds);
    } catch {
      // 忽略平台差异。
    }
    const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    if (cursorDisplay.id === entry.displayId) {
      entry.window.show();
      entry.window.focus();
    } else {
      entry.window.showInactive();
    }
    // 兜底 show 之后渲染层仍未 ready（preload 缺失 / 入口脚本异常）时不能一直挂黑窗：
    // N 秒内没等到 ready 就按 overlay-failed 提前收口。
    if (!session.ready.has(entry.wcId)) this.#armActiveTimer(entry, session);
  }

  #armActiveTimer(entry: OverlayEntry, session: ScreenshotSession): void {
    if (session.activeTimers.has(entry.wcId)) return;
    const configured = this.#options.overlayActiveTimeoutMs;
    const timeoutMs =
      typeof configured === 'number' && Number.isFinite(configured) && configured > 0
        ? configured
        : 5000;
    const timer = setTimeout(() => {
      session.activeTimers.delete(entry.wcId);
      if (this.#session !== session || session.settled) return;
      if (!session.entries.has(entry.wcId)) return;
      if (session.ready.has(entry.wcId)) return;
      this.#finishSession(
        session,
        screenshotErrorResult('overlay-failed', 'screenshot overlay did not become ready'),
        true,
      );
    }, timeoutMs);
    session.activeTimers.set(entry.wcId, timer);
  }

  #clearActiveTimer(session: ScreenshotSession, wcId: number): void {
    const timer = session.activeTimers.get(wcId);
    if (timer === undefined) return;
    clearTimeout(timer);
    session.activeTimers.delete(wcId);
  }

  #handleOverlayReady(senderId: number): void {
    const session = this.#session;
    if (session === null || session.settled) return;
    const entry = session.entries.get(senderId);
    if (entry === undefined) return;
    session.ready.add(senderId);
    this.#clearActiveTimer(session, senderId);
    this.#showOverlayEntry(entry, session);
  }

  #configFor(senderId: number): ScreenshotOverlaySessionConfig | null {
    const session = this.#session;
    if (session === null || session.settled) return null;
    if (!session.entries.has(senderId)) return null;
    return session.configs.get(senderId) ?? null;
  }

  #handleOverlayDone(senderId: number, raw: unknown): void {
    const session = this.#session;
    if (session === null || session.settled) return;
    const config = session.configs.get(senderId);
    if (!session.entries.has(senderId) || config === undefined) return;
    const parsed = parseScreenshotOverlayDone(raw, {
      imageWidth: config.imageWidth,
      imageHeight: config.imageHeight,
    });
    if (parsed === null) {
      // 合法 overlay 回了非法载荷：按失败收口，避免窗口挂着不返回。
      this.#finishSession(
        session,
        screenshotErrorResult('capture-failed', 'invalid screenshot selection payload'),
        true,
      );
      return;
    }
    if (parsed.kind === 'cancel') {
      this.#finishSession(session, screenshotCanceledResult(), true);
      return;
    }
    this.#finishSession(
      session,
      {
        ok: true,
        dataUrl: parsed.pngDataUrl,
        width: parsed.width,
        height: parsed.height,
      },
      true,
    );
  }

  async #listWindows(): Promise<ScreenshotWindowCandidate[]> {
    try {
      return await this.#enumerator.list();
    } catch {
      return [];
    }
  }

  async #handleOverlaySave(senderId: number, raw: unknown): Promise<ScreenshotSaveResult> {
    const session = this.#session;
    if (session === null || session.settled || !session.entries.has(senderId)) {
      return { ok: false, canceled: false, error: 'no active screenshot session' };
    }
    const payload = parseScreenshotPngPayload(raw);
    if (payload === null) {
      return { ok: false, canceled: false, error: 'invalid screenshot payload' };
    }
    const overlayWin = session.entries.get(senderId)?.window ?? null;
    return await this.#savePng(payload, overlayWin, senderId, session);
  }

  async #savePng(
    payload: ScreenshotPngPayload,
    overlayWin: BrowserWindow | null,
    senderId: number,
    session: ScreenshotSession,
  ): Promise<ScreenshotSaveResult> {
    const parent = this.#options.getParentWindow();
    // dialogParent 只供注入的 showSaveDialog（测试）拿到主窗口；生产分支有意不传
    // 父窗口（见下）：overlay 是置顶全屏窗，挂在主窗口上的 sheet 可能被压在下面。
    const dialogParent = parent !== null && !parent.isDestroyed() ? parent : null;
    const directory = this.#options.getPicturesDir?.() ?? app.getPath('pictures');
    const options = {
      title: '保存截图',
      defaultPath: join(directory, screenshotDefaultFileName()),
      filters: [{ name: 'PNG', extensions: ['png'] }],
    };
    // overlay 是 alwaysOnTop 'screen-saver' 全屏窗，会盖住普通层级的保存面板：
    // 弹框前临时隐藏发起保存的 overlay，结束后（无论成功 / 取消 / 失败）恢复显示。
    const shouldRestoreOverlay =
      overlayWin !== null && !overlayWin.isDestroyed() && overlayWin.isVisible();
    if (shouldRestoreOverlay) overlayWin.hide();
    try {
      // 不把保存对话框挂在主窗口上：overlay 是置顶全屏窗，挂在主窗口的 sheet 可能被压在下面。
      const result =
        this.#options.showSaveDialog !== undefined
          ? await this.#options.showSaveDialog(dialogParent, options)
          : await dialog.showSaveDialog(options);
      if (result.canceled || typeof result.filePath !== 'string' || result.filePath.length === 0) {
        return { ok: false, canceled: true };
      }
      const targetPath = result.filePath.toLowerCase().endsWith('.png')
        ? result.filePath
        : `${result.filePath}.png`;
      const write = this.#options.writeFile ?? writeFileToDisk;
      await write(targetPath, pngDataUrlToBytes(payload.pngDataUrl));
      return { ok: true, path: targetPath };
    } catch (error) {
      return {
        ok: false,
        canceled: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      // 保存框打开期间会话可能已超时 / 被取消，甚至已开启新会话（池窗口跨会话复用，
      // wcId 不变）：只有仍是最初那个会话且该 overlay 仍在其中时才恢复显示。
      if (
        shouldRestoreOverlay &&
        overlayWin !== null &&
        !overlayWin.isDestroyed() &&
        this.#session === session &&
        !session.settled &&
        session.entries.has(senderId)
      ) {
        overlayWin.show();
        overlayWin.focus();
      }
    }
  }

  #handleOverlayPin(senderId: number, raw: unknown): ScreenshotPinResult {
    const session = this.#session;
    if (session === null || session.settled || !session.entries.has(senderId)) {
      return { ok: false, error: 'no active screenshot session' };
    }
    const payload = parseScreenshotPngPayload(raw);
    if (payload === null) return { ok: false, error: 'invalid screenshot payload' };
    const config = session.configs.get(senderId);
    const scaleFactor = config?.displayScaleFactor ?? 1;
    const result = this.#openPinWindow(payload, scaleFactor);
    if (result.ok) {
      // 钉图成功即立刻结束本次截图会话（等同放弃本次截图：不保存、隐藏遮罩、
      // 释放 busy、还焦点给主窗口），已创建的钉图窗保留；同步失败（载荷非法 /
      // 超上限 / 创建异常）保留框选状态让用户重试或取消。钉图窗创建后的异步加载
      // 失败 / 渲染进程崩溃由 failPin 收口并弹用户提示（见 #openPinWindow）。
      this.#finishSession(session, screenshotCanceledResult(), true);
    }
    return result;
  }

  #openPinWindow(payload: ScreenshotPngPayload, scaleFactor: number): ScreenshotPinResult {
    if (this.#disposed) return { ok: false, error: 'screenshot host is disposed' };
    if (this.#pins.size >= SCREENSHOT_MAX_PINS) {
      return { ok: false, error: `too many pinned screenshots (max ${SCREENSHOT_MAX_PINS})` };
    }
    try {
      const cursor = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(cursor);
      const workArea = display.workArea ?? display.bounds;
      const bounds = computePinWindowBounds({
        widthPx: payload.width,
        heightPx: payload.height,
        scaleFactor,
        workArea,
        cursor,
        offsetIndex: this.#pins.size,
      });
      const target = buildScreenshotOverlayTarget({
        isPackaged: this.#options.isPackaged,
        devRendererUrl: this.#options.devRendererUrl,
        rendererIndexPath: this.#options.rendererIndexPath,
        windowKind: 'screenshot-pin',
      });
      const win = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        useContentSize: true,
        frame: false,
        resizable: false,
        movable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: true,
        show: false,
        backgroundColor: '#111111',
        title: 'KepCup Screenshot',
        autoHideMenuBar: true,
        webPreferences: {
          preload: this.#options.preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          devTools: DEVTOOLS_ENABLED,
        },
      });
      const wcId = win.webContents.id;
      const config: ScreenshotPinConfig = {
        dataUrl: payload.pngDataUrl,
        width: payload.width,
        height: payload.height,
        scaleFactor,
      };
      const fallbackRaw = this.#options.pinShowFallbackMs;
      const fallbackMs =
        typeof fallbackRaw === 'number' && Number.isFinite(fallbackRaw) && fallbackRaw >= 0
          ? fallbackRaw
          : SCREENSHOT_PIN_SHOW_FALLBACK_MS;
      const entry: PinEntry = { window: win, config, showTimer: null };
      entry.showTimer = setTimeout(() => {
        entry.showTimer = null;
        this.#showPinFor(wcId);
      }, fallbackMs);
      this.#pins.set(wcId, entry);
      // 加载失败 / 渲染进程崩溃时关窗收口：否则 1.5s 兜底会把窗口 show 成没有 Esc /
      // 关闭按钮的 #111111 黑框（钉图渲染层未挂载，关不掉）。
      let pinFailed = false;
      const failPin = (message: string): void => {
        if (pinFailed) return;
        pinFailed = true;
        console.warn('[screenshot] pinned window failed:', message);
        if (entry.showTimer !== null) {
          clearTimeout(entry.showTimer);
          entry.showTimer = null;
        }
        this.#pins.delete(wcId);
        if (!win.isDestroyed()) win.destroy();
        // 会话已因钉图成功而收口（选区已关闭），异步失败时必须让用户知道截图未保留。
        this.#notifyPinFailed(message);
      };
      // 同 overlay：锁定窗口标题，避免被页面 <title> 覆盖后按标题排除工具窗失准。
      win.webContents.on('page-title-updated', (event) => event.preventDefault());
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event) => event.preventDefault());
      win.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
        // 忽略子资源与主动中止（-3 ABORTED，如收口时正关闭中的加载）。
        if (!isMainFrame || errorCode === -3) return;
        failPin('pinned window failed to load');
      });
      win.webContents.on('render-process-gone', (_event, details) => {
        const reason =
          typeof details?.reason === 'string' && details.reason.length > 0
            ? details.reason
            : 'unknown';
        failPin(`pinned window process gone (${reason})`);
      });
      win.on('closed', () => {
        if (entry.showTimer !== null) {
          clearTimeout(entry.showTimer);
          entry.showTimer = null;
        }
        this.#pins.delete(wcId);
      });
      if (process.platform === 'darwin') {
        // 同 overlay 池窗口：不能翻转进程类型，否则 Dock 图标消失。
        win.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        });
      }
      win.setAlwaysOnTop(true, 'floating');
      if (target.kind === 'url') {
        void win.loadURL(target.url).catch(() => undefined);
      } else {
        void win.loadFile(target.path, { query: target.query }).catch(() => undefined);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  #pinConfigFor(senderId: number): ScreenshotPinConfig | null {
    return this.#pins.get(senderId)?.config ?? null;
  }

  /**
   * 钉图窗首帧图像就绪后显示（避免先露背景）；兜底定时器也会走到这里。
   * 用 showInactive：钉图成功时已把焦点还给主窗口，不能再被钉图窗抢回焦点。
   */
  #showPinFor(senderId: number): void {
    const pin = this.#pins.get(senderId);
    if (pin === undefined) return;
    if (pin.showTimer !== null) {
      clearTimeout(pin.showTimer);
      pin.showTimer = null;
    }
    if (!pin.window.isDestroyed() && !pin.window.isVisible()) pin.window.showInactive();
  }

  /** 钉图窗异步失败提示：默认弹警告对话框（保证用户可见），测试可注入。 */
  #notifyPinFailed(message: string): void {
    const notify = this.#options.notifyPinFailed;
    if (notify !== undefined) {
      try {
        notify(message);
      } catch {
        // 测试注入回调异常不影响收口。
      }
      return;
    }
    const options = {
      type: 'warning' as const,
      title: '钉图失败',
      message: '钉图窗口加载失败，截图未保留，请重新截图。',
      detail: message,
      buttons: ['知道了'],
    };
    try {
      const parent = this.#options.getParentWindow();
      const pending =
        parent !== null && !parent.isDestroyed()
          ? dialog.showMessageBox(parent, options)
          : dialog.showMessageBox(options);
      void pending?.catch?.(() => undefined);
    } catch {
      // 对话框无法弹出时不再升级（日志已记录）。
    }
  }

  #closePinFor(senderId: number): void {
    const pin = this.#pins.get(senderId);
    if (pin === undefined) return;
    if (pin.showTimer !== null) {
      clearTimeout(pin.showTimer);
      pin.showTimer = null;
    }
    if (!pin.window.isDestroyed()) pin.window.close();
    this.#pins.delete(senderId);
  }

  #finishSession(
    session: ScreenshotSession,
    result: ScreenshotCaptureResult,
    focusParent: boolean,
  ): void {
    if (session.settled) return;
    session.settled = true;
    if (session.timer !== null) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    for (const timer of session.readyTimers.values()) clearTimeout(timer);
    session.readyTimers.clear();
    for (const timer of session.activeTimers.values()) clearTimeout(timer);
    session.activeTimers.clear();
    if (this.#session === session) this.#session = null;
    const entries = [...session.entries.values()];
    session.entries.clear();
    session.configs.clear();
    session.shown.clear();
    session.ready.clear();
    for (const entry of entries) {
      if (entry.loadTimer !== null) {
        clearTimeout(entry.loadTimer);
        entry.loadTimer = null;
      }
      if (entry.window.isDestroyed()) continue;
      try {
        entry.window.webContents.send(SCREENSHOT_CHANNEL_OVERLAY_END);
      } catch {
        // 窗口正在销毁：忽略。
      }
      if (!entry.window.isDestroyed() && entry.window.isVisible()) entry.window.hide();
    }
    if (focusParent) {
      const parent = this.#options.getParentWindow();
      if (parent !== null && !parent.isDestroyed()) {
        if (parent.isMinimized()) parent.restore();
        parent.focus();
      }
    }
    session.resolve(result);
  }
}
