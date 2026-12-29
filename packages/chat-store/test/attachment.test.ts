import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ChatStore,
  MemoryChatKeyStore,
  attachmentRelPathFor,
  type ImAttachmentDownloadUrl,
} from '../src/index.js';
import { FakeChatApi } from './fake-api.js';
import {
  makeClock,
  makeRandomBytes,
  makeTempDir,
  serverAttachment,
  serverConversation,
  serverMessage,
  sha256,
} from './helpers.js';

const FIXED_MS = Date.parse('2026-12-29T00:00:00.000Z');

async function setup(options: { attachmentLimitBytes?: number } = {}): Promise<{
  store: ChatStore;
  api: FakeChatApi;
  clock: ReturnType<typeof makeClock>;
  cleanup: () => string;
}> {
  const temp = makeTempDir();
  const clock = makeClock(FIXED_MS);
  const store = new ChatStore({
    baseDir: temp.dir,
    accountId: 'user-att',
    keyStore: new MemoryChatKeyStore(),
    now: clock.now,
    randomBytes: makeRandomBytes(5),
    ...(options.attachmentLimitBytes === undefined
      ? {}
      : { attachmentLimitBytes: options.attachmentLimitBytes }),
  });
  await store.open();
  return { store, api: new FakeChatApi(), clock, cleanup: temp.cleanup };
}

function presignFor(
  id: string,
  bytes: Uint8Array,
  clock: ReturnType<typeof makeClock>,
  fileName = 'photo.jpg',
  mime = 'image/jpeg',
  url = `https://oss.example.test/${id}?sign=SECRET_URL_TOKEN`,
): ImAttachmentDownloadUrl {
  return {
    url,
    expiresAt: new Date(clock.now() + 300_000).toISOString(),
    fileName,
    mime,
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
  };
}

function seedAttachment(
  store: ChatStore,
  api: FakeChatApi,
  bytes: Uint8Array,
  id: string,
  fileName = 'photo.jpg',
): void {
  store.upsertConversation(serverConversation('conv-att'));
  api.messagesByConversation.set('conv-att', []);
  store.applyServerMessage(
    serverMessage('conv-att', 1, {
      id: `msg-${id}`,
      text: '',
      messageType: 'image',
      attachment: serverAttachment(id, bytes, fileName, 'image/jpeg'),
    }),
  );
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as unknown as typeof fetch;
}

describe('attachment download (presigned URL direct OSS, Range resume, sha256)', () => {
  it('downloads to attachments/yyyy/MM/<id>.<ext>, verifies sha256, keeps URLs out of disk/logs', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      const bytes = new TextEncoder().encode('hello attachment bytes');
      seedAttachment(store, api, bytes, 'att-1');
      api.downloadImpl = async (id) => presignFor(id, bytes, clock);
      const fetchImpl = fakeFetch(async (url, init) => {
        expect(url).toContain('att-1');
        expect(init?.headers).toEqual({});
        return new Response(Buffer.from(bytes), { status: 200 });
      });
      const result = await store.downloadAttachment(api, 'att-1', { fetch: fetchImpl });
      expect(result.resumed).toBe(false);
      expect(result.localRelPath).toBe(attachmentRelPathFor(FIXED_MS, 'att-1', 'photo.jpg'));
      expect(result.localRelPath).toMatch(/^attachments\/2026\/12\/att-1\.jpg$/);
      const file = path.join(store.paths.accountDir, result.localRelPath);
      expect(result.absolutePath).toBe(file);
      expect(readFileSync(file).equals(Buffer.from(bytes))).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
      const attachment = store.getAttachment('att-1')!;
      expect(attachment.localStatus).toBe('ready');
      expect(attachment.localRelPath).toBe(result.localRelPath);
      expect(attachment.downloadedBytes).toBe(bytes.byteLength);
      expect(attachment.lastAccessAt).toBe(FIXED_MS);

      // URL / token / sha256 不写日志、不落盘。
      for (const filePath of [store.paths.dbFile, store.paths.dbWalFile, file]) {
        if (!existsSync(filePath)) continue;
        expect(readFileSync(filePath).toString('latin1')).not.toContain('SECRET_URL_TOKEN');
      }

      // 已在本地的附件再次请求：不发网络请求，仅更新访问时间。
      clock.advance(1000);
      api.downloadImpl = async () => {
        throw new Error('should not re-presign when ready');
      };
      const again = await store.downloadAttachment(api, 'att-1', { fetch: fetchImpl });
      expect(again.localRelPath).toBe(result.localRelPath);
      expect(store.getAttachment('att-1')!.lastAccessAt).toBe(clock.now());
      expect(api.calls.download).toHaveLength(1);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('re-exchanges the presigned URL on 403 expiry and continues', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      const bytes = new TextEncoder().encode('expired url test');
      seedAttachment(store, api, bytes, 'att-exp');
      let presignCalls = 0;
      api.downloadImpl = async (id) => {
        presignCalls += 1;
        return presignFor(
          id,
          bytes,
          clock,
          'photo.jpg',
          'image/jpeg',
          `https://oss.test/${id}?v=${presignCalls}`,
        );
      };
      const fetchImpl = fakeFetch(async (url) => {
        if (url.endsWith('v=1')) {
          return new Response('expired', { status: 403 });
        }
        return new Response(Buffer.from(bytes), { status: 200 });
      });
      const result = await store.downloadAttachment(api, 'att-exp', { fetch: fetchImpl });
      expect(presignCalls).toBe(2);
      expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2);
      expect(readFileSync(result.absolutePath).equals(Buffer.from(bytes))).toBe(true);
      expect(api.calls.download).toHaveLength(2);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('resumes partial download with Range from existing .part file and validates Content-Range', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      const bytes = new TextEncoder().encode('0123456789abcdefghij');
      seedAttachment(store, api, bytes, 'att-range');
      api.downloadImpl = async (id) => presignFor(id, bytes, clock);
      const relPath = attachmentRelPathFor(FIXED_MS, 'att-range', 'photo.jpg');
      const partPath = path.join(store.paths.accountDir, `${relPath}.part`);
      const first = bytes.subarray(0, 8);
      const rest = bytes.subarray(8);
      // 模拟上次中断留下的 .part 文件。
      const fs = await import('node:fs');
      fs.mkdirSync(path.dirname(partPath), { recursive: true });
      writeFileSync(partPath, first, { mode: 0o600 });
      const fetchImpl = fakeFetch(async (_url, init) => {
        expect((init?.headers as Record<string, string>).Range).toBe(`bytes=${first.byteLength}-`);
        return new Response(Buffer.from(rest), {
          status: 206,
          headers: {
            'content-range': `bytes ${first.byteLength}-${bytes.byteLength - 1}/${bytes.byteLength}`,
          },
        });
      });
      const result = await store.downloadAttachment(api, 'att-range', { fetch: fetchImpl });
      expect(result.resumed).toBe(true);
      expect(result.absolutePath).toBe(path.join(store.paths.accountDir, relPath));
      expect(readFileSync(result.absolutePath).equals(Buffer.from(bytes))).toBe(true);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('fails on sha256 mismatch and deletes the partial file', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      const bytes = new TextEncoder().encode('expected content');
      seedAttachment(store, api, bytes, 'att-bad');
      api.downloadImpl = async (id) => presignFor(id, bytes, clock);
      const wrong = new TextEncoder().encode('expected contenX'); // 同长度不同 sha
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(wrong), { status: 200 }));
      await expect(
        store.downloadAttachment(api, 'att-bad', { fetch: fetchImpl }),
      ).rejects.toMatchObject({ code: 'CHAT_ATTACHMENT_HASH_MISMATCH' });
      const attachment = store.getAttachment('att-bad')!;
      expect(attachment.localStatus).toBe('failed');
      expect(attachment.localError).toBe('CHAT_ATTACHMENT_HASH_MISMATCH');
      expect(attachment.localRelPath).toBeNull();
      const relPath = attachmentRelPathFor(FIXED_MS, 'att-bad', 'photo.jpg');
      expect(existsSync(path.join(store.paths.accountDir, `${relPath}.part`))).toBe(false);
      expect(existsSync(path.join(store.paths.accountDir, relPath))).toBe(false);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('marks attachment unavailable when exchange returns 404', async () => {
    const { store, api, cleanup } = await setup();
    try {
      const bytes = new TextEncoder().encode('deleted');
      seedAttachment(store, api, bytes, 'att-404');
      api.downloadImpl = async () => {
        throw Object.assign(new Error('not found'), { status: 404, code: 'ATTACHMENT_NOT_FOUND' });
      };
      await expect(
        store.downloadAttachment(api, 'att-404', {
          fetch: fakeFetch(() => new Response(null, { status: 500 })),
        }),
      ).rejects.toMatchObject({ code: 'CHAT_ATTACHMENT_UNAVAILABLE' });
      const attachment = store.getAttachment('att-404')!;
      expect(attachment.localStatus).toBe('failed');
      expect(attachment.localError).toBe('ATTACHMENT_NOT_FOUND');
    } finally {
      store.close();
      cleanup();
    }
  });

  it('single-flights concurrent downloads of the same attachment', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      const bytes = new TextEncoder().encode('concurrent');
      seedAttachment(store, api, bytes, 'att-one');
      api.downloadImpl = async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return presignFor(id, bytes, clock);
      };
      const fetchImpl = fakeFetch(async () => new Response(Buffer.from(bytes), { status: 200 }));
      const [a, b] = await Promise.all([
        store.downloadAttachment(api, 'att-one', { fetch: fetchImpl }),
        store.downloadAttachment(api, 'att-one', { fetch: fetchImpl }),
      ]);
      expect(a.localRelPath).toBe(b.localRelPath);
      expect(api.calls.download).toHaveLength(1);
      expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    } finally {
      store.close();
      cleanup();
    }
  });
});

describe('attachment LRU eviction', () => {
  it('evicts oldest ready attachments beyond limit, keeps metadata, and protects pending outbox files', async () => {
    const { store, api, clock, cleanup } = await setup({ attachmentLimitBytes: 250 });
    try {
      const chunk = (fill: number): Uint8Array => new Uint8Array(100).fill(fill);
      const bytesA = chunk(1);
      const bytesB = chunk(2);
      const bytesPending = chunk(3);
      // 待发附件（被 outbox + pending 消息引用）应受保护，不被 LRU 淘汰。
      store.upsertConversation(serverConversation('conv-lru'));
      store.sendAttachmentMessage('conv-lru', {
        fileName: 'pending.jpg',
        messageType: 'image',
        bytes: bytesPending,
      });
      clock.advance(10);
      seedAttachment(store, api, bytesA, 'att-a');
      clock.advance(10);
      store.applyServerMessage(
        serverMessage('conv-lru', 2, {
          id: 'msg-att-b',
          text: '',
          messageType: 'image',
          attachment: serverAttachment('att-b', bytesB, 'photo.jpg', 'image/jpeg'),
        }),
      );
      api.downloadImpl = async (id) => {
        const bytes = id === 'att-a' ? bytesA : bytesB;
        return presignFor(id, bytes, clock);
      };
      const fetchImpl = fakeFetch(async (input) => {
        const url = String(input);
        const bytes = url.includes('att-a') ? bytesA : bytesB;
        return new Response(Buffer.from(bytes), { status: 200 });
      });
      await store.downloadAttachment(api, 'att-a', { fetch: fetchImpl });
      expect(store.getAttachment('att-a')!.localStatus).toBe('ready');
      clock.advance(10);
      await store.downloadAttachment(api, 'att-b', { fetch: fetchImpl });
      // 总大小：pending 100 + a 100 + b 100 = 300 > 250 → 淘汰最旧的已下载附件 a（pending 受保护）。
      expect(store.getAttachment('att-b')!.localStatus).toBe('ready');
      expect(store.getAttachment('att-a')!.localStatus).toBe('none');
      expect(store.getAttachment('att-a')!.localRelPath).toBeNull();
      expect(store.getAttachment('att-a')!.fileName).toBe('photo.jpg');
      const pendingId = store.getOutbox().find((row) => row.messageType === 'image')?.attachmentId;
      expect(pendingId).toBeTruthy();
      const pendingAttachment = store.getAttachment(pendingId!)!;
      expect(pendingAttachment.localStatus).toBe('ready');
      expect(existsSync(path.join(store.paths.accountDir, pendingAttachment.localRelPath!))).toBe(
        true,
      );
      expect(
        existsSync(
          path.join(store.paths.accountDir, attachmentRelPathFor(FIXED_MS, 'att-a', 'photo.jpg')),
        ),
      ).toBe(false);

      // 淘汰后再次查看可重新下载（此时被淘汰的最旧项变成 att-b）。
      clock.advance(10);
      const redownload = await store.downloadAttachment(api, 'att-a', { fetch: fetchImpl });
      expect(redownload.attachmentId).toBe('att-a');
      expect(store.getAttachment('att-a')!.localStatus).toBe('ready');
      expect(store.getAttachment('att-b')!.localStatus).toBe('none');
    } finally {
      store.close();
      cleanup();
    }
  });
});

describe('clear conversation local data', () => {
  it('removes only that conversation messages and unreferenced attachment files', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      const bytesA = new TextEncoder().encode('conv-a-file');
      const bytesB = new TextEncoder().encode('conv-b-file');
      seedAttachment(store, api, bytesA, 'att-clear-a');
      api.downloadImpl = async (id) => presignFor(id, bytesA, clock);
      const fetchA = fakeFetch(async () => new Response(Buffer.from(bytesA), { status: 200 }));
      const resA = await store.downloadAttachment(api, 'att-clear-a', { fetch: fetchA });

      store.upsertConversation(serverConversation('conv-other'));
      store.applyServerMessage(
        serverMessage('conv-other', 1, {
          id: 'msg-other',
          text: 'keep',
          attachment: serverAttachment('att-keep', bytesB, 'photo.jpg', 'image/jpeg'),
        }),
      );
      api.downloadImpl = async (id) => presignFor(id, bytesB, clock);
      const fetchB = fakeFetch(async () => new Response(Buffer.from(bytesB), { status: 200 }));
      const resB = await store.downloadAttachment(api, 'att-keep', { fetch: fetchB });

      const cleared = store.clearConversation('conv-att');
      expect(cleared.removedMessages).toBe(1);
      expect(cleared.removedAttachments).toBe(1);
      expect(store.listMessages('conv-att').items).toHaveLength(0);
      expect(store.getAttachment('att-clear-a')).toBeNull();
      expect(existsSync(resA.absolutePath)).toBe(false);
      // 其它会话不受影响。
      expect(store.listMessages('conv-other').items).toHaveLength(1);
      expect(existsSync(resB.absolutePath)).toBe(true);
    } finally {
      store.close();
      cleanup();
    }
  });
});
