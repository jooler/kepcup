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

export interface ScreenshotOverlaySelection {
  kind: 'selection';
  rect: ScreenshotRect;
  pngDataUrl: string;
  width: number;
  height: number;
}

export type ScreenshotOverlayDone =
  | {
      kind: 'selection';
      rect: ScreenshotRect;
      pngDataUrl: string;
      width: number;
      height: number;
    }
  | { kind: 'cancel' };
