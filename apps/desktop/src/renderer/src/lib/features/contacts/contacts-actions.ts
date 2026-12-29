/**
 * 通讯录条目「点击进入编辑界面」的导航动作（纯函数 + 注入依赖，便于单测）：
 * - Bot：选中该 Bot 的直聊后展开右栏「详情 / 配置」页签（RightPanel，复用现存组件，
 *   不复制实现；窄屏由 shell.openBotPanel 触发 BotDetailOverlay 全屏覆盖层）；
 * - 项目组：选中（已归档先恢复）项目组会话后打开项目详情页（ProjectSettingsPage）。
 */

export interface ContactNavDeps {
  closeSettings(): void;
  /** 打开 / 切到该 Bot 的直聊（chat.openDirect）。 */
  openBotDirect(botId: string): Promise<void>;
  /** 当前会话 id（打开直聊后用来锁定右栏页签请求的目标对话）。 */
  currentConversationId(): string | null;
  /** 展开右栏并切到页签（shell.openBotPanel(tab, anchor, targetConversationId)）。 */
  openBotPanel(tab: string, anchor: string | undefined, targetConversationId: string | null): void;
  /** 选中会话（chat.select）。 */
  selectConversation(conversationId: string): Promise<void>;
  /** 恢复已归档对话（chat.restoreConversation）。 */
  restoreConversation(conversationId: string): Promise<void>;
  /** 打开项目组详情页（shell.openProjectSettings('overview')）。 */
  openProjectSettings(): void;
}

/** 点击 Bot 条目 → Bot 的编辑界面（复用右栏详情组件，落在「配置」页签）。 */
export async function openBotContactEditor(deps: ContactNavDeps, botId: string): Promise<void> {
  deps.closeSettings();
  await deps.openBotDirect(botId);
  deps.openBotPanel('detail', undefined, deps.currentConversationId());
}

/** 点击项目组条目 → 项目组的编辑界面（复用项目组设置页；已归档的先恢复）。 */
export async function openProjectContactEditor(
  deps: ContactNavDeps,
  project: { id: string; archived: boolean },
): Promise<void> {
  deps.closeSettings();
  if (project.archived) await deps.restoreConversation(project.id);
  await deps.selectConversation(project.id);
  deps.openProjectSettings();
}
