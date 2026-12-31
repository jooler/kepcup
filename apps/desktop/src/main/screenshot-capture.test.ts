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
  SCREENSHOT_PIN_QUERY_VALUE,
  computePinWindowBounds,
  parsePngDataUrlDimensions,
  parseScreenshotPngPayload,
  pngDataUrlToBytes,
  screenshotCanceledResult,
  screenshotDefaultFileName,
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

describe('screenshot-capture 增强：PNG 载荷校验 / 钉图 / 命名', () => {
  it('parsePngDataUrlDimensions 校验 PNG 前缀、base64、签名与 IHDR 尺寸', () => {
    expect(parsePngDataUrlDimensions(pngDataUrl(120, 80))).toEqual({ width: 120, height: 80 });
    expect(parsePngDataUrlDimensions('')).toBeNull();
    expect(parsePngDataUrlDimensions(null)).toBeNull();
    expect(parsePngDataUrlDimensions('data:image/jpeg;base64,AAAA')).toBeNull();
    expect(parsePngDataUrlDimensions(`${SCREENSHOT_PNG_DATA_URL_PREFIX}AAAA`)).toBeNull();
    // 256 字节以上但超出 data URL 长度上限。
    expect(
      parsePngDataUrlDimensions(pngDataUrl(10, 10) + 'A'.repeat(MAX_SCREENSHOT_DATA_URL_LENGTH)),
    ).toBeNull();
  });

  it('parseScreenshotPngPayload：声明尺寸必须与 PNG 头一致', () => {
    const png = pngDataUrl(100, 50);
    expect(parseScreenshotPngPayload({ pngDataUrl: png, width: 100, height: 50 })).toEqual({
      pngDataUrl: png,
      width: 100,
      height: 50,
    });
    expect(parseScreenshotPngPayload({ pngDataUrl: png, width: 99, height: 50 })).toBeNull();
    expect(parseScreenshotPngPayload({ pngDataUrl: png, width: 100, height: 51 })).toBeNull();
    expect(parseScreenshotPngPayload({ pngDataUrl: png, width: 0, height: 50 })).toBeNull();
    expect(parseScreenshotPngPayload({ pngDataUrl: 'x', width: 100, height: 50 })).toBeNull();
    expect(parseScreenshotPngPayload(null)).toBeNull();
  });

  it('pngDataUrlToBytes 解码 base64', () => {
    const bytes = pngDataUrlToBytes(pngDataUrl(1, 1));
    expect(bytes.length).toBe(24);
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('buildScreenshotOverlayTarget 支持钉图窗口 kind', () => {
    const prod = buildScreenshotOverlayTarget({
      isPackaged: true,
      rendererIndexPath: '/app/index.html',
      windowKind: 'screenshot-pin',
    });
    expect(prod).toEqual({
      kind: 'file',
      path: '/app/index.html',
      query: { [SCREENSHOT_OVERLAY_QUERY_KEY]: SCREENSHOT_PIN_QUERY_VALUE },
    });
    const dev = buildScreenshotOverlayTarget({
      isPackaged: false,
      devRendererUrl: 'http://localhost:5173',
      rendererIndexPath: '/app/index.html',
      windowKind: 'screenshot-pin',
    });
    expect(dev).toEqual({
      kind: 'url',
      url: `http://localhost:5173/?${SCREENSHOT_OVERLAY_QUERY_KEY}=${SCREENSHOT_PIN_QUERY_VALUE}`,
    });
  });

  it('screenshotDefaultFileName 带时间戳', () => {
    expect(screenshotDefaultFileName(new Date(2026, 11, 31, 3, 5, 9))).toBe(
      'screenshot-20261231-030509.png',
    );
  });

  it('computePinWindowBounds：按缩放比换算 DIP、超 70% 工作区等比缩小、夹在工作区内、多张阶梯错开', () => {
    const workArea = { x: 0, y: 0, width: 1000, height: 800 };
    // Retina 2x：800×600 物理像素 → 400×300 DIP，居中在光标附近。
    const first = computePinWindowBounds({
      widthPx: 800,
      heightPx: 600,
      scaleFactor: 2,
      workArea,
      cursor: { x: 500, y: 400 },
      offsetIndex: 0,
    });
    expect(first).toEqual({ x: 288, y: 238, width: 400, height: 300 });

    const second = computePinWindowBounds({
      widthPx: 800,
      heightPx: 600,
      scaleFactor: 2,
      workArea,
      cursor: { x: 500, y: 400 },
      offsetIndex: 1,
    });
    expect(second.x).toBe(first.x + 24);
    expect(second.y).toBe(first.y + 24);

    // 超出工作区 70% 等比缩小。
    const huge = computePinWindowBounds({
      widthPx: 3000,
      heightPx: 1000,
      scaleFactor: 1,
      workArea,
      cursor: { x: 0, y: 0 },
      offsetIndex: 0,
    });
    expect(huge.width).toBe(700);
    expect(huge.height).toBe(Math.round(1000 * (700 / 3000)));
    expect(huge.x).toBe(0);
    expect(huge.y).toBe(0);

    // 光标靠右下：夹在工作区内。
    const clamped = computePinWindowBounds({
      widthPx: 400,
      heightPx: 300,
      scaleFactor: 1,
      workArea,
      cursor: { x: 990, y: 790 },
      offsetIndex: 0,
    });
    expect(clamped.x).toBe(600);
    expect(clamped.y).toBe(500);

    // 异常 scaleFactor / 负 offset 兜底。
    const fallback = computePinWindowBounds({
      widthPx: 100,
      heightPx: 50,
      scaleFactor: 0,
      workArea,
      cursor: { x: 500, y: 400 },
      offsetIndex: -3,
    });
    expect(fallback.width).toBe(100);
    expect(fallback.height).toBe(50);
  });
});
