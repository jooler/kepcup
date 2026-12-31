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
    sent: [] as Array<{ wcId: number; channel: string; args: unknown[] }>,
    screenListeners: new Map<string, Set<(...args: unknown[]) => void>>(),
    saveDialogResult: { canceled: false, filePath: '/tmp/pictures/shot.png' } as {
      canceled: boolean;
      filePath?: string;
    },
    failWindowCreation: false,
    failLoad: false,
    writtenFiles: [] as Array<{ path: string; size: number }>,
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
    setVisibleOnAllWorkspaces(): void {}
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
    };
    state.sources = [{ display_id: '1', name: 'Screen 1', thumbnail }];
    state.mediaStatus = 'granted';
    state.windows.length = 0;
    state.ipcHandle.clear();
    state.ipcOn.clear();
    state.getSourcesImpl = null;
    state.getSourcesCalls = 0;
    state.sent = [];
    state.screenListeners.clear();
    state.saveDialogResult = { canceled: false, filePath: '/tmp/pictures/shot.png' };
    state.failWindowCreation = false;
    state.failLoad = false;
    state.writtenFiles = [];
    FakeBrowserWindow.nextWindowId = 1;
    FakeBrowserWindow.nextWebContentsId = 100;
  };

  return { FakeBrowserWindow, FakeWebContents, state, reset };
});

vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => '/tmp/pictures' },
  BrowserWindow: h.FakeBrowserWindow,
  desktopCapturer: {
    getSources: (_opts: unknown) => {
      h.state.getSourcesCalls += 1;
      return h.state.getSourcesImpl === null
        ? Promise.resolve(h.state.sources)
        : h.state.getSourcesImpl();
    },
  },
  dialog: {
    showSaveDialog: () => Promise.resolve(h.state.saveDialogResult),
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
      overlayActiveTimeoutMs: 80,
    });
    const { pending, overlay } = await startCaptureWithOverlay(parent);
    await new Promise((resolve) => setTimeout(resolve, 25));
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
      // 非钉图窗口的 ready 不会误显示任何窗口。
      emit(SCREENSHOT_CHANNEL_PIN_READY, 9999);

      const init = invoke(SCREENSHOT_CHANNEL_PIN_INIT, pin.webContents.id);
      expect(init).toMatchObject({ width: 400, height: 300, scaleFactor: 1 });
      expect(invoke(SCREENSHOT_CHANNEL_PIN_INIT, 9999)).toBeNull();

      // 第二张钉图：位置阶梯错开。
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const pins2 = pinWindows();
      expect(pins2.length).toBe(2);
      expect(pins2[1]!.bounds.x).not.toBe(pin.bounds.x);

      // close 只关闭发起窗口。
      invoke(SCREENSHOT_CHANNEL_PIN_CLOSE, pin.webContents.id);
      expect(pin.isDestroyed()).toBe(true);
      expect(pins2[1]!.isDestroyed()).toBe(false);

      host.dispose();
      expect(pins2[1]!.isDestroyed()).toBe(true);
      await expect(pending).resolves.toEqual({ ok: false, canceled: true });
    });

    it('钉图：渲染层未回 ready 时按兜底延迟显示；超过 16 张拒绝', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent, { pinShowFallbackMs: 10 });
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      const payload = { pngDataUrl: pngDataUrl(40, 30), width: 40, height: 30 };

      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const first = pinWindows()[0]!;
      expect(first.isVisible()).toBe(false);
      await vi.waitFor(() => expect(first.isVisible()).toBe(true));

      for (let index = 1; index < 16; index++) {
        expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
          ok: true,
        });
      }
      const rejected = invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload);
      expect(rejected).toMatchObject({ ok: false });
      expect((rejected as { error: string }).error).toContain('16');

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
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

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
    });

    it('钉图：加载失败 / 渲染进程崩溃时关窗收口，不按兜底显示成黑框', async () => {
      const parent = new h.FakeBrowserWindow({});
      makeHost(parent, { pinShowFallbackMs: 20 });
      const { pending, overlay } = await startCaptureWithOverlay(parent);
      const payload = { pngDataUrl: pngDataUrl(40, 30), width: 40, height: 30 };

      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const first = pinWindows()[0]!;
      first.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', '', true);
      expect(first.isDestroyed()).toBe(true);
      expect(invoke(SCREENSHOT_CHANNEL_PIN_INIT, first.webContents.id)).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(first.isVisible()).toBe(false);

      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const second = pinWindows()[1]!;
      second.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
      expect(second.isDestroyed()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(second.isVisible()).toBe(false);

      // 子资源加载失败（非主框架）不关窗。
      expect(invoke(SCREENSHOT_CHANNEL_OVERLAY_PIN, overlay.webContents.id, payload)).toEqual({
        ok: true,
      });
      const third = pinWindows()[2]!;
      third.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', '', false);
      expect(third.isDestroyed()).toBe(false);
      emit(SCREENSHOT_CHANNEL_PIN_READY, third.webContents.id);
      expect(third.isVisible()).toBe(true);

      emit(SCREENSHOT_CHANNEL_OVERLAY_DONE, overlay.webContents.id, { kind: 'cancel' });
      await pending;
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
