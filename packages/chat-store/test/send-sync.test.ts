import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChatStore, MemoryChatKeyStore } from '../src/index.js';
import { FakeChatApi } from './fake-api.js';
import {
  FIXED_ISO,
  makeClock,
  makeRandomBytes,
  makeTempDir,
  serverAttachment,
  serverConversation,
  serverEvent,
  serverMessage,
  sha256,
} from './helpers.js';

async function setup(): Promise<{
  store: ChatStore;
  api: FakeChatApi;
  clock: ReturnType<typeof makeClock>;
  cleanup: () => void;
}> {
  const temp = makeTempDir();
  const clock = makeClock();
  const store = new ChatStore({
    baseDir: temp.dir,
    accountId: 'user-me',
    keyStore: new MemoryChatKeyStore(),
    now: clock.now,
    randomBytes: makeRandomBytes(1),
  });
  await store.open();
  return { store, api: new FakeChatApi(), clock, cleanup: temp.cleanup };
}

describe('outbox send / retry / idempotency', () => {
  it('offline send retries with backoff, then confirms idempotently without duplicates', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-1'));
      const local = store.sendTextMessage('conv-1', { text: '你好' });
      expect(local.status).toBe('pending');
      expect(local.clientMessageId).not.toBeNull();
      expect(store.getOutbox()).toHaveLength(1);

      // 离线 / 网络错误：保持 pending，指数退避（1s）。
      api.sendMessageImpl = async () => {
        throw new Error('offline');
      };
      const first = await store.flushOutbox(api);
      expect(first).toEqual({ sent: 0, failed: 0, retried: 1 });
      let message = store.getMessageByLocalId(local.localId)!;
      expect(message.status).toBe('pending');
      const outbox = store.getOutbox();
      expect(outbox[0]!.attemptCount).toBe(1);
      expect(outbox[0]!.nextAttemptAt).toBe(clock.now() + 1000);
      expect(outbox[0]!.lastError).toBe('NETWORK_ERROR');

      // 退避未到期不重试。
      const skipped = await store.flushOutbox(api);
      expect(skipped).toEqual({ sent: 0, failed: 0, retried: 0 });

      // 到期后成功：按 clientMessageId 合并到同一本地行，无重复。
      clock.advance(1000);
      api.sendMessageImpl = async (_convId, body) =>
        serverMessage('conv-1', 7, {
          id: 'srv-msg-1',
          senderUserId: 'user-me',
          text: body.text ?? '',
          clientMessageId: body.clientMessageId,
          createdAt: new Date(clock.now()).toISOString(),
        });
      const second = await store.flushOutbox(api);
      expect(second).toEqual({ sent: 1, failed: 0, retried: 0 });
      expect(store.getOutbox()).toHaveLength(0);
      message = store.getMessageByLocalId(local.localId)!;
      expect(message.status).toBe('sent');
      expect(message.messageId).toBe('srv-msg-1');
      expect(message.seq).toBe(7);
      expect(store.listMessages('conv-1').items).toHaveLength(1);
      expect(api.calls.sendMessage).toHaveLength(2);
      expect(api.calls.sendMessage[1]!.body.clientMessageId).toBe(local.clientMessageId);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('官方会话只读：历史 pending outbox 行不再重试发送，直接标失败并清理 outbox', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-official', { type: 'official' }));
      // 模拟升级前官方会话允许发送时留下的本地待发行。
      const local = store.sendTextMessage('conv-official', { text: '历史待发' });
      expect(local.status).toBe('pending');
      expect(store.getOutbox()).toHaveLength(1);

      const changes = await store.flushOutboxWithChanges(api);

      expect(changes).toMatchObject({ sent: 0, failed: 1, retried: 0 });
      expect(api.calls.sendMessage).toHaveLength(0);
      expect(store.getOutbox()).toHaveLength(0);
      expect(changes.messages.map((message) => message.localId)).toEqual([local.localId]);
      expect(changes.messages[0]?.status).toBe('failed');
      expect(changes.messages[0]?.errorCode).toBe('IM_OFFICIAL_READ_ONLY');
      const message = store.getMessageByLocalId(local.localId)!;
      expect(message.status).toBe('failed');
      expect(message.errorCode).toBe('IM_OFFICIAL_READ_ONLY');
      // 二次强制 flush 无残留：不会被再次提交，也不会无限重试。
      clock.advance(60_000);
      expect(await store.flushOutbox(api, { force: true })).toEqual({
        sent: 0,
        failed: 0,
        retried: 0,
      });
      expect(api.calls.sendMessage).toHaveLength(0);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('dedupes receipt vs sync race in both orders', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-race'));
      // 顺序 1：同步事件先到，发送回执不再重复发送。
      const first = store.sendTextMessage('conv-race', { text: 'race-1' });
      const serverFirst = serverMessage('conv-race', 11, {
        id: 'srv-race-1',
        senderUserId: 'user-me',
        text: 'race-1',
        clientMessageId: first.clientMessageId,
        createdAt: new Date(clock.now()).toISOString(),
      });
      store.transaction(() => {
        store.applyEvent(
          serverEvent(1, 'message.created', {
            conversationId: 'conv-race',
            messageId: 'srv-race-1',
            payload: {
              conversationId: 'conv-race',
              conversation: {
                id: 'conv-race',
                type: 'direct',
                title: 'x',
                status: 'active',
                lastSeq: 11,
              },
              message: serverFirst,
            },
          }),
        );
      });
      expect(store.getOutbox()).toHaveLength(0);
      expect(store.getMessageByLocalId(first.localId)?.status).toBe('sent');
      expect(store.getMessageByMessageId('srv-race-1')?.localId).toBe(first.localId);
      api.sendMessageImpl = async () => {
        throw new Error('should not send after sync event merged receipt');
      };
      expect(await store.flushOutbox(api, { force: true })).toEqual({
        sent: 0,
        failed: 0,
        retried: 0,
      });
      expect(api.calls.sendMessage).toHaveLength(0);

      // 顺序 2：发送回执先到，随后重复同步事件到达仍只有一行。
      const second = store.sendTextMessage('conv-race', { text: 'race-2' });
      const serverSecond = serverMessage('conv-race', 12, {
        id: 'srv-race-2',
        senderUserId: 'user-me',
        text: 'race-2',
        clientMessageId: second.clientMessageId,
        createdAt: new Date(clock.now()).toISOString(),
      });
      api.sendMessageImpl = async () => serverSecond;
      await store.flushOutbox(api);
      expect(store.getMessageByMessageId('srv-race-2')?.localId).toBe(second.localId);
      store.applyServerMessage(serverSecond);
      const all = store.listMessages('conv-race').items;
      expect(all.filter((m) => m.messageId === 'srv-race-2')).toHaveLength(1);
      expect(all).toHaveLength(2);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('marks 4xx business errors as failed, removes outbox, and allows manual retry', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-fail'));
      const local = store.sendTextMessage('conv-fail', { text: 'blocked text' });
      api.sendMessageImpl = async () => {
        throw Object.assign(new Error('blocked'), { status: 400, code: 'MESSAGE_BLOCKED' });
      };
      expect(await store.flushOutbox(api)).toEqual({ sent: 0, failed: 1, retried: 0 });
      const message = store.getMessageByLocalId(local.localId)!;
      expect(message.status).toBe('failed');
      expect(message.errorCode).toBe('MESSAGE_BLOCKED');
      expect(store.getOutbox()).toHaveLength(0);

      expect(store.retryFailedMessage(local.localId)).toBe(true);
      expect(store.getMessageByLocalId(local.localId)?.status).toBe('pending');
      expect(store.getOutbox()).toHaveLength(1);
      api.sendMessageImpl = async (_convId, body) =>
        serverMessage('conv-fail', 1, {
          id: 'srv-retry-1',
          senderUserId: 'user-me',
          text: body.text ?? '',
          clientMessageId: body.clientMessageId,
        });
      expect(await store.flushOutbox(api)).toEqual({ sent: 1, failed: 0, retried: 0 });
      expect(store.getMessageByLocalId(local.localId)?.status).toBe('sent');
    } finally {
      store.close();
      cleanup();
    }
  });

  it('honours Retry-After on 429 retriable failures', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-rl'));
      store.sendTextMessage('conv-rl', { text: 'rate limited' });
      api.sendMessageImpl = async () => {
        throw Object.assign(new Error('rate limited'), {
          status: 429,
          code: 'IM_RATE_LIMITED',
          details: { retryAfterSec: 5 },
        });
      };
      expect(await store.flushOutbox(api)).toEqual({ sent: 0, failed: 0, retried: 1 });
      expect(store.getOutbox()[0]!.nextAttemptAt).toBe(clock.now() + 5000);
      clock.advance(4999);
      expect(await store.flushOutbox(api)).toEqual({ sent: 0, failed: 0, retried: 0 });
    } finally {
      store.close();
      cleanup();
    }
  });

  it('uploads attachment before sending message and migrates local attachment to server id', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-img'));
      const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const { message, attachment } = store.sendAttachmentMessage('conv-img', {
        fileName: 'photo.jpg',
        messageType: 'image',
        caption: '看图',
        bytes,
      });
      expect(attachment.localStatus).toBe('ready');
      expect(attachment.remoteStatus).toBe('none');
      const oldPath = path.join(store.paths.accountDir, attachment.localRelPath!);
      expect(existsSync(oldPath)).toBe(true);

      api.uploadImpl = async (_convId, file) => {
        expect(file.fileName).toBe('photo.jpg');
        expect(Buffer.from(file.bytes).equals(Buffer.from(bytes))).toBe(true);
        return {
          id: 'srv-att-1',
          fileName: 'photo.jpg',
          mime: 'image/jpeg',
          sizeBytes: bytes.byteLength,
          width: 10,
          height: 20,
          sha256: sha256(bytes),
        };
      };
      api.sendMessageImpl = async (_convId, body) => {
        expect(body.messageType).toBe('image');
        expect(body.attachmentId).toBe('srv-att-1');
        expect(body.text).toBe('看图');
        return serverMessage('conv-img', 3, {
          id: 'srv-img-msg',
          senderUserId: 'user-me',
          messageType: 'image',
          text: '看图',
          clientMessageId: body.clientMessageId,
          attachment: {
            id: 'srv-att-1',
            fileName: 'photo.jpg',
            mime: 'image/jpeg',
            sizeBytes: bytes.byteLength,
            sha256: sha256(bytes),
          },
          createdAt: new Date(clock.now()).toISOString(),
        });
      };
      expect(await store.flushOutbox(api)).toEqual({ sent: 1, failed: 0, retried: 0 });
      expect(api.calls.upload).toHaveLength(1);
      expect(store.getAttachment(attachment.attachmentId)).toBeNull();
      const migrated = store.getAttachment('srv-att-1')!;
      expect(migrated.remoteStatus).toBe('uploaded');
      expect(migrated.localStatus).toBe('ready');
      expect(migrated.localRelPath).toContain('srv-att-1');
      const newPath = path.join(store.paths.accountDir, migrated.localRelPath!);
      expect(existsSync(newPath)).toBe(true);
      expect(existsSync(oldPath)).toBe(false);
      const sent = store.getMessageByLocalId(message.localId)!;
      expect(sent.status).toBe('sent');
      expect(sent.attachmentId).toBe('srv-att-1');
      expect(sent.attachment?.fileName).toBe('photo.jpg');
    } finally {
      store.close();
      cleanup();
    }
  });
});

describe('pending actions / read position', () => {
  it('marks read locally, retries API failures, and clears after conversation.read event syncs', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-read', { lastSeq: 10, lastReadSeq: 2, unreadCount: 8 }),
      );
      expect(store.markReadLocal('conv-read', 5)).toBe(5);
      const conv = store.getConversation('conv-read')!;
      expect(conv.lastReadSeq).toBe(5);
      expect(conv.unreadCount).toBe(5);
      expect(store.getPendingActions()).toHaveLength(1);
      expect(JSON.parse(store.getPendingActions()[0]!.payloadJson)).toEqual({ seq: 5 });

      api.markReadImpl = async () => {
        throw new Error('offline');
      };
      expect(await store.processPendingActions(api)).toEqual({ done: 0, retried: 1, dropped: 0 });
      const pending = store.getPendingActions()[0]!;
      expect(pending.attemptCount).toBe(1);
      expect(pending.nextAttemptAt).toBe(clock.now() + 1000);

      clock.advance(1000);
      api.markReadImpl = async () => undefined;
      expect(await store.processPendingActions(api)).toEqual({ done: 1, retried: 0, dropped: 0 });
      expect(store.getPendingActions()).toHaveLength(0);
      expect(api.calls.markRead.length).toBe(2);
      expect(api.calls.markRead[1]).toEqual({ conversationId: 'conv-read', seq: 5 });

      // 另一台设备已读到 8：事件同步并清掉 <=8 的未发 read 动作。
      store.markReadLocal('conv-read', 9);
      expect(store.getPendingActions()).toHaveLength(1);
      store.transaction(() => {
        store.applyEvent(
          serverEvent(20, 'conversation.read', {
            conversationId: 'conv-read',
            payload: { conversationId: 'conv-read', lastReadSeq: 8 },
          }),
        );
      });
      const synced = store.getConversation('conv-read')!;
      expect(synced.lastReadSeq).toBe(9); // 本地 9 更大，单调不回退
      // 事件 lastReadSeq=8 未覆盖本地 pending 的 seq=9，保留待发动作。
      expect(store.getPendingActions()).toHaveLength(1);

      store.markReadLocal('conv-read', 10);
      store.transaction(() => {
        store.applyEvent(
          serverEvent(21, 'conversation.read', {
            conversationId: 'conv-read',
            payload: { conversationId: 'conv-read', lastReadSeq: 10 },
          }),
        );
      });
      expect(store.getConversation('conv-read')!.unreadCount).toBe(0);
      expect(store.getPendingActions()).toHaveLength(0);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('retries recall and report actions through pending_actions', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-act'));
      store.applyServerMessage(
        serverMessage('conv-act', 1, { id: 'm-act', senderUserId: 'user-me', text: 'secret' }),
      );
      store.queuePendingAction('recall', 'conv-act', { messageId: 'm-act' });
      const reportId = store.queuePendingAction('report', null, {
        messageId: 'm-act',
        category: 'spam',
        description: '广告',
      });
      expect(reportId).toContain('report:');
      api.recallImpl = async () => undefined;
      api.reportImpl = async () => ({ id: 'r1', status: 'pending' });
      const result = await store.processPendingActions(api);
      expect(result).toEqual({ done: 2, retried: 0, dropped: 0 });
      expect(store.getMessageByMessageId('m-act')?.body).toBe('');
      expect(store.getMessageByMessageId('m-act')?.recalledAt).not.toBeNull();
      expect(api.calls.report).toEqual([
        { messageId: 'm-act', category: 'spam', description: '广告' },
      ]);
      expect(store.getPendingActions()).toHaveLength(0);
    } finally {
      store.close();
      cleanup();
    }
  });
});

describe('incremental sync / resync', () => {
  it('initial sync (no cursor) fetches cursor then rebuilds conversations and latest messages', async () => {
    const { store, api, cleanup } = await setup();
    try {
      api.syncCursor = 40;
      api.conversations = [serverConversation('conv-init', { lastSeq: 2, title: '初始化会话' })];
      api.messagesByConversation.set('conv-init', [
        serverMessage('conv-init', 1, { id: 'm1', text: '早上好' }),
        serverMessage('conv-init', 2, { id: 'm2', text: '在吗' }),
      ]);
      const result = await store.syncOnce(api);
      expect(result.resynced).toBe(true);
      expect(store.getAccountCursor()).toBe(40);
      expect(store.getConversation('conv-init')?.title).toBe('初始化会话');
      expect(store.listMessages('conv-init').items.map((m) => m.messageId)).toEqual(['m1', 'm2']);
      expect(api.calls.sync[0]?.cursor).toBeUndefined(); // no cursor first call
      expect(api.calls.listConversations.length).toBeGreaterThanOrEqual(1);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('applies all event types incrementally, keeps unknown events advancing cursor, clears recalled body', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-ev', {
          title: '旧标题',
          lastSeq: 3,
          members: [
            {
              userId: 'user-me',
              displayName: '我',
              avatarUrl: null,
              role: 'member',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
            },
            {
              userId: 'user-other',
              displayName: '对方',
              avatarUrl: null,
              role: 'member',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
            },
          ],
        }),
      );
      store.applyServerMessage(
        serverMessage('conv-ev', 3, { id: 'm-ev-1', text: '要被撤回的内容' }),
      );
      store.setAccountCursor(10);
      api.syncCursor = 16;
      api.events = [
        serverEvent(11, 'message.created', {
          conversationId: 'conv-ev',
          messageId: 'm-ev-2',
          payload: {
            conversationId: 'conv-ev',
            conversation: {
              id: 'conv-ev',
              type: 'direct',
              title: '新标题',
              status: 'active',
              lastSeq: 4,
              lastMessageAt: '2026-12-29T00:01:00.000Z',
              lastMessageId: 'm-ev-2',
            },
            message: serverMessage('conv-ev', 4, {
              id: 'm-ev-2',
              text: '新消息',
              attachment: serverAttachment(
                'att-ev',
                new Uint8Array([1, 2, 3]),
                'doc.pdf',
                'application/pdf',
              ),
            }),
          },
        }),
        serverEvent(12, 'message.recalled', {
          conversationId: 'conv-ev',
          messageId: 'm-ev-1',
          payload: {
            conversationId: 'conv-ev',
            messageId: 'm-ev-1',
            reason: 'user',
            message: serverMessage('conv-ev', 3, {
              id: 'm-ev-1',
              text: '',
              recalledAt: '2026-12-29T00:02:00.000Z',
            }),
          },
        }),
        serverEvent(13, 'conversation.updated', {
          conversationId: 'conv-ev',
          payload: {
            conversationId: 'conv-ev',
            conversation: {
              id: 'conv-ev',
              type: 'group',
              title: '改名后的群',
              status: 'active',
              lastSeq: 4,
            },
          },
        }),
        serverEvent(14, 'conversation.member_changed', {
          conversationId: 'conv-ev',
          payload: { conversationId: 'conv-ev', userId: 'user-other', change: 'removed' },
        }),
        serverEvent(15, 'conversation.read', {
          conversationId: 'conv-ev',
          payload: { conversationId: 'conv-ev', lastReadSeq: 4 },
        }),
        serverEvent(16, 'future.event.type', { payload: { whatever: true } }),
      ];
      const result = await store.syncOnce(api);
      expect(result.appliedEvents).toBe(6);
      expect(store.getAccountCursor()).toBe(16);
      expect(store.getConversation('conv-ev')?.title).toBe('改名后的群');
      expect(store.getConversation('conv-ev')?.lastReadSeq).toBe(4);
      expect(store.getConversation('conv-ev')?.unreadCount).toBe(0);
      const newMsg = store.getMessageByMessageId('m-ev-2')!;
      expect(newMsg.seq).toBe(4);
      expect(newMsg.attachmentId).toBe('att-ev');
      expect(store.getAttachment('att-ev')?.localStatus).toBe('none');
      const recalled = store.getMessageByMessageId('m-ev-1')!;
      expect(recalled.body).toBe('');
      expect(recalled.recalledAt).not.toBeNull();
      expect(store.getMembers('conv-ev').find((m) => m.userId === 'user-other')?.status).toBe(
        'removed',
      );
    } finally {
      store.close();
      cleanup();
    }
  });

  it('resyncRequired clears server cache, preserves pending/outbox, and rebuilds from conversations+messages', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-rs', { lastSeq: 100 }));
      store.setAccountCursor(1);
      store.applyServerMessage(serverMessage('conv-rs', 1, { id: 'old-server-1', text: '旧消息' }));
      const pending = store.sendTextMessage('conv-rs', { text: '本地待发' });

      let calls = 0;
      api.syncImpl = async (query) => {
        if (query?.cursor === undefined) {
          return { events: [], cursor: 60, hasMore: false, resyncRequired: false };
        }
        calls += 1;
        if (calls === 1) {
          return { events: [], cursor: 60, hasMore: false, resyncRequired: true };
        }
        return { events: [], cursor: 60, hasMore: false, resyncRequired: false };
      };
      api.conversations = [serverConversation('conv-rs', { lastSeq: 120, title: '重建后' })];
      api.messagesByConversation.set('conv-rs', [
        serverMessage('conv-rs', 119, { id: 'new-119', text: '最新-2' }),
        serverMessage('conv-rs', 120, { id: 'new-120', text: '最新-1' }),
      ]);
      const result = await store.syncOnce(api);
      expect(result.resynced).toBe(true);
      expect(store.getAccountCursor()).toBe(60);
      expect(store.getConversation('conv-rs')?.title).toBe('重建后');
      expect(store.getMessageByMessageId('old-server-1')).toBeNull();
      const items = store.listMessages('conv-rs').items;
      expect(items.map((m) => m.messageId).filter((id) => id !== null)).toEqual([
        'new-119',
        'new-120',
      ]);
      expect(items.some((m) => m.localId === pending.localId)).toBe(true);
      expect(store.getOutbox()).toHaveLength(1);

      // 重建后本地待发依然可以发送。
      api.sendMessageImpl = async (_convId, body) =>
        serverMessage('conv-rs', 121, {
          id: 'srv-after-resync',
          senderUserId: 'user-me',
          text: body.text ?? '',
          clientMessageId: body.clientMessageId,
          createdAt: new Date(clock.now()).toISOString(),
        });
      expect(await store.flushOutbox(api)).toEqual({ sent: 1, failed: 0, retried: 0 });
    } finally {
      store.close();
      cleanup();
    }
  });

  it('fills conversation gaps with afterSeq and loads older pages with beforeSeq', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-gap', { lastSeq: 20 }));
      store.applyServerMessage(serverMessage('conv-gap', 19, { id: 'm-19', text: '19' }));
      store.applyServerMessage(serverMessage('conv-gap', 20, { id: 'm-20', text: '20' }));
      api.messagesByConversation.set('conv-gap', [
        serverMessage('conv-gap', 4, { id: 'm-4', text: '4' }),
        serverMessage('conv-gap', 5, { id: 'm-5', text: '5' }),
        serverMessage('conv-gap', 19, { id: 'm-19', text: '19' }),
        serverMessage('conv-gap', 20, { id: 'm-20', text: '20' }),
        serverMessage('conv-gap', 21, { id: 'm-21', text: '21' }),
      ]);
      // 现在本地最大 20，服务端应有 21：afterSeq=20 补拉。
      api.listMessagesImpl = async (convId, query) => {
        const items = api.messagesByConversation.get(convId) ?? [];
        if (query?.afterSeq !== undefined) {
          const after = items.filter((m) => m.seq > query.afterSeq!).sort((a, b) => a.seq - b.seq);
          return { items: after, hasMore: false };
        }
        if (query?.beforeSeq !== undefined) {
          const before = items
            .filter((m) => m.seq < query.beforeSeq!)
            .sort((a, b) => a.seq - b.seq);
          return {
            items: before.slice(-(query.limit ?? 50)),
            hasMore: before.length > (query.limit ?? 50),
          };
        }
        return { items: items.slice().sort((a, b) => a.seq - b.seq), hasMore: false };
      };
      const gap = await store.fillConversationGap(api, 'conv-gap', { limit: 10 });
      expect(gap.fetched).toBe(1);
      expect(store.getMessageByMessageId('m-21')).not.toBeNull();
      expect(api.calls.listMessages[0]!.query).toEqual({ afterSeq: 20, limit: 10 });

      const older = await store.loadOlderMessages(api, 'conv-gap', { limit: 2 });
      expect(older.items.map((m) => m.seq)).toEqual([4, 5]);
      expect(api.calls.listMessages.some((call) => call.query?.beforeSeq === 19)).toBe(true);
    } finally {
      store.close();
      cleanup();
    }
  });
});

describe('review round 1 fixes (rebuild cursor / recalled snapshot / member_changed)', () => {
  it('keeps cursor unset and pending_rebuild when initial rebuild fails, then rebuilds next sync', async () => {
    const { store, api, cleanup } = await setup();
    try {
      api.syncCursor = 40;
      api.conversations = [serverConversation('conv-rb', { lastSeq: 1 })];
      api.messagesByConversation.set('conv-rb', [
        serverMessage('conv-rb', 1, { id: 'm-rb1', text: '重建消息' }),
      ]);
      api.listConversationsImpl = async () => {
        throw new Error('network down');
      };
      await expect(store.syncOnce(api)).rejects.toThrow();
      // 重建失败：游标不得提前推进（否则下次不再全量重建）。
      expect(store.getAccountCursor()).toBeNull();
      expect(store.getConversation('conv-rb')).toBeNull();
      delete api.listConversationsImpl;
      const res = await store.syncOnce(api);
      expect(res.resynced).toBe(true);
      expect(store.getAccountCursor()).toBe(40);
      expect(store.getConversation('conv-rb')).not.toBeNull();
      expect(store.listMessages('conv-rb').items).toHaveLength(1);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('resyncRequired refetches current server cursor after rebuild (does not reuse preserved cursor)', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-cur', { lastSeq: 999 }));
      store.setAccountCursor(999);
      api.syncImpl = async (query) => {
        if (query?.cursor === undefined) {
          return { events: [], cursor: 10, hasMore: false, resyncRequired: false };
        }
        if (query.cursor === 999) {
          // 服务端对 cursor > current 原样返回客户端游标 999 并要求 resync。
          return { events: [], cursor: 999, hasMore: false, resyncRequired: true };
        }
        return { events: [], cursor: 10, hasMore: false, resyncRequired: false };
      };
      api.conversations = [serverConversation('conv-cur', { lastSeq: 10, title: '重建' })];
      const result = await store.syncOnce(api);
      expect(result.resynced).toBe(true);
      expect(store.getAccountCursor()).toBe(10);
      expect(store.getConversation('conv-cur')?.title).toBe('重建');
      expect(api.calls.sync.map((call) => call?.cursor)).toEqual([999, undefined, 10]);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('resyncRequired rebuild failure keeps old cursor and forces rebuild on next sync', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-rf', { lastSeq: 10 }));
      store.setAccountCursor(5);
      store.applyServerMessage(serverMessage('conv-rf', 10, { id: 'old-msg', text: '旧缓存' }));
      let calls = 0;
      api.syncImpl = async (query) => {
        if (query?.cursor === undefined) {
          return { events: [], cursor: 50, hasMore: false, resyncRequired: false };
        }
        calls += 1;
        if (calls === 1) return { events: [], cursor: 50, hasMore: false, resyncRequired: true };
        return { events: [], cursor: 50, hasMore: false, resyncRequired: false };
      };
      api.conversations = [serverConversation('conv-rf', { lastSeq: 50 })];
      api.messagesByConversation.set('conv-rf', [
        serverMessage('conv-rf', 50, { id: 'new-msg', text: '新缓存' }),
      ]);
      api.listConversationsImpl = async () => {
        throw new Error('network down');
      };
      await expect(store.syncOnce(api)).rejects.toThrow();
      // 缓存已清但游标保持旧值（不能提前写到 50），pending_rebuild 保留待下次强制重建。
      expect(store.getAccountCursor()).toBe(5);
      expect(store.getMessageByMessageId('new-msg')).toBeNull();
      delete api.listConversationsImpl;
      const res = await store.syncOnce(api);
      expect(res.resynced).toBe(true);
      expect(store.getAccountCursor()).toBe(50);
      expect(store.getMessageByMessageId('new-msg')).not.toBeNull();
    } finally {
      store.close();
      cleanup();
    }
  });

  it('message.recalled without recalledAt falls back to event time and clears attachment', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-rc', { lastSeq: 1 }));
      store.applyServerMessage(
        serverMessage('conv-rc', 1, {
          id: 'm-rc-1',
          senderUserId: 'user-me',
          text: '图注',
          messageType: 'image',
          attachment: serverAttachment('att-rc-1', new Uint8Array([1, 2, 3]), 'a.png', 'image/png'),
          createdAt: new Date(clock.now()).toISOString(),
        }),
      );
      expect(store.getMessageByMessageId('m-rc-1')?.attachmentId).toBe('att-rc-1');
      store.setAccountCursor(0);
      api.syncCursor = 1;
      api.events = [
        serverEvent(1, 'message.recalled', {
          conversationId: 'conv-rc',
          messageId: 'm-rc-1',
          createdAt: '2026-12-29T00:05:00.000Z',
          payload: {
            conversationId: 'conv-rc',
            messageId: 'm-rc-1',
            reason: 'admin',
            message: serverMessage('conv-rc', 1, {
              id: 'm-rc-1',
              senderUserId: 'user-me',
              text: '',
              recalledAt: null,
              messageType: 'image',
              attachment: serverAttachment(
                'att-rc-1',
                new Uint8Array([1, 2, 3]),
                'a.png',
                'image/png',
              ),
            }),
          },
        }),
      ];
      await store.syncOnce(api);
      const recalled = store.getMessageByMessageId('m-rc-1')!;
      expect(recalled.body).toBe('');
      expect(recalled.recalledAt).toBe(Date.parse('2026-12-29T00:05:00.000Z'));
      expect(recalled.attachmentId).toBeNull();
      expect(recalled.attachment).toBeNull();
    } finally {
      store.close();
      cleanup();
    }
  });

  it('message.recalled fallback without message snapshot clears attachment_id', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-rc2', { lastSeq: 1 }));
      store.applyServerMessage(
        serverMessage('conv-rc2', 1, {
          id: 'm-rc2',
          senderUserId: 'user-me',
          text: '图注',
          messageType: 'image',
          attachment: serverAttachment('att-rc2', new Uint8Array([1, 2, 3]), 'b.png', 'image/png'),
          createdAt: new Date(clock.now()).toISOString(),
        }),
      );
      expect(store.getMessageByMessageId('m-rc2')?.attachmentId).toBe('att-rc2');
      store.setAccountCursor(0);
      api.syncCursor = 1;
      api.events = [
        serverEvent(1, 'message.recalled', {
          conversationId: 'conv-rc2',
          messageId: 'm-rc2',
          createdAt: '2026-12-29T00:06:00.000Z',
          payload: { conversationId: 'conv-rc2', messageId: 'm-rc2', reason: 'admin' },
        }),
      ];
      await store.syncOnce(api);
      const recalled = store.getMessageByMessageId('m-rc2')!;
      expect(recalled.body).toBe('');
      expect(recalled.recalledAt).toBe(Date.parse('2026-12-29T00:06:00.000Z'));
      expect(recalled.attachmentId).toBeNull();
      expect(recalled.attachment).toBeNull();
    } finally {
      store.close();
      cleanup();
    }
  });

  it('hides conversation locally when current account is removed from group', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '测试群',
          lastSeq: 1,
          members: [
            {
              userId: 'user-me',
              displayName: '我',
              avatarUrl: null,
              role: 'owner',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
            },
            {
              userId: 'user-other',
              displayName: '群主',
              avatarUrl: null,
              role: 'member',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
            },
          ],
        }),
      );
      expect(store.getConversations().map((c) => c.conversationId)).toContain('conv-g');
      store.setAccountCursor(0);
      api.syncCursor = 1;
      api.events = [
        serverEvent(1, 'conversation.member_changed', {
          conversationId: 'conv-g',
          payload: { conversationId: 'conv-g', userId: 'user-me', change: 'removed' },
        }),
      ];
      await store.syncOnce(api);
      expect(store.getConversations().map((c) => c.conversationId)).not.toContain('conv-g');
      expect(store.getConversation('conv-g')?.status).toBe('removed');
      expect(store.getMembers('conv-g').find((m) => m.userId === 'user-me')?.status).toBe(
        'removed',
      );
    } finally {
      store.close();
      cleanup();
    }
  });
});
