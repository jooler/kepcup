/**
 * 纯 Node 的 ZIP 读写（不依赖第三方库）：
 * - 读：解析中央目录、按需读取 / 有上限解压（用于校验 .kepcup 与读取包内 plugin.json、图标、.mcpb）；
 *   拒绝 ZIP64、分卷、加密条目，识别符号链接条目（Unix 模式位）。
 * - 写：确定性的单层 ZIP（条目排序、固定时间戳、固定权限），用于构建发布用的 .mcpb。
 * 条目路径安全规则与 Connect 服务端 submission_package.go 同口径。
 */
import { open } from 'node:fs/promises';
import { createInflateRaw, deflateRawSync, inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;

/** @param {number} len */
function bufferAlloc(len) {
  return Buffer.alloc(len);
}

/**
 * 规范化并校验 ZIP 条目路径（与 Connect normalizeZipEntryPath 同口径）。
 * @param {string} name
 * @param {boolean} allowDirTrailingSlash
 * @returns {string}
 */
export function normalizeZipEntryPath(name, allowDirTrailingSlash) {
  if (typeof name !== 'string' || name === '') throw new Error('ZIP 条目路径为空');
  if (name.includes('\\') || name.includes('\u0000')) {
    throw new Error(`ZIP 条目路径不合法：${name}`);
  }
  let clean = name.startsWith('./') ? name.slice(2) : name;
  if (clean === '' || clean.startsWith('/')) {
    throw new Error(`ZIP 条目路径不合法：${name}`);
  }
  if (clean.endsWith('/')) {
    if (!allowDirTrailingSlash) throw new Error(`ZIP 条目路径不合法：${name}`);
    clean = clean.slice(0, -1);
    if (clean === '') throw new Error(`ZIP 条目路径不合法：${name}`);
  }
  for (const part of clean.split('/')) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`ZIP 条目路径不合法：${name}`);
    }
  }
  return clean;
}

/** @param {Buffer} comp @param {number} limitBytes @returns {Promise<Buffer>} */
function inflatePrefix(comp, limitBytes) {
  return new Promise((resolve, reject) => {
    const inflate = createInflateRaw();
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (cb) => {
      if (settled) return;
      settled = true;
      cb();
    };
    inflate.on('data', (chunk) => {
      if (settled) return;
      const remaining = limitBytes - total;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          total += remaining;
        }
        finish(() => resolve(Buffer.concat(chunks)));
        inflate.destroy();
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    inflate.on('end', () => {
      finish(() => resolve(Buffer.concat(chunks)));
    });
    inflate.on('error', (error) => {
      if (settled) return;
      finish(() => reject(error));
    });
    inflate.end(comp);
  });
}

export class ZipArchive {
  /**
   * @param {import('node:fs/promises').FileHandle} fh
   * @param {number} fileSize
   * @param {Array<any>} entries
   * @param {string} label
   */
  constructor(fh, fileSize, entries, label) {
    this.fh = fh;
    this.fileSize = fileSize;
    this.entries = entries;
    this.label = label;
  }

  /**
   * @param {string} filePath
   * @param {{ label?: string }} [options]
   */
  static async open(filePath, options = {}) {
    const label = options.label ?? '.zip';
    const fh = await open(filePath, 'r');
    try {
      const info = await fh.stat();
      if (!info.isFile()) throw new Error(`${label} 不是文件`);
      const size = info.size;
      if (size < 22) throw new Error(`不是有效的 ${label} 归档（文件过小）`);
      const tailLength = Math.min(size, 22 + 0xffff);
      const tail = bufferAlloc(tailLength);
      await fh.read(tail, 0, tailLength, size - tailLength);
      // TODO(建议5): 未校验 EOCD 注释长度是否正好到文件尾（Go archive/zip 会验）；
      // 当前只在构造输入下提前报错，不会误判安全，后续可补 `index + 22 + commentLength === tail.length`。
      let eocdPos = -1;
      for (let index = tail.length - 22; index >= 0; index -= 1) {
        if (tail.readUInt32LE(index) === EOCD_SIGNATURE) {
          eocdPos = index;
          break;
        }
      }
      if (eocdPos < 0) throw new Error(`不是有效的 ${label} 归档（找不到目录结尾记录）`);
      const eocdAbsolute = size - tailLength + eocdPos;
      if (eocdAbsolute >= 20) {
        const locator = bufferAlloc(4);
        await fh.read(locator, 0, 4, eocdAbsolute - 20);
        if (locator.readUInt32LE(0) === ZIP64_LOCATOR_SIGNATURE) {
          throw new Error(`不支持 ZIP64 归档（${label}）`);
        }
      }
      const diskNumber = tail.readUInt16LE(eocdPos + 4);
      const centralDisk = tail.readUInt16LE(eocdPos + 6);
      const entriesOnDisk = tail.readUInt16LE(eocdPos + 8);
      const entriesTotal = tail.readUInt16LE(eocdPos + 10);
      const centralSize = tail.readUInt32LE(eocdPos + 12);
      const centralOffset = tail.readUInt32LE(eocdPos + 16);
      if (
        entriesOnDisk === 0xffff ||
        entriesTotal === 0xffff ||
        centralSize === 0xffffffff ||
        centralOffset === 0xffffffff
      ) {
        throw new Error(`不支持 ZIP64 归档（${label}）`);
      }
      if (diskNumber !== 0 || centralDisk !== 0) {
        throw new Error(`不支持分卷 ZIP 归档（${label}）`);
      }
      if (entriesOnDisk !== entriesTotal) {
        throw new Error(`ZIP 中央目录条目数不一致（${label}）`);
      }
      if (centralOffset + centralSize > size) {
        throw new Error(`ZIP 中央目录越界（${label}）`);
      }
      const central = bufferAlloc(centralSize);
      if (centralSize > 0) await fh.read(central, 0, centralSize, centralOffset);
      /** @type {Array<any>} */
      const entries = [];
      let cursor = 0;
      for (let index = 0; index < entriesTotal; index += 1) {
        if (cursor + 46 > central.length || central.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
          throw new Error(`ZIP 中央目录损坏（${label}）`);
        }
        const versionMadeBy = central.readUInt16LE(cursor + 4);
        const flags = central.readUInt16LE(cursor + 8);
        const method = central.readUInt16LE(cursor + 10);
        const crc = central.readUInt32LE(cursor + 16);
        const compressedSize = central.readUInt32LE(cursor + 20);
        const sizeUncompressed = central.readUInt32LE(cursor + 24);
        const nameLength = central.readUInt16LE(cursor + 28);
        const extraLength = central.readUInt16LE(cursor + 30);
        const commentLength = central.readUInt16LE(cursor + 32);
        const externalAttributes = central.readUInt32LE(cursor + 38);
        const localOffset = central.readUInt32LE(cursor + 42);
        if (cursor + 46 + nameLength > central.length) {
          throw new Error(`ZIP 中央目录条目损坏（${label}）`);
        }
        const rawName = central.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
        const hostOs = versionMadeBy >> 8;
        // Unix (3) 与 macOS (19) 都读 externalAttributes 的高 16 位 Unix 模式：
        // 与 packages/package-guard/src/zip.ts 及服务端 Go archive/zip（creatorUnix/creatorMacOSX）同口径。
        const unixMode = hostOs === 3 || hostOs === 19 ? externalAttributes >>> 16 : 0;
        const isSymlink = (unixMode & 0o170000) === 0o120000;
        entries.push({
          name: rawName,
          isDirectory: rawName.endsWith('/'),
          isSymlink,
          flags,
          method,
          crc32: crc,
          compressedSize,
          size: sizeUncompressed,
          localOffset,
          unixMode,
        });
        cursor += 46 + nameLength + extraLength + commentLength;
      }
      return new ZipArchive(fh, size, entries, label);
    } catch (error) {
      await fh.close().catch(() => {});
      throw error;
    }
  }

  async close() {
    await this.fh.close().catch(() => {});
  }

  /** @param {any} entry */
  async #readCompressed(entry) {
    if ((entry.flags & 0x1) !== 0) throw new Error(`不支持加密的 ZIP 条目：${entry.name}`);
    if (entry.localOffset + 30 > this.fileSize) throw new Error(`ZIP 条目越界：${entry.name}`);
    const header = bufferAlloc(30);
    await this.fh.read(header, 0, 30, entry.localOffset);
    if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) {
      throw new Error(`ZIP 本地文件头损坏：${entry.name}`);
    }
    const nameLength = header.readUInt16LE(26);
    const extraLength = header.readUInt16LE(28);
    const dataStart = entry.localOffset + 30 + nameLength + extraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > this.fileSize) throw new Error(`ZIP 条目数据越界：${entry.name}`);
    // TODO(建议5): 按 central directory 声明的 compressedSize 一次性 Buffer.alloc；
    // 恶意包可触发最大约 200MiB 的分配（受包体上限约束），后续可改为分块流式读取。
    const comp = bufferAlloc(entry.compressedSize);
    if (comp.length > 0) await this.fh.read(comp, 0, comp.length, dataStart);
    return comp;
  }

  /**
   * 读取并解压一个条目；超过 maxBytes 抛错。
   * @param {any} entry
   * @param {{ maxBytes?: number }} [options]
   */
  async read(entry, options = {}) {
    const maxBytes = options.maxBytes ?? entry.size;
    if (entry.size > maxBytes) throw new Error(`条目过大：${entry.name}`);
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(`不支持的 ZIP 压缩方式（${entry.method}）：${entry.name}`);
    }
    const comp = await this.#readCompressed(entry);
    if (entry.method === 0) {
      if (comp.length > maxBytes) throw new Error(`条目过大：${entry.name}`);
      return comp;
    }
    if (comp.length === 0) return Buffer.alloc(0);
    let out;
    try {
      out = inflateRawSync(comp, { maxOutputLength: Math.max(1, maxBytes) });
    } catch (error) {
      throw new Error(
        `解压失败：${entry.name}（${error instanceof Error ? error.message : String(error)}）`,
        {
          cause: error,
        },
      );
    }
    if (out.length > maxBytes) throw new Error(`条目过大：${entry.name}`);
    return out;
  }

  /**
   * 只读取解压后的前 limitBytes 字节（用于大文本源码的行数统计）。
   * @param {any} entry
   * @param {number} limitBytes
   */
  async readPrefix(entry, limitBytes) {
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(`不支持的 ZIP 压缩方式（${entry.method}）：${entry.name}`);
    }
    if (entry.size === 0) return Buffer.alloc(0);
    const comp = await this.#readCompressed(entry);
    if (entry.method === 0) return comp.subarray(0, Math.min(comp.length, limitBytes));
    if (comp.length === 0) return Buffer.alloc(0);
    try {
      return await inflatePrefix(comp, limitBytes);
    } catch (error) {
      throw new Error(
        `解压失败：${entry.name}（${error instanceof Error ? error.message : String(error)}）`,
        {
          cause: error,
        },
      );
    }
  }

  /** 校验条目字节的 CRC32（可选；测试 / 诊断用）。 @param {any} entry @param {Buffer} data */
  verifyCrc(entry, data) {
    return crc32(data) === entry.crc32;
  }
}

// --- 写：确定性 ZIP ------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** @param {Buffer} buffer */
export function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 构建确定性 ZIP：条目按名称排序、时间戳固定为 1980-01-01 00:00、Unix 权限默认 0644
 * （可通过 entry.mode 覆盖，测试用于构造符号链接条目）；无 ZIP64。
 * @param {Array<{ name: string, data: Buffer, mode?: number }>} entries
 * @returns {Buffer}
 */
export function buildZip(entries) {
  const DOS_DATE = 0x0021; // 1980-01-01
  const DOS_TIME = 0;
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of sorted) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const body = raw.length > 0 ? deflateRawSync(raw, { level: 9 }) : raw;
    const method = raw.length > 0 ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const mode = entry.mode ?? 0o644;
    const hostOs = entry.hostOs ?? 3; // 测试用：0 = MS-DOS，3 = Unix，19 = macOS
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(((hostOs & 0xff) << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}
