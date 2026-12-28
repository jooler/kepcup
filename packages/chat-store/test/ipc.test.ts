import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ChatIpcHost,
  MemoryChatKeyStore,
  chatAccountPaths,
  type IpcRegistrar,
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
  cleanup: () => void;
} {
  const temp = makeTempDir();
  const clock = makeClock();
  const api = new FakeChatApi();
  const keyStore = new MemoryChatKeyStore();
  const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
  const register: IpcRegistrar = (channel, handler) => {
    handlers.set(channel, handler);
  };
  const host = new ChatIpcHost({
    baseDir: () => temp.dir,
    keyStore,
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
  return { host, api, keyStore, invoke, cleanup: temp.cleanup };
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
    const { host, api, invoke, cleanup } = setupHost();
    try {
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

      const convList = invoke('platform:chat:getConversations') as {
        conversations: Array<{ conversationId: string }>;
      };
      expect(convList.conversations.map((c) => c.conversationId)).toEqual(['conv-ipc']);
      const detail = invoke('platform:chat:getConversation', { conversationId: 'conv-ipc' }) as {
        conversation: { conversationId: string };
        members: unknown[];
      };
      expect(detail.conversation.conversationId).toBe('conv-ipc');

      const read = invoke('platform:chat:markRead', { conversationId: 'conv-ipc', seq: 2 }) as {
        lastReadSeq: number;
      };
      expect(read.lastReadSeq).toBe(2);
      expect(await invoke('platform:chat:flushPendingActions')).toEqual({
        done: 1,
        retried: 0,
        dropped: 0,
      });

      const sent = invoke('platform:chat:sendText', {
        conversationId: 'conv-ipc',
        text: 'IPC 发送',
      }) as { message: { localId: string; status: string } };
      expect(sent.message.status).toBe('pending');
      api.sendMessageImpl = async (_convId, body) =>
        serverMessage('conv-ipc', 3, {
          id: 'm-i3',
          senderUserId: 'u-ipc',
          text: body.text ?? '',
          clientMessageId: body.clientMessageId,
          createdAt: FIXED_ISO,
        });
      expect(await invoke('platform:chat:flushOutbox')).toEqual({
        sent: 1,
        failed: 0,
        retried: 0,
      });
      const page = invoke('platform:chat:getMessages', { conversationId: 'conv-ipc' }) as {
        items: Array<{ messageId: string | null; body: string }>;
      };
      expect(page.items.map((m) => m.messageId)).toEqual(['m-i1', 'm-i2', 'm-i3']);

      const usage = invoke('platform:chat:usage') as { messageCount: number };
      expect(usage.messageCount).toBe(3);
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('logout retains local cache and key; clearLocalData deletes both', async () => {
    const { host, api, keyStore, invoke, cleanup } = setupHost();
    try {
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
      const before = invoke('platform:chat:getConversations') as {
        conversations: Array<{ conversationId: string }>;
      };
      expect(before.conversations.map((c) => c.conversationId)).toEqual(['conv-r']);
      const page = invoke('platform:chat:getMessages', { conversationId: 'conv-r' }) as {
        items: Array<{ body: string }>;
      };
      expect(page.items[0]?.body).toBe('保留');

      expect(await invoke('platform:chat:clearLocalData', { accountId: 'u-retain' })).toEqual({
        ok: true,
      });
      expect(keyStore.hasKey('u-retain')).toBe(false);
      // 再打开会新建空库。
      await invoke('platform:chat:open', { accountId: 'u-retain' });
      const after = invoke('platform:chat:getConversations') as { conversations: unknown[] };
      expect(after.conversations).toHaveLength(0);
    } finally {
      await host.close();
      cleanup();
    }
  });

  it('createConversation / refreshConversation / attachment read via IPC', async () => {
    const { host, api, invoke, cleanup } = setupHost();
    try {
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

      const sent = invoke('platform:chat:sendAttachment', {
        conversationId: 'conv-new',
        fileName: 'note.txt',
        messageType: 'file',
        bytesBase64: Buffer.from('hello attachment').toString('base64'),
      }) as { attachment: { attachmentId: string } };
      const attachmentId = sent.attachment.attachmentId;
      const got = invoke('platform:chat:getAttachment', { attachmentId }) as {
        attachment: { fileName: string; localStatus: string };
      };
      expect(got.attachment.fileName).toBe('note.txt');
      expect(got.attachment.localStatus).toBe('ready');
      const content = invoke('platform:chat:readAttachment', { attachmentId }) as {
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

  it('reports missing Connect API as CHAT_NO_API without touching local cache', async () => {
    const temp = makeTempDir();
    const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
    const host = new ChatIpcHost({
      baseDir: () => temp.dir,
      keyStore: new MemoryChatKeyStore(),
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
});
