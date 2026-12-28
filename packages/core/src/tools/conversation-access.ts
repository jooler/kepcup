import type { Conversation } from '@kepcup/shared';
import type { ConversationsService } from '../domain/conversations.js';

/**
 * Bot 作为独立主体的跨对话读取规则（用户 2026-12-28 要求）：
 * 记忆 / Wiki / 任务 / 执行记录 / 对话历史都按「Bot 这个主体」聚合，而不是
 * 只看当前对话。允许读的对话 = 本 Bot 参与（direct 的 direct_bot_id，或
 * `conversation_members` 含本 Bot）的任意会话（用户私聊、项目组、卡片、
 * bot_direct 配对、隐藏远端配对 owner=null）。
 *
 * 团队多成员部署（`principalScoped`）还要叠加主体可访问性过滤：
 * `accessibleByForBotRead`（既有 accessibleBy + 该主体名下的隐藏远端配对），
 * 运行主体为空时一律拒绝（fail-closed）。桌面单用户不传 principalScoped，
 * 只按 Bot 成员身份判定。
 */
export interface BotConversationAccessDeps {
  conversations?:
    Pick<ConversationsService, 'get' | 'memberBotIds' | 'accessibleByForBotRead'> | undefined;
  principalId?: string | null | undefined;
  /** 团队多成员部署（宿主配置了主体目录）。缺省 false = 桌面单用户。 */
  principalScoped?: boolean | undefined;
}

/** 解析并返回本 Bot 可读的对话；不存在 / 非成员 / 主体不可见一律 null（fail-closed）。 */
export async function resolveBotReadableConversation(input: {
  conversationId: string;
  botId: string | null;
  deps: BotConversationAccessDeps;
}): Promise<Conversation | null> {
  const { conversationId, botId, deps } = input;
  if (botId === null || botId.length === 0 || deps.conversations === undefined) return null;
  try {
    const conversation = await deps.conversations.get(conversationId);
    if (conversation === null) return null;
    const participates =
      conversation.type === 'direct'
        ? conversation.directBotId === botId
        : (await deps.conversations.memberBotIds(conversationId)).includes(botId);
    if (!participates) return null;
    if (deps.principalScoped === true) {
      const principalId = deps.principalId ?? null;
      if (principalId === null || principalId.length === 0) return null;
      if (!(await deps.conversations.accessibleByForBotRead(conversationId, principalId))) {
        return null;
      }
    }
    return conversation;
  } catch {
    return null;
  }
}

/** Only keep conversations the bot may read (used by list_my_conversations / 跨对话执行记录). */
export async function filterBotReadableConversations(input: {
  conversations: readonly Conversation[];
  botId: string | null;
  deps: BotConversationAccessDeps;
}): Promise<Conversation[]> {
  const { conversations, botId, deps } = input;
  if (botId === null || deps.conversations === undefined) return [];
  const kept: Conversation[] = [];
  for (const conversation of conversations) {
    const resolved = await resolveBotReadableConversation({
      conversationId: conversation.id,
      botId,
      deps,
    });
    if (resolved !== null) kept.push(resolved);
  }
  return kept;
}

const CONVERSATION_TITLE_MAX = 60;

function oneLine(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned.length > CONVERSATION_TITLE_MAX
    ? `${cleaned.slice(0, CONVERSATION_TITLE_MAX)}…`
    : cleaned;
}

/**
 * 一行对话标签：类型 + 标题 / 对方 Bot 名。标题与 Bot 名字都是用户 / 模型
 * 文本，调用方会把整段输出包进 `<untrusted>`。
 */
export function describeBotConversation(
  conversation: Conversation,
  selfBotId: string | null,
  botNames: ReadonlyMap<string, string>,
): string {
  const rawTitle = (conversation.title ?? '').replace(/\s+/g, ' ').trim();
  const title = rawTitle.length > 0 ? `「${oneLine(rawTitle)}」` : '';
  switch (conversation.type) {
    case 'direct':
      return '用户私聊';
    case 'project':
      return `项目组${title}`;
    case 'card':
      return `看板卡片${title}`;
    case 'dm':
      return `私聊${title}`;
    case 'bot_direct': {
      const other = [conversation.fromBotId, conversation.toBotId].find(
        (id): id is string => typeof id === 'string' && id.length > 0 && id !== selfBotId,
      );
      const remote = (conversation.pairKey ?? '').includes('|remote:');
      const peer =
        other === undefined
          ? remote
            ? '跨实例 Bot'
            : '其他 Bot'
          : `「${oneLine(botNames.get(other) ?? other)}」`;
      return `Bot 对话：与${peer}${remote ? '（跨实例）' : ''}`;
    }
    case 'remote_delegation':
      return '跨实例委派';
    default:
      return title.length > 0 ? title.slice(1, -1) : '对话';
  }
}
