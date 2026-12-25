import type { Settings } from '@kepcup/shared';
import { sha256Hex, stableJson } from '../agent/effects/key.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';
import {
  completeDecisionModel,
  isDecisionModelConfigured,
  type DecisionModelCompletionInput,
} from './model.js';
import { buildPermissionDecisionPrompt, sanitizeDecisionValue } from './prompt.js';
import {
  permissionDecisionOutputSchema,
  type PermissionDecisionOutput,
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

type CompletionFn = (input: DecisionModelCompletionInput) => Promise<string>;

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
 * - 命令/工具参数先脱敏再发给模型；日志只记录 hash / verdict / provider /
 *   model / 延迟，不记录原文。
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
    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) {
      if (cached.expiresAt > this.#now()) {
        return { ...cached.result, cached: true };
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
        );
      }
      const text = await raceWithAbort(
        this.#complete({
          settings,
          secrets: this.#deps.secrets,
          logger: this.#deps.logger,
          provider: config.provider,
          model: config.model,
          systemPrompt,
          prompt: userPrompt,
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
        );
      }
      const output = parseDecisionOutput(text);
      if (output === null) {
        return this.#finishUnknown(cacheKey, startedAt, config, '决策模型输出无法解析', latencyMs);
      }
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
      };
      if (verdict !== 'unknown') this.#remember(cacheKey, result);
      this.#logDecision(cacheKey, result);
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.#finishUnknown(
        cacheKey,
        startedAt,
        config,
        timedOut ? '决策模型请求超时' : `决策模型调用失败：${reason}`,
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
    latencyMs?: number,
  ): PermissionDecisionResult {
    const result = this.#fallback(
      'unknown',
      reason,
      config.provider,
      config.model,
      latencyMs ?? this.#now() - startedAt,
    );
    this.#logDecision(cacheKey, result);
    return result;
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

/**
 * Parses the decision model's JSON answer. Accepts raw JSON or a fenced /
 * prose-wrapped JSON object; null on any contract violation (keeps the card).
 */
export function parseDecisionOutput(text: string): PermissionDecisionOutput | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  let candidate = trimmed;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence !== null && fence[1] !== undefined) candidate = fence[1].trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = { ...(parsed as Record<string, unknown>) };
  if (typeof record['verdict'] === 'string') {
    record['verdict'] = record['verdict'].trim().toLowerCase().replace(/-/g, '_');
  }
  if (typeof record['confidence'] === 'string') {
    const value = Number(record['confidence']);
    if (Number.isFinite(value)) record['confidence'] = value;
  }
  const result = permissionDecisionOutputSchema.safeParse(record);
  return result.success ? result.data : null;
}

/** Alias using the design-doc name (docs/design/68 §5.2). */
export { PermissionDecisionService as CommandDecisionService };
