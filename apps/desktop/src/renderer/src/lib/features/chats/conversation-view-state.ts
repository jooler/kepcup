import type { SourceId } from '$lib/rpc/connections.svelte';
import { tasks } from '$lib/stores/tasks.svelte';
import { delegations } from '$lib/stores/delegations.svelte';
import { botPairs } from '$lib/stores/bot-pairs.svelte';
import { gitDiff } from '$lib/stores/git-diff.svelte';
import { fileViewer } from '$lib/features/files/file-viewer.svelte';
import { widgetViewer } from '$lib/features/widgets/widget-viewer.svelte';
import { reportViewer } from '$lib/features/present/report-viewer.svelte';
import { messageViewer } from './message-viewer.svelte';
import { tableViewer } from './table-viewer.svelte';
import { mediaViewer } from './media-viewer.svelte';

/**
 * 会话内二级视图的「按会话缓存」（docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）。
 *
 * 主对话 pane 里打开的会话内视图——报告阅读、消息全屏、表格全屏、文件预览、组件运行、
 * 委派详情、Bot 配对会话详情、Git diff、任务详情——属于「这个会话离开时的状态」。
 * 离开会话（切到别的数字员工 / 会话、窄屏返回列表、切工作台 / 设置页 / 宽窄重挂载）时
 * 收进各自 store 的按会话缓存，回到该会话时恢复；显式关闭（Esc / 关闭按钮 / 返回）或
 * 会话消失（删除 / 归档 / 关闭、身份切换 / 登出）才丢弃。
 *
 * 临时会话（看板卡片对话、委派交换会话、任务详情的后台取数会话）的浮层不参与缓存：
 * 它们由各自的临时会话守卫（`*RequestStale`）与外层 onDestroy 关闭。
 *
 * 调用入口：`ChatSession`（主会话装上新视图 / 清空时）、`ChatsArea`（主区挂载 / 卸载）、
 * `chat.svelte.ts`（选服务器页、删除 / 归档 / 身份切换）。
 */

/** 离开会话：把主对话 pane 此刻的会话内视图收进缓存（不丢弃）。 */
export function parkChatPaneViewState(conversationId: string): void {
  reportViewer.park(conversationId);
  messageViewer.park(conversationId);
  tableViewer.park(conversationId);
  fileViewer.park(conversationId);
  widgetViewer.park(conversationId);
  delegations.park(conversationId);
  botPairs.park(conversationId);
  gitDiff.park(conversationId);
  tasks.enterConversation(null);
  // 媒体灯箱是即时的快速预览（待发送附件还持着本地 objectURL），不做恢复：离开会话即关。
  mediaViewer.close();
}

/** 回到某个会话：恢复它离开时的会话内视图（若有）。`source` 决定任务页记忆是否属于本机任务 store。 */
export function restoreChatPaneViewState(conversationId: string | null, source: SourceId): void {
  if (conversationId === null) return;
  reportViewer.restore(conversationId);
  messageViewer.restore(conversationId);
  tableViewer.restore(conversationId);
  fileViewer.restore(conversationId);
  widgetViewer.restore(conversationId);
  delegations.restore(conversationId);
  botPairs.restore(conversationId);
  gitDiff.restore(conversationId);
  // 任务页记忆只服务本机任务 store（团队来源的任务页不进本机 store，口径同 chat.select）。
  if (source === 'local') tasks.enterConversation(conversationId);
}

/**
 * 会话消失（删除 / 归档 / 关闭）：丢弃它的缓存与正在显示的浮层。
 * `active` 表示当前主区显示的就是这个会话（`chat.close` / `ChatSession.clear`）——
 * 没有会话归属字段的详情层（委派详情 / 配对会话详情）也一并关闭。
 */
export function forgetChatPaneViewState(conversationId: string, active = false): void {
  reportViewer.forgetConversation(conversationId);
  messageViewer.forgetConversation(conversationId);
  tableViewer.forgetConversation(conversationId);
  fileViewer.forgetConversation(conversationId);
  widgetViewer.forgetConversation(conversationId);
  gitDiff.forgetConversation(conversationId);
  delegations.forgetConversation(conversationId, active);
  botPairs.forgetConversation(conversationId, active);
  tasks.forgetConversation(conversationId);
  if (active) mediaViewer.close();
}

/** 身份切换 / 退出登录：清空全部会话内视图缓存并关掉当前浮层（避免跨账号串状态）。 */
export function clearChatPaneViewCache(): void {
  reportViewer.clear();
  messageViewer.clear();
  tableViewer.clear();
  fileViewer.clear();
  widgetViewer.clear();
  delegations.clear();
  botPairs.clear();
  gitDiff.clear();
  mediaViewer.close();
}
