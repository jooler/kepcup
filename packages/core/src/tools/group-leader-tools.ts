import { Type } from 'typebox';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';

/**
 * 分组负责人（分组大管家）工具：
 *
 * - `create_group_member`：在负责人所在分组（同 `bot.kind`）新建成员；
 * - `delete_group_member`：删除本组 active 成员（不能删自己 / 管家 / 项目负责人）；
 * - `set_member_workdir`：指定本组成员私聊对话的工作目录；
 * - `set_member_plugins` / `enable_member_plugin`：为本组成员整体替换 / 追加启用插件。
 *
 * 所有写操作都经校验后提交 `group_leader_action` 确认卡（阻塞等用户决定，永不自动批准），
 * 批准后由宿主确定性执行。**没有任何设置 / 更换分组负责人的工具或参数**——负责人变更
 * 只能由用户在右栏「安全与治理」开关操作；也不能改成员的分组（kind）。
 *
 * 仅分组负责人（任务 loop）注册：工具面前置由 orchestrator 判定。
 */

/** 一次分组负责人跨 Bot 操作的输入（宿主侧再校验权限后出确认卡）。 */
export type GroupLeaderActionInput =
  | {
      action: 'create_member';
      name: string;
      bio: string;
      expertise: string;
      responsibilities: string;
    }
  | { action: 'delete_member'; botId: string }
  | { action: 'set_workdir'; botId: string; path: string }
  | { action: 'set_plugins'; botId: string; pluginIds: string[] }
  | { action: 'enable_plugin'; botId: string; pluginId: string };

/** The slice of the host the group leader tools need. */
export interface GroupLeaderToolFacade {
  /**
   * 校验 → 提交确认卡 → 等用户决定 → 批准后确定性执行。
   * 返回给模型的结果文本（ok=false 时给出原因，不修改任何数据）。
   */
  request(
    identity: RunIdentity,
    input: GroupLeaderActionInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; message: string }>;
}

const NAME_MAX_CHARS = 40;
const FIELD_MAX_CHARS = 500;

function invalid(content: string): ToolResult {
  return { ok: false, content, errorCode: 'INVALID_INPUT' };
}

function resultText(result: { ok: boolean; message: string }): ToolResult {
  return result.ok
    ? { ok: true, content: result.message }
    : { ok: false, content: result.message, errorCode: 'INVALID_INPUT' };
}

export function buildGroupLeaderTools(input: {
  identity: RunIdentity;
  groupLeader: GroupLeaderToolFacade;
}): ToolDefinition[] {
  const { identity, groupLeader } = input;

  const createGroupMember: ToolDefinition<{
    name: string;
    bio?: string;
    expertise?: string;
    responsibilities?: string;
  }> = {
    name: 'create_group_member',
    description:
      '在本分组新建一个数字员工（自动归入你所在的分组），提交确认卡由用户确认后创建。name 必填；bio / expertise / responsibilities 写清它的定位与职责。你不能新建管家、不能跨组、不能替换或指定分组负责人。',
    parameters: Type.Object({
      name: Type.String({ description: `新成员的名字（≤ ${NAME_MAX_CHARS} 字）` }),
      bio: Type.Optional(Type.String({ description: '一句话简介：它是谁、帮用户做什么' })),
      expertise: Type.Optional(Type.String({ description: '擅长的领域' })),
      responsibilities: Type.Optional(Type.String({ description: '具体负责哪些事' })),
    }),
    execute: async (params, ctx) => {
      const name = params.name.trim();
      if (name.length === 0) return invalid('name 不能为空');
      if (name.length > NAME_MAX_CHARS) return invalid(`名字太长（≤ ${NAME_MAX_CHARS} 字）`);
      return resultText(
        await groupLeader.request(
          identity,
          {
            action: 'create_member',
            name,
            bio: (params.bio ?? '').trim().slice(0, FIELD_MAX_CHARS),
            expertise: (params.expertise ?? '').trim().slice(0, FIELD_MAX_CHARS),
            responsibilities: (params.responsibilities ?? '').trim().slice(0, FIELD_MAX_CHARS),
          },
          ctx?.signal !== undefined ? { signal: ctx.signal } : undefined,
        ),
      );
    },
  };

  const deleteGroupMember: ToolDefinition<{ bot_id: string }> = {
    name: 'delete_group_member',
    description:
      '删除本分组的一个成员（仅本组 active 成员；不能删自己、管家、项目负责人），提交确认卡由用户确认后删除。删除不可恢复：先确认该成员不是任何项目组的负责人。',
    parameters: Type.Object({
      bot_id: Type.String({ description: '要删除的成员 bot_id（用 list_bots 按分类查找）' }),
    }),
    execute: async (params, ctx) => {
      const botId = params.bot_id.trim();
      if (botId.length === 0) return invalid('bot_id 不能为空');
      return resultText(
        await groupLeader.request(
          identity,
          { action: 'delete_member', botId },
          ctx?.signal !== undefined ? { signal: ctx.signal } : undefined,
        ),
      );
    },
  };

  const setMemberWorkdir: ToolDefinition<{ bot_id: string; path: string }> = {
    name: 'set_member_workdir',
    description:
      '指定本分组成员私聊对话的工作目录（目录路径），提交确认卡由用户确认后设置。成员有进行中的任务时会失败。',
    parameters: Type.Object({
      bot_id: Type.String({ description: '目标成员的 bot_id' }),
      path: Type.String({ description: '要绑定的工作目录路径' }),
    }),
    execute: async (params, ctx) => {
      const botId = params.bot_id.trim();
      const path = params.path.trim();
      if (botId.length === 0) return invalid('bot_id 不能为空');
      if (path.length === 0) return invalid('path 不能为空');
      return resultText(
        await groupLeader.request(
          identity,
          { action: 'set_workdir', botId, path },
          ctx?.signal !== undefined ? { signal: ctx.signal } : undefined,
        ),
      );
    },
  };

  const setMemberPlugins: ToolDefinition<{ bot_id: string; plugin_ids: string[] }> = {
    name: 'set_member_plugins',
    description:
      '整体替换本分组成员的启用插件集（plugin_ids 为空 = 清空启用插件；插件必须已安装），提交确认卡由用户确认后写入。',
    parameters: Type.Object({
      bot_id: Type.String({ description: '目标成员的 bot_id' }),
      plugin_ids: Type.Array(Type.String(), {
        description: '要启用的插件 id 列表（整体替换）',
      }),
    }),
    execute: async (params, ctx) => {
      const botId = params.bot_id.trim();
      if (botId.length === 0) return invalid('bot_id 不能为空');
      const pluginIds = [
        ...new Set(params.plugin_ids.map((id) => id.trim()).filter((id) => id.length > 0)),
      ];
      return resultText(
        await groupLeader.request(
          identity,
          { action: 'set_plugins', botId, pluginIds },
          ctx?.signal !== undefined ? { signal: ctx.signal } : undefined,
        ),
      );
    },
  };

  const enableMemberPlugin: ToolDefinition<{ bot_id: string; plugin_id: string }> = {
    name: 'enable_member_plugin',
    description:
      '为本分组成员追加启用一个已安装的插件（保留其已启用的其它插件），提交确认卡由用户确认后写入。',
    parameters: Type.Object({
      bot_id: Type.String({ description: '目标成员的 bot_id' }),
      plugin_id: Type.String({ description: '要启用的插件 id（必须已安装）' }),
    }),
    execute: async (params, ctx) => {
      const botId = params.bot_id.trim();
      const pluginId = params.plugin_id.trim();
      if (botId.length === 0) return invalid('bot_id 不能为空');
      if (pluginId.length === 0) return invalid('plugin_id 不能为空');
      return resultText(
        await groupLeader.request(
          identity,
          { action: 'enable_plugin', botId, pluginId },
          ctx?.signal !== undefined ? { signal: ctx.signal } : undefined,
        ),
      );
    },
  };

  return [
    createGroupMember,
    deleteGroupMember,
    setMemberWorkdir,
    setMemberPlugins,
    enableMemberPlugin,
  ] as ToolDefinition[];
}
