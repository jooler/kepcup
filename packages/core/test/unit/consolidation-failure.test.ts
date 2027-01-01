import { describe, expect, it } from 'vitest';
import { AppError } from '@kepcup/shared';
import { mapProviderError, providerFailureKind } from '../../src/agent/models.js';
import { jobProviderRetryDelayMs } from '../../src/dispatch/jobs-runner.js';
import {
  consolidationModelFallbackNotice,
  consolidationModelUnavailableMessage,
  consolidationModelUnavailableNotice,
  parseConsolidationFailure,
  shouldSkipConsolidationForFailure,
} from '../../src/memory/consolidation-failure.js';

const REGION_403 =
  '403: {"type":"RegionError","message":"This model is not available in your country"}';

describe('providerFailureKind / mapProviderError（403 RegionError 分类）', () => {
  it('PROVIDER_UNAVAILABLE + 403 RegionError 文案判为 permanent', () => {
    expect(providerFailureKind(new AppError('PROVIDER_UNAVAILABLE', REGION_403))).toBe('permanent');
  });

  it('鉴权 / 模型不存在类错误判为 permanent', () => {
    expect(providerFailureKind(new AppError('PROVIDER_AUTH_FAILED', 'invalid api key'))).toBe(
      'permanent',
    );
    expect(
      providerFailureKind(new AppError('PROVIDER_UNAVAILABLE', 'model foo does not exist')),
    ).toBe('permanent');
    expect(providerFailureKind(new AppError('NOT_FOUND', 'Unknown model "a/b"'))).toBe('permanent');
    // 无错误码时的明确区域标记也判 permanent
    expect(providerFailureKind(new Error('{"type":"RegionError"}'))).toBe('permanent');
  });

  it('限流 / 网络 / 普通 5xx / 配额判为 transient，非厂商错误返回 null', () => {
    expect(
      providerFailureKind(new AppError('PROVIDER_RATE_LIMITED', '429: too many requests')),
    ).toBe('transient');
    expect(
      providerFailureKind(new AppError('PROVIDER_UNREACHABLE', 'fetch failed: ECONNREFUSED')),
    ).toBe('transient');
    expect(providerFailureKind(new AppError('PROVIDER_UNAVAILABLE', 'upstream 503'))).toBe(
      'transient',
    );
    expect(providerFailureKind(new AppError('PROVIDER_QUOTA', '403: quota exceeded'))).toBe(
      'transient',
    );
    expect(providerFailureKind(new AppError('INVALID_INPUT', 'bad args'))).toBeNull();
  });

  it('429 文案里出现独立 403 / temporarily not available 不算永久（I1）', () => {
    expect(
      providerFailureKind(
        new AppError(
          'PROVIDER_RATE_LIMITED',
          '429: Rate limit reached. Limit 10000, Used 403, Requested 1000',
        ),
      ),
    ).toBe('transient');
    expect(
      providerFailureKind(
        new AppError('PROVIDER_RATE_LIMITED', '429: model foo is temporarily not available'),
      ),
    ).toBe('transient');
    expect(
      providerFailureKind(
        new AppError('PROVIDER_UNAVAILABLE', '503: model foo is temporarily not available'),
      ),
    ).toBe('transient');
  });

  it('带永久 details 标记的错误直接判 permanent（记忆整理包装后的重抛）', () => {
    expect(
      providerFailureKind(new AppError('PROVIDER_UNAVAILABLE', 'generic', { permanent: true })),
    ).toBe('permanent');
  });

  it('mapProviderError 把消息里的 403 归为 PROVIDER_AUTH_FAILED', () => {
    const mapped = mapProviderError(new Error(REGION_403));
    expect(mapped.code).toBe('PROVIDER_AUTH_FAILED');
  });

  it('403 配额 / 欠费归 PROVIDER_QUOTA（transient），其余 403 仍是 AUTH_FAILED（permanent）（I4）', () => {
    const quota = mapProviderError(
      new Error('403: {"error":{"message":"AllocationQuota.FreeTierOnly 免费额度用尽"}}'),
    );
    expect(quota.code).toBe('PROVIDER_QUOTA');
    expect(providerFailureKind(quota)).toBe('transient');
    const forbidden = mapProviderError(new Error('403: permission denied'));
    expect(forbidden.code).toBe('PROVIDER_AUTH_FAILED');
    expect(providerFailureKind(forbidden)).toBe('permanent');
    // 402 Payment Required → 配额
    const payment = mapProviderError(new Error('402: payment required'));
    expect(payment.code).toBe('PROVIDER_QUOTA');
    // 429 限流文案夹带 Used 403 不会被归成认证失败
    const limited = mapProviderError(
      new Error('429: Rate limit exceeded. Limit 10000, Used 403, Requested 1000'),
    );
    expect(limited.code).toBe('PROVIDER_RATE_LIMITED');
    expect(providerFailureKind(limited)).toBe('transient');
    // 429 配额耗尽（OpenAI insufficient_quota）→ PROVIDER_QUOTA
    const limitedQuota = mapProviderError(
      new Error(
        '429: {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      ),
    );
    expect(limitedQuota.code).toBe('PROVIDER_QUOTA');
    expect(providerFailureKind(limitedQuota)).toBe('transient');
  });

  it('瞬时厂商错误的重试退避按指数增长并封顶', () => {
    expect(jobProviderRetryDelayMs(1)).toBe(30_000);
    expect(jobProviderRetryDelayMs(2)).toBe(60_000);
    expect(jobProviderRetryDelayMs(3)).toBe(120_000);
  });
});

describe('记忆整理失败记录 / 通知文案', () => {
  const meta = {
    model: 'custom:mock/mock-bg',
    failedModel: 'custom:mock/mock-bg',
    at: 1_000,
    day: '2026-01-02',
    reason: REGION_403,
  };

  it('parse 与 shouldSkip：同一天同一模型跳过，换模型或隔天不跳过', () => {
    const parsed = parseConsolidationFailure(JSON.stringify(meta));
    expect(parsed).toEqual(meta);
    expect(parseConsolidationFailure('')).toBeNull();
    expect(parseConsolidationFailure('not json')).toBeNull();
    expect(
      shouldSkipConsolidationForFailure(parsed, {
        today: '2026-01-02',
        modelRef: 'custom:mock/mock-bg',
      }),
    ).toBe(true);
    expect(
      shouldSkipConsolidationForFailure(parsed, {
        today: '2026-01-02',
        modelRef: 'custom:mock/mock-main',
      }),
    ).toBe(false);
    expect(
      shouldSkipConsolidationForFailure(parsed, {
        today: '2026-01-03',
        modelRef: 'custom:mock/mock-bg',
      }),
    ).toBe(false);
  });

  it('错误文案与通知都带模型名、原因与准确的设置指引（S2）', () => {
    const message = consolidationModelUnavailableMessage({
      model: 'custom:mock/mock-bg',
      reason: REGION_403,
    });
    expect(message).toContain('custom:mock/mock-bg');
    expect(message).toContain('RegionError');
    expect(message).toContain('后台任务模型');
    expect(message).toContain('模型与智能体');
    expect(message).toContain('这个员工的后台任务模型');
    const notice = consolidationModelUnavailableNotice({
      model: 'custom:mock/mock-bg',
      botName: '开发主力',
      reason: REGION_403,
    });
    expect(notice.level).toBe('error');
    expect(notice.key).toBe('background-model-unavailable:custom:mock/mock-bg');
    expect(notice.text).toContain('开发主力');
    expect(notice.text).toContain('custom:mock/mock-bg');
    expect(notice.text).toContain('已停止自动重试');
    expect(notice.text).toContain('后台任务模型');
    expect(notice.text).toContain('模型与智能体');
  });

  it('回退成功通知：warning、同一 key、说明临时改用主对话模型与未改设置（I3）', () => {
    const notice = consolidationModelFallbackNotice({
      model: 'custom:mock/mock-bg',
      fallbackModel: 'custom:mock/mock-main',
      botName: '开发主力',
      reason: REGION_403,
    });
    expect(notice.level).toBe('warning');
    expect(notice.key).toBe('background-model-unavailable:custom:mock/mock-bg');
    expect(notice.text).toContain('custom:mock/mock-bg');
    expect(notice.text).toContain('custom:mock/mock-main');
    expect(notice.text).toContain('临时改用主对话模型');
    expect(notice.text).toContain('未改动你的模型设置');
    expect(notice.text).toContain('模型与智能体');
  });
});
