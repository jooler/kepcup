/**
 * Composer「+ → 截图」的**纯逻辑**部分（不 import electron 运行时，便于单测）：
 * IPC 契约类型、overlay 渲染入口目标构造、框选结果校验、显示器↔截图源匹配与物理
 * 像素尺寸换算。Electron 侧的窗口/截屏装配在 `screenshot-host.ts`。
 *
 * 流程：渲染层 invoke `screenshot:capture` → 主进程用 `desktopCapturer` 抓每块
 * 屏幕 → 每块屏幕开一个全屏无边框置顶的框选 overlay（`?kcWindow=screenshot`）→
 * overlay 把截图铺满窗口、拖拽框选并在离屏 canvas 裁出 PNG → 回传
 * `screenshot-overlay:done` → 主进程关掉全部 overlay 并把裁剪结果返回给调用方。
 */

export const SCREENSHOT_CHANNEL_CAPTURE = 'screenshot:capture';
export const SCREENSHOT_CHANNEL_OVERLAY_INIT = 'screenshot-overlay:init';
export const SCREENSHOT_CHANNEL_OVERLAY_DONE = 'screenshot-overlay:done';

export const SCREENSHOT_OVERLAY_QUERY_KEY = 'kcWindow';
export const SCREENSHOT_OVERLAY_QUERY_VALUE = 'screenshot';

/** 裁剪结果尺寸上限（防止伪造超大画布 / 数字）。 */
export const MAX_SCREENSHOT_DIMENSION = 100_000;
/** PNG data URL 长度上限（~48 MiB 二进制；8K 全屏 PNG 通常远小于此）。 */
export const MAX_SCREENSHOT_DATA_URL_LENGTH = 64 * 1024 * 1024;
export const SCREENSHOT_PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
/** 单次截图会话（抓屏 → 框选）最长等待时长；超时按 overlay-failed 收口，释放 busy。 */
export const SCREENSHOT_SESSION_TIMEOUT_MS = 60_000;

export type ScreenshotErrorCode =
  'permission-denied' | 'capture-failed' | 'unsupported' | 'busy' | 'overlay-failed';

export interface ScreenshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ScreenshotCaptureResult =
  | { ok: true; dataUrl: string; width: number; height: number }
  | { ok: false; canceled: true }
  | {
      ok: false;
      canceled: false;
      errorCode: ScreenshotErrorCode;
      message: string;
    };

/** 主进程发给 overlay 窗口的屏幕截图（物理像素尺寸与 PNG data URL）。 */
export interface ScreenshotOverlayConfig {
  dataUrl: string;
  imageWidth: number;
  imageHeight: number;
}

export interface ScreenshotOverlaySelection {
  kind: 'selection';
  /** 选区在截图物理像素坐标里的矩形；width/height 与裁剪结果一致。 */
  rect: ScreenshotRect;
  pngDataUrl: string;
  width: number;
  height: number;
}

export interface ScreenshotOverlayCancel {
  kind: 'cancel';
}

export type ScreenshotOverlayDone = ScreenshotOverlaySelection | ScreenshotOverlayCancel;

export function screenshotErrorResult(
  errorCode: ScreenshotErrorCode,
  message: string,
): Extract<ScreenshotCaptureResult, { ok: false; canceled: false }> {
  return { ok: false, canceled: false, errorCode, message };
}

export function screenshotCanceledResult(): Extract<
  ScreenshotCaptureResult,
  { ok: false; canceled: true }
> {
  return { ok: false, canceled: true };
}

/** 屏幕截图按物理像素抓取：DIP 尺寸 × 缩放比（Retina / HiDPI 下保证清晰）。 */
export function capturePhysicalSize(display: {
  widthDip: number;
  heightDip: number;
  scaleFactor: number;
}): { width: number; height: number } {
  const factor =
    Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
  const width = Number.isFinite(display.widthDip) ? display.widthDip : 0;
  const height = Number.isFinite(display.heightDip) ? display.heightDip : 0;
  return {
    width: Math.max(1, Math.round(width * factor)),
    height: Math.max(1, Math.round(height * factor)),
  };
}

export interface ScreenshotSourceLike {
  displayId: string;
  name: string;
}

/**
 * 显示器 → `desktopCapturer` 截图源匹配：
 * 1. 优先按 `display_id` 精确匹配（macOS / Windows 上稳定）；
 * 2. 源数量与显示器数量一致时按顺序一一对应；
 * 3. 源名形如 `Screen N` 时按编号匹配；
 * 4. 最后回退到同下标（越界则 null）。
 * Linux（尤其部分 Wayland / X11 环境）上 `display_id` 可能为空，靠后三步兜底。
 */
export function pickDisplaySource<T extends ScreenshotSourceLike>(input: {
  displayId: number;
  displayIndex: number;
  displayCount: number;
  sources: T[];
}): T | null {
  const { displayId, displayIndex, displayCount, sources } = input;
  if (sources.length === 0) return null;
  const id = String(displayId);
  const byId = sources.find((source) => source.displayId.length > 0 && source.displayId === id);
  if (byId !== undefined) return byId;
  if (sources.length === displayCount) return sources[displayIndex] ?? null;
  const wantedName = `screen ${displayIndex + 1}`;
  const byName = sources.find((source) => source.name.trim().toLowerCase() === wantedName);
  if (byName !== undefined) return byName;
  return sources[displayIndex] ?? null;
}

/** overlay 渲染入口目标（dev 走 dev server，prod 走 index.html + query）。 */
export type ScreenshotOverlayTarget =
  { kind: 'url'; url: string } | { kind: 'file'; path: string; query: Record<string, string> };

export function buildScreenshotOverlayTarget(input: {
  isPackaged: boolean;
  devRendererUrl?: string;
  rendererIndexPath: string;
}): ScreenshotOverlayTarget {
  if (!input.isPackaged && input.devRendererUrl) {
    const url = new URL(input.devRendererUrl);
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
    url.searchParams.set(SCREENSHOT_OVERLAY_QUERY_KEY, SCREENSHOT_OVERLAY_QUERY_VALUE);
    return { kind: 'url', url: url.toString() };
  }
  return {
    kind: 'file',
    path: input.rendererIndexPath,
    query: { [SCREENSHOT_OVERLAY_QUERY_KEY]: SCREENSHOT_OVERLAY_QUERY_VALUE },
  };
}

/**
 * `screenshot:capture` 只允许主窗口发起：主窗口、组件独立窗口、Bot 对话独立窗口共用
 * 同一份 preload，若不校验来源，被攻破或有 XSS 的次级窗口也能拉起 overlay 并拿到
 * 用户框选的 PNG。
 */
export function isMainWindowWebContentsId(
  senderWebContentsId: unknown,
  mainWindowWebContentsId: unknown,
): boolean {
  return (
    typeof senderWebContentsId === 'number' &&
    typeof mainWindowWebContentsId === 'number' &&
    senderWebContentsId === mainWindowWebContentsId
  );
}

function isNonNegativeInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

function isPositiveInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

/** 主进程侧校验选区是否落在该窗截屏尺寸内（imageWidth/imageHeight 来自抓屏缩略图）。 */
export interface ScreenshotSelectionBounds {
  imageWidth: number;
  imageHeight: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
/** PNG 签名(8) + IHDR 长度(4) + IHDR 类型(4) + 宽(4) + 高(4) = 24 字节 → base64 32 字符。 */
const PNG_HEADER_BYTES = 24;
const PNG_HEADER_BASE64_LENGTH = 32;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * 校验 PNG data URL 的 base64 与文件头：字符集合法、解码后以 PNG 魔数开头，
 * 且 IHDR 里的宽高与回传的 width/height 一致（防止伪造 data URL / 尺寸）。
 */
function parsePngHeaderFromBase64(base64: string): { width: number; height: number } | null {
  if (base64.length < PNG_HEADER_BASE64_LENGTH) return null;
  if (base64.length % 4 !== 0) return null;
  if (!BASE64_PATTERN.test(base64)) return null;
  const head = Buffer.from(base64.slice(0, PNG_HEADER_BASE64_LENGTH), 'base64');
  if (head.length < PNG_HEADER_BYTES) return null;
  for (let index = 0; index < PNG_SIGNATURE.length; index++) {
    if (head[index] !== PNG_SIGNATURE[index]) return null;
  }
  if (head.readUInt32BE(8) !== 13) return null;
  if (head.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = head.readUInt32BE(16);
  const height = head.readUInt32BE(20);
  if (width < 1 || height < 1) return null;
  return { width, height };
}

/**
 * 校验 overlay 回传的框选结果（主进程不信渲染层送来的数据）：
 * - `{ kind: 'cancel' }`；
 * - `{ kind: 'selection', rect, pngDataUrl, width, height }`，要求合法 base64 的 PNG
 *   data URL、IHDR 宽高与声明一致、正整数尺寸且 rect 与裁剪结果一致；
 * - 传入 `bounds` 时还要求选区不越出该窗口截屏尺寸。
 */
export function parseScreenshotOverlayDone(
  raw: unknown,
  bounds?: ScreenshotSelectionBounds,
): ScreenshotOverlayDone | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.kind === 'cancel') return { kind: 'cancel' };
  if (candidate.kind !== 'selection') return null;

  const pngDataUrl = candidate.pngDataUrl;
  if (typeof pngDataUrl !== 'string') return null;
  if (!pngDataUrl.startsWith(SCREENSHOT_PNG_DATA_URL_PREFIX)) return null;
  if (pngDataUrl.length <= SCREENSHOT_PNG_DATA_URL_PREFIX.length) return null;
  if (pngDataUrl.length > MAX_SCREENSHOT_DATA_URL_LENGTH) return null;
  const pngHeader = parsePngHeaderFromBase64(
    pngDataUrl.slice(SCREENSHOT_PNG_DATA_URL_PREFIX.length),
  );
  if (pngHeader === null) return null;

  const width = candidate.width;
  const height = candidate.height;
  if (!isPositiveInt(width, MAX_SCREENSHOT_DIMENSION)) return null;
  if (!isPositiveInt(height, MAX_SCREENSHOT_DIMENSION)) return null;
  if (pngHeader.width !== width || pngHeader.height !== height) return null;

  const rect = candidate.rect;
  if (typeof rect !== 'object' || rect === null) return null;
  const r = rect as Record<string, unknown>;
  if (!isNonNegativeInt(r.x, MAX_SCREENSHOT_DIMENSION)) return null;
  if (!isNonNegativeInt(r.y, MAX_SCREENSHOT_DIMENSION)) return null;
  if (!isPositiveInt(r.width, MAX_SCREENSHOT_DIMENSION)) return null;
  if (!isPositiveInt(r.height, MAX_SCREENSHOT_DIMENSION)) return null;
  if (r.width !== width || r.height !== height) return null;
  if (r.x + width > MAX_SCREENSHOT_DIMENSION || r.y + height > MAX_SCREENSHOT_DIMENSION) {
    return null;
  }
  if (bounds !== undefined) {
    if (
      !isPositiveInt(bounds.imageWidth, MAX_SCREENSHOT_DIMENSION) ||
      !isPositiveInt(bounds.imageHeight, MAX_SCREENSHOT_DIMENSION)
    ) {
      return null;
    }
    if (r.x + width > bounds.imageWidth || r.y + height > bounds.imageHeight) return null;
  }

  return {
    kind: 'selection',
    rect: { x: r.x, y: r.y, width, height },
    pngDataUrl,
    width,
    height,
  };
}
