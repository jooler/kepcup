import type { AppNoticePayload } from '@kepcup/shared';
import { isQuotaExhaustedMessage } from './model-retry.js';

/**
 * 厂商并发 / 速率上限（非额度耗尽）判定：HTTP 429、`rate_limit_error`、
 * `too many concurrent requests`、`concurrency limit`、RESOURCE_EXHAUSTED /
 * throttling 等。额度 / 余额耗尽（`isQuotaExhaustedMessage`）一律不算——那走
 * 任务退避排队的红色通知（`TaskView.queueCode === 'quota_exhausted'`），
 * 不能被误判成限流。
 */
export function isModelRateLimitMessage(text: string): boolean {
  if (text.length === 0) return false;
  if (isQuotaExhaustedMessage(text)) return false;
  return (
    /\b429\b/.test(text) ||
    /rate[\s_-]?limit/i.test(text) ||
    /too many requests/i.test(text) ||
    /too many concurrent/i.test(text) ||
    /concurren(?:t|cy)[^.\n]{0,40}(?:limit|exceed)/i.test(text) ||
    /resource_exhausted/i.test(text) ||
    /throttl/i.test(text)
  );
}

/** 模型请求最终失败是否属于厂商限流 / 并发上限（按错误码或原始错误文案）。 */
export function isModelRateLimitFailure(input: {
  code?: string | undefined;
  message?: string | undefined;
}): boolean {
  const message = input.message ?? '';
  if (isQuotaExhaustedMessage(message)) return false;
  if (input.code === 'PROVIDER_RATE_LIMITED') return true;
  return isModelRateLimitMessage(message);
}

/** 同一厂商在该时间窗内只弹一条通知（多任务并发触发限流时不刷屏）。 */
export const MODEL_RATE_LIMIT_NOTICE_WINDOW_MS = 60_000;

export interface ModelRateLimitEvent {
  /** 供应商实例 id（`settings.modelProviders` / 内置 provider id）。 */
  provider: string;
  /** 模型 id。 */
  model: string;
  /** 厂商原始错误文案（判定是否确属限流 / 并发上限）。 */
  message: string;
  /** 归一化错误码（如 `PROVIDER_RATE_LIMITED`）；可缺省。 */
  code?: string | undefined;
}

/** 同一厂商的通知共用一个 key：后一条替换前一条（app.notice 的同 key 语义）。 */
export function modelRateLimitNoticeKey(provider: string): string {
  return `model-rate-limit:${provider}`;
}

export function modelRateLimitNoticeText(input: { provider: string; model: string }): string {
  const model = input.model.trim();
  const suffix = model.length > 0 ? `（模型 ${model}）` : '';
  return `厂商「${input.provider}」触发并发/速率上限${suffix}，请降低并发上限或稍后重试`;
}

export interface ModelRateLimitNotifierOptions {
  /** 发布 app.notice（start.ts 的 publishAppNotice，error 级在窗口不在前台时还会发系统通知）。 */
  publish: (notice: AppNoticePayload) => void;
  /** 供应商 id → 展示名；缺省用 id 本身。 */
  resolveProviderName?: (providerId: string) => string | Promise<string>;
  now?: () => number;
  windowMs?: number;
}

/**
 * 厂商限流 / 并发上限错误通知：模型请求因厂商限流（429 等）或并发上限**最终**
 * 失败（重试耗尽或 fail-fast 终止）时，经 `app.notice`（level=error）弹一条错误
 * 通知，说明是哪个厂商 / 模型触发；同一厂商在时间窗内只弹一次。只做提示，
 * 不改变重试策略与业务失败语义。
 */
export class ModelRateLimitNotifier {
  readonly #publish: (notice: AppNoticePayload) => void;
  readonly #resolveProviderName: (providerId: string) => string | Promise<string>;
  readonly #now: () => number;
  readonly #windowMs: number;
  readonly #lastNotified = new Map<string, number>();

  constructor(options: ModelRateLimitNotifierOptions) {
    this.#publish = options.publish;
    this.#resolveProviderName = options.resolveProviderName ?? ((providerId) => providerId);
    this.#now = options.now ?? Date.now;
    this.#windowMs = options.windowMs ?? MODEL_RATE_LIMIT_NOTICE_WINDOW_MS;
  }

  /**
   * 调用一次：非限流文案（含额度耗尽）忽略；同一厂商在时间窗内只发布一次。
   * 返回本次是否触发了通知（未触发 = 非限流或被去重）。
   */
  notify(event: ModelRateLimitEvent): boolean {
    if (!isModelRateLimitFailure(event)) return false;
    const now = this.#now();
    const last = this.#lastNotified.get(event.provider);
    if (last !== undefined && now - last < this.#windowMs) return false;
    this.#lastNotified.set(event.provider, now);
    void Promise.resolve()
      .then(() => this.#resolveProviderName(event.provider))
      .then((name) => name.trim() || event.provider)
      .catch(() => event.provider)
      .then((providerName) => {
        this.#publish({
          key: modelRateLimitNoticeKey(event.provider),
          level: 'error',
          text: modelRateLimitNoticeText({ provider: providerName, model: event.model }),
        });
      })
      .catch(() => undefined);
    return true;
  }
}
