import type * as Main from './screenshot-capture';
import type * as Renderer from '../renderer/src/lib/features/screenshot/screenshot-types';

/**
 * 主进程（screenshot-capture.ts）与渲染层（screenshot-types.ts）是两份手工镜像的
 * IPC 契约类型：这里做编译期双向判等，任何一个字段漂移都会让 desktop typecheck 失败。
 */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

export type ScreenshotContractParity = [
  Expect<Equal<Main.ScreenshotErrorCode, Renderer.ScreenshotErrorCode>>,
  Expect<Equal<Main.ScreenshotRect, Renderer.ScreenshotRect>>,
  Expect<Equal<Main.ScreenshotCaptureResult, Renderer.CaptureScreenshotResult>>,
  Expect<Equal<Main.ScreenshotOverlayConfig, Renderer.ScreenshotOverlayConfig>>,
  Expect<Equal<Main.ScreenshotOverlaySessionConfig, Renderer.ScreenshotOverlaySessionConfig>>,
  Expect<Equal<Main.ScreenshotWindowCandidate, Renderer.ScreenshotWindowCandidate>>,
  Expect<Equal<Main.ScreenshotPngPayload, Renderer.ScreenshotPngPayload>>,
  Expect<Equal<Main.ScreenshotSaveResult, Renderer.ScreenshotSaveResult>>,
  Expect<Equal<Main.ScreenshotPinResult, Renderer.ScreenshotPinResult>>,
  Expect<Equal<Main.ScreenshotPinConfig, Renderer.ScreenshotPinConfig>>,
  Expect<Equal<Main.ScreenshotOverlaySelection, Renderer.ScreenshotOverlaySelection>>,
  Expect<Equal<Main.ScreenshotOverlayDone, Renderer.ScreenshotOverlayDone>>,
];
