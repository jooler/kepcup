import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import {
  SCREENSHOT_CHANNEL_CAPTURE,
  SCREENSHOT_CHANNEL_OVERLAY_DONE,
  SCREENSHOT_PNG_DATA_URL_PREFIX,
} from './screenshot-capture';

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
  };

  class FakeBrowserWindow extends FakeEmitter {
    static nextWindowId = 1;
    static nextWebContentsId = 100;
    id: number;
    webContents: FakeWebContents;
    destroyed = false;
    focused = 0;
    minimized = false;
    loaded: { url?: string; file?: string; options?: unknown } | null = null;
    constructor(_options: Record<string, unknown>) {
      super();
      this.id = FakeBrowserWindow.nextWindowId++;
      this.webContents = new FakeWebContents(FakeBrowserWindow.nextWebContentsId++);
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
      this.emit('closed');
    }
    show(): void {}
    showInactive(): void {}
    setVisibleOnAllWorkspaces(): void {}
    setAlwaysOnTop(): void {}
    loadURL(url: string): Promise<void> {
      this.loaded = { url };
      return Promise.resolve();
    }
    loadFile(file: string, options?: Record<string, unknown>): Promise<void> {
      this.loaded = { file, options };
      return Promise.resolve();
    }
  }

  const reset = (): void => {
    state.displays = [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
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
    FakeBrowserWindow.nextWindowId = 1;
    FakeBrowserWindow.nextWebContentsId = 100;
  };

  return { FakeBrowserWindow, FakeWebContents, state, reset };
});

vi.mock('electron', () => ({
  app: { isPackaged: true },
  BrowserWindow: h.FakeBrowserWindow,
  desktopCapturer: {
    getSources: (_opts: unknown) =>
      h.state.getSourcesImpl === null ? Promise.resolve(h.state.sources) : h.state.getSourcesImpl(),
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
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
  systemPreferences: {
    getMediaAccessStatus: () => h.state.mediaStatus,
  },
}));

import { ScreenshotHost } from './screenshot-host';

type FakeWindow = InstanceType<typeof h.FakeBrowserWindow>;

const hosts: ScreenshotHost[] = [];

beforeEach(() => {
  h.reset();
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

function makeHost(parent: FakeWindow, sessionTimeoutMs?: number): ScreenshotHost {
  const host = new ScreenshotHost({
    preloadPath: '/preload/index.cjs',
    rendererIndexPath: '/renderer/index.html',
    isPackaged: true,
    getParentWindow: () => parent as unknown as BrowserWindow,
    ...(sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs }),
  });
  host.registerIpc();
  hosts.push(host);
  return host;
}

function captureHandler(): (event: { sender: { id: number } }) => unknown {
  const handler = h.state.ipcHandle.get(SCREENSHOT_CHANNEL_CAPTURE);
  if (handler === undefined) throw new Error('screenshot:capture handler not registered');
  return handler;
}

function emitOverlayDone(overlay: FakeWindow, payload: unknown): void {
  const handler = h.state.ipcOn.get(SCREENSHOT_CHANNEL_OVERLAY_DONE);
  if (handler === undefined) throw new Error('screenshot-overlay:done handler not registered');
  handler({ sender: { id: overlay.webContents.id } }, payload);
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

describe('ScreenshotHost（主进程截图宿主）', () => {
  it('screenshot:capture 只接受主窗口来源：次级窗口返回 unsupported 且不弹 overlay', async () => {
    const parent = new h.FakeBrowserWindow({});
    const host = makeHost(parent);
    const handler = captureHandler();

    const rejected = await handler({ sender: { id: 9999 } });
    expect(rejected).toEqual({
      ok: false,
      canceled: false,
      errorCode: 'unsupported',
      message: 'screenshot is only available from the main window',
    });
    expect(h.state.windows.length).toBe(1);

    const pending = handler({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(h.state.windows.length).toBe(2));
    host.dispose();
    await expect(Promise.resolve(pending)).resolves.toEqual({ ok: false, canceled: true });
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
    await expect(Promise.resolve(captureHandler()({ sender: { id: 1 } }))).resolves.toMatchObject({
      ok: false,
      errorCode: 'unsupported',
    });
    expect(h.state.windows.length).toBe(0);
  });

  it('overlay 渲染进程崩溃 → overlay-failed 收口，清理 session 并释放 busy', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, 5000);
    const handler = captureHandler();
    const pending = handler({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(h.state.windows.length).toBe(2));
    const overlay = h.state.windows[1]!;

    overlay.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await expect(Promise.resolve(pending)).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'overlay-failed',
    });
    expect(overlay.isDestroyed()).toBe(true);
    expect(parent.focused).toBe(1);

    // busy 已释放：下一次 capture 能重新开 overlay（不返回 busy）。
    const second = handler({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(h.state.windows.length).toBe(3));
    emitOverlayDone(h.state.windows[2]!, { kind: 'cancel' });
    await expect(Promise.resolve(second)).resolves.toEqual({ ok: false, canceled: true });
  });

  it('overlay 一直不响应时按会话超时收口并释放 busy', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, 80);
    const handler = captureHandler();
    const pending = handler({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(h.state.windows.length).toBe(2));
    const overlay = h.state.windows[1]!;

    await expect(Promise.resolve(pending)).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'overlay-failed',
    });
    expect(overlay.isDestroyed()).toBe(true);

    const second = handler({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(h.state.windows.length).toBe(3), { interval: 2 });
    emitOverlayDone(h.state.windows[2]!, { kind: 'cancel' });
    await expect(Promise.resolve(second)).resolves.toEqual({ ok: false, canceled: true });
  });

  it('overlay 回传合法选区：通过载荷与截屏边界校验并返回 PNG', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, 5000);
    const pending = captureHandler()({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(h.state.windows.length).toBe(2));
    const overlay = h.state.windows[1]!;
    const png = pngDataUrl(100, 50);

    emitOverlayDone(overlay, {
      kind: 'selection',
      rect: { x: 10, y: 20, width: 100, height: 50 },
      pngDataUrl: png,
      width: 100,
      height: 50,
    });
    await expect(Promise.resolve(pending)).resolves.toEqual({
      ok: true,
      dataUrl: png,
      width: 100,
      height: 50,
    });
    expect(overlay.isDestroyed()).toBe(true);
  });

  it('overlay 回传越出截屏尺寸的选区：拒绝并按 capture-failed 收口', async () => {
    const parent = new h.FakeBrowserWindow({});
    makeHost(parent, 5000);
    const pending = captureHandler()({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(h.state.windows.length).toBe(2));
    const overlay = h.state.windows[1]!;

    emitOverlayDone(overlay, {
      kind: 'selection',
      rect: { x: 790, y: 0, width: 100, height: 50 },
      pngDataUrl: pngDataUrl(100, 50),
      width: 100,
      height: 50,
    });
    await expect(Promise.resolve(pending)).resolves.toMatchObject({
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
    const pending = captureHandler()({ sender: { id: parent.webContents.id } });
    await vi.waitFor(() => expect(resolveSources).not.toBeNull());
    host.dispose();
    resolveSources!(h.state.sources);
    await expect(Promise.resolve(pending)).resolves.toMatchObject({
      ok: false,
      canceled: false,
      errorCode: 'unsupported',
    });
    expect(h.state.windows.length).toBe(1);
  });
});
