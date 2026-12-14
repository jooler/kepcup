import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileOpenApps, fileOpenHasPicker, openFileWithPicker } from './file-open';

interface BridgeStub {
  osPlatform?: string;
  isWeb?: boolean;
  listFileApps?: (
    target: string,
  ) => Promise<Array<{ path: string; name: string; icon: string | null }>>;
  openWithPicker?: (target: string) => Promise<void>;
}

/** The renderer entry only reads `window.kepcup`; node tests stub the bridge. */
function installBridge(bridge: BridgeStub): void {
  vi.stubGlobal('window', { kepcup: bridge });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fileOpenApps', () => {
  it('enumerates per target (the main allowlist is per file, not per extension)', async () => {
    const calls: string[] = [];
    installBridge({
      listFileApps: async (target) => {
        calls.push(target);
        return [{ path: '/apps/zed.desktop', name: 'Zed', icon: null }];
      },
    });
    await expect(fileOpenApps('/w/a.md')).resolves.toEqual([
      { path: '/apps/zed.desktop', name: 'Zed', icon: null },
    ]);
    await expect(fileOpenApps('/w/b.md')).resolves.toEqual([
      { path: '/apps/zed.desktop', name: 'Zed', icon: null },
    ]);
    // A cache keyed by extension would skip the second call and leave the
    // main-process allowlist for `/w/b.md` empty (open with fails).
    expect(calls).toEqual(['/w/a.md', '/w/b.md']);
  });

  it('degrades to an empty list when the bridge rejects', async () => {
    installBridge({
      listFileApps: async () => {
        throw new Error('enumeration failed');
      },
    });
    await expect(fileOpenApps('/w/a.md')).resolves.toEqual([]);
  });
});

describe('fileOpenHasPicker', () => {
  it('is true only on the Windows desktop bridge', () => {
    installBridge({ osPlatform: 'win32' });
    expect(fileOpenHasPicker()).toBe(true);
    installBridge({ osPlatform: 'linux' });
    expect(fileOpenHasPicker()).toBe(false);
    installBridge({ osPlatform: 'darwin' });
    expect(fileOpenHasPicker()).toBe(false);
    // The web shell can report win32? isWeb still wins: no main-process picker.
    installBridge({ isWeb: true, osPlatform: 'win32' });
    expect(fileOpenHasPicker()).toBe(false);
  });
});

describe('openFileWithPicker', () => {
  it('forwards the target to the bridge', async () => {
    const picked: string[] = [];
    installBridge({
      openWithPicker: async (target) => {
        picked.push(target);
      },
    });
    await openFileWithPicker('/w/a.pptx');
    expect(picked).toEqual(['/w/a.pptx']);
  });
});
