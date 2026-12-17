import type { CoreLogger } from '../infra/logger.js';
import type {
  ChannelDeliverResult,
  ChannelRoutingAdapter,
  ChannelRoutingCandidate,
  ChannelRoutingEarlierPage,
  ChannelRoutingInbound,
} from '../routing/adapter.js';
import type { ImService } from './service.js';

/**
 * IM 通道路由适配器（D156）：把 {@link ChannelRoutingService} 的通用决策循环接到
 * IM 服务上——候选 Bot 来自当前账号的绑定集合（经有效启用集过滤），历史来自
 * im_history，投递复用 ImService 的 #fanOutBinding（im_alert 管道）。以后其它
 * 通讯插件声明 routing:'agent' 时实现同接口的另一份 adapter 即可。
 */
export function createImRoutingAdapter(deps: {
  im: ImService;
  logger: CoreLogger;
}): ChannelRoutingAdapter {
  const { im } = deps;
  return {
    channel: 'im',

    async channelLabel(accountId: string): Promise<string> {
      const account = await im.store.get(accountId);
      return account?.label ?? accountId;
    },

    async candidates(accountId: string): Promise<ChannelRoutingCandidate[]> {
      return await im.routingCandidates(accountId);
    },

    async inbound(accountId: string, msgId: string): Promise<ChannelRoutingInbound | null> {
      const row = await im.routingInbound(accountId, msgId);
      return row === null
        ? null
        : {
            msgId,
            seq: row.seq,
            text: row.text,
            createdAt: row.createdAt,
            routedBotId: row.routedBotId,
          };
    },

    async recentRounds(accountId: string, maxRounds: number, excludeMsgId?: string) {
      return await im.routingRecentRounds(accountId, maxRounds, excludeMsgId);
    },

    async earlierRounds(
      accountId: string,
      beforeSeq: number,
      maxRounds: number,
    ): Promise<ChannelRoutingEarlierPage> {
      return await im.routingEarlierRounds(accountId, beforeSeq, maxRounds);
    },

    async deliver(accountId: string, botId: string, msgId: string): Promise<ChannelDeliverResult> {
      return await im.deliverRouted(accountId, botId, msgId);
    },

    async lastBot(accountId: string): Promise<string | null> {
      return await im.routingLastBot(accountId);
    },
  };
}
