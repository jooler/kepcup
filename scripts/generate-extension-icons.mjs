#!/usr/bin/env node
// 真实浏览器扩展（infra/chrome-extension）图标生成：
//
//   node scripts/generate-extension-icons.mjs [--store-logo <out.png>]
//
// 品牌图标单一来源是 apps/desktop/resources/KepCup.svg，已由
// apps/desktop/scripts/generate-icons.mjs 栅格化成 resources/icons/{n}x{n}.png 入库。
// 这里直接复用那套已入库的品牌 PNG（不重新渲染、不新增依赖）：
//   - 16 / 32 / 48 / 128 → infra/chrome-extension/icons/icon{n}.png（入库，manifest 引用）
//   - --store-logo <path>：把 512x512 品牌图按面积平均重采样成 300x300 的商店列表
//     Logo（Edge Partner Center 要求 300x300），写到仓库外（待上传产物目录）。
//
// 纯 Node（zlib）实现 PNG 解码 / 重采样 / 编码，零新增依赖。

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const brandDir = path.join(root, 'apps/desktop/resources/icons');
const extIconsDir = path.join(root, 'infra/chrome-extension/icons');
const EXTENSION_ICON_SIZES = [16, 32, 48, 128];
const STORE_LOGO_SIZE = 300;

function parseArgs(argv) {
  const options = { storeLogo: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--store-logo') options.storeLogo = path.resolve(argv[++i]);
    else throw new Error(`未知参数 ${argv[i]}`);
  }
  return options;
}

function crc32(buf) {
  const table = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const byte of buf) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // no filter
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 解码 8-bit RGB / RGBA、非隔行 PNG（品牌图标产物即此格式）。 */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error(`unsupported bit depth ${data[8]}`);
      colorType = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNG unsupported');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error(`unsupported PNG color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`unsupported PNG filter ${filter}`);
      out[x] = value & 0xff;
    }
    prev = out;
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = pixels[i * channels];
    rgba[i * 4 + 1] = pixels[i * channels + 1];
    rgba[i * 4 + 2] = pixels[i * channels + 2];
    rgba[i * 4 + 3] = channels === 4 ? pixels[i * channels + 3] : 255;
  }
  return { width, height, rgba };
}

/** 面积平均重采样（预乘 alpha，避免透明边缘发黑）。 */
function resampleArea(src, dw, dh) {
  const { width: sw, height: sh, rgba } = src;
  const out = Buffer.alloc(dw * dh * 4);
  const sxScale = sw / dw;
  const syScale = sh / dh;
  for (let dy = 0; dy < dh; dy++) {
    const y0 = dy * syScale;
    const y1 = (dy + 1) * syScale;
    for (let dx = 0; dx < dw; dx++) {
      const x0 = dx * sxScale;
      const x1 = (dx + 1) * sxScale;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let total = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        if (wy <= 0) continue;
        for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
          const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const idx = (sy * sw + sx) * 4;
          const alpha = rgba[idx + 3] / 255;
          r += rgba[idx] * alpha * w;
          g += rgba[idx + 1] * alpha * w;
          b += rgba[idx + 2] * alpha * w;
          a += rgba[idx + 3] * w;
          total += w;
        }
      }
      const outIdx = (dy * dw + dx) * 4;
      const alphaSum = a / total;
      const unpremultiply = alphaSum > 0 ? 255 / alphaSum : 0;
      out[outIdx] = Math.round((r / total) * unpremultiply);
      out[outIdx + 1] = Math.round((g / total) * unpremultiply);
      out[outIdx + 2] = Math.round((b / total) * unpremultiply);
      out[outIdx + 3] = Math.round(alphaSum);
    }
  }
  return out;
}

const options = parseArgs(process.argv.slice(2));

mkdirSync(extIconsDir, { recursive: true });
for (const size of EXTENSION_ICON_SIZES) {
  const src = path.join(brandDir, `${size}x${size}.png`);
  const dest = path.join(extIconsDir, `icon${size}.png`);
  copyFileSync(src, dest);
  console.log(`[extension-icons] ${path.relative(root, dest)} ← ${path.relative(root, src)}`);
}

if (options.storeLogo) {
  const src = decodePng(readFileSync(path.join(brandDir, '512x512.png')));
  const resized = resampleArea(src, STORE_LOGO_SIZE, STORE_LOGO_SIZE);
  mkdirSync(path.dirname(options.storeLogo), { recursive: true });
  writeFileSync(options.storeLogo, encodePng(STORE_LOGO_SIZE, STORE_LOGO_SIZE, resized));
  console.log(
    `[extension-icons] store logo ${STORE_LOGO_SIZE}x${STORE_LOGO_SIZE} → ${options.storeLogo}`,
  );
}
console.log('[extension-icons] done');
