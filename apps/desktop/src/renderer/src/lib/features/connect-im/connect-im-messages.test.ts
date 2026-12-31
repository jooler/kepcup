import type { ConversationRecord, MessageRecord } from '@kepcup/chat-store';
import { describe, expect, it } from 'vitest';
import {
  applyMessageToConversation,
  applyMessagesToPreviews,
  mergeMessages,
  nextPreviewForMessage,
  reuseConversationList,
  reuseMemberList,
  reusePreviews,
  sameConversationRecord,
  sameMemberRecord,
  sameMessageRecord,
  withInFlightStatus,
} from './connect-im-messages';

function message(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    localId: 'l-1',
    messageId: null,
    clientMessageId: 'c-1',
    conversationId: 'conv-1',
    seq: null,
    senderType: 'user',
    senderUserId: 'u1',
    senderOfficialAccountId: null,
    messageType: 'text',
    body: '你好',
    payloadJson: null,
    durationMs: null,
    replyToId: null,
    attachmentId: null,
    status: 'sending',
    errorCode: null,
    createdAtClient: 1000,
    createdAtServer: null,
    recalledAt: null,
    deletedAt: null,
    updatedAt: 1000,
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
    lastSeq: 0,
    lastMessageAt: null,
    lastMessageId: null,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    syncedSeq: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe('withInFlightStatus', () => {
  it('只把 pending 映射为发送中，其余状态原样返回', () => {
    expect(withInFlightStatus(message({ status: 'pending' })).status).toBe('sending');
    expect(withInFlightStatus(message({ status: 'sent' }))).toBeInstanceOf(Object);
    const sent = message({ status: 'sent' });
    expect(withInFlightStatus(sent)).toBe(sent);
    expect(withInFlightStatus(message({ status: 'failed' })).status).toBe('failed');
  });
});

describe('mergeMessages：增量 upsert（不整表重建）', () => {
  it('空增量或内容未变时返回原数组引用', () => {
    const list = [message({ localId: 'l-1', seq: 1, messageId: 'm-1', status: 'sent' })];
    expect(mergeMessages(list, [])).toBe(list);
    expect(mergeMessages(list, [{ ...list[0]! }])).toBe(list);
  });

  it('新发送的本地待发消息（seq=null）追加到末尾，其余消息引用不变', () => {
    const first = message({ localId: 'l-1', seq: 1, messageId: 'm-1', status: 'sent' });
    const list = [first];
    const pending = message({ localId: 'l-2', clientMessageId: 'c-2', body: '新消息' });
    const merged = mergeMessages(list, [pending]);
    expect(merged).not.toBe(list);
    expect(merged.map((item) => item.localId)).toEqual(['l-1', 'l-2']);
    expect(merged[0]).toBe(first);
    expect(merged[1]).toBe(pending);
  });

  it('服务端确认按 localId 原地替换（位置不变，其余项引用不变）', () => {
    const first = message({ localId: 'l-1', seq: 1, messageId: 'm-1', status: 'sent' });
    const pending = message({ localId: 'l-2', clientMessageId: 'c-2', status: 'sending' });
    const list = [first, pending];
    const confirmed = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 2,
      status: 'sent',
      createdAtServer: 2000,
      updatedAt: 2000,
    });
    const merged = mergeMessages(list, [confirmed]);
    expect(merged.map((item) => item.localId)).toEqual(['l-1', 'l-2']);
    expect(merged[0]).toBe(first);
    expect(merged[1]).toBe(confirmed);
    expect(merged[1]?.status).toBe('sent');
  });

  it('localId 变化时按 clientMessageId 匹配原地替换，不产生重复消息', () => {
    const list = [
      message({ localId: 'optimistic:c-2', clientMessageId: 'c-2', status: 'sending' }),
    ];
    const stored = message({ localId: 'l-real', clientMessageId: 'c-2', status: 'sending' });
    const merged = mergeMessages(list, [stored]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.localId).toBe('l-real');
  });

  it('撤回更新按 messageId 匹配原地替换（即使 seq 比列表更早）', () => {
    const first = message({
      localId: 'l-1',
      messageId: 'm-1',
      seq: 1,
      status: 'sent',
      body: '原文',
    });
    const second = message({
      localId: 'l-2',
      messageId: 'm-2',
      clientMessageId: 'c-2',
      seq: 2,
      status: 'sent',
    });
    const recalled = { ...first, localId: 'l-1-new', body: '', recalledAt: 3000 };
    const merged = mergeMessages([first, second], [recalled]);
    expect(merged.map((item) => item.localId)).toEqual(['l-1-new', 'l-2']);
    expect(merged[0]?.recalledAt).toBe(3000);
    expect(merged[1]).toBe(second);
  });

  it('新收到的服务端消息按 seq 有序插入到本地待发消息之前；早于窗口下界的旧消息忽略', () => {
    const server = message({ localId: 'l-1', messageId: 'm-1', seq: 5, status: 'sent' });
    const pending = message({
      localId: 'l-pending',
      clientMessageId: 'c-pending',
      seq: null,
      status: 'sending',
    });
    const incoming = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 6,
      senderUserId: 'u2',
      status: 'sent',
      createdAtServer: 2000,
    });
    const merged = mergeMessages([server, pending], [incoming]);
    expect(merged.map((item) => item.localId)).toEqual(['l-1', 'l-2', 'l-pending']);

    const older = message({
      localId: 'l-old',
      clientMessageId: 'c-old',
      messageId: 'm-old',
      seq: 1,
      status: 'sent',
    });
    const unchanged = mergeMessages(merged, [older]);
    expect(unchanged.map((item) => item.localId)).toEqual(['l-1', 'l-2', 'l-pending']);
    expect(unchanged[0]).toBe(server);
  });

  it('待发消息（seq=null）确认拿到 seq 后按有序位置重插，不排到较新的服务端消息之后', () => {
    const first = message({ localId: 'l-1', messageId: 'm-1', seq: 1, status: 'sent' });
    // 待发期间先同步到了一条 seq=3 的消息（插在待发消息之前）。
    const newer = message({ localId: 'l-3', messageId: 'm-3', seq: 3, status: 'sent' });
    const pending = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      seq: null,
      status: 'sending',
    });
    const list = [first, newer, pending];
    const confirmed = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 2,
      status: 'sent',
      createdAtServer: 2000,
      updatedAt: 2000,
    });
    const merged = mergeMessages(list, [confirmed]);
    expect(merged.map((item) => item.localId)).toEqual(['l-1', 'l-2', 'l-3']);
    expect(merged[0]).toBe(first);
    expect(merged[1]).toBe(confirmed);
    expect(merged[2]).toBe(newer);
  });

  it('确认 seq 正好落在原位时保持位置与其它项引用', () => {
    const first = message({ localId: 'l-1', messageId: 'm-1', seq: 1, status: 'sent' });
    const pending = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      seq: null,
      status: 'sending',
    });
    const confirmed = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 2,
      status: 'sent',
    });
    const merged = mergeMessages([first, pending], [confirmed]);
    expect(merged.map((item) => item.localId)).toEqual(['l-1', 'l-2']);
    expect(merged[0]).toBe(first);
    expect(merged[1]).toBe(confirmed);
  });

  it('陈旧快照不覆盖较新状态：已确认消息不被无 seq 待发快照降级，旧 updatedAt / 未撤回快照不覆盖新记录', () => {
    const confirmed = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 3,
      status: 'sent',
      body: '已确认',
      createdAtServer: 5000,
      updatedAt: 5000,
    });
    const stalePending = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: null,
      seq: null,
      status: 'pending',
      body: '已确认',
      updatedAt: 1100,
    });
    const confirmedList = [confirmed];
    const afterPending = mergeMessages(confirmedList, [stalePending]);
    expect(afterPending).toBe(confirmedList);
    expect(afterPending[0]).toBe(confirmed);

    // 同 seq 但 updatedAt 更旧的快照不覆盖较新的内容。
    const staleContent = { ...confirmed, body: '旧内容', updatedAt: 4000 };
    expect(mergeMessages(confirmedList, [staleContent])).toBe(confirmedList);

    // 已退回终态：旧 updatedAt 或同 updatedAt 的未撤回快照不能复活。
    const recalled = { ...confirmed, body: '', recalledAt: 6000, updatedAt: 6000 };
    const recalledList = [recalled];
    expect(mergeMessages(recalledList, [confirmed])).toBe(recalledList);
    expect(mergeMessages(recalledList, [{ ...confirmed, updatedAt: 6000 }])).toBe(recalledList);
  });

  it('游离窗口（detached）只更新已有消息，不插入新消息', () => {
    const first = message({ localId: 'l-1', messageId: 'm-1', seq: 10, status: 'sent' });
    const recalled = { ...first, recalledAt: 4000 };
    const newMsg = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 11,
      status: 'sent',
    });
    const merged = mergeMessages([first], [recalled, newMsg], { detached: true });
    expect(merged).toHaveLength(1);
    expect(merged[0]?.recalledAt).toBe(4000);
  });
});

describe('applyMessageToConversation：会话摘要按消息增量更新', () => {
  it('己方发送确认：推进 lastSeq / lastReadSeq、清未读并更新最新消息时间与 id', () => {
    const base = conversation({ lastSeq: 3, lastReadSeq: 3, unreadCount: 0, updatedAt: 100 });
    const sent = message({
      localId: 'l-4',
      messageId: 'm-4',
      seq: 4,
      status: 'sent',
      senderUserId: 'u1',
      createdAtServer: 5000,
      updatedAt: 5000,
    });
    const next = applyMessageToConversation(base, sent, 'u1');
    expect(next.lastSeq).toBe(4);
    expect(next.lastReadSeq).toBe(4);
    expect(next.unreadCount).toBe(0);
    expect(next.lastMessageId).toBe('m-4');
    expect(next.lastMessageAt).toBe(5000);
    expect(next.syncedSeq).toBe(4);
    expect(next.updatedAt).toBe(5000);
  });

  it('收到对方消息：推进 lastSeq 与未读计数；旧消息不覆盖最新 id / 时间', () => {
    const base = conversation({
      lastSeq: 3,
      lastReadSeq: 3,
      lastMessageId: 'm-3',
      lastMessageAt: 3000,
      updatedAt: 3000,
    });
    const peerNew = message({
      localId: 'l-4',
      messageId: 'm-4',
      seq: 4,
      status: 'sent',
      senderUserId: 'u2',
      createdAtServer: 4000,
      updatedAt: 4000,
    });
    const next = applyMessageToConversation(base, peerNew, 'u1');
    expect(next.lastSeq).toBe(4);
    expect(next.lastReadSeq).toBe(3);
    expect(next.unreadCount).toBe(1);
    expect(next.lastMessageId).toBe('m-4');

    const olderPeer = message({
      localId: 'l-old',
      messageId: 'm-old',
      seq: 2,
      status: 'sent',
      senderUserId: 'u2',
      createdAtServer: 2000,
      updatedAt: 3500,
    });
    const afterOlder = applyMessageToConversation(next, olderPeer, 'u1');
    expect(afterOlder.lastSeq).toBe(4);
    expect(afterOlder.lastMessageId).toBe('m-4');
    expect(afterOlder.lastMessageAt).toBe(4000);
  });

  it('无变化时返回原对象引用', () => {
    const base = conversation({
      lastSeq: 5,
      lastReadSeq: 5,
      unreadCount: 0,
      syncedSeq: 5,
      updatedAt: 5000,
    });
    const oldMsg = message({
      localId: 'l-1',
      messageId: 'm-1',
      seq: 1,
      status: 'sent',
      senderUserId: 'u2',
      createdAtServer: 1000,
      updatedAt: 1000,
    });
    expect(applyMessageToConversation(base, oldMsg, 'u1')).toBe(base);
  });
});

describe('预览增量更新', () => {
  it('本地待发消息作为预览；确认后替换为已确认消息；更旧的远端消息不覆盖', () => {
    const pending = message({ localId: 'l-2', clientMessageId: 'c-2', body: '待发' });
    const preview = nextPreviewForMessage(null, pending);
    expect(preview).toBe(pending);

    const confirmed = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 4,
      body: '待发',
      status: 'sent',
    });
    expect(nextPreviewForMessage(preview, confirmed)).toBe(confirmed);

    const newerServer = message({
      localId: 'l-3',
      clientMessageId: 'c-3',
      messageId: 'm-3',
      seq: 5,
      body: '更新',
      senderUserId: 'u2',
      status: 'sent',
    });
    const updated = nextPreviewForMessage(confirmed, newerServer);
    expect(updated).toBe(newerServer);

    const olderServer = message({
      localId: 'l-1',
      clientMessageId: 'c-1',
      messageId: 'm-1',
      seq: 3,
      body: '旧',
      status: 'sent',
    });
    expect(nextPreviewForMessage(updated, olderServer)).toBe(newerServer);

    const recalled = { ...newerServer, body: '', recalledAt: 9000 };
    expect(nextPreviewForMessage(updated, recalled)).toBe(recalled);
  });

  it('陈旧待发快照不覆写已确认预览', () => {
    const confirmed = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      messageId: 'm-2',
      seq: 4,
      body: '待发',
      status: 'sent',
      updatedAt: 5000,
    });
    const stalePending = message({
      localId: 'l-2',
      clientMessageId: 'c-2',
      body: '待发',
      status: 'pending',
      updatedAt: 1100,
    });
    expect(nextPreviewForMessage(confirmed, stalePending)).toBe(confirmed);
    const previews = { 'conv-1': confirmed };
    expect(applyMessagesToPreviews(previews, [stalePending])).toBe(previews);
  });

  it('存在本地待发预览时，较旧服务端消息不覆盖；无变化返回原对象', () => {
    const previews = {
      'conv-1': message({ localId: 'l-pending', clientMessageId: 'c-p', seq: null }),
    };
    const olderServer = message({
      localId: 'l-1',
      clientMessageId: 'c-1',
      messageId: 'm-1',
      seq: 1,
      status: 'sent',
      conversationId: 'conv-1',
    });
    expect(applyMessagesToPreviews(previews, [olderServer])).toBe(previews);
    const newPending = message({
      localId: 'l-pending-2',
      clientMessageId: 'c-p2',
      seq: null,
      body: '第二条',
      conversationId: 'conv-1',
    });
    const next = applyMessagesToPreviews(previews, [newPending]);
    expect(next).not.toBe(previews);
    expect(next['conv-1']).toBe(newPending);
    expect(next['conv-1']).not.toBe(previews['conv-1']);
  });

  it('sameMessageRecord 对相同内容与不同内容判定正确', () => {
    const a = message({ localId: 'l-1', status: 'sent' });
    expect(sameMessageRecord(a, { ...a })).toBe(true);
    expect(sameMessageRecord(a, { ...a, body: '变了' })).toBe(false);
  });
});

describe('引用复用（loadLocal 未变化不替换对象）', () => {
  it('sameConversationRecord 逐字段比较', () => {
    const base = conversation();
    expect(sameConversationRecord(base, base)).toBe(true);
    expect(sameConversationRecord(base, { ...base })).toBe(true);
    expect(sameConversationRecord(base, { ...base, unreadCount: 2 })).toBe(false);
    expect(sameConversationRecord(base, { ...base, status: 'removed' })).toBe(false);
  });

  it('reuseConversationList：完全等值时返回原数组引用，部分变化只替换变化项', () => {
    const a = conversation({ conversationId: 'conv-1' });
    const b = conversation({ conversationId: 'conv-2', lastSeq: 3 });
    const list = [a, b];
    expect(reuseConversationList(list, [{ ...a }, { ...b }])).toBe(list);

    const bChanged = { ...b, lastSeq: 4, unreadCount: 1 };
    const next = reuseConversationList(list, [{ ...a }, bChanged]);
    expect(next).not.toBe(list);
    expect(next[0]).toBe(a);
    expect(next[1]).toBe(bChanged);
  });

  it('reuseMemberList：等值返回原数组引用，变化返回新数组', () => {
    const member = {
      conversationId: 'conv-1',
      userId: 'u1',
      role: 'member',
      status: 'active',
      displayName: '甲',
      avatarUrl: null,
      lastReadSeq: 0,
      joinedAt: null,
      joinedSeq: null,
    };
    expect(sameMemberRecord(member, { ...member })).toBe(true);
    const list = [member];
    expect(reuseMemberList(list, [{ ...member }])).toBe(list);
    const list2 = reuseMemberList(list, [{ ...member, role: 'owner' }]);
    expect(list2).not.toBe(list);
    expect(list2[0]?.role).toBe('owner');
  });

  it('reusePreviews：等值返回原映射引用，变化只替换该项', () => {
    const p1 = message({ localId: 'l-1', messageId: 'm-1', seq: 1, status: 'sent' });
    const p2 = message({
      localId: 'l-2',
      messageId: 'm-2',
      seq: 2,
      status: 'sent',
      conversationId: 'conv-2',
    });
    const previews = { 'conv-1': p1, 'conv-2': p2 };
    expect(reusePreviews(previews, { 'conv-1': { ...p1 }, 'conv-2': { ...p2 } })).toBe(previews);

    const p2New = { ...p2, status: 'recalled' as never };
    const next = reusePreviews(previews, { 'conv-1': { ...p1 }, 'conv-2': p2New });
    expect(next).not.toBe(previews);
    expect(next['conv-1']).toBe(p1);
    expect(next['conv-2']).toBe(p2New);
  });
});
