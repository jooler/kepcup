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
  serverMessage,
} from './helpers.js';

async function setup(): Promise<{
  store: ChatStore;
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
  return { store, cleanup: temp.cleanup };
}

function selfMember(joinedSeq: number | null) {
  return {
    userId: 'user-me',
    displayName: '我',
    avatarUrl: null,
    role: 'owner',
    lastReadSeq: 0,
    joinedAt: FIXED_ISO,
    joinedSeq,
  };
}

describe('入群历史隔离（joined_seq）本地读取与裁剪', () => {
  it('成员快照未下发 joinedSeq 时保留上次已知入群水位', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3), { ...selfMember(3), userId: 'u-other' }],
        }),
      );
      store.applyServerMessage(serverMessage('conv-g', 2, { id: 'm-2' }));
      store.applyServerMessage(serverMessage('conv-g', 4, { id: 'm-4' }));
      // 后续快照的成员未带 joinedSeq（可选字段缺失）：不应把已存水位重置为 null。
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [
            {
              userId: 'user-me',
              displayName: '我',
              avatarUrl: null,
              role: 'owner',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
            },
            { ...selfMember(3), userId: 'u-other' },
          ],
        }),
      );
      expect(
        store.getMembers('conv-g').find((member) => member.userId === 'user-me')?.joinedSeq,
      ).toBe(3);
      expect(store.listMessages('conv-g').items.map((item) => item.seq)).toEqual([4]);
    } finally {
      cleanup();
    }
  });

  it('listMessages 三种分页都按当前账号 joinedSeq 加下界', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(0), { ...selfMember(0), userId: 'u-other' }],
        }),
      );
      for (let seq = 1; seq <= 5; seq += 1) {
        store.applyServerMessage(serverMessage('conv-g', seq, { id: `m-${seq}` }));
      }
      expect(store.listMessages('conv-g').items.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);

      // 本人 joinedSeq 提升到 3：读取路径只可见 seq > 3。
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3), { ...selfMember(0), userId: 'u-other' }],
        }),
      );
      expect(store.listMessages('conv-g').items.map((m) => m.seq)).toEqual([4, 5]);
      expect(store.listMessages('conv-g', { limit: 1 }).items.map((m) => m.seq)).toEqual([5]);
      expect(store.listMessages('conv-g', { beforeSeq: 5 }).items.map((m) => m.seq)).toEqual([4]);
      expect(store.listMessages('conv-g', { beforeSeq: 4 }).items).toEqual([]);
      expect(store.listMessages('conv-g', { afterSeq: 0 }).items.map((m) => m.seq)).toEqual([4, 5]);
      expect(store.listMessages('conv-g', { afterSeq: 4 }).items.map((m) => m.seq)).toEqual([5]);
    } finally {
      cleanup();
    }
  });

  it('pruneMessagesUpToSeq 删除入群前消息并清理不再被引用的附件行', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(0)],
        }),
      );
      const oldBytes = new Uint8Array([1, 2, 3]);
      const newBytes = new Uint8Array([4, 5, 6]);
      store.applyServerMessage(
        serverMessage('conv-g', 1, {
          id: 'm-1',
          messageType: 'image',
          attachment: serverAttachment('att-old', oldBytes),
        }),
      );
      for (let seq = 2; seq <= 3; seq += 1) {
        store.applyServerMessage(serverMessage('conv-g', seq, { id: `m-${seq}` }));
      }
      store.applyServerMessage(
        serverMessage('conv-g', 4, {
          id: 'm-4',
          messageType: 'image',
          attachment: serverAttachment('att-new', newBytes),
        }),
      );
      store.applyServerMessage(serverMessage('conv-g', 5, { id: 'm-5' }));
      // 待发消息（seq null）保留。
      const pending = store.sendTextMessage('conv-g', { text: '待发' });
      expect(pending.seq).toBeNull();

      // 提升 joinedSeq 后先裁剪：seq <= 3 删除，旧附件行清除，新附件保留。
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3)],
        }),
      );
      expect(store.pruneMessagesUpToSeq('conv-g', 3)).toEqual({
        removedMessages: 3,
        removedAttachments: 1,
      });
      expect(store.getAttachment('att-old')).toBeNull();
      expect(store.getAttachment('att-new')).not.toBeNull();
      const visible = store.listMessages('conv-g').items;
      expect(visible.map((m) => m.seq)).toEqual([4, 5, null]);
      expect(visible[visible.length - 1]?.localId).toBe(pending.localId);

      // 幂等：重复裁剪不删可见消息。
      expect(store.pruneMessagesUpToSeq('conv-g', 3)).toEqual({
        removedMessages: 0,
        removedAttachments: 0,
      });
      // 非法 / 非正下界为空操作。
      expect(store.pruneMessagesUpToSeq('conv-g', 0)).toEqual({
        removedMessages: 0,
        removedAttachments: 0,
      });
    } finally {
      cleanup();
    }
  });

  it('loadOlderMessages 不会把入群前消息返回给渲染层', async () => {
    const { store, cleanup } = await setup();
    try {
      const api = new FakeChatApi();
      api.messagesByConversation.set('conv-g', [
        serverMessage('conv-g', 1, { id: 'm-1' }),
        serverMessage('conv-g', 2, { id: 'm-2' }),
        serverMessage('conv-g', 3, { id: 'm-3' }),
        serverMessage('conv-g', 4, { id: 'm-4' }),
        serverMessage('conv-g', 5, { id: 'm-5' }),
      ]);
      store.upsertConversation(
        serverConversation('conv-g', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3)],
        }),
      );
      store.applyServerMessage(serverMessage('conv-g', 4, { id: 'm-4' }));
      store.applyServerMessage(serverMessage('conv-g', 5, { id: 'm-5' }));

      const older = await store.loadOlderMessages(api, 'conv-g', { limit: 2 });
      expect(older.items).toEqual([]);
      expect(older.hasMore).toBe(false);
      // 即使服务端响应带回了入群前消息，读取路径仍按 joinedSeq 隐藏。
      expect(store.listMessages('conv-g').items.map((m) => m.seq)).toEqual([4, 5]);
    } finally {
      cleanup();
    }
  });
});
