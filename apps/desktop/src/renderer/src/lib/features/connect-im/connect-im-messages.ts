import type { ConversationRecord, MemberRecord, MessageRecord } from '@kepcup/chat-store';

/**
 * 真人对话消息列表的增量合并纯逻辑（可在 node 环境单测）：
 * - 发送 / 收到 / 确认 / 撤回都只 upsert 对应消息，保留未变消息的对象引用与顺序，
 *   让 Svelte keyed each 只更新被改动的那一条，不整表重建、不整表重取；
 * - 服务端确认时按 localId → messageId → clientMessageId 匹配，原地替换（位置不变）；
 * - 会话摘要（lastSeq / unreadCount / 预览）同步按消息增量补丁，避免整页 reload。
 */
export function isSameMessage(a: MessageRecord, b: MessageRecord): boolean {
  if (a.localId === b.localId) return true;
  if (a.messageId !== null && a.messageId === b.messageId) return true;
  if (
    a.clientMessageId !== null &&
    a.clientMessageId !== '' &&
    a.clientMessageId === b.clientMessageId
  ) {
    return true;
  }
  return false;
}

export function sameMessageRecord(a: MessageRecord, b: MessageRecord): boolean {
  if (a === b) return true;
  return (
    a.localId === b.localId &&
    a.messageId === b.messageId &&
    a.clientMessageId === b.clientMessageId &&
    a.conversationId === b.conversationId &&
    a.seq === b.seq &&
    a.senderType === b.senderType &&
    a.senderUserId === b.senderUserId &&
    a.senderOfficialAccountId === b.senderOfficialAccountId &&
    a.messageType === b.messageType &&
    a.body === b.body &&
    a.payloadJson === b.payloadJson &&
    a.durationMs === b.durationMs &&
    a.replyToId === b.replyToId &&
    a.attachmentId === b.attachmentId &&
    a.status === b.status &&
    a.errorCode === b.errorCode &&
    a.createdAtClient === b.createdAtClient &&
    a.createdAtServer === b.createdAtServer &&
    a.recalledAt === b.recalledAt &&
    a.deletedAt === b.deletedAt &&
    a.updatedAt === b.updatedAt &&
    JSON.stringify(a.attachment ?? null) === JSON.stringify(b.attachment ?? null)
  );
}

/** 本地落库的待发消息（pending）直接以「发送中」展示；其余状态原样。 */
export function withInFlightStatus(message: MessageRecord): MessageRecord {
  if (message.status !== 'pending') return message;
  return { ...message, status: 'sending' };
}

function findMessageIndex(list: readonly MessageRecord[], message: MessageRecord): number {
  const byLocalId = list.findIndex((item) => item.localId === message.localId);
  if (byLocalId >= 0) return byLocalId;
  if (message.messageId !== null) {
    const byMessageId = list.findIndex((item) => item.messageId === message.messageId);
    if (byMessageId >= 0) return byMessageId;
  }
  if (message.clientMessageId !== null && message.clientMessageId !== '') {
    return list.findIndex((item) => item.clientMessageId === message.clientMessageId);
  }
  return -1;
}

function messageSeq(item: MessageRecord): number | null {
  return item.seq;
}

/**
 * 判断 incoming 相对 existing 是否为更旧 / 应被拒绝的快照（单调守卫）：
 * - 已确认（有 seq）的消息不被无 seq 的本地待发 / 陈旧内存快照降级；
 * - 已撤回是终态，不被未撤回旧快照复活；
 * - 其余按 updatedAt 取新（时间相同允许覆盖，例如同毫秒的发送中 / 失败状态切换）。
 */
function isStaleMessageUpdate(existing: MessageRecord, incoming: MessageRecord): boolean {
  if (existing.seq !== null && incoming.seq === null) return true;
  if (existing.recalledAt !== null && incoming.recalledAt === null) return true;
  return incoming.updatedAt < existing.updatedAt;
}

function insertionIndexForServerMessage(list: readonly MessageRecord[], seq: number): number {
  // 与 store listMessages 顺序一致：服务端消息按 seq 升序在前，本地待发（seq=null）在后。
  for (let index = 0; index < list.length; index += 1) {
    const current = messageSeq(list[index]!);
    if (current === null) return index;
    if (current > seq) return index;
  }
  return list.length;
}

/**
 * 把 incoming 合并进当前消息列表：
 * - 已有消息按 localId / messageId / clientMessageId 匹配后原地替换（保持位置与其余项引用）；
 * - 新服务端消息按 seq 有序插入；早于当前已加载窗口下界的旧消息忽略；
 * - 新本地待发消息（seq=null）追加到末尾；
 * - `detached`（搜索跳转游离窗口）时只更新窗口内已有消息，不插入新消息。
 * 没有任何变化时返回原数组引用。
 */
export function mergeMessages(
  current: readonly MessageRecord[],
  incoming: readonly MessageRecord[],
  options: { detached?: boolean } = {},
): MessageRecord[] {
  let next: MessageRecord[] | null = null;
  for (const message of incoming) {
    const list: readonly MessageRecord[] = next === null ? current : next;
    const index = findMessageIndex(list, message);
    if (index >= 0) {
      const existing = list[index]!;
      if (!sameMessageRecord(existing, message) && !isStaleMessageUpdate(existing, message)) {
        if (existing.seq === null && message.seq !== null) {
          // 本地待发（seq=null）确认后拿到 seq：按有序位置重新插入，避免与已同步的
          // 较新服务端消息顺序冲突（例如待发期间先收到了 seq=3，确认 seq=2 时排到它前面）。
          const without = list.filter((_, itemIndex) => itemIndex !== index);
          const insertAt = insertionIndexForServerMessage(without, message.seq);
          const reordered = [...without];
          reordered.splice(insertAt, 0, message);
          next = reordered;
        } else {
          if (next === null) next = [...list];
          next[index] = message;
        }
      }
      continue;
    }
    if (options.detached === true) continue;
    if (message.seq === null) {
      if (next === null) next = [...list];
      next.push(message);
      continue;
    }
    const serverSeqs = list.map((item) => item.seq).filter((seq): seq is number => seq !== null);
    if (serverSeqs.length > 0 && message.seq < Math.min(...serverSeqs)) {
      // 比已加载窗口更早的消息：不进当前列表，避免打乱窗口。
      continue;
    }
    if (next === null) next = [...list];
    next.splice(insertionIndexForServerMessage(next, message.seq), 0, message);
  }
  return next ?? (current as MessageRecord[]);
}

/** 按消息增量更新会话摘要（lastSeq / lastReadSeq / unreadCount / lastMessageAt 等）。 */
export function applyMessageToConversation(
  conversation: ConversationRecord,
  message: MessageRecord,
  selfUserId: string | null,
): ConversationRecord {
  let changed = false;
  let lastSeq = conversation.lastSeq;
  let lastReadSeq = conversation.lastReadSeq;
  let lastMessageAt = conversation.lastMessageAt;
  let lastMessageId = conversation.lastMessageId;
  let syncedSeq = conversation.syncedSeq;
  let updatedAt = conversation.updatedAt;

  if (message.updatedAt > updatedAt) {
    updatedAt = message.updatedAt;
    changed = true;
  }
  if (message.seq !== null) {
    const isLatest = message.seq >= conversation.lastSeq;
    if (message.seq > lastSeq) {
      lastSeq = message.seq;
      changed = true;
    }
    if (isLatest && message.messageId !== null && message.messageId !== lastMessageId) {
      lastMessageId = message.messageId;
      changed = true;
    }
    if (
      isLatest &&
      message.createdAtServer !== null &&
      (lastMessageAt === null || message.createdAtServer > lastMessageAt)
    ) {
      lastMessageAt = message.createdAtServer;
      changed = true;
    }
    if (
      selfUserId !== null &&
      message.senderUserId === selfUserId &&
      message.recalledAt === null &&
      message.seq > lastReadSeq
    ) {
      lastReadSeq = message.seq;
      changed = true;
    }
    // 与 store 口径一致：已知服务端消息的最大 seq。
    if (message.seq > syncedSeq) {
      syncedSeq = message.seq;
      changed = true;
    }
  }
  const unreadCount = Math.max(0, lastSeq - lastReadSeq);
  if (!changed && unreadCount === conversation.unreadCount) return conversation;
  return {
    ...conversation,
    lastSeq,
    lastReadSeq,
    unreadCount,
    lastMessageAt,
    lastMessageId,
    syncedSeq,
    updatedAt,
  };
}

/** 按 store 口径（服务端最新消息在前，但本地待发消息作为预览末尾项）推导单会话最新预览。 */
export function nextPreviewForMessage(
  preview: MessageRecord | null,
  message: MessageRecord,
): MessageRecord | null {
  if (preview === null) return message;
  if (isSameMessage(preview, message)) {
    return isStaleMessageUpdate(preview, message) ? preview : message;
  }
  if (message.seq === null) {
    // 本地待发消息作为预览末尾项；即使预览已是服务端消息也显示新待发。
    return message;
  }
  if (preview.seq === null) return preview;
  if (message.seq > preview.seq) return message;
  if (message.seq < preview.seq) return preview;
  return isStaleMessageUpdate(preview, message) ? preview : message;
}

/** 会话记录内容是否相同（用于 loadLocal 复用未变化的对象引用，避免左栏整批重算）。 */
export function sameConversationRecord(a: ConversationRecord, b: ConversationRecord): boolean {
  if (a === b) return true;
  return (
    a.conversationId === b.conversationId &&
    a.type === b.type &&
    a.title === b.title &&
    a.avatarUrl === b.avatarUrl &&
    a.ownerUserId === b.ownerUserId &&
    a.announcement === b.announcement &&
    a.status === b.status &&
    a.lastSeq === b.lastSeq &&
    a.lastMessageAt === b.lastMessageAt &&
    a.lastMessageId === b.lastMessageId &&
    a.lastReadSeq === b.lastReadSeq &&
    a.unreadCount === b.unreadCount &&
    a.mutedUntil === b.mutedUntil &&
    a.syncedSeq === b.syncedSeq &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt
  );
}

/** 成员记录内容是否相同。 */
export function sameMemberRecord(a: MemberRecord, b: MemberRecord): boolean {
  if (a === b) return true;
  return (
    a.conversationId === b.conversationId &&
    a.userId === b.userId &&
    a.role === b.role &&
    a.status === b.status &&
    a.displayName === b.displayName &&
    a.avatarUrl === b.avatarUrl &&
    a.lastReadSeq === b.lastReadSeq &&
    a.joinedAt === b.joinedAt &&
    (a.joinedSeq ?? null) === (b.joinedSeq ?? null)
  );
}

/** 成员列表按项比较：内容一致时返回原数组引用。 */
export function reuseMemberList(
  previous: readonly MemberRecord[] | undefined,
  next: readonly MemberRecord[],
): MemberRecord[] {
  if (previous === undefined || previous.length !== next.length) return [...next];
  for (let index = 0; index < next.length; index += 1) {
    if (!sameMemberRecord(previous[index]!, next[index]!)) return [...next];
  }
  return previous as MemberRecord[];
}

/** 会话列表按项比较：内容与顺序都未变时返回原数组引用。 */
export function reuseConversationList(
  previous: readonly ConversationRecord[],
  next: readonly ConversationRecord[],
): ConversationRecord[] {
  if (previous.length === next.length) {
    let allSame = true;
    for (let index = 0; index < next.length; index += 1) {
      const before = previous[index]!;
      const after = next[index]!;
      if (before !== after && !sameConversationRecord(before, after)) {
        allSame = false;
        break;
      }
    }
    if (allSame) return previous as ConversationRecord[];
  }
  return next.map((item) => {
    const before = previous.find((existing) => existing.conversationId === item.conversationId);
    return before !== undefined && sameConversationRecord(before, item) ? before : item;
  });
}

/** 按消息增量更新左栏预览映射；没有变化时返回原对象引用。 */
export function applyMessagesToPreviews<T extends Record<string, MessageRecord | null | undefined>>(
  previews: T,
  messages: readonly MessageRecord[],
): T {
  let next: Record<string, MessageRecord | null | undefined> | null = null;
  for (const message of messages) {
    const conversationId = message.conversationId;
    const previous = (next ?? previews)[conversationId] ?? null;
    const updated = nextPreviewForMessage(previous, message);
    if (updated !== previous) {
      if (next === null) next = { ...previews };
      next[conversationId] = updated;
    }
  }
  return (next ?? previews) as T;
}

/**
 * 重整预览映射：逐键优先复用旧的消息 / 对象引用，全部未变时返回原映射引用，
 * 让 loadLocal 重建后左栏不因新对象触发整批重算。
 */
export function reusePreviews(
  previous: Readonly<Record<string, MessageRecord | null | undefined>>,
  next: Readonly<Record<string, MessageRecord | null>>,
): Record<string, MessageRecord | null> {
  let same = Object.keys(previous).length === Object.keys(next).length;
  const result: Record<string, MessageRecord | null> = {};
  for (const key of Object.keys(next)) {
    const before = previous[key];
    const current = next[key] ?? null;
    if (before === current) {
      result[key] = before;
      continue;
    }
    if (before !== undefined && before !== null && current !== null) {
      if (sameMessageRecord(before, current)) {
        result[key] = before;
        continue;
      }
    }
    if (before === null && current === null) {
      result[key] = before;
      continue;
    }
    same = false;
    result[key] = current;
  }
  return same ? (previous as Record<string, MessageRecord | null>) : result;
}
