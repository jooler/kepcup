import { createCipheriv, createDecipheriv, scryptSync } from 'node:crypto';

/**
 * 加密插件包容器（外层 AES-256-GCM 分块，设计 72 §5；与 Go 参考实现
 * `apps/connect/internal/pluginmarket/crypto.go` 逐字节一致）。
 *
 * 布局（全部整数大端）：
 *   header (60 字节) || chunk_0 ct||tag || … || chunk_{N-1} ct||tag
 *
 * Header：
 *   0..7   magic      ASCII "KCUPPKG1"
 *   8      version    0x01
 *   9      kdf        0x01 = scrypt
 *   10..11 reserved   0x0000（解析时必须为 0）
 *   12..15 chunkSize  uint32（16 .. 4MiB；生产 1MiB）
 *   16..19 chunkCount uint32（1..512；空明文 = 1 块）
 *   20..23 scryptN    uint32（2 的幂，1024..2^20）
 *   24..27 scryptR    uint32（1..32）
 *   28..31 scryptP    uint32（1..16）
 *   32..47 salt       16 字节
 *   48..59 baseNonce  12 字节
 *
 * 每块 nonce = baseNonce 前 4 字节不变、后 8 字节与 uint64_be(i) 异或；
 * 每块 AAD = 原样 header(60) || uint64_be(i) || finalFlag（最后一块 0x01，否则 0x00）。
 * 任何认证失败 / 结构不合法都整体失败，不产出半成品。
 */

export const PLUGIN_CONTAINER_MAGIC = 'KCUPPKG1';
export const PLUGIN_CONTAINER_VERSION = 0x01;
export const PLUGIN_CONTAINER_KDF_SCRYPT = 0x01;
export const PLUGIN_CONTAINER_HEADER_SIZE = 60;
export const PLUGIN_CONTAINER_DEFAULT_CHUNK_SIZE = 1024 * 1024;
export const PLUGIN_CONTAINER_MIN_CHUNK_SIZE = 16;
export const PLUGIN_CONTAINER_MAX_CHUNK_SIZE = 4 * 1024 * 1024;
export const PLUGIN_CONTAINER_MAX_CHUNKS = 512;
export const PLUGIN_CONTAINER_DEFAULT_SCRYPT_N = 32768;
export const PLUGIN_CONTAINER_MIN_SCRYPT_N = 1024;
export const PLUGIN_CONTAINER_MAX_SCRYPT_N = 1 << 20;
export const PLUGIN_CONTAINER_MAX_SCRYPT_R = 32;
export const PLUGIN_CONTAINER_MAX_SCRYPT_P = 16;
export const PLUGIN_CONTAINER_SALT_SIZE = 16;
export const PLUGIN_CONTAINER_NONCE_SIZE = 12;
export const PLUGIN_CONTAINER_TAG_SIZE = 16;
export const PLUGIN_CONTAINER_KEY_SIZE = 32;
/** scrypt 的 maxmem：默认 64MiB 不够 N=32768,r=8（约 32MiB）在 Node 里需要显式调大。 */
export const PLUGIN_CONTAINER_SCRYPT_MAXMEM = 128 * 1024 * 1024;
/** 容器相对明文的最大额外字节（60 header + 512 块 × 16 tag）。 */
export const PLUGIN_CONTAINER_MAX_OVERHEAD_BYTES =
  PLUGIN_CONTAINER_HEADER_SIZE + PLUGIN_CONTAINER_MAX_CHUNKS * PLUGIN_CONTAINER_TAG_SIZE;
export const PLUGIN_CONTAINER_PASSWORD_MIN_BYTES = 8;
export const PLUGIN_CONTAINER_PASSWORD_MAX_BYTES = 128;
export const PLUGIN_CONTAINER_VERIFIER_LABEL = 'kepcup-plugin-unlock-v1';

export interface PluginContainerHeader {
  version: number;
  kdf: number;
  chunkSize: number;
  chunkCount: number;
  scryptN: number;
  scryptR: number;
  scryptP: number;
  salt: Buffer;
  baseNonce: Buffer;
  /** 原始 60 字节（作为每块 AAD 前缀，不得重排 / 改写）。 */
  raw: Buffer;
}

export type PluginContainerErrorReason =
  'invalid_header' | 'invalid_password_input' | 'corrupt' | 'auth_failed';

/** 容器解析 / 解密失败（`message` 可直接给用户看，不区分密码错误与包损坏）。 */
export class PluginContainerError extends Error {
  readonly reason: PluginContainerErrorReason;
  constructor(reason: PluginContainerErrorReason, message: string) {
    super(message);
    this.name = 'PluginContainerError';
    this.reason = reason;
  }
}

/** 密码按 UTF-8 字节长度 8..128 且必须是合法 UTF-8。 */
export function validatePluginContainerPassword(password: string): boolean {
  if (typeof password !== 'string') return false;
  const bytes = Buffer.from(password, 'utf8');
  // 非法 UTF-8（孤立代理项）往返会变成替换字符，视为不合法。
  if (bytes.toString('utf8') !== password) return false;
  return (
    bytes.byteLength >= PLUGIN_CONTAINER_PASSWORD_MIN_BYTES &&
    bytes.byteLength <= PLUGIN_CONTAINER_PASSWORD_MAX_BYTES
  );
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

/** 解析并严格校验 60 字节 header。 */
export function parsePluginContainerHeader(input: Uint8Array): PluginContainerHeader {
  if (input.byteLength < PLUGIN_CONTAINER_HEADER_SIZE) {
    throw new PluginContainerError('invalid_header', '加密容器头部不完整');
  }
  const raw = Buffer.from(input.subarray(0, PLUGIN_CONTAINER_HEADER_SIZE));
  if (raw.subarray(0, 8).toString('ascii') !== PLUGIN_CONTAINER_MAGIC) {
    throw new PluginContainerError('invalid_header', '不是受支持的加密插件包（magic 不符）');
  }
  const version = raw[8]!;
  const kdf = raw[9]!;
  if (version !== PLUGIN_CONTAINER_VERSION) {
    throw new PluginContainerError('invalid_header', `不支持的容器版本 ${version}`);
  }
  if (kdf !== PLUGIN_CONTAINER_KDF_SCRYPT) {
    throw new PluginContainerError('invalid_header', `不支持的密钥派生算法 ${kdf}`);
  }
  if (raw[10] !== 0 || raw[11] !== 0) {
    throw new PluginContainerError('invalid_header', '容器保留位必须为 0');
  }
  const chunkSize = raw.readUInt32BE(12);
  const chunkCount = raw.readUInt32BE(16);
  const scryptN = raw.readUInt32BE(20);
  const scryptR = raw.readUInt32BE(24);
  const scryptP = raw.readUInt32BE(28);
  if (chunkSize < PLUGIN_CONTAINER_MIN_CHUNK_SIZE || chunkSize > PLUGIN_CONTAINER_MAX_CHUNK_SIZE) {
    throw new PluginContainerError('invalid_header', `块大小越界：${chunkSize}`);
  }
  if (chunkCount < 1 || chunkCount > PLUGIN_CONTAINER_MAX_CHUNKS) {
    throw new PluginContainerError('invalid_header', `块数量越界：${chunkCount}`);
  }
  if (
    scryptN < PLUGIN_CONTAINER_MIN_SCRYPT_N ||
    scryptN > PLUGIN_CONTAINER_MAX_SCRYPT_N ||
    !isPowerOfTwo(scryptN)
  ) {
    throw new PluginContainerError('invalid_header', `scrypt N 参数不合法：${scryptN}`);
  }
  if (
    scryptR < 1 ||
    scryptR > PLUGIN_CONTAINER_MAX_SCRYPT_R ||
    scryptP < 1 ||
    scryptP > PLUGIN_CONTAINER_MAX_SCRYPT_P
  ) {
    throw new PluginContainerError('invalid_header', 'scrypt r/p 参数不合法');
  }
  return {
    version,
    kdf,
    chunkSize,
    chunkCount,
    scryptN,
    scryptR,
    scryptP,
    salt: raw.subarray(32, 48),
    baseNonce: raw.subarray(48, 60),
    raw,
  };
}

/** `key = scrypt(UTF8(password), salt, N, r, p, 32)`；显式传 maxmem（默认不够）。 */
export function derivePluginContainerKey(password: string, header: PluginContainerHeader): Buffer {
  if (!validatePluginContainerPassword(password)) {
    throw new PluginContainerError('invalid_password_input', '密码长度必须为 8–128 字节');
  }
  return scryptSync(password, header.salt, PLUGIN_CONTAINER_KEY_SIZE, {
    N: header.scryptN,
    r: header.scryptR,
    p: header.scryptP,
    maxmem: PLUGIN_CONTAINER_SCRYPT_MAXMEM,
  });
}

function uint64BE(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

/** 每块 nonce：baseNonce 前 4 字节不变，后 8 字节与 uint64_be(index) 异或。 */
export function pluginContainerChunkNonce(baseNonce: Buffer, index: number): Buffer {
  const nonce = Buffer.from(baseNonce);
  const idx = uint64BE(index);
  for (let i = 0; i < 8; i += 1) nonce[4 + i]! ^= idx[i]!;
  return nonce;
}

/** 每块 AAD：原样 header(60) || uint64_be(index) || finalFlag。 */
export function pluginContainerChunkAad(headerRaw: Buffer, index: number, final: boolean): Buffer {
  return Buffer.concat([headerRaw, uint64BE(index), Buffer.from([final ? 0x01 : 0x00])]);
}

/** 明文长度 → chunkCount（空明文也占 1 块）。 */
export function pluginContainerChunkCount(plaintextSize: number, chunkSize: number): number {
  if (plaintextSize <= 0) return 1;
  return Math.ceil(plaintextSize / chunkSize);
}

/**
 * 校验容器长度与 header 声明的块结构一致。返回明文长度。
 * 允许最后一块短（含 0 字节）；不允许块数 / 长度不匹配。
 */
export function pluginContainerPlaintextSize(
  container: Uint8Array,
  header: PluginContainerHeader,
): number {
  const bodyBytes = container.byteLength - PLUGIN_CONTAINER_HEADER_SIZE;
  const tags = header.chunkCount * PLUGIN_CONTAINER_TAG_SIZE;
  if (bodyBytes < tags) {
    throw new PluginContainerError('corrupt', '加密容器长度不足');
  }
  const plaintextSize = bodyBytes - tags;
  const maxPlaintext = header.chunkCount * header.chunkSize;
  const minPlaintext = (header.chunkCount - 1) * header.chunkSize + 1;
  if (
    plaintextSize > maxPlaintext ||
    (header.chunkCount === 1 ? plaintextSize < 0 : plaintextSize < minPlaintext)
  ) {
    throw new PluginContainerError('corrupt', '加密容器块结构不合法');
  }
  return plaintextSize;
}

/**
 * 解密完整容器；失败抛 `PluginContainerError`，绝不返回半成品。
 * 认证失败（tag 不符）统一报 `auth_failed`（用户文案：密码错误或包损坏）。
 */
export function decryptPluginContainer(container: Uint8Array, password: string): Buffer {
  const header = parsePluginContainerHeader(container);
  const plaintextSize = pluginContainerPlaintextSize(container, header);
  const key = derivePluginContainerKey(password, header);
  const chunks: Buffer[] = [];
  let offset = PLUGIN_CONTAINER_HEADER_SIZE;
  let remaining = plaintextSize;
  for (let index = 0; index < header.chunkCount; index += 1) {
    const final = index === header.chunkCount - 1;
    const plainLength = Math.min(header.chunkSize, remaining);
    remaining -= plainLength;
    const sealedLength = plainLength + PLUGIN_CONTAINER_TAG_SIZE;
    const sealed = container.subarray(offset, offset + sealedLength);
    offset += sealedLength;
    const nonce = pluginContainerChunkNonce(header.baseNonce, index);
    const aad = pluginContainerChunkAad(header.raw, index, final);
    let plain: Buffer;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(sealed.subarray(sealedLength - PLUGIN_CONTAINER_TAG_SIZE));
      plain = Buffer.concat([
        decipher.update(sealed.subarray(0, sealedLength - PLUGIN_CONTAINER_TAG_SIZE)),
        decipher.final(),
      ]);
    } catch {
      throw new PluginContainerError('auth_failed', '解密失败：密码错误或插件包已损坏');
    }
    if (plain.byteLength !== plainLength) {
      throw new PluginContainerError('corrupt', '解密块长度不符');
    }
    chunks.push(plain);
  }
  if (offset !== container.byteLength) {
    throw new PluginContainerError('corrupt', '加密容器末尾有多余数据');
  }
  return Buffer.concat(chunks);
}

export interface EncryptPluginContainerOptions {
  password: string;
  chunkSize?: number;
  scryptN?: number;
  scryptR?: number;
  scryptP?: number;
  salt?: Uint8Array;
  baseNonce?: Uint8Array;
}

/**
 * 加密明文为容器（服务端负责加密；客户端仅在测试 / 向量对齐时使用）。
 * 与 Go `EncryptStream` 逐字节一致：固定参数下同一明文产出同一容器。
 */
export function encryptPluginContainer(
  plaintext: Uint8Array,
  options: EncryptPluginContainerOptions,
): Buffer {
  const { password } = options;
  if (!validatePluginContainerPassword(password)) {
    throw new PluginContainerError('invalid_password_input', '密码长度必须为 8–128 字节');
  }
  const chunkSize = options.chunkSize ?? PLUGIN_CONTAINER_DEFAULT_CHUNK_SIZE;
  if (chunkSize < PLUGIN_CONTAINER_MIN_CHUNK_SIZE || chunkSize > PLUGIN_CONTAINER_MAX_CHUNK_SIZE) {
    throw new PluginContainerError('invalid_header', `块大小越界：${chunkSize}`);
  }
  const chunkCount = pluginContainerChunkCount(plaintext.byteLength, chunkSize);
  if (chunkCount > PLUGIN_CONTAINER_MAX_CHUNKS) {
    throw new PluginContainerError('invalid_header', '明文过长，超过最大块数');
  }
  const scryptN = options.scryptN ?? PLUGIN_CONTAINER_DEFAULT_SCRYPT_N;
  const scryptR = options.scryptR ?? 8;
  const scryptP = options.scryptP ?? 1;
  const salt = options.salt;
  const baseNonce = options.baseNonce;
  if (salt === undefined || salt.byteLength !== PLUGIN_CONTAINER_SALT_SIZE) {
    throw new PluginContainerError('invalid_header', 'salt 必须为 16 字节');
  }
  if (baseNonce === undefined || baseNonce.byteLength !== PLUGIN_CONTAINER_NONCE_SIZE) {
    throw new PluginContainerError('invalid_header', 'baseNonce 必须为 12 字节');
  }
  const headerRaw = Buffer.alloc(PLUGIN_CONTAINER_HEADER_SIZE);
  headerRaw.write(PLUGIN_CONTAINER_MAGIC, 0, 'ascii');
  headerRaw[8] = PLUGIN_CONTAINER_VERSION;
  headerRaw[9] = PLUGIN_CONTAINER_KDF_SCRYPT;
  headerRaw.writeUInt32BE(chunkSize, 12);
  headerRaw.writeUInt32BE(chunkCount, 16);
  headerRaw.writeUInt32BE(scryptN, 20);
  headerRaw.writeUInt32BE(scryptR, 24);
  headerRaw.writeUInt32BE(scryptP, 28);
  Buffer.from(salt).copy(headerRaw, 32);
  Buffer.from(baseNonce).copy(headerRaw, 48);
  const header = parsePluginContainerHeader(headerRaw);
  const key = derivePluginContainerKey(password, header);
  const chunks: Buffer[] = [headerRaw];
  const data = Buffer.from(plaintext);
  for (let index = 0; index < chunkCount; index += 1) {
    const start = index * chunkSize;
    const end = Math.min(data.byteLength, start + chunkSize);
    const chunk = data.subarray(start, end);
    const nonce = pluginContainerChunkNonce(header.baseNonce, index);
    const aad = pluginContainerChunkAad(header.raw, index, index === chunkCount - 1);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(chunk), cipher.final()]);
    const tag = cipher.getAuthTag();
    chunks.push(encrypted, tag);
  }
  return Buffer.concat(chunks);
}
