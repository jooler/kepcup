import type {
  AgentPermissionTier,
  McpToolRisk,
  SteerAttachment,
  TaskLoopSettings,
} from '@kepcup/shared';
import type { ToolOutputSpill } from './tool-output-spill.js';

/**
 * "provider/modelId" reference into the model registry; external agents use
 * the pseudo ref `agent:{id}/{model|default}` (D72).
 */
export type ModelRef = string;

/** Execution identity carried by every run and tool call (02-architecture.md). */
export type LoopType =
  | 'triage'
  | 'reflection'
  | 'memory_consolidation'
  | 'profile_curation'
  | 'wiki_maintenance'
  | 'skill_authoring'
  | 'conversation_summary'
  /** D151 对话上下文自动压缩：滚动摘要 + 压缩区间，不产生对话消息。 */
  | 'conversation_compaction'
  /** 宿主 SubAgent（D66）：delegate_task 委派的嵌套子 run，不产生对话消息。 */
  | 'subagent'
  /** D87 组件制作 loop 的阶段 run（widget_craft，嵌套在任务 run 下，不产生对话消息）。 */
  | 'widget_authoring'
  /** D156 后台消息路由（无 botId / conversationId，不产生对话消息）。 */
  | 'message_routing'
  /** D74 Bot 工作流（workflow.md 的步骤顺序执行，非 LLM 循环）。 */
  | 'workflow'
  /** D75 对话轮（替代原 'response'；只读，执行期由工具网关硬拒写）。 */
  | 'turn'
  /** D75 任务（task_writes=false 时只读）。 */
  | 'task'
  /**
   * Host-side pseudo identity (never a runs row): a workdir revert, an install
   * or skill import the system requests on the user's behalf. Not read-only.
   */
  | 'host';

export interface RunIdentity {
  runId: string;
  botId: string | null;
  conversationId: string | null;
  loopType: LoopType;
}

export type RunStatus = 'completed' | 'failed' | 'cancelled';

export interface EngineUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
  /**
   * 实际产生这条用量的供应商 / 模型。run 内换过模型（`currentModelRef`
   * 路由变更）时与 run 启动时的 modelRef 不同，记账按这两个字段走。
   */
  provider?: string;
  model?: string;
}

export interface RunOutcome {
  status: RunStatus;
  /** The model's final text (empty for skip_reply / failures). */
  finalText: string;
  /**
   * Set when the run ended silently: skip_reply / another terminate tool
   * (a tool result with `terminate: true`, recorded as an engine-level
   * termination mark — not inferred from the last assistant stopReason, which
   * also ends on toolUse when maxTurns is reached), or an explicit
   * `ctx.terminate`.
   */
  skipReply: boolean;
  usage: EngineUsage[];
  error?: { code: string; message: string };
}

export type EngineEvent =
  | { type: 'request'; payload: unknown }
  | { type: 'assistant'; payload: unknown }
  /**
   * 模型开始写某条消息的第一个工具调用时，它在工具调用之前写下的说明文字
   * （每条消息至多一次，空文本不发）。同一条消息结束时的 `assistant` 事件
   * 仍带完整文本，订阅方要自己去重；不写入 run_steps。
   */
  | { type: 'assistant_preamble'; payload: { text: string } }
  | {
      type: 'tool_call';
      payload: {
        toolCallId: string;
        toolName: string;
        args: unknown;
        /**
         * Human-readable title (external agents' `tool_call.title`, D72 P5):
         * the status line shows it instead of the tool name.
         */
        title?: string;
      };
    }
  | {
      type: 'tool_result';
      payload: {
        toolCallId: string;
        toolName: string;
        ok: boolean;
        content: string;
        errorCode?: string;
        /** W1: browser action outcome (persisted in run_steps; see ToolResult.outcome). */
        outcome?: ToolOutcome;
        /** W1: params found sensitive at execution time (see ToolResult.sensitiveParams). */
        sensitiveParams?: string[];
        /** 模型实际收到的图片数量（内置 pi；外部 Agent / 无图为 0）。 */
        imageCount?: number;
        /**
         * 文件改动的行数（外部智能体的 ACP diff 内容）：任务详情页工具行
         * 展示「Edited x.ts +9 −1」；内置 pi 的同口径统计在渲染层从工具参数算。
         */
        diffStats?: { added: number; removed: number };
      };
    }
  | {
      type: 'progress';
      /**
       * `transient` = 只更新状态行（run.progress / lastProgress），不写入
       * run_steps：工具执行期间的高频状态提示（「正在执行命令 …」）属于这种，
       * 它们不是模型消息，也不该占任务时间线。
       */
      payload: { text: string; transient?: boolean };
    }
  /** 路由变更后本 run 已换到新的内置模型（run 行的 provider/model 跟着更新）。 */
  | { type: 'route_switched'; payload: { provider: string; model: string } }
  | { type: 'steer'; payload: { text: string; attachments?: SteerAttachment[] } };

export interface EngineMessage {
  role: 'user';
  content: string;
  timestamp: number;
  /**
   * 触发批携带的图片附件（docs/design/20-conversation-media.md）：引擎在模型
   * 支持图像输入（model.input 含 'image'）时转成 image 内容块；不支持时丢弃
   * 字节、在文本后追加提示。与 ToolResult.images 同一判定，字节不持久化。
   */
  images?: Array<{ mimeType: string; base64: string }>;
}

/** D93 自动上下文压缩的模型路由（仅内置 pi 的任务 / 子代理）。 */
export interface RunCompactionSpec {
  /** 轻量摘要模型 ref（'' = 不调用模型，压缩退化为确定性裁剪）。 */
  modelRef: string;
  /** 摘要调用使用的引擎；缺省为当前 PiEngine（外部 Agent 路由时由调用方传入）。 */
  engine?: AgentEngine;
  /** 路由是否仍指向 `modelRef`（设置 / Bot 改模型后不再重试旧厂商）。 */
  isRouteCurrent?: () => boolean | Promise<boolean>;
  /** 摘要调用用量：记入本 run 的 usage_ledger（loopType 仍为 task / subagent）。调用方 await。 */
  onUsage?: (usage: EngineUsage[]) => void | Promise<void>;
}

export interface RunSpec {
  identity: RunIdentity;
  model: ModelRef;
  buildSystemPrompt: () => Promise<string>;
  /**
   * D93：任务 / 子代理的自动上下文压缩路由。缺省 = 不压缩（对话轮与外部
   * 智能体不启用）。`modelRef` 为空时只做确定性裁剪。
   */
  compaction?: RunCompactionSpec;
  /** D93：任务空转检测与软预算；缺省 = 使用默认值（仅内置任务）。 */
  taskLoop?: TaskLoopSettings;
  /**
   * D93 P3：内置任务的大工具输出落盘；缺省 = 只做现有截断。外部智能体
   * 与对话轮不传（工具面与上下文行为保持不变）。
   */
  toolOutputSpill?: ToolOutputSpill;
  messages: EngineMessage[];
  tools: ToolDefinition[];
  /**
   * D145 M2（Phase B）：codemode（pi 官方扩展）是否进入本 run 的工具面。只有
   * 内置引擎的任务 run 在 Bot 开关（`runtime.codemode_enabled`，缺省开）打开时
   * 置 true；对话轮 / 外部智能体 / 后台 loop 不传（O2：任务面 only）。true 时
   * 引擎经 `createCodemodeExtension({ mode: 'on', models: false })` 注册 codemode
   * 工具并以 `tools: ['+codemode']` 激活；缺省 / false = 不注册（工具面不变）。
   */
  codemode?: boolean;
  /** maxTurns ≤ 0 = unlimited (supervisor turns and task Agent loops). */
  limits: { maxTurns: number };
  /**
   * Whether `model` is still what this run's Bot would use. PiEngine stops
   * retrying the old provider once it flips to false. Omitted = never stale.
   */
  isRouteCurrent?: () => boolean | Promise<boolean>;
  /**
   * The model ref this run should use now (`''` / `null` = none). When given,
   * PiEngine compares it with the model the request was sent to instead of
   * using {@link isRouteCurrent}; a change that stops a retry is not a failure:
   * the loop switches to the new model and continues the same transcript
   * (nothing was streamed by the aborted attempt). This is what makes "改 Bot
   * 模型" during a 429 countdown take effect at once rather than after the wait.
   */
  currentModelRef?: () => string | null | Promise<string | null>;
  /**
   * D147 P1 (§3.4): pre-send mailbox check for supervisor turns, invoked at
   * Pi's `turn_end` boundary before a final reply settles (the extension
   * awaits it; the mailbox read is async).
   */
  beforeSendCheck?: () => Promise<{
    content: string;
    images?: Array<{ mimeType: string; base64: string }>;
  } | null>;
  // Cancellation goes through RunHandle.abort() (pi's agent.abort); a spec
  // signal would be dead wiring — the engine never polls it.
  //
  // —— 以下为外部智能体引擎（D72，docs/design/28-external-agents-acp.md）的
  // 可选字段；PiEngine 一律忽略。——
  /**
   * Agent 会话的工作目录（`session/new.cwd`）：本次任务 cwd（workdir / home /
   * workspace）；对话轮回退为绑定的 workdir，否则 workspace。
   */
  cwd?: string;
  /**
   * 分层提示词（§5）：会话级（相对静态，按 Provider 的 instructionMode 下发）、
   * run 级动态段、对话段（首个 prompt 为完整上下文 + 触发段；会话复用时为
   * 增量）。缺省时引擎以 buildSystemPrompt() + messages 组装。
   */
  promptParts?: {
    session: string;
    run: string;
    conversation: string;
    /**
     * P5 会话复用：Agent 会话已有前文时用的对话段——上次 run 之后的增量消息
     * + 触发段（不含 D56 回放）。引擎实际复用 / 恢复了会话才用它，否则用
     * `conversation`。
     */
    conversationDelta?: string;
  };
  external?: ExternalRunSpec;
  /**
   * ACP steering 是异步的：被 Agent 拒绝 / 出错时把文本交还 orchestrator 的
   * pending steer（P5）。同步返回 false 的 steer 不经此回调。
   */
  onSteerRejected?: (text: string) => void;
}

/** 外部 Agent 会话的建立方式（P5 会话复用）。 */
export type AgentSessionMode = 'new' | 'reused' | 'resumed' | 'loaded';

/** 外部 Agent run 的选择与会话参数（`RunSpec.external`）。 */
export interface ExternalRunSpec {
  /** 目录 id（`AgentCatalogEntry.id`）。 */
  agentId: string;
  permission: AgentPermissionTier;
  /**
   * 本 run 注入的能力包（`resolveCapabilities` 的结果）；对应工具已在
   * `RunSpec.tools` 中（经宿主 MCP 桥暴露）。
   */
  capabilities: string[];
  /** 会话复用键（Bot, 对话, Agent）；宿主 MCP 桥的 token 按它签发。 */
  sessionKey: string;
  /**
   * P5 会话复用（design 28 §7）：缺省 = 每 run 一个会话、结束即关闭（P1）。
   * 给出时会话在 run 结束后保留在 Agent 进程里；`reuseId` 是 orchestrator
   * 按 `agent_sessions`（窗口内、指纹一致）认为可续用的 Agent 侧会话——引擎
   * 依次尝试：同进程直接复用 → `session/resume` → `session/load`（重放静音）
   * → 新建（对话段回落为完整上下文 + D56 回放）。
   */
  session?: { reuseId: string | null; fingerprint: string };
  /** 推理强度（config option 类别 `thought_level`）；'' = Agent 默认。 */
  effort?: string;
  /**
   * Agent 会话建立后回报其 sessionId（落 `runs.agent_session_id`）与建立方式
   * （P5：new / reused / resumed / loaded）。
   */
  onSession?: (agentSessionId: string, mode: AgentSessionMode) => void | Promise<void>;
  /**
   * 第一个 prompt 实际发出（P5 审查 #1）：orchestrator 此时才把本 run 的已展示
   * 消息记为会话已见、推进复用状态。
   */
  onPromptSent?: () => void | Promise<void>;
  /** 「加载我的个人配置」（`settings.agents[id].loadUserConfig`，默认 false）。 */
  loadUserConfig?: boolean;
  /**
   * 本会话宿主 MCP 桥的 server 名（`kepcup_<8hex>`，按会话随机）。会话级
   * 提示词里的工具名按它映射，所以由 orchestrator 生成并与提示词一同传入；
   * 缺省时引擎自行生成。
   */
  hostServerName?: string;
}

export interface ToolContext {
  identity: RunIdentity;
  /**
   * The engine's id of this call (W2 外部副作用台账 `tool_effects.tool_call_id`):
   * pi's toolCallId in the built-in engine, the bridge's `kc_…` id for
   * external agents. Optional only for direct test invocations.
   */
  toolCallId?: string;
  signal: AbortSignal;
  /** Sent by skip_reply; ends the run without a final message. */
  terminate(reason?: string): void;
  progress(text: string): void;
  /**
   * D145 M2（Phase B）：本调用是 codemode 脚本经 `ctx.executeTool` 发起的嵌套
   * 调用（`parentToolCallId` 归因）。嵌套结果进脚本不进上下文：不截断、不
   * spill、不加 `<untrusted>` 包裹（secrets 脱敏照旧）——工具在结果整形处按
   * 本标记放行原始数据；顶层调用恒 undefined（照常整形）。
   */
  nested?: boolean;
}

export interface ToolResult {
  ok: boolean;
  /** Text returned to the model (already truncated + redacted). */
  content: string;
  /**
   * Optional images (P11 browser_screenshot): the engine includes them in the
   * tool result only when the run's model accepts image input, and never
   * persists them (run steps keep the text content only).
   */
  images?: Array<{ mimeType: string; base64: string }>;
  errorCode?: string;
  terminate?: boolean;
  /**
   * W1 浏览器动作三态结局（browser_open / click / type / press / scroll /
   * back 填写，其它工具不填）：not_started = 没做（可重试）、completed = 做了
   * （别重放）、uncertain = 派发后出错（errorCode BROWSER_OUTCOME_UNKNOWN，先
   * 快照核实）。随 tool_result 步骤落盘，续接摘要据此标「结果未知」。
   */
  outcome?: ToolOutcome;
  /**
   * W1：执行时才发现敏感的参数名（browser_type 的目标是密码框而模型没标
   * sensitive）。步骤落盘据此把已写入的 tool_call 参数改成脱敏占位，并从此后
   * 的步骤里抹掉这些值（agent/step-persistence.ts）。
   */
  sensitiveParams?: string[];
  /**
   * W2 外部副作用台账：工具可主动报告的结局 / 回执 / 人读摘要（只进
   * `tool_effects`，不给模型看）。`outcome:'uncertain'` 把台账行结为 uncertain
   * （即使 ok:false 的其它错误码）；`summary` 替换执行前写入的参数摘要（同样
   * 脱敏、截断）。
   */
  effect?: ToolEffectReport;
  /**
   * D145 M3（Phase C）：结构化结果（MCP `CallToolResult` 去 `_meta`，secrets 已
   * 脱敏）。不给模型（pi 只把 `content` 发给模型）；声明了 `pi.outputSchema` 的
   * 工具（MCP 工具恒声明）在 codemode 脚本里作为嵌套调用取值返回（pi
   * toScriptValue：outputSchema + structuredContent → 脚本拿结构化值）。
   */
  structuredContent?: unknown;
}

export type ToolOutcome = 'not_started' | 'completed' | 'uncertain';

export interface ToolEffectReport {
  outcome?: 'completed' | 'uncertain';
  receipt?: { url?: string; externalId?: string; note?: string };
  summary?: string;
}

/**
 * MCP 包装工具的来源（W2 副作用分类用 W5 的风险档）：server、原始工具名与
 * 构建时判定的风险档。内置工具没有。
 */
export interface McpToolOrigin {
  serverId: string;
  toolName: string;
  risk: McpToolRisk;
}

/**
 * Pi 工具定义的生态化扩展字段（D145 M3 Phase C，todo §6 C.1/C.2）：kepcup
 * 内联扩展（kepcup-mcp / kepcup-tools）的 `registerTool` 按它透传——
 *
 * - `namespace`：MCP 工具按 server / 应用分组（codemode 的 `describeNamespace`
 *   / `searchTools({ namespace })` 与 tool_search 的 BM25 排序都能看到它）；
 * - `annotations`：MCP 官方语义的四个 boolean 提示（readOnly / destructive /
 *   idempotent / openWorld），权限面可读（D65 透传）；
 * - `outputSchema`：声明后 codemode 脚本经 `structuredContent`（见 ToolResult）
 *   拿到结构化结果，而不是文本内容（pi execute.js toScriptValue 语义）；
 * - `exposure`：五档暴露（本面只出 direct / codemode / deferred 三档，见
 *   mcp/tools.ts 的映射）——direct 声明给模型，codemode 只被脚本可达，
 *   deferred 额外交给 tool_search 按需声明。
 *
 * 业务工具（非 MCP）不携带本字段，exposure 由 MODEL_ONLY_TOOLS / 缺省 direct 决定。
 */
export interface PiToolExtras {
  namespace?: {
    name: string;
    aliases?: readonly string[];
    description?: string;
    instructions?: string;
  };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  outputSchema?: unknown;
  exposure?: 'direct' | 'model-only' | 'codemode' | 'deferred' | 'hidden';
}

export interface ToolDefinition<P = unknown> {
  name: string;
  description: string;
  /** TypeBox schema (pi's parameter format). */
  parameters: unknown;
  execute(params: P, ctx: ToolContext): Promise<ToolResult>;
  /** Set on wrapped MCP tools (mcp/tools.ts); survives renames for external agents. */
  mcp?: McpToolOrigin;
  /**
   * 调度型工具（`capability_call`，D91）：按本次调用的参数解析被调 MCP 工具的来源，效果台账据此分级
   * （静态 `mcp` 不适用——同一个工具对象会调到风险各异的目标）。
   */
  mcpOf?(params: P): McpToolOrigin | undefined;
  /** D145 M3（Phase C）：Pi registerTool 透传字段（MCP / 应用包装工具携带）。 */
  pi?: PiToolExtras;
}

export interface RunHandle {
  /**
   * Queues the text for the running loop. Returns false when the loop has
   * already ended (the queue would never be consumed) — the caller must then
   * treat the batch as arriving at a finished run (buffer → new run).
   *
   * `opts.images` 是注入直带的图片字节（D115 附件直注）：支持视觉的模型转
   * image 内容块，不支持的丢弃字节、在文本后追加提示（与触发批同一判定）。
   * `opts.attachments` 是附件元数据，随 steer 事件 payload 落 run_steps，
   * 任务时间线据此渲染 chip。外部 Agent 引擎（ACP）只支持文本：opts 被忽略，
   * 附件靠注入文本里的附件行（物化路径）到达。
   */
  steer(
    text: string,
    opts?: {
      images?: Array<{ mimeType: string; base64: string }>;
      attachments?: SteerAttachment[];
    },
  ): boolean;
  abort(reason: string): void;
  onEvent(listener: (e: EngineEvent) => void): () => void;
  /** Input+output tokens spent so far in this run (chain budget, P05). */
  tokensSoFar(): number;
  done: Promise<RunOutcome>;
}

export interface AgentEngine {
  startRun(spec: RunSpec): RunHandle;
  complete(req: CompletionRequest): Promise<CompletionResult>;
}

export interface CompletionRequest {
  identity: RunIdentity;
  model: ModelRef;
  systemPrompt: string;
  messages: EngineMessage[];
  /** Tools offered to the model; complete() never executes them. */
  tools?: Array<{ name: string; description: string; parameters: unknown }>;
  maxTokens?: number;
  signal?: AbortSignal;
  /**
   * Whether the route this request was resolved for (model + engine) is still
   * the current one. PiEngine stops same-model HTTP retries once it returns
   * false and throws `ModelRouteChangedError`; the caller that owns the route
   * re-resolves and issues a fresh request. Omitted = never stale.
   *
   * 路由解析本身是异步的（设置 / Bot 行是异步读），所以这里也接受 Promise：
   * 重试循环在每次调度前 await 它。
   */
  isRouteCurrent?: () => boolean | Promise<boolean>;
}

export interface CompletionToolCall {
  name: string;
  arguments: unknown;
}

export interface CompletionResult {
  text: string;
  /** Tool calls returned by the model (not executed by complete()). */
  toolCalls: CompletionToolCall[];
  usage: EngineUsage | null;
  stopReason: string;
}
