import {
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  screen,
  systemPreferences,
  type DesktopCapturerSource,
  type Display,
} from 'electron';
import { DEVTOOLS_ENABLED } from './devtools';
import {
  buildScreenshotOverlayTarget,
  capturePhysicalSize,
  isMainWindowWebContentsId,
  parseScreenshotOverlayDone,
  pickDisplaySource,
  SCREENSHOT_CHANNEL_CAPTURE,
  SCREENSHOT_CHANNEL_OVERLAY_DONE,
  SCREENSHOT_CHANNEL_OVERLAY_INIT,
  SCREENSHOT_SESSION_TIMEOUT_MS,
  screenshotCanceledResult,
  screenshotErrorResult,
  type ScreenshotCaptureResult,
  type ScreenshotOverlayConfig,
} from './screenshot-capture';

/**
 * Composer 截图（`+ → 截图`）的主进程装配：
 * - `desktopCapturer` 按物理像素抓每块屏幕；
 * - 每块屏幕起一个全屏无边框置顶 overlay（`?kcWindow=screenshot`，复用同一 preload
 *   与渲染入口），先把截图发给 overlay 再显示，避免把框选界面本身截进去；
 * - overlay 拖拽框选后自行裁剪 PNG 并回传，主进程校验后收口；
 * - 不隐藏 KepCup 主窗口，结束后把焦点还给主窗口。
 *
 * 并发：同一时间只允许一次截图（重复调用返回 `busy`）。
 * macOS：屏幕录制权限 denied / restricted 时直接返回 `permission-denied`，由渲染层
 * toast 引导打开系统设置；`not-determined` 会照常触发系统授权流程，若抓到的缩略图
 * 为空也按 `permission-denied` 处理（不给用户一片黑屏）。
 */
export interface ScreenshotHostOptions {
  preloadPath: string;
  rendererIndexPath: string;
  devRendererUrl?: string;
  isPackaged: boolean;
  getParentWindow: () => BrowserWindow | null;
  /** 单次截图会话超时（默认 SCREENSHOT_SESSION_TIMEOUT_MS；测试可缩短）。 */
  sessionTimeoutMs?: number;
}

interface CapturedDisplay {
  display: Display;
  dataUrl: string;
  imageWidth: number;
  imageHeight: number;
}

interface ScreenshotSession {
  windows: Map<number, BrowserWindow>;
  configs: Map<number, ScreenshotOverlayConfig>;
  resolve: (result: ScreenshotCaptureResult) => void;
  settled: boolean;
  /** 会话级超时定时器（finishSession 清理）。 */
  timer: ReturnType<typeof setTimeout> | null;
}

export class ScreenshotHost {
  readonly #options: ScreenshotHostOptions;
  #session: ScreenshotSession | null = null;
  #capturing = false;
  #disposed = false;

  constructor(options: ScreenshotHostOptions) {
    this.#options = options;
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
    ipcMain.handle(SCREENSHOT_CHANNEL_OVERLAY_INIT, (event) => this.#configFor(event.sender.id));
    ipcMain.on(SCREENSHOT_CHANNEL_OVERLAY_DONE, (event, raw) =>
      this.#handleOverlayDone(event.sender.id, raw),
    );
  }

  /** 应用退出收尾：关掉仍在显示的框选 overlay（不再抢焦点回主窗口）。 */
  dispose(): void {
    this.#disposed = true;
    this.#capturing = false;
    const session = this.#session;
    if (session !== null) {
      this.#finishSession(session, screenshotCanceledResult(), false);
    }
  }

  #isMainWindowSender(senderWebContentsId: unknown): boolean {
    const parent = this.#options.getParentWindow();
    if (parent === null || parent.isDestroyed()) return false;
    return isMainWindowWebContentsId(senderWebContentsId, parent.webContents.id);
  }

  async capture(): Promise<ScreenshotCaptureResult> {
    if (this.#disposed) {
      return screenshotErrorResult('unsupported', 'screenshot host is disposed');
    }
    if (this.#capturing || this.#session !== null) {
      return screenshotErrorResult('busy', 'a screenshot is already in progress');
    }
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

  async #captureDisplays(displays: Display[]): Promise<CapturedDisplay[]> {
    const captured: CapturedDisplay[] = [];
    // 同物理尺寸的显示器共用一次 getSources（thumbnailSize 是全局参数）。
    const sourcesBySize = new Map<string, DesktopCapturerSource[]>();
    for (let index = 0; index < displays.length; index++) {
      const display = displays[index]!;
      const size = capturePhysicalSize({
        widthDip: display.size.width,
        heightDip: display.size.height,
        scaleFactor: display.scaleFactor,
      });
      const cacheKey = `${size.width}x${size.height}`;
      let sources = sourcesBySize.get(cacheKey);
      if (sources === undefined) {
        sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: size,
          fetchWindowIcons: false,
        });
        sourcesBySize.set(cacheKey, sources);
      }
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
      const dataUrl = thumbnail.toDataURL();
      if (typeof dataUrl !== 'string' || dataUrl.length === 0) continue;
      captured.push({
        display,
        dataUrl,
        imageWidth: imageSize.width,
        imageHeight: imageSize.height,
      });
    }
    return captured;
  }

  #openOverlays(captured: CapturedDisplay[]): Promise<ScreenshotCaptureResult> | null {
    let resolveSession: (result: ScreenshotCaptureResult) => void = () => {};
    const session: ScreenshotSession = {
      windows: new Map(),
      configs: new Map(),
      resolve: (result) => resolveSession(result),
      settled: false,
      timer: null,
    };
    const promise = new Promise<ScreenshotCaptureResult>((resolve) => {
      resolveSession = resolve;
    });
    this.#session = session;

    const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    let created = 0;
    try {
      const target = buildScreenshotOverlayTarget({
        isPackaged: this.#options.isPackaged,
        devRendererUrl: this.#options.devRendererUrl,
        rendererIndexPath: this.#options.rendererIndexPath,
      });
      for (const item of captured) {
        const display = item.display;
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
            devTools: DEVTOOLS_ENABLED,
          },
        });
        created += 1;
        const wcId = win.webContents.id;
        session.windows.set(wcId, win);
        session.configs.set(wcId, {
          dataUrl: item.dataUrl,
          imageWidth: item.imageWidth,
          imageHeight: item.imageHeight,
        });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', (event) => event.preventDefault());
        win.webContents.on(
          'did-fail-load',
          (_event, errorCode, _description, _url, isMainFrame) => {
            // 忽略子资源与主动中止（-3 ABORTED，如收口时正关闭中的加载）。
            if (!isMainFrame || errorCode === -3) return;
            if (this.#session === session && !session.settled) {
              this.#finishSession(
                session,
                screenshotErrorResult('overlay-failed', 'screenshot overlay failed to load'),
                true,
              );
            }
          },
        );
        win.webContents.on('render-process-gone', (_event, details) => {
          // overlay 渲染进程崩溃 / 被杀：必须立即收口，否则 busy 与全屏置顶窗卡死。
          if (this.#session !== session || session.settled) return;
          const reason =
            typeof details?.reason === 'string' && details.reason.length > 0
              ? details.reason
              : 'unknown';
          this.#finishSession(
            session,
            screenshotErrorResult('overlay-failed', `screenshot overlay process gone (${reason})`),
            true,
          );
        });
        win.on('closed', () => {
          session.windows.delete(wcId);
          session.configs.delete(wcId);
          if (this.#session === session && !session.settled && session.windows.size === 0) {
            this.#finishSession(session, screenshotCanceledResult(), true);
          }
        });

        const isCursorDisplay = display.id === cursorDisplay.id;
        let shown = false;
        const showOverlay = (): void => {
          if (shown || win.isDestroyed()) return;
          shown = true;
          if (isCursorDisplay) {
            win.show();
            win.focus();
          } else {
            win.showInactive();
          }
        };
        win.once('ready-to-show', showOverlay);
        // 个别平台 ready-to-show 可能迟到：兜底保证 overlay 不会永远藏着。
        const fallbackTimer = setTimeout(showOverlay, 500);
        win.once('closed', () => clearTimeout(fallbackTimer));

        if (process.platform === 'darwin') {
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        }
        win.setAlwaysOnTop(true, 'screen-saver');

        if (target.kind === 'url') {
          void win.loadURL(target.url).catch(() => undefined);
        } else {
          void win.loadFile(target.path, { query: target.query }).catch(() => undefined);
        }
      }
    } catch (error) {
      if (created === 0) {
        this.#session = null;
        return null;
      }
      this.#finishSession(
        session,
        screenshotErrorResult(
          'overlay-failed',
          error instanceof Error ? error.message : String(error),
        ),
        true,
      );
    }
    if (created === 0) {
      this.#session = null;
      return null;
    }
    // 创建途中出错已由 #finishSession 收口（已 settle 的会话不再挂超时器）。
    if (session.settled) return promise;
    // 会话级超时兜底：preload 未注入 / 渲染层无响应 / window.kepcup 缺失时，
    // 主进程仍会在超时后关掉 overlay 并返回 overlay-failed，避免 busy 永不释放。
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
    return promise;
  }

  #configFor(senderId: number): ScreenshotOverlayConfig | null {
    return this.#session?.configs.get(senderId) ?? null;
  }

  #handleOverlayDone(senderId: number, raw: unknown): void {
    const session = this.#session;
    if (session === null || session.settled) return;
    const config = session.configs.get(senderId);
    if (!session.windows.has(senderId) || config === undefined) return;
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
    if (this.#session === session) this.#session = null;
    const windows = [...session.windows.values()];
    session.windows.clear();
    session.configs.clear();
    for (const win of windows) {
      if (!win.isDestroyed()) win.close();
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
