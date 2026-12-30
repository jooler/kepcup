import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ChatIpcHost,
  MemoryChatKeyStore,
  chatAccountPaths,
  type IpcRegistrar,
  type ServerConversationMember,
} from '../src/index.js';
import { FakeChatApi } from './fake-api.js';
import {
  FIXED_ISO,
  makeClock,
  makeRandomBytes,
  makeTempDir,
  serverConversation,
  serverMessage,
} from './helpers.js';

function setupHost(): {
  host: ChatIpcHost;
  api: FakeChatApi;
  keyStore: MemoryChatKeyStore;
  invoke: (channel: string, input?: unknown) => unknown;
  setCurrentAccount: (id: string | null) => void;
  dir: string;
  cleanup: () => void;
} {
  const temp = makeTempDir();
  const clock = makeClock();
  const api = new FakeChatApi();
  const keyStore = new MemoryChatKeyStore();
  let currentAccountId: string | null = null;
  const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
  const register: IpcRegistrar = (channel, handler) => {
    handlers.set(channel, handler);
  };
  const host = new ChatIpcHost({
    baseDir: () => temp.dir,
    keyStore,
    currentAccountId: () => currentAccountId,
    createApi: () => api,
    now: clock.now,
    randomBytes: makeRandomBytes(9),
  });
  host.registerIpc(register);
  const invoke = (channel: string, input?: unknown): unknown => {
    const handler = handlers.get(channel);
    if (handler === undefined) throw new Error(`missing channel ${channel}`);
    return handler(undefined, input);
  };
  return {
    host,
    api,
    keyStore,
    invoke,
    setCurrentAccount: (id) => {
      currentAccountId = id;
    },
    dir: temp.dir,
    cleanup: temp.cleanup,
  };
}

function parseIpcError(error: unknown): { code: string; message: string } {
  expect(error).toBeInstanceOf(Error);
  return JSON.parse((error as Error).message) as { code: string; message: string };
}

async function expectIpcCode(fn: () => unknown, code: string): Promise<void> {
  let caught: unknown = null;
  let failed = false;
  try {
    await Promise.resolve().then(fn);
  } catch (error) {
    caught = error;
    failed = true;
  }
  expect(failed).toBe(true);
  expect(parseIpcError(caught).code).toBe(code);
}

describe('ChatIpcHost (platform:chat:* IPC surface)', () => {
  it('opens account, syncs, sends, flushes, and returns serialized error codes', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-ipc');
      await expectIpcCode(() => invoke('platform:chat:flushOutbox'), 'CHAT_NOT_OPEN');
      await expectIpcCode(() => invoke('platform:chat:open', {}), 'CHAT_INVALID_INPUT');

      expect(await invoke('platform:chat:open', { accountId: 'u-ipc' })).toEqual({
        accountId: 'u-ipc',
      });

      api.syncCursor = 4;
      api.conversations = [serverConversation('conv-ipc', { lastSeq: 2, lastReadSeq: 0 })];
      api.messagesByConversation.set('conv-ipc', [
        serverMessage('conv-ipc', 1, { id: 'm-i1', text: '历史 1' }),
        serverMessage('conv-ipc', 2, { id: 'm-i2', text: '历史 2' }),
      ]);
      const syncResult = (await invoke('platform:chat:sync')) as {
        resynced: boolean;
        cursor: number;
      };
      expect(syncResult.resynced).toBe(true);
      expect(syncResult.cursor).toBe(4);

      const convList = (await invoke('platform:chat:getConversations')) as {
        conversations: Array<{ conversationId: string }>;
      };
      expect(convList.conversations.map((c) => c.conversationId)).toEqual(['conv-ipc']);
      const detail = (await invoke('platform:chat:getConversation', {
        conversationId: 'conv-ipc',
      })) as {
        conversation: { conversationId: string };
        members: unknown[];
      };
      expect(detail.conversation.conversationId).toBe('conv-ipc');

      const read = (await invoke('platform:chat:markRead', {
        conversationId: 'conv-ipc',
        seq: 2,
      })) as {
        lastReadSeq: number;
      };
      expect(read.lastReadSeq).toBe(2);
      expect(await invoke('platform:chat:flushPendingActions')).toEqual({
        done: 1,
        retried: 0,
        dropped: 0,
        messages: [],
      });

      const sent = (await invoke('platform:chat:sendText', {
        conversationId: 'conv-ipc',
        text: 'IPC 发送',
      })) as { message: { localId: string; status: string } };
      expect(sent.message.status).toBe('pending');
      api.sendMessageImpl = async (_convId, body) =>
        serverMessage('conv-ipc', 3, {
          id: 'm-i3',
          senderUserId: 'u-ipc',
          text: body.text ?? '',
          clientMessageId: body.clientMessageId,
          createdAt: FIXED_ISO,
        });
      const flushed = (await invoke('platform:chat:flushOutbox')) as {
        sent: number;
        failed: number;
        retried: number;
        messages: Array<{ messageId: string | null; status: string; body: string }>;
      };
      expect(flushed).toMatchObject({ sent: 1, failed: 0, retried: 0 });
      expect(flushed.messages.map((message) => [message.messageId, message.status])).toEqual([
        ['m-i3', 'sent'],
      ]);
      expect(flushed.messages[0]?.body).toBe('IPC 发送');
      const page = (await invoke('platform:chat:getMessages', {
        conversationId: 'conv-ipc',
      })) as {
        items: Array<{ messageId: string | null; body: string }>;
      };
      expect(page.items.map((m) => m.messageId)).toEqual(['m-i1', 'm-i2', 'm-i3']);

      const usage = (await invoke('platform:chat:usage')) as { messageCount: number };
      expect(usage.messageCount).toBe(3);
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('pruneMessages IPC：按 seq 下界清理并校验参数，getMessages 受 joinedSeq 下界约束', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-prune');
      await invoke('platform:chat:open', { accountId: 'u-prune' });
      api.syncCursor = 1;
      api.conversations = [serverConversation('conv-p', { type: 'group', lastSeq: 3 })];
      api.messagesByConversation.set('conv-p', [
        serverMessage('conv-p', 1, { id: 'm-p1' }),
        serverMessage('conv-p', 2, { id: 'm-p2' }),
        serverMessage('conv-p', 3, { id: 'm-p3' }),
      ]);
      await invoke('platform:chat:sync');
      api.getConversationImpl = async (conversationId) =>
        serverConversation(conversationId, {
          type: 'group',
          lastSeq: 3,
          members: [
            {
              userId: 'u-prune',
              displayName: '我',
              avatarUrl: null,
              role: 'owner',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
              joinedSeq: 2,
            },
          ],
        });
      await invoke('platform:chat:refreshConversation', { conversationId: 'conv-p' });

      const bounded = (await invoke('platform:chat:getMessages', {
        conversationId: 'conv-p',
      })) as { items: Array<{ seq: number | null }> };
      expect(bounded.items.map((item) => item.seq)).toEqual([3]);

      // maxSeq 超过本人 joinedSeq 时夹到 joinedSeq：只删 seq <= 2，可见的 seq 3 保留。
      expect(
        await invoke('platform:chat:pruneMessages', { conversationId: 'conv-p', maxSeq: 99 }),
      ).toEqual({ removedMessages: 2, removedAttachments: 0 });
      const afterPrune = (await invoke('platform:chat:getMessages', {
        conversationId: 'conv-p',
      })) as { items: Array<{ seq: number | null }> };
      expect(afterPrune.items.map((item) => item.seq)).toEqual([3]);
      expect(
        await invoke('platform:chat:pruneMessages', { conversationId: 'conv-p', maxSeq: 2 }),
      ).toEqual({ removedMessages: 0, removedAttachments: 0 });
      await expectIpcCode(
        () => invoke('platform:chat:pruneMessages', { conversationId: 'conv-p' }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:pruneMessages', { conversationId: 'conv-p', maxSeq: -1 }),
        'CHAT_INVALID_INPUT',
      );
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('logout retains local cache and key; clearLocalData deletes both', async () => {
    const { host, api, keyStore, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-retain');
      await invoke('platform:chat:open', { accountId: 'u-retain' });
      api.syncCursor = 1;
      api.conversations = [serverConversation('conv-r', { lastSeq: 1 })];
      api.messagesByConversation.set('conv-r', [
        serverMessage('conv-r', 1, { id: 'm-r1', text: '保留' }),
      ]);
      await invoke('platform:chat:sync');

      expect(await invoke('platform:chat:logout')).toEqual({ ok: true });
      expect(keyStore.hasKey('u-retain')).toBe(true);

      await invoke('platform:chat:open', { accountId: 'u-retain' });
      const before = (await invoke('platform:chat:getConversations')) as {
        conversations: Array<{ conversationId: string }>;
      };
      expect(before.conversations.map((c) => c.conversationId)).toEqual(['conv-r']);
      const page = (await invoke('platform:chat:getMessages', {
        conversationId: 'conv-r',
      })) as {
        items: Array<{ body: string }>;
      };
      expect(page.items[0]?.body).toBe('保留');

      expect(await invoke('platform:chat:clearLocalData', { accountId: 'u-retain' })).toEqual({
        ok: true,
      });
      expect(keyStore.hasKey('u-retain')).toBe(false);
      // 再打开会新建空库。
      await invoke('platform:chat:open', { accountId: 'u-retain' });
      const after = (await invoke('platform:chat:getConversations')) as {
        conversations: unknown[];
      };
      expect(after.conversations).toHaveLength(0);
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('createConversation / refreshConversation / attachment read via IPC', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-ipc-new');
      await invoke('platform:chat:open', { accountId: 'u-ipc-new' });
      api.createConversationImpl = async (body) => ({
        created: true,
        conversation: serverConversation('conv-new', {
          type: body.type,
          title: body.title ?? '',
          lastSeq: 0,
        }),
      });
      const created = (await invoke('platform:chat:createConversation', {
        type: 'group',
        title: '新群',
        memberUserIds: ['u-2'],
      })) as { created: boolean; conversation: { conversationId: string; title: string } };
      expect(created.created).toBe(true);
      expect(created.conversation.conversationId).toBe('conv-new');
      expect(created.conversation.title).toBe('新群');
      expect(api.calls.createConversation).toEqual([
        { type: 'group', title: '新群', memberUserIds: ['u-2'] },
      ]);

      api.getConversationImpl = async (conversationId) =>
        serverConversation(conversationId, {
          type: 'direct',
          title: '',
          members: [
            {
              userId: 'u-1',
              displayName: '甲',
              avatarUrl: null,
              role: 'member',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
            },
            {
              userId: 'u-2',
              displayName: '乙',
              avatarUrl: null,
              role: 'member',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
            },
          ],
        });
      const refreshed = (await invoke('platform:chat:refreshConversation', {
        conversationId: 'conv-new',
      })) as { members: Array<{ displayName: string }> };
      expect(refreshed.members.map((member) => member.displayName)).toEqual(['甲', '乙']);

      const sent = (await invoke('platform:chat:sendAttachment', {
        conversationId: 'conv-new',
        fileName: 'note.txt',
        messageType: 'file',
        bytesBase64: Buffer.from('hello attachment').toString('base64'),
      })) as { attachment: { attachmentId: string } };
      const attachmentId = sent.attachment.attachmentId;
      const got = (await invoke('platform:chat:getAttachment', { attachmentId })) as {
        attachment: { fileName: string; localStatus: string };
      };
      expect(got.attachment.fileName).toBe('note.txt');
      expect(got.attachment.localStatus).toBe('ready');
      const content = (await invoke('platform:chat:readAttachment', { attachmentId })) as {
        fileName: string;
        dataBase64: string;
      };
      expect(Buffer.from(content.dataBase64, 'base64').toString()).toBe('hello attachment');
      await expectIpcCode(
        () => invoke('platform:chat:readAttachment', { attachmentId: 'missing' }),
        'CHAT_ATTACHMENT_NOT_FOUND',
      );
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('searches users and manages group info / members / roles / leave via IPC', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-self');
      await invoke('platform:chat:open', { accountId: 'u-self' });

      // 1) 用户搜索与公开名片
      api.searchImUsersImpl = async (query) => ({
        items: [
          {
            userId: 'u-peer',
            displayName: `命中:${query.q}`,
            avatarUrl: null,
            phoneMasked: '+86 138****1234',
          },
        ],
        nextCursor: 'cursor-2',
      });
      const search = await invoke('platform:chat:searchImUsers', {
        q: '张三',
        limit: 10,
        cursor: 'c1',
      });
      expect(search).toEqual({
        items: [
          {
            userId: 'u-peer',
            displayName: '命中:张三',
            avatarUrl: null,
            phoneMasked: '+86 138****1234',
          },
        ],
        nextCursor: 'cursor-2',
      });
      expect(api.calls.searchImUsers).toEqual([{ q: '张三', limit: 10, cursor: 'c1' }]);
      await expectIpcCode(
        () => invoke('platform:chat:searchImUsers', { q: '' }),
        'CHAT_INVALID_INPUT',
      );
      // 服务端契约：q 2–32 个 Unicode 码点，limit 1–50；IPC 边界同步校验。
      await expectIpcCode(
        () => invoke('platform:chat:searchImUsers', { q: '张' }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImUsers', { q: 'a'.repeat(33) }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImUsers', { q: '张三', limit: 0 }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImUsers', { q: '张三', limit: 51 }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImUsers', { q: '张三', limit: 2.5 }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImUsers', { q: '   ' }),
        'CHAT_INVALID_INPUT',
      );
      expect(api.calls.searchImUsers).toHaveLength(1);
      // 码点计数：两个 emoji 是 2 个码点，合法。
      api.searchImUsersImpl = async (_query) => ({
        items: [],
        nextCursor: null,
      });
      expect(await invoke('platform:chat:searchImUsers', { q: '😀😀' })).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(api.calls.searchImUsers.at(-1)).toEqual({ q: '😀😀' });
      api.getImUserProfileImpl = async (userId) => ({
        userId,
        displayName: '李四',
        avatarUrl: null,
      });
      expect(await invoke('platform:chat:getImUserProfile', { userId: 'u-peer' })).toEqual({
        user: { userId: 'u-peer', displayName: '李四', avatarUrl: null },
      });

      // 2) 群聊信息与成员管理
      let members: ServerConversationMember[] = [
        {
          userId: 'u-self',
          displayName: '我',
          avatarUrl: null,
          role: 'owner',
          lastReadSeq: 0,
          joinedAt: FIXED_ISO,
        },
        {
          userId: 'u-2',
          displayName: '乙',
          avatarUrl: null,
          role: 'member',
          lastReadSeq: 0,
          joinedAt: FIXED_ISO,
        },
      ];
      let title = '测试群';
      let announcement: string | null = null;
      let ownerUserId = 'u-self';
      let status = 'active';
      const snapshot = () =>
        serverConversation('conv-group', {
          type: 'group',
          title,
          announcement,
          ownerUserId,
          status,
          memberCount: members.length,
          members,
        });
      api.getConversationImpl = async () => snapshot();
      api.createConversationImpl = async () => ({ created: true, conversation: snapshot() });
      await invoke('platform:chat:createConversation', {
        type: 'group',
        title: '测试群',
        memberUserIds: ['u-2'],
      });
      await invoke('platform:chat:refreshConversation', { conversationId: 'conv-group' });

      api.updateConversationImpl = async (_id, body) => {
        if (body.title !== undefined) title = body.title;
        if (body.announcement !== undefined) announcement = body.announcement;
        return snapshot();
      };
      const updated = (await invoke('platform:chat:updateConversation', {
        conversationId: 'conv-group',
        title: '新群名',
        announcement: '群公告',
      })) as {
        conversation: { title: string; announcement: string | null };
        members: unknown[];
      };
      expect(api.calls.updateConversation).toEqual([
        { conversationId: 'conv-group', body: { title: '新群名', announcement: '群公告' } },
      ]);
      expect(updated.conversation.title).toBe('新群名');
      expect(updated.conversation.announcement).toBe('群公告');
      expect(updated.members).toHaveLength(2);
      await expectIpcCode(
        () => invoke('platform:chat:updateConversation', { conversationId: 'conv-group' }),
        'CHAT_INVALID_INPUT',
      );

      api.addConversationMembersImpl = async (_id, body) => {
        for (const userId of body.userIds) {
          if (!members.some((member) => member.userId === userId)) {
            members = [
              ...members,
              {
                userId,
                displayName: userId,
                avatarUrl: null,
                role: 'member',
                lastReadSeq: 0,
                joinedAt: FIXED_ISO,
              },
            ];
          }
        }
        return snapshot();
      };
      const invited = (await invoke('platform:chat:addConversationMembers', {
        conversationId: 'conv-group',
        userIds: ['u-3'],
      })) as { members: Array<{ userId: string }> };
      expect(api.calls.addConversationMembers).toEqual([
        { conversationId: 'conv-group', userIds: ['u-3'] },
      ]);
      // store.getMembers 按 joined_at asc, user_id asc 排序（快照成员 joined_at 相同，按 user_id 排）。
      expect(invited.members.map((m) => m.userId)).toEqual(['u-2', 'u-3', 'u-self']);
      await expectIpcCode(
        () =>
          invoke('platform:chat:addConversationMembers', {
            conversationId: 'conv-group',
            userIds: [],
          }),
        'CHAT_INVALID_INPUT',
      );

      api.updateConversationMemberRoleImpl = async (_id, userId, body) => {
        members = members.map((member) =>
          member.userId === userId
            ? { ...member, role: body.role }
            : body.role === 'owner' && member.role === 'owner'
              ? { ...member, role: 'member' }
              : member,
        );
        if (body.role === 'owner') ownerUserId = userId;
        return snapshot();
      };
      const roleUpdated = (await invoke('platform:chat:updateConversationMemberRole', {
        conversationId: 'conv-group',
        userId: 'u-2',
        role: 'admin',
      })) as { members: Array<{ userId: string; role: string }> };
      expect(api.calls.updateConversationMemberRole).toEqual([
        { conversationId: 'conv-group', userId: 'u-2', role: 'admin' },
      ]);
      expect(roleUpdated.members.find((m) => m.userId === 'u-2')?.role).toBe('admin');
      await expectIpcCode(
        () =>
          invoke('platform:chat:updateConversationMemberRole', {
            conversationId: 'conv-group',
            userId: 'u-2',
            role: 'superuser',
          }),
        'CHAT_INVALID_INPUT',
      );

      api.removeConversationMemberImpl = async (_id, userId) => {
        members = members.filter((member) => member.userId !== userId);
      };
      const afterRemove = (await invoke('platform:chat:removeConversationMember', {
        conversationId: 'conv-group',
        userId: 'u-3',
      })) as { members: Array<{ userId: string }> };
      expect(api.calls.removeConversationMember).toEqual([
        { conversationId: 'conv-group', userId: 'u-3' },
      ]);
      expect(afterRemove.members.map((m) => m.userId)).toEqual(['u-2', 'u-self']);

      // 3) 退出群聊：本地标记 left 并从会话列表隐藏
      api.leaveConversationImpl = async () => {
        status = 'dissolved';
      };
      expect(
        await invoke('platform:chat:leaveConversation', { conversationId: 'conv-group' }),
      ).toEqual({
        ok: true,
      });
      expect(api.calls.leaveConversation).toEqual(['conv-group']);
      const list = (await invoke('platform:chat:getConversations')) as {
        conversations: Array<{ conversationId: string }>;
      };
      expect(list.conversations.find((c) => c.conversationId === 'conv-group')).toBeUndefined();
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('self removal marks conversation and member left and excludes left self from returned members', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-self');
      await invoke('platform:chat:open', { accountId: 'u-self' });
      const members: ServerConversationMember[] = [
        {
          userId: 'u-self',
          displayName: '我',
          avatarUrl: null,
          role: 'member',
          lastReadSeq: 0,
          joinedAt: FIXED_ISO,
        },
        {
          userId: 'u-other',
          displayName: '乙',
          avatarUrl: null,
          role: 'owner',
          lastReadSeq: 0,
          joinedAt: FIXED_ISO,
        },
      ];
      api.getConversationImpl = async () =>
        serverConversation('conv-self', {
          type: 'group',
          title: '自退群',
          ownerUserId: 'u-other',
          memberCount: members.length,
          members,
        });
      await invoke('platform:chat:refreshConversation', { conversationId: 'conv-self' });

      let serverMembers = [...members];
      api.removeConversationMemberImpl = async (_id, userId) => {
        serverMembers = serverMembers.filter((member) => member.userId !== userId);
      };
      const result = (await invoke('platform:chat:removeConversationMember', {
        conversationId: 'conv-self',
        userId: 'u-self',
      })) as { conversation: unknown; members: Array<{ userId: string; status: string }> };
      expect(result.conversation).toBeNull();
      // 本人已标记 left，不应再出现在返回的成员列表中。
      expect(result.members.map((m) => m.userId)).toEqual(['u-other']);
      expect(result.members.every((m) => m.status === 'active')).toBe(true);

      const detail = (await invoke('platform:chat:getConversation', {
        conversationId: 'conv-self',
      })) as {
        conversation: { status: string };
        members: Array<{ userId: string; status: string }>;
      };
      expect(detail.conversation.status).toBe('left');
      expect(detail.members.find((m) => m.userId === 'u-self')?.status).toBe('left');
      const list = (await invoke('platform:chat:getConversations')) as {
        conversations: Array<{ conversationId: string }>;
      };
      expect(list.conversations.find((c) => c.conversationId === 'conv-self')).toBeUndefined();
      expect(api.calls.removeConversationMember).toEqual([
        { conversationId: 'conv-self', userId: 'u-self' },
      ]);
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('binds open / clearLocalData to the current Connect account and rejects sourcePath', async () => {
    const { host, invoke, setCurrentAccount, dir, cleanup } = setupHost();
    try {
      // 未登录：拒绝打开任何本地库。
      await expectIpcCode(() => invoke('platform:chat:open', { accountId: 'u-a' }), 'CHAT_NO_API');
      setCurrentAccount('u-b');
      // 跨账号：拒绝打开其它账号的本地聊天库（不创建 / 不触碰）。
      await expectIpcCode(
        () => invoke('platform:chat:open', { accountId: 'u-a' }),
        'CHAT_ACCOUNT_MISMATCH',
      );
      expect(existsSync(chatAccountPaths(dir, 'u-a').dbFile)).toBe(false);
      await invoke('platform:chat:open', { accountId: 'u-b' });
      // 跨账号清理：拒绝删除其它账号缓存与密钥。
      await expectIpcCode(
        () => invoke('platform:chat:clearLocalData', { accountId: 'u-a' }),
        'CHAT_ACCOUNT_MISMATCH',
      );
      // 只接受 bytesBase64，不再接受任意本机路径 sourcePath。
      await expectIpcCode(
        () =>
          invoke('platform:chat:sendAttachment', {
            conversationId: 'conv-x',
            fileName: 'a.txt',
            messageType: 'file',
            sourcePath: '/etc/hosts',
          }),
        'CHAT_INVALID_INPUT',
      );
      // 登录账号切换后，旧 store 的 API 调用与同步本地读路径都被拒绝（需重新 open）。
      setCurrentAccount('u-c');
      await expectIpcCode(() => invoke('platform:chat:flushOutbox'), 'CHAT_ACCOUNT_MISMATCH');
      await expectIpcCode(() => invoke('platform:chat:getConversations'), 'CHAT_ACCOUNT_MISMATCH');
      await expectIpcCode(
        () => invoke('platform:chat:getMessages', { conversationId: 'conv-x' }),
        'CHAT_ACCOUNT_MISMATCH',
      );
      await expectIpcCode(() => invoke('platform:chat:usage'), 'CHAT_ACCOUNT_MISMATCH');
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('accepts voice durationMs, variant query params, and rejects invalid variants', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-media');
      await invoke('platform:chat:open', { accountId: 'u-media' });
      api.syncCursor = 1;
      api.conversations = [serverConversation('conv-media', { lastSeq: 0 })];
      await invoke('platform:chat:sync');

      const sent = (await invoke('platform:chat:sendAttachment', {
        conversationId: 'conv-media',
        fileName: 'voice.wav',
        messageType: 'voice',
        durationMs: 1500,
        bytesBase64: Buffer.from('RIFF').toString('base64'),
      })) as {
        message: { messageType: string; durationMs: number };
        attachment: { attachmentId: string; mediaType: string };
      };
      expect(sent.message.messageType).toBe('voice');
      expect(sent.message.durationMs).toBe(1500);
      expect(sent.attachment.mediaType).toBe('audio');
      const attachmentId = sent.attachment.attachmentId;

      await expectIpcCode(
        () =>
          invoke('platform:chat:sendAttachment', {
            conversationId: 'conv-media',
            fileName: 'voice.wav',
            messageType: 'voice',
            durationMs: 99_999,
            bytesBase64: Buffer.from('RIFF').toString('base64'),
          }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:getAttachmentUrl', { attachmentId, variant: 'huge' }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:readAttachment', { attachmentId, variant: 'huge' }),
        'CHAT_INVALID_INPUT',
      );

      api.downloadImpl = async (id, query) => ({
        url: `https://oss.test/${id}?variant=${query?.variant ?? 'original'}`,
        expiresAt: new Date(FIXED_ISO).toISOString(),
        fileName: 'voice.wav',
        mime: 'audio/wav',
        sizeBytes: 4,
        sha256: '',
        variant: query?.variant ?? 'original',
        mediaType: 'audio',
        state: 'full',
        degraded: false,
        variants: {
          thumb: {
            variant: 'thumb',
            url: `https://oss.test/${id}/thumb?sig=leak`,
            expiresAt: new Date(FIXED_ISO).toISOString(),
            mime: 'image/webp',
            sizeBytes: 1,
          },
        },
      });
      const resolved = (await invoke('platform:chat:getAttachmentUrl', {
        attachmentId,
        variant: 'original',
      })) as {
        url: string;
        variant: string;
        resolvedVariant: string;
        variants: Record<string, { url: string }>;
      };
      expect(resolved.variant).toBe('original');
      expect(resolved.resolvedVariant).toBe('original');
      expect(resolved.url).toBe(`kepcup-chat://attachment/${attachmentId}?variant=original`);
      expect(resolved.url).not.toMatch(/^https?:/);
      expect(resolved.variants.thumb?.url).toBe(
        `kepcup-chat://attachment/${attachmentId}?variant=thumb`,
      );
      expect(JSON.stringify(resolved)).not.toContain('oss.test');
      expect(JSON.stringify(resolved)).not.toContain('sig=leak');
      expect(api.calls.download.at(-1)).toEqual({ attachmentId, variant: 'original' });

      // 仅主进程协议处理器可用的解析口仍返回上游预签名 URL，但不注册到 IPC。
      const media = await host.resolveAttachmentMedia({ attachmentId, variant: 'original' });
      expect(media.url).toBe(`https://oss.test/${attachmentId}?variant=original`);
      expect(media.mime).toBe('audio/wav');
      expect(media.resolvedVariant).toBe('original');
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('reports missing Connect API as CHAT_NO_API without touching local cache', async () => {
    const temp = makeTempDir();
    const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
    const host = new ChatIpcHost({
      baseDir: () => temp.dir,
      keyStore: new MemoryChatKeyStore(),
      currentAccountId: () => 'u-offline',
      createApi: () => null,
      now: makeClock().now,
    });
    host.registerIpc((channel, handler) => handlers.set(channel, handler));
    try {
      const invoke = (channel: string, input?: unknown): unknown =>
        handlers.get(channel)!(undefined, input);
      await invoke('platform:chat:open', { accountId: 'u-offline' });
      await expectIpcCode(() => invoke('platform:chat:sync'), 'CHAT_NO_API');
      expect(existsSync(chatAccountPaths(temp.dir, 'u-offline').dbFile)).toBe(true);
    } finally {
      await host.close();
      temp.cleanup();
    }
  });

  it('lists contacts and edits meta / deletes / blocks via IPC', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-self');
      await invoke('platform:chat:open', { accountId: 'u-self' });

      const self = {
        userId: 'u-self',
        displayName: '我自己',
        avatarUrl: null,
        remark: '',
        remarkAvatar: null,
        tags: [],
        blocked: false,
        isSelf: true,
        updatedAt: null,
      };
      const peer = {
        userId: 'u-peer',
        displayName: '张三',
        avatarUrl: null,
        remark: '老张',
        remarkAvatar: null,
        tags: ['同事'],
        blocked: false,
        isSelf: false,
        updatedAt: '2026-12-29T00:00:00Z',
      };
      const avatar = 'data:image/png;base64,aW1n';
      api.listImContactsImpl = async () => ({
        items: [self, peer],
        pendingRequestCount: 2,
      });
      expect(await invoke('platform:chat:listImContacts')).toEqual({
        items: [self, peer],
        pendingRequestCount: 2,
      });

      api.updateImContactMetaImpl = async (userId, body) => ({ ...peer, userId, ...body });
      expect(
        await invoke('platform:chat:updateImContactMeta', {
          userId: 'u-peer',
          remark: '老张',
          remarkAvatar: avatar,
          tags: ['同事'],
        }),
      ).toEqual({ ...peer, remark: '老张', remarkAvatar: avatar, tags: ['同事'] });
      expect(api.calls.updateImContactMeta).toEqual([
        { userId: 'u-peer', body: { remark: '老张', remarkAvatar: avatar, tags: ['同事'] } },
      ]);
      // remarkAvatar 传 null 透传清除语义。
      await invoke('platform:chat:updateImContactMeta', {
        userId: 'u-peer',
        remarkAvatar: null,
      });
      expect(api.calls.updateImContactMeta.at(-1)).toEqual({
        userId: 'u-peer',
        body: { remarkAvatar: null },
      });
      // 省略字段即清空：body 里不带 remark / remarkAvatar / tags。
      await invoke('platform:chat:updateImContactMeta', { userId: 'u-peer' });
      expect(api.calls.updateImContactMeta.at(-1)).toEqual({ userId: 'u-peer', body: {} });
      await expectIpcCode(
        () => invoke('platform:chat:updateImContactMeta', { userId: 'u-peer', remarkAvatar: 123 }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:updateImContactMeta', { userId: 'u-peer', tags: 'x' }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:updateImContactMeta', { userId: 'u-peer', tags: [1] }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:updateImContactMeta', {}),
        'CHAT_INVALID_INPUT',
      );

      await invoke('platform:chat:clearImContactMeta', { userId: 'u-peer' });
      expect(api.calls.clearImContactMeta).toEqual(['u-peer']);

      await invoke('platform:chat:deleteImContact', { userId: 'u-peer' });
      expect(api.calls.deleteImContact).toEqual(['u-peer']);
      await expectIpcCode(() => invoke('platform:chat:deleteImContact', {}), 'CHAT_INVALID_INPUT');

      api.blockImContactImpl = async (userId) => ({ ...peer, userId, blocked: true });
      expect(await invoke('platform:chat:blockImContact', { userId: 'u-peer' })).toEqual({
        ...peer,
        blocked: true,
      });
      api.unblockImContactImpl = async (userId) => ({ ...peer, userId, blocked: false });
      expect(await invoke('platform:chat:unblockImContact', { userId: 'u-peer' })).toEqual({
        ...peer,
        blocked: false,
      });
      expect(api.calls.blockImContact).toEqual(['u-peer']);
      expect(api.calls.unblockImContact).toEqual(['u-peer']);
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('lists / creates / accepts / rejects friend requests via IPC', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-self');
      await invoke('platform:chat:open', { accountId: 'u-self' });

      const request = {
        id: 'fr-1',
        requester: {
          userId: 'u-peer',
          displayName: '张三',
          avatarUrl: null,
        },
        addressee: {
          userId: 'u-self',
          displayName: '我自己',
          avatarUrl: null,
        },
        message: '你好',
        status: 'pending' as const,
        createdAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
        respondedAt: null,
      };

      api.listImFriendRequestsImpl = async () => ({
        received: [request],
        sent: [],
        pendingCount: 1,
      });
      expect(await invoke('platform:chat:listImFriendRequests')).toEqual({
        received: [request],
        sent: [],
        pendingCount: 1,
      });

      api.createImFriendRequestImpl = async (body) => ({
        ...request,
        id: 'fr-sent',
        requester: request.addressee,
        addressee: request.requester,
        message: body.message ?? '',
      });
      expect(
        await invoke('platform:chat:createImFriendRequest', {
          targetUserId: 'u-peer',
          message: ' 你好 ',
        }),
      ).toMatchObject({ id: 'fr-sent' });
      expect(api.calls.createImFriendRequest).toEqual([
        { targetUserId: 'u-peer', message: ' 你好 ' },
      ]);
      await invoke('platform:chat:createImFriendRequest', { targetUserId: 'u-peer' });
      expect(api.calls.createImFriendRequest.at(-1)).toEqual({ targetUserId: 'u-peer' });
      await expectIpcCode(
        () => invoke('platform:chat:createImFriendRequest', {}),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () =>
          invoke('platform:chat:createImFriendRequest', {
            targetUserId: 'u-peer',
            message: 'a'.repeat(201),
          }),
        'CHAT_INVALID_INPUT',
      );

      api.acceptImFriendRequestImpl = async (requestId) => ({
        ...request,
        id: requestId,
        status: 'accepted',
        respondedAt: '2026-12-29T00:01:00Z',
      });
      expect(
        await invoke('platform:chat:acceptImFriendRequest', { requestId: 'fr-1' }),
      ).toMatchObject({ id: 'fr-1', status: 'accepted' });
      expect(api.calls.acceptImFriendRequest).toEqual(['fr-1']);
      await expectIpcCode(
        () => invoke('platform:chat:acceptImFriendRequest', {}),
        'CHAT_INVALID_INPUT',
      );

      api.rejectImFriendRequestImpl = async (requestId) => ({
        ...request,
        id: requestId,
        status: 'rejected',
        respondedAt: '2026-12-29T00:02:00Z',
      });
      expect(
        await invoke('platform:chat:rejectImFriendRequest', { requestId: 'fr-1' }),
      ).toMatchObject({ id: 'fr-1', status: 'rejected' });
      expect(api.calls.rejectImFriendRequest).toEqual(['fr-1']);
      await expectIpcCode(
        () => invoke('platform:chat:rejectImFriendRequest', {}),
        'CHAT_INVALID_INPUT',
      );
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('getOrCreateSelfConversation 幂等返回自我会话并写回本地库', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-self-chat');
      await invoke('platform:chat:open', { accountId: 'u-self-chat' });
      api.getOrCreateSelfConversationImpl = async () =>
        serverConversation('conv-self', {
          type: 'self',
          title: '',
          ownerUserId: 'u-self-chat',
          memberCount: 1,
          lastSeq: 0,
        });
      const first = (await invoke('platform:chat:getOrCreateSelfConversation')) as {
        conversation: { conversationId: string; type: string; title: string };
      };
      expect(first.conversation.conversationId).toBe('conv-self');
      expect(first.conversation.type).toBe('self');
      expect(first.conversation.title).toBe('');
      const second = (await invoke('platform:chat:getOrCreateSelfConversation')) as {
        conversation: { conversationId: string };
      };
      expect(second.conversation.conversationId).toBe('conv-self');
      expect(api.calls.getOrCreateSelfConversation).toBe(2);
      const listed = (await invoke('platform:chat:getConversations')) as {
        conversations: Array<{ conversationId: string; type: string }>;
      };
      expect(listed.conversations.map((c) => c.conversationId)).toContain('conv-self');
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('searches IM messages and loads a message window around seq via IPC', async () => {
    const { host, api, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-msg');
      await invoke('platform:chat:open', { accountId: 'u-msg' });

      api.searchImMessagesImpl = async (query) => ({
        items: [
          {
            conversationId: 'conv-msg',
            conversationType: 'group',
            conversationTitle: `标题:${query.q}`,
            messageId: 'm-9',
            seq: 9,
            snippet: '…命中片段…',
            senderUserId: 'u-1',
            senderDisplayName: '张三',
            createdAt: '2026-12-29T00:00:00.000Z',
          },
        ],
        nextCursor: 'cur-2',
      });
      const search = await invoke('platform:chat:searchImMessages', {
        q: ' 你好 ',
        limit: 10,
        cursor: 'c1',
      });
      expect(search).toEqual({
        items: [
          {
            conversationId: 'conv-msg',
            conversationType: 'group',
            conversationTitle: '标题:你好',
            messageId: 'm-9',
            seq: 9,
            snippet: '…命中片段…',
            senderUserId: 'u-1',
            senderDisplayName: '张三',
            createdAt: '2026-12-29T00:00:00.000Z',
          },
        ],
        nextCursor: 'cur-2',
      });
      expect(api.calls.searchImMessages).toEqual([{ q: '你好', limit: 10, cursor: 'c1' }]);
      // 空串 cursor 视同缺省，不向 API 发出 `cursor=`。
      api.calls.searchImMessages.length = 0;
      await invoke('platform:chat:searchImMessages', { q: '你好', cursor: '' });
      expect(api.calls.searchImMessages).toEqual([{ q: '你好' }]);
      await expectIpcCode(
        () => invoke('platform:chat:searchImMessages', { q: '' }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImMessages', { q: '   ' }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImMessages', { q: 'a'.repeat(101) }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImMessages', { q: '你好', limit: 0 }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () => invoke('platform:chat:searchImMessages', { q: '你好', limit: 51 }),
        'CHAT_INVALID_INPUT',
      );
      // 100 个 emoji 按码点是 100，合法；101 个超限。
      api.searchImMessagesImpl = async () => ({ items: [], nextCursor: null });
      expect(await invoke('platform:chat:searchImMessages', { q: '😀'.repeat(100) })).toEqual({
        items: [],
        nextCursor: null,
      });
      await expectIpcCode(
        () => invoke('platform:chat:searchImMessages', { q: '😀'.repeat(101) }),
        'CHAT_INVALID_INPUT',
      );
      // 旧 API（没有 searchImMessages）明确报 CHAT_NO_API。
      const originalSearch = api.searchImMessages;
      (api as unknown as { searchImMessages?: unknown }).searchImMessages = undefined;
      await expectIpcCode(
        () => invoke('platform:chat:searchImMessages', { q: '你好' }),
        'CHAT_NO_API',
      );
      api.searchImMessages = originalSearch;

      // 消息窗口：会话 + 1..12 条消息入库（本人 joinedSeq=2）后按 seq 定位窗口。
      api.conversations = [
        serverConversation('conv-msg', {
          type: 'group',
          title: '群',
          lastSeq: 12,
          members: [
            {
              userId: 'u-msg',
              displayName: '我',
              avatarUrl: null,
              role: 'owner',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
              joinedSeq: 2,
            },
            {
              userId: 'u-other',
              displayName: '对方',
              avatarUrl: null,
              role: 'member',
              lastReadSeq: 0,
              joinedAt: FIXED_ISO,
              joinedSeq: 0,
            },
          ],
        }),
      ];
      api.messagesByConversation.set(
        'conv-msg',
        Array.from({ length: 12 }, (_, index) =>
          serverMessage('conv-msg', index + 1, { id: `m-${index + 1}` }),
        ),
      );
      await invoke('platform:chat:sync');
      api.calls.listMessages.length = 0;

      const around = (await invoke('platform:chat:getMessagesAround', {
        conversationId: 'conv-msg',
        seq: 7,
        limit: 2,
      })) as { items: Array<{ seq: number }>; hasMore: boolean };
      expect(around.items.map((item) => item.seq)).toEqual([6, 7, 8, 9]);
      expect(around.hasMore).toBe(true);
      expect(api.calls.listMessages).toEqual([
        { conversationId: 'conv-msg', query: { beforeSeq: 8, limit: 2 } },
        { conversationId: 'conv-msg', query: { afterSeq: 7, limit: 2 } },
      ]);
      // 独立构造：靠近可见下界时 before 页不满 → hasMore=false，不依赖本地旧缓存。
      const nearHead = (await invoke('platform:chat:getMessagesAround', {
        conversationId: 'conv-msg',
        seq: 3,
        limit: 2,
      })) as { items: Array<{ seq: number }>; hasMore: boolean };
      expect(nearHead.items.map((item) => item.seq)).toEqual([3, 4, 5]);
      expect(nearHead.hasMore).toBe(false);
      // 入群前目标（seq <= joinedSeq=2）不请求服务端、返回空窗口。
      api.calls.listMessages.length = 0;
      expect(
        await invoke('platform:chat:getMessagesAround', {
          conversationId: 'conv-msg',
          seq: 2,
          limit: 2,
        }),
      ).toEqual({ items: [], hasMore: false });
      expect(api.calls.listMessages).toEqual([]);
      await expectIpcCode(
        () => invoke('platform:chat:getMessagesAround', { conversationId: 'conv-msg', seq: 0 }),
        'CHAT_INVALID_INPUT',
      );
      // seq 必须是整数（store 会 floor，IPC 先拒绝小数）。
      await expectIpcCode(
        () => invoke('platform:chat:getMessagesAround', { conversationId: 'conv-msg', seq: 1.5 }),
        'CHAT_INVALID_INPUT',
      );
      await expectIpcCode(
        () =>
          invoke('platform:chat:getMessagesAround', {
            conversationId: 'conv-msg',
            seq: 5,
            limit: 51,
          }),
        'CHAT_INVALID_INPUT',
      );
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('resolveAttachmentMedia 不注册为 IPC 通道，账号不一致时 fail-closed', async () => {
    const { host, invoke, setCurrentAccount, cleanup } = setupHost();
    try {
      setCurrentAccount('u-media-a');
      await invoke('platform:chat:open', { accountId: 'u-media-a' });
      setCurrentAccount('u-media-b');
      await expect(
        host.resolveAttachmentMedia({ attachmentId: 'att-x', variant: 'original' }),
      ).rejects.toMatchObject({ code: 'CHAT_ACCOUNT_MISMATCH' });
      expect(() =>
        invoke('platform:chat:resolveAttachmentMedia', { attachmentId: 'att-x' }),
      ).toThrow(/missing channel/);
    } finally {
      await host.close();
      cleanup();
    }
  });
});
