import type { Message } from '@kepcup/shared';
import {
  reportCardPresenterBotId,
  reportCardTextOfMessage,
  type ReportCardTextLabels,
} from '../present/report-card';
import { unescapeEscapedUrlMarkdown } from './user-markdown';
import type { ComposerReplyRef } from './composer-draft-persist';

/**
 * 引用消息的文本与发送者（普通消息 = 正文 + senderBotId，与历史行为一致；
 * report 展示卡 = 卡片可读文本 + 发卡 Bot）。Composer 引用预览、消息引用块、
 * session.startReply 共用这一口径，保证引用报告卡与引用普通消息格式一致。
 */
export interface QuoteSource {
  text: string;
  senderBotId: string | null;
}

export function quoteSourceOfMessage(message: Message, labels: ReportCardTextLabels): QuoteSource {
  const text =
    'text' in message.content && typeof message.content.text === 'string'
      ? message.content.text
      : (reportCardTextOfMessage(message, labels) ?? '');
  return {
    text,
    senderBotId: message.senderBotId ?? reportCardPresenterBotId(message),
  };
}

/** 引用行 / 引用预览的文本截断上限（引用块只是指引，全文在消息里）。 */
export const QUOTE_PREVIEW_CHARS = 60;

/** 引用块预览文本：与消息 / 草稿引用同一截断口径。 */
export function quotePreviewText(text: string): string {
  // 历史消息里旧链路会把 URL 里的 `_` 存成 `\_`，预览不走 markdown 渲染，
  // 这里先还原 URL 片段再截断（新消息 URL 本就原样，无影响）。
  return unescapeEscapedUrlMarkdown(text).slice(0, QUOTE_PREVIEW_CHARS);
}

/**
 * 引用发送者显示名（非用户消息）：有 senderBotId 用 Bot 名；否则只在
 * report 卡片时回落「报告」（旧卡缺 botId），其它 system 消息保持空串。
 * Composer 引用预览与消息引用块共用同一口径。
 */
export function quoteSenderLabel(input: {
  senderBotId: string | null;
  isReportCard: boolean;
  botName: (botId: string) => string;
  reportLabel: string;
}): string {
  if (input.senderBotId !== null) return input.botName(input.senderBotId);
  return input.isReportCard ? input.reportLabel : '';
}

/**
 * 被引用目标不在当前加载窗口（PAGE_SIZE=60）时的引用行回退：用引用时留下的
 * 快照（右栏「报告」可引用早于窗口的报告）渲染发送者名与预览文本；没有快照
 * 返回 null，由消息行退化为占位提示。与 `quotedName` / `quotedPreviewText` 同口径。
 */
export function quotedSnapshotLine(
  snapshot: ComposerReplyRef | null,
  deps: {
    userDisplayName: string;
    botName: (botId: string) => string;
    reportLabel: string;
  },
): { name: string; text: string } | null {
  if (snapshot === null) return null;
  const name =
    snapshot.senderType === 'user'
      ? deps.userDisplayName
      : quoteSenderLabel({
          senderBotId: snapshot.senderBotId,
          isReportCard: snapshot.senderType === 'system',
          botName: deps.botName,
          reportLabel: deps.reportLabel,
        });
  return { name, text: quotePreviewText(snapshot.text) };
}
