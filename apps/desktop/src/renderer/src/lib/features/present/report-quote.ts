import type { PresentReportListItem } from '@kepcup/shared';
import type { SourceId } from '$lib/rpc/connections.svelte';
import type { ComposerReplyRef } from '../chats/composer-draft-persist';
import { formatReportCardText, type ReportCardTextLabels } from './report-card';

/**
 * 右栏「产物 → 报告」报告卡片的「引用」（2027-01-02）——与对话里对 report 报告卡点
 * 「引用」同一口径（与 components 无关的纯逻辑，便于 node 单测）：
 * - 引用快照的正文用 `formatReportCardText` 生成（与 `quoteSourceOfMessage` 对 report
 *   卡走的是同一个格式化函数），发送者取发卡 Bot（列表按 present.botId 过滤得到）；
 * - 引用只接受「当前打开的会话就是报告所在会话」：core 的引用标注
 *   （`conversation.ts` 的 `renderReplySuffix`）对跨会话 replyTo 只保留 id、不带正文，
 *   跨会话引用无法把报告内容带给模型，因此按来源会话区分可用性；
 * - 交换会话（`bot_direct`）没有输入框，与对话内报告卡同口径不提供引用。
 */

export type ReportQuoteState = 'ready' | 'hidden' | 'other-conversation' | 'no-conversation';

export interface ReportQuoteStateInput {
  /** 当前打开的会话 id；未打开任何会话为 null / undefined。 */
  activeConversationId: string | null | undefined;
  /** 当前会话是否为 Bot↔Bot 交换会话（没有输入框）。 */
  exchange: boolean;
  /** 报告所在会话 id。 */
  reportConversationId: string;
}

/** 报告卡片「引用」的可用性：ready 可点 / hidden 不渲染 / 其余禁用并提示原因。 */
export function reportQuoteState(input: ReportQuoteStateInput): ReportQuoteState {
  const active = input.activeConversationId ?? null;
  if (active === null || active === '') return 'no-conversation';
  if (input.exchange) return 'hidden';
  if (input.reportConversationId !== active) return 'other-conversation';
  return 'ready';
}

export interface ReportQuoteReplyInput {
  item: PresentReportListItem;
  /** 发卡 Bot id（右栏「报告」按 present.botId 过滤，即当前面板的 Bot）。 */
  botId: string;
  /** 引用所属来源（与当前会话同源，避免被输入框草稿判为外来引用）。 */
  source: SourceId;
  labels: ReportCardTextLabels;
}

/**
 * 把右栏报告条目转成输入框的引用快照（`ComposerReplyRef`）：字段与对话内对 report
 * 卡调 `ChatSession.startReply` 得到的快照逐项一致——id 是报告卡消息 id、senderType
 * 为 system、senderBotId 为发卡 Bot、正文是报告可读文本（标题 / 摘要 / 编号分节 / 结论）。
 * 发送时只回传 id，core 按 id 解析引用目标；预览沿用 Composer 同一套截断与发送者展示。
 */
export function reportQuoteReply(input: ReportQuoteReplyInput): ComposerReplyRef {
  const { item, botId, source, labels } = input;
  const text = formatReportCardText(
    {
      title: item.report.title,
      summary: item.report.summary,
      sections: item.report.sections.map((section) => ({
        heading: section.heading,
        body: section.body,
      })),
      ...(item.report.conclusion !== undefined ? { conclusion: item.report.conclusion } : {}),
      presenterBotId: botId,
    },
    labels,
  );
  return {
    id: item.messageId,
    senderType: 'system',
    senderBotId: botId,
    text,
    source,
  };
}
