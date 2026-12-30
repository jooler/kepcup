import { describe, expect, it } from 'vitest';
import {
  MAX_SCREENSHOT_DATA_URL_LENGTH,
  SCREENSHOT_OVERLAY_QUERY_KEY,
  SCREENSHOT_OVERLAY_QUERY_VALUE,
  SCREENSHOT_PNG_DATA_URL_PREFIX,
  buildScreenshotOverlayTarget,
  capturePhysicalSize,
  isMainWindowWebContentsId,
  parseScreenshotOverlayDone,
  pickDisplaySource,
  screenshotCanceledResult,
  screenshotErrorResult,
} from './screenshot-capture';

/** 构造带合法 PNG 签名 + IHDR（宽高）的 data URL 前缀（无需完整图像数据）。 */
function pngDataUrl(width: number, height: number): string {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return `${SCREENSHOT_PNG_DATA_URL_PREFIX}${header.toString('base64')}`;
}

const PNG = pngDataUrl(100, 50);

describe('screenshot-capture 纯逻辑', () => {
  it('物理像素尺寸 = DIP 尺寸 × scaleFactor（Retina / 多屏混合缩放）', () => {
    expect(capturePhysicalSize({ widthDip: 1440, heightDip: 900, scaleFactor: 2 })).toEqual({
      width: 2880,
      height: 1800,
    });
    expect(capturePhysicalSize({ widthDip: 1920, heightDip: 1080, scaleFactor: 1.25 })).toEqual({
      width: 2400,
      height: 1350,
    });
    // 异常缩放比 / 非有限值兜底，保证至少 1×1。
    expect(capturePhysicalSize({ widthDip: 0, heightDip: -10, scaleFactor: 0 })).toEqual({
      width: 1,
      height: 1,
    });
    expect(
      capturePhysicalSize({
        widthDip: Number.NaN,
        heightDip: Number.POSITIVE_INFINITY,
        scaleFactor: 2,
      }),
    ).toEqual({ width: 1, height: 1 });
  });

  it('overlay 渲染入口目标：dev 带 kcWindow=screenshot，prod 走 index.html + query', () => {
    expect(
      buildScreenshotOverlayTarget({
        isPackaged: false,
        devRendererUrl: 'http://localhost:5173',
        rendererIndexPath: '/app/index.html',
      }),
    ).toEqual({
      kind: 'url',
      url: `http://localhost:5173/?${SCREENSHOT_OVERLAY_QUERY_KEY}=${SCREENSHOT_OVERLAY_QUERY_VALUE}`,
    });
    const devWithSubPath = buildScreenshotOverlayTarget({
      isPackaged: false,
      devRendererUrl: 'http://localhost:5173/app',
      rendererIndexPath: '/app/index.html',
    });
    expect(devWithSubPath.kind).toBe('url');
    if (devWithSubPath.kind === 'url') {
      expect(devWithSubPath.url).toBe(
        `http://localhost:5173/app/?${SCREENSHOT_OVERLAY_QUERY_KEY}=${SCREENSHOT_OVERLAY_QUERY_VALUE}`,
      );
    }
    expect(
      buildScreenshotOverlayTarget({
        isPackaged: true,
        devRendererUrl: 'http://localhost:5173',
        rendererIndexPath: '/app/index.html',
      }),
    ).toEqual({
      kind: 'file',
      path: '/app/index.html',
      query: { [SCREENSHOT_OVERLAY_QUERY_KEY]: SCREENSHOT_OVERLAY_QUERY_VALUE },
    });
  });

  it('显示器与截图源匹配：display_id 优先，其次同数量按序、按名字、按下标兜底', () => {
    const source = (displayId: string, name: string) => ({ displayId, name });
    // display_id 命中（即使顺序不同）。
    expect(
      pickDisplaySource({
        displayId: 7,
        displayIndex: 0,
        displayCount: 2,
        sources: [source('3', 'Screen 1'), source('7', 'Screen 2')],
      }),
    ).toEqual(source('7', 'Screen 2'));
    // display_id 全空且数量一致：按顺序一一对应。
    expect(
      pickDisplaySource({
        displayId: 42,
        displayIndex: 1,
        displayCount: 2,
        sources: [source('', 'Screen 1'), source('', 'Screen 2')],
      }),
    ).toEqual(source('', 'Screen 2'));
    // 数量不一致且无 display_id：按名字 `Screen N`。
    expect(
      pickDisplaySource({
        displayId: 42,
        displayIndex: 0,
        displayCount: 1,
        sources: [source('', 'Screen 2'), source('', 'Screen 1'), source('', 'Extra')],
      }),
    ).toEqual(source('', 'Screen 1'));
    // 都对不上时回退同下标；越界 / 空源返回 null。
    expect(
      pickDisplaySource({
        displayId: 9,
        displayIndex: 1,
        displayCount: 1,
        sources: [source('', 'Display A'), source('', 'Display B')],
      }),
    ).toEqual(source('', 'Display B'));
    expect(
      pickDisplaySource({ displayId: 9, displayIndex: 0, displayCount: 1, sources: [] }),
    ).toBeNull();
  });

  it('解析 overlay 回传：合法选区 / 取消', () => {
    expect(parseScreenshotOverlayDone({ kind: 'cancel' })).toEqual({ kind: 'cancel' });
    const selection = parseScreenshotOverlayDone({
      kind: 'selection',
      rect: { x: 10, y: 20, width: 100, height: 50 },
      pngDataUrl: PNG,
      width: 100,
      height: 50,
    });
    expect(selection).toEqual({
      kind: 'selection',
      rect: { x: 10, y: 20, width: 100, height: 50 },
      pngDataUrl: PNG,
      width: 100,
      height: 50,
    });
  });

  it('解析 overlay 回传：非法载荷一律拒绝（防渲染层伪造 / 损坏）', () => {
    const base = {
      kind: 'selection',
      rect: { x: 0, y: 0, width: 100, height: 50 },
      pngDataUrl: PNG,
      width: 100,
      height: 50,
    };
    expect(parseScreenshotOverlayDone(null)).toBeNull();
    expect(parseScreenshotOverlayDone('selection')).toBeNull();
    expect(parseScreenshotOverlayDone({ kind: 'other' })).toBeNull();
    expect(
      parseScreenshotOverlayDone({ ...base, pngDataUrl: 'data:image/jpeg;base64,AAAA' }),
    ).toBeNull();
    expect(
      parseScreenshotOverlayDone({ ...base, pngDataUrl: SCREENSHOT_PNG_DATA_URL_PREFIX }),
    ).toBeNull();
    // base64 字符集非法 / 非 PNG 魔数 / IHDR 尺寸与声明不一致。
    expect(
      parseScreenshotOverlayDone({
        ...base,
        pngDataUrl: `${SCREENSHOT_PNG_DATA_URL_PREFIX}***`,
      }),
    ).toBeNull();
    expect(
      parseScreenshotOverlayDone({
        ...base,
        pngDataUrl: `${SCREENSHOT_PNG_DATA_URL_PREFIX}${Buffer.alloc(24, 0).toString('base64')}`,
      }),
    ).toBeNull();
    expect(parseScreenshotOverlayDone({ ...base, pngDataUrl: pngDataUrl(99, 50) })).toBeNull();
    expect(
      parseScreenshotOverlayDone({
        ...base,
        pngDataUrl: `${SCREENSHOT_PNG_DATA_URL_PREFIX}${'A'.repeat(MAX_SCREENSHOT_DATA_URL_LENGTH)}`,
      }),
    ).toBeNull();
    expect(
      parseScreenshotOverlayDone({ ...base, width: 0, rect: { ...base.rect, width: 0 } }),
    ).toBeNull();
    expect(parseScreenshotOverlayDone({ ...base, height: 50.5 })).toBeNull();
    expect(parseScreenshotOverlayDone({ ...base, rect: { ...base.rect, width: 99 } })).toBeNull();
    expect(parseScreenshotOverlayDone({ ...base, rect: { ...base.rect, x: -1 } })).toBeNull();
    expect(parseScreenshotOverlayDone({ ...base, rect: null })).toBeNull();
  });

  it('解析 overlay 回传：选区不得越出该窗口截屏尺寸（bounds）', () => {
    const selection = {
      kind: 'selection',
      rect: { x: 10, y: 20, width: 100, height: 50 },
      pngDataUrl: PNG,
      width: 100,
      height: 50,
    };
    expect(
      parseScreenshotOverlayDone(selection, { imageWidth: 800, imageHeight: 600 }),
    ).not.toBeNull();
    // 恰好贴边：允许。
    expect(
      parseScreenshotOverlayDone(
        { ...selection, rect: { x: 700, y: 550, width: 100, height: 50 } },
        { imageWidth: 800, imageHeight: 600 },
      ),
    ).not.toBeNull();
    // 超出截屏任一边界：拒绝。
    expect(parseScreenshotOverlayDone(selection, { imageWidth: 109, imageHeight: 600 })).toBeNull();
    expect(parseScreenshotOverlayDone(selection, { imageWidth: 800, imageHeight: 69 })).toBeNull();
    // 非法 bounds：拒绝。
    expect(parseScreenshotOverlayDone(selection, { imageWidth: 0, imageHeight: 600 })).toBeNull();
  });

  it('来源窗口判定：只有主窗口的 webContents id 允许发起截图', () => {
    expect(isMainWindowWebContentsId(7, 7)).toBe(true);
    expect(isMainWindowWebContentsId(8, 7)).toBe(false);
    expect(isMainWindowWebContentsId(7, null)).toBe(false);
    expect(isMainWindowWebContentsId(undefined, 7)).toBe(false);
    expect(isMainWindowWebContentsId('7', 7)).toBe(false);
  });

  it('错误 / 取消结果的固定形状', () => {
    expect(screenshotErrorResult('busy', 'later')).toEqual({
      ok: false,
      canceled: false,
      errorCode: 'busy',
      message: 'later',
    });
    expect(screenshotCanceledResult()).toEqual({ ok: false, canceled: true });
  });
});
