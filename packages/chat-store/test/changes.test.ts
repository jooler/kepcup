import { describe, expect, it } from 'vitest';
import { ChatStore, MemoryChatKeyStore } from '../src/index.js';
import { FakeChatApi } from './fake-api.js';
import {
  FIXED_ISO,
  makeClock,
  makeRandomBytes,
  makeTempDir,
  serverConversation,
  serverEvent,
  serverMessage,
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
    randomBytes: makeRandomBytes(7),
  });
  await store.open();
  return { store, api: new FakeChatApi(), clock, cleanup: temp.cleanup };
}

describe('增量变更回执（WithChanges）', () => {
  it('flushOutboxWithChanges 返回本次变动的消息；旧 flushOutbox 形状不变', async () => {
    const { store, api, clock, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-1'));
      const pending = store.sendTextMessage('conv-1', { text: '你好' });

      api.sendMessageImpl = async (_convId, body) =>
        serverMessage('conv-1', 3, {
          id: 'srv-1',
          senderUserId: 'user-me',
          text: body.text ?? '',
          clientMessageId: body.clientMessageId,
          createdAt: new Date(clock.now()).toISOString(),
        });
      const changed = await store.flushOutboxWithChanges(api);
      expect(changed.sent).toBe(1);
      expect(changed.messages.map((message) => message.localId)).toEqual([pending.localId]);
      expect(changed.messages[0]?.status).toBe('sent');
      expect(changed.messages[0]?.messageId).toBe('srv-1');

      // 失败回执同样带回该条消息（状态 failed + 错误码）。
      const failedPending = store.sendTextMessage('conv-1', { text: '会失败' });
      api.sendMessageImpl = async () => {
        const error = new Error('bad request') as Error & { status?: number };
        error.status = 400;
        throw error;
      };
      const failed = await store.flushOutboxWithChanges(api);
      expect(failed.failed).toBe(1);
      expect(failed.messages.map((message) => message.localId)).toEqual([failedPending.localId]);
      expect(failed.messages[0]?.status).toBe('failed');
      expect(failed.messages[0]?.errorCode).not.toBeNull();

      // 旧入口返回形状不带 messages。
      expect(await store.flushOutbox(api)).toEqual({ sent: 0, failed: 0, retried: 0 });
    } finally {
      store.close();
      cleanup();
    }
  });

  it('syncOnceWithChanges 返回本次事件新增 / 撤回的消息；resynced 全量重建时为空数组', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-1', { lastSeq: 2 }));
      store.setAccountCursor(1);
      const incoming = serverMessage('conv-1', 2, {
        id: 'srv-2',
        senderUserId: 'user-other',
        text: '新消息',
        clientMessageId: 'c-srv-2',
        createdAt: FIXED_ISO,
      });
      api.events = [
        serverEvent(2, 'message.created', {
          conversationId: 'conv-1',
          messageId: 'srv-2',
          payload: {
            conversationId: 'conv-1',
            conversation: {
              id: 'conv-1',
              type: 'direct',
              status: 'active',
              lastSeq: 2,
            },
            message: incoming,
          },
        }),
        serverEvent(3, 'message.recalled', {
          conversationId: 'conv-1',
          messageId: 'srv-2',
          payload: { message: { ...incoming, recalledAt: FIXED_ISO } },
        }),
      ];

      const result = await store.syncOnceWithChanges(api);
      expect(result.appliedEvents).toBe(2);
      expect(result.resynced).toBe(false);
      expect(result.messages.map((message) => message.messageId)).toEqual(['srv-2']);
      expect(result.messages[0]?.recalledAt).not.toBeNull();
      expect(result.metadataChanged).toBe(false);

      // 旧 syncOnce 返回形状不带 messages。
      api.syncCursor = 3;
      const plain = await store.syncOnce(api);
      expect('messages' in plain).toBe(false);
      expect(plain).toEqual({ appliedEvents: 0, resynced: false, cursor: 3 });

      // resyncRequired 全量重建：渲染层按整表重载，增量消息为空。
      const fresh = await setup();
      try {
        fresh.store.upsertConversation(serverConversation('conv-rs', { lastSeq: 1 }));
        fresh.store.setAccountCursor(1);
        fresh.api.resyncRequired = true;
        fresh.api.syncCursor = 5;
        fresh.api.conversations = [serverConversation('conv-rs', { lastSeq: 1 })];
        fresh.api.messagesByConversation.set('conv-rs', [
          serverMessage('conv-rs', 1, { id: 'srv-rs', senderUserId: 'user-other', text: '重建' }),
        ]);
        const resynced = await fresh.store.syncOnceWithChanges(fresh.api);
        expect(resynced.resynced).toBe(true);
        expect(resynced.messages).toEqual([]);
        expect(resynced.metadataChanged).toBe(true);
      } finally {
        fresh.store.close();
        fresh.cleanup();
      }
    } finally {
      store.close();
      cleanup();
    }
  });

  it('processPendingActionsWithChanges 撤回动作返回已撤回消息（body 清空、recalledAt 置位）', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-act'));
      store.applyServerMessage(
        serverMessage('conv-act', 1, { id: 'm-act', senderUserId: 'user-me', text: 'secret' }),
      );
      store.queuePendingAction('recall', 'conv-act', { messageId: 'm-act' });
      api.recallImpl = async () => undefined;

      const result = await store.processPendingActionsWithChanges(api);
      expect(result.done).toBe(1);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0]?.messageId).toBe('m-act');
      expect(result.messages[0]?.body).toBe('');
      expect(result.messages[0]?.recalledAt).not.toBeNull();

      // 旧入口返回形状不带 messages。
      expect(await store.processPendingActions(api)).toEqual({
        done: 0,
        retried: 0,
        dropped: 0,
      });
    } finally {
      store.close();
      cleanup();
    }
  });

  it('syncOnceWithChanges 仅在事件影响会话元数据时置 metadataChanged', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-1', { lastSeq: 2 }));
      store.setAccountCursor(1);

      // conversation.read 事件（其它终端已读）：不影响消息列表，只改会话未读。
      api.events = [
        serverEvent(2, 'conversation.read', {
          conversationId: 'conv-1',
          payload: { conversationId: 'conv-1', lastReadSeq: 2 },
        }),
      ];
      api.syncCursor = 2;
      const readResult = await store.syncOnceWithChanges(api);
      expect(readResult.messages).toEqual([]);
      expect(readResult.metadataChanged).toBe(true);

      // 纯消息事件：metadataChanged 为 false。
      const incoming = serverMessage('conv-1', 3, {
        id: 'srv-3',
        senderUserId: 'user-other',
        text: '普通消息',
        clientMessageId: 'c-srv-3',
        createdAt: FIXED_ISO,
      });
      api.events = [
        serverEvent(3, 'message.created', {
          conversationId: 'conv-1',
          messageId: 'srv-3',
          payload: {
            conversationId: 'conv-1',
            conversation: {
              id: 'conv-1',
              type: 'direct',
              status: 'active',
              lastSeq: 3,
            },
            message: incoming,
          },
        }),
      ];
      api.syncCursor = 3;
      const msgResult = await store.syncOnceWithChanges(api);
      expect(msgResult.messages.map((message) => message.messageId)).toEqual(['srv-3']);
      expect(msgResult.metadataChanged).toBe(false);

      // 未知会话的 message.created：会话是本次新建的，需要刷新会话列表。
      api.events = [
        serverEvent(4, 'message.created', {
          conversationId: 'conv-new',
          messageId: 'srv-4',
          payload: {
            conversationId: 'conv-new',
            conversation: {
              id: 'conv-new',
              type: 'direct',
              status: 'active',
              lastSeq: 1,
            },
            message: serverMessage('conv-new', 1, {
              id: 'srv-4',
              senderUserId: 'user-other',
              text: '新会话消息',
              createdAt: FIXED_ISO,
            }),
          },
        }),
      ];
      api.syncCursor = 4;
      const newConvResult = await store.syncOnceWithChanges(api);
      expect(newConvResult.metadataChanged).toBe(true);
    } finally {
      store.close();
      cleanup();
    }
  });

  it('message.created 的快照元数据变化置 metadataChanged，快照 lastMessage 进 messages 回执', async () => {
    const { store, api, cleanup } = await setup();
    try {
      store.upsertConversation(serverConversation('conv-1', { lastSeq: 2, title: '旧群名' }));
      store.setAccountCursor(1);

      // message.created 携带的会话快照改名（applyMessageToConversation 不覆盖 title，必须刷新会话列表）。
      api.events = [
        serverEvent(2, 'message.created', {
          conversationId: 'conv-1',
          messageId: 'srv-3',
          payload: {
            conversationId: 'conv-1',
            conversation: {
              id: 'conv-1',
              type: 'direct',
              status: 'active',
              title: '新群名',
              lastSeq: 3,
            },
            message: serverMessage('conv-1', 3, {
              id: 'srv-3',
              senderUserId: 'user-other',
              text: '改名后的消息',
              createdAt: FIXED_ISO,
            }),
          },
        }),
      ];
      api.syncCursor = 2;
      const renamed = await store.syncOnceWithChanges(api);
      expect(renamed.metadataChanged).toBe(true);
      expect(renamed.messages.map((message) => message.messageId)).toEqual(['srv-3']);
      expect(store.getConversation('conv-1')?.title).toBe('新群名');

      // 快照只带 lastMessage（无 payload.message）：入库消息同样进 messages 回执。
      api.events = [
        serverEvent(3, 'message.created', {
          conversationId: 'conv-1',
          messageId: 'srv-4',
          payload: {
            conversationId: 'conv-1',
            conversation: {
              id: 'conv-1',
              type: 'direct',
              status: 'active',
              lastSeq: 4,
              lastMessage: serverMessage('conv-1', 4, {
                id: 'srv-4',
                senderUserId: 'user-other',
                text: '快照预览消息',
                createdAt: FIXED_ISO,
              }),
            },
          },
        }),
      ];
      api.syncCursor = 3;
      const snapshotPreview = await store.syncOnceWithChanges(api);
      expect(snapshotPreview.metadataChanged).toBe(false);
      expect(snapshotPreview.messages.map((message) => message.messageId)).toEqual(['srv-4']);

      // 未知会话的 message.recalled：会建占位会话，同样需刷新会话列表。
      api.events = [
        serverEvent(4, 'message.recalled', {
          conversationId: 'conv-recall-new',
          messageId: 'm-recalled',
          payload: {
            message: serverMessage('conv-recall-new', 1, {
              id: 'm-recalled',
              senderUserId: 'user-other',
              text: '',
              recalledAt: FIXED_ISO,
              createdAt: FIXED_ISO,
            }),
          },
        }),
      ];
      api.syncCursor = 4;
      const recalledNew = await store.syncOnceWithChanges(api);
      expect(recalledNew.metadataChanged).toBe(true);
      expect(store.getConversation('conv-recall-new')).not.toBeNull();
      expect(recalledNew.messages.map((message) => message.messageId)).toEqual(['m-recalled']);
    } finally {
      store.close();
      cleanup();
    }
  });
});
