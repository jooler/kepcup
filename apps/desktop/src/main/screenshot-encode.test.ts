import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  BITMAP_FORMAT_SAMPLE_PNG_BASE64,
  BITMAP_FORMAT_SAMPLE_RGB,
  MAX_ENCODE_PIXELS,
  buildPngScanlines,
  detectBitmapPixelFormat,
  encodeBitmapToPng,
  encodeBitmapToPngDataUrl,
  pngCrc32,
} from './screenshot-encode';
import { SCREENSHOT_PNG_DATA_URL_PREFIX } from './screenshot-capture';

interface PngChunk {
  type: string;
  data: Buffer;
  crc: number;
}

function parsePngDataUrl(dataUrl: string): { chunks: PngChunk[]; raw: Buffer } {
  expect(dataUrl.startsWith(SCREENSHOT_PNG_DATA_URL_PREFIX)).toBe(true);
  const png = Buffer.from(dataUrl.slice(SCREENSHOT_PNG_DATA_URL_PREFIX.length), 'base64');
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const chunks: PngChunk[] = [];
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    const crc = png.readUInt32BE(offset + 8 + length);
    chunks.push({ type, data, crc });
    offset += 12 + length;
  }
  expect(offset).toBe(png.length);
  const idat = Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((c) => c.data));
  return { chunks, raw: inflateSync(idat) };
}

describe('截图 PNG 编码（原始位图 → PNG data URL）', () => {
  it('探测位图通道顺序：BGRA / RGBA / 未知', () => {
    const [r, g, b] = BITMAP_FORMAT_SAMPLE_RGB;
    expect(detectBitmapPixelFormat(Uint8Array.from([b, g, r, 255]))).toBe('bgra');
    expect(detectBitmapPixelFormat(Uint8Array.from([r, g, b, 255]))).toBe('rgba');
    expect(detectBitmapPixelFormat(Uint8Array.from([1, 2, 3, 255]))).toBeNull();
    expect(detectBitmapPixelFormat(Uint8Array.from([r, g, b]))).toBeNull();
    // 内嵌探测样张确实是已知颜色的 PNG（base64 合法）。
    expect(Buffer.from(BITMAP_FORMAT_SAMPLE_PNG_BASE64, 'base64').subarray(1, 4).toString()).toBe(
      'PNG',
    );
  });

  it('BGRA 原始像素编码为合法 PNG：通道换序、强制不透明、filter 0、CRC 正确', async () => {
    // 2×2：像素依次 BGRA = [10,20,30,255] / [0,0,0,0] / [255,0,0,128] / [1,2,3,4]
    const pixels = Uint8Array.from([10, 20, 30, 255, 0, 0, 0, 0, 255, 0, 0, 128, 1, 2, 3, 4]);
    const dataUrl = await encodeBitmapToPngDataUrl({
      pixels,
      width: 2,
      height: 2,
      pixelFormat: 'bgra',
    });
    expect(dataUrl).not.toBeNull();
    const { chunks, raw } = parsePngDataUrl(dataUrl!);
    expect(chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    // 每个 chunk 的 CRC 与 pngCrc32 一致。
    for (const chunk of chunks) {
      const body = Buffer.concat([Buffer.from(chunk.type, 'ascii'), chunk.data]);
      expect(chunk.crc).toBe(pngCrc32(body));
    }
    const ihdr = chunks[0]!.data;
    expect(ihdr.readUInt32BE(0)).toBe(2);
    expect(ihdr.readUInt32BE(4)).toBe(2);
    expect([...ihdr.subarray(8)]).toEqual([8, 6, 0, 0, 0]);
    // 每行 filter=0；BGRA→RGBA；alpha 一律 255。
    expect([...raw]).toEqual([0, 30, 20, 10, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 3, 2, 1, 255]);
  });

  it('RGBA 原始像素直接写入（不换 R/B），scanlines 结构正确', () => {
    const pixels = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const raw = buildPngScanlines({ pixels, width: 2, height: 1, pixelFormat: 'rgba' });
    expect(raw).not.toBeNull();
    expect([...raw!]).toEqual([0, 1, 2, 3, 255, 5, 6, 7, 255]);
  });

  it('BGRA 非 4 字节对齐的切片走逐字节路径，结果与对齐路径一致', () => {
    const backing = Uint8Array.from([99, 99, 10, 20, 30, 255, 1, 2, 3, 4]);
    const pixels = backing.subarray(2);
    expect(pixels.byteOffset % 4).not.toBe(0);
    const raw = buildPngScanlines({ pixels, width: 2, height: 1, pixelFormat: 'bgra' });
    expect(raw).not.toBeNull();
    expect([...raw!]).toEqual([0, 30, 20, 10, 255, 3, 2, 1, 255]);
  });

  it('pngCrc32 与标准 CRC-32 已知值一致', () => {
    expect(pngCrc32(Buffer.from('IEND'))).toBe(0xae426082);
    expect(pngCrc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('尺寸 / 体积非法时返回 null（调用方回落 toDataURL）', async () => {
    const pixels = new Uint8Array(16);
    await expect(
      encodeBitmapToPng({ pixels, width: 0, height: 2, pixelFormat: 'bgra' }),
    ).resolves.toBeNull();
    await expect(
      encodeBitmapToPng({ pixels, width: 2, height: 0, pixelFormat: 'bgra' }),
    ).resolves.toBeNull();
    await expect(
      encodeBitmapToPng({ pixels, width: 2.5, height: 2, pixelFormat: 'bgra' }),
    ).resolves.toBeNull();
    // 2×2 需要 16 字节，只给 15 字节。
    await expect(
      encodeBitmapToPng({ pixels: new Uint8Array(15), width: 2, height: 2, pixelFormat: 'bgra' }),
    ).resolves.toBeNull();
    await expect(
      encodeBitmapToPng({
        pixels,
        width: MAX_ENCODE_PIXELS,
        height: 2,
        pixelFormat: 'bgra',
      }),
    ).resolves.toBeNull();
    expect(
      buildPngScanlines({ pixels: new Uint8Array(3), width: 1, height: 1, pixelFormat: 'rgba' }),
    ).toBeNull();
  });

  it('可分多块场景：较大尺寸编码尺寸正确（原始像素回读一致）', async () => {
    const width = 33;
    const height = 17;
    const pixels = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      pixels[i * 4] = (i * 7) & 0xff; // B
      pixels[i * 4 + 1] = (i * 3) & 0xff; // G
      pixels[i * 4 + 2] = (i * 11) & 0xff; // R
      pixels[i * 4 + 3] = 255;
    }
    const png = await encodeBitmapToPng({ pixels, width, height, pixelFormat: 'bgra' });
    expect(png).not.toBeNull();
    const dataUrl = `${SCREENSHOT_PNG_DATA_URL_PREFIX}${png!.toString('base64')}`;
    const { chunks, raw } = parsePngDataUrl(dataUrl);
    expect(chunks[0]!.data.readUInt32BE(0)).toBe(width);
    expect(chunks[0]!.data.readUInt32BE(4)).toBe(height);
    const rowBytes = width * 4;
    expect(raw.length).toBe((rowBytes + 1) * height);
    for (let y = 0; y < height; y++) {
      expect(raw[y * (rowBytes + 1)]).toBe(0);
      for (let x = 0; x < width; x++) {
        const source = (y * width + x) * 4;
        const target = y * (rowBytes + 1) + 1 + x * 4;
        expect(raw[target]).toBe(pixels[source + 2]);
        expect(raw[target + 1]).toBe(pixels[source + 1]);
        expect(raw[target + 2]).toBe(pixels[source]);
        expect(raw[target + 3]).toBe(255);
      }
    }
  });
});
