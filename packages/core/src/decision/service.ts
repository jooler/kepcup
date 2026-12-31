import type { Settings } from '@kepcup/shared';
import { sha256Hex, stableJson } from '../agent/effects/key.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';
import type { DecisionLog } from './log.js';
import {
  completeDecisionModel,
  isDecisionModelConfigured,
  type DecisionModelCompletionInput,
} from './model.js';
import {
  buildPermissionDecisionPrompt,
  PERMISSION_DECISION_POLICY_PROMPT,
  sanitizeDecisionValue,
} from './prompt.js';
import { parseDecisionOutput } from './parse.js';
import {
  permissionDecisionOutputSchema,
  type DecisionAnswer,
  type DecisionResult,
  type DecisionUsage,
  type PermissionDecisionLogOutcome,
  type PermissionDecisionLogRecord,
  type PermissionDecisionRequest,
  type PermissionDecisionResult,
  type PermissionDecisionVerdict,
} from './types.js';

export const PERMISSION_DECISION_TIMEOUT_MS = 8_000;
export const PERMISSION_DECISION_CACHE_TTL_MS = 10 * 60_000;
export const PERMISSION_DECISION_CACHE_MAX = 256;
export const PERMISSION_DECISION_MAX_CONCURRENCY = 3;
/** A `safe` verdict below this confidence degrades to `unknown` (keep the card). */
export const PERMISSION_DECISION_MIN_SAFE_CONFIDENCE = 0.7;
/** Upper bound for one logged text field (raw model output / reason). */
const MAX_LOGGED_TEXT_CHARS = 20_000;

type DecisionLogBase = Pick<
  PermissionDecisionLogRecord,
  'mode' | 'modeSource' | 'approvalKind' | 'provider' | 'model' | 'hash'
>;

interface DecisionCallLog {
  base: DecisionLogBase;
  systemPrompt: string;
  userPrompt: string;
  outcome: Exclude<PermissionDecisionLogOutcome, 'ok' | 'cache_hit'>;
  rawOutput?: string;
  parsed?: PermissionDecisionLogRecord['parsed'];
  error?: string;
  latencyMs?: number;
  protocol?: string;
  answers?: Record<string, unknown>;
  usage?: DecisionUsage;
}

type CompletionFn = (input: DecisionModelCompletionInput) => Promise<string | DecisionResult>;

interface InterpretedCompletion {
  protocol: string;
  answers?: Record<string, DecisionAnswer>;
  usage?: DecisionUsage;
  rawOutput?: string;
  parseError: boolean;
  parsed: { verdict: PermissionDecisionVerdict; confidence?: number; reason?: string } | null;
}

/** 把旧 string seam / 新结构化 DecisionResult 统一成服务可消费的形状。 */
function interpretCompletion(outcome: string | DecisionResult): InterpretedCompletion {
  if (typeof outcome === 'string') {
    const parsed = parseDecisionOutput(outcome);
    if (parsed === null) {
      return { protocol: 'chat-json', rawOutput: outcome, parseError: true, parsed: null };
    }
    return {
      protocol: 'chat-json',
      rawOutput: outcome,
      parseError: false,
      parsed: {
        verdict: parsed.verdict,
        ...(parsed.confidence !== undefined ? { confidence: parsed.confidence } : {}),
        ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      },
    };
  }
  const base = {
    protocol: outcome.protocol,
    ...(outcome.answers !== undefined ? { answers: outcome.answers } : {}),
    ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
    ...(outcome.rawOutput !== undefined ? { rawOutput: outcome.rawOutput } : {}),
  };
  if (outcome.parseError) {
    return { ...base, parseError: true, parsed: null };
  }
  const answer = outcome.answers.verdict;
  if (answer === undefined || answer.type !== 'choice') {
    return { ...base, parseError: true, parsed: null };
  }
  const validated = permissionDecisionOutputSchema.safeParse({
    verdict: answer.choice,
    confidence: answer.confidence,
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
  });
  if (!validated.success) {
    return { ...base, parseError: true, parsed: null };
  }
  return {
    ...base,
    parseError: false,
    parsed: {
      verdict: validated.data.verdict,
      ...(validated.data.confidence !== undefined ? { confidence: validated.data.confidence } : {}),
      ...(validated.data.reason !== undefined ? { reason: validated.data.reason } : {}),
    },
  };
}

/**
 * Resolves/rejects with `promise` or rejects as soon as `signal` aborts. The
 * timeout must hold even if a provider implementation ignores its signal.
 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface PermissionDecisionServiceDeps {
  settings: { get(): Promise<Settings> };
  secrets: SecretsService;
  logger: CoreLogger;
  /**
   * JSONL log of decision-model calls (`{logsDir}/decision-model.jsonl`, 2 MiB
   * rotation). Absent = not recorded (unit tests that do not care).
   */
  decisionLog?: DecisionLog | null;
  /** Test seam: replace the pi-ai completion with a canned answer. */
  complete?: CompletionFn;
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  maxConcurrency?: number;
  minSafeConfidence?: number;
}

interface CacheEntry {
  expiresAt: number;
  result: PermissionDecisionResult;
}

interface Waiter {
  grant(): void;
}

/**
 * 工具调用权限决策服务（决策模型第一个场景）：
 * 在现有工具鉴权已经判定「需要弹卡」之后，把这次审批的上下文（授权级别、
 * 路径/命令、Bot Home、敏感位置等）交给用户配置的 `capabilityModels.decision`
 * 决策模型，由它判断是否真的需要弹卡。
 *
 * 契约（docs/design/68-command-guard-and-decision-model.md §5）：
 * - 未配置决策模型 → 返回 null（调用方完全回退现有静态规则）；
 * - 仅 `safe`（且置信度达标）可免卡，其余结论一律保留弹卡；
 * - 8s 超时、10 分钟 / 256 条缓存、并发 3；
 * - 命令/工具参数先脱敏再发给模型；应用日志（pino）只记录 hash / verdict /
 *   provider / model / 延迟；每次实际模型调用的完整输入（脱敏后的 system /
 *   user prompt）与输出（模型原始返回 + 解析后的 verdict / 置信度 / 理由）
 *   另写入 JSONL 调用日志（`{logsDir}/decision-model.jsonl`，2 MiB 轮转，保留
 *   1 个旧文件），供用户检查并优化提示词；缓存命中只记 `cached: true`，不重复
 *   写提示词；不落未脱敏原文与任何 API Key。
 */
export class PermissionDecisionService {
  readonly #deps: PermissionDecisionServiceDeps;
  readonly #complete: CompletionFn;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #maxCacheEntries: number;
  readonly #maxConcurrency: number;
  readonly #minSafeConfidence: number;
  readonly #log: DecisionLog | null;
  readonly #cache = new Map<string, CacheEntry>();
  #active = 0;
  readonly #waiters: Waiter[] = [];

  constructor(deps: PermissionDecisionServiceDeps) {
    this.#deps = deps;
    this.#complete = deps.complete ?? ((input) => completeDecisionModel(input));
    this.#now = deps.now ?? (() => Date.now());
    this.#timeoutMs = deps.timeoutMs ?? PERMISSION_DECISION_TIMEOUT_MS;
    this.#cacheTtlMs = deps.cacheTtlMs ?? PERMISSION_DECISION_CACHE_TTL_MS;
    this.#maxCacheEntries = deps.maxCacheEntries ?? PERMISSION_DECISION_CACHE_MAX;
    this.#maxConcurrency = deps.maxConcurrency ?? PERMISSION_DECISION_MAX_CONCURRENCY;
    this.#minSafeConfidence = deps.minSafeConfidence ?? PERMISSION_DECISION_MIN_SAFE_CONFIDENCE;
    this.#log = deps.decisionLog ?? null;
  }

  /** Cheap pre-check so callers avoid assembling context when no model is usable. */
  async isConfigured(): Promise<boolean> {
    try {
      const settings = await this.#deps.settings.get();
      return await isDecisionModelConfigured(settings, this.#deps.secrets);
    } catch {
      return false;
    }
  }

  /**
   * Returns null only when no decision model is configured. Every other
   * failure (settings error, model error, timeout, malformed output) resolves
   * to `unknown` so the existing card path stays in charge.
   */
  async decide(request: PermissionDecisionRequest): Promise<PermissionDecisionResult | null> {
    let settings: Settings;
    try {
      settings = await this.#deps.settings.get();
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'permission decision settings read failed; keeping the card',
      );
      return this.#fallback('unknown', '设置读取失败', '', '', 0);
    }
    const config = settings.capabilityModels.decision;
    if (config === null) return null;
    if (!(await isDecisionModelConfigured(settings, this.#deps.secrets))) return null;

    const { systemPrompt, userPrompt, sanitizedPayload } = buildPermissionDecisionPrompt(
      request,
      (value) => sanitizeDecisionValue(value, (text) => this.#deps.secrets.redact(text)),
    );
    const cacheKey = sha256Hex(
      stableJson({ provider: config.provider, model: config.model, request: sanitizedPayload }),
    );
    const logBase: DecisionLogBase = {
      mode: request.mode,
      ...(request.modeSource !== undefined ? { modeSource: request.modeSource } : {}),
      approvalKind: request.kind,
      provider: config.provider,
      model: config.model,
      hash: cacheKey.slice(0, 16),
    };
    // The prompt builder already ran the secret redactor; redact once more before
    // the text is persisted so nothing unredacted can reach the JSONL log.
    const loggedInput = {
      systemPrompt: this.#redact(systemPrompt),
      userPrompt: this.#redact(userPrompt),
    };
    const logCtx = (
      outcome: DecisionCallLog['outcome'],
      extra: Omit<DecisionCallLog, 'base' | 'systemPrompt' | 'userPrompt' | 'outcome'> = {},
    ): DecisionCallLog => ({ base: logBase, ...loggedInput, outcome, ...extra });

    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) {
      if (cached.expiresAt > this.#now()) {
        const result = { ...cached.result, cached: true };
        this.#recordDecisionLog(logBase, {
          cached: true,
          outcome: 'cache_hit',
          verdict: result.verdict,
          confidence: result.confidence,
          reason: result.reason,
          latencyMs: 0,
          ...(result.protocol !== undefined ? { protocol: result.protocol } : {}),
        });
        return result;
      }
      this.#cache.delete(cacheKey);
    }

    const startedAt = this.#now();
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = (): void => controller.abort();
    if (request.signal?.aborted === true) controller.abort();
    else request.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    timer.unref?.();

    let release: (() => void) | null = null;
    try {
      if (!controller.signal.aborted) release = await this.#acquire(controller.signal);
      if (controller.signal.aborted) {
        return this.#finishUnknown(
          cacheKey,
          startedAt,
          config,
          timedOut ? '决策模型请求超时' : '请求已取消',
          logCtx(timedOut ? 'timeout' : 'cancelled'),
        );
      }
      const outcome = await raceWithAbort(
        this.#complete({
          settings,
          secrets: this.#deps.secrets,
          logger: this.#deps.logger,
          provider: config.provider,
          model: config.model,
          systemPrompt,
          prompt: userPrompt,
          instructions: PERMISSION_DECISION_POLICY_PROMPT,
          state: sanitizedPayload,
          signal: controller.signal,
        }),
        controller.signal,
      );
      const latencyMs = this.#now() - startedAt;
      if (controller.signal.aborted) {
        return this.#finishUnknown(
          cacheKey,
          startedAt,
          config,
          timedOut ? '决策模型请求超时' : '请求已取消',
          logCtx(timedOut ? 'timeout' : 'cancelled', { latencyMs }),
        );
      }
      const interpreted = interpretCompletion(outcome);
      const rawOutput =
        interpreted.rawOutput === undefined ? undefined : this.#redact(interpreted.rawOutput);
      const protocolFields: {
        protocol?: string;
        answers?: Record<string, unknown>;
        usage?: DecisionUsage;
      } = {
        ...(interpreted.protocol !== undefined ? { protocol: interpreted.protocol } : {}),
        ...(interpreted.answers !== undefined
          ? { answers: this.#summarizeAnswers(interpreted.answers) }
          : {}),
        ...(interpreted.usage !== undefined ? { usage: interpreted.usage } : {}),
      };
      if (interpreted.parseError || interpreted.parsed === null) {
        return this.#finishUnknown(
          cacheKey,
          startedAt,
          config,
          '决策模型输出无法解析',
          logCtx('parse_error', {
            ...(rawOutput !== undefined ? { rawOutput } : {}),
            parsed: null,
            latencyMs,
            ...protocolFields,
          }),
        );
      }
      const output = interpreted.parsed;
      const confidence = output.confidence ?? 1;
      const verdict: PermissionDecisionVerdict =
        output.verdict === 'safe' && confidence < this.#minSafeConfidence
          ? 'unknown'
          : output.verdict;
      const reason =
        verdict !== output.verdict
          ? `决策模型置信度过低（${confidence}），保留弹卡`
          : (output.reason ?? '');
      const result: PermissionDecisionResult = {
        verdict,
        confidence,
        reason,
        provider: config.provider,
        model: config.model,
        latencyMs,
        cached: false,
        ...(interpreted.protocol !== undefined ? { protocol: interpreted.protocol } : {}),
      };
      if (verdict !== 'unknown') this.#remember(cacheKey, result);
      this.#logDecision(cacheKey, result);
      this.#recordDecisionLog(logBase, {
        cached: false,
        outcome: 'ok',
        verdict: result.verdict,
        confidence: result.confidence,
        reason: result.reason,
        latencyMs,
        ...loggedInput,
        ...(rawOutput !== undefined ? { rawOutput } : {}),
        ...protocolFields,
        parsed: {
          verdict: output.verdict,
          ...(output.confidence !== undefined ? { confidence: output.confidence } : {}),
          ...(output.reason !== undefined ? { reason: output.reason } : {}),
        },
      });
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.#finishUnknown(
        cacheKey,
        startedAt,
        config,
        timedOut ? '决策模型请求超时' : `决策模型调用失败：${reason}`,
        logCtx(timedOut ? 'timeout' : 'error', {
          error: reason,
          latencyMs: this.#now() - startedAt,
        }),
      );
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onCallerAbort);
      release?.();
    }
  }

  #fallback(
    verdict: PermissionDecisionVerdict,
    reason: string,
    provider: string,
    model: string,
    latencyMs: number,
  ): PermissionDecisionResult {
    return { verdict, confidence: 0, reason, provider, model, latencyMs, cached: false };
  }

  #finishUnknown(
    cacheKey: string,
    startedAt: number,
    config: { provider: string; model: string },
    reason: string,
    log: DecisionCallLog,
  ): PermissionDecisionResult {
    const latencyMs = log.latencyMs ?? this.#now() - startedAt;
    const result = this.#fallback('unknown', reason, config.provider, config.model, latencyMs);
    this.#logDecision(cacheKey, result);
    this.#recordDecisionLog(log.base, {
      cached: false,
      outcome: log.outcome,
      verdict: result.verdict,
      confidence: result.confidence,
      reason: result.reason,
      latencyMs,
      systemPrompt: log.systemPrompt,
      userPrompt: log.userPrompt,
      ...(log.rawOutput !== undefined ? { rawOutput: log.rawOutput } : {}),
      ...(log.parsed !== undefined ? { parsed: log.parsed } : {}),
      ...(log.error !== undefined ? { error: log.error } : {}),
      ...(log.protocol !== undefined ? { protocol: log.protocol } : {}),
      ...(log.answers !== undefined ? { answers: log.answers } : {}),
      ...(log.usage !== undefined ? { usage: log.usage } : {}),
    });
    return result;
  }

  #summarizeAnswers(answers: Record<string, DecisionAnswer>): Record<string, unknown> {
    const summary: Record<string, unknown> = {};
    for (const [id, answer] of Object.entries(answers)) {
      if (answer.type === 'choice') {
        summary[id] = {
          type: 'choice',
          choice: this.#redact(answer.choice),
          confidence: answer.confidence,
          probabilities: answer.probabilities,
        };
      } else if (answer.type === 'score') {
        summary[id] = {
          type: 'score',
          score: answer.score,
          confidence: answer.confidence,
        };
      } else {
        summary[id] = { type: 'bool', probability: answer.probability };
      }
    }
    return summary;
  }

  #redact(text: string): string {
    try {
      return this.#deps.secrets.redact(text);
    } catch {
      return text;
    }
  }

  #truncateLoggedText(text: string): string {
    return text.length > MAX_LOGGED_TEXT_CHARS
      ? `${text.slice(0, MAX_LOGGED_TEXT_CHARS)}…（已截断）`
      : text;
  }

  /**
   * Appends one line to the JSONL decision log. Log I/O never affects the
   * decision: a failed write is reported through the app logger and dropped.
   */
  #recordDecisionLog(
    base: DecisionLogBase,
    entry: Omit<
      PermissionDecisionLogRecord,
      'ts' | 'event' | 'mode' | 'modeSource' | 'approvalKind' | 'provider' | 'model' | 'hash'
    >,
  ): void {
    const log = this.#log;
    if (log === null) return;
    const record: PermissionDecisionLogRecord = {
      ts: new Date(this.#now()).toISOString(),
      event: 'permission-decision',
      ...base,
      ...entry,
      reason: this.#redact(entry.reason),
    };
    if (entry.answers !== undefined) record.answers = entry.answers;
    if (entry.usage !== undefined) record.usage = entry.usage;
    if (entry.protocol !== undefined) record.protocol = entry.protocol;
    if (entry.error !== undefined) record.error = this.#redact(entry.error);
    if (entry.rawOutput !== undefined) record.rawOutput = this.#truncateLoggedText(entry.rawOutput);
    if (entry.parsed !== undefined) {
      record.parsed =
        entry.parsed === null
          ? null
          : {
              ...entry.parsed,
              ...(entry.parsed.reason !== undefined
                ? { reason: this.#truncateLoggedText(this.#redact(entry.parsed.reason)) }
                : {}),
            };
    }
    try {
      log.append(record);
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'permission decision log write failed',
      );
    }
  }

  #logDecision(cacheKey: string, result: PermissionDecisionResult): void {
    this.#deps.logger.info(
      {
        hash: cacheKey.slice(0, 16),
        verdict: result.verdict,
        provider: result.provider,
        model: result.model,
        latencyMs: result.latencyMs,
        cached: result.cached,
      },
      'permission decision',
    );
  }

  #remember(cacheKey: string, result: PermissionDecisionResult): void {
    const now = this.#now();
    for (const [key, entry] of this.#cache) {
      if (entry.expiresAt <= now) this.#cache.delete(key);
    }
    while (this.#cache.size >= this.#maxCacheEntries) {
      const oldest = this.#cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
    this.#cache.set(cacheKey, { expiresAt: now + this.#cacheTtlMs, result });
  }

  async #acquire(signal: AbortSignal): Promise<() => void> {
    if (this.#active < this.#maxConcurrency) {
      this.#active += 1;
      return this.#makeRelease();
    }
    return await new Promise<() => void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error('decision queue aborted'));
      };
      const waiter: Waiter = {
        grant: () => {
          signal.removeEventListener('abort', onAbort);
          resolve(this.#makeRelease());
        },
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  #makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      this.#drain();
    };
  }

  #drain(): void {
    while (this.#active < this.#maxConcurrency) {
      const next = this.#waiters.shift();
      if (next === undefined) return;
      this.#active += 1;
      next.grant();
    }
  }
}

export { parseDecisionOutput };
