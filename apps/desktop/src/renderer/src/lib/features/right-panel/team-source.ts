import type { TaskView } from '@kepcup/shared';
import type { SourceId } from '../../rpc/connections.svelte';
import type { BotPanelEditAction } from '../team/team-bot-dialogs.svelte';
import type { TeamModelOptionsPayload, TeamTaskEngineOption } from '../team/team-bots.svelte';
import { isActiveTask } from '../tasks/task-view';

/**
 * 右栏团队来源（`team:<hash>` / web 团队端点）的纯判定逻辑（便于单测，组件只
 * 做装配）。核心不变量：**团队来源绝不回落本机 core**——读只走该来源连接，
 * 写只允许所有者走 `team.bots.update`，其余一律只读。
 */

/** 团队来源的模型 / 任务引擎选项视图（团队来源下的唯一模型数据源）。 */
export interface TeamModelOptionsView {
  /** 服务端模型选项（ref = 模型 id）；加载中 / 失败为 null（表单不回落本机清单）。 */
  models: Array<{ ref: string; label: string }> | null;
  taskEngines: TeamTaskEngineOption[];
  defaultTaskEngine: string | null;
  /** 加载失败（2026 新增的服务端契约字段可选；失败时界面只显示提示 + 当前值）。 */
  failed: boolean;
}

export function modelOptionsViewOf(payload: TeamModelOptionsPayload): TeamModelOptionsView {
  return {
    models: payload.models.map((option) => ({ ref: option.id, label: option.label })),
    taskEngines: payload.taskEngines ?? [],
    defaultTaskEngine: payload.defaultTaskEngine ?? null,
    failed: false,
  };
}

export function failedModelOptionsView(): TeamModelOptionsView {
  return { models: null, taskEngines: [], defaultTaskEngine: null, failed: true };
}

/** 当前面板是否只读（团队来源且非「所有者 + 清单已加载」）。 */
export function teamReadOnlyOf(teamConversation: boolean, editAction: BotPanelEditAction): boolean {
  return teamConversation && !(editAction.kind === 'team' && editAction.view.canEdit);
}

/** Profile 写入路由：团队来源只走 team.bots.update（所有者）或只读拒绝，绝不落本机。 */
export type PanelProfileWriteRoute =
  { kind: 'team'; source: SourceId } | { kind: 'local' } | { kind: 'readonly' };

export function panelProfileWriteRoute(
  teamConversation: boolean,
  editAction: BotPanelEditAction,
): PanelProfileWriteRoute {
  if (teamConversation) {
    return editAction.kind === 'team'
      ? { kind: 'team', source: editAction.source }
      : { kind: 'readonly' };
  }
  return { kind: 'local' };
}

/**
 * 团队来源的任务 tab 徽标计数：该来源 botTasks 切片归属当前 Bot 时的进行中条目数。
 * （团队来源 `tasks.activeByBot` 被服务端 deny，不读本机 `botActiveTasks`。）
 */
export function teamActiveTaskCount(
  slice: { botId: string | null; items: readonly TaskView[] },
  botId: string,
): number {
  if (slice.botId !== botId) return 0;
  return slice.items.filter((item) => isActiveTask(item)).length;
}
