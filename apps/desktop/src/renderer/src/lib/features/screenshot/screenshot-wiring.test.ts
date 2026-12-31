import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

const mainIndex = read('../../../../../main/index.ts');
const host = read('../../../../../main/screenshot-host.ts');
const capture = read('../../../../../main/screenshot-capture.ts');
const preload = read('../../../../../preload/index.ts');
const rendererMain = read('../../../main.ts');
const overlay = read('./ScreenshotOverlayApp.svelte');
const composer = read('../chats/Composer.svelte');
const webShim = read('../web-shell/web-shim.ts');

describe('Composer 截图接线（静态守卫）', () => {
  it('主进程：注册截图 IPC、desktopCapturer 抓屏、全屏置顶 overlay、结束后还焦点', () => {
    expect(mainIndex).toContain("from './screenshot-host'");
    expect(mainIndex).toContain('new ScreenshotHost(');
    expect(mainIndex).toContain('screenshotHost.registerIpc()');
    expect(mainIndex).toContain('screenshotHost?.dispose()');
    expect(host).toContain('desktopCapturer.getSources(');
    expect(host).toContain("types: ['screen']");
    expect(host).toContain('systemPreferences.getMediaAccessStatus(');
    expect(host).toContain("if (permission === 'denied' || permission === 'restricted')");
    expect(host).toContain('frame: false');
    expect(host).toContain('alwaysOnTop: true');
    expect(host).toContain('skipTaskbar: true');
    expect(host).toContain("win.setAlwaysOnTop(true, 'screen-saver')");
    expect(host).toContain('setVisibleOnAllWorkspaces(true');
    expect(host).toContain(
      "win.webContents.on('will-navigate', (event) => event.preventDefault())",
    );
    expect(host).toContain("win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))");
    expect(host).toContain('parent.focus()');
    expect(host).toContain('isMainWindowWebContentsId(');
    expect(host).toContain('screenshot is only available from the main window');
    expect(host).toContain("win.webContents.on('render-process-gone'");
    expect(host).toContain('screenshot overlay timed out');
    expect(host).toContain('SCREENSHOT_SESSION_TIMEOUT_MS');
    expect(host).toContain('this.#disposed = true');
    expect(host).toContain('parseScreenshotOverlayDone(raw, {');
    expect(host).toContain('imageWidth: config.imageWidth');
    expect(capture).toContain('isMainWindowWebContentsId(');
    expect(capture).toContain('parsePngHeaderFromBase64(');
    expect(capture).toContain('SCREENSHOT_SESSION_TIMEOUT_MS = 60_000');
    expect(capture).toContain("SCREENSHOT_CHANNEL_CAPTURE = 'screenshot:capture'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_INIT = 'screenshot-overlay:init'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_DONE = 'screenshot-overlay:done'");
  });

  it('preload / shim / web 垫片 / overlay 渲染入口接线', () => {
    expect(preload).toContain("ipcRenderer.invoke('screenshot:capture')");
    expect(preload).toContain("ipcRenderer.invoke('screenshot-overlay:init')");
    expect(preload).toContain("ipcRenderer.send('screenshot-overlay:done', result)");
    expect(rendererMain).toContain(
      "import ScreenshotOverlayApp from '$lib/features/screenshot/ScreenshotOverlayApp.svelte'",
    );
    expect(rendererMain).toContain('isScreenshotOverlayLocation()');
    expect(rendererMain).toContain('ScreenshotOverlayApp');
    expect(rendererMain).toContain(
      'if (!isScreenshotOverlayLocation()) setupWindowControlsOverlay();',
    );
    expect(rendererMain).toContain('!isScreenshotOverlayLocation()');
    expect(overlay).toContain('screenshotOverlayInit');
    expect(overlay).toContain('screenshotOverlayDone');
    expect(overlay).toContain("event.key === 'Escape'");
    expect(overlay).toContain('oncontextmenu');
    expect(overlay).toContain('onpointerdown={onPointerDown}');
    expect(overlay).toContain('onpointerup={onPointerUp}');
    expect(overlay).toContain("canvas.toDataURL('image/png')");
    expect(overlay).toContain('selectionToImageRect');
    expect(overlay).toContain('ctx.drawImage(');
    expect(webShim).toContain("errorCode: 'unsupported'");
    expect(webShim).toContain('captureScreenshot');
  });

  it('Composer：菜单项「截图」在同条件块内、走同一附件上传链路、取消静默', () => {
    expect(composer).toContain('data-testid="composer-pick-screenshot"');
    expect(composer).toContain("from '$lib/features/screenshot/screenshot-attach'");
    expect(composer).toContain('screenshotDataUrlToFile,');
    expect(composer).toContain('screenshotErrorNotice,');
    expect(composer).toContain('if (result.canceled) return;');
    expect(composer).toContain('uploadFiles([file]);');
    expect(composer).toContain('toast.error(t(notice.messageKey)');
    expect(composer).toContain('pickScreenshotFromPlusMenu');
  });
});
