import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import {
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
  SCREENSHOT_PNG_DATA_URL_PREFIX,
} from './screenshot-capture';
import type { ScreenshotWindowCandidate } from './screenshot-capture';

const h = vi.hoisted(() => {
  class FakeEmitter {
    #listeners = new Map<string, Set<(...args: never[]) => void>>();
    on(event: string, listener: (...args: never[]) => void): this {
      const set = this.#listeners.get(event) ?? new Set();
      set.add(listener);
      this.#listeners.set(event, set);
      return this;
    }
    once(event: string, listener: (...args: never[]) => void): this {
      const wrapper = (...args: never[]): void => {
        this.off(event, wrapper);
        listener(...args);
      };
      return this.on(event, wrapper);
    }
    off(event: string, listener: (...args: never[]) => void): this {
      this.#listeners.get(event)?.delete(listener);
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      const set = this.#listeners.get(event);
      if (set === undefined) return false;
      for (const listener of [...set]) {
        (listener as (...values: unknown[]) => void)(...args);
      }
      return true;
    }
  }

  class FakeWebContents extends FakeEmitter {
    id: number;
    constructor(id: number) {
      super();
      this.id = id;
    }
    setWindowOpenHandler(_handler: () => { action: string }): void {}
    send(channel: string, ...args: unknown[]): void {
      state.sent.push({ wcId: this.id, channel, args });
    }
  }

  const state = {
    displays: [] as Array<Record<string, unknown>>,
    sources: [] as Array<Record<string, unknown>>,
    mediaStatus: 'granted' as string,
    windows: [] as FakeBrowserWindow[],
    ipcHandle: new Map<
      string,
      (event: { sender: { id: number } }, ...args: unknown[]) => unknown
    >(),
    ipcOn: new Map<string, (event: { sender: { id: number } }, ...args: unknown[]) => void>(),
    getSourcesImpl: null as null | (() => Promise<Array<Record<string, unknown>>>),
    getSourcesCalls: 0,
    getSourcesOptions: [] as Array<Record<string, unknown>>,
    /** nativeImage 探测样例返回的位图通道顺序（null = 探测失败，回落 toDataURL）。 */
    nativeBitmapFormat: null as 'bgra' | 'rgba' | null,
    sent: [] as Array<{ wcId: number; channel: string; args: unknown[] }>,
    screenListeners: new Map<string, Set<(...args: unknown[]) => void>>(),
    saveDialogResult: { canceled: false, filePath: '/tmp/pictures/shot.png' } as {
      canceled: boolean;
      filePath?: string;
    },
    failWindowCreation: false,
    failLoad: false,
    writtenFiles: [] as Array<{ path: string; size: number }>,
    messageBoxes: [] as Array<Record<string, unknown>>,
  };

  class FakeBrowserWindow extends FakeEmitter {
    static nextWindowId = 1;
    static nextWebContentsId = 100;
    id: number;
    webContents: FakeWebContents;
    destroyed = false;
    focused = 0;
    minimized = false;
    visible = false;
    showCount = 0;
    shownInactive = 0;
    bounds: { x: number; y: number; width: number; height: number };
    options: Record<string, unknown>;
    loaded: { url?: string; file?: string; options?: unknown } | null = null;
    constructor(options: Record<string, unknown>) {
      super();
      if (state.failWindowCreation) throw new Error('window creation failed');
      this.options = options;
      this.id = FakeBrowserWindow.nextWindowId++;
      this.webContents = new FakeWebContents(FakeBrowserWindow.nextWebContentsId++);
      this.bounds = {
        x: Number(options['x'] ?? 0),
        y: Number(options['y'] ?? 0),
        width: Number(options['width'] ?? 0),
        height: Number(options['height'] ?? 0),
      };
      state.windows.push(this);
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isMinimized(): boolean {
      return this.minimized;
    }
    restore(): void {
      this.minimized = false;
    }
    focus(): void {
      this.focused += 1;
    }
    close(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
    destroy(): void {
      this.close();
    }
    hide(): void {
      this.visible = false;
    }
    isVisible(): boolean {
      return this.visible;
    }
    setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...bounds };
    }
    getBounds(): { x: number; y: number; width: number; height: number } {
      return { ...this.bounds };
    }
    show(): void {
      this.visible = true;
      this.showCount += 1;
    }
    showInactive(): void {
      this.visible = true;
      this.shownInactive += 1;
    }
    visibleOnAllWorkspaces: Array<{ visible: boolean; options: Record<string, unknown> }> = [];
    setVisibleOnAllWorkspaces(visible: boolean, options?: Record<string, unknown>): void {
      this.visibleOnAllWorkspaces.push({ visible, options: { ...(options ?? {}) } });
    }
    setAlwaysOnTop(): void {}
    loadURL(url: string): Promise<void> {
      this.loaded = { url };
      if (!state.failLoad) {
        setTimeout(() => {
          if (!this.destroyed) this.webContents.emit('did-finish-load');
        }, 0);
      }
      return Promise.resolve();
    }
    loadFile(file: string, options?: Record<string, unknown>): Promise<void> {
      this.loaded = { file, options };
      if (!state.failLoad) {
        setTimeout(() => {
          if (!this.destroyed) this.webContents.emit('did-finish-load');
        }, 0);
      }
      return Promise.resolve();
    }
  }

  const reset = (): void => {
    state.displays = [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        workArea: { x: 0, y: 0, width: 800, height: 600 },
        size: { width: 800, height: 600 },
        scaleFactor: 1,
      },
    ];
    const thumbnail = {
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      toDataURL: () => 'data:image/png;base64,AAAA',
      toBitmap: () => Buffer.alloc(0),
    };
    state.sources = [{ display_id: '1', name: 'Screen 1', thumbnail }];
    state.mediaStatus = 'granted';
    state.windows.length = 0;
    state.ipcHandle.clear();
    state.ipcOn.clear();
    state.getSourcesImpl = null;
    state.getSourcesCalls = 0;
    state.getSourcesOptions = [];
    state.nativeBitmapFormat = null;
    state.sent = [];
    state.screenListeners.clear();
    state.saveDialogResult = { canceled: false, filePath: '/tmp/pictures/shot.png' };
    state.failWindowCreation = false;
    state.failLoad = false;
    state.writtenFiles = [];
    state.messageBoxes = [];
    FakeBrowserWindow.nextWindowId = 1;
    FakeBrowserWindow.nextWebContentsId = 100;
  };

  return { FakeBrowserWindow, FakeWebContents, state, reset };
});

vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => '/tmp/pictures' },
  BrowserWindow: h.FakeBrowserWindow,
  desktopCapturer: {
    getSources: (opts: unknown) => {
      h.state.getSourcesCalls += 1;
      h.state.getSourcesOptions.push({ ...(opts as Record<string, unknown>) });
      return h.state.getSourcesImpl === null
        ? Promise.resolve(h.state.sources)
        : h.state.getSourcesImpl();
    },
  },
  nativeImage: {
    createFromBuffer: () => ({
      toBitmap: () => {
        if (h.state.nativeBitmapFormat === 'bgra') {
          return Buffer.from([0x56, 0x34, 0x12, 0xff]);
        }
        if (h.state.nativeBitmapFormat === 'rgba') {
          return Buffer.from([0x12, 0x34, 0x56, 0xff]);
        }
        return Buffer.from([1, 2, 3, 0xff]);
      },
    }),
  },
  dialog: {
    showSaveDialog: () => Promise.resolve(h.state.saveDialogResult),
    showMessageBox: (parentOrOptions: unknown, maybeOptions?: unknown) => {
      h.state.messageBoxes.push((maybeOptions ?? parentOrOptions) as Record<string, unknown>);
      return Promise.resolve({ response: 0 });
    },
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: { sender: { id: number } }, ...args: unknown[]) => unknown,
    ) => {
      h.state.ipcHandle.set(channel, handler);
    },
    on: (
      channel: string,
      handler: (event: { sender: { id: number } }, ...args: unknown[]) => void,
    ) => {
      h.state.ipcOn.set(channel, handler);
    },
  },
  screen: {
    getAllDisplays: () => h.state.displays,
    getDisplayNearestPoint: () => h.state.displays[0],
    getCursorScreenPoint: () => ({ x: 400, y: 300 }),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const set = h.state.screenListeners.get(event) ?? new Set();
      set.add(listener);
      h.state.screenListeners.set(event, set);
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      h.state.screenListeners.get(event)?.delete(listener);
    },
  },
  systemPreferences: {
    getMediaAccessStatus: () => h.state.mediaStatus,
  },
}));

import { ScreenshotHost } from './screenshot-host';

type FakeWindow = InstanceType<typeof h.FakeBrowserWindow>;

const hosts: ScreenshotHost[] = [];
const WINDOWS: ScreenshotWindowCandidate[] = [
  {
    ownerName: 'Safari',
    title: 'Example',
    bounds: { x: 10, y: 20, width: 300, height: 200 },
  },
];

beforeEach(() => {
  h.reset();
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

function makeEnumerator(listImpl?: () => Promise<ScreenshotWindowCandidate[]>) {
  const list = vi.fn(listImpl ?? (() => Promise.resolve(WINDOWS)));
  const prewarm = vi.fn();
  const dispose = vi.fn();
  return { list, prewarm, dispose, enumerator: { list, prewarm, dispose } };
}

function makeHost(
  parent: FakeWindow,
  extra: Partial<ConstructorParameters<typeof ScreenshotHost>[0]> = {},
): ScreenshotHost {
  const host = new ScreenshotHost({
    preloadPath: '/preload/index.cjs',
    rendererIndexPath: '/renderer/index.html',
    isPackaged: true,
    getParentWindow: () => parent as unknown as BrowserWindow,
    getPicturesDir: () => '/tmp/pictures',
    writeFile: (path, data) => {
      h.state.writtenFiles.push({ path, size: data.length });
      return Promise.resolve();
    },
    showSaveDialog: () => Promise.resolve(h.state.saveDialogResult),
    windowEnumerator: makeEnumerator().enumerator,
    ...extra,
  });
  host.registerIpc();
  hosts.push(host);
  return host;
}

function invoke(channel: string, senderId: number, ...args: unknown[]): unknown {
  const handler = h.state.ipcHandle.get(channel);
  if (handler === undefined) throw new Error(`${channel} not registered`);
  return handler({ sender: { id: senderId } }, ...args);
}

function emit(channel: string, senderId: number, ...args: unknown[]): void {
  const handler = h.state.ipcOn.get(channel);
  if (handler === undefined) throw new Error(`${channel} not registered`);
  handler({ sender: { id: senderId } }, ...args);
}

function capture(parent: FakeWindow): Promise<unknown> {
  return Promise.resolve(invoke(SCREENSHOT_CHANNEL_CAPTURE, parent.webContents.id));
}

function overlayWindows(): FakeWindow[] {
  return h.state.windows.filter((win) => {
    const query = (win.loaded?.options as { query?: Record<string, string> } | undefined)?.query;
    return query?.['kcWindow'] === 'screenshot';
  });
}

function pinWindows(): FakeWindow[] {
  return h.state.windows.filter((win) => {
    const query = (win.loaded?.options as { query?: Record<string, string> } | undefined)?.query;
    return query?.['kcWindow'] === 'screenshot-pin';
  });
}

function sentFor(wcId: number, channel: string): unknown[] {
  return h.state.sent.filter((m) => m.wcId === wcId && m.channel === channel).map((m) => m.args[0]);
}

function pngDataUrl(width: number, height: number): string {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return `${SCREENSHOT_PNG_DATA_URL_PREFIX}${header.toString('base64')}`;
}

async function startCaptureWithOverlay(parent: FakeWindow): Promise<{
  pending: Promise<unknown>;
  overlay: FakeWindow;
}> {
  const pending = capture(parent);
  await vi.waitFor(() => expect(overlayWindows().length).toBe(1));
  return { pending, overlay: overlayWindows()[0]! };
}

/** 复用已有池窗口再开一次截图（等到新一轮 begin 已发出）。 */
async function startNextCapture(
  parent: FakeWindow,
  overlay: FakeWindow,
  expectedBeginCount: number,
): Promise<{ pending: Promise<unknown> }> {
  const pending = capture(parent);
  await vi.waitFor(() =>
    expect(sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN).length).toBe(
      expectedBeginCount,
    ),
  );
  // 包一层对象返回：async 函数直接 return 一个 Promise 会把「截图会话结算」一起 await 掉。
  return { pending };
}

describe('ScreenshotHost（主进程截图宿主）', () => {
  it('screenshot:capture 只接受主窗口来源：次级窗口返回 unsupported 且不弹 overlay', async () => {
    const parent = new h.FakeBrowserWindow({});
    const host = makeHost(parent);

    const rejected = await invoke(SCREENSHOT_CHANNEL_CAPTURE, 9999);
    expect(rejected).toEqual({
      ok: false,
      canceled: false,
      errorCode: 'unsupported',
      message: 'screenshot is only available from the main window',
    });
    expect(h.state.windows.length).toBe(1);

    const pending = capture(parent);
    await vi.waitFor(() => expect(overlayWindows().length).toBe(1));
    host.dispose();
    await expect(pending).resolves.toEqual({ ok: false, canceled: true });
  });

  it('主窗口不存在时也拒绝截图', async () => {
    const host = new ScreenshotHost({
      preloadPath: '/preload/index.cjs',
      rendererIndexPath: '/renderer/index.html',
      isPackaged: true,
      getParentWindow: () => null,
    });
    host.registerIpc();
    hosts.push(host);
    await expect(Promise.resolve(invoke(SCREENSHOT_CHANNEL_CAPTURE, 1))).resolves.toMatchObject({
      ok: false,
      errorCode: 'unsupported',
    });
    expect(h.state.windows.length).toBe(0);
  });

  it('overlay 渲染进程崩溃 → overlay-failed 收口，销毁池窗口并释放 busy', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, { sessionTimeoutMs: 5000 });
    const { pending, overlay } = await startCaptureWithOverlay(parent);
    await vi.waitFor(() =>
      expect(sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN).length).toBe(1),
    );

    overlay.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await expect(pending).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'overlay-failed',
    });
    expect(overlay.isDestroyed()).toBe(true);
    expect(parent.focused).toBe(1);

    // busy 已释放：下一次 capture 能重新创建 overlay。
    const second = capture(parent);
    await vi.waitFor(() => expect(overlayWindows().length).toBe(2), { interval: 2 });
    const overlay2 = overlayWindows()[1]!;
    emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay2.webContents.id, { kind: 'cancel' });
    await expect(second).resolves.toEqual({ ok: false, canceled: true });
  });

  it('overlay 一直不响应时按会话超时收口并释放 busy', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, { sessionTimeoutMs: 80 });
    const { pending, overlay } = await startCaptureWithOverlay(parent);

    await expect(pending).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'overlay-failed',
    });
    // 超时只隐藏、保留预热窗口（不销毁）。
    expect(overlay.isDestroyed()).toBe(false);
    expect(overlay.isVisible()).toBe(false);

    const second = capture(parent);
    await vi.waitFor(
      () =>
        expect(sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN).length).toBe(2),
      { interval: 2 },
    );
    emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
    await expect(second).resolves.toEqual({ ok: false, canceled: true });
  });

  it('overlay 兜底 show 后渲染层一直不 ready：按 overlay-failed 提前收口并恢复主窗口焦点', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, {
      sessionTimeoutMs: 5000,
      overlayReadyFallbackMs: 5,
      overlayActiveTimeoutMs: 40,
    });
    const { pending, overlay } = await startCaptureWithOverlay(parent);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'overlay-failed',
      message: 'screenshot overlay did not become ready',
    });
    // 兜底 show 过（随后因未 ready 被收口隐藏）
    expect(overlay.showCount).toBe(1);
    expect(overlay.isVisible()).toBe(false);
    expect(parent.focused).toBe(1);
  });

  it('overlay 在 active 超时前回报 ready：超时定时器被取消，会话继续', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, {
      sessionTimeoutMs: 5000,
      overlayReadyFallbackMs: 5,
      overlayActiveTimeoutMs: 400,
    });
    const { pending, overlay } = await startCaptureWithOverlay(parent);
    // Windows CI 上定时器 / 事件循环调度较慢：轮询等可见（而不是固定 25ms 一次性断言）。
    const visibleDeadline = Date.now() + 350;
    while (!overlay.isVisible() && Date.now() < visibleDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(overlay.isVisible()).toBe(true);
    emit(SCREENSHOT_CHANNEL_OVERLAY_READY, overlay.webContents.id);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(settled).toBe(false);
    emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
    await expect(pending).resolves.toEqual({ ok: false, canceled: true });
  });

  it('未预热直接 capture 也会注册显示器监听：新增显示器补建池窗口', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent);
    const { pending, overlay } = await startCaptureWithOverlay(parent);
    const added = {
      id: 9,
      bounds: { x: 800, y: 0, width: 640, height: 480 },
      workArea: { x: 800, y: 0, width: 640, height: 480 },
      size: { width: 640, height: 480 },
      scaleFactor: 1,
    };
    h.state.displays = [...h.state.displays, added];
    for (const listener of h.state.screenListeners.get('display-added') ?? []) listener({}, added);
    expect(overlayWindows().length).toBe(2);
    emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
    await expect(pending).resolves.toEqual({ ok: false, canceled: true });
  });

  it('overlay 回传合法选区：通过载荷与截屏边界校验并返回 PNG', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, { sessionTimeoutMs: 5000 });
    const { pending, overlay } = await startCaptureWithOverlay(parent);
    const png = pngDataUrl(100, 50);

    emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, {
      kind: 'selection',
      rect: { x: 10, y: 20, width: 100, height: 50 },
      pngDataUrl: png,
      width: 100,
      height: 50,
    });
    await expect(pending).resolves.toEqual({
      ok: true,
      dataUrl: png,
      width: 100,
      height: 50,
    });
    expect(overlay.isDestroyed()).toBe(false);
    expect(sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_END).length).toBe(1);
  });

  it('overlay 回传越出截屏尺寸的选区：拒绝并按 capture-failed 收口', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, { sessionTimeoutMs: 5000 });
    const { pending, overlay } = await startCaptureWithOverlay(parent);

    emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, {
      kind: 'selection',
      rect: { x: 790, y: 0, width: 100, height: 50 },
      pngDataUrl: pngDataUrl(100, 50),
      width: 100,
      height: 50,
    });
    await expect(pending).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'capture-failed',
    });
  });

  it('dispose 在抓屏（getSources）在途时短路：不再创建 overlay', async () => {
    const parent = new h.FakeBrowserWindow({});
    const host = makeHost(parent);
    let resolveSources: ((sources: Array<Record<string, unknown>>) => void) | null = null;
    h.state.getSourcesImpl = () =>
      new Promise((resolve) => {
        resolveSources = resolve;
      });
    const pending = capture(parent);
    await vi.waitFor(() => expect(resolveSources).not.toBeNull());
    host.dispose();
    resolveSources!(h.state.sources);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'unsupported',
    });
    expect(h.state.windows.length).toBe(1);
  });

  describe('预热常驻与窗口复用', () => {
    it('prewarm 预创建隐藏 overlay 并预热抓屏/枚举；capture 复用同一窗口', async () => {
      const parent = new h.FakeBrowserWindow({});
      const enumerator = makeEnumerator();
      const host = makeHost(parent, { windowEnumerator: enumerator.enumerator });
      await host.prewarm();
      expect(enumerator.prewarm).toHaveBeenCalledTimes(1);
      expect(h.state.getSourcesCalls).toBe(1);
      expect(overlayWindows().length).toBe(1);
      const warm = overlayWindows()[0]!;
      expect(warm.isVisible()).toBe(false);
      expect(warm.loaded?.options).toMatchObject({
        query: { kcWindow: 'screenshot' },
      });

      const pending = capture(parent);
      await vi.waitFor(() =>
        expect(sentFor(warm.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN).length).toBe(1),
      );
      // 复用预热窗口：没有新建第二个 overlay。
      expect(overlayWindows().length).toBe(1);
      const begin = sentFor(warm.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN)[0] as Record<
        string,
        unknown
      >;
      expect(begin).toMatchObject({
        displayId: 1,
        displayBounds: { x: 0, y: 0, width: 800, height: 600 },
        displayScaleFactor: 1,
        imageWidth: 800,
        imageHeight: 600,
        // 位图探测不可用时回落到 NativeImage.toDataURL（mock 返回值）。
        dataUrl: 'data:image/png;base64,AAAA',
      });

      // overlay 渲染首帧后发 ready → 窗口显示并聚焦（光标所在屏）。
      expect(warm.isVisible()).toBe(false);
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, warm.webContents.id);
      expect(warm.isVisible()).toBe(true);
      expect(warm.focused).toBe(1);

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, warm.webContents.id, { kind: 'cancel' });
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
      expect(warm.isVisible()).toBe(false);
      expect(warm.isDestroyed()).toBe(false);

      // 第二次截图仍复用同一个窗口。
      const second = capture(parent);
      await vi.waitFor(() =>
        expect(sentFor(warm.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN).length).toBe(2),
      );
      expect(overlayWindows().length).toBe(1);
      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, warm.webContents.id, { kind: 'cancel' });
      await expect(second).resolves.toEqual({ ok: false, canceled: true });
    });

    it('macOS：overlay 与钉图窗不翻转进程类型（skipTransformProcessType），避免 Dock 图标消失', async () => {
      const parent = new h.FakeBrowserWindow({});
      const host = makeHost(parent);
      await host.prewarm();
      const overlay = overlayWindows()[0]!;

      const pending = capture(parent);
      await vi.waitFor(() =>
        expect(sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN).length).toBe(1),
      );
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, overlay.webContents.id);
      expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, {
          pngDataUrl: pngDataUrl(40, 30),
          width: 40,
          height: 30,
        }),
      ).toEqual({ ok: true });
      const pin = pinWindows()[0]!;

      if (process.platform === 'darwin') {
        const expected = [
          {
            visible: true,
            options: { visibleOnFullScreen: true, skipTransformProcessType: true },
          },
        ];
        expect(overlay.visibleOnAllWorkspaces).toEqual(expected);
        expect(pin.visibleOnAllWorkspaces).toEqual(expected);
      }

      invoke(SCREENSHOT_CHANNEL_PIN_CLOSE, pin.webContents.id);
      // 钉图成功即结束本次截图会话（capture 返回取消），无需再发 done。
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
    });

    it('prewarm 重复调用幂等；dispose 销毁池窗口与枚举器', async () => {
      const parent = new h.FakeBrowserWindow({});
      const enumerator = makeEnumerator();
      const host = makeHost(parent, { windowEnumerator: enumerator.enumerator });
      await host.prewarm();
      await host.prewarm();
      expect(h.state.getSourcesCalls).toBe(1);
      expect(overlayWindows().length).toBe(1);
      const warm = overlayWindows()[0]!;
      host.dispose();
      expect(warm.isDestroyed()).toBe(true);
      expect(enumerator.dispose).toHaveBeenCalledTimes(1);
    });

    it('macOS 未授权（not-determined）时 prewarm 不触发抓屏（避免启动弹权限框），但仍预建窗口', async () => {
      h.state.mediaStatus = 'not-determined';
      const parent = new h.FakeBrowserWindow({});
      const host = makeHost(parent);
      await host.prewarm();
      if (process.platform === 'darwin') {
        expect(h.state.getSourcesCalls).toBe(0);
      }
      expect(overlayWindows().length).toBe(1);
    });

    it('prewarm 先建好池窗口、再按整屏物理尺寸预热抓屏（抓屏挂起也不挡池窗口）', async () => {
      h.state.displays = [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          workArea: { x: 0, y: 0, width: 800, height: 600 },
          size: { width: 800, height: 600 },
          scaleFactor: 2,
        },
      ];
      let resolveSources: ((sources: Array<Record<string, unknown>>) => void) | null = null;
      h.state.getSourcesImpl = () =>
        new Promise((resolve) => {
          resolveSources = resolve;
        });
      const parent = new h.FakeBrowserWindow({});
      const host = makeHost(parent);
      const warming = host.prewarm();
      // 抓屏预热还挂着，池窗口必须已经建好（点击截图不会退化为按需建窗 + 加载整页）。
      await vi.waitFor(() => expect(overlayWindows().length).toBe(1));
      await vi.waitFor(() => expect(resolveSources).not.toBeNull());
      // 预热抓屏请求的是整屏物理像素（不是 1×1 的捷径）。
      expect(h.state.getSourcesOptions[0]).toMatchObject({
        types: ['screen'],
        thumbnailSize: { width: 1600, height: 1200 },
      });
      resolveSources!(h.state.sources);
      await expect(warming).resolves.toBeUndefined();
    });

    it('预热后显示器被全部移除（休眠 / 断开）再接入：display-added 仍补建池窗口', async () => {
      const parent = new h.FakeBrowserWindow({});
      const host = makeHost(parent);
      await host.prewarm();
      expect(overlayWindows().filter((win) => !win.isDestroyed()).length).toBe(1);

      const removed = h.state.displays[0]!;
      h.state.displays = [];
      for (const listener of h.state.screenListeners.get('display-removed') ?? []) {
        listener({}, removed);
      }
      expect(overlayWindows().filter((win) => !win.isDestroyed()).length).toBe(0);

      const added = {
        id: 5,
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        workArea: { x: 0, y: 0, width: 1280, height: 800 },
        size: { width: 1280, height: 800 },
        scaleFactor: 1,
      };
      h.state.displays = [added];
      for (const listener of h.state.screenListeners.get('display-added') ?? []) {
        listener({}, added);
      }
      const alive = overlayWindows().filter((win) => !win.isDestroyed());
      expect(alive.length).toBe(1);
      expect(alive[0]!.bounds.width).toBe(1280);
    });

    it('抓屏编码走原始位图异步 PNG 编码（探测到 BGRA 时换序为 RGBA）', async () => {
      h.state.nativeBitmapFormat = 'bgra';
      const width = 800;
      const height = 600;
      const pixels = Buffer.alloc(width * height * 4);
      // 首像素 BGRA：B=0x30, G=0x20, R=0x10, A=0xff
      pixels[0] = 0x30;
      pixels[1] = 0x20;
      pixels[2] = 0x10;
      pixels[3] = 0xff;
      const thumbnail = {
        isEmpty: () => false,
        getSize: () => ({ width, height }),
        toDataURL: () => 'data:image/png;base64,AAAA',
        toBitmap: () => pixels,
      };
      h.state.sources = [{ display_id: '1', name: 'Screen 1', thumbnail }];
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent);
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      await vi.waitFor(() =>
        expect(sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN).length).toBe(1),
      );
      const begin = sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_BEGIN)[0] as {
        dataUrl: string;
        imageWidth: number;
        imageHeight: number;
      };
      expect(begin.imageWidth).toBe(width);
      expect(begin.imageHeight).toBe(height);
      expect(begin.dataUrl).not.toBe('data:image/png;base64,AAAA');
      expect(begin.dataUrl.startsWith(SCREENSHOT_PNG_DATA_URL_PREFIX)).toBe(true);
      const png = Buffer.from(begin.dataUrl.slice(SCREENSHOT_PNG_DATA_URL_PREFIX.length), 'base64');
      expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
      expect(png.readUInt32BE(16)).toBe(width);
      expect(png.readUInt32BE(20)).toBe(height);
      // IHDR 尺寸 / 位深 / 颜色类型：8-bit RGBA。
      expect([...png.subarray(24, 29)]).toEqual([8, 6, 0, 0, 0]);
      // 解码回来首像素应为 RGBA = R 0x10, G 0x20, B 0x30, A 0xff。
      const idatLength = png.readUInt32BE(33);
      const idat = png.subarray(41, 41 + idatLength);
      const raw = inflateSync(idat);
      expect(raw[0]).toBe(0);
      expect([...raw.subarray(1, 5)]).toEqual([0x10, 0x20, 0x30, 0xff]);

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
    });

    it('预热创建失败时降级为 capture 按需创建', async () => {
      const parent = new h.FakeBrowserWindow({});
      const host = makeHost(parent);
      h.state.failWindowCreation = true;
      await expect(host.prewarm()).resolves.toBeUndefined();
      expect(overlayWindows().length).toBe(0);
      h.state.failWindowCreation = false;

      const pending = capture(parent);
      await vi.waitFor(() => expect(overlayWindows().length).toBe(1));
      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlayWindows()[0]!.webContents.id, {
        kind: 'cancel',
      });
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
    });

    it('多显示器：按屏预创建；显示器移除销毁对应窗口、新增补建、缩放变化同步 bounds', async () => {
      h.state.displays = [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          workArea: { x: 0, y: 0, width: 800, height: 600 },
          size: { width: 800, height: 600 },
          scaleFactor: 1,
        },
        {
          id: 2,
          bounds: { x: 800, y: 0, width: 1000, height: 700 },
          workArea: { x: 800, y: 0, width: 1000, height: 700 },
          size: { width: 1000, height: 700 },
          scaleFactor: 1,
        },
      ];
      const parent = new h.FakeBrowserWindow({});
      const host = makeHost(parent);
      await host.prewarm();
      expect(overlayWindows().length).toBe(2);
      const second = overlayWindows()[1]!;

      // 缩放变化：同步池窗口 bounds。
      const moved = {
        ...h.state.displays[1]!,
        bounds: { x: 800, y: 10, width: 900, height: 700 },
        workArea: { x: 800, y: 10, width: 900, height: 700 },
      };
      h.state.displays = [h.state.displays[0]!, moved];
      for (const listener of h.state.screenListeners.get('display-metrics-changed') ?? []) {
        listener({}, moved);
      }
      expect(second.getBounds()).toEqual({ x: 800, y: 10, width: 900, height: 700 });

      // 移除显示器 2：销毁对应池窗口。
      const removed = moved;
      h.state.displays = [h.state.displays[0]!];
      for (const listener of h.state.screenListeners.get('display-removed') ?? []) {
        listener({}, removed);
      }
      expect(second.isDestroyed()).toBe(true);
      expect(overlayWindows().filter((win) => !win.isDestroyed()).length).toBe(1);

      // 新增显示器 3：补建隐藏窗口。
      const added = {
        id: 3,
        bounds: { x: 0, y: 600, width: 640, height: 480 },
        workArea: { x: 0, y: 600, width: 640, height: 480 },
        size: { width: 640, height: 480 },
        scaleFactor: 1,
      };
      h.state.displays = [h.state.displays[0]!, added];
      for (const listener of h.state.screenListeners.get('display-added') ?? []) {
        listener({}, added);
      }
      const alive = overlayWindows().filter((win) => !win.isDestroyed());
      expect(alive.length).toBe(2);
      expect(alive.some((win) => win.bounds.y === 600)).toBe(true);
    });
  });

  describe('overlay 辅助 IPC：窗口列表 / 保存 / 钉图', () => {
    it('窗口列表只接受当前活跃 overlay 窗口的调用', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent);
      const { pending, overlay } = await startCaptureWithOverlay(parent);

      await expect(
        Promise.resolve(invoke(SCREENSHOT_CHANNEL_OVERLAY_WINDOWS, 9999)),
      ).resolves.toEqual([]);
      const result = await invoke(SCREENSHOT_CHANNEL_OVERLAY_WINDOWS, overlay.webContents.id);
      expect(result).toEqual(WINDOWS);

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
      // 会话结束后不再返回应用窗口列表。
      await expect(
        Promise.resolve(invoke(SCREENSHOT_CHANNEL_OVERLAY_WINDOWS, overlay.webContents.id)),
      ).resolves.toEqual([]);
    });

    it('保存：校验来源与 PNG 载荷，写文件成功 / 取消 / 非法载荷', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent);
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      const payload = { pngDataUrl: pngDataUrl(100, 50), width: 100, height: 50 };

      // 非活跃 overlay 来源拒绝。
      await expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, 9999, payload)).resolves.toMatchObject({
        ok: false,
        canceled: false,
      });

      // 非法载荷（尺寸与 PNG 头不一致）拒绝，不弹保存框。
      await expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, {
          pngDataUrl: pngDataUrl(100, 50),
          width: 99,
          height: 50,
        }),
      ).resolves.toMatchObject({ ok: false, canceled: false });

      const saved = await invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload);
      expect(saved).toEqual({ ok: true, path: '/tmp/pictures/shot.png' });
      expect(h.state.writtenFiles).toEqual([{ path: '/tmp/pictures/shot.png', size: 24 }]);

      // 没带 .png 后缀自动补全。
      h.state.saveDialogResult = { canceled: false, filePath: '/tmp/pictures/foo' };
      const savedNoExt = await invoke(
        SCREENSHOT_CHANNEL_OVERLAY_SAVE,
        overlay.webContents.id,
        payload,
      );
      expect(savedNoExt).toEqual({ ok: true, path: '/tmp/pictures/foo.png' });

      // 取消保存。
      h.state.saveDialogResult = { canceled: true };
      await expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload),
      ).resolves.toEqual({ ok: false, canceled: true });

      // 保存不会结束截图会话。
      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
    });

    it('保存：弹保存框前临时隐藏 overlay，成功 / 取消 / 写失败都恢复显示', async () => {
      const parent = new h.FakeBrowserWindow({});
      let overlayRef: FakeWindow | null = null;
      let visibleDuringDialog: boolean | null = null;
      let failWrite = false;
      const host = makeHost(parent, {
        showSaveDialog: () => {
          visibleDuringDialog = overlayRef?.isVisible() ?? null;
          return Promise.resolve(h.state.saveDialogResult);
        },
        writeFile: () => {
          if (failWrite) return Promise.reject(new Error('disk full'));
          return Promise.resolve();
        },
      });
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      overlayRef = overlay;
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, overlay.webContents.id);
      expect(overlay.isVisible()).toBe(true);
      const payload = { pngDataUrl: pngDataUrl(100, 50), width: 100, height: 50 };

      const saved = await invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload);
      expect(saved).toEqual({ ok: true, path: '/tmp/pictures/shot.png' });
      expect(visibleDuringDialog).toBe(false);
      expect(overlay.isVisible()).toBe(true);

      h.state.saveDialogResult = { canceled: true };
      await expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload),
      ).resolves.toEqual({ ok: false, canceled: true });
      expect(visibleDuringDialog).toBe(false);
      expect(overlay.isVisible()).toBe(true);

      failWrite = true;
      h.state.saveDialogResult = { canceled: false, filePath: '/tmp/pictures/fail' };
      await expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload),
      ).resolves.toMatchObject({ ok: false, canceled: false, error: 'disk full' });
      expect(visibleDuringDialog).toBe(false);
      expect(overlay.isVisible()).toBe(true);

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
      void host;
    });

    it('保存框打开期间会话结束：保存返回后不再把已收口的 overlay 重新显示', async () => {
      const parent = new h.FakeBrowserWindow({});
      let resolveDialog: ((value: { canceled: boolean; filePath?: string }) => void) | null = null;
      makeHost(parent, {
        showSaveDialog: () =>
          new Promise((resolve) => {
            resolveDialog = resolve;
          }),
      });
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, overlay.webContents.id);
      expect(overlay.isVisible()).toBe(true);
      const payload = { pngDataUrl: pngDataUrl(100, 50), width: 100, height: 50 };
      const saving = invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload);
      await vi.waitFor(() => expect(resolveDialog).not.toBeNull());
      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
      expect(overlay.isVisible()).toBe(false);
      resolveDialog!({ canceled: true });
      await expect(saving).resolves.toEqual({ ok: false, canceled: true });
      expect(overlay.isVisible()).toBe(false);
    });

    it('钉图成功立刻结束截图会话（等同放弃截图）；失败保留框选状态', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent);
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, overlay.webContents.id);
      expect(overlay.isVisible()).toBe(true);
      const payload = { pngDataUrl: pngDataUrl(40, 30), width: 40, height: 30 };

      // 非法钉图载荷：失败不结束会话。
      expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, {
          pngDataUrl: pngDataUrl(40, 30),
          width: 1,
          height: 30,
        }),
      ).toMatchObject({ ok: false });
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      expect(overlay.isVisible()).toBe(true);

      // 成功：立刻结束会话（capture 返回 canceled、隐藏 overlay、还焦点），钉图窗保留。
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
      expect(overlay.isVisible()).toBe(false);
      expect(parent.focused).toBe(1);
      expect(pinWindows().length).toBe(1);
      expect(sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_END).length).toBe(1);
      // 会话已结束：同一窗口不再接受钉图。
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toMatchObject(
        { ok: false, error: 'no active screenshot session' },
      );
    });

    it('钉图：创建置顶钉图窗，init 只返回给钉图窗口，close 关闭窗口，dispose 清理', async () => {
      const parent = new h.FakeBrowserWindow({});
      const host = makeHost(parent);
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      const payload = { pngDataUrl: pngDataUrl(400, 300), width: 400, height: 300 };

      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, 9999, payload)).toMatchObject({ ok: false });
      expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, {
          pngDataUrl: pngDataUrl(400, 300),
          width: 1,
          height: 300,
        }),
      ).toMatchObject({ ok: false });

      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const pins = pinWindows();
      expect(pins.length).toBe(1);
      const pin = pins[0]!;
      expect(pin.options['frame']).toBe(false);
      expect(pin.options['alwaysOnTop']).toBe(true);
      expect(pin.options['width']).toBe(400);
      expect(pin.options['height']).toBe(300);
      // 首帧：渲染层报 ready 之前不显示，避免先露背景。
      expect(pin.isVisible()).toBe(false);
      emit(SCREENSHOT_CHANNEL_PIN_READY, pin.webContents.id);
      expect(pin.isVisible()).toBe(true);
      // 显示不抢回焦点（showInactive），主窗口保持键盘焦点。
      expect(pin.shownInactive).toBe(1);
      expect(pin.showCount).toBe(0);
      // 非钉图窗口的 ready 不会误显示任何窗口。
      emit(SCREENSHOT_CHANNEL_PIN_READY, 9999);

      const init = invoke(SCREENSHOT_CHANNEL_PIN_INIT, pin.webContents.id);
      expect(init).toMatchObject({ width: 400, height: 300, scaleFactor: 1 });
      expect(invoke(SCREENSHOT_CHANNEL_PIN_INIT, 9999)).toBeNull();

      // 钉图成功即结束本次截图会话。
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
      expect(overlay.isVisible()).toBe(false);
      expect(parent.focused).toBe(1);
      expect(
        sentFor(overlay.webContents.id, SCREENSHOT_CHANNEL_OVERLAY_END).length,
      ).toBeGreaterThanOrEqual(1);

      // 第二张钉图：新开一次截图，位置阶梯错开。
      const { pending: pending2 } = await startNextCapture(parent, overlay, 2);
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const pins2 = pinWindows();
      expect(pins2.length).toBe(2);
      expect(pins2[1]!.bounds.x).not.toBe(pin.bounds.x);
      await expect(pending2).resolves.toEqual({ ok: false, canceled: true });

      // close 只关闭发起窗口。
      invoke(SCREENSHOT_CHANNEL_PIN_CLOSE, pin.webContents.id);
      expect(pin.isDestroyed()).toBe(true);
      expect(pins2[1]!.isDestroyed()).toBe(false);

      host.dispose();
      expect(pins2[1]!.isDestroyed()).toBe(true);
    });

    it('钉图：渲染层未回 ready 时按兜底延迟显示；超过 16 张拒绝且失败保留会话可取消', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent, { pinShowFallbackMs: 10 });
      const firstCapture = await startCaptureWithOverlay(parent);
      const overlay = firstCapture.overlay;
      const payload = { pngDataUrl: pngDataUrl(40, 30), width: 40, height: 30 };

      // 每次成功钉图都立刻结束本次会话（放弃截图），下一张需要新开一次截图。
      let pending = firstCapture.pending;
      for (let index = 0; index < 16; index++) {
        if (index > 0) pending = (await startNextCapture(parent, overlay, index + 1)).pending;
        expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
          ok: true,
        });
        await expect(pending).resolves.toEqual({ ok: false, canceled: true });
        expect(pinWindows().length).toBe(index + 1);
      }
      const first = pinWindows()[0]!;
      await vi.waitFor(() => expect(first.isVisible()).toBe(true));

      // 第 17 张：超上限被拒，且失败时保留本次截图的选区 / 会话（不自动收口）。
      const { pending: rejectedPending } = await startNextCapture(parent, overlay, 17);
      const rejected = invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload);
      expect(rejected).toMatchObject({ ok: false });
      expect((rejected as { error: string }).error).toContain('16');
      let settled = false;
      void rejectedPending.then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await expect(rejectedPending).resolves.toEqual({ ok: false, canceled: true });
    });

    it('保存：showSaveDialog 抛错时恢复 overlay 显示并返回错误', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent, {
        showSaveDialog: () => Promise.reject(new Error('dialog failed')),
      });
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, overlay.webContents.id);
      expect(overlay.isVisible()).toBe(true);
      const payload = { pngDataUrl: pngDataUrl(100, 50), width: 100, height: 50 };

      await expect(
        invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload),
      ).resolves.toEqual({ ok: false, canceled: false, error: 'dialog failed' });
      expect(overlay.isVisible()).toBe(true);

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
    });

    it('保存：保存框打开期间 overlay 窗口被销毁，保存返回后不再恢复显示', async () => {
      const parent = new h.FakeBrowserWindow({});
      let resolveDialog: ((value: { canceled: boolean; filePath?: string }) => void) | null = null;
      makeHost(parent, {
        showSaveDialog: () =>
          new Promise((resolve) => {
            resolveDialog = resolve;
          }),
      });
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, overlay.webContents.id);
      const payload = { pngDataUrl: pngDataUrl(100, 50), width: 100, height: 50 };
      const saving = invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, overlay.webContents.id, payload);
      await vi.waitFor(() => expect(resolveDialog).not.toBeNull());

      overlay.destroy();
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
      expect(overlay.isDestroyed()).toBe(true);
      resolveDialog!({ canceled: true });
      await expect(saving).resolves.toEqual({ ok: false, canceled: true });
      expect(overlay.isVisible()).toBe(false);
    });

    it('保存：保存框期间会话结束并开启新会话，旧保存框返回不抢新会话的显示', async () => {
      const parent = new h.FakeBrowserWindow({});
      let resolveDialog: ((value: { canceled: boolean; filePath?: string }) => void) | null = null;
      makeHost(parent, {
        // 不触发 350ms 兜底显示，确保观察的是旧 finally 是否提前 show。
        overlayReadyFallbackMs: 60000,
        showSaveDialog: () =>
          new Promise((resolve) => {
            resolveDialog = resolve;
          }),
      });
      const first = await startCaptureWithOverlay(parent);
      emit(SCREENSHOT_CHANNEL_OVERLAY_READY, first.overlay.webContents.id);
      expect(first.overlay.isVisible()).toBe(true);
      const payload = { pngDataUrl: pngDataUrl(100, 50), width: 100, height: 50 };
      const saving = invoke(SCREENSHOT_CHANNEL_OVERLAY_SAVE, first.overlay.webContents.id, payload);
      await vi.waitFor(() => expect(resolveDialog).not.toBeNull());

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, first.overlay.webContents.id, { kind: 'cancel' });
      await expect(first.pending).resolves.toEqual({ ok: false, canceled: true });
      expect(first.overlay.isVisible()).toBe(false);

      // 同一池窗口复用开启新会话（尚未 ready，窗口保持隐藏）。
      const second = await startCaptureWithOverlay(parent);
      expect(second.overlay).toBe(first.overlay);
      expect(second.overlay.isVisible()).toBe(false);

      resolveDialog!({ canceled: true });
      await expect(saving).resolves.toEqual({ ok: false, canceled: true });
      expect(second.overlay.isVisible()).toBe(false);

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, second.overlay.webContents.id, { kind: 'cancel' });
      await expect(second.pending).resolves.toEqual({ ok: false, canceled: true });
    });

    it('overlay 与钉图窗锁定窗口标题（page-title-updated preventDefault），避免按标题排除工具窗失效', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent);
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      expect(overlay.options['title']).toBe('KepCup Screenshot');
      const overlayEvent = { preventDefault: vi.fn() };
      overlay.webContents.emit('page-title-updated', overlayEvent, 'KepCup');
      expect(overlayEvent.preventDefault).toHaveBeenCalledTimes(1);

      const payload = { pngDataUrl: pngDataUrl(40, 30), width: 40, height: 30 };
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const pin = pinWindows()[0]!;
      expect(pin.options['title']).toBe('KepCup Screenshot');
      const pinEvent = { preventDefault: vi.fn() };
      pin.webContents.emit('page-title-updated', pinEvent, 'KepCup');
      expect(pinEvent.preventDefault).toHaveBeenCalledTimes(1);

      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
    });

    it('钉图：加载失败 / 渲染进程崩溃时关窗收口，不按兜底显示成黑框', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent, { pinShowFallbackMs: 20 });
      const firstCapture = await startCaptureWithOverlay(parent);
      const overlay = firstCapture.overlay;
      const payload = { pngDataUrl: pngDataUrl(40, 30), width: 40, height: 30 };

      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      await expect(firstCapture.pending).resolves.toEqual({ ok: false, canceled: true });
      const first = pinWindows()[0]!;
      first.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', '', true);
      expect(first.isDestroyed()).toBe(true);
      expect(invoke(SCREENSHOT_CHANNEL_PIN_INIT, first.webContents.id)).toBeNull();
      // 异步加载失败：会话已收口也要给用户可见提示（弹警告对话框）。
      expect(h.state.messageBoxes.length).toBe(1);
      expect(h.state.messageBoxes[0]).toMatchObject({ type: 'warning', title: '钉图失败' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(first.isVisible()).toBe(false);

      const { pending: secondPending } = await startNextCapture(parent, overlay, 2);
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      await expect(secondPending).resolves.toEqual({ ok: false, canceled: true });
      const second = pinWindows()[1]!;
      second.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
      expect(second.isDestroyed()).toBe(true);
      expect(h.state.messageBoxes.length).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(second.isVisible()).toBe(false);

      // 子资源加载失败（非主框架）不关窗、不弹提示。
      const { pending: thirdPending } = await startNextCapture(parent, overlay, 3);
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      await expect(thirdPending).resolves.toEqual({ ok: false, canceled: true });
      const third = pinWindows()[2]!;
      third.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', '', false);
      expect(third.isDestroyed()).toBe(false);
      expect(h.state.messageBoxes.length).toBe(2);
      emit(SCREENSHOT_CHANNEL_PIN_READY, third.webContents.id);
      expect(third.isVisible()).toBe(true);
    });

    it('未预热直接用 capture 创建池窗口后，显示器拔插仍会补建池窗口', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent);
      expect(overlayWindows().length).toBe(0);
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      expect(overlayWindows().filter((win) => !win.isDestroyed()).length).toBe(1);
      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });

      const removed = h.state.displays[0]!;
      h.state.displays = [];
      for (const listener of h.state.screenListeners.get('display-removed') ?? []) {
        listener({}, removed);
      }
      expect(overlayWindows().filter((win) => !win.isDestroyed()).length).toBe(0);

      const added = {
        id: 9,
        bounds: { x: 0, y: 0, width: 1024, height: 768 },
        workArea: { x: 0, y: 0, width: 1024, height: 768 },
        size: { width: 1024, height: 768 },
        scaleFactor: 1,
      };
      h.state.displays = [added];
      for (const listener of h.state.screenListeners.get('display-added') ?? []) {
        listener({}, added);
      }
      const alive = overlayWindows().filter((win) => !win.isDestroyed());
      expect(alive.length).toBe(1);
      expect(alive[0]!.bounds.width).toBe(1024);
    });

    it('overlay:init 只在活跃会话内返回当前窗口配置', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent);
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_INIT, 123)).toBeNull();
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      const config = invoke(SCREENSHOT_CHANNEL_OVERLAY_INIT, overlay.webContents.id);
      expect(config).toMatchObject({ imageWidth: 800, imageHeight: 600, displayId: 1 });
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_INIT, 123)).toBeNull();
      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
    });
  });
});
