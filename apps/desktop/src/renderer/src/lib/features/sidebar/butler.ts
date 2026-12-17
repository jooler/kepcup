import type { ConversationView } from '$lib/stores/chat.svelte';

/** 管家（D70）的私聊：侧栏固定置顶；删除其聊天记录后需重开一个空私聊。 */
export function isButlerConversation(conversation: ConversationView | undefined): boolean {
  return conversation?.type === 'direct' && conversation.bot?.systemRole === 'butler';
}

/**
 * 设置 → 通用 →「显示“管家”」的当前生效值。旧配置没有该字段时按默认开启处理。
 */
export function showButlerSetting(settings: { showButler?: boolean } | null | undefined): boolean {
  return settings?.showButler !== false;
}

/**
 * 设置页「显示“管家”」行的可见条件：用户存在至少一个非管家 Bot 时才显示（并允许设置）。
 * 只有管家一个 Bot（或还没有 Bot）时隐藏该行。
 */
export function hasNonButlerBot(
  bots: readonly { systemRole?: string | null }[] | null | undefined,
): boolean {
  return (bots ?? []).some((bot) => bot.systemRole !== 'butler');
}

export interface SidebarConversationPartition<T> {
  /** 单独置顶 / 并入「未指定」/ 图标模式顶部的管家会话；关闭显示时为空。 */
  butler: T[];
  /** 进入分组布局的其余对话（始终排除管家，避免关闭显示时又混进分组）。 */
  others: T[];
}

/**
 * 按「显示管家」设置拆分侧栏对话。`showButler=false` 时 `butler` 为空——固定置顶、
 * 并入「未指定」与图标模式分组里的管家条目一并消失；对话数据本身不动，重新开启即恢复。
 */
export function partitionSidebarConversations<T extends ConversationView>(
  conversations: readonly T[],
  showButler: boolean,
): SidebarConversationPartition<T> {
  const butler: T[] = [];
  const others: T[] = [];
  for (const conversation of conversations) {
    if (isButlerConversation(conversation)) {
      if (showButler) butler.push(conversation);
    } else {
      others.push(conversation);
    }
  }
  return { butler, others };
}
