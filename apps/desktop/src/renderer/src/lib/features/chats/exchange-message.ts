import type { Conversation, Delegation, Message } from '@kepcup/shared';

/**
 * 反向跨实例委派（团队 Bot → 本机 Bot）的隐藏配对会话：远端发起 Bot 不在
 * 本地通讯录（且 id 可能与本地同 id Bot 撞），名字由委派行的 `remotePeerName`
 * 兜底，头像回退通用占位。纯函数，node 环境直接单测。
 */
export interface ExchangeRemotePeer {
  /** 远端发起 Bot 的 id（配对会话里该 Bot 发出的消息 senderBotId 就是它）。 */
  botId: string;
  /** 本机执行方 Bot 的 id（配对会话里本机一侧）。 */
  localBotId: string;
  name: string;
  serverName: string | null;
}

/**
 * 按配对会话 id 从委派行里找出该会话的远端发起 Bot（仅
 * `remoteDirection === 'inbound'` 且 `exchangeConversationId` 命中）。
 * 没有命中返回 null（本地配对会话走原路径）。
 */
export function exchangeRemotePeerOf(
  rows: Iterable<
    Pick<
      Delegation,
      | 'exchangeConversationId'
      | 'remoteDirection'
      | 'fromBotId'
      | 'toBotId'
      | 'remotePeerName'
      | 'remoteServerName'
    >
  >,
  conversationId: string,
): ExchangeRemotePeer | null {
  if (conversationId.length === 0) return null;
  for (const row of rows) {
    if (row.remoteDirection !== 'inbound' || row.exchangeConversationId !== conversationId)
      continue;
    const name = row.remotePeerName?.trim() ?? '';
    return {
      botId: row.fromBotId,
      localBotId: row.toBotId,
      name: name.length > 0 ? name : row.fromBotId,
      serverName: row.remoteServerName ?? null,
    };
  }
  return null;
}

/**
 * Bot↔Bot 会话（`bot_direct`）的消息形态（v2.3 / D157）：按每条消息的
 * `senderBotId` 分侧——`fromBotId` 在右（用户样式气泡）、`toBotId` 在左
 * （Bot 样式气泡）；两侧都带 Bot 头像与名称（同一 Bot 连续消息只有第一条
 * 带头像 / 名称，由 MessageList 的 merge.above 断开）。
 *
 * 历史单轮交换会话里 `fromBotId` 是发起方 A、`toBotId` 是执行方 B；D157
 * 持久配对会话里两列按字典序存储（方向由消息的 sender 决定），但左右两侧
 * 仍是固定的「fromBotId 右 / toBotId 左」——每个 Bot 永远在同一侧。
 * 本模块只对 `bot_direct` 返回形态，其余会话返回 null（走普通用户 / Bot 形态）。
 */
export interface ExchangeMessageShape {
  /** issuer = fromBotId 侧（右侧用户样式）；executor = toBotId 侧（左侧 Bot 样式）。 */
  side: 'issuer' | 'executor';
}

/**
 * Bot↔Bot 消息列表的头像列：头像 40px（size-10）+ 行内 gap 8px（gap-2）。
 * 消息行（ChatMessageRow）与消息流里的其它元素（卡片 / 系统提示 / 状态行）
 * 共用这组类，非消息行元素用同尺寸占位 + 同一个 gap 让出头像列，左缘才能
 * 与气泡列对齐。
 */
export const EXCHANGE_AVATAR_SIZE_CLASS = 'size-10';
export const EXCHANGE_AVATAR_SPACER_CLASS = 'size-10 shrink-0';
export const EXCHANGE_ROW_GAP_CLASS = 'gap-2';

/** 是否为 Bot↔Bot 会话（`bot_direct`）。 */
export function isExchangeConversation(
  conversation: Pick<Conversation, 'type'> | null | undefined,
): boolean {
  return conversation?.type === 'bot_direct';
}

export function exchangeMessageShape(
  conversation: Pick<Conversation, 'type' | 'fromBotId'> | null | undefined,
  message: Message,
): ExchangeMessageShape | null {
  if (conversation?.type !== 'bot_direct') return null;
  // 只有文本气泡参与左右形态；任务卡等居中卡片与系统 pill 由 MessageBubble
  // 的专属分支渲染，不进 ChatMessageRow。
  if (message.senderType !== 'bot' || message.kind !== 'text') return null;
  if (message.senderBotId !== null && message.senderBotId === (conversation.fromBotId ?? '')) {
    return { side: 'issuer' };
  }
  return { side: 'executor' };
}

/**
 * 团队上下文的用户消息分侧（T5 步骤 4，62.04 §3/§7）：dm / 项目组里
 * `senderType==='user'` 的消息按发送主体（`senderPrincipalId`）判左右——
 * 自己在右（普通用户气泡），其他成员在左（带发送人名与成员头像）。
 *
 * 休眠语义：`teamActive` 为 false（未连接团队服务器）时恒返回 null，调用方
 * 保持既有 `senderType` 判定，行为逐字节不变。分身代回（origin='avatar'）的
 * 消息 senderPrincipalId 是成员本人，天然落在自己的右侧。
 */
export interface TeamMessageSide {
  side: 'self' | 'peer';
  /** 发送主体 id（`senderPrincipalId`；缺失时按自己处理）。 */
  principalId: string | null;
  /** 发送人显示名快照（senderName；缺失回落名册 / 主体 id，由调用方决定）。 */
  senderName: string | null;
}

export function teamMessageSide(
  teamActive: boolean,
  selfMemberId: string | null | undefined,
  message: Message,
): TeamMessageSide | null {
  if (!teamActive || message.senderType !== 'user') return null;
  const principalId = message.senderPrincipalId ?? null;
  if (principalId === null || (selfMemberId !== null && principalId === selfMemberId)) {
    return { side: 'self', principalId, senderName: message.senderName ?? null };
  }
  return { side: 'peer', principalId, senderName: message.senderName ?? null };
}

/**
 * 分身徽标的数据（T5 只渲染，为 T10 离开态分身预留，62.06）：`origin==='avatar'`
 * 的用户消息带代回 Bot 名，气泡下方标「分身 · {botName}」。非分身消息返回 null。
 */
export function avatarOriginBotName(message: Message): string | null {
  if (message.senderType !== 'user') return null;
  const content = message.content as { origin?: string; avatar?: { botName?: unknown } };
  if (content.origin !== 'avatar') return null;
  const botName = content.avatar?.botName;
  return typeof botName === 'string' && botName.length > 0 ? botName : null;
}
