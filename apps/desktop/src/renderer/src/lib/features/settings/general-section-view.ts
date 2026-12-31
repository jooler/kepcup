/** 设置「通用」分区的子视图。`root` 是列表本体。 */
export type GeneralSettingsView = 'root' | 'task-engine' | 'conversation-engine' | 'chat-display';

/**
 * 深链锚点 → 子视图。
 *
 * 锚点在子视图内部（任务视图模式、对话压缩字段）时必须先切入，滚动才找得到元素。
 * 落在列表上的锚点（任务 Loop、对话信息展示、工作台、外观）回到列表：子视图
 * 打开时这些块不在 DOM 上（外观整段会收起）。
 */
export function generalSettingsViewForAnchor(anchor: string | null): GeneralSettingsView | null {
  if (anchor === 'general-task-view-mode') return 'task-engine';
  if (anchor === 'general-conversation-compaction') return 'conversation-engine';
  if (
    anchor === 'general-task-loop' ||
    anchor === 'general-task-concurrency' ||
    anchor === 'general-chat-display' ||
    anchor === 'general-workbench' ||
    anchor === 'general-show-butler' ||
    anchor === 'general-show-bot-pairs' ||
    anchor === 'appearance'
  ) {
    return 'root';
  }
  return null;
}
