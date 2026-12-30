import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  type AgentSession,
  type InlineExtension,
  type ModelRuntime,
} from '@earendil-works/pi-coding-agent';
import type { AgentTurnContext, AgentTurnDecision } from '@earendil-works/pi-agent-core';
import type { ImageContent, Message as PiAgentMessage } from '@earendil-works/pi-ai';
import {
  AppError,
  TASK_CONTEXT_SUMMARY_OUTPUT_TOKENS,
  TASK_IDLE_STOP_AFTER,
  TASK_IDLE_WARN_AFTER,
  TASK_IDLE_WINDOW_CALLS,
  type SteerAttachment,
} from '@kepcup/shared';
import { LoopGuard } from './loop-guard.js';
import { compactionThresholdsForWindow } from './context/compaction.js';
import {
  buildModelRegistry,
  buildModelRuntime,
  mapProviderError,
  resolveModel,
  resolveRuntimeModel,
} from './models.js';
import { modelSessionId } from './model-session-id.js';
import {
  DEFAULT_MODEL_RETRY_POLICY,
  createRetryingFetch,
  isModelRouteChangedError,
  isQuotaExhaustedBody,
  ModelRouteChangedError,
  retryProgressText,
  type ModelRetryNotice,
  type ModelRetryPolicy,
} from './model-retry.js';
import { isModelRateLimitFailure, type ModelRateLimitEvent } from './model-rate-limit-notice.js';
import { kepcupMcpExtension, kepcupToolsExtension } from './extensions/kepcup-tools.js';
import { preSendCheckExtension } from './extensions/pre-send-check.js';
import { runContextExtension } from './extensions/run-context.js';
import { runGuardExtension } from './extensions/run-guard.js';
import { createNestedToolCalls, type KepcupRunWiring } from './extensions/wiring.js';
import { buildUserMessageContent } from './user-message-content.js';

export { buildUserMessageContent };
import type {
  AgentEngine,
  CompletionRequest,
  CompletionResult,
  EngineEvent,
  EngineMessage,
  EngineUsage,
  RunHandle,
  RunOutcome,
  RunSpec,
} from './types.js';
import type { SettingsService } from '../domain/settings.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';
import type { EffectRecorder } from './effects/recorder.js';
import type { ToolResult } from './types.js';

interface Deps {
  settings: SettingsService;
  secrets: SecretsService;
  logger: CoreLogger;
  /**
   * Agent-level retry policy (O6, todo §12.3)：KEPCUP_MODEL_RETRY_* env 在构造
   * 时读入（start.ts），映射进 pi settings.retry（maxRetries / baseDelayMs /
   * maxAgentDelayMs）。provider 层重试恒为 0（maxRetryAfterMs 无 SDK 对应，
   * Retry-After 遵循视为放弃——允许差异，见执行记录）。
   */
  modelRetry?: ModelRetryPolicy;
  /** W2 外部副作用台账（runs.db tool_effects）；缺省不记账。 */
  effects?: EffectRecorder;
  /**
   * 厂商限流 / 并发上限导致模型请求**最终**失败（重试耗尽或 fail-fast 终止）时
   * 调用：start.ts 接 app.notice 错误通知（按厂商时间窗去重）。只做提示，
   * 不改变重试策略与业务失败语义。
   */
  notifyRateLimit?: (event: ModelRateLimitEvent) => void;
}

function retryContext(
  model: { provider: string; id: string },
  runId: string | null,
): { runId: string | null; provider: string; model: string; baseUrl?: string } {
  const baseUrl = (model as { baseUrl?: unknown }).baseUrl;
  return {
    runId,
    provider: model.provider,
    model: model.id,
    ...(typeof baseUrl === 'string' ? { baseUrl } : {}),
  };
}

/** `provider/modelId` of a resolved model (the ref form used by settings). */
function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

/** Status-line label: the model's display name, falling back to its ref. */
function modelDisplayName(model: { name?: string; provider: string; id: string }): string {
  const name = typeof model.name === 'string' ? model.name.trim() : '';
  return name.length > 0 ? name : modelKey(model);
}

/** Route re-resolutions allowed in one run (settings flapping guard). */
const MAX_ROUTE_RESTARTS = 3;

/**
 * D145 Phase D：哪些 run 启用 pi 内建 compaction（D93 口径：任务与子代理压缩，
 * 对话轮有界不压缩）。settings 按当前模型窗口每 run 换算（见
 * compactionThresholdsForWindow）；路由重启换模型后经 applyOverrides 重算。
 */
function compactionEnabledFor(loopType: RunSpec['identity']['loopType']): boolean {
  return loopType === 'task' || loopType === 'subagent';
}

/**
 * D145 M2 打包态（P0-1 审查修正后的形态）：codemode worker 在打包产物里以 pi 的
 * bundled-node 机制启动——pi 把随包的 `dist/codemode-worker.js` 读进内存转 data:
 * URL，worker 线程不加载磁盘脚本（worker_threads 不能从 asar 加载 ESM 脚本，
 * Electron 45 实测）。置位点在 **apps/desktop core-entry 的第一条 import**
 * （`pi-bundled-node-flag.ts`）：pi 的 config.js 在模块体内捕获
 * `isBundledNode = typeof PI_BUNDLED_NODE !== ...`，任何运行期置位（含本文件的
 * bootstrap）都晚于捕获、无法生效——此处不再置位，时序契约与打包序契约由
 * packages/core/test/unit/pi-codemode-worker-flag.test.ts 锁定。入口文件由
 * dist.mjs §3c 预拷、pack 钩子硬校验。附带影响（均不触发）：扩展文件加载器切
 * embedded 形态（jiti-static）——kepcup 只用内联扩展工厂、宿主文件发现全部关闭；
 * install-method 探测归为 bundled-node（仅展示）。
 */

/**
 * D145 A1：kepcup 私有空 agentDir（隔离宿主文件发现）。SDK 的 agentDir 只服务
 * 未被 kepcup 使用的面（auth.json / models.json 已被显式覆盖；skills / prompts /
 * themes / context files 全部关闭；settings 为 inMemory），指向每进程一次的
 * 空临时目录即可——workdir 里用户自带的 `.pi/`、`AGENTS.md`、`.pi/mcp.json`
 * 一律不被 pi 读取。
 */
let isolatedAgentDir: string | null = null;
function kepcupIsolatedAgentDir(): string {
  if (isolatedAgentDir === null) {
    const dir = path.join(tmpdir(), 'kepcup-pi-agent');
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // 极端环境（只读 tmp）退回一次性目录；SDK 对缺失目录按空处理。
      return mkdtempSync(path.join(tmpdir(), 'kepcup-pi-agent-'));
    }
    isolatedAgentDir = dir;
  }
  return isolatedAgentDir;
}

/**
 * O6（todo §12.3）retry settings 形态：agent 层重试（整轮重试 + auto_retry_*
 * 事件）按 kepcup 策略换算；provider 层（pi-ai retryProviderRequest，fetch 级
 * 分类 / Retry-After）恒为 0 次——重试全部收口到 agent 层，进度经
 * auto_retry_* 事件出。
 */
function retrySettingsFor(deps: Deps): {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs: number;
  provider: { maxRetries: number; maxRetryDelayMs: number };
} {
  const policy = deps.modelRetry ?? DEFAULT_MODEL_RETRY_POLICY;
  return {
    enabled: policy.maxRetries > 0,
    maxRetries: policy.maxRetries,
    baseDelayMs: policy.baseDelayMs,
    maxAgentDelayMs: policy.maxDelayMs,
    provider: { maxRetries: 0, maxRetryDelayMs: 300_000 },
  };
}

/** auto_retry_start 事件字段 → kepcup 状态行文案的 notice 形态。 */
function retryNoticeFromEvent(event: {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorMessage: string;
}): ModelRetryNotice {
  const statusMatch = /\b(408|409|429|5\d\d)\b/.exec(event.errorMessage);
  const codeMatch =
    /\b(ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_[A-Z_]+)\b/.exec(
      event.errorMessage,
    );
  return {
    retry: event.attempt,
    maxRetries: event.maxAttempts,
    delayMs: event.delayMs,
    status: statusMatch?.[1] !== undefined ? Number(statusMatch[1]) : null,
    code: codeMatch?.[1] ?? null,
  };
}

interface UsageShape {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

/**
 * AgentEngine on the pi SDK session (@earendil-works/pi-coding-agent
 * createAgentSession + kepcup inline extensions).
 * Business code never imports pi directly, only this module (D21).
 *
 * 每个 run = 一个 AgentSession（SessionManager.inMemory(cwd, { id:
 * modelSessionId })），转录事实来源仍是 runs.db（不用 pi session 文件）。
 * startRun 同步返回 RunHandle；会话创建异步——就绪前的 steer / abort 由
 * handle 缓冲（§3 关键取舍）。
 */
export class PiEngine implements AgentEngine {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  startRun(spec: RunSpec): RunHandle {
    const handle = new RunHandleImpl(spec, this.#deps, this);
    void handle.bootstrap();
    return handle;
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const models = buildModelRegistry({
      settings: await this.#deps.settings.get(),
      secrets: this.#deps.secrets,
      logger: this.#deps.logger,
    });
    const model = resolveModel(models, req.model);
    try {
      const result = await models.complete(
        model,
        {
          systemPrompt: req.systemPrompt,
          messages: req.messages.map((m) => ({
            role: 'user',
            content: m.content,
            timestamp: m.timestamp,
          })),
          tools: (req.tools ?? []) as never,
        },
        {
          maxTokens: req.maxTokens,
          signal: req.signal,
          // See startRun; a separate purpose from the agent loop's prompt prefix.
          sessionId: modelSessionId(() => this.#deps.secrets.modelSessionKey(), {
            provider: model.provider,
            identity: req.identity,
            call: 'oneshot',
          }),
          fetch: createRetryingFetch({
            ...(this.#deps.modelRetry ? { policy: this.#deps.modelRetry } : {}),
            logger: this.#deps.logger,
            context: retryContext(model, null),
            ...(req.isRouteCurrent ? { shouldContinueRetry: req.isRouteCurrent } : {}),
          }),
        },
      );
      // 供应商错误在非流式补全里以 stopReason='error' 返回，不抛异常。不在这里
      // 转成 AppError，调用方（结构化输出、后台 loop）会把空回复当成「模型没按
      // 格式回答」，真实的 429 / 401 就丢失了。
      if (result.stopReason === 'error') {
        throw mapProviderError(new Error(result.errorMessage ?? '模型请求失败'));
      }
      return {
        text: textOf(result.content),
        toolCalls: result.content
          .map((b) => b as { type?: string; name?: string; arguments?: unknown })
          .filter((b) => b.type === 'toolCall')
          .map((b) => ({ name: b.name ?? '', arguments: b.arguments })),
        usage: toUsage(result.usage, model),
        stopReason: result.stopReason,
      };
    } catch (error) {
      // Route change is a signal for the route's owner (completeStructured),
      // not a provider failure: let it through typed.
      if (isModelRouteChangedError(error)) throw new ModelRouteChangedError();
      const mapped = mapProviderError(error);
      if (this.#deps.notifyRateLimit !== undefined && isModelRateLimitFailure(mapped)) {
        this.#deps.notifyRateLimit({
          provider: model.provider,
          model: model.id,
          message: mapped.message,
          code: mapped.code,
        });
      }
      throw mapped;
    }
  }
}

/**
 * The handle does not exist when the extensions are built, so the wiring's
 * engine callbacks are filled right after construction. `engine` backs
 * compaction summarization (`compaction.engine ?? engine`, 现行同款).
 */
class RunHandleImpl implements RunHandle {
  readonly #spec: RunSpec;
  readonly #deps: Deps;
  readonly #engine: PiEngine;
  readonly #wiring: KepcupRunWiring;

  readonly #listeners = new Set<(e: EngineEvent) => void>();
  readonly #usage: EngineUsage[] = [];
  /** Pending steers buffered while the session is being created. */
  readonly #pendingSteers: Array<{
    text: string;
    images?: Array<{ mimeType: string; base64: string }>;
  }> = [];
  #session: AgentSession | null = null;
  /** 本 run 的 in-memory settings（pi 内建 compaction 的阈值随模型换算覆写）。 */
  #settingsManager: SettingsManager | null = null;
  #triggerMessage: { role: string; content: unknown } | null = null;
  #bootstrapDone = false;
  #aborted = false;
  #failure: { code: string; message: string } | null = null;
  /** A settled-but-readable reason for a route move this run could not follow. */
  #routeRestartFailure: 'unusable' | 'limit' | 'fixed' | null = null;
  #routeRestarts = 0;
  #terminatedReason: string | null = null;
  /** D145 Phase D：最后一次 assistant 消息的停止面（事件时序，遗漏免疫）。 */
  #lastAssistant: {
    stopReason: string;
    errorMessage: string | null;
    hasThinking: boolean;
    hasToolCall: boolean;
  } | null = null;
  /** 当前流式 assistant 消息已经出现过工具调用（`assistant_preamble` 每条消息至多一次）。 */
  #toolCallStarted = false;
  /** 本 run 顶层工具调用次数（任务零输出完成诊断日志用）。 */
  #toolCalls = 0;
  #agentEnded = false;
  /** agent_start 之后为真：此前的 abort / fail 拿不到 agent_settled，需直接结算。 */
  #runStarted = false;
  #settled = false;
  #softBudgetWarned = false;
  #softBudgetReached = false;
  #turns = 0;
  readonly done: Promise<RunOutcome>;
  #resolveDone!: (outcome: RunOutcome) => void;
  #routeIsCurrentFn: () => boolean | Promise<boolean> = () => true;

  constructor(spec: RunSpec, deps: Deps, engine: PiEngine) {
    this.#spec = spec;
    this.#deps = deps;
    this.#engine = engine;
    this.done = new Promise<RunOutcome>((resolve) => {
      this.#resolveDone = resolve;
    });

    const trackRoutes = spec.currentModelRef !== undefined || spec.isRouteCurrent !== undefined;
    this.#routeIsCurrentFn = async () => {
      if (!trackRoutes) return true;
      if (spec.currentModelRef !== undefined) {
        const ref = await spec.currentModelRef();
        const model = this.#wiring.currentModel.current;
        return ref !== null && ref.length > 0 && model !== null && ref === modelKey(model);
      }
      return (await spec.isRouteCurrent?.()) ?? true;
    };

    // D93 §5.2：任务空转检测。只对内置 pi 任务启用；子代理有轮数 / 时限上限。
    const taskLoop = spec.taskLoop;
    const loopGuard =
      spec.identity.loopType === 'task' && taskLoop?.idleGuardEnabled !== false
        ? new LoopGuard({
            warnAfter: taskLoop?.idleWarnAfter ?? TASK_IDLE_WARN_AFTER,
            stopAfter: taskLoop?.idleStopAfter ?? TASK_IDLE_STOP_AFTER,
            windowCalls: taskLoop?.idleWindowCalls ?? TASK_IDLE_WINDOW_CALLS,
          })
        : null;

    const wiring: KepcupRunWiring = {
      spec,
      logger: deps.logger,
      effects: deps.effects,
      loopGuard,
      planState: { current: null },
      currentModel: { current: null },
      acceptsImages: { current: false },
      executedResults: new Map<string, ToolResult>(),
      // D145 M3（P3-5 加固）：flat Set 之外带 parent→children 归组（wiring.ts
      // createNestedToolCalls），父调用收尾整组清理 fire-and-forget 的子登记。
      nestedToolCalls: createNestedToolCalls(),
      noRetryHint: { current: false },
      toolSchemas: [],
      emit: (event) => this.emit(event),
      markTerminated: (reason) => this.markTerminated(reason),
      fail: (error) => this.fail(error),
      failBootstrap: (error) => this.#failBootstrap(error),
      onSteerReset: () => loopGuard?.reset(),
      checkSoftBudget: () => this.#checkSoftBudget(),
      steerSession: (text) => this.#steerSession(text),
      tokensSoFar: () => this.tokensSoFar(),
      canContinueTurn: () =>
        !this.#aborted &&
        this.#failure === null &&
        !(spec.limits.maxTurns > 0 && this.#turns + 1 >= spec.limits.maxTurns),
      isTerminated: () => this.#terminatedReason !== null,
      completeForCompaction: async ({ systemPrompt, userText, signal }) => {
        const compaction = spec.compaction;
        if (!compaction || compaction.modelRef.length === 0) throw new Error('no compaction model');
        const result = await (compaction.engine ?? this.#engine).complete({
          identity: spec.identity,
          model: compaction.modelRef,
          systemPrompt,
          messages: [{ role: 'user', content: userText, timestamp: Date.now() }],
          maxTokens: TASK_CONTEXT_SUMMARY_OUTPUT_TOKENS,
          signal,
          ...(compaction.isRouteCurrent !== undefined
            ? { isRouteCurrent: compaction.isRouteCurrent }
            : {}),
        });
        if (result.usage !== null) {
          // The sink writes the usage ledger (async): awaited here so its
          // rejection cannot escape as an unhandled one, and so the record
          // lands before the compaction result is used. A closed ledger
          // (core shutting down) must not discard the summary.
          try {
            await compaction.onUsage?.([result.usage]);
          } catch (error) {
            if (!(error instanceof AppError && error.code === 'DB_CLOSED')) {
              this.#deps.logger.warn(
                { error: error instanceof Error ? error.message : String(error) },
                'recording compaction usage failed',
              );
            }
          }
        }
        return { text: result.text, usage: result.usage };
      },
    };
    this.#wiring = wiring;
  }

  /** 会话创建（异步）：startRun 同步返回后由引擎立即启动。 */
  async bootstrap(): Promise<void> {
    const spec = this.#spec;
    try {
      const settings = await this.#deps.settings.get();
      const runtime: ModelRuntime = await buildModelRuntime({
        settings,
        secrets: this.#deps.secrets,
        logger: this.#deps.logger,
      });
      const model = resolveRuntimeModel(runtime, spec.model);
      this.#wiring.currentModel.current = model;
      this.#wiring.acceptsImages.current = modelAcceptsImages(model);

      const cwd = spec.cwd ?? process.cwd();
      const agentDir = kepcupIsolatedAgentDir();
      // D145 Phase D：pi 内建 compaction 启用（阈值 / 摘要 / overflow 恢复由 pi
      // 承接；摘要经 run-context 的 session_before_compact 锚定）。阈值按当前
      // 模型窗口每 run 换算（比例 → 绝对 token，compactionThresholdsForWindow）；
      // 对话轮等非压缩 run 恒为 disabled（D93 口径：只对 task / subagent 压缩）。
      // 窗口未知（<= 0）也禁用——绝不按未知窗口压缩。路由重启换模型后在
      // #prepareRouteRestart 里按新窗口重算覆写。
      const compactionThresholds = compactionEnabledFor(spec.identity.loopType)
        ? compactionThresholdsForWindow(Number(model?.contextWindow ?? 0))
        : null;
      const settingsManager = SettingsManager.inMemory({
        steeringMode: 'all',
        followUpMode: 'all',
        // 图片契约由 kepcup 决定（D115 附件直注 / ToolResult.images 按模型能力
        // 注入，字节原样给视觉模型）：关掉 pi 的二次 resize 归一——其「缩不到
        // inline 尺寸下限即省略」的行为会把 kepcup 已判定可注入的图片丢掉。
        images: { autoResize: false },
        retry: retrySettingsFor(this.#deps),
        compaction:
          compactionThresholds === null
            ? { enabled: false }
            : {
                enabled: true,
                reserveTokens: compactionThresholds.reserveTokens,
                keepRecentTokens: compactionThresholds.keepRecentTokens,
              },
      });
      const sessionId = modelSessionId(() => this.#deps.secrets.modelSessionKey(), {
        provider: model.provider,
        identity: spec.identity,
        call: 'loop',
      });
      const entries = seedEntries(spec.messages.slice(0, -1), this.#wiring.acceptsImages.current);
      const sessionManager = SessionManager.inMemory(
        cwd,
        sessionId !== undefined ? { id: sessionId } : undefined,
        entries,
      );
      // D145 M2（Phase B）：codemode / tool_search 只进内置引擎的任务 run（O2：
      // 对话轮不注册；后台 loop / 子代理不启用）。Bot 开关关闭或非任务面时
      // 扩展不注册——工具面与 M1 逐字节一致。
      const codemodeActive = spec.codemode === true && spec.identity.loopType === 'task';
      // D145 M3（Phase C）：deferred exposure 由 kepcup-mcp 的注册映射落出
      // （mcp/tools.ts：大型 server 的未勾选工具 / 任务面 codemode 缺省的另一档）。
      // tool_search 只在存在 deferred 工具时激活——与 codemode 是否开启解耦
      // （codemode 关闭的大型 server 任务面也要 tool_search 才能按需声明）。
      const hasDeferredTools = spec.tools.some(
        (tool) => (tool as { pi?: { exposure?: unknown } }).pi?.exposure === 'deferred',
      );
      const extensions: InlineExtension[] = [
        kepcupToolsExtension(this.#wiring),
        kepcupMcpExtension(this.#wiring),
        runGuardExtension(this.#wiring),
        ...(spec.beforeSendCheck !== undefined ? [preSendCheckExtension(this.#wiring)] : []),
        ...(codemodeActive
          ? [
              // pi 1.9 把 codemode.inlineBudget 缺省从 3000 改为 0（清单只留
              // namespace，工具名靠 api() 再查）。D145 M3 的能力面按「模型能
              // 直接看到已挂工具名」设计，这里显式保留 1.8 的 3000，避免每轮
              // 多一次 api() 往返；大 server 的 deferred 工具本就不进清单。
              createCodemodeExtension({ mode: 'on', models: false, inlineBudget: 3000 }),
            ]
          : []),
        ...(hasDeferredTools ? [createToolSearchExtension()] : []),
        // run-context 放在最后：它返回整段 forced prompt（pi 会丢弃结构化
        // sections），需要先让 codemode 等扩展把系统提示段写进
        // systemPromptOptions，再折进冻结提示（pi 1.9 起 codemode 的工具清单位于
        // `codemode` 段，不再内联在工具描述里）。
        runContextExtension(this.#wiring),
      ];
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: extensions,
      });
      await loader.reload();
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        modelRuntime: runtime,
        model,
        thinkingLevel: 'off',
        settingsManager,
        sessionManager,
        resourceLoader: loader,
        // kepcup 工具面只有 kepcup 注册的工具（kepcup 与 pi 内建同名时以
        // kepcup 为准——注册表后注册者覆盖）。
        noTools: 'builtin',
        // D145 M2：codemode（与 tool_search）在扩展里以 defaultActive:false 注册
        //（pi 的非激活机制），经 `tools` 修饰符（`+name`）显式激活——
        // `noTools: 'builtin'` 下 `defaultTools` 设置被旁路（sdk.js:155），激活
        // 只能走这里。不传 = 不激活（扩展工具不入声明面）。tool_search 跟随
        // deferred 工具的存在（C.2），不要求 codemode 开启。
        ...(codemodeActive || hasDeferredTools
          ? {
              tools: [
                ...(codemodeActive ? ['+codemode'] : []),
                ...(hasDeferredTools ? ['+tool_search'] : []),
              ],
            }
          : {}),
      });
      // mode 缺省 'print' → ctx.hasUI = false：pi 内建扩展不弹 TUI 对话框。
      await session.bindExtensions({});
      this.#session = session;
      this.#settingsManager = settingsManager;
      this.#attach(session);
      await this.#promptTrigger(session);
    } catch (error) {
      this.#failBootstrap(error);
    } finally {
      this.#bootstrapDone = true;
    }
  }

  /** 引擎回调 / 事件桥接到 pi 会话（会话就绪后调用一次）。 */
  #attach(session: AgentSession): void {
    this.#session = session;
    // 轮数上限：pi 扩展 BoundaryResult 只能 continue 不能 end（语义核实：
    // agent-session.js _dispatchTurnEndBoundary），abort 会把 run 结算成
    // cancelled——保持现行「maxTurns 到点 = 正常结束」语义，改为链式包装
    // agent.finishTurn（AgentSession 已在上面装了 turn_end boundary 包装，
    // 再包一层不改变其判定）。
    const previousFinishTurn = session.agent.finishTurn;
    const chainedFinishTurn = async (
      turn: AgentTurnContext,
      signal: AbortSignal | undefined,
    ): Promise<AgentTurnDecision | undefined> => {
      const decision = (await previousFinishTurn?.(turn, signal)) as AgentTurnDecision | undefined;
      if (decision?.action === 'end') return decision;
      this.#turns += 1;
      if (this.#spec.limits.maxTurns > 0 && this.#turns >= this.#spec.limits.maxTurns) {
        return { action: 'end' as const };
      }
      return decision;
    };
    session.agent.finishTurn = chainedFinishTurn;

    // Agent 级订阅：pi 按注册顺序 await 监听器（agent.js processEvents）——
    // runs.db 的同步写库在 loop 继续之前完成（屏障语义保留）。本监听器注册在
    // AgentSession 的内部处理器之后，事件先经会话内部处理（扩展分发 / 持久化
    // / 重试调度）再到达这里。
    session.agent.subscribe(async (event) => {
      if (event.type === 'agent_start') {
        this.#runStarted = true;
        // 廉价硬化：abort / fail 在 prompt 预检的异步窗口内到达时（当前预检
        // 同步，防御未来变异步），已取消的 run 不得真的发出请求。
        if (this.#aborted || this.#failure !== null) {
          void session.abort().catch(() => {});
        }
        return;
      }
      if (
        event.type === 'message_start' &&
        event.message.role === 'user' &&
        this.#triggerMessage === null
      ) {
        // prompt() await 到整个 run 结束才返回，触发批消息在这里第一时间捕获
        // （路由重启的图片重建需要它的引用）。
        this.#triggerMessage = event.message as unknown as { role: string; content: unknown };
      }
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        this.#toolCallStarted = false;
        // terminate 工具只在「同一 assistant 消息的全部工具都 terminate」时才让 pi
        // 结束循环；混合并行批次（如 skip_reply + update_plan）或终止后跟进
        // steering / follow-up 时循环会继续，新 assistant 消息一到就清掉上一批
        // 记下的静默标记（否则下一轮正常最终回复 / 任务结果会被当成 skipReply
        // 丢弃）。终止确实结束循环时不会再有新的 assistant 消息，标记保留。
        this.#terminatedReason = null;
      }
      if (event.type === 'message_update') {
        // 工具要等整条消息写完（message_end）才执行；start_task 这类参数很长的
        // 调用要写好几秒。第一个工具调用一开始写，就先交出它前面的说明文字，
        // 让「我先看看文档 / 我拉起个任务」比工具本身先到用户眼前。
        const update = event.assistantMessageEvent;
        if (update.type !== 'toolcall_start' || this.#toolCallStarted) return;
        this.#toolCallStarted = true;
        if (this.#aborted || this.#failure !== null) return;
        const text = textOf(update.partial.content.slice(0, update.contentIndex)).trim();
        if (text.length > 0) this.emit({ type: 'assistant_preamble', payload: { text } });
        return;
      }
      if (event.type === 'message_end') {
        const message = event.message as PiAgentMessage & { usage?: UsageShape };
        if (message.role !== 'assistant') return;
        // 路由已变更的那次失败尝试不是本 run 的结果（现行 pending()/stopped()
        // 抑制口径）：路由监听在 auto_retry_start 处理，这里按「路由不再指向
        // 当前模型」抑制 error 轮的 assistant 事件。
        if (
          message.stopReason === 'error' &&
          this.#tracksRoutes() &&
          !(await this.#routeIsCurrentFn())
        ) {
          return;
        }
        this.#recordUsage(message);
        // D145 Phase D：overflow / length 恢复会把失败的 attempt 从投影中遗漏
        // （context_edit omission）——settle 不能再从 agent.state.messages 反推
        // 最后一次 assistant 的停止原因，否则「恢复压缩没有可摘要区间 → 无重试」
        // 的 run 会被静默结算成 completed（空文本）。这里按事件时序记录最后一次
        // assistant 的停止面，settle 以它判定（抑制的 error 轮同样不记录）。
        this.#lastAssistant = {
          stopReason: String(message.stopReason ?? ''),
          errorMessage:
            typeof message.errorMessage === 'string' && message.errorMessage.length > 0
              ? message.errorMessage
              : null,
          hasThinking: thinkingOf(message.content).trim().length > 0,
          hasToolCall: hasToolCallOf(message.content),
        };
        this.emit({
          type: 'assistant',
          payload: {
            text: textOf(message.content),
            thinking: thinkingOf(message.content),
            stopReason: message.stopReason,
            errorMessage: message.errorMessage,
          },
        });
        return;
      }
      if (event.type === 'tool_execution_start') {
        // 嵌套调用（ctx.executeTool，callId `<parent>/<n>`）不进转录 / run_steps。
        if ((event as { parentToolCallId?: string }).parentToolCallId !== undefined) return;
        this.#toolCalls += 1;
        this.emit({
          type: 'tool_call',
          payload: {
            toolCallId: String(event.toolCallId),
            toolName: String(event.toolName),
            args: event.args,
          },
        });
      }
    });

    // 会话级订阅：终态结算 / 重试与路由监听 / 压缩与重试进度（run_steps）。
    session.subscribe((event) => {
      switch (event.type) {
        case 'agent_settled':
          this.#settle();
          return;
        case 'auto_retry_start':
          this.#onAutoRetryStart(event);
          return;
        case 'auto_retry_end':
          if (event.success === true && event.attempt > 0) {
            this.emit({ type: 'progress', payload: { text: '已重新连接模型服务' } });
          }
          return;
        // D145 Phase D：pi 内建 compaction 已启用（task / subagent），压缩事实
        // 以进度事件经 step-persistence 落 run_steps（步骤形态 = progress）。
        // compaction_end 带 tokensBefore / estimatedTokensAfter（pi 估算）时随
        // 文案给出；aborted（用户取消 / 处理器 cancel）与失败（overflow 恢复
        // 的压缩失败）分别有可读文案。overflow / length 的压缩后重试由 pi 在
        // 会话内部续跑（O6 spike：`_overflowRecoveryAttempted` 限一次，不占
        // agent 层 retry 预算），run 照常恢复而非失败。
        case 'compaction_start':
          this.emit({ type: 'progress', payload: { text: '上下文压缩开始' } });
          return;
        case 'compaction_end': {
          if (event.aborted === true) {
            this.emit({ type: 'progress', payload: { text: '上下文压缩中止' } });
            return;
          }
          const errorMessage =
            typeof event.errorMessage === 'string' && event.errorMessage.length > 0
              ? event.errorMessage
              : null;
          if (errorMessage !== null) {
            // 压缩失败（摘要调用出错 / overflow 恢复的压缩失败）：失败轮的后续
            // 处理由 pi 决定（阈值压缩失败继续跑、overflow 恢复失败则 run 失败）。
            this.emit({
              type: 'progress',
              payload: { text: `上下文压缩失败：${errorMessage}` },
            });
            return;
          }
          const result = event.result as
            { tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
          const numbers =
            result !== undefined &&
            typeof result.tokensBefore === 'number' &&
            typeof result.estimatedTokensAfter === 'number'
              ? `（约 ${result.tokensBefore} → ${result.estimatedTokensAfter} token）`
              : '';
          this.emit({
            type: 'progress',
            payload: { text: `上下文已压缩${numbers}` },
          });
          return;
        }
        default:
          return;
      }
    });
  }

  /** 触发批的最后一条经 session.prompt 进入（前 N-1 条由 session entries 预置）。 */
  async #promptTrigger(session: AgentSession): Promise<void> {
    const spec = this.#spec;
    const last = spec.messages.at(-1);
    if (last === undefined) {
      // 空触发批：与现行 continue() 对空 messages 的行为一致——不发送请求，
      // run 直接以空完成结算（防御路径，实际装配不会出现）。
      this.#settle();
      return;
    }
    const built = buildUserMessageContent(
      last.content,
      last.images,
      this.#wiring.acceptsImages.current,
    );
    const { text, images } = splitUserMessageContent(built);
    // expandPromptTemplates: false——触发文本不是命令（现行不展开）；source:
    // 'extension' 避免交互输入钩子。
    // 会话就绪前缓冲的 steer 在这里补交（缓冲语义）：pi 的 runLoop 起点即取
    // steering 队列（agent-loop.js:91），排在 prompt 之前会把它们并入第一个
    // 请求（实测：首轮请求体已携带 steer 文本）。
    const pending = [...this.#pendingSteers];
    this.#pendingSteers.length = 0;
    for (const steer of pending) this.#steerSession(steer.text, steer.images);
    await session.prompt(text, {
      expandPromptTemplates: false,
      ...(images !== undefined ? { images } : {}),
      source: 'extension',
    } as never);
  }

  // ---- events ------------------------------------------------------------

  onEvent(listener: (e: EngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  emit(event: EngineEvent): void {
    for (const listener of [...this.#listeners]) listener(event);
  }

  #recordUsage(message: PiAgentMessage & { usage?: UsageShape; stopReason?: unknown }): void {
    const usage = message.usage;
    if (!usage) return;
    // 首 token 前失败的 attempt（agent 级重试）带全零 usage 的错误消息——旧管线
    // 此时根本没有消息；0 值行是噪声，不记账。流中断的部分用量（>0）照记。
    if (message.stopReason === 'error' && (usage.input ?? 0) === 0 && (usage.output ?? 0) === 0) {
      return;
    }
    // Carry the model that actually produced these tokens: a run can switch
    // models mid-way (route restart), and billing must follow the real one.
    const source = message as { provider?: unknown; model?: unknown };
    const provider = typeof source.provider === 'string' ? source.provider : undefined;
    const model = typeof source.model === 'string' ? source.model : undefined;
    this.#usage.push({
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      cacheRead: usage.cacheRead ?? 0,
      cacheWrite: usage.cacheWrite ?? 0,
      costUsd: usage.cost?.total ?? null,
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
    });
  }

  // ---- steering / abort / fail -------------------------------------------

  /** Called by skip_reply while a tool executes. */
  markTerminated(reason?: string): void {
    this.#terminatedReason = reason ?? 'skip_reply';
  }

  steer(
    text: string,
    opts?: {
      images?: Array<{ mimeType: string; base64: string }>;
      attachments?: SteerAttachment[];
    },
  ): boolean {
    if (this.#agentEnded) return false;
    this.emit({
      type: 'steer',
      payload: {
        text,
        ...(opts?.attachments !== undefined && opts.attachments.length > 0
          ? { attachments: opts.attachments }
          : {}),
      },
    });
    // A new instruction may legitimately ask for a retry.
    this.#wiring.onSteerReset();
    if (this.#session === null) {
      this.#pendingSteers.push({ text, ...(opts?.images ? { images: opts.images } : {}) });
      return true;
    }
    this.#steerSession(text, opts?.images);
    return true;
  }

  #steerSession(text: string, images?: Array<{ mimeType: string; base64: string }>): void {
    const session = this.#session;
    if (session === null) {
      this.#pendingSteers.push({ text, ...(images ? { images } : {}) });
      return;
    }
    // 注入直带的图片（D115 附件直注）：与触发批同一判定——支持视觉的模型转
    // image 内容块，不支持的丢弃字节、追加提示文本（buildUserMessageContent）。
    const accepts = this.#wiring.acceptsImages.current;
    if (accepts && images !== undefined && images.length > 0) {
      const { text: steerText, images: imageBlocks } = splitUserMessageContent(
        buildUserMessageContent(text, images, true),
      );
      void session.steer(steerText, imageBlocks).catch(() => {});
      return;
    }
    const { text: noteText } = splitUserMessageContent(
      buildUserMessageContent(text, images, false),
    );
    void session.steer(noteText).catch(() => {});
  }

  /** D93: abort with a structured failure instead of a plain cancellation. */
  fail(error: { code: string; message: string }): void {
    if (this.#failure !== null || this.#aborted) return;
    this.#failure = error;
    if (this.#session !== null) {
      void this.#session.abort().catch(() => {});
    } else {
      this.#settle();
    }
  }

  #failBootstrap(error: unknown): void {
    if (this.#settled) return;
    const mapped =
      error instanceof AppError
        ? { code: error.code, message: error.message }
        : mapProviderError(error);
    this.#failure = mapped;
    if (this.#session !== null) {
      void this.#session.abort().catch(() => {});
      // 引导失败（prompt 预检 / before_agent_start 阶段 throw）：run 不会启动，
      // abort 不会产生 agent_settled——直接结算（settle 幂等）。
      this.#settle();
    } else {
      this.#settle();
    }
  }

  abort(_reason: string): void {
    if (this.#aborted) return;
    this.#aborted = true;
    if (this.#session === null) {
      // 会话尚未建立：bootstrap 继续把 run 启动起来（结算时标 cancelled）；
      // bootstrap 已死（无 run 可启动）则直接结算。
      if (this.#bootstrapDone) this.#settle();
      return;
    }
    if (!this.#runStarted) {
      // 优雅取消（旧管线等价语义）：请求尚未发出（agent_start 前）——run 照常
      // 启动并完成当前在飞的一轮，结果作废（settle 标 cancelled）；slot 的释放
      // 跟随执行体 unwind / reaper，而不是 abort 时刻（tasks.test 契约：
      // 「run 行被删的执行体可能永不返回，slot 由 reaper 驱逐」）。
      // pi 的 agent_start 竞态检查在 _agentRunAbortRequested 置位时会中止 run
      // ——这里刻意不置位（不调 session.abort()），保持一轮照常执行。
      return;
    }
    // run 进行中：打断在飞请求，agent_settled(aborted) 结算。
    void this.#session.abort().catch(() => {});
  }

  tokensSoFar(): number {
    return this.#usage.reduce((sum, usage) => sum + usage.input + usage.output, 0);
  }

  // ---- soft budget (D93 §5.1) ---------------------------------------------

  #checkSoftBudget(): void {
    const budget = this.#spec.taskLoop?.tokenSoftBudget ?? 0;
    if (budget <= 0 || this.#spec.identity.loopType !== 'task') return;
    const used = this.tokensSoFar();
    const steerBudget = (text: string): void => {
      // 旧 finishTurn → handleRef.steer：steer 事件进 run_steps + LoopGuard reset
      // （新指令可能确实要求重试）+ 排队注入。
      this.emit({ type: 'steer', payload: { text } });
      this.#wiring.onSteerReset();
      this.#steerSession(text);
    };
    if (used >= budget && !this.#softBudgetReached) {
      this.#softBudgetReached = true;
      steerBudget(
        'token 软预算已到上限：请立即收敛，停止新增探索，在下一轮给出最终结果（写清已完成、未完成与验证结果）。',
      );
    } else if (used >= budget * 0.8 && !this.#softBudgetWarned && !this.#softBudgetReached) {
      this.#softBudgetWarned = true;
      steerBudget('token 预算接近上限：先收敛，把剩余步骤与未完成项写进结果，避免继续扩大范围。');
    }
  }

  // ---- retry / route listen (O6, todo §12.3) --------------------------------

  #tracksRoutes(): boolean {
    return this.#spec.currentModelRef !== undefined || this.#spec.isRouteCurrent !== undefined;
  }

  #onAutoRetryStart(event: {
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    errorMessage: string;
  }): void {
    // P2-2：provider 上一响应显式声明不应重试（x-should-retry: false，经
    // after_provider_response 记录）——与 quota 守卫同型地延迟 abortRetry。
    // 标记只对紧随的一次判定生效，先读后清，陈旧标记不误杀后续合法重试。
    const noRetryHint = this.#wiring.noRetryHint.current;
    this.#wiring.noRetryHint.current = false;
    if (noRetryHint) {
      this.#deps.logger.warn(
        {
          runId: this.#spec.identity.runId,
          attempt: event.attempt,
          reason: 'x_should_retry_false',
        },
        'provider declared the response not retryable; not retrying',
      );
      this.#deferredAbortRetry();
      return;
    }
    // 额度 fail-fast：kepcup 同源 quota 正则（Zhipu 1310/1113 + insufficient_quota
    // 等）。pi 的 non-retryable pattern 不认识 1310/1113（O6 实测重试满预算才
    // 失败）——命中即延迟 abortRetry（同步调用是 no-op：emit 先于
    // _retryAbortController 创建，spike t9 实测）。
    if (isQuotaExhaustedBody(event.errorMessage)) {
      this.#deps.logger.warn(
        {
          runId: this.#spec.identity.runId,
          attempt: event.attempt,
          reason: 'quota_exhausted',
        },
        'model request quota exhausted; not retrying',
      );
      this.#deferredAbortRetry();
      return;
    }
    // 逐 attempt 落日志（旧 fetch 级重试的 'model request network error' 行的
    // 粒度接续；O6 允许差异：attempt 内部的传输层细节只剩 errorMessage）。
    this.#deps.logger.warn(
      {
        runId: this.#spec.identity.runId,
        provider: this.#wiring.currentModel.current?.provider,
        model: this.#wiring.currentModel.current?.id,
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        willRetry: true,
        errorMessage: event.errorMessage,
      },
      'model request retry scheduled (agent-level)',
    );
    // 进度（现行 retryProgressText 从事件字段拼回）。
    this.emit({
      type: 'progress',
      payload: { text: retryProgressText(retryNoticeFromEvent(event)) },
    });
    if (!this.#tracksRoutes()) return;
    // 路由核对要读设置 / Bot（异步）；本事件在同步订阅里，异步部分放到后台并以日志收口。
    void this.#continueAutoRetry().catch((error) => {
      this.#deps.logger.warn({ error }, 'auto retry route check failed');
    });
  }

  /** `auto_retry_start` 的异步尾巴：路由是否仍指向本 run 的模型（见 {@link #onAutoRetryStart}）。 */
  async #continueAutoRetry(): Promise<void> {
    if (await this.#routeIsCurrentFn()) return;
    if (this.#spec.currentModelRef === undefined) {
      // fixed-route caller：不跟随变更，停止重试并以可读原因结算。
      this.#routeRestartFailure = 'fixed';
      this.#deferredAbortRetry();
      return;
    }
    void this.#prepareRouteRestart();
  }

  /** setTimeout(…,0) 延迟 abortRetry：auto_retry_start 处理器内同步调用是
   * no-op 的竞态（O6 spike t9 实测），必须延迟到退避 sleep 开始之后。 */
  #deferredAbortRetry(): void {
    const session = this.#session;
    if (session === null) return;
    setTimeout(() => {
      session.abortRetry();
    }, 0);
  }

  /** 路由变更跟随：重建注册表 + setModel，超限 / 不可用 → 延迟 abortRetry。 */
  async #prepareRouteRestart(): Promise<void> {
    const spec = this.#spec;
    const session = this.#session;
    if (session === null) return;
    if (this.#routeRestarts >= MAX_ROUTE_RESTARTS) {
      this.#deps.logger.warn(
        { runId: spec.identity.runId, restarts: this.#routeRestarts },
        'model route restart limit reached; not restarting the run',
      );
      this.#routeRestartFailure = 'limit';
      this.#deferredAbortRetry();
      return;
    }
    const ref = await spec.currentModelRef?.();
    if (ref === null || ref === undefined || ref.length === 0) {
      this.#deps.logger.warn(
        { runId: spec.identity.runId },
        'model route changed to no model; not restarting the run',
      );
      this.#routeRestartFailure = 'unusable';
      this.#deferredAbortRetry();
      return;
    }
    try {
      // Settings may have changed (a new provider instance / key), so the
      // registry is rebuilt rather than reusing the run-start snapshot.
      const nextRuntime = await buildModelRuntime({
        settings: await this.#deps.settings.get(),
        secrets: this.#deps.secrets,
        logger: this.#deps.logger,
      });
      const next = resolveRuntimeModel(nextRuntime, ref);
      const previous = this.#wiring.currentModel.current;
      const switched = previous === null || modelKey(next) !== modelKey(previous);
      this.#routeRestarts += 1;
      this.#wiring.currentModel.current = next;
      this.#wiring.acceptsImages.current = modelAcceptsImages(next);
      // Run-scoped state shaped for the previous model / transcript:
      // - pi compaction thresholds belong to the old model's window — recompute
      //   for the model now in use (Phase D；阶段 A 的保留预算在 context 处理器
      //   里从 wiring.currentModel 现读，换模型自动跟随，无需重置);
      // - image blocks in the trigger message depend on the model's input
      //   capability — rebuild them for the model now in use.
      // （计划消息按请求从 run 内存重建，换模型后无需重置。）
      this.#applyCompactionThresholds(next);
      this.#rebuildTriggerImages();
      this.emit({
        type: 'route_switched',
        payload: { provider: next.provider, model: next.id },
      });
      this.emit({
        type: 'progress',
        payload: {
          text: switched
            ? `模型已切换（${modelDisplayName(next)}），正在用新模型重试`
            : '模型设置已更新，正在重试',
        },
      });
      // 重试续跑时才读 agent.state.model（spike t1 实测）：退避中 setModel 生效。
      await session.setModel(next);
    } catch (error) {
      this.#deps.logger.warn(
        { runId: spec.identity.runId, model: ref, err: error },
        'model route changed to an unusable model; not restarting the run',
      );
      this.#routeRestartFailure = 'unusable';
      this.#deferredAbortRetry();
    }
  }

  /** 路由重启后按新模型能力重建触发批图片（旧模型丢弃的字节重新注入）。 */
  #rebuildTriggerImages(): void {
    const trigger = this.#triggerMessage;
    const last = this.#spec.messages.at(-1);
    if (trigger === null || last === undefined || last.images === undefined) return;
    trigger.content = buildUserMessageContent(
      last.content,
      last.images,
      this.#wiring.acceptsImages.current,
    );
  }

  /**
   * D145 Phase D：路由重启换模型后，pi compaction 阈值按新模型窗口重算
   * （settingsManager.applyOverrides 深合并覆写标量字段）。窗口未知时保持
   * 关闭（与 bootstrap 的禁用口径一致）。
   */
  #applyCompactionThresholds(model: { contextWindow?: unknown } | null): void {
    const settingsManager = this.#settingsManager;
    if (settingsManager === null) return;
    if (!compactionEnabledFor(this.#spec.identity.loopType)) return;
    const thresholds = compactionThresholdsForWindow(Number(model?.contextWindow ?? 0));
    settingsManager.applyOverrides({
      compaction:
        thresholds === null
          ? { enabled: false }
          : {
              enabled: true,
              reserveTokens: thresholds.reserveTokens,
              keepRecentTokens: thresholds.keepRecentTokens,
            },
    });
  }

  // ---- settle ---------------------------------------------------------------

  /**
   * 模型请求以厂商限流 / 并发上限最终失败时通知外部（app.notice 错误通知）；
   * 额度耗尽等非限流错误不在此列。
   */
  #notifyModelRateLimit(code: string | undefined, message: string | undefined): void {
    const notify = this.#deps.notifyRateLimit;
    const model = this.#wiring.currentModel.current;
    if (notify === undefined || model === null) return;
    if (!isModelRateLimitFailure({ code, message })) return;
    notify({
      provider: model.provider,
      model: model.id,
      message: message ?? '',
      ...(code !== undefined ? { code } : {}),
    });
  }

  #settle(): void {
    if (this.#settled) return;
    this.#settled = true;
    // No further loop will consume steering once this attempt settles.
    this.#agentEnded = true;

    const session = this.#session;
    const dispose = (): void => {
      if (session !== null) {
        // 终态结算后释放会话（每 run 一会话；事件已全部经屏障处理完）。
        setTimeout(() => {
          try {
            session.dispose();
          } catch {
            // dispose 竞态不影响结算。
          }
        }, 0);
      }
    };

    if (this.#failure !== null) {
      this.#notifyModelRateLimit(this.#failure.code, this.#failure.message);
      this.#resolveDone({
        status: 'failed',
        finalText: '',
        skipReply: false,
        usage: this.#usage,
        error: this.#failure,
      });
      dispose();
      return;
    }

    if (this.#aborted) {
      this.#resolveDone({
        status: 'cancelled',
        finalText: '',
        skipReply: false,
        usage: this.#usage,
      });
      dispose();
      return;
    }

    if (this.#routeRestartFailure !== null) {
      this.#resolveDone({
        status: 'failed',
        finalText: '',
        skipReply: false,
        usage: this.#usage,
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message:
            this.#routeRestartFailure === 'limit'
              ? '本次已连续切换多次模型，没能继续；请检查模型设置后重试'
              : this.#routeRestartFailure === 'fixed'
                ? '模型设置已变更，本次执行已停止；请重试'
                : '模型设置已变更，但没能切换到新模型；请检查模型设置后重试',
        },
      });
      dispose();
      return;
    }

    // D145 Phase D：停止原因按事件时序的最后一次 assistant 判定（#lastAssistant），
    // 不从投影反推——overflow / length 恢复会把失败 attempt 从投影遗漏。
    // agent.state.messages 仍用于取最终回复文本（completed 路径的消息不会被遗漏）。
    const assistants = (
      (session?.agent.state.messages ?? []) as Array<{
        role: string;
        stopReason?: string;
        errorMessage?: string;
        content?: unknown;
      }>
    ).filter((m) => m.role === 'assistant');
    const last = this.#lastAssistant;

    // A provider-side abort may also carry an errorMessage; map it before the
    // generic error branch so the failure code/message stays specific.
    if (last?.stopReason === 'aborted') {
      this.#resolveDone({
        status: 'failed',
        finalText: '',
        skipReply: false,
        usage: this.#usage,
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: '模型中止了本次生成，任务没有完成',
        },
      });
      dispose();
      return;
    }

    if (last?.stopReason === 'error' || session?.agent.state.errorMessage) {
      const mapped = mapProviderError(
        new Error(last?.errorMessage ?? session?.agent.state.errorMessage ?? 'unknown model error'),
      );
      this.#notifyModelRateLimit(mapped.code, mapped.message);
      this.#resolveDone({
        status: 'failed',
        finalText: '',
        skipReply: false,
        usage: this.#usage,
        error: { code: mapped.code, message: mapped.message },
      });
      dispose();
      return;
    }

    const terminated = this.#terminatedReason !== null;
    // D93: a provider-side stop that is not a normal completion must reach the
    // task host as a failure — otherwise an empty `completed` result is silently
    // consumed and the bot never learns that the task did not finish.
    // （D145 Phase D：恢复压缩没有可摘要区间时不产生 pi 内部重试，length /
    // 非 normal stop 从这里以原错误失败——与恢复成功时「run 恢复继续」的增益
    // 互补，见 §8 允许差异。）
    if (
      !terminated &&
      last !== null &&
      last.stopReason !== 'stop' &&
      last.stopReason !== 'toolUse'
    ) {
      if (last.stopReason === 'length') {
        this.#resolveDone({
          status: 'failed',
          finalText: '',
          skipReply: false,
          usage: this.#usage,
          error: {
            code: 'OUTPUT_TRUNCATED',
            message: '模型输出达到上限被截断，任务没有完成；请缩小范围或重试',
          },
        });
        dispose();
        return;
      }
      this.#resolveDone({
        status: 'failed',
        finalText: '',
        skipReply: false,
        usage: this.#usage,
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: `模型以非正常状态结束（${last.stopReason || 'unknown'}），任务没有完成`,
        },
      });
      dispose();
      return;
    }

    const finalText = finalTextOf(assistants, terminated);
    // 零输出空完成：任务以正常 stop 结束，但最后一条 assistant 既没有正文也没有
    // 工具调用（常见于只输出 thinking 后停止），会被静默结算成 completed + 空结果，
    // 派单方收不到任何汇报。任务侧必须显式失败并给出可观测原因，让派单方收到
    // 失败并重试。skip_reply 等 terminate 工具结束走 #terminatedReason（kepcup-tools
    // 在工具结果 terminate:true 时记标记），或本来就带工具调用，不在此列；对话轮
    // / 子代理等保持原语义。
    if (
      this.#spec.identity.loopType === 'task' &&
      !terminated &&
      finalText.length === 0 &&
      this.#toolCalls === 0 &&
      (last === null || (last.stopReason === 'stop' && !last.hasToolCall))
    ) {
      const stopReason = last?.stopReason || 'none';
      this.#deps.logger.warn(
        {
          event: 'task_empty_completion',
          runId: this.#spec.identity.runId,
          loopType: this.#spec.identity.loopType,
          stopReason,
          outputTokens: this.#usage.at(-1)?.output ?? 0,
          lastHasThinking: last?.hasThinking ?? false,
          toolCalls: this.#toolCalls,
          turns: this.#turns,
        },
        'task ended with empty output after normal stop; marking failed',
      );
      this.#resolveDone({
        status: 'failed',
        finalText: '',
        skipReply: false,
        usage: this.#usage,
        error: {
          code: 'AGENT_FAILED',
          message: `模型停止输出但未给出任何结果（stopReason=${stopReason}），任务没有完成；请重试`,
        },
      });
      dispose();
      return;
    }

    // terminate 工具（skip_reply / start_task / delegate_to_bot / inject_task 等）
    // 以工具结果 `terminate: true` 结束循环：kepcup-tools 在返回该结果时经
    // wiring.markTerminated 记下 #terminatedReason（与 ctx.terminate 同一标记），
    // 据此判定静默结束（skipReply）——不靠最后一条 assistant 的 stopReason 反推：
    // maxTurns 到点结束同样停在 toolUse，那不是 skip_reply。
    this.#resolveDone({
      status: 'completed',
      finalText,
      skipReply: terminated,
      usage: this.#usage,
    });
    dispose();
  }
}

function modelAcceptsImages(model: { input?: unknown }): boolean {
  return (model.input as readonly string[] | undefined)?.includes('image') === true;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let result = '';
  for (const block of content) {
    const candidate = block as { type?: string; text?: string };
    if (candidate.type === 'text' && typeof candidate.text === 'string') {
      result += candidate.text;
    }
  }
  return result;
}

function hasToolCallOf(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((block) => (block as { type?: string }).type === 'toolCall');
}

/** Reasoning text of one assistant message (dropped when only an opaque/redacted signature exists). */
function thinkingOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  let result = '';
  for (const block of content) {
    const candidate = block as { type?: string; thinking?: string; redacted?: boolean };
    if (candidate.type === 'thinking' && candidate.redacted !== true) {
      if (typeof candidate.thinking === 'string') result += candidate.thinking;
    }
  }
  return result;
}

function toUsage(usage: unknown, model?: { provider: string; id: string }): EngineUsage | null {
  const u = usage as UsageShape | undefined;
  if (!u) return null;
  return {
    input: u.input ?? 0,
    output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0,
    cacheWrite: u.cacheWrite ?? 0,
    costUsd: u.cost?.total ?? null,
    ...(model !== undefined ? { provider: model.provider, model: model.id } : {}),
  };
}

/** The final message is the last assistant turn that stopped normally; a run
 * ended by skip_reply or an error never sends a final message. */
function finalTextOf(
  assistants: Array<{ stopReason?: string; content?: unknown }>,
  terminatedByTool: boolean,
): string {
  if (terminatedByTool) return '';
  const last = assistants.at(-1);
  if (!last || last.stopReason !== 'stop') return '';
  return textOf(last.content).trim();
}

export type { EngineMessage };

/**
 * buildUserMessageContent 的产出 → `session.prompt/steer` 的 (text, images) 形态。
 * P2-1：pi 在 text + images 上无条件构造 `[{type:'text',text}, ...images]`——
 * 「text 空且图片会注入」的纯附件消息必须占位一行中性文本，否则空字符串成为
 * 空 text block（部分厂商对空 text block 直接 400；buildUserMessageContent 的
 * 「空文本不产生空 text block」契约由调用点在此接续）。
 */
function splitUserMessageContent(built: ReturnType<typeof buildUserMessageContent>): {
  text: string;
  images?: ImageContent[];
} {
  if (typeof built === 'string') return { text: built };
  const text = built
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
  const images = built
    .filter((block) => block.type === 'image')
    .map((block) => ({ type: 'image' as const, data: block.data, mimeType: block.mimeType }));
  if (images.length === 0) return { text };
  return {
    text: text.length > 0 ? text : '（见下方图片附件）',
    images,
  };
}

/** 触发批前 N-1 条 → SessionManager.inMemory 的预置 entries（链式 parent）。 */
type SeedEntry = {
  type: 'message';
  id: string;
  parentId: string | null;
  timestamp: string;
  message: {
    role: 'user';
    content:
      | string
      | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
    timestamp: number;
  };
};

function seedEntries(messages: EngineMessage[], acceptsImages: boolean): SeedEntry[] {
  const entries: SeedEntry[] = [];
  let parentId: string | null = null;
  messages.forEach((message, index) => {
    const id = `kepcup-seed-${index}`;
    entries.push({
      type: 'message',
      id,
      parentId,
      timestamp: new Date(message.timestamp).toISOString(),
      message: {
        role: 'user',
        content: buildUserMessageContent(message.content, message.images, acceptsImages),
        timestamp: message.timestamp,
      },
    });
    parentId = id;
  });
  return entries;
}

/** 任务简报锚定（compaction 保留承诺依赖 spec.messages[0]）——wiring 承载。 */
export type { KepcupRunWiring };
