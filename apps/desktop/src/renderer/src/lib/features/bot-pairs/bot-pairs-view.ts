import type { Conversation } from '@kepcup/shared';

/**
 * Bot↔Bot 持久配对会话（D157）的纯逻辑：列表项形状、排序、处理中判定、
 * 详情视图状态机与时间格式。响应式 store 在 stores/bot-pairs.svelte.ts，
 * 纯函数在 node 环境直接单测。
 */
export interface BotPairItem {
  conversation: Conversation;
  /** 当前进行中（submitted / working / awaiting_tasks）的委托数。 */
  activeDelegationCount: number;
}

export type BotPairViewState = 'unavailable' | 'loading' | 'empty' | 'messages';

/**
 * 设置 → 通用 →「显示数字员工之间的对话」的当前生效值：默认关闭，
 * 旧配置没有该字段时按关闭处理；只有显式打开才在左栏显示 Bot↔Bot 对话分组。
 */
export function showBotPairsSetting(
  settings: { showBotPairs?: boolean } | null | undefined,
): boolean {
  return settings?.showBotPairs === true;
}

/**
 * 左栏空态判定：管家会话（开启显示时）、其它会话，以及「显示数字员工之间的对话」
 * 打开时的配对会话——都不存在才按空列表处理（不残留空组 / 分隔线）。
 */
export function sidebarHasVisibleConversations(input: {
  butlerCount: number;
  otherCount: number;
  showBotPairs: boolean;
  pairCount: number;
}): boolean {
  return (
    input.butlerCount > 0 || input.otherCount > 0 || (input.showBotPairs && input.pairCount > 0)
  );
}

/** 最近活动时间：最后一条消息，没有消息时用创建时间。 */
export function pairActivityOf(item: {
  conversation: Pick<Conversation, 'lastMessageAt' | 'createdAt'>;
}): number {
  const at = item.conversation.lastMessageAt ?? item.conversation.createdAt ?? 0;
  return Number.isFinite(at) ? at : 0;
}

/** 按最近活动时间倒序（稳定：时间相同保持传入顺序）。 */
export function sortBotPairs(items: readonly BotPairItem[]): BotPairItem[] {
  return [...items].sort((a, b) => pairActivityOf(b) - pairActivityOf(a));
}

/**
 * 配对会话的两个参与者（D157：`fromBotId` / `toBotId` 按字典序存储）。
 * 缺失任一方（异常数据）返回 null，调用方退化为显示 id。
 */
export function pairParticipantIds(
  conversation: Pick<Conversation, 'fromBotId' | 'toBotId'>,
): [string, string] | null {
  const from = conversation.fromBotId ?? '';
  const to = conversation.toBotId ?? '';
  if (from.length === 0 || to.length === 0) return null;
  return [from, to];
}

/** 是否有进行中的委托或正在执行的轮次（左栏「处理中」标记）。 */
export function isPairProcessing(item: BotPairItem): boolean {
  return item.activeDelegationCount > 0 || (item.conversation.runningBotIds?.length ?? 0) > 0;
}

/** 详情视图正文状态：会话缺失 / 加载中 / 空 / 有消息。 */
export function pairViewState(input: {
  hasConversation: boolean;
  openSettled: boolean;
  openFailed: boolean;
  messageCount: number;
}): BotPairViewState {
  if (!input.hasConversation || input.openFailed) return 'unavailable';
  if (!input.openSettled) return 'loading';
  return input.messageCount > 0 ? 'messages' : 'empty';
}

/**
 * 左栏时间：当天显示 HH:mm，当年显示 M/D，跨年显示 YYYY/M/D（本地时区）。
 * 纯数字格式，不依赖 i18n 词条。
 */
export function formatPairTime(at: number | null | undefined, now: number = Date.now()): string {
  if (at === null || at === undefined || !Number.isFinite(at) || at <= 0) return '';
  const date = new Date(at);
  const current = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, '0');
  if (
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  ) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (date.getFullYear() === current.getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
