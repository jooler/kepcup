import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { toolResultBlocks } from '../tool-execution.js';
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

export function runGuardExtension(wiring: KepcupRunWiring): InlineExtension {
  return {
    name: 'kepcup-run-guard',
    hidden: true,
    factory: (pi) => {
      pi.on('tool_call', async (event) => {
        // 嵌套调用（codemode 的 ctx.executeTool）不计入 LoopGuard（O7 M1 口径）。
        if (event.parentToolCallId !== undefined) return undefined;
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
        if (executed === undefined) return undefined;
        // 嵌套调用：结果进脚本不进上下文——不整形、不记 LoopGuard、不进 run_steps。
        if (event.parentToolCallId !== undefined) return undefined;
        const result = executed;
        try {
          const guardRecord = wiring.loopGuard?.record(event.toolName, event.input, {
            ok: result.ok,
            content: result.content,
          });
          if (guardRecord?.warn === true) {
            result.content = `${result.content}\n\n[空转提醒] 相同的调用与结果已重复 ${guardRecord.count} 次：请换一种做法，或把当前进展写进结果，不要继续重复。`;
            wiring.emit({ type: 'progress', payload: { text: LOOP_PROGRESS_TEXT } });
          }
          wiring.emit({
            type: 'tool_result',
            payload: {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              ok: result.ok,
              content: result.content,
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
          // warned 结果必须把后缀带进模型可见内容——从后缀后的 content 重建
          // blocks（截断 / 图像降级规则与 execute 相同）。terminate 不需要带：
          // pi 的 override 合并保留 execute 原结果的 terminate。
          if (guardRecord?.warn === true) {
            return {
              content: toolResultBlocks(result, wiring.acceptsImages.current) as never,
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
