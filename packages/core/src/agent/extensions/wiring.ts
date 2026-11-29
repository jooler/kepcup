import type { Message as PiAgentMessage } from '@earendil-works/pi-ai';
import type { AnyModel } from '../models.js';
import type { LoopGuard } from '../loop-guard.js';
import type { TaskContextCompactor } from '../context/compaction.js';
import type { EffectRecorder } from '../effects/recorder.js';
import type { CoreLogger } from '../../infra/logger.js';
import type {
  CompactionCompleteInput,
  CompactionCompleteResult,
} from '../context/compaction.js';
import type {
  EngineEvent,
  RunSpec,
  ToolResult,
} from '../types.js';
import type { PlanState } from '../../tools/plan-tools.js';

/**
 * D145 A1：一个 run 的扩展共享接线（kepcup 内联扩展之间的可变 run 状态与
 * 引擎回调）。四个扩展（kepcup-tools / kepcup-mcp / run-guard / run-context）
 * 与 RunHandleImpl 通过它协作；业务代码不直接触碰（D21：pi 只经
 * PiEngine / agent/extensions 边界）。
 */
export interface KepcupRunWiring {
  readonly spec: RunSpec;
  readonly logger: CoreLogger;
  readonly effects: EffectRecorder | undefined;

  /** D93 §5.2：任务空转检测；非任务 run 为 null。 */
  readonly loopGuard: LoopGuard | null;

  /** D93：run 内存中的计划状态（update_plan 维护，context 事件下发）。 */
  readonly planState: { current: PlanState | null };

  /** D93 压缩器：懒构建（首次 context 事件），路由重启后置空重建。 */
  readonly compactor: { current: TaskContextCompactor | null };

  /** 当前模型（路由重启后跟随更新）与图像输入能力。 */
  readonly currentModel: { current: AnyModel | null };
  readonly acceptsImages: { current: boolean };

  /** kepcup 工具执行结果按 toolCallId 交接给 tool_result 钩子（A0 同款）。 */
  readonly executedResults: Map<string, ToolResult>;

  /**
   * D145 M2（Phase B）：在途的嵌套调用 id（codemode 脚本经 ctx.executeTool 发起，
   * pi 事件带 parentToolCallId）。run-guard 在 tool_call（执行前）登记、tool_result
   * 注销；kepcup-tools 的 execute 以此判定本调用是嵌套调用，从而不截断 / 不 spill
   * 并给 ctx.nested 置位（结果进脚本不进上下文，todo §5.1 第 4 条）。钩子先于
   * 工具本体运行（pi prepareToolCall → execute），并发嵌套调用各自先登记再执行。
   */
  readonly nestedToolCalls: { current: Set<string> };

  /**
   * P2-2：最近的 provider 响应声明「不应重试」（x-should-retry: false，经
   * after_provider_response 记录）。只对紧随的一次 auto_retry_start 判定生效，
   * 消费后由引擎重置——陈旧标记不误杀后续合法重试。
   */
  readonly noRetryHint: { current: boolean };

  /** 已注册工具的 schema（压缩器预留 token 估算用，扩展注册阶段填充）。 */
  readonly toolSchemas: Array<{ name: string; description: string; parameters: unknown }>;

  /** 引擎回调（RunHandleImpl 提供）。 */
  emit(event: EngineEvent): void;
  markTerminated(reason?: string): void;
  fail(error: { code: string; message: string }): void;
  /** 引导失败（系统提示构建失败等）：结算 failed，不重试。 */
  failBootstrap(error: { code: string; message: string }): void;
  /** 空转检测 reset（steer 时）。 */
  onSteerReset(): void;
  /** 软预算判定（run-guard turn_end 调用；warn 80% / reach 100% 一次性）。 */
  checkSoftBudget(): void;
  /** 软预算 steer；会话就绪前缓冲。 */
  steerSession(text: string): void;
  tokensSoFar(): number;

  /** 压缩摘要调用（PiEngine.complete，外部 Agent 路由时可换引擎）。 */
  completeForCompaction(input: CompactionCompleteInput): Promise<CompactionCompleteResult>;
}

/** 给 compaction.transform 的消息形态（pi-ai Message；custom 等不出现）。 */
export type CompactionMessages = PiAgentMessage[];
