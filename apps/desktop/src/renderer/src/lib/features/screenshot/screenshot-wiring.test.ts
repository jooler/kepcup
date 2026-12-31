import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

const mainIndex = read('../../../../../main/index.ts');
const host = read('../../../../../main/screenshot-host.ts');
const capture = read('../../../../../main/screenshot-capture.ts');
const windows = read('../../../../../main/screenshot-windows.ts');
const preload = read('../../../../../preload/index.ts');
const rendererMain = read('../../../main.ts');
const overlay = read('./ScreenshotOverlayApp.svelte');
const interaction = read('./screenshot-interaction.ts');
const compose = read('./screenshot-compose.ts');
const annotations = read('./screenshot-annotations.ts');
const selection = read('./screenshot-selection.ts');
const pinApp = read('./ScreenshotPinApp.svelte');
const pinState = read('./screenshot-pin-state.ts');
const pinMode = read('./screenshot-pin-mode.ts');
const composer = read('../chats/Composer.svelte');
const webShim = read('../web-shell/web-shim.ts');

describe('Composer 截图接线（静态守卫）', () => {
  it('主进程：注册截图 IPC、desktopCapturer 抓屏、预热常驻、overlay 复用、安全约束', () => {
    expect(mainIndex).toContain("from './screenshot-host'");
    expect(mainIndex).toContain('new ScreenshotHost(');
    expect(mainIndex).toContain('screenshotHost.registerIpc()');
    expect(mainIndex).toContain('screenshotHost?.dispose()');
    expect(mainIndex).toContain('scheduleScreenshotPrewarm');
    expect(mainIndex).toContain('screenshotHost?.prewarm()');
    expect(host).toContain('desktopCapturer.getSources(');
    expect(host).toContain("types: ['screen']");
    expect(host).toContain('systemPreferences.getMediaAccessStatus(');
    expect(host).toContain("if (permission === 'denied' || permission === 'restricted')");
    expect(host).toContain('frame: false');
    expect(host).toContain('alwaysOnTop: true');
    expect(host).toContain('skipTaskbar: true');
    expect(host).toContain("win.setAlwaysOnTop(true, 'screen-saver')");
    expect(host).toContain("win.setAlwaysOnTop(true, 'floating')");
    expect(host).toContain('setVisibleOnAllWorkspaces(true');
    // Dock 修复跨平台静态守卫：两处调用都必须带 skipTransformProcessType，
    // 否则 macOS 上 Electron 会把进程翻成 UIElement，Dock 图标消失（CI 的 Linux /
    // Windows 不跑 darwin 分支的运行期断言，靠这条拦住）。
    const workspaceCalls = host.match(/setVisibleOnAllWorkspaces\(\s*true,\s*\{[^}]*\}/g) ?? [];
    expect(workspaceCalls.length).toBe(2);
    for (const call of workspaceCalls) {
      expect(call).toMatch(/visibleOnFullScreen:\s*true/);
      expect(call).toMatch(/skipTransformProcessType:\s*true/);
    }
    expect(host).toContain(
      "win.webContents.on('will-navigate', (event) => event.preventDefault())",
    );
    expect(host).toContain("win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))");
    expect(host).toContain('parent.focus()');
    expect(host).toContain('isMainWindowWebContentsId(');
    expect(host).toContain('screenshot is only available from the main window');
    expect(host).toContain("win.webContents.on('render-process-gone'");
    expect(host).toContain('screenshot overlay timed out');
    expect(host).toContain('screenshot overlay did not become ready');
    expect(host).toContain('overlayActiveTimeoutMs');
    expect(host).toContain('backgroundThrottling: false');
    expect(host).toContain('SCREENSHOT_CHANNEL_PIN_READY');
    expect(host).toContain('SCREENSHOT_MAX_PINS');
    expect(host).toContain('overlayWin.hide()');
    expect(host).toContain('SCREENSHOT_SESSION_TIMEOUT_MS');
    expect(host).toContain('this.#disposed = true');
    expect(host).toContain('parseScreenshotOverlayDone(raw, {');
    expect(host).toContain('imageWidth: config.imageWidth');
    expect(host).toContain('SCREENSHOT_CHANNEL_OVERLAY_BEGIN');
    expect(host).toContain('encodeBitmapToPngDataUrl(');
    expect(host).toContain('detectBitmapPixelFormat(');
    expect(host).toContain('SCREENSHOT_CHANNEL_OVERLAY_READY');
    expect(host).toContain('SCREENSHOT_CHANNEL_OVERLAY_END');
    expect(host).toContain('SCREENSHOT_CHANNEL_OVERLAY_WINDOWS');
    expect(host).toContain('SCREENSHOT_CHANNEL_OVERLAY_SAVE');
    expect(host).toContain('SCREENSHOT_CHANNEL_OVERLAY_PIN');
    expect(host).toContain('SCREENSHOT_CHANNEL_PIN_INIT');
    expect(host).toContain('SCREENSHOT_CHANNEL_PIN_CLOSE');
    expect(host).toContain("emitter.on('display-added'");
    // 显示器事件监听。
    expect(host).toContain("'display-removed'");
    expect(host).toContain("'display-added'");
    expect(host).toContain("'display-metrics-changed'");
    // 保存 / 钉图载荷校验与窗口列表只接受活跃 overlay 来源。
    expect(host).toContain('parseScreenshotPngPayload(');
    expect(host).toContain('#isActiveOverlaySender(');
    expect(host).toContain('dialog.showSaveDialog(');
    expect(host).toContain('computePinWindowBounds(');
    expect(host).toContain("windowKind: 'screenshot-pin'");
    expect(windows).toContain('CGWindowListCopyWindowInfo');
    expect(windows).toContain("'osascript'");
    expect(windows).toContain("platform !== 'darwin'");
    expect(capture).toContain('isMainWindowWebContentsId(');
    expect(capture).toContain('parsePngHeaderFromBase64(');
    expect(capture).toContain('SCREENSHOT_SESSION_TIMEOUT_MS = 60_000');
    expect(capture).toContain("SCREENSHOT_CHANNEL_CAPTURE = 'screenshot:capture'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_INIT = 'screenshot-overlay:init'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_DONE = 'screenshot-overlay:done'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_BEGIN = 'screenshot-overlay:begin'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_READY = 'screenshot-overlay:ready'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_END = 'screenshot-overlay:end'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_WINDOWS = 'screenshot-overlay:windows'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_SAVE = 'screenshot-overlay:save'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_OVERLAY_PIN = 'screenshot-overlay:pin'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_PIN_INIT = 'screenshot-pin:init'");
    expect(capture).toContain("SCREENSHOT_CHANNEL_PIN_CLOSE = 'screenshot-pin:close'");
    expect(capture).toContain('parseScreenshotPngPayload(');
    expect(capture).toContain('computePinWindowBounds(');
  });

  it('preload / shim / web 垫片 / overlay / 钉图渲染入口接线', () => {
    expect(preload).toContain("ipcRenderer.invoke('screenshot:capture')");
    expect(preload).toContain("ipcRenderer.invoke('screenshot-overlay:init')");
    expect(preload).toContain("ipcRenderer.send('screenshot-overlay:done', result)");
    expect(preload).toContain("ipcRenderer.on('screenshot-overlay:begin'");
    expect(preload).toContain("ipcRenderer.on('screenshot-overlay:end'");
    expect(preload).toContain("ipcRenderer.send('screenshot-overlay:ready')");
    expect(preload).toContain("ipcRenderer.invoke('screenshot-overlay:windows')");
    expect(preload).toContain("ipcRenderer.invoke('screenshot-overlay:save'");
    expect(preload).toContain("ipcRenderer.invoke('screenshot-overlay:pin'");
    expect(preload).toContain("ipcRenderer.invoke('screenshot-pin:init')");
    expect(preload).toContain("ipcRenderer.invoke('screenshot-pin:close')");
    expect(preload).toContain("ipcRenderer.send('screenshot-pin:ready')");
    expect(rendererMain).toContain(
      "import ScreenshotOverlayApp from '$lib/features/screenshot/ScreenshotOverlayApp.svelte'",
    );
    expect(rendererMain).toContain(
      "import ScreenshotPinApp from '$lib/features/screenshot/ScreenshotPinApp.svelte'",
    );
    expect(rendererMain).toContain('isScreenshotOverlayLocation()');
    expect(rendererMain).toContain('isScreenshotPinLocation()');
    expect(rendererMain).toContain('ScreenshotOverlayApp');
    expect(rendererMain).toContain('ScreenshotPinApp');
    expect(rendererMain).toContain(
      'if (!isScreenshotOverlayLocation() && !isScreenshotPinLocation()) setupWindowControlsOverlay();',
    );
    expect(rendererMain).toContain('!isScreenshotOverlayLocation()');
    expect(rendererMain).toContain('!isScreenshotPinLocation()');
    expect(overlay).toContain('onScreenshotOverlayBegin');
    expect(overlay).toContain('onScreenshotOverlayEnd');
    expect(overlay).toContain('screenshotOverlayInit');
    expect(overlay).toContain('screenshotOverlayDone');
    expect(overlay).toContain('screenshotOverlayReady');
    expect(overlay).toContain('screenshotOverlayWindows');
    expect(overlay).toContain('screenshotOverlaySave');
    expect(overlay).toContain('screenshotOverlayPin');
    expect(overlay).toContain('pinActionOutcome');
    expect(interaction).toContain('pinActionOutcome');
    expect(overlay).toContain("event.key === 'Escape'");
    expect(overlay).toContain('oncontextmenu');
    expect(overlay).toContain('onpointerdown={onPointerDown}');
    expect(overlay).toContain('onpointerup={onPointerUp}');
    expect(overlay).toContain('selectionToImageRect');
    expect(overlay).toContain('composeSelectionPng');
    expect(overlay).toContain('drawAnnotations');
    expect(overlay).toContain('pickHoverCandidate');
    expect(overlay).toContain("from './screenshot-interaction'");
    expect(overlay).toContain('pointerDownOutcome');
    expect(overlay).toContain('pointerUpOutcome');
    expect(overlay).toContain('waitForPaintOrTimeout');
    expect(overlay).toContain('placeToolbar');
    expect(interaction).toContain('resizeSelection');
    expect(interaction).toContain('pointerDownOutcome');
    expect(interaction).toContain('pointerUpOutcome');
    expect(interaction).toContain('toolTogglePatch');
    expect(interaction).toContain('undoPatch');
    expect(overlay).toContain('screenshot-toolbar');
    expect(overlay).toContain('screenshot-tool-rect');
    expect(overlay).toContain('screenshot-tool-ellipse');
    expect(overlay).toContain('screenshot-tool-arrow');
    expect(overlay).toContain('screenshot-tool-pen');
    expect(overlay).toContain('screenshot-tool-text');
    expect(overlay).toContain('screenshot-tool-block');
    expect(overlay).toContain('screenshot-tool-color');
    expect(overlay).toContain('screenshot-undo');
    expect(overlay).toContain('screenshot-save');
    expect(overlay).toContain('screenshot-pin');
    expect(overlay).toContain('screenshot-cancel');
    expect(overlay).toContain('screenshot-confirm');
    expect(overlay).toContain('screenshot-handle-');
    expect(overlay).toContain('screenshot-overlay-candidate');
    expect(overlay).toContain('screenshot-size-label');
    expect(overlay).toContain('screenshot-text-input');
    expect(compose).toContain('ctx.drawImage(');
    expect(compose).toContain("canvas.toDataURL('image/png')");
    expect(compose).toContain('drawAnnotations(');
    expect(annotations).toContain('computeCompositeTransform');
    expect(selection).toContain('SELECTION_HANDLES');
    expect(pinApp).toContain('screenshotPinInit');
    expect(pinApp).toContain('screenshotPinClose');
    expect(pinApp).toContain('screenshotPinReady');
    expect(pinApp).toContain('-webkit-app-region: drag');
    expect(pinState).toContain('applyPinClose');
    expect(pinMode).toContain("'screenshot-pin'");
    expect(webShim).toContain("errorCode: 'unsupported'");
    expect(webShim).toContain('captureScreenshot');
    expect(webShim).toContain('onScreenshotOverlayBegin');
    expect(webShim).toContain('screenshotOverlayPin');
    expect(webShim).toContain('screenshotPinInit');
    expect(webShim).toContain('screenshotPinReady');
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
