import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * 商店 / Flatpak / Snap 版的硬保障：即使有残留的 IPC 点击或未来误加调用，
 * electron-updater 也绝不能检查 / 下载 / 安装。`NODE_ENV=test` 会关闭定时
 * 检查，所以这条用例直接调用 `checkNow`（与设置页 / 托盘同一条手动入口），
 * 并显式断言 feed、下载与 quitAndInstall 全部零调用。
 *
 * electron-updater 是 CommonJS 默认导出，updater.ts 按 default 解构取
 * autoUpdater；测试同样按该形状 mock。
 */
const mocks = vi.hoisted(() => ({
  autoUpdater: {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    forceDevUpdateConfig: false,
    logger: null as unknown,
    setFeedURL: vi.fn(),
    on: vi.fn(),
    checkForUpdates: vi.fn(async () => null),
    downloadUpdate: vi.fn(async () => undefined),
    quitAndInstall: vi.fn(),
  },
  nativeAutoUpdater: {
    on: vi.fn(),
    off: vi.fn(),
  },
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater: mocks.autoUpdater } }));
vi.mock('electron', () => ({ autoUpdater: mocks.nativeAutoUpdater }));

import { wireUpdater, type UpdaterWiring } from './updater';

function wiring(overrides: Partial<Parameters<typeof wireUpdater>[0]> = {}): UpdaterWiring {
  return wireUpdater({
    host: { broadcast: vi.fn(), log: vi.fn() },
    listActiveRuns: async () => [],
    cancelActiveRuns: async () => {},
    scheduleChecks: false,
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.autoUpdater.autoInstallOnAppQuit = false;
});

describe('wireUpdater external channels', () => {
  test('Store build never configures a feed, checks, downloads or installs', async () => {
    const saveSkipped = vi.fn();
    const updater = wiring({
      externalChannel: 'microsoft-store',
      // Even a baked override must be ignored: the Store owns updates.
      env: { KEPCUP_UPDATE_URL: 'https://updates.example/latest.yml' },
      // 9.9.9 是用户此前取消过的版本：没有外部渠道守卫时，
      // resumeSkippedDownload 会真的去查 feed。
      skipStore: { load: () => ['9.9.9'], save: saveSkipped },
    });

    expect(updater.externalChannel).toBe('microsoft-store');
    expect(mocks.autoUpdater.setFeedURL).not.toHaveBeenCalled();
    expect(mocks.autoUpdater.autoInstallOnAppQuit).toBe(false);

    await updater.checkNow();
    updater.gate.onUpdateAvailable('9.9.9', { manual: true });
    expect(updater.gate.phase).toBe('available-skipped');
    expect(await updater.resumeSkippedDownload('9.9.9')).toEqual({ ok: true });
    expect(updater.gate.phase).toBe('available-skipped');

    updater.gate.onDownloading('11.0.0');
    expect(updater.gate.phase).toBe('downloading');
    updater.cancelDownload();
    expect(updater.gate.phase).toBe('downloading');
    expect(saveSkipped).not.toHaveBeenCalled();

    // ready-to-install 下 installNow 会真的 quitAndInstall；外部渠道必须
    // 在 wrapper 层拦住，而不是只依赖 gate 的 idle 相位。
    await updater.gate.evaluate('12.0.0');
    expect(updater.gate.phase).toBe('ready-to-install');
    await updater.installNow();
    await updater.keepWaiting();

    expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(mocks.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  test('normal install keeps the previous check path', async () => {
    const updater = wiring({
      externalChannel: null,
      env: { KEPCUP_UPDATE_URL: 'https://updates.example/latest.yml' },
    });

    expect(updater.externalChannel).toBeNull();
    expect(mocks.autoUpdater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: 'https://updates.example/latest.yml',
    });
    expect(mocks.autoUpdater.autoInstallOnAppQuit).toBe(true);

    await updater.checkNow();
    expect(mocks.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });
});
