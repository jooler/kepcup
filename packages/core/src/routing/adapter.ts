import type { ImHistoryRound } from '@kepcup/shared';

/**
 * 通道路由适配器（D156，docs/design/54-im-channel.md）：core 预置的后台路由
 * Agent 与具体通讯插件（微信等）之间的唯一接口。
 *
 * 路由 Agent 本身不认识「微信」——它只通过这个接口拿候选 Bot、读通道历史、
 * 投递消息。以后接入其它通讯插件（声明 `routing:'agent'`）时实现自己的
 * adapter 并注册到 {@link ChannelRoutingService} 即可复用同一套决策循环。
 */

export interface ChannelRoutingCandidate {
  id: string;
  name: string;
  bio: string;
  expertise: string;
  responsibilities: string;
}

export interface ChannelRoutingInbound {
  msgId: string;
  /** 通道历史序号（用于「是否还有更早历史」的定位）。 */
  seq: number;
  text: string;
  createdAt: number;
  /** 入站行已路由到的 Bot（null = 尚未路由；用于按消息幂等短路）。 */
  routedBotId: string | null;
}

/**
 * 投递失败原因：
 * - rate_limited = 终止性，不得改投其他 Bot；
 * - unavailable = 可改选其他候选；
 * - already_routed = 消息已由另一 Bot 占用（routedBotId 为实际接收方）；
 *   不是本次请求的投递成功，也不得改投或覆盖。
 */
export type ChannelDeliverFailureReason = 'rate_limited' | 'unavailable' | 'already_routed';

export interface ChannelDeliverResult {
  delivered: boolean;
  reason?: ChannelDeliverFailureReason | undefined;
  /** 消息实际被投递到的 Bot（幂等短路 / 并发先到时可不同于请求的 botId）。 */
  routedBotId?: string | null | undefined;
}

export interface ChannelRoutingEarlierPage {
  rounds: ImHistoryRound[];
  /** 更早一页的游标（本轮最早 seq）；没有更早条目时为 null。 */
  nextBeforeSeq: number | null;
  hasMore: boolean;
}

export interface ChannelRoutingAdapter {
  /** 通道种类（job payload 的 channel 字段，如 'im'）。 */
  readonly channel: string;
  /** 账号的展示标签（用于提示与日志，如微信账号 label）。 */
  channelLabel(accountId: string): Promise<string>;
  /** 当前可路由的候选 Bot（按绑定先后；只含有效启用集内、active 的 Bot）。 */
  candidates(accountId: string): Promise<ChannelRoutingCandidate[]>;
  inbound(accountId: string, msgId: string): Promise<ChannelRoutingInbound | null>;
  /** 最近 `maxRounds` 轮；`excludeMsgId` 非空时排除这条入站消息（避免与当前新消息重复）。 */
  recentRounds(
    accountId: string,
    maxRounds: number,
    excludeMsgId?: string,
  ): Promise<ImHistoryRound[]>;
  earlierRounds(
    accountId: string,
    beforeSeq: number,
    maxRounds: number,
  ): Promise<ChannelRoutingEarlierPage>;
  /** 把消息投递给指定 Bot（复用该通道的投递管道；按消息幂等）。 */
  deliver(accountId: string, botId: string, msgId: string): Promise<ChannelDeliverResult>;
  /** 最近一次成功路由到的 Bot（兜底首选；从未成功 = null）。 */
  lastBot(accountId: string): Promise<string | null>;
}

export interface ChannelRouteJobPayload {
  channel: string;
  accountId: string;
  msgId: string;
}

export function parseChannelRoutePayload(json: string): ChannelRouteJobPayload | null {
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (
      typeof raw.channel !== 'string' ||
      typeof raw.accountId !== 'string' ||
      typeof raw.msgId !== 'string'
    ) {
      return null;
    }
    return { channel: raw.channel, accountId: raw.accountId, msgId: raw.msgId };
  } catch {
    return null;
  }
}
