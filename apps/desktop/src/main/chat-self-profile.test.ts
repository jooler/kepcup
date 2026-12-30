import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChatIpcHost,
  MemoryChatKeyStore,
  type ChatApi,
  type ServerConversation,
} from '@kepcup/chat-store';

/**
 * platform:chat:updateSelfProfile（本地成员快照中本人昵称 / 头像回写）：
 * 与 ConnectAccountPanel 修改资料后 connectIm.applyAccountProfile 的调链配套。
 */
const FIXED_ISO = '2026-12-29T00:00:00.000Z';

function serverConversation(
  id: string,
  members: ServerConversation['members'],
): ServerConversation {
  return {
    id,
    type: 'group',
    title: '测试群',
    avatarUrl: null,
    announcement: null,
    ownerUserId: 'u-me',
    status: 'active',
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    memberCount: members?.length ?? 0,
    createdAt: FIXED_ISO,
    updatedAt: FIXED_ISO,
    members,
  };
}

function member(userId: string, displayName: string, avatarUrl: string | null) {
  return {
    userId,
    displayName,
    avatarUrl,
    role: 'member',
    lastReadSeq: 0,
    joinedAt: FIXED_ISO,
    joinedSeq: 0,
  };
}

interface Harness {
  invoke: (channel: string, input?: unknown) => Promise<unknown>;
  close: () => Promise<void>;
  cleanup: () => void;
}

function setupHarness(snapshots: ServerConversation[]): Harness {
  const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-self-profile-'));
  const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
  const fakeApi = {
    getConversation: async (conversationId: string) => {
      const found = snapshots.find((item) => item.id === conversationId);
      if (found === undefined) throw new Error(`missing conversation ${conversationId}`);
      return found;
    },
  } as unknown as ChatApi;
  const host = new ChatIpcHost({
    baseDir: () => dir,
    keyStore: new MemoryChatKeyStore(),
    currentAccountId: () => 'u-me',
    createApi: () => fakeApi,
    now: () => Date.parse(FIXED_ISO),
  });
  host.registerIpc((channel, handler) => {
    handlers.set(channel, handler);
  });
  const invoke = async (channel: string, input?: unknown): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (handler === undefined) throw new Error(`missing channel ${channel}`);
    return await Promise.resolve(handler(undefined, input));
  };
  return {
    invoke,
    close: () => host.close(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function parseError(error: unknown): { code: string; message: string } {
  expect(error).toBeInstanceOf(Error);
  return JSON.parse((error as Error).message) as { code: string; message: string };
}

const opened: Harness[] = [];

afterEach(async () => {
  while (opened.length > 0) {
    const harness = opened.pop()!;
    await harness.close();
    harness.cleanup();
  }
});

describe('platform:chat:updateSelfProfile', () => {
  it('只更新当前账号本人的成员快照（昵称 / 头像），其他成员与会话不受影响', async () => {
    const harness = setupHarness([
      serverConversation('conv-1', [
        member('u-me', '旧名字', 'https://cdn/old.png'),
        member('u-other', '对方', 'https://cdn/other.png'),
      ]),
      serverConversation('conv-2', [
        member('u-me', '旧名字', null),
        member('u-other', '对方', 'https://cdn/other.png'),
      ]),
    ]);
    opened.push(harness);
    await harness.invoke('platform:chat:open', { accountId: 'u-me' });
    await harness.invoke('platform:chat:refreshConversation', { conversationId: 'conv-1' });
    await harness.invoke('platform:chat:refreshConversation', { conversationId: 'conv-2' });

    const result = (await harness.invoke('platform:chat:updateSelfProfile', {
      displayName: '  新名字  ',
      avatarUrl: 'https://cdn/new.png',
    })) as { updated: number };
    expect(result).toEqual({ updated: 2 });

    const first = (await harness.invoke('platform:chat:getConversation', {
      conversationId: 'conv-1',
    })) as {
      members: Array<{ userId: string; displayName: string | null; avatarUrl: string | null }>;
    };
    expect(first.members.find((item) => item.userId === 'u-me')).toMatchObject({
      displayName: '新名字',
      avatarUrl: 'https://cdn/new.png',
    });
    expect(first.members.find((item) => item.userId === 'u-other')).toMatchObject({
      displayName: '对方',
      avatarUrl: 'https://cdn/other.png',
    });
    const second = (await harness.invoke('platform:chat:getConversation', {
      conversationId: 'conv-2',
    })) as {
      members: Array<{ userId: string; displayName: string | null; avatarUrl: string | null }>;
    };
    expect(second.members.find((item) => item.userId === 'u-me')).toMatchObject({
      displayName: '新名字',
      avatarUrl: 'https://cdn/new.png',
    });

    // 清空头像：avatarUrl 传 null（或空串规范化成 null）。
    const cleared = (await harness.invoke('platform:chat:updateSelfProfile', {
      displayName: '新名字',
      avatarUrl: '',
    })) as { updated: number };
    expect(cleared).toEqual({ updated: 2 });
    const afterClear = (await harness.invoke('platform:chat:getConversation', {
      conversationId: 'conv-1',
    })) as { members: Array<{ userId: string; avatarUrl: string | null }> };
    expect(afterClear.members.find((item) => item.userId === 'u-me')?.avatarUrl).toBeNull();
  });

  it('参数非法时拒绝（空 displayName / 非字符串 avatarUrl / 缺字段）', async () => {
    const harness = setupHarness([serverConversation('conv-1', [member('u-me', '甲', null)])]);
    opened.push(harness);
    await harness.invoke('platform:chat:open', { accountId: 'u-me' });

    const cases: unknown[] = [{ displayName: '   ' }, { displayName: 123 }, { avatarUrl: 123 }, {}];
    for (const input of cases) {
      let caught: unknown = null;
      try {
        await harness.invoke('platform:chat:updateSelfProfile', input);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(input)).not.toBeNull();
      expect(parseError(caught).code).toBe('CHAT_INVALID_INPUT');
    }
  });

  it('未打开本地库时按 CHAT_NOT_OPEN 拒绝', async () => {
    const harness = setupHarness([]);
    opened.push(harness);
    let caught: unknown = null;
    try {
      await harness.invoke('platform:chat:updateSelfProfile', { displayName: '新名字' });
    } catch (error) {
      caught = error;
    }
    expect(parseError(caught).code).toBe('CHAT_NOT_OPEN');
  });
});
