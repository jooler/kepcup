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

export type AvatarImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface AvatarPayload {
  mime: AvatarImageMime;
  bytesBase64: string;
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

export interface AvatarCompressionAttempt {
  mime: AvatarImageMime;
  /** 编码质量（0–1；PNG 忽略质量）。 */
  quality: number;
  /** 输出正方形边长（像素）。 */
  side: number;
}

/** 备注头像裁剪后的最大边长（与个人头像裁切同口径）。 */
export const AVATAR_CROP_MAX_SIDE = 256;
/** 压缩迭代的最小边长：再小也放不进上限时视为失败（正常 64px 一定放得下）。 */
export const AVATAR_CROP_MIN_SIDE = 64;

/**
 * 压缩尝试序列：先无损 PNG（纯色 / 图标体积最小），超限后按体积迭代——
 * 先在同一尺寸逐级降 WebP / JPEG 质量，再缩小边长重复；JPEG 不带透明，
 * 编码时铺白底。导出供单测验证顺序与边界。
 */
export function avatarCompressionAttempts(
  maxSide = AVATAR_CROP_MAX_SIDE,
): AvatarCompressionAttempt[] {
  const cap = Math.max(AVATAR_CROP_MIN_SIDE, Math.min(AVATAR_CROP_MAX_SIDE, Math.round(maxSide)));
  const sides: number[] = [];
  let side = cap;
  while (side > AVATAR_CROP_MIN_SIDE) {
    sides.push(side);
    side = Math.floor(side * 0.8);
  }
  if (sides[sides.length - 1] !== AVATAR_CROP_MIN_SIDE) sides.push(AVATAR_CROP_MIN_SIDE);
  const attempts: AvatarCompressionAttempt[] = [];
  for (let index = 0; index < sides.length; index += 1) {
    const current = sides[index]!;
    if (index === 0) attempts.push({ mime: 'image/png', quality: 1, side: current });
    for (const quality of [0.9, 0.72, 0.55, 0.4]) {
      attempts.push({ mime: 'image/webp', quality, side: current });
    }
    for (const quality of [0.82, 0.62, 0.42, 0.3]) {
      attempts.push({ mime: 'image/jpeg', quality, side: current });
    }
  }
  return attempts;
}

function drawSquare(
  source: HTMLCanvasElement,
  side: number,
  background: string | null,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = side;
  canvas.height = side;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d unavailable');
  if (background !== null) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, side, side);
  }
  // 源画布默认是裁好的正方形；万一不是，按 cover 取中心正方形。
  const sourceSide = Math.min(source.width, source.height);
  const sx = (source.width - sourceSide) / 2;
  const sy = (source.height - sourceSide) / 2;
  ctx.drawImage(source, sx, sy, sourceSide, sourceSide, 0, 0, side, side);
  return canvas;
}

async function encodeCanvasBlob(
  canvas: HTMLCanvasElement,
  mime: AvatarImageMime,
  quality: number,
): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, mime, quality >= 1 ? undefined : quality);
  });
}

/**
 * 裁切结果 → 体积受控的头像载荷：按 {@link avatarCompressionAttempts} 依次编码，
 * 取第一个字节数（解码后）不超过 `maxBytes` 的结果；全部超限则抛错。
 * 浏览器不支持 WebP 编码时会回落成 PNG，按实际 `blob.type` 输出对应 mime。
 */
export async function canvasToCompressedAvatarPayload(
  source: HTMLCanvasElement,
  maxBytes: number,
  options: { maxSide?: number } = {},
): Promise<AvatarPayload> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('invalid avatar size limit');
  }
  const attempts = avatarCompressionAttempts(options.maxSide ?? AVATAR_CROP_MAX_SIDE);
  let lastSize = -1;
  const cache = new Map<string, HTMLCanvasElement>();
  for (const attempt of attempts) {
    const background = attempt.mime === 'image/jpeg' ? '#ffffff' : null;
    const cacheKey = `${attempt.side}:${background ?? 'alpha'}`;
    let canvas = cache.get(cacheKey);
    if (canvas === undefined) {
      canvas = drawSquare(source, attempt.side, background);
      cache.set(cacheKey, canvas);
    }
    const blob = await encodeCanvasBlob(canvas, attempt.mime, attempt.quality);
    if (blob === null) continue;
    lastSize = blob.size;
    if (blob.size > maxBytes) continue;
    const actualMime = (blob.type || attempt.mime) as AvatarImageMime;
    if (actualMime !== 'image/png' && actualMime !== 'image/jpeg' && actualMime !== 'image/webp') {
      continue;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) continue;
    return { mime: actualMime, bytesBase64: await bytesToBase64(bytes) };
  }
  throw new Error(
    `avatar exceeds size limit (${maxBytes} bytes; smallest attempt was ${lastSize} bytes)`,
  );
}
