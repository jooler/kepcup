import { describe, expect, it } from 'vitest';

import {
  MODEL_RATE_LIMIT_NOTICE_WINDOW_MS,
  ModelRateLimitNotifier,
  isModelRateLimitFailure,
  isModelRateLimitMessage,
  modelRateLimitNoticeKey,
  modelRateLimitNoticeText,
} from '../../src/agent/model-rate-limit-notice.js';

describe('isModelRateLimitMessage / isModelRateLimitFailure', () => {
  it('识别 429 / 限流 / 并发上限文案', () => {
    for (const text of [
      '429 Too Many Requests',
      '{"error":{"type":"rate_limit_error","message":"Rate limit reached"}}',
      'Error 429: rate_limit_exceeded',
      'too many concurrent requests, please retry later',
      'Concurrency limit exceeded for this API key',
      'RESOURCE_EXHAUSTED: quota group throttled',
      'ThrottlingException: Rate exceeded',
    ]) {
      expect(isModelRateLimitMessage(text), text).toBe(true);
    }
  });

  it('额度 / 余额耗尽不算限流（由任务额度通知接管）', () => {
    for (const text of [
      '429 {"error":{"message":"You exceeded your current quota"}}',
      '{"error":{"code":"insufficient_quota"}}',
      '429 GoUsageLimitError: usage limit reached',
      '400 {"message":"Insufficient Balance"}',
      '{"code":1310,"message":"用量上限"}',
    ]) {
      expect(isModelRateLimitMessage(text), text).toBe(false);
      expect(isModelRateLimitFailure({ code: 'PROVIDER_RATE_LIMITED', message: text }), text).toBe(
        false,
      );
    }
  });

  it('普通错误与空文案不算限流', () => {
    expect(isModelRateLimitMessage('')).toBe(false);
    expect(isModelRateLimitMessage('401 invalid api key')).toBe(false);
    expect(isModelRateLimitMessage('fetch failed ECONNRESET')).toBe(false);
    expect(isModelRateLimitMessage('context length exceeded')).toBe(false);
  });

  it('错误码 PROVIDER_RATE_LIMITED 视为限流（非额度文案时）', () => {
    expect(isModelRateLimitFailure({ code: 'PROVIDER_RATE_LIMITED', message: 'quota' })).toBe(true);
    expect(isModelRateLimitFailure({ code: 'PROVIDER_UNAVAILABLE', message: 'boom' })).toBe(false);
    expect(isModelRateLimitFailure({ message: 'too many concurrent requests' })).toBe(true);
  });
});

describe('ModelRateLimitNotifier', () => {
  interface Notice {
    key: string;
    level: string;
    text: string;
  }

  const flush = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it('发布 error 级 app.notice，带厂商/模型文案与稳定 key', async () => {
    const published: Notice[] = [];
    const notifier = new ModelRateLimitNotifier({
      publish: (notice) => published.push(notice),
      resolveProviderName: (providerId) => `${providerId}-display`,
    });
    expect(
      notifier.notify({ provider: 'openai', model: 'gpt-5', message: '429 rate limit reached' }),
    ).toBe(true);
    await flush();
    expect(published).toEqual([
      {
        key: modelRateLimitNoticeKey('openai'),
        level: 'error',
        text: modelRateLimitNoticeText({ provider: 'openai-display', model: 'gpt-5' }),
      },
    ]);
    expect(published[0]!.text).toContain('openai-display');
    expect(published[0]!.text).toContain('gpt-5');
    expect(published[0]!.text).toContain('并发/速率上限');
  });

  it('同一厂商在时间窗内只弹一次，不同厂商各自独立，时间窗过后可再弹', async () => {
    const published: Notice[] = [];
    let now = 1_000_000;
    const notifier = new ModelRateLimitNotifier({
      publish: (notice) => published.push(notice),
      resolveProviderName: (id) => id,
      now: () => now,
    });
    expect(notifier.notify({ provider: 'p1', model: 'm', message: '429 Too Many Requests' })).toBe(
      true,
    );
    expect(notifier.notify({ provider: 'p1', model: 'm2', message: '429 Too Many Requests' })).toBe(
      false,
    );
    expect(
      notifier.notify({ provider: 'p2', model: 'm', message: 'too many concurrent requests' }),
    ).toBe(true);
    await flush();
    expect(published.map((notice) => notice.key)).toEqual([
      modelRateLimitNoticeKey('p1'),
      modelRateLimitNoticeKey('p2'),
    ]);

    now += MODEL_RATE_LIMIT_NOTICE_WINDOW_MS;
    expect(notifier.notify({ provider: 'p1', model: 'm', message: '429 Too Many Requests' })).toBe(
      true,
    );
    await flush();
    expect(published).toHaveLength(3);
  });

  it('非限流 / 额度耗尽 / 普通失败不弹通知', async () => {
    const published: Notice[] = [];
    const notifier = new ModelRateLimitNotifier({
      publish: (notice) => published.push(notice),
      resolveProviderName: (id) => id,
    });
    expect(notifier.notify({ provider: 'p', model: 'm', message: '401 invalid api key' })).toBe(
      false,
    );
    expect(
      notifier.notify({
        provider: 'p',
        model: 'm',
        message: '429 {"error":{"code":"insufficient_quota"}}',
        code: 'PROVIDER_RATE_LIMITED',
      }),
    ).toBe(false);
    expect(
      notifier.notify({
        provider: 'p',
        model: 'm',
        message: 'You exceeded your current quota',
      }),
    ).toBe(false);
    await flush();
    expect(published).toEqual([]);
  });

  it('解析厂商展示名失败时退回 provider id', async () => {
    const published: Notice[] = [];
    const notifier = new ModelRateLimitNotifier({
      publish: (notice) => published.push(notice),
      resolveProviderName: () => Promise.reject(new Error('settings unavailable')),
    });
    expect(notifier.notify({ provider: 'p', model: '', message: '429 rate limit' })).toBe(true);
    await flush();
    expect(published[0]!.text).toBe('厂商「p」触发并发/速率上限，请降低并发上限或稍后重试');
  });
});
