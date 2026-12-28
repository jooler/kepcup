/**
 * The SQL row filters of the Bot-facing message read paths (D75), shared by
 * `domain/messages.ts` and the SQLite search index.
 *
 * They live in the data layer because they are SQL fragments: the search
 * index has to apply them inside its own statement (the viewer and forwarded
 * filters must run before `limit`, otherwise a page of matches could come
 * back empty). The text is one copy for both users, so the read paths and the
 * search path cannot drift apart.
 */
import { EPHEMERAL_APPROVAL_CARD_TYPES, INTERNAL_SYSTEM_EVENTS } from '@kepcup/shared';
import type { SqlDialect } from '../data/types.js';
import { sqlJsonFlag, sqlJsonText } from '../domain/dialect.js';

/**
 * Bot 视角的行过滤（D75 设计 30 §2.4.3）：`viewerBotId` 为某个 Bot 时 = 共享行
 * + 该 Bot 自己的私有条目；`null` = 只看共享行（对话摘要、任务的对话层）。
 * `alias` 是 messages 表在查询里的别名前缀（如 `m.`）。
 */
export function viewerFilter(
  viewerBotId: string | null,
  alias = '',
): { sql: string; params: string[] } {
  return viewerBotId === null
    ? { sql: `${alias}owner_bot_id is null`, params: [] }
    : { sql: `(${alias}owner_bot_id is null or ${alias}owner_bot_id = ?)`, params: [viewerBotId] };
}

/**
 * 转发结果行的排除（D75 §6.1，2026-11 修订）：`forward_task_result` 已移除
 * （执行报告改为在任务卡里查看），这里只兜住旧版本留下的原文行
 * （origin='task' 且 run_id 是转发它的对话轮而非任务本身）——它们只供用户
 * 阅读，不进任何 Bot 读路径。同一份结果全文在 owner Bot 的私有结果条目里，
 * 需要时经 `get_messages_around` / search 取回。判别式与渲染端
 * （ChatMessageRow）一致：run_id 为空视为任务自己发的行，不算转发。
 */
export function forwardedResultExcludeFilter(
  dialect: SqlDialect,
  alias = '',
): { sql: string; params: string[] } {
  const c = (expr: string) => `${alias}${expr}`;
  const origin = sqlJsonText(dialect, c('content_json'), '$.origin');
  const taskId = sqlJsonText(dialect, c('content_json'), '$.taskId');
  return {
    sql:
      `not (${c('kind')} = 'text' and coalesce(${origin}, '') = 'task' ` +
      `and ${taskId} is not null ` +
      `and ${c('run_id')} is not null and ${c('run_id')} != ${taskId})`,
    params: [],
  };
}

/**
 * 用户视角（`isVisibleToUser` 的 SQL 镜像）：非 task_event、非私有，且不是
 * 内部事务事件（带 internal 标记或属于 INTERNAL_SYSTEM_EVENTS）。中途权限
 * 卡（含 record 折叠记录）一律不在此列：它们是发到当前会话界面的内存态
 * 提示，从不落库，切对话 / 重启后自然消失。
 *
 * 与 `sqlite-search` / `pg` 检索共用一份定义：用户可见消息检索在 SQL 层过滤，
 * 保证 `limit` 在过滤之后生效（否则一页命中可能被内部事件占满）。
 */
export function userVisibleFilter(
  dialect: SqlDialect,
  alias = '',
): { sql: string; params: string[] } {
  const c = (expr: string) => `${alias}${expr}`;
  const eventNames = [...INTERNAL_SYSTEM_EVENTS];
  const ephemeralCards = [...EPHEMERAL_APPROVAL_CARD_TYPES];
  const interim = sqlJsonFlag(dialect, c('content_json'), '$.interim');
  const internal = sqlJsonFlag(dialect, c('content_json'), '$.internal');
  const event = sqlJsonText(dialect, c('content_json'), '$.event');
  const cardType = sqlJsonText(dialect, c('content_json'), '$.cardType');
  return {
    sql:
      `${c('kind')} != 'task_event' and ${c('owner_bot_id')} is null and ` +
      // Task interim status is a single overlay (task card / status line), not chat bubbles.
      `not (${c('kind')} = 'text' and coalesce(${interim}, 0) = 1) and ` +
      `not (${c('sender_type')} = 'system' and ${c('kind')} = 'system_event' and (` +
      `coalesce(${internal}, 0) = 1 or ` +
      `coalesce(${event}, '') in (${eventNames.map(() => '?').join(', ')}))) and ` +
      // Mid-turn permission cards (dock popup + in-session folded records):
      // never conversation content, even legacy `record` rows from older
      // versions.
      `not (${c('kind')} = 'card' and coalesce(${cardType}, '') in (${ephemeralCards.map(() => '?').join(', ')}))`,
    params: [...eventNames, ...ephemeralCards],
  };
}
