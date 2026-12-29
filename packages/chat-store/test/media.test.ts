import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_MIGRATIONS,
  CHAT_SCHEMA_VERSION,
  ChatStore,
  ChatStoreError,
  MemoryChatKeyStore,
  attachmentRelPathFor,
  attachmentVariantRelPathFor,
  chatAccountPaths,
  resolveAccountRelativePath,
  closeEncryptedDatabase,
  migrateDatabase,
  openEncryptedDatabase,
  type ImAttachmentDownloadUrl,
  type ServerAttachment,
} from '../src/index.js';
import { FakeChatApi } from './fake-api.js';
import {
  FIXED_ISO,
  makeClock,
  makeRandomBytes,
  makeTempDir,
  serverConversation,
  serverMessage,
  sha256,
} from './helpers.js';

const FIXED_MS = Date.parse('2026-12-29T00:00:00.000Z');

async function setup(): Promise<{
  store: ChatStore;
  api: FakeChatApi;
  clock: ReturnType<typeof makeClock>;
  keyStore: MemoryChatKeyStore;
  temp: ReturnType<typeof makeTempDir>;
}> {
  const temp = makeTempDir();
  const clock = makeClock(FIXED_MS);
  const keyStore = new MemoryChatKeyStore();
  const store = new ChatStore({
    baseDir: temp.dir,
    accountId: 'user-media',
    keyStore,
    now: clock.now,
    randomBytes: makeRandomBytes(7),
  });
  await store.open();
  return { store, api: new FakeChatApi(), clock, keyStore, temp };
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as unknown as typeof fetch;
}

function derivativeUrl(
  id: string,
  variant: 'thumb' | 'preview' | 'original',
  bytes: Uint8Array,
  clock: ReturnType<typeof makeClock>,
  mime: string,
  urlBase: string,
): ImAttachmentDownloadUrl {
  const iso = new Date(clock.now() + 300_000).toISOString();
  return {
    url: `${urlBase}/${variant}`,
    expiresAt: iso,
    fileName: variant === 'original' ? 'photo.jpg' : `photo-${variant}.webp`,
    mime,
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
    variant,
    mediaType: 'image',
    state: 'full',
    degraded: false,
    variants: {
      thumb: {
        variant: 'thumb',
        url: `${urlBase}/thumb`,
        expiresAt: iso,
        mime: 'image/webp',
        sizeBytes: 3,
        sha256: sha256(new Uint8Array([1, 2, 3])),
      },
      preview: {
        variant: 'preview',
        url: `${urlBase}/preview`,
        expiresAt: iso,
        mime: 'image/webp',
        sizeBytes: 4,
        sha256: sha256(new Uint8Array([4, 5, 6, 7])),
      },
    },
  };
}

function seedImage(store: ChatStore, attachment: ServerAttachment, messageType = 'image'): void {
  store.upsertConversation(serverConversation('conv-media'));
  store.applyServerMessage(
    serverMessage('conv-media', 1, {
      id: `msg-${attachment.id}`,
      messageType,
      text: '',
      attachment,
    }),
  );
}

describe('chat-store schema v2 & media metadata', () => {
  it('upgrades a v1 database to v2 (backup, default columns) and keeps old rows readable', async () => {
    const temp = makeTempDir();
    try {
      const paths = chatAccountPaths(temp.dir, 'user-v1');
      mkdirSync(paths.accountDir, { recursive: true });
      const key = new Uint8Array(32).fill(0x22);
      const db = openEncryptedDatabase(paths.dbFile, key);
      const v1 = CHAT_MIGRATIONS[0]!;
      migrateDatabase(db, { migrations: [v1] });
      db.prepare(
        `insert into conversations(conversation_id, type, title, status, last_seq, created_at, updated_at)
         values ('conv-old', 'direct', '旧会话', 'active', 1, ?, ?)`,
      ).run(FIXED_MS, FIXED_MS);
      db.prepare(
        `insert into messages(local_id, message_id, conversation_id, seq, sender_type, sender_user_id, message_type, body, status, created_at_client, created_at_server, updated_at)
         values ('local-old', 'msg-old', 'conv-old', 1, 'user', 'peer', 'text', '旧消息', 'sent', ?, ?, ?)`,
      ).run(FIXED_MS, FIXED_MS, FIXED_MS);
      db.prepare(
        `insert into attachments(attachment_id, conversation_id, message_id, file_name, mime, size_bytes, sha256, created_at)
         values ('att-old', 'conv-old', 'msg-old', 'old.jpg', 'image/jpeg', 12, 'abc', ?)`,
      ).run(FIXED_MS);
      expect(db.pragma('user_version', { simple: true })).toBe(1);
      closeEncryptedDatabase(db);

      const keyStore = new MemoryChatKeyStore();
      await keyStore.setKey('user-v1', key);
      const store = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-v1',
        keyStore,
        now: makeClock(FIXED_MS).now,
        randomBytes: makeRandomBytes(11),
      });
      try {
        await store.open();
        expect(store.getConversation('conv-old')?.title).toBe('旧会话');
        const msg = store.getMessageByLocalId('local-old')!;
        expect(msg.body).toBe('旧消息');
        expect(msg.durationMs).toBeNull();
        const attachment = store.getAttachment('att-old')!;
        expect(attachment.mediaType).toBeNull();
        expect(attachment.variantStatus).toBe('none');
        expect(attachment.originalExpiresAt).toBeNull();
        expect(attachment.originalDeletedAt).toBeNull();
        expect(attachment.thumb).toBeNull();
        expect(attachment.preview).toBeNull();
        expect(attachment.variantCache.thumb.localStatus).toBe('none');
        expect(attachment.variantCache.preview.localStatus).toBe('none');
        expect(existsSync(paths.dbBackupFile)).toBe(true);
      } finally {
        store.close();
      }
      const raw = openEncryptedDatabase(paths.dbFile, key);
      try {
        expect(raw.pragma('user_version', { simple: true })).toBe(CHAT_SCHEMA_VERSION);
      } finally {
        closeEncryptedDatabase(raw);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('caches video/voice message types, durationMs, attachment variant metadata, and tolerates old snapshots', async () => {
    const { store, temp } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-media'));
      store.applyServerMessage(
        serverMessage('conv-media', 1, {
          id: 'msg-voice',
          messageType: 'voice',
          text: '转写文本',
          payload: { durationMs: 4200 },
          attachment: {
            id: 'att-voice',
            fileName: 'voice.wav',
            mime: 'audio/wav',
            sizeBytes: 100,
            sha256: 'sha-voice',
            mediaType: 'audio',
            variantStatus: 'none',
          },
        }),
      );
      const voice = store.getMessageByMessageId('msg-voice')!;
      expect(voice.messageType).toBe('voice');
      expect(voice.durationMs).toBe(4200);
      expect(JSON.parse(voice.payloadJson!)).toEqual({ durationMs: 4200 });
      expect(voice.attachment?.mediaType).toBe('audio');

      store.applyServerMessage(
        serverMessage('conv-media', 2, {
          id: 'msg-video',
          messageType: 'video',
          text: '',
          attachment: {
            id: 'att-video',
            fileName: 'clip.mp4',
            mime: 'video/mp4',
            sizeBytes: 1000,
            width: 640,
            height: 360,
            sha256: 'sha-video',
            mediaType: 'video',
            variantStatus: 'ready',
            originalExpiresAt: '2027-01-28T00:00:00.000Z',
            originalDeletedAt: null,
            thumb: { mime: 'image/webp', sizeBytes: 20, width: 24, height: 14 },
            preview: { mime: 'image/webp', sizeBytes: 200, width: 1280, height: 720 },
          },
        }),
      );
      const video = store.getMessageByMessageId('msg-video')!;
      expect(video.messageType).toBe('video');
      expect(video.durationMs).toBeNull();
      const vAtt = video.attachment!;
      expect(vAtt.mediaType).toBe('video');
      expect(vAtt.variantStatus).toBe('ready');
      expect(vAtt.originalExpiresAt).toBe(Date.parse('2027-01-28T00:00:00.000Z'));
      expect(vAtt.thumb).toEqual({ mime: 'image/webp', sizeBytes: 20, width: 24, height: 14 });
      expect(vAtt.preview).toEqual({
        mime: 'image/webp',
        sizeBytes: 200,
        width: 1280,
        height: 720,
      });

      // 旧服务端快照缺新增字段：按消息类型兜底 mediaType，variantStatus 保持 none。
      store.applyServerMessage(
        serverMessage('conv-media', 3, {
          id: 'msg-legacy-image',
          messageType: 'image',
          attachment: {
            id: 'att-legacy',
            fileName: 'legacy.jpg',
            mime: 'image/jpeg',
            sizeBytes: 50,
            sha256: 'sha-legacy',
          },
        }),
      );
      const legacy = store.getMessageByMessageId('msg-legacy-image')!.attachment!;
      expect(legacy.mediaType).toBe('image');
      expect(legacy.variantStatus).toBe('none');
      expect(legacy.thumb).toBeNull();

      // 撤回清空 durationMs 与 payload。
      store.applyServerMessage(
        serverMessage('conv-media', 1, {
          id: 'msg-voice',
          messageType: 'voice',
          text: '',
          payload: null,
          recalledAt: FIXED_ISO,
          attachment: null,
        }),
      );
      const recalled = store.getMessageByMessageId('msg-voice')!;
      expect(recalled.recalledAt).not.toBeNull();
      expect(recalled.durationMs).toBeNull();
      expect(recalled.payloadJson).toBeNull();
    } finally {
      store.close();
      temp.cleanup();
    }
  });
});

describe('video / voice sending & outbox payload', () => {
  it('sends a voice message with durationMs payload and uploads audio attachment', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-media'));
      const wav = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
      const { message, attachment } = store.sendAttachmentMessage('conv-media', {
        fileName: 'voice-123.wav',
        messageType: 'voice',
        bytes: wav,
        durationMs: 4321,
      });
      expect(message.messageType).toBe('voice');
      expect(message.durationMs).toBe(4321);
      expect(JSON.parse(message.payloadJson!)).toEqual({ durationMs: 4321 });
      expect(message.attachmentId).toBe(attachment.attachmentId);
      expect(attachment.mediaType).toBe('audio');
      expect(attachment.variantStatus).toBe('none');
      expect(store.getOutbox()[0]!.payloadJson).toBe('{"durationMs":4321}');

      api.uploadImpl = async (_convId, file) => {
        expect(file.fileName).toBe('voice-123.wav');
        return {
          id: 'srv-voice-att',
          fileName: 'voice-123.wav',
          mime: 'audio/wav',
          sizeBytes: wav.byteLength,
          sha256: sha256(wav),
          mediaType: 'audio',
          variantStatus: 'none',
        };
      };
      let sentBody: unknown = null;
      api.sendMessageImpl = async (_convId, body) => {
        sentBody = body;
        return serverMessage('conv-media', 2, {
          id: 'srv-voice-msg',
          senderUserId: 'user-media',
          messageType: 'voice',
          text: '',
          payload: { durationMs: 4321 },
          clientMessageId: body.clientMessageId,
          attachment: {
            id: 'srv-voice-att',
            fileName: 'voice-123.wav',
            mime: 'audio/wav',
            sizeBytes: wav.byteLength,
            sha256: sha256(wav),
            mediaType: 'audio',
            variantStatus: 'none',
          },
          createdAt: new Date(clock.now()).toISOString(),
        });
      };
      expect(await store.flushOutbox(api)).toEqual({ sent: 1, failed: 0, retried: 0 });
      expect(sentBody).toMatchObject({
        messageType: 'voice',
        attachmentId: 'srv-voice-att',
        payload: { durationMs: 4321 },
      });
      const sent = store.getMessageByMessageId('srv-voice-msg')!;
      expect(sent.status).toBe('sent');
      expect(sent.durationMs).toBe(4321);
      expect(sent.attachment?.mediaType).toBe('audio');
      expect(sent.attachment?.localStatus).toBe('ready');
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('sends a video message and rejects out-of-range voice durationMs', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-media'));
      expect(() =>
        store.sendAttachmentMessage('conv-media', {
          fileName: 'v.wav',
          messageType: 'voice',
          bytes: new Uint8Array([1]),
          durationMs: 60_001,
        }),
      ).toThrow(ChatStoreError);
      expect(() =>
        store.sendAttachmentMessage('conv-media', {
          fileName: 'v.wav',
          messageType: 'voice',
          bytes: new Uint8Array([1]),
          durationMs: 0,
        }),
      ).toThrow(ChatStoreError);

      const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
      const { message, attachment } = store.sendAttachmentMessage('conv-media', {
        fileName: 'clip.mp4',
        messageType: 'video',
        bytes: mp4,
      });
      expect(message.messageType).toBe('video');
      expect(message.payloadJson).toBeNull();
      expect(attachment.mediaType).toBe('video');
      expect(attachment.mime).toBe('video/mp4');
      expect(store.getOutbox()[0]!.messageType).toBe('video');

      api.uploadImpl = async () => ({
        id: 'srv-video-att',
        fileName: 'clip.mp4',
        mime: 'video/mp4',
        sizeBytes: mp4.byteLength,
        sha256: sha256(mp4),
        mediaType: 'video',
        variantStatus: 'pending',
        thumb: { mime: 'image/webp', sizeBytes: 30, width: 24, height: 14 },
        preview: { mime: 'image/webp', sizeBytes: 300, width: 1280, height: 720 },
      });
      api.sendMessageImpl = async (_convId, body) => {
        expect(body.messageType).toBe('video');
        expect(body.payload).toBeUndefined();
        expect(body.attachmentId).toBe('srv-video-att');
        return serverMessage('conv-media', 1, {
          id: 'srv-video-msg',
          senderUserId: 'user-media',
          messageType: 'video',
          text: '',
          clientMessageId: body.clientMessageId,
          attachment: {
            id: 'srv-video-att',
            fileName: 'clip.mp4',
            mime: 'video/mp4',
            sizeBytes: mp4.byteLength,
            sha256: sha256(mp4),
            mediaType: 'video',
            variantStatus: 'pending',
            thumb: { mime: 'image/webp', sizeBytes: 30, width: 24, height: 14 },
            preview: { mime: 'image/webp', sizeBytes: 300, width: 1280, height: 720 },
          },
          createdAt: new Date(clock.now()).toISOString(),
        });
      };
      expect(await store.flushOutbox(api)).toEqual({ sent: 1, failed: 0, retried: 0 });
      const sent = store.getMessageByMessageId('srv-video-msg')!;
      expect(sent.attachment?.variantStatus).toBe('pending');
      expect(sent.attachment?.thumb?.sizeBytes).toBe(30);
      expect(sent.attachment?.mediaType).toBe('video');
    } finally {
      store.close();
      temp.cleanup();
    }
  });
});

describe('attachment variants (thumb / preview / original)', () => {
  it('downloads thumb and preview into separate directories, caches per variant, and never deletes original cache', async () => {
    const { store, api, clock, temp, keyStore } = await setup();
    try {
      const original = new TextEncoder().encode('original image bytes');
      const thumb = new Uint8Array([1, 2, 3]);
      const preview = new Uint8Array([4, 5, 6, 7]);
      seedImage(store, {
        id: 'att-img',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: original.byteLength,
        sha256: sha256(original),
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: thumb.byteLength, width: 24, height: 24 },
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      const headers = new Map<string, Uint8Array>([
        ['thumb', thumb],
        ['preview', preview],
        ['original', original],
      ]);
      api.downloadImpl = async (id, query) => {
        const variant = query?.variant ?? 'original';
        const bytes = headers.get(variant)!;
        return {
          ...derivativeUrl(
            id,
            variant,
            bytes,
            clock,
            variant === 'original' ? 'image/jpeg' : 'image/webp',
            `https://oss.test/${id}`,
          ),
          ...(variant === 'original'
            ? {
                fileName: 'photo.jpg',
                mime: 'image/jpeg',
                sizeBytes: original.byteLength,
                sha256: sha256(original),
              }
            : {}),
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async (url) => {
        const variant = url.slice(url.lastIndexOf('/') + 1);
        return new Response(Buffer.from(headers.get(variant) ?? []), { status: 200 });
      });

      const thumbResult = await store.downloadAttachment(api, 'att-img', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      expect(thumbResult.variant).toBe('thumb');
      expect(thumbResult.resolvedVariant).toBe('thumb');
      expect(thumbResult.degraded).toBe(false);
      expect(thumbResult.localRelPath).toBe(
        attachmentVariantRelPathFor(FIXED_MS, 'att-img', 'thumb', '', 'image/webp'),
      );
      expect(thumbResult.localRelPath).toBe('attachments/2026/12/thumb/att-img.webp');
      expect(readFileSync(thumbResult.absolutePath).equals(Buffer.from(thumb))).toBe(true);
      const thumbContent = store.readLocalAttachment('att-img', { variant: 'thumb' });
      expect(thumbContent.mime).toBe('image/webp');
      expect(Buffer.from(thumbContent.dataBase64, 'base64').equals(Buffer.from(thumb))).toBe(true);
      const afterThumb = store.getAttachment('att-img')!;
      expect(afterThumb.variantCache.thumb.localStatus).toBe('ready');
      expect(afterThumb.localStatus).toBe('none'); // 只下缩略图，不自动下原图

      const previewResult = await store.downloadAttachment(api, 'att-img', {
        variant: 'preview',
        fetch: fetchImpl,
      });
      expect(previewResult.localRelPath).toBe('attachments/2026/12/preview/att-img.webp');
      expect(store.getAttachment('att-img')!.variantCache.preview.localStatus).toBe('ready');

      // 同一变体重复下载命中本地缓存，不再发网络请求。
      const callsBefore = api.calls.download.length;
      const fetchCallsBefore = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
      const again = await store.downloadAttachment(api, 'att-img', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      expect(again.localRelPath).toBe(thumbResult.localRelPath);
      expect(api.calls.download.length).toBe(callsBefore);
      expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
        fetchCallsBefore,
      );

      const originalResult = await store.downloadAttachment(api, 'att-img', { fetch: fetchImpl });
      expect(originalResult.variant).toBe('original');
      expect(originalResult.localRelPath).toBe(
        attachmentRelPathFor(FIXED_MS, 'att-img', 'photo.jpg'),
      );
      expect(api.calls.download.map((c) => c.variant)).toEqual(['thumb', 'preview', 'original']);

      // 重新打开不清理任何本地缓存（缩略图 / 预览 / 原图都在）。
      store.close();
      const second = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-media',
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(7),
      });
      await second.open();
      try {
        expect(second.readLocalAttachment('att-img', { variant: 'thumb' }).sizeBytes).toBe(
          thumb.byteLength,
        );
        expect(second.readLocalAttachment('att-img', { variant: 'preview' }).sizeBytes).toBe(
          preview.byteLength,
        );
        expect(
          second.getLocalAttachmentPath('att-img', { variant: 'original' })?.localRelPath,
        ).toBe(originalResult.localRelPath);
      } finally {
        second.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('degrades original request to preview when server original expired (placeholder), keeping local cache intact', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const original = new TextEncoder().encode('original image bytes');
      const preview = new Uint8Array([9, 8, 7, 6]);
      seedImage(store, {
        id: 'att-expired',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: original.byteLength,
        sha256: sha256(original),
        mediaType: 'image',
        variantStatus: 'ready',
        originalExpiresAt: '2027-01-28T00:00:00.000Z',
        thumb: { mime: 'image/webp', sizeBytes: 3, width: 24, height: 24 },
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      api.downloadImpl = async (id, query) => {
        const variant = query?.variant ?? 'original';
        if (variant === 'original') {
          return {
            url: `https://oss.test/${id}/preview`,
            expiresAt: new Date(clock.now() + 300_000).toISOString(),
            fileName: 'photo-preview.webp',
            mime: 'image/webp',
            sizeBytes: preview.byteLength,
            sha256: sha256(preview),
            variant: 'preview',
            mediaType: 'image',
            state: 'placeholder',
            degraded: true,
            originalExpiresAt: '2027-01-28T00:00:00.000Z',
            originalDeletedAt: '2027-01-29T00:00:00.000Z',
            variants: {
              preview: {
                variant: 'preview',
                url: `https://oss.test/${id}/preview`,
                expiresAt: new Date(clock.now() + 300_000).toISOString(),
                mime: 'image/webp',
                sizeBytes: preview.byteLength,
                width: 1280,
                height: 1280,
                sha256: sha256(preview),
              },
            },
          };
        }
        throw new Error('should only request original');
      };
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(preview), { status: 200 }));
      const result = await store.downloadAttachment(api, 'att-expired', { fetch: fetchImpl });
      expect(result.variant).toBe('original');
      expect(result.resolvedVariant).toBe('preview');
      expect(result.degraded).toBe(true);
      expect(result.state).toBe('placeholder');
      expect(result.localRelPath).toBe('attachments/2026/12/preview/att-expired.webp');
      const attachment = store.getAttachment('att-expired')!;
      expect(attachment.originalDeletedAt).toBe(Date.parse('2027-01-29T00:00:00.000Z'));
      expect(attachment.originalExpiresAt).toBe(Date.parse('2027-01-28T00:00:00.000Z'));
      expect(attachment.localStatus).toBe('none');
      expect(attachment.localRelPath).toBeNull();
      expect(attachment.variantCache.preview.localStatus).toBe('ready');
      expect(attachment.variantCache.preview.mime).toBe('image/webp');
      expect(store.readLocalAttachment('att-expired', { variant: 'preview' }).sizeBytes).toBe(
        preview.byteLength,
      );
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('resolves signed playback URL via getAttachmentUrl and persists server retention metadata', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      seedImage(
        store,
        {
          id: 'att-url',
          fileName: 'video.mp4',
          mime: 'video/mp4',
          sizeBytes: 10,
          sha256: 'sha-video',
          mediaType: 'video',
          variantStatus: 'ready',
        },
        'video',
      );
      let calls = 0;
      api.downloadImpl = async () => {
        calls += 1;
        return {
          url: 'https://oss.test/play?sign=secret',
          expiresAt: new Date(clock.now() + 300_000).toISOString(),
          fileName: 'video.mp4',
          mime: 'video/mp4',
          sizeBytes: 10,
          sha256: 'sha-video',
          variant: 'preview',
          mediaType: 'video',
          state: 'placeholder',
          degraded: true,
          originalExpiresAt: '2027-01-28T00:00:00.000Z',
          originalDeletedAt: '2027-01-29T00:00:00.000Z',
          variants: {
            thumb: {
              variant: 'thumb',
              url: 'https://oss.test/thumb',
              expiresAt: new Date(clock.now() + 300_000).toISOString(),
              mime: 'image/webp',
              sizeBytes: 3,
            },
          },
        };
      };
      const result = await store.getAttachmentUrl(api, 'att-url', { variant: 'original' });
      expect(calls).toBe(1);
      expect(result.url).toBe('https://oss.test/play?sign=secret');
      expect(result.variant).toBe('original');
      expect(result.resolvedVariant).toBe('preview');
      expect(result.degraded).toBe(true);
      expect(result.state).toBe('placeholder');
      expect(result.variants.thumb?.mime).toBe('image/webp');
      expect(result.originalDeletedAt).toBe(Date.parse('2027-01-29T00:00:00.000Z'));
      const att = store.getAttachment('att-url')!;
      expect(att.originalDeletedAt).toBe(Date.parse('2027-01-29T00:00:00.000Z'));
      expect(att.variantCache.thumb.localStatus).toBe('none');
      // URL 不落盘（不写日志 / 库）。
      expect(readFileSync(store.paths.dbFile).toString('latin1')).not.toContain('sign=secret');
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('marks only the failed variant on 404 and keeps other cached variants', async () => {
    const { store, api, temp } = await setup();
    try {
      seedImage(store, {
        id: 'att-fail',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 10,
        sha256: 'sha',
        mediaType: 'image',
        variantStatus: 'ready',
      });
      api.downloadImpl = async () => {
        throw Object.assign(new Error('not found'), { status: 404, code: 'ATTACHMENT_NOT_FOUND' });
      };
      await expect(
        store.downloadAttachment(api, 'att-fail', { variant: 'thumb' }),
      ).rejects.toMatchObject({ code: 'CHAT_ATTACHMENT_UNAVAILABLE' });
      const att = store.getAttachment('att-fail')!;
      expect(att.variantCache.thumb.localStatus).toBe('failed');
      expect(att.variantCache.thumb.localError).toBeTruthy();
      expect(att.localStatus).toBe('none');
    } finally {
      store.close();
      temp.cleanup();
    }
  });
});

describe('阶段 B 复审修复（缓存状态 / 变体 LRU / 本地降级命中 / 并发落盘）', () => {
  it('getAttachmentUrl 403/404 不改本地缓存状态，原图与变体都能继续离线读取与计入容量', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const original = new TextEncoder().encode('original-bytes');
      const thumb = new Uint8Array([1, 2, 3]);
      seedImage(store, {
        id: 'att-keep',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: original.byteLength,
        sha256: sha256(original),
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: thumb.byteLength, width: 24, height: 24 },
      });
      api.downloadImpl = async (id, query) => {
        const variant = query?.variant ?? 'original';
        const bytes = variant === 'thumb' ? thumb : original;
        return {
          ...derivativeUrl(
            id,
            variant,
            bytes,
            clock,
            variant === 'thumb' ? 'image/webp' : 'image/jpeg',
            `https://oss.test/${id}`,
          ),
          ...(variant === 'original'
            ? {
                fileName: 'photo.jpg',
                mime: 'image/jpeg',
                sizeBytes: original.byteLength,
                sha256: sha256(original),
              }
            : {}),
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async (url) => {
        const bytes = url.endsWith('/thumb') ? thumb : original;
        return new Response(Buffer.from(bytes), { status: 200 });
      });
      const originalResult = await store.downloadAttachment(api, 'att-keep', { fetch: fetchImpl });
      const thumbResult = await store.downloadAttachment(api, 'att-keep', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      const usageBefore = store.getUsage();
      expect(usageBefore.attachmentBytes).toBe(original.byteLength + thumb.byteLength);

      api.downloadImpl = async () => {
        throw Object.assign(new Error('forbidden'), { status: 403, code: 'FORBIDDEN' });
      };
      await expect(
        store.getAttachmentUrl(api, 'att-keep', { variant: 'original' }),
      ).rejects.toMatchObject({ code: 'CHAT_ATTACHMENT_UNAVAILABLE' });
      await expect(
        store.getAttachmentUrl(api, 'att-keep', { variant: 'thumb' }),
      ).rejects.toMatchObject({ code: 'CHAT_ATTACHMENT_UNAVAILABLE' });

      const att = store.getAttachment('att-keep')!;
      expect(att.localStatus).toBe('ready');
      expect(att.variantCache.thumb.localStatus).toBe('ready');
      expect(store.getLocalAttachmentPath('att-keep')?.absolutePath).toBe(
        originalResult.absolutePath,
      );
      expect(store.getLocalAttachmentPath('att-keep', { variant: 'thumb' })?.absolutePath).toBe(
        thumbResult.absolutePath,
      );
      expect(existsSync(originalResult.absolutePath)).toBe(true);
      expect(existsSync(thumbResult.absolutePath)).toBe(true);
      expect(store.getUsage().attachmentBytes).toBe(original.byteLength + thumb.byteLength);
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('enforceAttachmentLimit 把缩略图 / 预览图一并纳入 LRU，并保护 pending 引用的附件', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const original = new Uint8Array(100).fill(7);
      const thumb = new Uint8Array(3).fill(1);
      const preview = new Uint8Array(4).fill(2);
      const bytesByVariant = new Map<string, Uint8Array>([
        ['original', original],
        ['thumb', thumb],
        ['preview', preview],
      ]);
      seedImage(store, {
        id: 'att-lru',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: original.byteLength,
        sha256: sha256(original),
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: thumb.byteLength, width: 24, height: 24 },
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      api.downloadImpl = async (id, query) => {
        const variant = query?.variant ?? 'original';
        const bytes = bytesByVariant.get(variant)!;
        return {
          ...derivativeUrl(
            id,
            variant as AttachmentVariant,
            bytes,
            clock,
            variant === 'original' ? 'image/jpeg' : 'image/webp',
            `https://oss.test/${id}`,
          ),
          ...(variant === 'original'
            ? {
                fileName: 'photo.jpg',
                mime: 'image/jpeg',
                sizeBytes: original.byteLength,
                sha256: sha256(original),
              }
            : {}),
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async (url) => {
        const variant = url.slice(url.lastIndexOf('/') + 1);
        return new Response(Buffer.from(bytesByVariant.get(variant)!), { status: 200 });
      });
      const thumbResult = await store.downloadAttachment(api, 'att-lru', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      clock.advance(10);
      await store.downloadAttachment(api, 'att-lru', { variant: 'preview', fetch: fetchImpl });
      clock.advance(10);
      await store.downloadAttachment(api, 'att-lru', { fetch: fetchImpl });
      expect(store.getUsage().attachmentBytes).toBe(107);

      const evicted = store.setAttachmentLimit(104);
      expect(evicted).toEqual({ evicted: ['att-lru:thumb'], freedBytes: 3 });
      expect(existsSync(thumbResult.absolutePath)).toBe(false);
      const afterEvict = store.getAttachment('att-lru')!;
      expect(afterEvict.variantCache.thumb.localStatus).toBe('none');
      expect(afterEvict.variantCache.thumb.localRelPath).toBeNull();
      expect(afterEvict.variantCache.preview.localStatus).toBe('ready');
      expect(afterEvict.localStatus).toBe('ready');
      expect(store.getUsage().attachmentBytes).toBe(104);

      // pending 消息 / outbox 引用的附件受保护，即使上限为 0 也不淘汰。
      store.upsertConversation(serverConversation('conv-protected'));
      const sentLocal = store.sendAttachmentMessage('conv-protected', {
        fileName: 'pending.png',
        messageType: 'image',
        bytes: new Uint8Array(50).fill(9),
      });
      const localPath = store.getLocalAttachmentPath(
        sentLocal.attachment.attachmentId,
      )?.absolutePath;
      expect(localPath).toBeDefined();
      const protectedEvict = store.setAttachmentLimit(0);
      expect(protectedEvict.evicted).not.toContain(sentLocal.attachment.attachmentId);
      expect(existsSync(localPath!)).toBe(true);
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('rebuildCache({clearServerCache:true}) 删除待清理附件时同时删除其变体磁盘文件', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const thumb = new Uint8Array([5, 6, 7]);
      seedImage(store, {
        id: 'att-rebuild',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 100,
        sha256: 'sha-rebuild',
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: thumb.byteLength, width: 24, height: 24 },
      });
      api.downloadImpl = async (id) => ({
        ...derivativeUrl(id, 'thumb', thumb, clock, 'image/webp', `https://oss.test/${id}`),
      });
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(thumb), { status: 200 }));
      const thumbResult = await store.downloadAttachment(api, 'att-rebuild', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      expect(existsSync(thumbResult.absolutePath)).toBe(true);
      api.conversations = [serverConversation('conv-media', { lastSeq: 0 })];
      await store.rebuildCache(api, { clearServerCache: true });
      expect(store.getAttachment('att-rebuild')).toBeNull();
      expect(existsSync(thumbResult.absolutePath)).toBe(false);
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('本地缓存按服务端降级规则命中：原图已删时 original 命中已缓存的 preview', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const preview = new Uint8Array([9, 8, 7, 6]);
      seedImage(store, {
        id: 'att-local-fallback',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 100,
        sha256: 'sha-fallback',
        mediaType: 'image',
        variantStatus: 'ready',
        originalExpiresAt: '2027-01-28T00:00:00.000Z',
        originalDeletedAt: '2027-01-29T00:00:00.000Z',
        thumb: { mime: 'image/webp', sizeBytes: 3, width: 24, height: 24 },
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      api.downloadImpl = async (id) => ({
        ...derivativeUrl(id, 'preview', preview, clock, 'image/webp', `https://oss.test/${id}`),
        variant: 'preview',
        state: 'placeholder',
        degraded: true,
        originalDeletedAt: '2027-01-29T00:00:00.000Z',
      });
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(preview), { status: 200 }));
      const previewResult = await store.downloadAttachment(api, 'att-local-fallback', {
        variant: 'preview',
        fetch: fetchImpl,
      });
      const callsBefore = api.calls.download.length;
      const originalHit = await store.downloadAttachment(api, 'att-local-fallback', {
        variant: 'original',
        fetch: fetchImpl,
      });
      expect(api.calls.download.length).toBe(callsBefore);
      expect(originalHit.resolvedVariant).toBe('preview');
      expect(originalHit.degraded).toBe(true);
      expect(originalHit.state).toBe('placeholder');
      expect(originalHit.variant).toBe('original');
      expect(originalHit.absolutePath).toBe(previewResult.absolutePath);
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('并发请求不同变体但服务端解析到同一变体时串行落盘且只下载一次', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const thumb = new Uint8Array([3, 1, 4, 1, 5]);
      seedImage(store, {
        id: 'att-race',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 100,
        sha256: 'sha-race',
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: thumb.byteLength, width: 24, height: 24 },
      });
      api.downloadImpl = async (id, query) => {
        const requested = query?.variant ?? 'original';
        const result = derivativeUrl(
          id,
          'thumb',
          thumb,
          clock,
          'image/webp',
          `https://oss.test/${id}`,
        );
        return {
          ...result,
          variant: 'thumb',
          ...(requested === 'original'
            ? {
                state: 'placeholder',
                degraded: true,
                originalDeletedAt: '2027-01-29T00:00:00.000Z',
              }
            : {}),
        } as ImAttachmentDownloadUrl;
      };
      let fetchCalls = 0;
      const fetchImpl = fakeFetch(async () => {
        fetchCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response(Buffer.from(thumb), { status: 200 });
      });
      const [a, b] = await Promise.all([
        store.downloadAttachment(api, 'att-race', { variant: 'original', fetch: fetchImpl }),
        store.downloadAttachment(api, 'att-race', { variant: 'thumb', fetch: fetchImpl }),
      ]);
      expect(fetchCalls).toBe(1);
      expect(a.resolvedVariant).toBe('thumb');
      expect(a.degraded).toBe(true);
      expect(b.resolvedVariant).toBe('thumb');
      expect(b.degraded).toBe(false);
      expect(a.absolutePath).toBe(b.absolutePath);
      expect(readFileSync(a.absolutePath).equals(Buffer.from(thumb))).toBe(true);
    } finally {
      store.close();
      temp.cleanup();
    }
  });
});

describe('阶段 B 复审修复：本地降级命中矩阵', () => {
  it('服务端 thumb 元数据缺失时 thumb 请求命中已缓存的 preview；原图已删时 original 命中已缓存 thumb', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const preview = new Uint8Array([2, 4, 6, 8]);
      const thumb = new Uint8Array([1, 3, 5]);
      seedImage(store, {
        id: 'att-no-thumb',
        fileName: 'photo-a.jpg',
        mime: 'image/jpeg',
        sizeBytes: 100,
        sha256: 'sha-a',
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: null,
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      api.downloadImpl = async (id) => {
        const iso = new Date(clock.now() + 300_000).toISOString();
        return {
          url: `https://oss.test/${id}/preview`,
          expiresAt: iso,
          fileName: 'photo-a.jpg',
          mime: 'image/webp',
          sizeBytes: preview.byteLength,
          sha256: sha256(preview),
          variant: 'preview',
          mediaType: 'image',
          state: 'placeholder',
          degraded: true,
          originalDeletedAt: '2027-01-29T00:00:00.000Z',
          variants: {
            preview: {
              variant: 'preview',
              url: `https://oss.test/${id}/preview`,
              expiresAt: iso,
              mime: 'image/webp',
              sizeBytes: preview.byteLength,
              sha256: sha256(preview),
            },
          },
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(preview), { status: 200 }));
      await store.downloadAttachment(api, 'att-no-thumb', {
        variant: 'preview',
        fetch: fetchImpl,
      });
      const callsBefore = api.calls.download.length;
      const thumbHit = await store.downloadAttachment(api, 'att-no-thumb', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      expect(api.calls.download.length).toBe(callsBefore);
      expect(thumbHit.resolvedVariant).toBe('preview');
      expect(thumbHit.degraded).toBe(true);
      expect(thumbHit.state).toBe('placeholder');

      seedImage(store, {
        id: 'att-only-thumb',
        fileName: 'photo-b.jpg',
        mime: 'image/jpeg',
        sizeBytes: 100,
        sha256: 'sha-b',
        mediaType: 'image',
        variantStatus: 'ready',
        originalDeletedAt: '2027-01-29T00:00:00.000Z',
        thumb: { mime: 'image/webp', sizeBytes: thumb.byteLength, width: 24, height: 24 },
        preview: { mime: 'image/webp', sizeBytes: 4, width: 1280, height: 1280 },
      });
      api.downloadImpl = async (id) => ({
        ...derivativeUrl(id, 'thumb', thumb, clock, 'image/webp', `https://oss.test/${id}`),
        variant: 'thumb',
        state: 'placeholder',
        degraded: true,
        originalDeletedAt: '2027-01-29T00:00:00.000Z',
      });
      const thumbFetch = fakeFetch(async () => new Response(Buffer.from(thumb), { status: 200 }));
      await store.downloadAttachment(api, 'att-only-thumb', {
        variant: 'thumb',
        fetch: thumbFetch,
      });
      const callsBeforeOriginal = api.calls.download.length;
      const originalHit = await store.downloadAttachment(api, 'att-only-thumb', {
        variant: 'original',
        fetch: thumbFetch,
      });
      expect(api.calls.download.length).toBe(callsBeforeOriginal);
      expect(originalHit.resolvedVariant).toBe('thumb');
      expect(originalHit.degraded).toBe(true);
      expect(originalHit.state).toBe('placeholder');
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('preview 元数据存在但本地未缓存 preview 时仍走网络，不拿已缓存的 thumb 顶替', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const thumb = new Uint8Array([1, 2, 3]);
      const preview = new Uint8Array([4, 5, 6, 7]);
      seedImage(store, {
        id: 'att-meta',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 100,
        sha256: 'sha-meta',
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: thumb.byteLength, width: 24, height: 24 },
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      api.downloadImpl = async (id, query) => {
        const variant = query?.variant ?? 'original';
        const bytes = variant === 'thumb' ? thumb : preview;
        return derivativeUrl(
          id,
          variant as AttachmentVariant,
          bytes,
          clock,
          'image/webp',
          `https://oss.test/${id}`,
        );
      };
      const fetchImpl = fakeFetch(async (url) => {
        const variant = url.slice(url.lastIndexOf('/') + 1);
        return new Response(Buffer.from(variant === 'thumb' ? thumb : preview), { status: 200 });
      });
      await store.downloadAttachment(api, 'att-meta', { variant: 'thumb', fetch: fetchImpl });
      const callsBefore = api.calls.download.length;
      const previewResult = await store.downloadAttachment(api, 'att-meta', {
        variant: 'preview',
        fetch: fetchImpl,
      });
      expect(api.calls.download.length).toBe(callsBefore + 1);
      expect(previewResult.resolvedVariant).toBe('preview');
      expect(previewResult.degraded).toBe(false);
    } finally {
      store.close();
      temp.cleanup();
    }
  });
});

describe('阶段 B 二轮复审修复（变体落盘触发 LRU / 签名失败标记 / 降级一致）', () => {
  it('只下载衍生变体也触发 LRU：超过上限自动淘汰最旧变体', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const bytesById = new Map<string, Uint8Array>([
        ['att-auto-old', new Uint8Array(4).fill(1)],
        ['att-auto-new', new Uint8Array(4).fill(2)],
      ]);
      for (const id of bytesById.keys()) {
        seedImage(store, {
          id,
          fileName: `${id}.jpg`,
          mime: 'image/jpeg',
          sizeBytes: 100,
          sha256: `sha-${id}`,
          mediaType: 'image',
          variantStatus: 'ready',
          preview: { mime: 'image/webp', sizeBytes: 4, width: 1280, height: 1280 },
        });
      }
      api.downloadImpl = async (id, query) => {
        const variant = query?.variant ?? 'original';
        const bytes = bytesById.get(id)!;
        const iso = new Date(clock.now() + 300_000).toISOString();
        return {
          url: `https://oss.test/${id}/${variant}`,
          expiresAt: iso,
          fileName: `${id}.jpg`,
          mime: 'image/webp',
          sizeBytes: bytes.byteLength,
          sha256: sha256(bytes),
          variant: 'preview',
          mediaType: 'image',
          state: 'full',
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async (url) => {
        const id = url.split('/').at(-2)!;
        return new Response(Buffer.from(bytesById.get(id)!), { status: 200 });
      });
      store.setAttachmentLimit(4);
      const oldResult = await store.downloadAttachment(api, 'att-auto-old', {
        variant: 'preview',
        fetch: fetchImpl,
      });
      expect(existsSync(oldResult.absolutePath)).toBe(true);
      expect(store.getUsage().attachmentBytes).toBe(4);

      clock.advance(10);
      const newResult = await store.downloadAttachment(api, 'att-auto-new', {
        variant: 'preview',
        fetch: fetchImpl,
      });
      // 无需手动 setAttachmentLimit：变体落盘后自动按上限淘汰最旧变体。
      expect(existsSync(oldResult.absolutePath)).toBe(false);
      expect(existsSync(newResult.absolutePath)).toBe(true);
      expect(store.getAttachment('att-auto-old')!.variantCache.preview.localStatus).toBe('none');
      expect(store.getAttachment('att-auto-new')!.variantCache.preview.localStatus).toBe('ready');
      expect(store.getUsage().attachmentBytes).toBe(4);
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('换取签名阶段的非 404/403 失败仍按请求变体标记 failed', async () => {
    const { store, api, temp } = await setup();
    try {
      seedImage(store, {
        id: 'att-presign-fail',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 10,
        sha256: 'sha-presign',
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: 3, width: 24, height: 24 },
      });
      api.downloadImpl = async () => {
        throw new Error('network down');
      };
      await expect(
        store.downloadAttachment(api, 'att-presign-fail', { variant: 'thumb' }),
      ).rejects.toThrow('network down');
      let att = store.getAttachment('att-presign-fail')!;
      expect(att.variantCache.thumb.localStatus).toBe('failed');
      expect(att.variantCache.thumb.localError).toBe('CHAT_ATTACHMENT_DOWNLOAD_FAILED');
      expect(att.localStatus).toBe('none');

      await expect(
        store.downloadAttachment(api, 'att-presign-fail', { variant: 'original' }),
      ).rejects.toThrow('network down');
      att = store.getAttachment('att-presign-fail')!;
      expect(att.localStatus).toBe('failed');
      expect(att.localError).toBe('CHAT_ATTACHMENT_DOWNLOAD_FAILED');
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('原图未删且 thumb 元数据缺失时只回退原图，不拿已缓存的 preview 顶替', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const original = new Uint8Array(100).fill(6);
      const preview = new Uint8Array(4).fill(3);
      seedImage(store, {
        id: 'att-thumb-alive',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: original.byteLength,
        sha256: sha256(original),
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: null,
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      api.downloadImpl = async (id, query) => {
        const variant = query?.variant ?? 'original';
        const iso = new Date(clock.now() + 300_000).toISOString();
        if (variant === 'preview') {
          return {
            url: `https://oss.test/${id}/preview`,
            expiresAt: iso,
            fileName: 'photo.jpg',
            mime: 'image/webp',
            sizeBytes: preview.byteLength,
            sha256: sha256(preview),
            variant: 'preview',
            mediaType: 'image',
            state: 'full',
          } as ImAttachmentDownloadUrl;
        }
        return {
          url: `https://oss.test/${id}/original`,
          expiresAt: iso,
          fileName: 'photo.jpg',
          mime: 'image/jpeg',
          sizeBytes: original.byteLength,
          sha256: sha256(original),
          variant: 'original',
          mediaType: 'image',
          state: 'full',
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async (url) => {
        return new Response(Buffer.from(url.endsWith('/preview') ? preview : original), {
          status: 200,
        });
      });
      const previewResult = await store.downloadAttachment(api, 'att-thumb-alive', {
        variant: 'preview',
        fetch: fetchImpl,
      });
      const callsBefore = api.calls.download.length;
      const thumbResult = await store.downloadAttachment(api, 'att-thumb-alive', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      // 不命中本地已缓存的 preview：走网络并按服务端规则回退原图。
      expect(api.calls.download.length).toBe(callsBefore + 1);
      expect(thumbResult.resolvedVariant).toBe('original');
      expect(thumbResult.degraded).toBe(true);
      expect(thumbResult.absolutePath).not.toBe(previewResult.absolutePath);
      expect(existsSync(thumbResult.absolutePath)).toBe(true);
      expect(store.getAttachment('att-thumb-alive')!.localStatus).toBe('ready');
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('预签名失败不覆盖并发已写好的同一实际变体（迟到失败保留 ready 与缓存统计）', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const preview = new Uint8Array(5).fill(9);
      seedImage(store, {
        id: 'att-late-variant-fail',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 100,
        sha256: 'sha-late-variant',
        mediaType: 'image',
        variantStatus: 'ready',
        originalDeletedAt: '2027-01-29T00:00:00.000Z',
        preview: { mime: 'image/webp', sizeBytes: preview.byteLength, width: 1280, height: 1280 },
      });
      let releasePreviewFailure!: () => void;
      const previewFailureGate = new Promise<void>((resolve) => {
        releasePreviewFailure = resolve;
      });
      api.downloadImpl = async (id, query) => {
        if (query?.variant === 'preview') {
          await previewFailureGate;
          throw new Error('network down');
        }
        return {
          ...derivativeUrl(id, 'preview', preview, clock, 'image/webp', `https://oss.test/${id}`),
          variant: 'preview',
          state: 'placeholder',
          degraded: true,
          originalDeletedAt: '2027-01-29T00:00:00.000Z',
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(preview), { status: 200 }));
      // 先挂失败分支，再让另一请求把同一实际变体 preview 写好，最后释放迟到的预签名失败。
      const lateFailure = store
        .downloadAttachment(api, 'att-late-variant-fail', { variant: 'preview', fetch: fetchImpl })
        .catch((error: unknown) => error);
      const ok = await store.downloadAttachment(api, 'att-late-variant-fail', {
        variant: 'original',
        fetch: fetchImpl,
      });
      expect(ok.resolvedVariant).toBe('preview');
      expect(store.getAttachment('att-late-variant-fail')!.variantCache.preview.localStatus).toBe(
        'ready',
      );

      releasePreviewFailure();
      expect(await lateFailure).toBeInstanceOf(Error);

      const att = store.getAttachment('att-late-variant-fail')!;
      expect(att.variantCache.preview.localStatus).toBe('ready');
      expect(att.variantCache.preview.localRelPath).not.toBeNull();
      expect(att.variantCache.preview.localError).toBeNull();
      expect(existsSync(ok.absolutePath)).toBe(true);
      expect(store.getUsage().attachmentBytes).toBe(preview.byteLength);
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('预签名失败不把并发已 ready 的原图改回 failed', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      const original = new Uint8Array(7).fill(4);
      seedImage(store, {
        id: 'att-late-original-fail',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: original.byteLength,
        sha256: sha256(original),
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: null,
      });
      let releaseOriginalFailure!: () => void;
      const originalFailureGate = new Promise<void>((resolve) => {
        releaseOriginalFailure = resolve;
      });
      api.downloadImpl = async (id, query) => {
        if (query?.variant === 'original') {
          await originalFailureGate;
          throw new Error('network down');
        }
        const iso = new Date(clock.now() + 300_000).toISOString();
        return {
          url: `https://oss.test/${id}/original`,
          expiresAt: iso,
          fileName: 'photo.jpg',
          mime: 'image/jpeg',
          sizeBytes: original.byteLength,
          sha256: sha256(original),
          variant: 'original',
          mediaType: 'image',
          state: 'full',
        } as ImAttachmentDownloadUrl;
      };
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(original), { status: 200 }));
      const lateFailure = store
        .downloadAttachment(api, 'att-late-original-fail', {
          variant: 'original',
          fetch: fetchImpl,
        })
        .catch((error: unknown) => error);
      // thumb 元数据缺失且原图未删：服务端回退原图，由 thumb 请求把原图写好。
      const ok = await store.downloadAttachment(api, 'att-late-original-fail', {
        variant: 'thumb',
        fetch: fetchImpl,
      });
      expect(ok.resolvedVariant).toBe('original');
      expect(store.getAttachment('att-late-original-fail')!.localStatus).toBe('ready');

      releaseOriginalFailure();
      expect(await lateFailure).toBeInstanceOf(Error);

      const att = store.getAttachment('att-late-original-fail')!;
      expect(att.localStatus).toBe('ready');
      expect(att.localRelPath).not.toBeNull();
      expect(existsSync(ok.absolutePath)).toBe(true);
      expect(store.getUsage().attachmentBytes).toBe(original.byteLength);
    } finally {
      store.close();
      temp.cleanup();
    }
  });

  it('换取签名失败时保留上次中断遗留 .part 的实际字节数（原图与衍生变体都不清零）', async () => {
    const { store, api, clock, temp } = await setup();
    try {
      seedImage(store, {
        id: 'att-part-preserve',
        fileName: 'photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: 20,
        sha256: 'sha-part',
        mediaType: 'image',
        variantStatus: 'ready',
        thumb: { mime: 'image/webp', sizeBytes: 12, width: 24, height: 24 },
        preview: { mime: 'image/webp', sizeBytes: 16, width: 1280, height: 1280 },
      });
      const paths = chatAccountPaths(temp.dir, 'user-media');
      const thumbPart = `${resolveAccountRelativePath(
        paths.accountDir,
        attachmentVariantRelPathFor(clock.now(), 'att-part-preserve', 'thumb', '', 'image/webp'),
      )}.part`;
      mkdirSync(dirname(thumbPart), { recursive: true });
      writeFileSync(thumbPart, Buffer.alloc(7, 1));
      const originalPart = `${resolveAccountRelativePath(
        paths.accountDir,
        attachmentRelPathFor(clock.now(), 'att-part-preserve', 'photo.jpg'),
      )}.part`;
      mkdirSync(dirname(originalPart), { recursive: true });
      writeFileSync(originalPart, Buffer.alloc(3, 2));

      api.downloadImpl = async () => {
        throw new Error('network down');
      };
      await expect(
        store.downloadAttachment(api, 'att-part-preserve', { variant: 'thumb' }),
      ).rejects.toThrow('network down');
      await expect(
        store.downloadAttachment(api, 'att-part-preserve', { variant: 'original' }),
      ).rejects.toThrow('network down');

      const att = store.getAttachment('att-part-preserve')!;
      expect(att.variantCache.thumb.localStatus).toBe('failed');
      expect(att.variantCache.thumb.downloadedBytes).toBe(7);
      expect(att.localStatus).toBe('failed');
      expect(att.downloadedBytes).toBe(3);
      expect(existsSync(thumbPart)).toBe(true);
      expect(existsSync(originalPart)).toBe(true);
    } finally {
      store.close();
      temp.cleanup();
    }
  });
});
