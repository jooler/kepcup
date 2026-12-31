import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptPluginContainer,
  encryptPluginContainer,
  parsePluginContainerHeader,
  PluginContainerError,
  validatePluginContainerPassword,
} from '../../src/domain/plugin-container.js';

/**
 * 加密容器测试向量（设计 72 §5.4，与 Go `TestCryptoVector` 逐字节对齐）。
 */
const PASSWORD = 'kepcup-test-password';
const PLAINTEXT = Buffer.from('kepcup-plugin-market-test-vector-0123456789', 'utf8');
const SALT = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const BASE_NONCE = Buffer.from('101112131415161718191a1b', 'hex');
const HEADER_HEX =
  '4b435550504b4731010100000000001000000003000004000000000800000001000102030405060708090a0b0c0d0e0f101112131415161718191a1b';
const CONTAINER_HEX =
  '4b435550504b4731010100000000001000000003000004000000000800000001000102030405060708090a0b0c0d0e0f101112131415161718191a1bc975a5088850d9faecbadce87c638e81234bd93e3c6afeffddd7b5c690074dba8ee5518af997f82f6e6158df4d166556d6442f7c821d621822efb5775afda03342b196e90b30d895fff9d8aef56f30754d53469bad297230c04558';
const CONTAINER_SHA256 = 'f9ebfb226ac5dae6bcb91c6d6784f409e7635f853933c66753371ed4c3231a75';

const VECTOR_OPTIONS = {
  password: PASSWORD,
  chunkSize: 16,
  scryptN: 1024,
  scryptR: 8,
  scryptP: 1,
  salt: SALT,
  baseNonce: BASE_NONCE,
};

function vectorContainer(): Buffer {
  return Buffer.from(CONTAINER_HEX, 'hex');
}

describe('encrypted plugin container vector (§5.4)', () => {
  it('encrypts byte-for-byte to the Go reference container and sha256', () => {
    const container = encryptPluginContainer(PLAINTEXT, VECTOR_OPTIONS);
    expect(container.toString('hex')).toBe(CONTAINER_HEX);
    expect(createHash('sha256').update(container).digest('hex')).toBe(CONTAINER_SHA256);
    expect(container.subarray(0, 60).toString('hex')).toBe(HEADER_HEX);
  });

  it('parses the header fields exactly as declared', () => {
    const header = parsePluginContainerHeader(vectorContainer());
    expect(header.raw.toString('hex')).toBe(HEADER_HEX);
    expect(header.version).toBe(1);
    expect(header.kdf).toBe(1);
    expect(header.chunkSize).toBe(16);
    expect(header.chunkCount).toBe(3);
    expect(header.scryptN).toBe(1024);
    expect(header.scryptR).toBe(8);
    expect(header.scryptP).toBe(1);
    expect(header.salt.toString('hex')).toBe(SALT.toString('hex'));
    expect(header.baseNonce.toString('hex')).toBe(BASE_NONCE.toString('hex'));
  });

  it('decrypts the vector container back to the exact plaintext', () => {
    const plaintext = decryptPluginContainer(vectorContainer(), PASSWORD);
    expect(plaintext.equals(PLAINTEXT)).toBe(true);
    expect(plaintext.byteLength).toBe(43);
  });
});

describe('plugin container validation', () => {
  function mutate(offset: number, bytes: number[]): Buffer {
    const copy = vectorContainer();
    bytes.forEach((byte, index) => {
      copy[offset + index] = byte;
    });
    return copy;
  }

  it('rejects bad magic / version / kdf / non-zero reserved', () => {
    expect(() => parsePluginContainerHeader(mutate(0, [0x00]))).toThrow(PluginContainerError);
    expect(() => parsePluginContainerHeader(mutate(8, [0x02]))).toThrow(PluginContainerError);
    expect(() => parsePluginContainerHeader(mutate(9, [0x02]))).toThrow(PluginContainerError);
    expect(() => parsePluginContainerHeader(mutate(10, [0x01]))).toThrow(PluginContainerError);
  });

  it('rejects chunkCount > 512 and invalid chunkSize', () => {
    const tooManyChunks = mutate(16, [0x00, 0x00, 0x02, 0x01]); // 513
    expect(() => parsePluginContainerHeader(tooManyChunks)).toThrow(PluginContainerError);
    const zeroChunks = mutate(16, [0, 0, 0, 0]);
    expect(() => parsePluginContainerHeader(zeroChunks)).toThrow(PluginContainerError);
    const tinyChunk = mutate(12, [0, 0, 0, 15]);
    expect(() => parsePluginContainerHeader(tinyChunk)).toThrow(PluginContainerError);
    const hugeChunk = mutate(12, [0x00, 0x40, 0x00, 0x01]); // 4MiB + 1
    expect(() => parsePluginContainerHeader(hugeChunk)).toThrow(PluginContainerError);
  });

  it('rejects invalid scrypt parameters', () => {
    const nonPow2 = mutate(20, [0x00, 0x00, 0x04, 0x01]);
    expect(() => parsePluginContainerHeader(nonPow2)).toThrow(PluginContainerError);
    const tooSmallN = mutate(20, [0x00, 0x00, 0x02, 0x00]);
    expect(() => parsePluginContainerHeader(tooSmallN)).toThrow(PluginContainerError);
    const badR = mutate(24, [0, 0, 0, 33]);
    expect(() => parsePluginContainerHeader(badR)).toThrow(PluginContainerError);
    const badP = mutate(28, [0, 0, 0, 17]);
    expect(() => parsePluginContainerHeader(badP)).toThrow(PluginContainerError);
  });

  it('rejects a wrong password and a tampered container without partial output', () => {
    expect(() => decryptPluginContainer(vectorContainer(), 'wrong-password-123')).toThrow(
      PluginContainerError,
    );
    const tampered = vectorContainer();
    tampered[tampered.byteLength - 5]! ^= 0xff;
    expect(() => decryptPluginContainer(tampered, PASSWORD)).toThrow(PluginContainerError);
  });

  it('rejects a truncated / extended container body', () => {
    expect(() => decryptPluginContainer(vectorContainer().subarray(0, 70), PASSWORD)).toThrow(
      PluginContainerError,
    );
    expect(() =>
      decryptPluginContainer(Buffer.concat([vectorContainer(), Buffer.from([0])]), PASSWORD),
    ).toThrow(PluginContainerError);
  });

  it('validates password UTF-8 byte length', () => {
    expect(validatePluginContainerPassword('12345678')).toBe(true);
    expect(validatePluginContainerPassword('1234567')).toBe(false);
    expect(validatePluginContainerPassword('x'.repeat(129))).toBe(false);
  });

  it('round-trips an empty plaintext as one zero-length chunk', () => {
    const container = encryptPluginContainer(Buffer.alloc(0), {
      password: PASSWORD,
      chunkSize: 16,
      scryptN: 1024,
      salt: SALT,
      baseNonce: BASE_NONCE,
    });
    expect(container.byteLength).toBe(60 + 16);
    expect(decryptPluginContainer(container, PASSWORD).byteLength).toBe(0);
  });
});
