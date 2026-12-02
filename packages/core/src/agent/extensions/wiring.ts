import type { Message as PiAgentMessage } from '@earendil-works/pi-ai';
import type { AnyModel } from '../models.js';
import type { LoopGuard } from '../loop-guard.js';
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

  /** 当前模型（路由重启后跟随更新）与图像输入能力。 */
  readonly currentModel: { current: AnyModel | null };
  readonly acceptsImages: { current: boolean };

  /** kepcup 工具执行结果按 toolCallId 交接给 tool_result 钩子（A0 同款）。 */
  readonly executedResults: Map<string, ToolResult>;

  /**
   * D145 M2（Phase B）：在途的嵌套调用（codemode 脚本经 ctx.executeTool 发起，
   * pi 事件带 parentToolCallId）。run-guard 在 tool_call（执行前）登记、
   * tool_result 注销；kepcup-tools 的 execute 以此判定本调用是嵌套调用，从而
   * 不截断 / 不 spill 并给 ctx.nested 置位（结果进脚本不进上下文，todo §5.1
   * 第 4 条）。钩子先于工具本体运行（pi prepareToolCall → execute），并发嵌套
   * 调用各自先登记再执行。
   *
   * D145 M3（P3-5 加固）：parent→children 双结构——`ids` 供 O(1) 查询（execute
   * 的豁免判定），父调用（codemode）收尾时整组清理其全部子登记，fire-and-forget
   * 嵌套在父结果后不再留下陈旧条目（同 id 顶层调用拿不到豁免）。
   */
  readonly nestedToolCalls: NestedToolCalls;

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
  /** Whether a boundary continuation (e.g. P1 pre-send check) can proceed to another turn. */
  canContinueTurn(): boolean;
  /** Whether a tool requested run termination (e.g. skip_reply). */
  isTerminated(): boolean;

  /** 压缩锚定摘要调用（session_before_compact 用；PiEngine.complete，外部 Agent 路由时可换引擎）。 */
  completeForCompaction(input: CompactionCompleteInput): Promise<CompactionCompleteResult>;
}

/** 给 compaction.transform 的消息形态（pi-ai Message；custom 等不出现）。 */
export type CompactionMessages = PiAgentMessage[];

/**
 * D145 M3（P3-5 加固）的嵌套调用登记：parent→children 双结构——`ids` flat 集
 * 供 O(1) 查询（kepcup-tools execute 的豁免判定），children map 供父调用
 * （codemode）收尾时整组清理其全部子登记。fire-and-forget 的嵌套调用在父结果
 * 后不再留下陈旧条目：同 id 的顶层调用拿不到嵌套豁免（不截断 / 不 spill /
 * ctx.nested 的放行只属于真正经 ctx.executeTool 发起的调用）。
 */
export interface NestedToolCalls {
  /** flat 集：当前在途的嵌套调用 id（O(1) 查询）。 */
  readonly ids: ReadonlySet<string>;
  /** 登记（tool_call 钩子，parentToolCallId 归组）。重复登记同 id 以首次为准。 */
  register(toolCallId: string, parentToolCallId: string): void;
  /** 注销单条（tool_result 钩子 / execute finally）。 */
  release(toolCallId: string): void;
  /** 父调用收尾：整组清理该父下仍登记的子调用（含父 id 自身防御性移除）。 */
  releaseGroup(parentToolCallId: string): void;
}

export function createNestedToolCalls(): NestedToolCalls {
  const ids = new Set<string>();
  const childrenOf = new Map<string, Set<string>>();
  return {
    ids,
    register(toolCallId, parentToolCallId) {
      if (ids.has(toolCallId)) return;
      ids.add(toolCallId);
      let children = childrenOf.get(parentToolCallId);
      if (children === undefined) {
        children = new Set<string>();
        childrenOf.set(parentToolCallId, children);
      }
      children.add(toolCallId);
    },
    release(toolCallId) {
      ids.delete(toolCallId);
      // childrenOf 的条目由 releaseGroup 统一回收（单条注销不扫父组——
      // 那需要 id → parent 的反向索引，收益不值）。
    },
    releaseGroup(parentToolCallId) {
      const children = childrenOf.get(parentToolCallId);
      if (children !== undefined) {
        for (const child of children) ids.delete(child);
        childrenOf.delete(parentToolCallId);
      }
      ids.delete(parentToolCallId);
    },
  };
}
