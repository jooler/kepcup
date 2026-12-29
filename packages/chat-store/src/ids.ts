import { randomBytes as nodeRandomBytes } from 'node:crypto';

export type RandomBytes = (size: number) => Uint8Array;

export const defaultRandomBytes: RandomBytes = (size) => new Uint8Array(nodeRandomBytes(size));

/** 生成 RFC 4122 UUID v4（随机源可注入，便于测试确定性）。 */
export function randomUuidV4(randomBytes: RandomBytes = defaultRandomBytes): string {
  const bytes = randomBytes(16);
  if (bytes.length !== 16) throw new Error('randomBytes(16) returned an unexpected length');
  const copy = new Uint8Array(bytes);
  copy[6] = ((copy[6] ?? 0) & 0x0f) | 0x40;
  copy[8] = ((copy[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(copy, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const CHAT_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function assertAccountId(accountId: string): string {
  if (typeof accountId !== 'string' || !CHAT_ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new Error('chat accountId must match [A-Za-z0-9_-]{1,128}');
  }
  return accountId;
}

/** 文件系统路径段清洗（防御性兜底，用于无法严格校验的外部输入）。 */
export function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned.length > 0 && cleaned !== '.' && cleaned !== '..' ? cleaned : '_';
}
