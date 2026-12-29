/**
 * 通讯录条目的导航动作（纯函数 + 注入依赖，便于单测）：
 * - 点击条目只打开「联系人详情」（在通讯录页内原地切换，见 ContactsSection /
 *   BotContactDetail / ProjectContactDetail），不再直接进会话；
 * - 详情页顶部卡片的「发送消息」图标 = 原点击条目的进会话行为：
 *   Bot → openDirect / 团队 openTeamBotChat；项目组 → 恢复已归档后 select；
 * - 详情页内容复用右栏「配置 → 详情」：「详情」里的条目（人设 / 职责 / 记忆 / Skills /
 *   Wiki / 定时任务 / 触发器 / 网页监看 / 网络 / 浏览器资料 / 安全与授权）点击后
 *   走右栏下钻——先进入该 Bot 的会话，再让右栏落到对应子页（配置条目走锚点，
 *   其余走页签请求）。
 */
import type { BotConfigSection } from '$lib/features/bot-panel/bot-config-sections';

/** 「数字员工详情」里走右栏下钻的条目目标。 */
export type BotDetailRowTarget =
  | { kind: 'section'; section: BotConfigSection }
  | {
      kind: 'detail';
      detail: 'memory' | 'skills' | 'wiki' | 'access' | 'schedules' | 'triggers' | 'watches';
    };

/**
 * 详情页「配置条目」行 → 右栏深链锚点（RightPanel 的 BOT_CONFIG_ANCHOR_SECTIONS
 * 把锚点映射回配置条目并滚到对应 data-settings-anchor）。
 */
export const BOT_DETAIL_ROW_ANCHORS: Partial<Record<BotConfigSection, string>> = {
  persona: 'bot-identity',
  role: 'bot-role',
  inkcop: 'bot-inkcop-agents',
  network: 'bot-network',
  browser: 'bot-browser-profile',
};

/** 进入 Bot 会话 + 展开右栏下钻（「发送消息」/ 详情条目共用）。 */
export interface BotNavDeps {
  closeSettings(): void;
  /** 进入 / 选中该 Bot 的会话（本机 chat.openDirect；团队来源 openTeamBotChat）。 */
  openBotChat(botId: string): Promise<boolean>;
  /** 当前会话 id（打开会话后用来锁定右栏页签请求的目标对话）。 */
  currentConversationId(): string | null;
  /** 展开右栏并切到页签（shell.openBotPanel(tab, anchor, targetConversationId)）。 */
  openBotPanel(tab: string, anchor: string | undefined, targetConversationId: string | null): void;
}

/** 「数字员工详情」顶部卡片「发送消息」图标：进入与它的会话（原点击条目行为）。 */
export async function sendBotMessage(deps: BotNavDeps, botId: string): Promise<boolean> {
  deps.closeSettings();
  return deps.openBotChat(botId);
}

/**
 * 点「数字员工详情」里的配置行 → 进入该 Bot 的会话并把右栏落到对应子页
 * （配置条目走锚点直接下钻，其余走页签请求下钻）。返回 false = 打开会话失败。
 */
export async function jumpToBotDetailRow(
  deps: BotNavDeps,
  botId: string,
  target: BotDetailRowTarget,
): Promise<boolean> {
  deps.closeSettings();
  const opened = await deps.openBotChat(botId);
  if (!opened) return false;
  const conversationId = deps.currentConversationId();
  if (target.kind === 'section') {
    const anchor = BOT_DETAIL_ROW_ANCHORS[target.section];
    if (anchor === undefined) return false;
    deps.openBotPanel('detail', anchor, conversationId);
    return true;
  }
  deps.openBotPanel(target.detail, undefined, conversationId);
  return true;
}

/** 项目组「发送消息」/ 已归档先恢复。 */
export interface ProjectMessageDeps {
  closeSettings(): void;
  restoreConversation(conversationId: string): Promise<void>;
  selectProject(conversationId: string): Promise<void>;
}

/** 「项目组详情」顶部卡片「发送消息」图标：进入项目组会话（已归档先恢复；原点击条目行为）。 */
export async function sendProjectMessage(
  deps: ProjectMessageDeps,
  project: { id: string; archived: boolean },
): Promise<void> {
  deps.closeSettings();
  if (project.archived) await deps.restoreConversation(project.id);
  await deps.selectProject(project.id);
}
