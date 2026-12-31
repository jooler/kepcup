/**
 * Composer「+ → 截图」的渲染层 IPC 契约类型（与主进程 `screenshot-capture.ts`
 * 同口径；shim.d.ts / preload / 渲染层共用这里）。
 */

export type ScreenshotErrorCode =
  'permission-denied' | 'capture-failed' | 'unsupported' | 'busy' | 'overlay-failed';

export interface ScreenshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CaptureScreenshotResult =
  | { ok: true; dataUrl: string; width: number; height: number }
  | { ok: false; canceled: true }
  | {
      ok: false;
      canceled: false;
      errorCode: ScreenshotErrorCode;
      message: string;
    };

export interface ScreenshotOverlayConfig {
  dataUrl: string;
  imageWidth: number;
  imageHeight: number;
}

/** 预热 overlay 窗口的新会话配置（屏幕截图 + 所在显示器信息）。 */
export interface ScreenshotOverlaySessionConfig extends ScreenshotOverlayConfig {
  displayId: number;
  displayBounds: ScreenshotRect;
  displayScaleFactor: number;
}

/** 可悬停吸附的应用窗口（全局 DIP 坐标，按 z 序由前到后）。 */
export interface ScreenshotWindowCandidate {
  ownerName: string;
  title: string;
  bounds: ScreenshotRect;
}

/** 合成后的选区 PNG 载荷（保存 / 钉图）。 */
export interface ScreenshotPngPayload {
  pngDataUrl: string;
  width: number;
  height: number;
}

export type ScreenshotSaveResult =
  | { ok: true; path: string }
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; error: string };

export type ScreenshotPinResult = { ok: true } | { ok: false; error: string };

export interface ScreenshotPinConfig {
  dataUrl: string;
  width: number;
  height: number;
  scaleFactor: number;
}

export interface ScreenshotOverlaySelection {
  kind: 'selection';
  rect: ScreenshotRect;
  pngDataUrl: string;
  width: number;
  height: number;
}

export type ScreenshotOverlayDone = ScreenshotOverlaySelection | { kind: 'cancel' };
