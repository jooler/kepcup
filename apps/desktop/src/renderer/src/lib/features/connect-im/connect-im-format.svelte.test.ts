import { beforeEach, describe, expect, it } from 'vitest';
import type {
  ConversationRecord,
  ImContact,
  MemberRecord,
  MessageRecord,
} from '@kepcup/chat-store';
import { i18n } from '../../i18n';
import {
  canRecallMessage,
  canRetryMessage,
  conversationTitle,
  defaultGroupTitle,
  directPeerOf,
  formatClock,
  increasedSelfJoinedSeq,
  isDirectPeerRead,
  isOwnMessage,
  memberDisplayName,
  memberSetChanged,
  messageSummary,
  parseSystemPayload,
  selfJoinedSeq,
  systemMessageInfo,
  visibleMessagesForMember,
} from './connect-im-format';

function message(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    localId: 'local-1',
    messageId: 'msg-1',
    clientMessageId: 'client-1',
    conversationId: 'conv-1',
    seq: 1,
    senderType: 'user',
    senderUserId: 'me',
    senderOfficialAccountId: null,
    messageType: 'text',
    body: 'hello',
    payloadJson: null,
    durationMs: null,
    replyToId: null,
    attachmentId: null,
    status: 'sent',
    errorCode: null,
    createdAtClient: Date.parse('2026-12-29T00:00:00Z'),
    createdAtServer: Date.parse('2026-12-29T00:00:00Z'),
    recalledAt: null,
    deletedAt: null,
    updatedAt: Date.parse('2026-12-29T00:00:00Z'),
    attachment: null,
    ...overrides,
  };
}

function conversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    conversationId: 'conv-1',
    type: 'direct',
    title: '',
    avatarUrl: null,
    ownerUserId: null,
    announcement: null,
    status: 'active',
    lastSeq: 1,
    lastMessageAt: null,
    lastMessageId: null,
    lastReadSeq: 0,
    unreadCount: 1,
    mutedUntil: null,
    syncedSeq: 1,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function member(
  userId: string,
  displayName: string | null,
  q: Partial<MemberRecord> = {},
): MemberRecord {
  return {
    conversationId: 'conv-1',
    userId,
    role: 'member',
    status: 'active',
    displayName,
    avatarUrl: null,
    lastReadSeq: 0,
    joinedAt: null,
    ...q,
  };
}

beforeEach(() => {
  // 文案断言基于中文词典；CI（UTC）默认语言是 en-US，需要显式固定。
  i18n.setLocale('zh-CN');
});

function contact(userId: string, overrides: Partial<ImContact> = {}): ImContact {
  return {
    userId,
    displayName: '原始名',
    avatarUrl: null,
    remark: '',
    remarkAvatar: null,
    tags: [],
    blocked: false,
    isSelf: false,
    updatedAt: null,
    ...overrides,
  };
}

describe('connect-im 展示格式化', () => {
  it('显示名贯穿备注名：1:1 会话标题 / 群聊发送者成员名 / 自己条目忽略备注', () => {
    const members = [member('me', '我'), member('peer', '张三'), member('other', '李四')];
    const contacts = [
      contact('peer', { remark: '老张' }),
      contact('other', { remark: '  ' }),
      contact('me', { remark: '不该生效', isSelf: true }),
    ];
    expect(conversationTitle(conversation(), members, 'me', null, contacts)).toBe('老张');
    // 无备注 / 空白备注回落成员快照显示名。
    expect(memberDisplayName(members, 'other', 'me', contacts)).toBe('李四');
    expect(memberDisplayName(members, 'peer', 'me', contacts)).toBe('老张');
    // 自己条目永远是「我」，不用备注行。
    expect(memberDisplayName(members, 'me', 'me', contacts)).toBe('我');
    expect(
      conversationTitle(
        conversation({ type: 'self' }),
        [member('me', '彭飞')],
        'me',
        null,
        contacts,
      ),
    ).toBe('彭飞');
  });

  it('直接会话用对端成员名，群聊用标题，官方账号有兜底', () => {
    const members = [member('me', '我'), member('peer', '对方')];
    expect(conversationTitle(conversation(), members, 'me')).toBe('对方');
    expect(
      conversationTitle(conversation({ title: '自定义群', type: 'group' }), members, 'me'),
    ).toBe('自定义群');
    expect(conversationTitle(conversation({ title: '', type: 'group' }), [], 'me')).toBe('群聊');
    expect(conversationTitle(conversation({ title: '', type: 'official' }), [], 'me')).toBe(
      '官方账号',
    );
    expect(conversationTitle(conversation(), [], 'me')).toBe('单聊');
    // 自我会话：直接显示自己的用户名（成员表里的本人 displayName 优先，其次账号显示名），
    // 不再用占位标题「我自己」；都没有时才回落固定文案。
    const selfMembers = [member('me', '彭飞')];
    expect(conversationTitle(conversation({ title: '', type: 'self' }), selfMembers, 'me')).toBe(
      '彭飞',
    );
    expect(conversationTitle(conversation({ title: '', type: 'self' }), [], 'me', '彭飞账号')).toBe(
      '彭飞账号',
    );
    expect(conversationTitle(conversation({ title: '', type: 'self' }), [], 'me')).toBe('我自己');
  });

  it('消息摘要覆盖 text / image / file / system / 已撤回 / 未知类型', () => {
    expect(messageSummary(null)).toBe('');
    expect(messageSummary(message({ body: '文本' }))).toBe('文本');
    expect(messageSummary(message({ messageType: 'image', body: '' }))).toBe('[图片]');
    expect(messageSummary(message({ messageType: 'image', body: '说明' }))).toBe('[图片] 说明');
    expect(messageSummary(message({ messageType: 'video', body: '' }))).toBe('[视频]');
    expect(messageSummary(message({ messageType: 'video', body: '片段' }))).toBe('[视频] 片段');
    expect(
      messageSummary(
        message({ messageType: 'voice', durationMs: 4200, payloadJson: '{"durationMs":4200}' }),
      ),
    ).toBe('[语音] 4″');
    expect(
      messageSummary(
        message({
          messageType: 'file',
          body: '',
          attachment: {
            attachmentId: 'att-1',
            conversationId: 'conv-1',
            messageId: 'msg-1',
            fileName: 'a.txt',
            mime: 'text/plain',
            sizeBytes: 3,
            width: null,
            height: null,
            sha256: 'x',
            remoteStatus: 'uploaded',
            localStatus: 'ready',
            localRelPath: 'attachments/2026/12/att-1.txt',
            downloadedBytes: 3,
            lastAccessAt: null,
            localError: null,
            createdAt: 0,
            mediaType: 'file',
            variantStatus: 'none',
            originalExpiresAt: null,
            originalDeletedAt: null,
            thumb: null,
            preview: null,
            variantCache: {
              thumb: {
                localStatus: 'none',
                localRelPath: null,
                downloadedBytes: 0,
                lastAccessAt: null,
                localError: null,
                mime: null,
                sizeBytes: null,
                width: null,
                height: null,
              },
              preview: {
                localStatus: 'none',
                localRelPath: null,
                downloadedBytes: 0,
                lastAccessAt: null,
                localError: null,
                mime: null,
                sizeBytes: null,
                width: null,
                height: null,
              },
            },
          },
        }),
      ),
    ).toBe('[文件] a.txt');
    expect(messageSummary(message({ recalledAt: 1, body: '' }))).toBe('消息已撤回');
    expect(messageSummary(message({ messageType: 'poll', body: '' }))).toContain('poll');
  });

  it('系统事件中英文文案可解析，未知事件保留占位', () => {
    expect(parseSystemPayload('{bad json')).toEqual({});
    expect(parseSystemPayload(null)).toEqual({});
    const renamed = systemMessageInfo(JSON.stringify({ event: 'group_renamed', title: '新群名' }));
    expect(renamed.known).toBe(true);
    expect(renamed.text).toContain('新群名');
    expect(systemMessageInfo(JSON.stringify({ event: 'group_created' })).known).toBe(true);
    const unknown = systemMessageInfo(JSON.stringify({ event: 'future_event' }));
    expect(unknown.known).toBe(false);
    expect(unknown.event).toBe('future_event');
    expect(unknown.text).toContain('future_event');
    expect(systemMessageInfo(null).known).toBe(false);
  });

  it('撤回窗口按服务端时间 2 分钟内且仅自己已发送消息可撤回', () => {
    const now = Date.parse('2026-12-29T00:01:00Z');
    expect(canRecallMessage(message(), 'me', now)).toBe(true);
    expect(canRecallMessage(message(), 'other', now)).toBe(false);
    expect(canRecallMessage(message({ messageId: null }), 'me', now)).toBe(false);
    expect(canRecallMessage(message({ recalledAt: 1 }), 'me', now)).toBe(false);
    expect(canRecallMessage(message({ status: 'failed' }), 'me', now)).toBe(false);
    expect(canRecallMessage(message(), 'me', Date.parse('2026-12-29T00:02:01Z'))).toBe(false);
  });

  it('可重试判定：失败消息可重试，官方会话只读一律不提供重试入口', () => {
    const failed = message({ status: 'failed' });
    expect(canRetryMessage(failed, conversation())).toBe(true);
    expect(canRetryMessage(failed, conversation({ type: 'group' }))).toBe(true);
    expect(canRetryMessage(failed, null)).toBe(true);
    expect(canRetryMessage(failed, conversation({ type: 'official' }))).toBe(false);
    // 非失败状态本身不提供重试入口。
    expect(canRetryMessage(message(), conversation())).toBe(false);
  });

  it('1:1 对端已读与自身消息判定', () => {
    const conv = conversation();
    const members = [member('me', '我'), member('peer', '对方', { lastReadSeq: 2 })];
    expect(isOwnMessage(message(), 'me')).toBe(true);
    expect(isOwnMessage(message({ senderUserId: 'peer' }), 'me')).toBe(false);
    expect(isDirectPeerRead(message({ seq: 2 }), conv, members, 'me')).toBe(true);
    expect(isDirectPeerRead(message({ seq: 1 }), conv, members, 'me')).toBe(true);
    expect(
      isDirectPeerRead(
        message({ seq: 2 }),
        conv,
        [member('peer', '对方', { lastReadSeq: 1 })],
        'me',
      ),
    ).toBe(false);
    expect(isDirectPeerRead(message(), conversation({ type: 'group' }), members, 'me')).toBe(false);
  });

  it('时间格式化：当天 HH:mm，跨天含日期', () => {
    const now = new Date(2026, 11, 29, 12, 0, 0).getTime();
    expect(formatClock(new Date(2026, 11, 29, 9, 5, 0).getTime(), now)).toBe('09:05');
    expect(formatClock(new Date(2026, 11, 28, 9, 5, 0).getTime(), now)).toContain('9:05');
    expect(formatClock(null, now)).toBe('');
  });
});

describe('入群历史过滤（joinedSeq）与默认群名', () => {
  it('selfJoinedSeq 取当前用户成员的 joinedSeq，缺失为 null', () => {
    expect(selfJoinedSeq([member('me', '我', { joinedSeq: 5 })], 'me')).toBe(5);
    expect(selfJoinedSeq([member('me', '我')], 'me')).toBeNull();
    expect(selfJoinedSeq([member('peer', '对方', { joinedSeq: 5 })], 'me')).toBeNull();
    expect(selfJoinedSeq([member('me', '我', { joinedSeq: 5 })], null)).toBeNull();
  });

  it('visibleMessagesForMember 丢弃 seq <= joinedSeq 的历史，保留待发（seq=null）与新消息', () => {
    const list = [
      message({ localId: 'm1', seq: 1 }),
      message({ localId: 'm2', seq: 2 }),
      message({ localId: 'm3', seq: 3 }),
      message({ localId: 'm4', seq: null, status: 'pending' }),
    ];
    expect(visibleMessagesForMember(list, 2).map((m) => m.localId)).toEqual(['m3', 'm4']);
    expect(visibleMessagesForMember(list, null).map((m) => m.localId)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
    ]);
    expect(visibleMessagesForMember(list, 5).map((m) => m.localId)).toEqual(['m4']);
  });

  it('defaultGroupTitle 用「、」连接名字并截断 64 码点，空则回落群聊', () => {
    expect(defaultGroupTitle([' 甲 ', '乙', ''])).toBe('甲、乙');
    expect(defaultGroupTitle([], '群聊')).toBe('群聊');
    const long = defaultGroupTitle(['甲'.repeat(40), '乙'.repeat(40)], '群聊');
    expect(Array.from(long).length).toBe(64);
  });

  it('increasedSelfJoinedSeq 仅在本人 joinedSeq 增大（含未知→>0）时返回新值', () => {
    const prev0 = [member('me', '我', { joinedSeq: 0 })];
    const next5 = [member('me', '我', { joinedSeq: 5 })];
    expect(increasedSelfJoinedSeq([], next5, 'me')).toBe(5);
    expect(increasedSelfJoinedSeq(prev0, next5, 'me')).toBe(5);
    expect(increasedSelfJoinedSeq(next5, next5, 'me')).toBeNull();
    expect(increasedSelfJoinedSeq(next5, [member('me', '我', { joinedSeq: 3 })], 'me')).toBeNull();
    expect(increasedSelfJoinedSeq(prev0, [member('me', '我', { joinedSeq: 0 })], 'me')).toBeNull();
    expect(increasedSelfJoinedSeq(prev0, [member('me', '我')], 'me')).toBeNull();
    expect(increasedSelfJoinedSeq(prev0, next5, null)).toBeNull();
  });

  it('memberSetChanged 只在成员 userId / status 集合变化时返回 true', () => {
    const base = [member('me', '我'), member('peer', '对方')];
    expect(memberSetChanged(base, [...base].reverse())).toBe(false);
    expect(
      memberSetChanged(base, [member('me', '我', { displayName: '新名' }), member('peer', '对方')]),
    ).toBe(false);
    expect(memberSetChanged(base, [...base, member('third', '丙')])).toBe(true);
    expect(
      memberSetChanged(base, [member('me', '我'), member('peer', '对方', { status: 'left' })]),
    ).toBe(true);
  });
});

describe('directPeerOf', () => {
  it('1:1 优先返回 active 的非本人成员（其次任意非本人），其余会话类型返回 null', () => {
    const left = member('old', '已退出', { status: 'left' });
    const peer = member('peer', '对方');
    expect(directPeerOf(conversation(), [member('me', '我'), left, peer], 'me')).toBe(peer);
    expect(directPeerOf(conversation(), [member('me', '我'), left], 'me')).toBe(left);
    expect(directPeerOf(conversation(), [member('me', '我')], 'me')).toBeNull();
    expect(directPeerOf(conversation(), [], 'me')).toBeNull();
    // 自我会话 / 群聊 / 官方 / 已解散 / 无会话都不是 1:1 对端场景。
    for (const type of ['self', 'group', 'official']) {
      expect(directPeerOf(conversation({ type }), [member('me', '我'), peer], 'me')).toBeNull();
    }
    expect(directPeerOf(null, [member('me', '我'), peer], 'me')).toBeNull();
  });
});
