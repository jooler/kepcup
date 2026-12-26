#!/usr/bin/env node
// 真实浏览器扩展（infra/chrome-extension）商店上架 zip 打包：
//
//   node scripts/pack-extension.mjs [--out <dir>]
//
// 产物：<out>/kepcup-browser-extension-<version>.zip（缺省 out = release-extension/，已 gitignore）。
// zip 以 manifest.json 为根目录，只带运行时文件：manifest.json、popup.html/css/js、
// service-worker.js、icons/*.png；不带 README.md、.pem、.crx、测试或任何源码外文件。
// manifest 的 `key` 保留（固定扩展 ID dadnflioflaefjdeafmlbojpdpffojij）。
//
// 纯 Node（zlib）写 zip，零新增依赖；条目时间戳固定，同一输入产出同一 sha256。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extDir = path.join(root, 'infra/chrome-extension');
const RUNTIME_FILES = ['manifest.json', 'popup.html', 'popup.css', 'popup.js', 'service-worker.js'];
// 固定时间戳（2026-01-01 00:00:00）保证可复现构建。
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function parseArgs(argv) {
  const options = { out: path.join(root, 'release-extension') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') options.out = path.resolve(argv[++i]);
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

/** 收集并校验要打包的运行时文件（返回按路径排序的 [zip 内路径, 绝对路径]）。 */
function collectEntries(manifest) {
  const entries = [];
  for (const file of RUNTIME_FILES) {
    const abs = path.join(extDir, file);
    if (!existsSync(abs)) throw new Error(`缺少运行时文件：${file}`);
    entries.push([file, abs]);
  }
  const icons = manifest.icons ?? {};
  const actionIcons = manifest.action?.default_icon ?? {};
  const iconFiles = new Set([
    ...Object.values(icons),
    ...(typeof actionIcons === 'string' ? [actionIcons] : Object.values(actionIcons)),
  ]);
  if (iconFiles.size === 0) throw new Error('manifest.json 缺少 icons / action.default_icon');
  for (const rel of [...iconFiles].sort()) {
    const abs = path.join(extDir, rel);
    if (!existsSync(abs)) throw new Error(`manifest 引用的图标不存在：${rel}`);
    entries.push([rel, abs]);
  }
  // icons/ 目录下未被 manifest 引用的 PNG 也一并带上（例如商店列表用的 300px 图不放这里）。
  const iconsDir = path.join(extDir, 'icons');
  if (existsSync(iconsDir)) {
    for (const name of readdirSync(iconsDir).sort()) {
      if (!name.endsWith('.png')) continue;
      const rel = `icons/${name}`;
      if (entries.some(([entry]) => entry === rel)) continue;
      entries.push([rel, path.join(iconsDir, name)]);
    }
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, abs] of entries) {
    const data = readFileSync(abs);
    const compressed = deflateRawSync(data, { level: 9 });
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: unix, v3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: -rw-r--r--
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const options = parseArgs(process.argv.slice(2));
const manifest = JSON.parse(readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
const version = String(manifest.version ?? '');
if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`manifest version 非法：${version}`);
if (!manifest.key) throw new Error('manifest.json 缺少 key（扩展 ID 会被商店重新分配）');

const entries = collectEntries(manifest);
const zip = buildZip(entries);
mkdirSync(options.out, { recursive: true });
const zipPath = path.join(options.out, `kepcup-browser-extension-${version}.zip`);
writeFileSync(zipPath, zip);

console.log(`[pack-extension] ${zipPath}`);
console.log(`[pack-extension] ${entries.length} 个文件，${zip.length} 字节`);
for (const [name, abs] of entries) {
  console.log(`  ${name} (${readFileSync(abs).length} B)`);
}
console.log(`[pack-extension] sha256 ${createHash('sha256').update(zip).digest('hex')}`);
