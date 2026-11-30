import { TOOL_OUTPUT_MAX_CHARS } from '@kepcup/shared';
import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { untrustedBlock } from '../../infra/data-boundary.js';
import { truncateToBudget } from '../tokens.js';
import { toolResultBlocks } from '../tool-execution.js';
import type { ToolResult } from '../types.js';
import type { KepcupRunWiring } from './wiring.js';

/**
 * D145 A1：run 守卫扩展（A0 原生钩子逻辑平移到 SDK 扩展事件）。
 *
 * - `tool_call`（= pi beforeToolCall）：LoopGuard block + 工具集校验。工具集
 *   校验由 pi 的 prepareToolCall 承担（找不到直接 `Tool <name> not found`，
 *   发生在钩子之前，DEV-155）；这里只做空转 block。被 block 的调用不执行
 *   工具本体（不触发 executeToolSafely，台账 begin 不发生）。
 * - `tool_result`（= pi afterToolCall）：LoopGuard record / warn 后缀 /
 *   kepcup `tool_result` 事件。带 `parentToolCallId` 的嵌套调用不整形、不记
 *   LoopGuard、不发 kepcup 事件（结果进脚本不进上下文；M1 无 codemode，防御
 *   性口径，O7 留待 M2 实测拍板）。
 * - `turn_end`：token 软预算（D93 §5.1，只 steer 收敛、永不 abort）。轮数上限
 *   不在这里——pi 扩展的 BoundaryResult 只能 `continue` 不能结束，结束走
 *   PiEngine 对 `agent.finishTurn` 的链式包装（结算语义保持 completed）。
 */

const LOOP_NONFATAL_BLOCK_TEXT =
  '检测到重复操作（LOOP_DETECTED）：本次调用没有执行。请停止重复，改用其他做法或直接给出结果。';
const LOOP_FATAL_BLOCK_TEXT =
  '检测到被阻止的重复操作仍在继续：任务中止（LOOP_DETECTED）。请换一种方法，或把当前进展写进结果。';
const LOOP_PROGRESS_TEXT = '检测到重复操作，请换一种方法';

/**
 * pi 扩展工具（codemode 等）的结果 → kepcup ToolResult：只取文本块拼接（图片块
 * 按 ToolResult.images 同款形状保留，供 imageCount 计数）。无 errorCode / outcome /
 * sensitiveParams——这些是 kepcup execute 外壳的字段。
 */
function synthesizedResult(content: unknown, isError: boolean): ToolResult {
  const blocks = Array.isArray(content) ? content : [];
  const text = blocks
    .filter((block) => (block as { type?: string }).type === 'text')
    .map((block) => String((block as { text?: string }).text ?? ''))
    .join('\n');
  const images = blocks
    .filter((block) => (block as { type?: string }).type === 'image')
    .map((block) => {
      const image = block as { data?: string; mimeType?: string };
      return { base64: image.data ?? '', mimeType: image.mimeType ?? 'image/png' };
    });
  return {
    ok: !isError,
    content: text,
    ...(images.length > 0 ? { images } : {}),
  };
}

export function runGuardExtension(wiring: KepcupRunWiring): InlineExtension {
  return {
    name: 'kepcup-run-guard',
    hidden: true,
    factory: (pi) => {
      pi.on('tool_call', async (event) => {
        // 嵌套调用（codemode 的 ctx.executeTool）：登记在途 id（kepcup-tools 的
        // execute 据此判定 ctx.nested），不计入 LoopGuard（O7 口径：只看顶层，
        // 脚本内合法的重复读与模型空转不同）。P3-5：登记按 parentToolCallId
        // 归组，父调用收尾时整组清理。
        if (event.parentToolCallId !== undefined) {
          wiring.nestedToolCalls.register(String(event.toolCallId), String(event.parentToolCallId));
          return undefined;
        }
        const guardCheck = wiring.loopGuard?.check(event.toolName, event.input);
        if (guardCheck?.block !== true) return undefined;
        const message = guardCheck.fatal ? LOOP_FATAL_BLOCK_TEXT : LOOP_NONFATAL_BLOCK_TEXT;
        wiring.emit({
          type: 'tool_result',
          payload: {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ok: false,
            content: message,
            errorCode: 'LOOP_DETECTED',
          },
        });
        if (guardCheck.fatal) {
          wiring.fail({ code: 'LOOP_DETECTED', message });
        } else {
          wiring.emit({ type: 'progress', payload: { text: LOOP_PROGRESS_TEXT } });
        }
        // pi 把 block 变成携带 reason 的错误工具结果，不打断批次（模型看到错误
        // 后换方法；第二次被阻止的重复在上方 fatal 路径中止任务）。
        return { block: true, reason: message };
      });

      pi.on('tool_result', async (event) => {
        const executed = wiring.executedResults.get(event.toolCallId);
        wiring.executedResults.delete(event.toolCallId);
        // 嵌套调用收尾：先注销在途标记，结果进脚本不进上下文——不整形、不记
        // LoopGuard、不进 run_steps / 台账事件（O7 / todo §5.1 第 4 条）。
        if (event.parentToolCallId !== undefined) {
          wiring.nestedToolCalls.release(String(event.toolCallId));
          return undefined;
        }
        // P3-5（加固）：顶层调用收尾即整组清理其子登记——fire-and-forget 的
        // 嵌套调用在父结果后不再留下陈旧条目，此后模型若伪造同 id 的顶层调用
        // （provider 可控 toolCallId 字符串）拿不到嵌套豁免（不截断 / 不 spill /
        // ctx.nested 放行）。真正在途的子调用不受影响：execute 已在开始时捕获
        // nested 标记，其 tool_result 的注销是冗余 no-op。
        wiring.nestedToolCalls.releaseGroup(String(event.toolCallId));
        // D145 M2：pi 扩展注册的工具（codemode，将来 tool_search）没有 kepcup
        // execute 外壳——executedResults 无条目。从 pi 的事件字段合成 kepcup
        // ToolResult（文本块拼接 + isError），走同一条 LoopGuard / 事件路径，
        // run_steps 与 tool_usage_ledger 才有完整的 tool_call/tool_result 对。
        const synthesized = executed === undefined;
        const result =
          executed ?? synthesizedResult(event.content, event.isError === true);
        try {
          const guardRecord = wiring.loopGuard?.record(event.toolName, event.input, {
            ok: result.ok,
            content: result.content,
          });
          if (guardRecord?.warn === true) {
            result.content = `${result.content}\n\n[空转提醒] 相同的调用与结果已重复 ${guardRecord.count} 次：请换一种做法，或把当前进展写进结果，不要继续重复。`;
            wiring.emit({ type: 'progress', payload: { text: LOOP_PROGRESS_TEXT } });
          }
          // P1-2（审查修正）：pi 扩展工具（codemode）自身输出进上下文，补上
          // kepcup 的统一口径——`TOOL_OUTPUT_MAX_CHARS` 截断 + `<untrusted>` 包裹
          // （pi 的 codemode 输出预算（缺省 10k token）不是数据边界；工具产物是
          // 数据）。模型可见内容经钩子覆写返回；kepcup `tool_result` 事件 /
          // run_steps 携带同一整形文本（与 MCP 工具的包裹内容入档一致）。
          // spill 不做：pi 的溢出写它自己的 output files（系统临时目录）并把
          // 路径放进结果正文，与 kepcup 的 workspace 写域落点不同——差异记录在
          // 执行报告（04 文档已注明）。LoopGuard record 在包裹前用原文（上方）。
          const modelContent = synthesized
            ? untrustedBlock(truncateToBudget(result.content, TOOL_OUTPUT_MAX_CHARS).text)
            : result.content;
          wiring.emit({
            type: 'tool_result',
            payload: {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              ok: result.ok,
              content: modelContent,
              ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
              // W2: a tool-reported effect outcome (MCP transport failure) counts too.
              ...((result.outcome ?? result.effect?.outcome) !== undefined
                ? { outcome: result.outcome ?? result.effect?.outcome }
                : {}),
              ...(result.sensitiveParams !== undefined && result.sensitiveParams.length > 0
                ? { sensitiveParams: result.sensitiveParams }
                : {}),
              // 按工具用量估算：只有模型真的收到图片时才计入图片成本。
              ...(wiring.acceptsImages.current &&
              result.images !== undefined &&
              result.images.length > 0
                ? { imageCount: result.images.length }
                : {}),
            },
          });
          // warned 结果必须把后缀带进模型可见内容——kepcup 工具从后缀后的
          // content 重建 blocks（截断 / 图像降级规则与 execute 相同）；合成路径的
          // 覆写即包裹后的文本块（warn 后缀已在包裹前的 content 里）。terminate
          // 不需要带：pi 的 override 合并保留 execute 原结果的 terminate。
          if (guardRecord?.warn === true) {
            if (synthesized) {
              return {
                content: [
                  { type: 'text', text: modelContent },
                  ...(wiring.acceptsImages.current && result.images !== undefined
                    ? result.images.map((image) => ({
                        type: 'image' as const,
                        data: image.base64,
                        mimeType: image.mimeType,
                      }))
                    : []),
                ] as never,
              };
            }
            return {
              content: toolResultBlocks(result, wiring.acceptsImages.current) as never,
            };
          }
          if (synthesized) {
            // 未 warn 的合成路径也要覆写：模型可见内容 = 包裹后的文本（原始
            // content 不带边界）。
            return {
              content: [
                { type: 'text', text: modelContent },
                ...(wiring.acceptsImages.current && result.images !== undefined
                  ? result.images.map((image) => ({
                      type: 'image' as const,
                      data: image.base64,
                      mimeType: image.mimeType,
                    }))
                  : []),
              ] as never,
            };
          }
          return undefined;
        } catch (error) {
          // 钩子抛错会让 pi 用错误结果替换真实结果；降级为保留已执行结果
          // （与 transformContext / compaction 同一契约：永不从这里打断 loop）。
          wiring.logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'tool result post-processing failed; keeping the executed result',
          );
          return undefined;
        }
      });

      pi.on('turn_end', async () => {
        // D93 §5.1: task token soft budget. 0 = off; never abort, only converge.
        // warn (80%) / reach (100%) 的一次性判定在引擎侧（wiring.checkSoftBudget）。
        wiring.checkSoftBudget();
        return undefined;
      });
    },
  };
}
