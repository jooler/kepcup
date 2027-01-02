import type { Message } from '@kepcup/shared';
import { PRESENT_CARD_TYPE, PRESENT_DATA_SCHEMAS, presentCardSchema } from '@kepcup/shared';

/**
 * report 长报告卡的纯逻辑助手（无 DOM / Svelte 依赖）：
 * - 识别对话里的 report 卡片消息并解析出校验过的报告数据；
 * - 生成「引用 / 复制 / 固定整条消息」共用的可读文本（与普通消息正文同一用途：
 *   引用预览截取前 60 字、复制得到的全文、便签正文、核心侧 replyTo 摘要）；
 * - 计算展示卡 hover 工具栏的可用动作（引用 / 复制 / 全屏查看 / 固定）。
 *
 * report 卡是 `senderType: 'system'` 的 card 消息（present 工具落库形态），
 * 卡片内容在 `content.present` 里；`present.botId` 记录发卡的 Bot（老卡可能缺省）。
 */
export interface ReportCardReport {
  title: string;
  summary: string;
  sections: Array<{ heading: string; body: string }>;
  conclusion?: string;
  /** 发卡的 Bot id（present.botId）；缺省 null。 */
  presenterBotId: string | null;
}

export interface ReportCardTextLabels {
  untitled: string;
  conclusion: string;
}

function rawPresentOf(message: Message): unknown {
  if (message.kind !== 'card') return undefined;
  const content: unknown = message.content;
  if (content === null || typeof content !== 'object') return undefined;
  if ((content as { cardType?: unknown }).cardType !== PRESENT_CARD_TYPE) return undefined;
  return (content as { present?: unknown }).present;
}

/** 是否为 report 类型的展示卡消息（只看消息结构与 kind，不要求数据校验通过）。 */
export function isReportCardMessage(message: Message): boolean {
  const present = rawPresentOf(message);
  if (present === null || typeof present !== 'object') return false;
  return (present as { kind?: unknown }).kind === 'report';
}

/** 发卡的 Bot id（present.botId），不要求报告数据完整；缺省 null。 */
export function reportCardPresenterBotId(message: Message): string | null {
  if (!isReportCardMessage(message)) return null;
  const present = rawPresentOf(message) as { botId?: unknown };
  return typeof present.botId === 'string' && present.botId.length > 0 ? present.botId : null;
}

/** 解析校验 report 卡数据；非 report 卡或数据损坏返回 null。 */
export function reportCardOfMessage(message: Message): ReportCardReport | null {
  const present = rawPresentOf(message);
  if (present === undefined) return null;
  const card = presentCardSchema.safeParse(present);
  if (!card.success || card.data.kind !== 'report') return null;
  const parsed = PRESENT_DATA_SCHEMAS.report.safeParse(card.data.data);
  if (!parsed.success) return null;
  const data = parsed.data;
  return {
    title: card.data.title,
    summary: data.summary,
    sections: data.sections.map((section) => ({
      heading: section.heading,
      body: section.body,
    })),
    ...(data.conclusion !== undefined ? { conclusion: data.conclusion } : {}),
    presenterBotId:
      typeof card.data.botId === 'string' && card.data.botId.length > 0 ? card.data.botId : null,
  };
}

/** 把报告数据格式化成人可读的纯文本（标题 / 摘要 / 编号分节 / 结论）。 */
export function formatReportCardText(
  report: ReportCardReport,
  labels: ReportCardTextLabels,
): string {
  const title = report.title.trim() !== '' ? report.title.trim() : labels.untitled;
  const blocks: string[] = [title];
  const summary = report.summary.trim();
  if (summary !== '') blocks.push(summary);
  report.sections.forEach((section, index) => {
    const heading = section.heading.trim();
    const body = section.body.trim();
    blocks.push(body === '' ? `${index + 1}. ${heading}` : `${index + 1}. ${heading}\n${body}`);
  });
  const conclusion = report.conclusion?.trim() ?? '';
  if (conclusion !== '') blocks.push(`${labels.conclusion}\n${conclusion}`);
  return blocks.join('\n\n');
}

/** report 卡消息的纯文本（引用 / 复制 / 便签）；非 report 卡或数据损坏返回 null。 */
export function reportCardTextOfMessage(
  message: Message,
  labels: ReportCardTextLabels,
): string | null {
  const report = reportCardOfMessage(message);
  if (report === null) return null;
  return formatReportCardText(report, labels);
}

export interface ReportCardActionAvailabilityInput {
  status: Message['status'];
  /** Bot↔Bot 交换会话没有输入框，不提供引用（与消息行口径一致）。 */
  exchange: boolean;
  report: ReportCardReport | null;
  reportText: string | null;
}

export interface ReportCardActionAvailability {
  /** 整组工具栏是否渲染。 */
  visible: boolean;
  quote: boolean;
  copy: boolean;
  fullscreen: boolean;
  pin: boolean;
}

/**
 * 展示卡 hover 工具栏的可用动作（与消息行同口径：撤回消息不可操作；引用只对
 * 有输入框的会话开放；复制 / 固定需要可读正文；全屏查看需要可解析的报告）。
 * 表情回应、隐藏与撤回按消息类型区分：report 卡是 system 卡片，这些能力只挂
 * 在 Bot 消息上，不适用于报告卡，因此不提供。
 */
export function reportCardActionAvailability(
  input: ReportCardActionAvailabilityInput,
): ReportCardActionAvailability {
  const canAct = input.status !== 'recalled';
  const hasText = input.reportText !== null && input.reportText.length > 0;
  return {
    visible: canAct,
    quote: canAct && !input.exchange,
    copy: canAct && hasText,
    fullscreen: canAct && input.report !== null,
    pin: canAct && hasText,
  };
}
