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
import type { SqlDialect } from '../data/types.js';
import { sqlJsonText } from '../domain/dialect.js';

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
