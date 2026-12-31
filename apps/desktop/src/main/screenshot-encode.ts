import { crc32 as nodeCrc32, deflate } from 'node:zlib';
import { SCREENSHOT_PNG_DATA_URL_PREFIX } from './screenshot-capture';

/**
 * 截图临界路径上的 PNG 编码（主进程，纯逻辑、不依赖 electron 运行时，便于单测）：
 *
 * `NativeImage.toDataURL()` 会在主进程同步做 PNG 压缩 + base64，Retina / 5K 整屏
 * （数百万到上千万像素）时主进程事件循环被阻塞、耗时数百毫秒到 1 秒级。这里改为：
 * - 取 `NativeImage.toBitmap()` 的原始像素（一次 memcpy，无压缩）；
 * - 按探测到的通道顺序转成 RGBA（屏幕截图强制不透明 alpha=255）；
 * - 每行 filter=0 后交给 Node zlib 的线程池异步 deflate（压缩等级 1，编码快很多，
 *   产物略大但解码也更快），不阻塞主进程；
 * - 按 PNG 规范拼 IHDR / IDAT / IEND chunks 并输出 data URL（契约与原来一致）。
 *
 * 通道顺序是平台相关的（macOS / Windows / Linux Chromium 的 N32 是 BGRA）：用一张
 * 内嵌的 1×1 已知颜色 PNG 经 `nativeImage.createFromBuffer` 解码后读 `toBitmap()`
 * 探测；探测失败 / 体积不匹配 / 编码异常时调用方回落到 `toDataURL()`。
 */

export type ScreenshotBitmapPixelFormat = 'bgra' | 'rgba';

/** 已知颜色的 1×1 PNG（像素 RGB = 0x12 0x34 0x56，alpha 0xFF），用于探测位图通道顺序。 */
export const BITMAP_FORMAT_SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWMQMgn7DwAClAGc7yvFrQAAAABJRU5ErkJggg==';
export const BITMAP_FORMAT_SAMPLE_RGB = [0x12, 0x34, 0x56] as const;

/** 单张截图像素上限（防御异常尺寸导致超大内存分配；8K 也仅 ~33M 像素）。 */
export const MAX_ENCODE_PIXELS = 100_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 从原始位图首个像素（RGBA/BGRA 字节）判定通道顺序；不匹配返回 null（触发回落）。 */
export function detectBitmapPixelFormat(sample: Uint8Array): ScreenshotBitmapPixelFormat | null {
  if (sample.length < 4) return null;
  const [r, g, b] = BITMAP_FORMAT_SAMPLE_RGB;
  const b0 = sample[0] ?? -1;
  const b1 = sample[1] ?? -1;
  const b2 = sample[2] ?? -1;
  if (b0 === b && b1 === g && b2 === r) return 'bgra';
  if (b0 === r && b1 === g && b2 === b) return 'rgba';
  return null;
}

let crcTable: Uint32Array | null = null;

/**
 * CRC-32（PNG chunk 校验）：优先用 Node 内置 `zlib.crc32`（C++ 实现，大 IDAT 比 JS
 * 表查快一个量级）；旧运行时不暴露时回落纯 JS 表查。
 */
export function pngCrc32(data: Uint8Array): number {
  if (typeof nodeCrc32 === 'function') return nodeCrc32(data) >>> 0;
  let table = crcTable;
  if (table === null) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[n] = c >>> 0;
    }
    crcTable = table;
  }
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index++) {
    const byte = data[index] ?? 0;
    crc = ((table[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(pngCrc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function deflateAsync(data: Uint8Array, level: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    deflate(data, { level }, (error, result) => {
      if (error !== null && error !== undefined) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      resolve(result);
    });
  });
}

/**
 * 原始位图 → 每行 filter=0 的 PNG 扫描线（RGBA、不透明）。
 * 同时完成通道重排（BGRA → RGBA）与 alpha 归一，避免额外中转缓冲。
 */
const NATIVE_BITMAPS_ARE_LITTLE_ENDIAN = ((): boolean => {
  const probe = new Uint8Array(new Uint32Array([1]).buffer);
  return probe[0] === 1;
})();

export function buildPngScanlines(input: {
  pixels: Uint8Array;
  width: number;
  height: number;
  pixelFormat: ScreenshotBitmapPixelFormat;
}): Buffer | null {
  const { pixels, width, height, pixelFormat } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width < 1 || height < 1) return null;
  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount) || pixelCount > MAX_ENCODE_PIXELS) return null;
  const rowBytes = width * 4;
  const totalBytes = pixelCount * 4;
  if (pixels.byteLength < totalBytes) return null;
  const raw = Buffer.allocUnsafe((rowBytes + 1) * height);

  // 快路径（BGRA、小端、4 字节对齐）：Uint32 一次换序 + 按行原生 memcpy，
  // 比逐字节循环快一个量级（5K 屏 1500 万像素 ~ 数十毫秒）。
  if (pixelFormat === 'bgra' && NATIVE_BITMAPS_ARE_LITTLE_ENDIAN && pixels.byteOffset % 4 === 0) {
    const rgba = Buffer.allocUnsafe(totalBytes);
    const source32 = new Uint32Array(pixels.buffer, pixels.byteOffset, pixelCount);
    const target32 = new Uint32Array(rgba.buffer, rgba.byteOffset, pixelCount);
    for (let index = 0; index < pixelCount; index++) {
      const value = source32[index] ?? 0;
      // BGRA(LE) → RGBA(LE) 并强制 alpha=255：屏幕截图不透明，避免预乘 alpha 残值发暗。
      target32[index] =
        0xff000000 |
        ((value & 0x000000ff) << 16) |
        (value & 0x0000ff00) |
        ((value >>> 16) & 0x000000ff);
    }
    for (let y = 0; y < height; y++) {
      const outRow = y * (rowBytes + 1);
      raw[outRow] = 0; // filter: None
      rgba.copy(raw, outRow + 1, y * rowBytes, (y + 1) * rowBytes);
    }
    return raw;
  }

  // 通用逐字节路径（RGBA / 未对齐 / 大端）。
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0; // filter: None
    let source = y * rowBytes;
    for (let x = 0; x < width; x++) {
      if (pixelFormat === 'bgra') {
        raw[offset++] = pixels[source + 2] ?? 0;
        raw[offset++] = pixels[source + 1] ?? 0;
        raw[offset++] = pixels[source] ?? 0;
      } else {
        raw[offset++] = pixels[source] ?? 0;
        raw[offset++] = pixels[source + 1] ?? 0;
        raw[offset++] = pixels[source + 2] ?? 0;
      }
      raw[offset++] = 255; // 屏幕截图不透明：避免预乘 alpha 残值导致发暗
      source += 4;
    }
  }
  return raw;
}

/**
 * 原始位图 → PNG 字节（RGBA 8-bit，filter 0，zlib 等级 1）。
 * 输入尺寸/体积不合法或编码失败返回 null（调用方回落 `NativeImage.toDataURL()`）。
 */
export async function encodeBitmapToPng(input: {
  pixels: Uint8Array;
  width: number;
  height: number;
  pixelFormat: ScreenshotBitmapPixelFormat;
  level?: number;
}): Promise<Buffer | null> {
  const { pixels, width, height, pixelFormat } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width < 1 || height < 1) return null;
  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount) || pixelCount > MAX_ENCODE_PIXELS) return null;
  if (pixels.byteLength < pixelCount * 4) return null;
  const raw = buildPngScanlines({ pixels, width, height, pixelFormat });
  if (raw === null) return null;
  try {
    const level = input.level ?? 1;
    const compressed = await deflateAsync(raw, level);
    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type: RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    return Buffer.concat([
      PNG_SIGNATURE,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', compressed),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  } catch {
    return null;
  }
}

/** 原始位图 → PNG data URL（供 overlay `ScreenshotOverlaySessionConfig.dataUrl` 使用）。 */
export async function encodeBitmapToPngDataUrl(input: {
  pixels: Uint8Array;
  width: number;
  height: number;
  pixelFormat: ScreenshotBitmapPixelFormat;
  level?: number;
}): Promise<string | null> {
  const png = await encodeBitmapToPng(input);
  if (png === null) return null;
  return `${SCREENSHOT_PNG_DATA_URL_PREFIX}${png.toString('base64')}`;
}
