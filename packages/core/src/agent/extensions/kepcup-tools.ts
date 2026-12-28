import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent';
import type { AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import type { ImageContent, JsonValue, TextContent } from '@earendil-works/pi-ai';
import { executeToolSafely, toolResultBlocks, type ToolResultBlock } from '../tool-execution.js';
import { buildUpdatePlanTool } from '../../tools/plan-tools.js';
import type { KepcupRunWiring } from './wiring.js';
import type { ToolContext, ToolDefinition, ToolResult } from '../types.js';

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
  // D145 M2 补审清单（todo §12.5 移交，逐工具结论见 04-agent-runtime 工具目录）：
  // 出卡 / 等用户 / 编排等待 / 用户承诺类一律 model-only；只读查询保持 direct。
  'settings_change',
  'propose_profile_change',
  'delegate_to_bot',
  'relay_to_bot',
  'cancel_delegation',
  'collect_delegate_results',
  'wait_for_task',
  'send_to_task',
  'update_delegation',
  'offer_schedule',
  'schedule',
  'cancel_schedule',
  'suggest_route',
  'watch_create',
  'watch_stop',
  // P2-4（审查补差）：访谈提问卡（调用后本轮即结束）与 InkCop 移交——交互 /
  // 移交类，脚本不可调（call_inkcop_agent 在对话轮面，防御性登记同 delegate_to_bot）。
  'ask_question',
  'call_inkcop_agent',
  // 分组负责人（分组大管家）跨成员写操作：全部出阻塞确认卡 / 等用户决定，脚本不可调。
  'create_group_member',
  'delete_group_member',
  'set_member_workdir',
  'set_member_plugins',
  'enable_member_plugin',
]);

/** AgentToolResult 形态（details 为必填字段，kepcup 工具不使用）。 */
type PiToolResult = {
  content: Array<TextContent | ImageContent>;
  details: undefined;
  terminate?: boolean;
  /** 仅嵌套失败置位（P2-3）：脚本侧 toScriptValue 对 isError 结果 reject。 */
  isError?: boolean;
  /**
   * D145 M3（C.1）：声明了 `outputSchema` 的工具（MCP 包装工具恒声明）在
   * codemode 脚本里的嵌套调用取值 = structuredContent（pi toScriptValue）。
   * 不发给模型（pi 只发 content 块）。MCP 结果经 mcp/tools.ts 的 JSON 往返
   * 已是纯 JSON（pi 要求 JsonValue）。
   */
  structuredContent?: JsonValue;
};

function registerKepcupTool(pi: ExtensionAPI, tool: ToolDefinition, wiring: KepcupRunWiring): void {
  pi.registerTool({
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters as never,
    // D145 M3（C.1/C.2）：MCP / 应用包装工具按构建时映射（mcp/tools.ts 的
    // `pi.exposure`——codemode 缺省 / 勾选 direct / 大型 server deferred）注册；
    // namespace / annotations / outputSchema 一并透传。业务工具不变。
    ...(tool.pi !== undefined
      ? {
          ...(tool.pi.namespace !== undefined ? { namespace: tool.pi.namespace as never } : {}),
          ...(tool.pi.annotations !== undefined
            ? { annotations: tool.pi.annotations as never }
            : {}),
          ...(tool.pi.outputSchema !== undefined
            ? { outputSchema: tool.pi.outputSchema as never }
            : {}),
        }
      : {}),
    exposure: tool.pi?.exposure ?? (MODEL_ONLY_TOOLS.has(tool.name) ? 'model-only' : 'direct'),
    execute: async (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: AgentToolUpdateCallback | undefined,
    ): Promise<PiToolResult> => {
      void _onUpdate;
      // D145 M2（Phase B）：codemode 脚本的 ctx.executeTool 嵌套调用（run-guard
      // 在 tool_call 钩子登记，先于本 execute）。嵌套结果进脚本不进上下文：
      // 不截断、不 spill（todo §5.1 第 4 条）；<untrusted> 包裹由工具在
      // ctx.nested 分支自行放行（脱敏照旧）。顶层调用照常整形。
      const nested = wiring.nestedToolCalls.ids.has(String(toolCallId));
      const ctx: ToolContext = {
        identity: wiring.spec.identity,
        toolCallId: String(toolCallId),
        signal: signal ?? new AbortController().signal,
        terminate: (reason) => wiring.markTerminated(reason),
        progress: (text) => wiring.emit({ type: 'progress', payload: { text, transient: true } }),
        ...(nested ? { nested: true } : {}),
      };
      try {
        // Tool failures never break the loop: they return as tool output.
        const result = await executeToolSafely(
          tool,
          params,
          ctx,
          wiring.effects,
          nested ? undefined : wiring.spec.toolOutputSpill,
          (error) =>
            wiring.logger.warn({ error }, 'tool-call finalizer failed (once grant revocation)'),
        );
        // terminate 工具（skip_reply / start_task / delegate_to_bot 等）以工具结果
        // `terminate: true` 结束循环：这里记引擎级静默标记（同 ctx.terminate），
        // 结算时据此判定 skipReply——不能靠最后一条 assistant 的 stopReason 反推
        // （maxTurns 到点结束同样停在 toolUse，会被误判为静默结束）。嵌套脚本里
        // 的调用不结束本轮 run，不记。
        if (!nested && result.terminate) wiring.markTerminated(tool.name);
        wiring.executedResults.set(String(toolCallId), result);
        return {
          content: (nested
            ? nestedResultBlocks(result)
            : toolResultBlocks(result, wiring.acceptsImages.current)) as Array<
            TextContent | ImageContent
          >,
          details: undefined,
          // P2-3（审查修正）：嵌套失败的 pi 语义对齐——顶层失败是普通结果内容
          // （ok:false 不打断 loop，isError 不置位，模型看到错误文本继续）；脚本
          // 里失败的调用应 **reject**（toScriptValue 对 isError 结果 throw），
          // 否则 allSettled 的失败分支看起来像成功。影响面仅脚本可见语义与
          // codemode 的 details 调用状态（嵌套不进转录 / run_steps / LoopGuard）。
          ...(nested && result.ok === false ? { isError: true } : {}),
          // D145 M3（C.1）：MCP 结果的结构化整包（secrets 已脱敏，JSON 纯净）——
          // 声明了 outputSchema 的工具，脚本取值走这里（含 isError 结果：pi MCP
          // 语义是脚本拿到带 isError 标记的结果自己判断）。
          ...(result.structuredContent !== undefined
            ? { structuredContent: result.structuredContent as JsonValue }
            : {}),
          ...(result.terminate ? { terminate: true } : {}),
        };
      } finally {
        // 收尾即注销：tool_result 钩子的注销对已执行的调用是冗余兜底；被 pi
        // 跳过 tool_result 钩子的路径（找不到的工具、blocked 后的 immediate
        // 结果）也不会留下陈旧条目。
        if (nested) wiring.nestedToolCalls.release(String(toolCallId));
      }
    },
  });
  wiring.toolSchemas.push({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  });
}

/**
 * 嵌套调用的脚本可见内容：全文（不截断）+ 原样图片块（pi 的 toScriptValue 对
 * 无 outputSchema 的工具只取 text，图片块不影响脚本取值）。顶层调用的降级提示
 * / 截断标记不出现——那些是给模型的整形。
 */
function nestedResultBlocks(result: ToolResult): ToolResultBlock[] {
  return [
    { type: 'text', text: result.content },
    ...(result.images !== undefined && result.images.length > 0
      ? result.images.map((image) => ({
          type: 'image' as const,
          data: image.base64,
          mimeType: image.mimeType,
        }))
      : []),
  ];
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

/**
 * kepcup-mcp 扩展（D145 M3 Phase C 形态，todo §6 C.1/C.2）：MCP / 应用包装工具
 * （`ToolDefinition.mcp` / `mcpOf` 标记）经 registerTool 注册——连接仍由
 * McpService 跨 run 持有，审批 / 污点 / 脱敏留在包装工具的 execute 内；
 * namespace（按 server / 应用分组）/ annotations（MCP 官方语义）/
 * outputSchema（codemode 拿 structuredContent）/ exposure（codemode 缺省、
 * 勾选 direct、大型 server deferred）按 mcp/tools.ts 的构建时映射透传；工具名
 * `mcp_{serverId}_{tool}` / `app_{slug}_{tool}` 不改。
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
