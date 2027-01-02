import { beforeEach, describe, expect, it } from 'vitest';
import { TestClock, createTestStack, makeBot, step, waitFor } from '@kepcup/testkit';
import type { Embedder } from '../../src/memory/embedder.js';
import { resetConsolidationNoticeThrottleForTests } from '../../src/memory/consolidation.js';
import {
  CONSOLIDATION_FAILURE_META,
  parseConsolidationFailure,
  shouldSkipConsolidationForFailure,
} from '../../src/memory/consolidation-failure.js';
import { localDateKey } from '../../src/memory/local-date.js';
import { rawMain, rawRuns } from '../support/raw-db.js';

const TEST_ENV = {
  KEPCUP_PROFILE_CURATION_DELAY_MS: '60000',
  KEPCUP_REFLECTION_DEBOUNCE_MS: '0',
};

const REGION_403 = '{"type":"RegionError","message":"This model is not available in your country"}';

function fakeEmbedder(): Embedder {
  return {
    id: 'fake:8',
    dim: 8,
    ready: async () => true,
    embed: async (texts: string[]) =>
      texts.map((text) => {
        const vector = new Float32Array(8);
        for (let i = 0; i < text.length; i++) vector[(text.charCodeAt(i) + i) % 8] += 1;
        let sum = 0;
        for (const value of vector) sum += value * value;
        const norm = Math.sqrt(sum) || 1;
        for (let i = 0; i < 8; i++) vector[i] = vector[i]! / norm;
        return vector;
      }),
  };
}

async function seedTwoItems(
  stack: Awaited<ReturnType<typeof createTestStack>>,
  botId: string,
): Promise<void> {
  const store = await stack.core.services.memory!.storeFor(botId);
  for (const content of ['用户偏好深色主题', '用户喜欢深色界面']) {
    await store.insert({
      kind: 'preference',
      content,
      source: 'explicit',
      evidence: [],
      origin: 'private',
      confidence: 1,
      sensitivity: 'normal',
    });
  }
}

function consolidationJobs(stack: Awaited<ReturnType<typeof createTestStack>>) {
  return rawMain(stack.core.services)
    .prepare(
      "select id, status, attempts, last_error, run_after from jobs where type = 'memory_consolidation' order by created_at",
    )
    .all() as Array<{
    id: string;
    status: string;
    attempts: number;
    last_error: string | null;
    run_after: number;
  }>;
}

type Notice = { key: string; level: string; text: string };

function collectNotices(stack: Awaited<ReturnType<typeof createTestStack>>): Notice[] {
  const notices: Notice[] = [];
  stack.core.onEvent('app.notice', (payload) => {
    notices.push(payload as Notice);
  });
  return notices;
}

describe('记忆整理模型不可用：回退 / 停止重试 / 用户通知', () => {
  beforeEach(() => {
    resetConsolidationNoticeThrottleForTests();
  });

  it('后台任务模型 403 时回退到主对话模型完成一次，记失败 meta 并弹 warning 通知', async () => {
    const stack = await createTestStack({ env: TEST_ENV, memoryEmbedder: fakeEmbedder() });
    try {
      const bot = await makeBot(stack.core, '阿回');
      await seedTwoItems(stack, bot.id);
      await stack.core.rpc.call('settings.update', { backgroundModel: 'custom:mock/mock-light' });

      const notices = collectNotices(stack);

      stack.llm.script('mock-light', [step().failWith(403, REGION_403)]);
      stack.llm.script('mock-main', [step().replyJson({ operations: [] })]);

      await stack.core.services.domain!.jobs.enqueue({
        type: 'memory_consolidation',
        botId: bot.id,
        payload: { day: '2026-10-01' },
        priority: 2,
      });

      const job = await waitFor(
        async () => {
          const row = consolidationJobs(stack).at(-1);
          return row !== undefined && (row.status === 'done' || row.status === 'failed')
            ? row
            : null;
        },
        { label: 'consolidation job settled', timeoutMs: 15_000 },
      );
      expect(job.status).toBe('done');
      expect(stack.llm.requestsFor('mock-main')).toHaveLength(1);
      const store = await stack.core.services.memory!.storeFor(bot.id);
      expect(await store.getMeta('last_consolidation_date')).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // 回退成功同样记下后台任务模型不可用（当天不再重复入队 / 不再消耗主模型），并通知用户。
      const meta = parseConsolidationFailure(await store.getMeta(CONSOLIDATION_FAILURE_META));
      expect(meta).not.toBeNull();
      expect(meta!.model).toBe('custom:mock/mock-light');
      expect(meta!.failedModel).toBe('custom:mock/mock-light');
      expect(meta!.fallbackModel).toBe('custom:mock/mock-main');
      expect(meta!.reason).toContain('RegionError');
      expect(
        shouldSkipConsolidationForFailure(meta, {
          today: meta!.day,
          modelRef: 'custom:mock/mock-light',
        }),
      ).toBe(true);
      expect(meta!.day).toBe(
        localDateKey(new Date(meta!.at), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
      );

      const notice = await waitFor(async () => notices[0] ?? null, {
        label: 'app.notice for fallback to main model',
        timeoutMs: 5_000,
      });
      expect(notices).toHaveLength(1);
      expect(notice.level).toBe('warning');
      expect(notice.key).toBe('background-model-unavailable:custom:mock/mock-light');
      expect(notice.text).toContain('custom:mock/mock-light');
      expect(notice.text).toContain('custom:mock/mock-main');
      expect(notice.text).toContain('阿回');
      expect(notice.text).toContain('临时改用主对话模型');
      expect(notice.text).toContain('模型与智能体');
    } finally {
      await stack.cleanup();
    }
  }, 30_000);

  it('主模型永久失败 + 回退瞬时失败：仍按永久失败处理（一次终态、记 meta、弹通知、不重排）', async () => {
    const stack = await createTestStack({ env: TEST_ENV, memoryEmbedder: fakeEmbedder() });
    try {
      const bot = await makeBot(stack.core, '阿回瞬');
      await seedTwoItems(stack, bot.id);
      await stack.core.rpc.call('settings.update', { backgroundModel: 'custom:mock/mock-light' });

      const notices = collectNotices(stack);

      stack.llm.script('mock-light', [step().failWith(403, REGION_403)]);
      stack.llm.script('mock-main', [step().failWith(429, 'too many requests')]);

      await stack.core.services.domain!.jobs.enqueue({
        type: 'memory_consolidation',
        botId: bot.id,
        payload: { day: '2026-10-01' },
        priority: 2,
      });

      const job = await waitFor(
        async () => {
          const row = consolidationJobs(stack).at(-1);
          return row !== undefined && row.status === 'failed' ? row : null;
        },
        {
          label: 'consolidation job failed permanently despite transient fallback',
          timeoutMs: 15_000,
        },
      );
      expect(job.attempts).toBe(1);
      expect(job.last_error).toContain('custom:mock/mock-light');
      expect(job.last_error).toContain('后台任务模型');
      expect(job.last_error).toContain('回退到主对话模型');
      expect(job.last_error).toContain('too many requests');
      expect(stack.llm.requestsFor('mock-main')).toHaveLength(1);

      // 不再重排（没有被当成瞬时错误退避重试）
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(consolidationJobs(stack)).toHaveLength(1);
      expect(consolidationJobs(stack)[0]!.attempts).toBe(1);

      const store = await stack.core.services.memory!.storeFor(bot.id);
      const meta = parseConsolidationFailure(await store.getMeta(CONSOLIDATION_FAILURE_META));
      expect(meta).not.toBeNull();
      expect(meta!.model).toBe('custom:mock/mock-light');
      expect(meta!.failedModel).toBe('custom:mock/mock-light');
      expect(meta!.reason).toContain('RegionError');
      expect(await store.getMeta('last_consolidation_date')).toBeNull();

      const notice = await waitFor(
        async () =>
          notices.find((item) => item.key.startsWith('background-model-unavailable:')) ?? null,
        { label: 'app.notice for permanent primary failure', timeoutMs: 5_000 },
      );
      expect(notice.level).toBe('error');
      expect(notice.key).toBe('background-model-unavailable:custom:mock/mock-light');
      expect(notice.text).toContain('custom:mock/mock-light');
      expect(notice.text).toContain('阿回瞬');
      expect(notice.text).toContain('已停止自动重试');
      expect(notice.text).toContain('模型与智能体');
    } finally {
      await stack.cleanup();
    }
  }, 30_000);

  it('回退也失败：job 一次即终态、不重排、记失败状态并弹一条用户可见通知', async () => {
    const stack = await createTestStack({ env: TEST_ENV, memoryEmbedder: fakeEmbedder() });
    try {
      const bot = await makeBot(stack.core, '阿败');
      await seedTwoItems(stack, bot.id);
      // 后台任务模型与主模型都指向同一个 403 模型 → 无从回退。
      await stack.core.rpc.call('settings.update', {
        backgroundModel: 'custom:mock/mock-light',
        defaultMainModel: 'custom:mock/mock-light',
      });

      const notices = collectNotices(stack);

      stack.llm.script('mock-light', [step().failWith(403, REGION_403)]);

      await stack.core.services.domain!.jobs.enqueue({
        type: 'memory_consolidation',
        botId: bot.id,
        payload: { day: '2026-10-01' },
        priority: 2,
      });

      const job = await waitFor(
        async () => {
          const row = consolidationJobs(stack).at(-1);
          return row !== undefined && row.status === 'failed' ? row : null;
        },
        { label: 'consolidation job failed permanently', timeoutMs: 15_000 },
      );
      expect(job.attempts).toBe(1);
      expect(job.last_error).toContain('custom:mock/mock-light');
      expect(job.last_error).toContain('后台任务模型');

      // 永久失败一次后不再重排（尝试次数不变、不产生新 job）
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(consolidationJobs(stack)).toHaveLength(1);
      expect(consolidationJobs(stack)[0]!.attempts).toBe(1);

      const runs = rawRuns(stack.core.services)
        .prepare("select status, error_json from runs where loop_type = 'memory_consolidation'")
        .all() as Array<{ status: string; error_json: string | null }>;
      expect(runs).toHaveLength(1);
      expect(runs[0]!.status).toBe('failed');
      expect(runs[0]!.error_json ?? '').toContain('custom:mock/mock-light');
      expect(runs[0]!.error_json ?? '').toContain('后台任务模型');

      const store = await stack.core.services.memory!.storeFor(bot.id);
      const meta = await store.getMeta(CONSOLIDATION_FAILURE_META);
      expect(meta).toContain('custom:mock/mock-light');
      expect(await store.getMeta('last_consolidation_date')).toBeNull();

      const notice = await waitFor(
        async () => notices.find((item) => item.key.startsWith('background-model-unavailable:')),
        { label: 'app.notice for unavailable background model', timeoutMs: 5_000 },
      );
      expect(notice.level).toBe('error');
      expect(notice.text).toContain('custom:mock/mock-light');
      expect(notice.text).toContain('阿败');
      expect(notice.text).toContain('已停止自动重试');
      expect(notice.text).toContain('后台任务模型');
    } finally {
      await stack.cleanup();
    }
  }, 30_000);

  it('回退也失败（主模型不同且同为永久错误）：错误文案与通知同时带两个模型与各自原因', async () => {
    const stack = await createTestStack({ env: TEST_ENV, memoryEmbedder: fakeEmbedder() });
    try {
      const bot = await makeBot(stack.core, '阿双');
      await seedTwoItems(stack, bot.id);
      await stack.core.rpc.call('settings.update', { backgroundModel: 'custom:mock/mock-light' });

      const notices = collectNotices(stack);

      stack.llm.script('mock-light', [step().failWith(403, REGION_403)]);
      stack.llm.script('mock-main', [step().failWith(403, 'permission denied')]);

      await stack.core.services.domain!.jobs.enqueue({
        type: 'memory_consolidation',
        botId: bot.id,
        payload: { day: '2026-10-01' },
        priority: 2,
      });

      const job = await waitFor(
        async () => {
          const row = consolidationJobs(stack).at(-1);
          return row !== undefined && row.status === 'failed' ? row : null;
        },
        { label: 'consolidation job failed on both models', timeoutMs: 15_000 },
      );
      expect(job.attempts).toBe(1);
      expect(job.last_error).toContain('custom:mock/mock-light');
      expect(job.last_error).toContain('custom:mock/mock-main');
      expect(job.last_error).toContain('RegionError');
      expect(job.last_error).toContain('permission denied');
      expect(stack.llm.requestsFor('mock-main')).toHaveLength(1);

      const notice = await waitFor(async () => notices[0] ?? null, {
        label: 'app.notice for both models unavailable',
        timeoutMs: 5_000,
      });
      expect(notice.level).toBe('error');
      expect(notice.key).toBe('background-model-unavailable:custom:mock/mock-light');
      expect(notice.text).toContain('custom:mock/mock-light');
      expect(notice.text).toContain('custom:mock/mock-main');
    } finally {
      await stack.cleanup();
    }
  }, 30_000);

  it('通知节流（10 分钟）：多个 Bot 同一模型同时失败只弹一条通知，各自仍记 meta', async () => {
    const stack = await createTestStack({ env: TEST_ENV, memoryEmbedder: fakeEmbedder() });
    try {
      const first = await makeBot(stack.core, '阿甲');
      const second = await makeBot(stack.core, '阿乙');
      await seedTwoItems(stack, first.id);
      await seedTwoItems(stack, second.id);
      await stack.core.rpc.call('settings.update', {
        backgroundModel: 'custom:mock/mock-light',
        defaultMainModel: 'custom:mock/mock-light',
      });

      const notices = collectNotices(stack);

      stack.llm.script('mock-light', [
        step().failWith(403, REGION_403),
        step().failWith(403, REGION_403),
      ]);

      const jobs = stack.core.services.domain!.jobs;
      await jobs.enqueue({
        type: 'memory_consolidation',
        botId: first.id,
        payload: { day: '2026-10-01' },
        priority: 2,
      });
      await jobs.enqueue({
        type: 'memory_consolidation',
        botId: second.id,
        payload: { day: '2026-10-01' },
        priority: 2,
      });

      await waitFor(
        async () => {
          const rows = consolidationJobs(stack);
          return rows.length === 2 && rows.every((row) => row.status === 'failed') ? rows : null;
        },
        { label: 'both consolidation jobs failed permanently', timeoutMs: 20_000 },
      );
      expect(
        parseConsolidationFailure(
          await (
            await stack.core.services.memory!.storeFor(first.id)
          ).getMeta(CONSOLIDATION_FAILURE_META),
        ),
      ).not.toBeNull();
      expect(
        parseConsolidationFailure(
          await (
            await stack.core.services.memory!.storeFor(second.id)
          ).getMeta(CONSOLIDATION_FAILURE_META),
        ),
      ).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(notices).toHaveLength(1);
    } finally {
      await stack.cleanup();
    }
  }, 35_000);

  it('失败 meta 跳过当天入队；换模型或次日自动恢复', async () => {
    const localNoon = new Date();
    localNoon.setHours(12, 0, 0, 0);
    const clock = new TestClock(localNoon.getTime());
    const stack = await createTestStack({
      env: TEST_ENV,
      memoryEmbedder: fakeEmbedder(),
      clock,
      timers: clock,
    });
    try {
      const bot = await makeBot(stack.core, '阿跳');
      await seedTwoItems(stack, bot.id);
      await stack.core.rpc.call('settings.update', { backgroundModel: 'custom:mock/mock-light' });
      const memory = stack.core.services.memory!;
      const store = await memory.storeFor(bot.id);
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const today = localDateKey(new Date(clock.now()), timeZone);

      expect(await memory.enqueueDueConsolidations()).toBe(1);

      await store.setMeta(
        CONSOLIDATION_FAILURE_META,
        JSON.stringify({
          model: 'custom:mock/mock-light',
          failedModel: 'custom:mock/mock-light',
          at: clock.now(),
          day: today,
          reason: '403: RegionError',
        }),
      );
      // 同一本地日 + 同一后台模型：跳过
      expect(await memory.enqueueDueConsolidations()).toBe(0);

      // 换成另一个后台模型：当天即恢复
      await stack.core.rpc.call('settings.update', { backgroundModel: 'custom:mock/mock-main' });
      expect(await memory.enqueueDueConsolidations()).toBe(1);

      // 换回原模型仍是当天：仍跳过；进入次日：恢复
      await stack.core.rpc.call('settings.update', { backgroundModel: 'custom:mock/mock-light' });
      expect(await memory.enqueueDueConsolidations()).toBe(0);
      clock.advance(24 * 60 * 60 * 1000);
      expect(await memory.enqueueDueConsolidations()).toBe(1);
    } finally {
      await stack.cleanup();
    }
  }, 30_000);

  it('瞬时厂商错误（429）仍会重试，但先按退避推迟（不立即重新认领）', async () => {
    const stack = await createTestStack({ env: TEST_ENV, memoryEmbedder: fakeEmbedder() });
    try {
      const bot = await makeBot(stack.core, '阿限');
      await seedTwoItems(stack, bot.id);
      await stack.core.rpc.call('settings.update', { backgroundModel: 'custom:mock/mock-light' });

      stack.llm.script('mock-light', [step().failWith(429, 'too many requests')]);

      const before = Date.now();
      await stack.core.services.domain!.jobs.enqueue({
        type: 'memory_consolidation',
        botId: bot.id,
        payload: { day: '2026-10-01' },
        priority: 2,
      });

      const job = await waitFor(
        async () => {
          const row = consolidationJobs(stack).at(-1);
          return row !== undefined && row.attempts === 1 && row.status === 'pending' ? row : null;
        },
        { label: 'transient provider error scheduled backoff retry', timeoutMs: 15_000 },
      );
      expect(job.run_after).toBeGreaterThanOrEqual(before + 25_000);
      // 退避期内不会被立刻再认领
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(consolidationJobs(stack)[0]!.attempts).toBe(1);
      expect(consolidationJobs(stack)[0]!.status).toBe('pending');
    } finally {
      await stack.cleanup();
    }
  }, 30_000);
});
