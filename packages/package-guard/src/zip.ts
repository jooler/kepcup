import { open, type FileHandle } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

/**
 * Minimal read-only ZIP reader (stored + deflate, no ZIP64, no encryption) for
 * plugin-style archives. Reads only the central directory plus the byte ranges of the
 * requested entries, and enforces hard caps so a hostile archive cannot exhaust
 * memory or disk before extraction is even decided.
 *
 * Error and archive-label policies are injected by the host: the MCPB installer throws
 * `MCPB_INVALID` with the `.mcpb` label, the plugin pipeline throws `PLUGIN_INVALID`
 * with `.kepcup`, and `@kepcup/package-guard`'s own default is a plain error with the
 * generic `zip` label.
 */

export const ZIP_MAX_ENTRIES = 20_000;
export const ZIP_MAX_ENTRY_BYTES = 200 * 1024 * 1024;
export const ZIP_MAX_UNPACKED_BYTES = 500 * 1024 * 1024;
export const ZIP_MAX_FILE_BYTES = 512 * 1024 * 1024;

const READ_CHUNK_BYTES = 1024 * 1024;
const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

export interface ZipEntry {
  /** Raw entry name as stored (validated separately by {@link safeEntryPath}). */
  name: string;
  isDirectory: boolean;
  /** Unix file-type bits of external attributes (0 when the archive is not Unix-made). */
  unixMode: number;
  isSymlink: boolean;
  compressedSize: number;
  size: number;
  method: number;
  crc32: number;
  localOffset: number;
}

export class PackageGuardError extends Error {}

export type ZipErrorFactory = (message: string) => Error;

export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxUnpackedBytes: number;
  maxFileBytes: number;
}

export interface ZipGuardOptions {
  /** Factory for every rejection; default throws {@link PackageGuardError}. */
  error?: ZipErrorFactory;
  /** Human label of the archive kind in messages; default `'zip'`. */
  label?: string;
  /** Overrides of the hard caps (tests use tiny values); defaults are the `ZIP_MAX_*` constants. */
  limits?: Partial<ZipLimits>;
}

const DEFAULT_LIMITS: ZipLimits = {
  maxEntries: ZIP_MAX_ENTRIES,
  maxEntryBytes: ZIP_MAX_ENTRY_BYTES,
  maxUnpackedBytes: ZIP_MAX_UNPACKED_BYTES,
  maxFileBytes: ZIP_MAX_FILE_BYTES,
};

const defaultError: ZipErrorFactory = (message) => new PackageGuardError(message);
const defaultLabel = 'zip';

export interface ResolvedZipGuard {
  error: ZipErrorFactory;
  label: string;
  limits: ZipLimits;
}

/** Normalizes {@link ZipGuardOptions} into the error / label / limit policy used everywhere. */
export function resolveZipGuard(options: ZipGuardOptions = {}): ResolvedZipGuard {
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ZipLimits)[]) {
    const override = options.limits?.[key];
    if (override !== undefined) limits[key] = override;
  }
  return {
    error: options.error ?? defaultError,
    label: options.label ?? defaultLabel,
    limits,
  };
}

/**
 * Tracks the entry paths of one archive while it is written or extracted. Rejects
 * case-folded duplicates and file/directory nesting conflicts (`a` as a file next to
 * `a/b`), which the filesystem would otherwise surface as bare EEXIST / EISDIR errors.
 */
export class EntryPathTracker {
  readonly #explicit = new Set<string>();
  readonly #files = new Set<string>();
  readonly #directories = new Set<string>();
  readonly #error: ZipErrorFactory;

  constructor(error: ZipErrorFactory = defaultError) {
    this.#error = error;
  }

  /** `safe` is the output of {@link safeEntryPath}; `name` is the raw name used in messages. */
  add(safe: string, isDirectory: boolean, name: string): void {
    const key = safe.toLowerCase();
    if (this.#explicit.has(key)) throw this.#error(`包内有重复路径：${name}`);
    this.#explicit.add(key);
    const conflict = () => this.#error(`包内路径冲突（文件与目录同名）：${name}`);
    const segments = key.split('/');
    const ancestors: string[] = [];
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = segments.slice(0, index).join('/');
      if (this.#files.has(ancestor)) throw conflict();
      ancestors.push(ancestor);
    }
    if (isDirectory) {
      if (this.#files.has(key)) throw conflict();
      this.#directories.add(key);
    } else {
      if (this.#directories.has(key)) throw conflict();
      this.#files.add(key);
    }
    for (const ancestor of ancestors) this.#directories.add(ancestor);
  }
}

/** Reserved Windows device names, with or without an extension. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

let crcTable: Uint32Array | null = null;
export function crc32(buffer: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export class ZipArchive {
  readonly entries: readonly ZipEntry[];
  readonly #handle: FileHandle;

  readonly #fileSize: number;
  /** Both policies live on the instance: opening used them, `read()` keeps using them. */
  readonly #guard: ResolvedZipGuard;

  private constructor(
    handle: FileHandle,
    entries: ZipEntry[],
    fileSize: number,
    guard: ResolvedZipGuard,
  ) {
    this.#handle = handle;
    this.entries = entries;
    this.#fileSize = fileSize;
    this.#guard = guard;
  }

  static async open(filePath: string, options: ZipGuardOptions = {}): Promise<ZipArchive> {
    const guard = resolveZipGuard(options);
    const { error, label, limits } = guard;
    const handle = await open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size > limits.maxFileBytes) throw error('包文件过大');
      if (size < 22) throw error(`不是有效的 ${label}（ZIP）文件`);
      const tailLength = Math.min(size, 22 + 0xffff);
      const tail = Buffer.alloc(tailLength);
      await handle.read(tail, 0, tailLength, size - tailLength);
      let eocd = -1;
      for (let i = tailLength - 22; i >= 0; i -= 1) {
        if (tail.readUInt32LE(i) === EOCD_SIG) {
          eocd = i;
          break;
        }
      }
      if (eocd < 0) throw error(`不是有效的 ${label}（ZIP）文件：找不到目录结尾`);
      const total = tail.readUInt16LE(eocd + 10);
      const cenSize = tail.readUInt32LE(eocd + 12);
      const cenOffset = tail.readUInt32LE(eocd + 16);
      if (total === 0xffff || cenSize === 0xffffffff || cenOffset === 0xffffffff) {
        throw error(`不支持 ZIP64 的 ${label} 包`);
      }
      if (total > limits.maxEntries) throw error(`包内文件过多（上限 ${limits.maxEntries}）`);
      if (cenOffset + cenSize > size) throw error('ZIP 目录越界');
      const cen = Buffer.alloc(cenSize);
      await handle.read(cen, 0, cenSize, cenOffset);
      const entries: ZipEntry[] = [];
      let offset = 0;
      let unpacked = 0;
      for (let i = 0; i < total; i += 1) {
        if (offset + 46 > cenSize || cen.readUInt32LE(offset) !== CEN_SIG) {
          throw error('ZIP 目录损坏');
        }
        const versionMadeBy = cen.readUInt16LE(offset + 4);
        const flags = cen.readUInt16LE(offset + 8);
        const method = cen.readUInt16LE(offset + 10);
        const crc = cen.readUInt32LE(offset + 16);
        const compressedSize = cen.readUInt32LE(offset + 20);
        const entrySize = cen.readUInt32LE(offset + 24);
        const nameLength = cen.readUInt16LE(offset + 28);
        const extraLength = cen.readUInt16LE(offset + 30);
        const commentLength = cen.readUInt16LE(offset + 32);
        const externalAttrs = cen.readUInt32LE(offset + 38);
        const localOffset = cen.readUInt32LE(offset + 42);
        if (offset + 46 + nameLength > cenSize) throw error('ZIP 目录损坏');
        const name = cen.toString('utf8', offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + extraLength + commentLength;
        if ((flags & 1) !== 0) throw error(`不支持加密的 ${label} 包`);
        if (compressedSize === 0xffffffff || entrySize === 0xffffffff) {
          throw error(`不支持 ZIP64 的 ${label} 包`);
        }
        if (entrySize > limits.maxEntryBytes || compressedSize > limits.maxEntryBytes) {
          throw error(`包内文件过大：${name}`);
        }
        // Declared sizes come from the (untrusted) central directory: bound them by the real
        // file before anything is allocated or read.
        if (compressedSize > size || localOffset + 30 + compressedSize > size) {
          throw error(`ZIP 条目大小越界：${name}`);
        }
        if (method === 0 && compressedSize !== entrySize) {
          throw error(`ZIP 条目大小与目录不符：${name}`);
        }
        unpacked += entrySize;
        if (unpacked > limits.maxUnpackedBytes) throw error('包解压后体积超过上限');
        // Unix mode bits only mean something when the archive was made on Unix (host 3) or
        // macOS (host 19) — Go's archive/zip accepts both creators, so symlink / mode
        // detection here must match it (host 19 archives are common for macOS-built plugins).
        const host = versionMadeBy >> 8;
        const unixMode = host === 3 || host === 19 ? (externalAttrs >>> 16) & 0xffff : 0;
        const isSymlink = (unixMode & 0xf000) === 0xa000;
        entries.push({
          name,
          // Directory entries are identified by the trailing slash only, matching the
          // Connect server (`submission_package.go`); unix ModeDir / MS-DOS dir attribute
          // bits alone do not mark a directory.
          isDirectory: name.endsWith('/'),
          unixMode,
          isSymlink,
          compressedSize,
          size: entrySize,
          method,
          crc32: crc,
          localOffset,
        });
      }
      return new ZipArchive(handle, entries, size, guard);
    } catch (error_) {
      await handle.close();
      throw error_;
    }
  }

  get unpackedSize(): number {
    return this.entries.reduce((sum, entry) => sum + entry.size, 0);
  }

  async read(entry: ZipEntry): Promise<Buffer> {
    const header = Buffer.alloc(30);
    const headerRead = await this.#handle.read(header, 0, 30, entry.localOffset);
    if (headerRead.bytesRead !== 30 || header.readUInt32LE(0) !== LOC_SIG) {
      throw this.#guard.error(`ZIP 条目损坏：${entry.name}`);
    }
    const dataStart = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (dataStart + entry.compressedSize > this.#fileSize) {
      throw this.#guard.error(`ZIP 条目被截断：${entry.name}`);
    }
    const compressed = Buffer.alloc(entry.compressedSize);
    // Chunked: a single huge fs.read length aborts the process on some Node versions.
    for (let done = 0; done < entry.compressedSize;) {
      const length = Math.min(READ_CHUNK_BYTES, entry.compressedSize - done);
      const { bytesRead } = await this.#handle.read(compressed, done, length, dataStart + done);
      if (bytesRead === 0) throw this.#guard.error(`ZIP 条目被截断：${entry.name}`);
      done += bytesRead;
    }
    let data: Buffer;
    if (entry.method === 0) {
      data = compressed;
    } else if (entry.method === 8) {
      try {
        // maxOutputLength bounds a decompression bomb to the (already capped) declared size.
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(entry.size, 1) });
      } catch {
        throw this.#guard.error(`ZIP 条目解压失败：${entry.name}`);
      }
    } else {
      throw this.#guard.error(`不支持的压缩方式（${entry.method}）：${entry.name}`);
    }
    if (data.length !== entry.size)
      throw this.#guard.error(`ZIP 条目大小与目录不符：${entry.name}`);
    if (crc32(data) !== entry.crc32) throw this.#guard.error(`ZIP 条目校验失败：${entry.name}`);
    return data;
  }

  async close(): Promise<void> {
    await this.#handle.close();
  }
}

/**
 * Validates an entry name and returns its normalized relative POSIX path
 * (directory names lose the trailing slash). Rejects absolute paths, drive
 * letters, backslashes, NUL, and any `.` / `..` / empty segment (zip-slip).
 */
export function safeEntryPath(name: string, error: ZipErrorFactory = defaultError): string {
  const bad = (reason: string) => error(`包内路径不安全（${reason}）：${JSON.stringify(name)}`);
  if (name.length === 0 || name.length > 1024) throw bad('长度');
  if (name.includes('\0')) throw bad('含 NUL');
  if (name.includes('\\')) throw bad('含反斜杠');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw bad('绝对路径');
  if (name.includes(':')) throw bad('含冒号');
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw bad('越界路径段');
    if (/[. ]$/.test(segment)) throw bad('路径段以点或空格结尾');
    if (WINDOWS_DEVICE_NAME.test(segment)) throw bad('Windows 保留设备名');
  }
  return segments.join('/');
}
