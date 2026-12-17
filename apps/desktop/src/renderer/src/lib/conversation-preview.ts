/**
 * 左栏「最后一条消息」预览的显示形态解析。
 *
 * shared 的 `cardPreviewText` 把任务卡整理成固定的 `📋 任务` 文本（契约见
 * `packages/shared/src/domain/message-preview.ts`，其它预览面也消费它，不改）。
 * 侧栏在这里识别出这一种形态，把 emoji 换成与进行中任务徽标一致的 `ListTodo`
 * 图标，由渲染层决定画什么图标；其余预览原样透传。
 */

export type ConversationPreviewView =
  { kind: 'text'; text: string } | { kind: 'task'; text: string };

/** 与 shared `cardPreviewText` 的任务卡预览保持同一契约。 */
const TASK_PREVIEW_EMOJI = '📋';
const TASK_PREVIEW_TITLE = '任务';
const TASK_PREVIEW_TEXT = `${TASK_PREVIEW_EMOJI} ${TASK_PREVIEW_TITLE}`;

export function parseConversationPreview(preview: string): ConversationPreviewView {
  // 精确匹配任务卡预览整串：普通消息以 📋 开头（如「📋 会议纪要」）不会被误改。
  if (preview.trim() === TASK_PREVIEW_TEXT) {
    return { kind: 'task', text: TASK_PREVIEW_TITLE };
  }
  return { kind: 'text', text: preview };
}
