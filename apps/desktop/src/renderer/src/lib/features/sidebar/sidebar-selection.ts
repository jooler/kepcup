/**
 * 左栏选中态互斥判定：主区同一时刻只被一个视图占用（设置页 / Connect 聊天页 /
 * 工作台 / 普通会话）。与 App.svelte 的主区渲染优先级保持一致：
 * settingsOpen > imOpen > workbench > chats。
 *
 * 为什么集中判定：Connect 会话的选中来自 `connectIm.selectedConversationId`，
 * 普通会话（本机 / 项目组 / 团队 / Bot 配对）来自 `chat.activeId`，工作台来自
 * `shell.mainView`。以前各条目各自拼条件，从普通条目点进 Connect 条目时
 * `shell.imOpen` 变 true，但 `chat.activeId` 仍指着上一个会话，于是普通条目
 * 与 Connect 条目同时高亮（两套来源互不排斥）。统一由本函数选出唯一的当前
 * 选中项，所有左栏条目再按它派生 isActive / data-active。
 */
export interface SidebarSelectionInput {
  settingsOpen: boolean;
  imOpen: boolean;
  workbenchShown: boolean;
  chatActiveId: string | null;
  connectConversationId: string | null;
}

export type SidebarSelection =
  | { kind: 'settings' }
  | { kind: 'connect'; conversationId: string | null }
  | { kind: 'workbench' }
  | { kind: 'conversation'; conversationId: string }
  | null;

export function resolveSidebarSelection(input: SidebarSelectionInput): SidebarSelection {
  if (input.settingsOpen) return { kind: 'settings' };
  if (input.imOpen) return { kind: 'connect', conversationId: input.connectConversationId };
  if (input.workbenchShown) return { kind: 'workbench' };
  if (input.chatActiveId !== null) {
    return { kind: 'conversation', conversationId: input.chatActiveId };
  }
  return null;
}

/** 普通会话行（本机 / 项目组 / 团队 / Bot 配对）当前应高亮的会话 id。 */
export function conversationRowActiveId(selection: SidebarSelection): string | null {
  return selection?.kind === 'conversation' ? selection.conversationId : null;
}

/** Connect 会话行是否高亮（同一时刻最多一条）。 */
export function isConnectRowActive(selection: SidebarSelection, conversationId: string): boolean {
  return selection?.kind === 'connect' && selection.conversationId === conversationId;
}

/** 工作台入口是否高亮。 */
export function isWorkbenchNavActive(selection: SidebarSelection): boolean {
  return selection?.kind === 'workbench';
}
