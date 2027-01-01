import type { McpbUserConfigValue, McpServer, PluginInspectOutput } from '@kepcup/shared';
import { parsePluginSkillSource } from '@kepcup/shared';
import {
  buildUserConfig,
  clearSensitive,
  initialForm,
  mergeForm,
  missingRequired,
  type McpbForm,
} from '../settings/mcpb-install';

/**
 * 插件安装表单的纯函数（D104 P0a-3）：键 = mcp 贡献 id，值 = 该 MCPB 的表单（复用
 * `settings/mcpb-install.ts` 的 `McpbForm` 与转换规则）。组件本身只管界面状态；
 * 技能 / MCP / 连接器的来源判定也在这里（渲染层不重复实现 shared 的解析）。
 */

export type PluginForm = Record<string, McpbForm>;

/** 为检视结果里的每个内嵌 MCPB 播一张初始表单（按字段默认值）。 */
export function initialPluginForm(info: PluginInspectOutput): PluginForm {
  const form: PluginForm = {};
  for (const item of info.mcp) {
    if (item.kind === 'mcpb' && !item.template) form[item.id] = initialForm(item.userConfigFields);
  }
  return form;
}

/**
 * 重新检视（如「重新检测」运行时后重新 `plugins.inspect`）时保留用户已填的表单值：每个仍存在的
 * MCPB 按字段名沿用旧值，模板 / 新出现的条目用默认值。
 */
export function preservePluginForm(
  info: PluginInspectOutput,
  initial: PluginForm,
  previous: PluginForm,
): PluginForm {
  const next: PluginForm = { ...initial };
  for (const item of info.mcp) {
    if (item.kind !== 'mcpb' || item.template) continue;
    const base = initial[item.id];
    const prev = previous[item.id];
    if (base === undefined || prev === undefined) continue;
    next[item.id] = mergeForm(item.userConfigFields, base, prev);
  }
  return next;
}

/** 汇总各 MCPB 的必填缺项，每项带上「{displayName}」前缀。 */
export function missingPluginConfig(info: PluginInspectOutput, form: PluginForm): string[] {
  // 更新（P1-2）：必填敏感字段留空 = 保留已存 secret（面板的 keepSecrets 提示），
  // 不算缺项——否则「留空保留」的更新流程会被禁用的确认按钮堵死。
  const updating = info.update !== null;
  const missing: string[] = [];
  for (const item of info.mcp) {
    if (item.kind !== 'mcpb' || item.template) continue;
    for (const title of missingRequired(item.userConfigFields, form[item.id] ?? {}, updating)) {
      missing.push(`「${item.displayName}」${title}`);
    }
  }
  return missing;
}

/** 每个 mcpb id → 该包的 `userConfig`（没有值的 id 也保留为 `{}`）。 */
export function buildPluginUserConfig(
  info: PluginInspectOutput,
  form: PluginForm,
): Record<string, Record<string, McpbUserConfigValue>> {
  const result: Record<string, Record<string, McpbUserConfigValue>> = {};
  for (const item of info.mcp) {
    if (item.kind !== 'mcpb') continue;
    result[item.id] = item.template
      ? {}
      : buildUserConfig(item.userConfigFields, form[item.id] ?? {});
  }
  return result;
}

/** 提交后清空敏感字段（密码框不留明文），其余保持。 */
export function clearPluginSensitive(info: PluginInspectOutput, form: PluginForm): PluginForm {
  const next: PluginForm = {};
  for (const item of info.mcp) {
    if (item.kind !== 'mcpb') continue;
    next[item.id] = item.template ? {} : clearSensitive(item.userConfigFields, form[item.id] ?? {});
  }
  return next;
}

/** 确认按钮能否点：检视判定可安装、必填项齐全，且权限扩大差异已勾选确认（P1-2）。 */
export function canInstallPlugin(
  info: PluginInspectOutput,
  missing: readonly string[],
  ackDiff = false,
): boolean {
  const diffAcknowledged = info.update?.permissionsExpanded === true ? ackDiff : true;
  return info.installable && missing.length === 0 && diffAcknowledged;
}

/** 技能来源标记 `plugin://{pluginId}/{skillName}` → 插件 id；其他来源返回 null。 */
export function pluginIdOfSkillSource(sourceUrl: string): string | null {
  return parsePluginSkillSource(sourceUrl)?.pluginId ?? null;
}

/**
 * 技能的管理方插件 id：来源标记指向的插件要**确实在已安装清单里**才算受管（卸载走插件
 * 整体，与 core 按账本判定的 PLUGIN_MANAGED 守卫一致）。指向不存在插件的来源是孤儿——
 * 插件系统上线前从技能市场装的预置被 0054 迁移改写成了 `plugin://com.kepcup/starter-skills/…`，
 * 而该 id 既不在插件表也不在内置目录——按普通公共技能给卸载入口，否则用户两头都删不掉。
 * 清单尚未拉到时按受管处理：宁可晚一拍出现卸载按钮，不闪一下点了就报错的按钮。
 */
export function managingPluginOfSkill(
  sourceUrl: string,
  installed: { readonly loaded: boolean; has(pluginId: string): boolean },
): string | null {
  const pluginId = pluginIdOfSkillSource(sourceUrl);
  if (pluginId === null) return null;
  return !installed.loaded || installed.has(pluginId) ? pluginId : null;
}

/**
 * 受插件管理的 MCP server → 插件 id；其他 server 返回 null。
 * 固定投影（`source.kind === 'plugin'`）与实例落地（`source.kind === 'instance'`，
 * 即腾讯文档这类工具服务的 server）都算受管——结构化字段由 core 的 PLUGIN_MANAGED
 * 守卫看护，渲染层按同一口径隐藏编辑 / 删除入口。
 */
export function managedServerPluginId(server: McpServer): string | null {
  return server.source?.kind === 'plugin' || server.source?.kind === 'instance'
    ? server.source.pluginId
    : null;
}
