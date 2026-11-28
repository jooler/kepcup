import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent';
import type { AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { estimateTokens } from '../tokens.js';
import { executeToolSafely, toolResultBlocks } from '../tool-execution.js';
import { buildUpdatePlanTool } from '../../tools/plan-tools.js';
import type { KepcupRunWiring } from './wiring.js';
import type { ToolContext, ToolDefinition } from '../types.js';

/**
 * D145 A1：kepcup 工具面扩展。kepcup 的 ToolDefinition（业务工具 + 编码七件 +
 * MCP / 应用包装工具 + update_plan）逐个经 `registerTool` 注册进 SDK 会话；
 * `execute` 外壳 = `executeToolSafely`（W2/W4 台账、D75 调用作用域、spill、
 * 工具内审批——审批留在工具执行内部，不迁 tool_call 钩子）。
 *
 * 与 pi 内建同名时以 kepcup 为准：SDK 的工具注册表后注册者覆盖内建定义
 * （agent-session.js _refreshToolRegistry：custom 覆盖 baseToolDefinitions），
 * 配合 createAgentSession 的 `noTools: 'builtin'`（内建 read/bash/edit/write
 * 不激活），工具面与现行 `buildResponseTools` 一致。
 *
 * exposure：M1 阶段 codemode 未接入（Phase B），exposure 只影响未来脚本可达
 * 性——交互 / 编排 / 终止类按 §5 清单标 `model-only`（声明但不被其他工具调用），
 * 其余 `direct`。MCP exposure / namespace / annotations / outputSchema 的精修
 * 属 M3（todo/pi-ecosystem-alignment.md §6 C.1/C.2）。
 */

/** 交互 / 编排 / 终止类工具：模型可声明调用，脚本（codemode）永不可调。 */
export const MODEL_ONLY_TOOLS: ReadonlySet<string> = new Set([
  // §5 清单（必列）
  'ask_user',
  'request_access',
  'request_network',
  'acquire_workdir_write',
  'skip_reply',
  'update_plan',
  'start_task',
  'inject_task',
  'delegate_task',
  'send_message',
  // 其余逐个审定（完整清单见执行报告）：出卡 / 审批 / 编排类一律 model-only。
  'request_unsandboxed',
  'request_environment',
  'cancel_task',
  'plugin_request_install',
  'app_request_connection',
  'mail_request_setup',
  'save_profile',
  'finish_setup',
  'present',
  'propose_bots',
  'propose_bot',
  'propose_project',
  'propose_handover',
  'capability_call',
]);

/** AgentToolResult 形态（details 为必填字段，kepcup 工具不使用）。 */
type PiToolResult = {
  content: Array<TextContent | ImageContent>;
  details: undefined;
  terminate?: boolean;
};

function registerKepcupTool(pi: ExtensionAPI, tool: ToolDefinition, wiring: KepcupRunWiring): void {
  pi.registerTool({
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters as never,
    exposure: MODEL_ONLY_TOOLS.has(tool.name) ? 'model-only' : 'direct',
    execute: async (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: AgentToolUpdateCallback | undefined,
    ): Promise<PiToolResult> => {
      void _onUpdate;
      const ctx: ToolContext = {
        identity: wiring.spec.identity,
        toolCallId: String(toolCallId),
        signal: signal ?? new AbortController().signal,
        terminate: (reason) => wiring.markTerminated(reason),
        progress: (text) => wiring.emit({ type: 'progress', payload: { text, transient: true } }),
      };
      // Tool failures never break the loop: they return as tool output.
      const result = await executeToolSafely(
        tool,
        params,
        ctx,
        wiring.effects,
        wiring.spec.toolOutputSpill,
      );
      wiring.executedResults.set(String(toolCallId), result);
      return {
        content: toolResultBlocks(result, wiring.acceptsImages.current) as Array<
          TextContent | ImageContent
        >,
        details: undefined,
        ...(result.terminate ? { terminate: true } : {}),
      };
    },
  });
  wiring.toolSchemas.push({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  });
}

/**
 * 组装 kepcup-tools 内联扩展（每 run 一个实例，闭包持有 run 状态）：注册业务
 * 工具（MCP / 应用包装工具交给 kepcup-mcp）与 update_plan。
 */
export function kepcupToolsExtension(wiring: KepcupRunWiring): InlineExtension {
  return {
    name: 'kepcup-tools',
    hidden: true,
    factory: (pi) => {
      for (const tool of wiring.spec.tools) {
        if (tool.mcp !== undefined || tool.mcpOf !== undefined) continue;
        registerKepcupTool(pi, tool, wiring);
      }
      // D93: only built-in pi tasks get update_plan; external agents have native
      // todo tools and subagents have bounded runs. Registered last（与现行
      // runTools = [...spec.tools, planTool] 的声明顺序一致）。
      if (wiring.spec.identity.loopType === 'task') {
        const planTool = buildUpdatePlanTool({
          getPlan: () => wiring.planState.current,
          setPlan: (state) => {
            wiring.planState.current = state;
          },
          onProgress: (text) => wiring.emit({ type: 'progress', payload: { text } }),
        });
        registerKepcupTool(pi, planTool, wiring);
      }
    },
  };
}

/** 压缩器预留 token：已注册工具 schema 的估算值（现行同口径）。 */
export function toolSchemaReserveTokens(wiring: KepcupRunWiring): number {
  if (wiring.toolSchemas.length === 0) return 0;
  return Math.max(0, estimateTokens(JSON.stringify(wiring.toolSchemas)));
}

/**
 * kepcup-mcp 扩展（M1 简化形态，todo §4.2 第 2 条）：MCP / 应用工具按现行
 * mcp/tools.ts 包装的普通工具（`ToolDefinition.mcp` / `mcpOf` 标记）经
 * registerTool 注册——连接仍由 McpService 跨 run 持有，审批 / 污点 / 脱敏留在
 * 包装工具的 execute 内。exposure / namespace / annotations / outputSchema 的
 * 生态化映射留给 M3（§6 C.1 / C.2）；工具名 `mcp_{serverId}_{tool}` /
 * `app_{slug}_{tool}` 不改。
 */
export function kepcupMcpExtension(wiring: KepcupRunWiring): InlineExtension {
  return {
    name: 'kepcup-mcp',
    hidden: true,
    factory: (pi) => {
      for (const tool of wiring.spec.tools) {
        if (tool.mcp === undefined && tool.mcpOf === undefined) continue;
        registerKepcupTool(pi, tool, wiring);
      }
    },
  };
}
