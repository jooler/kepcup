/**
 * Bot 对话独立窗口（左栏 Bot 双击摘出）的渲染入口判定：主进程为窗口加载
 * `?kcWindow=bot&botId=…[&conversationId=…]`，main.ts 据此把挂载点分流到
 * BotChatWindowApp（只挂该 Bot 的对话组件，无左栏 / 右栏 / 全局浮层）。
 */
export const BOT_CHAT_WINDOW_QUERY_KEY = 'kcWindow';
export const BOT_CHAT_WINDOW_QUERY_VALUE = 'bot';
export const BOT_CHAT_WINDOW_BOT_PARAM = 'botId';
export const BOT_CHAT_WINDOW_CONVERSATION_PARAM = 'conversationId';

export interface BotChatWindowParams {
  botId: string;
  conversationId: string | null;
}

export function isBotChatWindowLocation(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
): boolean {
  return new URLSearchParams(search).get(BOT_CHAT_WINDOW_QUERY_KEY) === BOT_CHAT_WINDOW_QUERY_VALUE;
}

/** 解析窗口参数；botId 缺失 / 空白 / 过长视为无效（窗口显示错误态，不挂对话）。 */
export function parseBotChatWindowParams(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
): BotChatWindowParams | null {
  const params = new URLSearchParams(search);
  const botId = params.get(BOT_CHAT_WINDOW_BOT_PARAM)?.trim() ?? '';
  if (botId.length === 0 || botId.length > 200) return null;
  const conversationRaw = params.get(BOT_CHAT_WINDOW_CONVERSATION_PARAM)?.trim() ?? '';
  const conversationId =
    conversationRaw.length > 0 && conversationRaw.length <= 200 ? conversationRaw : null;
  return { botId, conversationId };
}
