import type { ProjectPluginConnection, ProjectPluginConnectionKind } from '@kepcup/shared';

/**
 * 项目组插件连接授权（D105 P2 扩展）的读路径：`project_plugin_connections` 表里
 * 「某个插件在本项目授权了哪几个连接」的选择集。
 *
 * 语义（与 `effective.ts` 同一纪律）：只在 `type:'project'` 会话内生效，一次读取、
 * 不进缓存；勾选集 = 该项目会话与任务内的精确授权集，对全体成员 Bot 可用，不写
 * 成员 Bot 自己的绑定。未配置任何选择 = 空集 = 维持现状（只看成员 Bot 自己的绑定）。
 *
 * 类型上只做「按 kind 分组的 refId 集合」——属主插件 / 启用集过滤由各装配点自己做
 * （mail 看账号 `pluginId`、connector 看目录属主、mcp 看 server `source.pluginId`）。
 */
export interface ProjectConnectionSets {
  readonly mail: ReadonlySet<string>;
  readonly connector: ReadonlySet<string>;
  readonly im: ReadonlySet<string>;
  readonly mcp: ReadonlySet<string>;
}

export const PROJECT_CONNECTION_KINDS: readonly ProjectPluginConnectionKind[] = [
  'mail',
  'connector',
  'im',
  'mcp',
];

/** 空集（单例；只读，调用方不得修改）。 */
export const EMPTY_PROJECT_CONNECTIONS: ProjectConnectionSets = {
  mail: new Set<string>(),
  connector: new Set<string>(),
  im: new Set<string>(),
  mcp: new Set<string>(),
};

/** 行集合 → 按 kind 分组的 refId 集合（同一 refId 去重）。 */
export function projectConnectionSetsOf(
  rows: readonly ProjectPluginConnection[],
): ProjectConnectionSets {
  if (rows.length === 0) return EMPTY_PROJECT_CONNECTIONS;
  const mail = new Set<string>();
  const connector = new Set<string>();
  const im = new Set<string>();
  const mcp = new Set<string>();
  const sets: Record<ProjectPluginConnectionKind, Set<string>> = { mail, connector, im, mcp };
  for (const row of rows) sets[row.kind].add(row.refId);
  return { mail, connector, im, mcp };
}

/**
 * 一次读取某会话的项目连接授权（非项目会话 / 读取失败外的空值 = 空集）。
 * 与 `effectivePluginIds` 一样由调用方（orchestrator / 服务层）在 run 开头读一次。
 */
export async function projectConnectionsFor(
  projects: { pluginConnectionsOf(conversationId: string): Promise<ProjectPluginConnection[]> },
  conversationId: string | null,
): Promise<ProjectConnectionSets> {
  if (conversationId === null) return EMPTY_PROJECT_CONNECTIONS;
  return projectConnectionSetsOf(await projects.pluginConnectionsOf(conversationId));
}
