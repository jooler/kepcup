import { existsSync, mkdirSync, readFileSync } from 'node:fs';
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
