async function bytesToBase64(bytes: Uint8Array): Promise<string> {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * 把图片文件解码成 HTMLImageElement（SVG 也能走 <img> 光栅化，是裁切的统一入口）。
 * 调用方负责在用完后 `URL.revokeObjectURL`。
 */
export async function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch (error) {
    URL.revokeObjectURL(url);
    throw new Error('image decode failed', { cause: error });
  }
  return image;
}

/** 释放 loadImageFromFile 的 object URL（单独导出便于 finally 里成对调用）。 */
export function revokeLoadedImage(image: HTMLImageElement): void {
  if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
}

/** SVG 文件（type 可能为空或 application/octet-stream，按扩展名兜底）。 */
export function isSvgImage(file: File): boolean {
  return file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
}

/** SVG 光栅化的最长边像素：裁切最坏放大 5 倍到 256px，2048 长边仍有余量。 */
export const SVG_RASTER_SIDE = 2048;

/**
 * SVG → 高分辨率位图 canvas，作为裁切源。
 *
 * Chromium 对 SVG `<img>` 直接 `drawImage(img, sx, sy, sw, sh, …)` 时，源矩形按
 * 内禀默认尺寸（无 width/height 的 SVG 约 150px）错位放大：150×150 的 SVG 裁出来
 * 比预览放大约 1.7 倍且偏移，确认后的头像像没缩放到容器大小。先整张光栅化到画布
 * （不带源矩形，SVG 上写法正确），再从画布按源矩形裁切——canvas 坐标系下源矩形
 * 严格生效；顺带把内禀尺寸很小的 SVG 提到 2048 长边，避免放大发糊。
 */
export function rasterizeSvgImage(
  image: HTMLImageElement,
  maxSide = SVG_RASTER_SIDE,
): HTMLCanvasElement {
  const scale = maxSide / Math.max(image.naturalWidth || 1, image.naturalHeight || 1);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round((image.naturalWidth || 1) * scale));
  canvas.height = Math.max(1, Math.round((image.naturalHeight || 1) * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d unavailable');
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * 裁切结果（canvas 已按方形画好）→ 头像上传载荷：统一缩到 ≤256×256 再编码 PNG，
 * 控制 RPC 体积与落盘大小（core 侧另有 3 MB 上限兜底）。
 */
export async function canvasToAvatarPayload(
  source: HTMLCanvasElement,
  max = 256,
): Promise<{ mime: 'image/png'; bytesBase64: string }> {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, max / Math.max(source.width, source.height));
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d unavailable');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('png encode failed');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { mime: 'image/png', bytesBase64: await bytesToBase64(bytes) };
}
