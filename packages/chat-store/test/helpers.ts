import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  ServerAttachment,
  ServerConversation,
  ServerEvent,
  ServerMessage,
} from '../src/index.js';

export function makeTempDir(prefix = 'kepcup-chat-test-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function makeClock(start = Date.parse('2026-12-29T00:00:00Z')): {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
} {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

/** 确定性随机源：每次调用产生不同的字节序列（用于 UUID / 密钥）。 */
export function makeRandomBytes(seed = 1): (size: number) => Uint8Array {
  let counter = seed;
  return (size: number) => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) out[i] = (counter * 31 + i * 17 + 7) & 0xff;
    counter += 1;
    return out;
  };
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export const FIXED_ISO = '2026-12-29T00:00:00.000Z';

export function serverConversation(
  id: string,
  overrides: Partial<ServerConversation> = {},
): ServerConversation {
  return {
    id,
    type: 'direct',
    title: '测试会话',
    avatarUrl: null,
    announcement: null,
    ownerUserId: null,
    status: 'active',
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    memberCount: 2,
    createdAt: FIXED_ISO,
    updatedAt: FIXED_ISO,
    ...overrides,
  };
}

export function serverAttachment(
  id: string,
  bytes: Uint8Array,
  fileName = 'photo.jpg',
  mime = 'image/jpeg',
): ServerAttachment {
  return {
    id,
    fileName,
    mime,
    sizeBytes: bytes.byteLength,
    width: null,
    height: null,
    sha256: sha256(bytes),
  };
}

export function serverMessage(
  conversationId: string,
  seq: number,
  input: Partial<ServerMessage> & { id: string },
): ServerMessage {
  return {
    id: input.id,
    conversationId,
    seq,
    senderType: input.senderType ?? 'user',
    senderUserId: input.senderUserId ?? 'user-other',
    senderOfficialAccountId: input.senderOfficialAccountId ?? null,
    messageType: input.messageType ?? 'text',
    text: input.text ?? `message ${seq}`,
    payload: input.payload,
    attachment: input.attachment ?? null,
    replyToId: input.replyToId ?? null,
    clientMessageId: input.clientMessageId ?? null,
    recalledAt: input.recalledAt ?? null,
    createdAt: input.createdAt ?? FIXED_ISO,
  };
}

export function serverEvent(
  seq: number,
  eventType: string,
  input: {
    conversationId?: string | null;
    messageId?: string | null;
    payload?: Record<string, unknown>;
    createdAt?: string;
  } = {},
): ServerEvent {
  return {
    seq,
    eventType,
    conversationId: input.conversationId ?? null,
    messageId: input.messageId ?? null,
    payload: input.payload ?? {},
    createdAt: input.createdAt ?? FIXED_ISO,
  };
}
