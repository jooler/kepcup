import {
  DELEGATION_DELEGATEE_FOLLOWUP_EVENT,
  DELEGATION_FOLLOWUP_EVENT,
  type Message,
} from '@kepcup/shared';
import {
  buildConversationContext,
  renderMessageLine,
  type ConversationTrimInfo,
} from '../agent/context/conversation.js';
import {
  DELEGATION_CONTEXT_MISSING_LINE,
  DELEGATION_RECEIVED_CARD,
  DELEGATION_SENT_CARD,
} from './delegation.js';

export type ConversationContextInput = Parameters<typeof buildConversationContext>[0];

/** 委派药丸卡（sent / received）的 delegationId；其他消息返回 null。 */
function delegationPillCardId(message: Message): string | null {
  if (message.senderType !== 'system' || message.kind !== 'card') return null;
  const content = message.content as { cardType?: unknown; delegationId?: unknown };
  if (content.cardType !== DELEGATION_SENT_CARD && content.cardType !== DELEGATION_RECEIVED_CARD) {
    return null;
  }
  return typeof content.delegationId === 'string' && content.delegationId.length > 0
    ? content.delegationId
    : null;
}

/** 原始委派结果通知（内部事件）的 delegationId。 */
function delegationFollowUpId(message: Message): string | null {
  if (message.senderType !== 'system' || message.kind !== 'system_event') return null;
  const content = message.content as { event?: unknown; text?: unknown; delegationId?: unknown };
  if (
    content.event !== DELEGATION_FOLLOWUP_EVENT &&
    content.event !== DELEGATION_DELEGATEE_FOLLOWUP_EVENT
  ) {
    return null;
  }
  if (typeof content.delegationId === 'string' && content.delegationId.length > 0) {
    return content.delegationId;
  }
  const text = typeof content.text === 'string' ? content.text : '';
  const match = /delegation_id:\s*([^\s；;，,）)]+)/.exec(text);
  return match?.[1] ?? null;
}

/** 取渲染结果里 `<recent_messages>` 的正文（用来判断某张卡是否真的进了最终窗口）。 */
function recentMessagesBody(context: string): string {
  const open = '<recent_messages>\n';
  const start = context.indexOf(open);
  if (start < 0) return '';
  const bodyStart = start + open.length;
  const end = context.lastIndexOf('\n</recent_messages>');
  return end <= bodyStart ? context.slice(bodyStart) : context.slice(bodyStart, end);
}

/**
 * 构建 `<conversation_context>`，并在**最终渲染窗口**内做委派问答对去重：
 * - 委派药丸卡已经按 Q/A 渲染（Q=初始委托+中途追加，A=最终执行结果），原始
 *   `delegation_result` / `delegation_delegatee_result` 通知不再重复出现；
 * - 只有确实渲染进最终窗口的药丸卡才可以剔除对应的通知——卡被 legacy 30 条 /
 *   4000 token 窗口或 full 尾安全裁剪挡在外面时，通知原文必须保留（结果不丢）；
 * - 委派行已清理、只渲染出占位行的卡同样不参与去重；
 * - 剔除通知后会腾出窗口空间（legacy 扫描可向前纳入更早消息、full 尾少丢整轮），
 *   可能让另一张药丸卡也进入窗口 → 重建并复查，直到没有新的可去重卡（移除消息
 *   只会扩大窗口，不会挤掉已渲染的卡，必然收敛）。
 */
export function buildConversationContextWithDelegationDedupe(
  input: ConversationContextInput,
): string {
  const { recent, options } = input;
  if (recent.length === 0) return buildConversationContext(input);

  // 候选：同一批消息里既有药丸卡、又有对应结果通知的 delegationId。
  const followUpsByDelegation = new Map<string, Message[]>();
  for (const message of recent) {
    const id = delegationFollowUpId(message);
    if (id === null) continue;
    const list = followUpsByDelegation.get(id);
    if (list === undefined) followUpsByDelegation.set(id, [message]);
    else list.push(message);
  }
  if (followUpsByDelegation.size === 0) return buildConversationContext(input);

  // 每张候选药丸卡在 renderOptions 下的完整上下文行：只有能渲染出实质问答对
  // （不是 null / 占位行）的卡才允许去重。
  const cardLinesByDelegation = new Map<string, string[]>();
  for (const message of recent) {
    const id = delegationPillCardId(message);
    if (id === null || !followUpsByDelegation.has(id)) continue;
    const body = options.renderCard?.(message, 'context') ?? null;
    if (body === null || body === DELEGATION_CONTEXT_MISSING_LINE) continue;
    const line = renderMessageLine(message, options, 'context');
    if (line === null) continue;
    const lines = cardLinesByDelegation.get(id);
    if (lines === undefined) cardLinesByDelegation.set(id, [line]);
    else lines.push(line);
  }
  if (cardLinesByDelegation.size === 0) return buildConversationContext(input);

  const droppedFollowUpIds = new Set<string>();
  // 探测 / 重建阶段的 onTrim 先收起来（多次构建只上报最终窗口的裁剪信息）。
  const build = (
    recentMessages: Message[],
  ): { context: string; trim: ConversationTrimInfo | null } => {
    let trim: ConversationTrimInfo | null = null;
    const context = buildConversationContext(
      input.onTrim === undefined
        ? { ...input, recent: recentMessages }
        : {
            ...input,
            recent: recentMessages,
            onTrim: (info) => {
              trim = info;
            },
          },
    );
    return { context, trim };
  };
  let { context, trim } = build(recent);
  for (let round = 0; round <= followUpsByDelegation.size; round += 1) {
    const body = recentMessagesBody(context);
    let changed = false;
    for (const [delegationId, lines] of cardLinesByDelegation) {
      if (!lines.some((line) => body.includes(line))) continue;
      for (const message of followUpsByDelegation.get(delegationId) ?? []) {
        if (!droppedFollowUpIds.has(message.id)) {
          droppedFollowUpIds.add(message.id);
          changed = true;
        }
      }
    }
    if (!changed) break;
    ({ context, trim } = build(recent.filter((message) => !droppedFollowUpIds.has(message.id))));
  }
  if (trim !== null) input.onTrim?.(trim);
  return context;
}
