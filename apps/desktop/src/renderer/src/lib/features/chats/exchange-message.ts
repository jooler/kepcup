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

/** 配对会话的左右侧：issuer = fromBotId 侧（右，用户样式）；executor = toBotId 侧（左，Bot 样式）。 */
export type ExchangeSide = 'issuer' | 'executor';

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
  side: ExchangeSide;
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

/**
 * 某个 Bot 在配对会话里的固定一侧（fromBotId 右 / toBotId 左）。非 bot_direct、
 * botId 为空或不在会话双方里返回 null。
 */
export function exchangeBotSide(
  conversation: Pick<Conversation, 'type' | 'fromBotId' | 'toBotId'> | null | undefined,
  botId: string | null | undefined,
): ExchangeSide | null {
  if (conversation?.type !== 'bot_direct') return null;
  if (botId === null || botId === undefined || botId.length === 0) return null;
  if (botId === (conversation.fromBotId ?? '')) return 'issuer';
  if (botId === (conversation.toBotId ?? '')) return 'executor';
  return null;
}

export function exchangeMessageShape(
  conversation: Pick<Conversation, 'type' | 'fromBotId' | 'toBotId'> | null | undefined,
  message: Message,
): ExchangeMessageShape | null {
  if (conversation?.type !== 'bot_direct') return null;
  // 只有文本气泡走 ChatMessageRow 的消息行形态；卡片 / 系统事件由 MessageBubble
  // 的专属分支渲染，按发起方对齐见 exchangeCardOwnerBotId / exchangeCardRowClass。
  if (message.senderType !== 'bot' || message.kind !== 'text') return null;
  // 与卡片同一个侧向判定：查不到（senderBotId 为空 / 不在双方内）时按左侧 Bot 处理。
  return { side: exchangeBotSide(conversation, message.senderBotId) ?? 'executor' };
}

/**
 * 配对会话卡片 / 系统事件「谁拉起的就靠哪边」的查询依赖（由 MessageBubble
 * 注入对应 store 的读操作；纯函数，便于单测）。
 */
export interface ExchangeCardOwnerLookups {
  /** 任务卡：任务所属 Bot（tasks.viewOf(taskId, source)?.botId）。 */
  taskBotId?: (taskId: string) => string | null | undefined;
  /** 审批卡：发起审批的 Bot（approvals[approvalId]?.botId）。 */
  approvalBotId?: (approvalId: string) => string | null | undefined;
  /** 委派卡：委派行的双方（delegations.byId[delegationId]）。 */
  delegationParties?: (
    delegationId: string,
  ) => { fromBotId?: string | null; toBotId?: string | null } | null | undefined;
  /** 监看卡：监看所属 Bot（watches.get(watchId, source)?.botId）。 */
  watchBotId?: (watchId: string) => string | null | undefined;
  /** 触发器卡：触发器所属 Bot（triggers.get(triggerId, source)?.botId）。 */
  triggerBotId?: (triggerId: string) => string | null | undefined;
}

function nonEmptyBotId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * 卡片 / 系统事件消息的发起方 Bot（bot_direct 配对会话据此决定靠哪边）。
 * 写入时已给卡片带上 `content.ownerBotId` 发起方快照（任务 / 监看 / 触发器 /
 * 委派 / 审批卡），优先读它（冷缓存首帧就能定侧）；旧卡没有快照时再回退：
 * 任务卡看任务所属 Bot（启动任务的 Bot）；展示卡 / 组件卡 / 应用卡取描述符
 * 自带的 botId；审批卡、委派卡、监看卡、触发器卡查各自 store；提问卡、定时卡、
 * 移交记录、对话内设置卡取载荷里的 Bot id。外部入站（邮件 / IM）、纯系统提示
 * 等没有明确发起方的返回 null（保持现状左对齐）。
 */
export function exchangeCardOwnerBotId(
  message: Pick<Message, 'kind' | 'content' | 'taskId'>,
  lookups: ExchangeCardOwnerLookups = {},
): string | null {
  const content = message.content as Record<string, unknown>;
  if (message.kind === 'card') {
    // 写入时固化的发起方快照优先（旧卡无此字段 → 回退到描述符 / store 查询）。
    const snapshot = nonEmptyBotId(content.ownerBotId);
    if (snapshot !== null) return snapshot;
    const cardType = nonEmptyBotId(content.cardType) ?? '';
    switch (cardType) {
      case 'task': {
        const taskId = nonEmptyBotId(content.runId) ?? nonEmptyBotId(message.taskId);
        return taskId === null ? null : (lookups.taskBotId?.(taskId) ?? null);
      }
      case 'present':
        return nonEmptyBotId((content.present as { botId?: unknown } | undefined)?.botId);
      case 'mcp_app':
        return nonEmptyBotId((content.appUi as { botId?: unknown } | undefined)?.botId);
      case 'bot_widget':
        return nonEmptyBotId((content.widget as { botId?: unknown } | undefined)?.botId);
      case 'watch': {
        const watchId = nonEmptyBotId(content.watchId);
        return watchId === null ? null : (lookups.watchBotId?.(watchId) ?? null);
      }
      case 'trigger': {
        const triggerId = nonEmptyBotId(content.triggerId);
        return triggerId === null ? null : (lookups.triggerBotId?.(triggerId) ?? null);
      }
      case 'delegation_sent':
      case 'delegation_received':
      case 'delegation_result': {
        const delegationId = nonEmptyBotId(content.delegationId);
        const parties =
          delegationId === null ? null : (lookups.delegationParties?.(delegationId) ?? null);
        if (parties === null || parties === undefined) return null;
        return cardType === 'delegation_received'
          ? nonEmptyBotId(parties.toBotId)
          : nonEmptyBotId(parties.fromBotId);
      }
      default: {
        // 审批卡的 cardType 是审批 kind（tool / command / egress …，无法白名单枚举），
        // 默认分支按「带非空 approvalId 即审批卡」兜底：其它卡（mail / im / resolution
        // 等）的 approvalId 缺省为空串，不会走到这里取发起方。
        const approvalId = nonEmptyBotId(content.approvalId);
        return approvalId === null ? null : (lookups.approvalBotId?.(approvalId) ?? null);
      }
    }
  }
  if (message.kind === 'system_event') {
    const event = nonEmptyBotId(content.event) ?? '';
    switch (event) {
      case 'task_question':
        return nonEmptyBotId(content.taskBotId);
      case 'conversation_question':
        return nonEmptyBotId(content.questionBotId);
      case 'schedule_created':
        return nonEmptyBotId((content.schedule as { botId?: unknown } | undefined)?.botId);
      case 'schedule_offer':
        return nonEmptyBotId((content.offer as { botId?: unknown } | undefined)?.botId);
      case 'bot_handover':
      case 'bot_handed_over':
        return nonEmptyBotId((content.handover as { fromBotId?: unknown } | undefined)?.fromBotId);
      case 'setting_card':
        return nonEmptyBotId((content.setting as { botId?: unknown } | undefined)?.botId);
      default:
        return null;
    }
  }
  return null;
}

/**
 * 非消息行（卡片 / 系统事件）在 bot_direct 里的行容器类：发起方在 fromBotId
 * 侧（右）时镜像消息行（flex-row-reverse，头像列在右）；在 toBotId 侧（左）
 * 或判定不了时保持原有左对齐类。full = 原先带 w-full 的分支（提问 / 定时 /
 * 设置等）。非 bot_direct 会话 side 恒为 null，样式逐字不变。
 */
export function exchangeCardRowClass(
  side: ExchangeSide | null,
  options: { full?: boolean } = {},
): string {
  if (side === 'issuer') return `flex w-full flex-row-reverse ${EXCHANGE_ROW_GAP_CLASS} py-1`;
  return options.full === true
    ? `flex w-full ${EXCHANGE_ROW_GAP_CLASS} py-1`
    : `flex ${EXCHANGE_ROW_GAP_CLASS} py-1`;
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
