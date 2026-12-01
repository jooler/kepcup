import type { TaskView } from '@kepcup/shared';
// 相对路径（不用 `$lib` 别名）：纯函数单测跑在 desktop 项目里，只有 svelte 项目配了 $lib。
import { isActiveTask } from '../tasks/task-view';

/**
 * 项目组「任务」页的分组 / 排序（docs/design/41 §10 模块表：tasks 模块只读）。
 *
 * 归属规则：按任务的发起者 Bot 分组（`TaskView.botId`）——项目会话里成员响应
 * 时拉起的任务、看板卡片（card 会话）里执行成员拉起的任务都算本项目组（core
 * `tasks.listByProject` 已按 projectScopeOf 收口）。没有发起者（botId 为 null /
 * 空串）或发起者已不在项目成员名册里的任务归到一个兜底组。
 *
 * 排序：同一成员内按创建时间倒序（时间越近越前，相同时刻按 taskId 倒序，稳定
 * 可测）；成员之间按「该成员最近一条任务的时间」倒序，相同时按名字升序，兜底
 * 组固定排最后（信息量最低，不占首位）。
 */

/** 参与分组的成员（项目会话的成员视图；名字由调用方给）。 */
export interface ProjectTaskMember {
  botId: string;
  name: string;
}

export interface ProjectTaskGroup {
  /** 成员 Bot id；null = 没有发起者或发起者未知。 */
  botId: string | null;
  /** 成员显示名；null = 未知发起者，渲染层用 i18n 兜底文案。 */
  name: string | null;
  /** 该成员的任务，createdAt 倒序。 */
  tasks: TaskView[];
  /** 其中进行中的条数（组头用）。 */
  activeCount: number;
}

/** 新建在前、相同时刻 taskId 倒序（确定性）。 */
export function compareTasksNewestFirst(a: TaskView, b: TaskView): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  return a.taskId < b.taskId ? 1 : a.taskId > b.taskId ? -1 : 0;
}

export function groupProjectTasks(
  tasks: readonly TaskView[],
  members: readonly ProjectTaskMember[],
): ProjectTaskGroup[] {
  const names = new Map(members.map((member) => [member.botId, member.name]));
  const groups = new Map<string, ProjectTaskGroup>();
  for (const task of tasks) {
    const botId = task.botId !== null && task.botId.length > 0 ? task.botId : null;
    const key = botId ?? '';
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        botId,
        name: botId === null ? null : (names.get(botId) ?? null),
        tasks: [],
        activeCount: 0,
      };
      groups.set(key, group);
    }
    group.tasks.push(task);
    if (isActiveTask(task)) group.activeCount += 1;
  }
  const list = [...groups.values()];
  for (const group of list) group.tasks.sort(compareTasksNewestFirst);
  list.sort((a, b) => {
    // 兜底组固定排最后。
    if (a.botId === null || b.botId === null) {
      if (a.botId === b.botId) return 0;
      return a.botId === null ? 1 : -1;
    }
    const byTime = (b.tasks[0]?.createdAt ?? 0) - (a.tasks[0]?.createdAt ?? 0);
    if (byTime !== 0) return byTime;
    return (a.name ?? a.botId).localeCompare(b.name ?? b.botId);
  });
  return list;
}

export type TaskAge =
  | { kind: 'now' }
  | { kind: 'relative'; unit: 'minute' | 'hour' | 'day'; value: number }
  | { kind: 'date' };

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * 列表行的时间显示档位：1 分钟内「刚刚」；1 分钟内按分钟、1 小时内按小时、
 * 7 天内按天（相对时间，渲染层用 `Intl.RelativeTimeFormat` 本地化）；更早的
 * 显示日期。时钟回拨（then > now）按「刚刚」处理。
 */
export function taskAge(then: number, now: number): TaskAge {
  const diff = now - then;
  if (!Number.isFinite(diff) || diff < MINUTE_MS) return { kind: 'now' };
  if (diff < HOUR_MS) return { kind: 'relative', unit: 'minute', value: Math.floor(diff / MINUTE_MS) };
  if (diff < DAY_MS) return { kind: 'relative', unit: 'hour', value: Math.floor(diff / HOUR_MS) };
  if (diff < 7 * DAY_MS) return { kind: 'relative', unit: 'day', value: Math.floor(diff / DAY_MS) };
  return { kind: 'date' };
}
