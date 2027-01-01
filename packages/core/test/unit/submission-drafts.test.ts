import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppError,
  type PluginSubmissionDraft,
  type PluginsSubmissionDraftEventPayload,
  type PluginsSubmissionPrecheckOutput,
} from '@kepcup/shared';
import {
  DRAFT_INTERRUPTED_MESSAGE,
  MAX_CONCURRENT_PRECHECKS,
  PluginSubmissionDrafts,
  validateDraftPrecheck,
} from '../../src/plugins/submission-drafts.js';
import { bindPluginsMethods } from '../../src/rpc/plugins-bindings.js';
import { withRemoteSource } from '../../src/remote/audit.js';

function precheckOk(
  overrides: Partial<PluginsSubmissionPrecheckOutput> = {},
): PluginsSubmissionPrecheckOutput {
  return {
    fileName: 'demo.kepcup',
    sizeBytes: 2048,
    sha256: 'a'.repeat(64),
    pluginId: 'io.a/demo',
    version: '1.0.0',
    name: 'Demo',
    description: 'demo plugin',
    author: null,
    review: { verdict: 'pass', summary: '没有发现恶意代码', findings: [] },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Harness {
  service: PluginSubmissionDrafts;
  file: string;
  events: Array<{ id: string; draft: PluginSubmissionDraft | null }>;
  precheck: ReturnType<typeof vi.fn>;
  now: { value: number };
}

describe('PluginSubmissionDrafts', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'kepcup-drafts-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeHarness(
    options: {
      precheck?: (
        filePath: string,
        signal: AbortSignal,
      ) => Promise<PluginsSubmissionPrecheckOutput>;
      file?: string;
      now?: number;
    } = {},
  ): Harness {
    const file = options.file ?? path.join(dir, 'drafts.json');
    const events: Array<{ id: string; draft: PluginSubmissionDraft | null }> = [];
    const now = { value: options.now ?? 1_000 };
    const precheck = vi.fn(options.precheck ?? (async () => precheckOk()));
    const service = new PluginSubmissionDrafts({
      file,
      precheck,
      emit: (payload: PluginsSubmissionDraftEventPayload) => {
        events.push({ id: payload.id, draft: payload.draft });
      },
      logger: { warn: vi.fn() } as never,
      clock: { now: () => now.value },
    });
    return { service, file, events, precheck, now };
  }

  async function flush(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('returns a prechecking draft immediately and settles in the background', async () => {
    const gate = deferred<PluginsSubmissionPrecheckOutput>();
    const h = makeHarness({ precheck: () => gate.promise });
    await h.service.init();

    const started = await h.service.start({ kind: 'new', path: '/tmp/demo.kepcup' });
    expect(started.status).toBe('prechecking');
    expect(started.filePath).toBe('/tmp/demo.kepcup');
    expect(started.fileName).toBe('demo.kepcup');
    expect(started.precheck).toBeNull();
    expect(h.events.at(-1)?.draft?.status).toBe('prechecking');
    // 落盘：调用方立即离开（不等待预审）也已经持久化 prechecking 状态。
    const onDisk = JSON.parse(readFileSync(h.file, 'utf8')) as {
      drafts: PluginSubmissionDraft[];
    };
    expect(onDisk.drafts[0]?.status).toBe('prechecking');

    h.now.value = 5_000;
    gate.resolve(precheckOk());
    await flush();
    const [draft] = h.service.list();
    expect(draft?.status).toBe('passed');
    expect(draft?.precheck?.pluginId).toBe('io.a/demo');
    expect(draft?.error).toBeNull();
    expect(draft?.updatedAt).toBe(5_000);
    expect(h.events.at(-1)?.draft?.status).toBe('passed');
  });

  it('keeps precheck running when the caller never listens for events (UI left)', async () => {
    const gate = deferred<PluginsSubmissionPrecheckOutput>();
    const h = makeHarness({ precheck: () => gate.promise });
    await h.service.init();
    const started = await h.service.start({ kind: 'new', path: '/tmp/a.kepcup' });
    h.events.length = 0; // 模拟渲染层已离开：没人接收事件
    gate.resolve(precheckOk());
    await flush();
    expect(h.events).toHaveLength(1);
    expect(h.service.list()[0]?.id).toBe(started.id);
    expect(h.service.list()[0]?.status).toBe('passed');

    // 重启后（新实例读到盘上终态）仍是 passed。
    const next = makeHarness({ file: h.file });
    await next.service.init();
    expect(next.service.list()[0]?.status).toBe('passed');
    expect(next.service.list()[0]?.precheck?.name).toBe('Demo');
  });

  it('records block findings and the readable failure message', async () => {
    const review = {
      verdict: 'block' as const,
      summary: '发现可疑外传',
      findings: [
        {
          severity: 'block' as const,
          category: 'exfiltration',
          file: 'src/main.ts',
          line: 3,
          issue: '把用户数据发到外部地址',
        },
      ],
    };
    const h = makeHarness({
      precheck: async () => {
        throw new AppError(
          'PLUGIN_REVIEW_BLOCKED',
          '发现可疑外传\n- [exfiltration] src/main.ts:3',
          {
            review,
          },
        );
      },
    });
    await h.service.init();
    await h.service.start({ kind: 'new', path: '/tmp/evil.kepcup' });
    await flush();
    const [draft] = h.service.list();
    expect(draft?.status).toBe('failed');
    expect(draft?.precheck).toBeNull();
    expect(draft?.error).toContain('发现可疑外传');
    expect(draft?.review?.findings[0]?.severity).toBe('block');
  });

  it('stores plain precheck failures as failed drafts with the specific reason', async () => {
    const h = makeHarness({
      precheck: async () => {
        throw new AppError('PLUGIN_INVALID', '包里没有 plugin.json（不是 .kepcup 插件包？）');
      },
    });
    await h.service.init();
    await h.service.start({ kind: 'new', path: '/tmp/broken.kepcup' });
    await flush();
    const [draft] = h.service.list();
    expect(draft?.status).toBe('failed');
    expect(draft?.error).toBe('包里没有 plugin.json（不是 .kepcup 插件包？）');
    expect(draft?.review).toBeNull();
  });

  it('reconciles an unfinished prechecking draft on startup as failed (interrupted)', async () => {
    const h = makeHarness({ precheck: () => new Promise(() => undefined) });
    await h.service.init();
    await h.service.start({ kind: 'new', path: '/tmp/stale.kepcup' });
    // 不结算预审，模拟应用崩溃 / 退出：盘上停在 prechecking。
    expect(JSON.parse(readFileSync(h.file, 'utf8')).drafts[0].status).toBe('prechecking');

    const next = makeHarness({ file: h.file, now: 9_000 });
    await next.service.init();
    const [draft] = next.service.list();
    expect(draft?.status).toBe('failed');
    expect(draft?.error).toBe(DRAFT_INTERRUPTED_MESSAGE);
    expect(draft?.updatedAt).toBe(9_000);
    // 收口结果已写回盘上。
    expect(JSON.parse(readFileSync(h.file, 'utf8')).drafts[0].status).toBe('failed');
  });

  it('validates version drafts against target plugin id and min version', async () => {
    expect(
      validateDraftPrecheck(
        { kind: 'version', targetPluginId: 'io.a/other', minVersionExclusive: null },
        { pluginId: 'io.a/demo', version: '1.0.0' },
      ),
    ).toContain('不一致');
    expect(
      validateDraftPrecheck(
        { kind: 'version', targetPluginId: 'io.a/demo', minVersionExclusive: '1.2.0' },
        { pluginId: 'io.a/demo', version: '1.2.0' },
      ),
    ).toContain('必须大于当前版本');
    expect(
      validateDraftPrecheck(
        { kind: 'version', targetPluginId: 'io.a/demo', minVersionExclusive: '1.2.0' },
        { pluginId: 'io.a/demo', version: '1.2.1' },
      ),
    ).toBeNull();
    expect(
      validateDraftPrecheck(
        { kind: 'new', targetPluginId: null, minVersionExclusive: null },
        { pluginId: 'io.a/demo', version: '0.1.0' },
      ),
    ).toBeNull();

    const h = makeHarness({
      precheck: async () => precheckOk({ pluginId: 'io.a/demo', version: '1.2.0' }),
    });
    await h.service.init();
    await h.service.start({
      kind: 'version',
      path: '/tmp/demo.kepcup',
      targetPluginId: 'io.a/demo',
      minVersionExclusive: '1.2.0',
    });
    await flush();
    const [draft] = h.service.list();
    expect(draft?.status).toBe('failed');
    expect(draft?.error).toContain('必须大于当前版本');
  });

  it('rejects invalid kind / target combinations', async () => {
    const h = makeHarness();
    await h.service.init();
    await expect(h.service.start({ kind: 'version', path: '/tmp/a.kepcup' })).rejects.toMatchObject(
      {
        code: 'INVALID_INPUT',
      },
    );
    await expect(
      h.service.start({ kind: 'new', path: '/tmp/a.kepcup', targetPluginId: 'io.a/demo' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      h.service.start({ id: 'missing', kind: 'new', path: '/tmp/a.kepcup' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('replaces the file on the same draft and ignores the stale in-flight result', async () => {
    const first = deferred<PluginsSubmissionPrecheckOutput>();
    const second = deferred<PluginsSubmissionPrecheckOutput>();
    let calls = 0;
    const h = makeHarness({
      precheck: () => {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      },
    });
    await h.service.init();
    const draft = await h.service.start({ kind: 'new', path: '/tmp/first.kepcup' });
    h.now.value = 2_000;
    const replaced = await h.service.start({
      id: draft.id,
      kind: 'new',
      path: '/tmp/second.kepcup',
    });
    expect(replaced.id).toBe(draft.id);
    expect(replaced.filePath).toBe('/tmp/second.kepcup');
    expect(replaced.createdAt).toBe(2_000);
    expect(replaced.status).toBe('prechecking');

    first.resolve(precheckOk({ fileName: 'first.kepcup' }));
    await flush();
    expect(h.service.list()[0]?.status).toBe('prechecking');

    second.resolve(precheckOk({ fileName: 'second.kepcup' }));
    await flush();
    const settled = h.service.list()[0];
    expect(settled?.status).toBe('passed');
    expect(settled?.precheck?.fileName).toBe('second.kepcup');
  });

  it('drops in-flight results for drafts removed while prechecking', async () => {
    const gate = deferred<PluginsSubmissionPrecheckOutput>();
    const h = makeHarness({ precheck: () => gate.promise });
    await h.service.init();
    const draft = await h.service.start({ kind: 'new', path: '/tmp/gone.kepcup' });
    await h.service.remove(draft.id);
    expect(h.service.list()).toEqual([]);
    expect(h.events.at(-1)).toEqual({ id: draft.id, draft: null });
    expect(JSON.parse(readFileSync(h.file, 'utf8')).drafts).toEqual([]);

    gate.resolve(precheckOk());
    await flush();
    expect(h.service.list()).toEqual([]);
    expect(h.events.at(-1)).toEqual({ id: draft.id, draft: null });
  });

  it('deduplicates reselecting the same file for new drafts and puts the newest first', async () => {
    const h = makeHarness();
    await h.service.init();
    const one = await h.service.start({ kind: 'new', path: '/tmp/one.kepcup' });
    h.now.value = 2_000;
    const two = await h.service.start({ kind: 'new', path: '/tmp/two.kepcup' });
    h.now.value = 3_000;
    const again = await h.service.start({ kind: 'new', path: '/tmp/one.kepcup' });
    expect(again.id).toBe(one.id);
    expect(h.service.list().map((item) => item.id)).toEqual([one.id, two.id]);
    expect(h.service.list()[0]?.createdAt).toBe(3_000);
  });

  it('starts empty when the drafts file is corrupted', async () => {
    const file = path.join(dir, 'drafts.json');
    writeFileSync(file, '{not json');
    const h = makeHarness({ file });
    await h.service.init();
    expect(h.service.list()).toEqual([]);
    writeFileSync(file, JSON.stringify({ version: 1, drafts: [{ bad: true }] }));
    const h2 = makeHarness({ file });
    await h2.service.init();
    expect(h2.service.list()).toEqual([]);
  });

  it('remove of an unknown draft is a no-op', async () => {
    const h = makeHarness();
    await h.service.init();
    await h.service.remove('nope');
    expect(h.service.list()).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it('caps concurrent prechecks and starts queued drafts once a slot frees up', async () => {
    const gates: Array<ReturnType<typeof deferred<PluginsSubmissionPrecheckOutput>>> = [];
    const signals: AbortSignal[] = [];
    let calls = 0;
    const h = makeHarness({
      precheck: (_filePath, signal) => {
        signals.push(signal);
        const gate = deferred<PluginsSubmissionPrecheckOutput>();
        gates.push(gate);
        calls += 1;
        return gate.promise;
      },
    });
    await h.service.init();
    await h.service.start({ kind: 'new', path: '/tmp/a.kepcup' });
    await h.service.start({ kind: 'new', path: '/tmp/b.kepcup' });
    await h.service.start({ kind: 'new', path: '/tmp/c.kepcup' });
    expect(calls).toBe(MAX_CONCURRENT_PRECHECKS);
    expect(h.service.list().map((item) => item.status)).toEqual([
      'prechecking',
      'prechecking',
      'prechecking',
    ]);

    gates[0]!.resolve(precheckOk({ fileName: 'a.kepcup' }));
    await flush();
    expect(calls).toBe(MAX_CONCURRENT_PRECHECKS + 1);
    expect(h.service.list().find((item) => item.fileName === 'a.kepcup')?.status).toBe('passed');

    gates[1]!.resolve(precheckOk({ fileName: 'b.kepcup' }));
    gates[2]!.resolve(precheckOk({ fileName: 'c.kepcup' }));
    await flush();
    expect(h.service.list().every((item) => item.status === 'passed')).toBe(true);
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
  });

  it('aborts the in-flight precheck when a draft is removed or reselected', async () => {
    const gates: Array<ReturnType<typeof deferred<PluginsSubmissionPrecheckOutput>>> = [];
    const signals: AbortSignal[] = [];
    const h = makeHarness({
      precheck: (_filePath, signal) => {
        signals.push(signal);
        const gate = deferred<PluginsSubmissionPrecheckOutput>();
        gates.push(gate);
        return gate.promise;
      },
    });
    await h.service.init();
    const first = await h.service.start({ kind: 'new', path: '/tmp/a.kepcup' });
    expect(signals[0]?.aborted).toBe(false);
    await h.service.remove(first.id);
    expect(signals[0]?.aborted).toBe(true);
    gates[0]!.resolve(precheckOk());
    await flush();
    expect(h.service.list()).toEqual([]);

    const second = await h.service.start({ kind: 'new', path: '/tmp/b.kepcup' });
    expect(signals[1]?.aborted).toBe(false);
    await h.service.start({ id: second.id, kind: 'new', path: '/tmp/c.kepcup' });
    expect(signals[1]?.aborted).toBe(true);
    expect(signals[2]?.aborted).toBe(false);
    gates[2]!.resolve(precheckOk({ fileName: 'c.kepcup' }));
    await flush();
    expect(h.service.list()[0]?.status).toBe('passed');
    expect(h.service.list()[0]?.precheck?.fileName).toBe('c.kepcup');
  });

  it('aborts in-flight prechecks on close', async () => {
    const gate = deferred<PluginsSubmissionPrecheckOutput>();
    const signals: AbortSignal[] = [];
    const h = makeHarness({
      precheck: (_filePath, signal) => {
        signals.push(signal);
        return gate.promise;
      },
    });
    await h.service.init();
    await h.service.start({ kind: 'new', path: '/tmp/a.kepcup' });
    h.service.close();
    expect(signals[0]?.aborted).toBe(true);
    gate.resolve(precheckOk());
    await flush();
    expect(h.service.list()[0]?.status).toBe('prechecking');
  });

  it('drafts RPCs: rejected from remote endpoints, local works, null service -> NOT_IMPLEMENTED', async () => {
    const h = makeHarness();
    await h.service.init();
    const bindings = bindPluginsMethods({ submissionDrafts: h.service } as never);
    const remoteCalls: Array<[string, unknown]> = [
      ['plugins.submission.drafts.list', undefined],
      ['plugins.submission.drafts.start', { kind: 'new', path: '/tmp/a.kepcup' }],
      ['plugins.submission.drafts.remove', { id: 'nope' }],
    ];
    for (const [name, input] of remoteCalls) {
      const binding = bindings[name]!;
      await expect(
        withRemoteSource('dev_x' as never, () => binding.handle(input as never)),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    await expect(bindings['plugins.submission.drafts.list']!.handle(undefined)).resolves.toEqual({
      drafts: [],
    });
    const started = (await bindings['plugins.submission.drafts.start']!.handle({
      kind: 'new',
      path: '/tmp/a.kepcup',
    })) as { draft: PluginSubmissionDraft };
    expect(started.draft.status).toBe('prechecking');
    await expect(
      bindings['plugins.submission.drafts.remove']!.handle({ id: started.draft.id }),
    ).resolves.toEqual({ ok: true });

    const empty = bindPluginsMethods({ submissionDrafts: null } as never);
    await expect(empty['plugins.submission.drafts.list']!.handle(undefined)).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
    });
  });
});
