import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { Message as PiAgentMessage } from '@earendil-works/pi-ai';
import { TaskContextCompactor } from '../context/compaction.js';
import { currentPlanPrompt, currentPlanText } from '../../tools/plan-tools.js';
import { toolSchemaReserveTokens } from './kepcup-tools.js';
import type { KepcupRunWiring } from './wiring.js';

/**
 * D145 A1：run 上下文扩展。
 *
 * - `before_agent_start`：kepcup 系统提示整段注入（返回 `systemPrompt` → pi 以
 *   forced prompt 投影：请求的系统消息折叠为单头，转录保持结构化段）。每 run
 *   恰好构建一次、逐字节复用（缓存前缀稳定）；构建失败结算 failed（pi 会吞
 *   掉处理器异常，必须显式失败而不是让 run 以 pi 缺省提示继续）。
 * - `context`（≈ 现行 transformContext）：D93 压缩（TaskContextCompactor 以
 *   开关并存，本阶段不退役；路由重启后置空重建）+ 计划尾部注入（只在变化时
 *   追加、不改前缀；只影响本次请求、不进 session——todo §4.2 口径）。永不
 *   抛错：压缩失败降级为原 transcript。
 * - `before_provider_request`：只读观察 → run_steps `request` 记录
 *   （「模型看到的一切都在日志里」），不替换 payload。
 */
export function runContextExtension(wiring: KepcupRunWiring): InlineExtension {
  return {
    name: 'kepcup-run-context',
    hidden: true,
    factory: (pi) => {
      let frozenSystemPrompt: string | null = null;

      pi.on('before_agent_start', async () => {
        if (frozenSystemPrompt === null) {
          try {
            frozenSystemPrompt = await wiring.spec.buildSystemPrompt();
          } catch (error) {
            // Never cache a failed build: the run cannot send a request now, and
            // settling failed here beats silently continuing on pi's own prompt
            // (pi swallows handler errors).
            wiring.logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              'run system prompt build failed',
            );
            wiring.failBootstrap({
              code: 'INTERNAL',
              message: `系统提示构建失败：${error instanceof Error ? error.message : String(error)}`,
            });
            return undefined;
          }
        }
        return { systemPrompt: frozenSystemPrompt };
      });

      // D93: automatic context compaction for built-in task / subagent runs.
      // The compactor only shapes the transcript this request sees; run_steps
      // keep the full process (design 43 §3.4). Rebuilt after a route switch:
      // the window/output limits follow the model now in use, and its cached
      // summary indexes into the old transcript shape.
      const buildCompactor = (): TaskContextCompactor | null => {
        const compaction = wiring.spec.compaction;
        if (compaction === undefined) return null;
        if (wiring.spec.identity.loopType !== 'task' && wiring.spec.identity.loopType !== 'subagent') {
          return null;
        }
        const model = wiring.currentModel.current;
        return new TaskContextCompactor({
          contextWindow: Number(model?.contextWindow ?? 0),
          maxOutputTokens: Number(model?.maxTokens ?? 0),
          toolSchemaReserveTokens: toolSchemaReserveTokens(wiring),
          taskBrief: wiring.spec.messages[0]?.content ?? '',
          currentPlan: () => currentPlanText(wiring.planState.current),
          complete: (input) => wiring.completeForCompaction(input),
          onProgress: (text) => wiring.emit({ type: 'progress', payload: { text } }),
          logger: wiring.logger,
        });
      };

      pi.on('context', async (event, ctx) => {
        let messages = event.messages as PiAgentMessage[];
        const original = messages;
        if (wiring.compactor.current === null) {
          wiring.compactor.current = buildCompactor();
        }
        const compactor = wiring.compactor.current;
        if (compactor !== null) {
          try {
            // pi 的 context 事件不携带 system 消息（emitContext 过滤后由 pi 还原），
            // 而旧管线 transformContext 的输入含头部系统提示：旧 prepareRequest 先于
            // transformContext 运行并把提示填进 currentContext 的 system 头
            // （agent-loop.js:128-141），estimateMessageTokens 对 system 计全文
            // （compaction.ts:105）——新旧估算口径一致。这里给压缩器喂一个合成
            // system 头等价重建该口径（恒定保留 + 摘要可见），输出再剥掉——
            // restore 由 pi 把当前 system 消息放回头部，不会重复。
            const withSystem: PiAgentMessage[] =
              frozenSystemPrompt === null
                ? messages
                : [
                    {
                      role: 'system',
                      content: frozenSystemPrompt,
                      timestamp: Date.now(),
                    } as PiAgentMessage,
                    ...messages,
                  ];
            const result = await compactor.transform(withSystem, ctx.signal ?? undefined);
            messages = result.messages.filter(
              (message) => message.role !== 'system',
            ) as PiAgentMessage[];
          } catch (error) {
            wiring.logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              'task context compaction failed; using the original transcript',
            );
            messages = original;
          }
        }
        // D93: the plan lives in run memory. 旧管线把注入过的一次计划消息留在滚动
        // 请求上下文里（prepareRequest 的返回替换 currentContext，跨 turn 持续），
        // 所以「计划变化后的每个请求」都恰好带一条计划消息、不堆叠、不进 system。
        // 新管线每个请求从 session state 重建（无历史计划块），等价口径 =
        // **plan 非空时每个请求都在尾部追加恰好一条**；本请求消息流里 steer 等
        // 排队消息在它之前到达（context 处理器最后运行），计划保持最后一条 user。
        const plan = currentPlanPrompt(wiring.planState.current);
        if (plan.length > 0) {
          messages = [
            ...messages,
            { role: 'user', content: plan, timestamp: Date.now() } as PiAgentMessage,
          ];
        }
        if (messages === original) return undefined;
        return { messages: messages as never };
      });

      pi.on('before_provider_request', (event) => {
        wiring.emit({ type: 'request', payload: event.payload });
        // 只读观察：返回 undefined 不替换 payload。
        return undefined;
      });

      // P2-2：pi-ai 对每个 provider HTTP 响应（含错误响应）回调 onResponse
      // （openai-completions.js:140-142），AgentSession 转成 after_provider_response。
      // agent 层重试只对 errorMessage 正则分类，头语义在这里接回：响应声明
      // x-should-retry: false 时记录标记，auto_retry_start 判定后重置。
      pi.on('after_provider_response', (event) => {
        const headers = event.headers ?? {};
        const key = Object.keys(headers).find((name) => name.toLowerCase() === 'x-should-retry');
        wiring.noRetryHint.current =
          key !== undefined && String(headers[key]).trim().toLowerCase() === 'false';
      });
    },
  };
}

