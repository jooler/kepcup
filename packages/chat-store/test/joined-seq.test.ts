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
  return {
    store,
    // Windows 上仍打开的 SQLite 文件会阻止删除临时目录（EPERM）：先关库再清理。
    cleanup: () => {
      store.close();
      temp.cleanup();
    },
  };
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
      // 即使服务端响应带回了入群前消息，写路径也会丢弃，读取路径同样按 joinedSeq 隐藏。
      expect(store.getMessageByMessageId('m-1')).toBeNull();
      expect(store.getMessageByMessageId('m-2')).toBeNull();
      expect(store.getMessageByMessageId('m-3')).toBeNull();
      expect(store.listMessages('conv-g').items.map((m) => m.seq)).toEqual([4, 5]);
    } finally {
      cleanup();
    }
  });

  it('pruneMessagesUpToSeq 裁剪后重算会话最新消息指针（剩余可见消息 / 无可见消息置空）', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-l', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(0)],
        }),
      );
      for (let seq = 1; seq <= 5; seq += 1) {
        store.applyServerMessage(
          serverMessage('conv-l', seq, {
            id: `m-${seq}`,
            createdAt: `2026-12-29T00:00:0${seq}.000Z`,
          }),
        );
      }
      expect(store.getConversation('conv-l')?.lastMessageId).toBe('m-5');
      const t5 = Date.parse('2026-12-29T00:00:05.000Z');
      expect(store.getConversation('conv-l')?.lastMessageAt).toBe(t5);

      // 提升 joinedSeq 与 lastSeq：仅裁 1..3，剩余可见消息里 5 仍是最新。
      store.upsertConversation(
        serverConversation('conv-l', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3)],
        }),
      );
      expect(store.pruneMessagesUpToSeq('conv-l', 3)).toEqual({
        removedMessages: 3,
        removedAttachments: 0,
      });
      expect(store.getConversation('conv-l')?.lastMessageId).toBe('m-5');
      expect(store.getConversation('conv-l')?.lastMessageAt).toBe(t5);

      // 提升到 5 后再裁：全部可见消息清空，最新消息指针置空。
      store.upsertConversation(
        serverConversation('conv-l', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(5)],
        }),
      );
      expect(store.pruneMessagesUpToSeq('conv-l', 5)).toEqual({
        removedMessages: 2,
        removedAttachments: 0,
      });
      expect(store.getConversation('conv-l')?.lastMessageId).toBeNull();
      expect(store.getConversation('conv-l')?.lastMessageAt).toBeNull();
      // 幂等：重复裁剪不再改动指针。
      expect(store.pruneMessagesUpToSeq('conv-l', 5)).toEqual({
        removedMessages: 0,
        removedAttachments: 0,
      });
      expect(store.getConversation('conv-l')?.lastMessageId).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('pruneMessagesUpToSeq 裁掉指向已删消息的旧最新指针后回落到剩余可见消息', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-s', {
          type: 'group',
          title: '群',
          lastSeq: 2,
          members: [selfMember(0)],
        }),
      );
      store.applyServerMessage(
        serverMessage('conv-s', 1, { id: 'm-1', createdAt: '2026-12-29T00:00:01.000Z' }),
      );
      store.applyServerMessage(
        serverMessage('conv-s', 2, { id: 'm-2', createdAt: '2026-12-29T00:00:02.000Z' }),
      );
      expect(store.getConversation('conv-s')?.lastMessageId).toBe('m-2');

      // joinedSeq 升到 2、lastSeq 升到 5；只有一条可见新消息 4 落库（旧指针仍指向 m-2）。
      store.upsertConversation(
        serverConversation('conv-s', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(2)],
        }),
      );
      store.applyServerMessage(
        serverMessage('conv-s', 4, { id: 'm-4', createdAt: '2026-12-29T00:00:04.000Z' }),
      );
      expect(store.getConversation('conv-s')?.lastMessageId).toBe('m-2');

      expect(store.pruneMessagesUpToSeq('conv-s', 2)).toEqual({
        removedMessages: 2,
        removedAttachments: 0,
      });
      expect(store.getConversation('conv-s')?.lastMessageId).toBe('m-4');
      expect(store.getConversation('conv-s')?.lastMessageAt).toBe(
        Date.parse('2026-12-29T00:00:04.000Z'),
      );
    } finally {
      cleanup();
    }
  });

  it('pruneMessagesUpToSeq 下界超过本人 joinedSeq 时夹到 joinedSeq，不删可见消息', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-c', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(2)],
        }),
      );
      store.applyServerMessage(serverMessage('conv-c', 3, { id: 'm-3' }));
      store.applyServerMessage(serverMessage('conv-c', 4, { id: 'm-4' }));
      // 误传入超大下界：夹到 joinedSeq=2，且本地没有 <= 2 的缓存，因此不删任何可见消息。
      expect(store.pruneMessagesUpToSeq('conv-c', 100)).toEqual({
        removedMessages: 0,
        removedAttachments: 0,
      });
      expect(store.listMessages('conv-c').items.map((m) => m.seq)).toEqual([3, 4]);
      expect(store.getMessageByMessageId('m-3')).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  it('写路径兜底丢弃 seq <= joinedSeq 的服务端消息（直接应用与重建缓存），本地待发保留', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-w', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3)],
        }),
      );
      store.applyServerMessage(serverMessage('conv-w', 2, { id: 'm-old' }));
      store.applyServerMessage(serverMessage('conv-w', 3, { id: 'm-boundary' }));
      store.applyServerMessage(serverMessage('conv-w', 4, { id: 'm-new' }));
      expect(store.getMessageByMessageId('m-old')).toBeNull();
      expect(store.getMessageByMessageId('m-boundary')).toBeNull();
      expect(store.getMessageByMessageId('m-new')).not.toBeNull();
      const pending = store.sendTextMessage('conv-w', { text: '待发' });
      expect(pending.seq).toBeNull();

      const api = new FakeChatApi();
      api.conversations = [
        serverConversation('conv-w', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3)],
        }),
      ];
      api.messagesByConversation.set('conv-w', [
        serverMessage('conv-w', 1, { id: 'm-1' }),
        serverMessage('conv-w', 2, { id: 'm-2' }),
        serverMessage('conv-w', 3, { id: 'm-3' }),
        serverMessage('conv-w', 4, { id: 'm-4' }),
        serverMessage('conv-w', 5, { id: 'm-5' }),
      ]);
      await store.rebuildCache(api, { clearServerCache: true });
      expect(store.getMessageByMessageId('m-1')).toBeNull();
      expect(store.getMessageByMessageId('m-2')).toBeNull();
      expect(store.getMessageByMessageId('m-3')).toBeNull();
      const visible = store.listMessages('conv-w').items;
      expect(visible.map((m) => m.seq)).toEqual([4, 5, null]);
      expect(visible[visible.length - 1]?.localId).toBe(pending.localId);
    } finally {
      cleanup();
    }
  });

  it('写路径对 seq 做运行时类型守卫：非有限数字不参与下界比较、不被静默丢弃', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-n', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3)],
        }),
      );
      const malformed = {
        ...serverMessage('conv-n', 4, { id: 'm-null-seq' }),
        seq: null as unknown as number,
      };
      store.applyServerMessage(malformed);
      // null <= 3 在 JS 里为 true：没有类型守卫时会被当成入群前消息静默丢弃。
      const stored = store.getMessageByMessageId('m-null-seq');
      expect(stored).not.toBeNull();
      expect(stored?.seq).toBeNull();
      // 合法的入群前消息仍按 joinedSeq 丢弃。
      store.applyServerMessage(serverMessage('conv-n', 2, { id: 'm-old' }));
      expect(store.getMessageByMessageId('m-old')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('upsertConversation 快照 lastMessage 被 joinedSeq 丢弃时不写悬空指针，按可见消息重算', async () => {
    const { store, cleanup } = await setup();
    try {
      const preJoinPreview = serverMessage('conv-pre', 2, {
        id: 'm-pre',
        createdAt: '2026-12-29T00:00:02.000Z',
      });
      const snapshot = (): ReturnType<typeof serverConversation> =>
        serverConversation('conv-pre', {
          type: 'group',
          title: '群',
          lastSeq: 5,
          members: [selfMember(3)],
          lastMessage: preJoinPreview,
          lastMessageAt: '2026-12-29T00:00:02.000Z',
        });
      // 本地无可见消息：入群前预览被丢弃，指针置空而不是指向未入库的消息。
      store.upsertConversation(snapshot());
      expect(store.getConversation('conv-pre')?.lastMessageId).toBeNull();
      expect(store.getConversation('conv-pre')?.lastMessageAt).toBeNull();
      expect(store.getMessageByMessageId('m-pre')).toBeNull();

      // 本地已有可见消息：丢弃入群前预览后指针回落到可见消息。
      store.applyServerMessage(
        serverMessage('conv-pre', 4, { id: 'm-4', createdAt: '2026-12-29T00:00:04.000Z' }),
      );
      store.upsertConversation(snapshot());
      expect(store.getConversation('conv-pre')?.lastMessageId).toBe('m-4');
      expect(store.getConversation('conv-pre')?.lastMessageAt).toBe(
        Date.parse('2026-12-29T00:00:04.000Z'),
      );
    } finally {
      cleanup();
    }
  });

  it('loadMessagesAround 按 seq 拉取前后窗口并遵守 joinedSeq 下界', async () => {
    const { store, cleanup } = await setup();
    try {
      const api = new FakeChatApi();
      api.messagesByConversation.set(
        'conv-a',
        Array.from({ length: 10 }, (_, index) =>
          serverMessage('conv-a', index + 1, { id: `m-${index + 1}` }),
        ),
      );
      store.upsertConversation(
        serverConversation('conv-a', {
          type: 'group',
          title: '群',
          lastSeq: 10,
          members: [selfMember(2)],
        }),
      );
      const page = await store.loadMessagesAround(api, 'conv-a', 6, { limit: 2 });
      expect(page.items.map((m) => m.seq)).toEqual([5, 6, 7, 8]);
      expect(api.calls.listMessages).toEqual([
        { conversationId: 'conv-a', query: { beforeSeq: 7, limit: 2 } },
        { conversationId: 'conv-a', query: { afterSeq: 6, limit: 2 } },
      ]);
      // 入群前目标：不请求服务端，直接返回空窗口。
      api.calls.listMessages.length = 0;
      expect(await store.loadMessagesAround(api, 'conv-a', 2, { limit: 2 })).toEqual({
        items: [],
        hasMore: false,
      });
      expect(api.calls.listMessages).toEqual([]);
      // 跨入群边界的拉取：seq <= joinedSeq 的响应消息不落库。
      await store.loadMessagesAround(api, 'conv-a', 3, { limit: 4 });
      expect(store.getMessageByMessageId('m-1')).toBeNull();
      expect(store.getMessageByMessageId('m-2')).toBeNull();
      expect(store.getMessageByMessageId('m-3')).not.toBeNull();
      await expect(store.loadMessagesAround(api, 'conv-a', 0)).rejects.toThrow('seq 必须是正数');
    } finally {
      cleanup();
    }
  });

  it('loadOlderMessages 显式 beforeSeq 返回更早一页并沿用服务端 hasMore，直到可见历史开头', async () => {
    const { store, cleanup } = await setup();
    try {
      const api = new FakeChatApi();
      api.messagesByConversation.set(
        'conv-older',
        Array.from({ length: 500 }, (_, index) =>
          serverMessage('conv-older', index + 1, { id: `m-${index + 1}` }),
        ),
      );
      store.upsertConversation(
        serverConversation('conv-older', {
          type: 'group',
          title: '大群',
          lastSeq: 500,
          members: [selfMember(0), { ...selfMember(0), userId: 'u-other' }],
        }),
      );
      // 仅缓存跳转窗口 271..330（游离态）。
      const around = await store.loadMessagesAround(api, 'conv-older', 300, { limit: 30 });
      expect(around.items.map((item) => item.seq)).toEqual(
        Array.from({ length: 60 }, (_, index) => 271 + index),
      );
      // 显式传 beforeSeq 必须返回刚拉入的前页 221..270，而不是本地最新 281..330。
      const older = await store.loadOlderMessages(api, 'conv-older', {
        beforeSeq: 271,
        limit: 50,
      });
      expect(older.items.map((item) => item.seq)).toEqual(
        Array.from({ length: 50 }, (_, index) => 221 + index),
      );
      expect(older.hasMore).toBe(true);
      expect(api.calls.listMessages.at(-1)?.query).toEqual({ beforeSeq: 271, limit: 50 });

      // 第二页起不回落：本地缓存仍只有刚拉入的一页，hasMore 不能只看本地行数。
      const olderAgain = await store.loadOlderMessages(api, 'conv-older', {
        beforeSeq: 221,
        limit: 50,
      });
      expect(olderAgain.items.map((item) => item.seq)).toEqual(
        Array.from({ length: 50 }, (_, index) => 171 + index),
      );
      expect(olderAgain.hasMore).toBe(true);

      // 到可见历史开头（seq=1）：服务端没有更早页，hasMore=false。
      const oldest = await store.loadOlderMessages(api, 'conv-older', {
        beforeSeq: 51,
        limit: 50,
      });
      expect(oldest.items.map((item) => item.seq)).toEqual(
        Array.from({ length: 50 }, (_, index) => 1 + index),
      );
      expect(oldest.hasMore).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('loadOlderMessages 合并服务端 hasMore 时按 joinedSeq 下界收口', async () => {
    const { store, cleanup } = await setup();
    try {
      const api = new FakeChatApi();
      api.messagesByConversation.set(
        'conv-join-older',
        Array.from({ length: 200 }, (_, index) =>
          serverMessage('conv-join-older', index + 1, { id: `m-${index + 1}` }),
        ),
      );
      store.upsertConversation(
        serverConversation('conv-join-older', {
          type: 'group',
          title: '大群',
          lastSeq: 200,
          members: [selfMember(100), { ...selfMember(100), userId: 'u-other' }],
        }),
      );
      // 服务端仍有更早的历史（seq <= joinedSeq），但可见下界 100 之后只剩 101 是最早可见消息。
      const older = await store.loadOlderMessages(api, 'conv-join-older', {
        beforeSeq: 121,
        limit: 20,
      });
      expect(older.items.map((item) => item.seq)).toEqual(
        Array.from({ length: 20 }, (_, index) => 101 + index),
      );
      expect(older.hasMore).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('loadMessagesAround 合并前后页决定 hasMore；跨区二次跳转无断层、不混入旧窗口行', async () => {
    const { store, cleanup } = await setup();
    try {
      const api = new FakeChatApi();
      api.messagesByConversation.set(
        'conv-around',
        Array.from({ length: 500 }, (_, index) =>
          serverMessage('conv-around', index + 1, { id: `m-${index + 1}` }),
        ),
      );
      store.upsertConversation(
        serverConversation('conv-around', {
          type: 'group',
          title: '大群',
          lastSeq: 500,
          members: [selfMember(0), { ...selfMember(0), userId: 'u-other' }],
        }),
      );
      const first = await store.loadMessagesAround(api, 'conv-around', 300, { limit: 30 });
      expect(first.items).toHaveLength(60);
      expect(first.items[0]?.seq).toBe(271);
      expect(first.items.at(-1)?.seq).toBe(330);
      expect(first.hasMore).toBe(true);

      const second = await store.loadMessagesAround(api, 'conv-around', 480, { limit: 30 });
      const secondSeqs = second.items.map((item) => item.seq);
      expect(secondSeqs).toEqual(Array.from({ length: 50 }, (_, index) => 451 + index));
      expect(secondSeqs).not.toContain(330);
      expect(second.hasMore).toBe(true);

      // 已经到可见历史开头：before 页未满，hasMore=false。
      const head = await store.loadMessagesAround(api, 'conv-around', 15, { limit: 30 });
      expect(head.items.map((item) => item.seq)).toEqual(
        Array.from({ length: 45 }, (_, index) => index + 1),
      );
      expect(head.hasMore).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('pruneMessagesUpToSeq 重算最新消息指针时纳入本地待发消息（按时间比较）', async () => {
    const { store, cleanup } = await setup();
    try {
      store.upsertConversation(
        serverConversation('conv-pending', {
          type: 'group',
          title: '群',
          lastSeq: 4,
          members: [selfMember(0), { ...selfMember(0), userId: 'u-other' }],
        }),
      );
      store.applyServerMessage(
        serverMessage('conv-pending', 3, {
          id: 'm-3',
          createdAt: '2026-12-28T23:59:00.000Z',
        }),
      );
      store.applyServerMessage(
        serverMessage('conv-pending', 1, {
          id: 'm-1',
          createdAt: '2026-12-28T23:59:01.000Z',
        }),
      );
      store.applyServerMessage(
        serverMessage('conv-pending', 2, {
          id: 'm-2',
          createdAt: '2026-12-28T23:59:02.000Z',
        }),
      );
      // 本地待发消息（seq=null）比最新服务端消息更晚：指针应落到待发消息（尚无服务端 id）。
      const pending = store.sendTextMessage('conv-pending', { text: '还在发送' });
      expect(pending.seq).toBeNull();
      expect(pending.createdAtClient).toBeGreaterThan(Date.parse('2026-12-28T23:59:02.000Z'));
      store.upsertConversation(
        serverConversation('conv-pending', {
          type: 'group',
          title: '群',
          lastSeq: 4,
          members: [selfMember(2), { ...selfMember(0), userId: 'u-other' }],
        }),
      );
      expect(store.pruneMessagesUpToSeq('conv-pending', 2).removedMessages).toBe(2);
      expect(store.getConversation('conv-pending')?.lastMessageId).toBeNull();
      expect(store.getConversation('conv-pending')?.lastMessageAt).toBe(pending.createdAtClient);

      // 出现更晚的服务端消息后重算：指针回到服务端消息。
      store.applyServerMessage(
        serverMessage('conv-pending', 4, {
          id: 'm-4',
          createdAt: '2026-12-29T01:00:00.000Z',
        }),
      );
      store.upsertConversation(
        serverConversation('conv-pending', {
          type: 'group',
          title: '群',
          lastSeq: 4,
          members: [selfMember(3), { ...selfMember(0), userId: 'u-other' }],
        }),
      );
      expect(store.pruneMessagesUpToSeq('conv-pending', 3).removedMessages).toBe(1);
      expect(store.getConversation('conv-pending')?.lastMessageId).toBe('m-4');
      expect(store.getConversation('conv-pending')?.lastMessageAt).toBe(
        Date.parse('2026-12-29T01:00:00.000Z'),
      );
    } finally {
      cleanup();
    }
  });
});
