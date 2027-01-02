import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '$lib/i18n';
import type { PluginSubmissionDraft } from '@kepcup/shared';
import type { ConnectPluginsApi, MyPlugin } from '../connect-account/platform-connect-plugins';
import {
  AUTO_SUBMIT_DELAY_MS,
  SubmissionAutoSubmitter,
  autoSubmitSecondsRemaining,
  type AutoSubmitFormOverride,
  type SubmissionAutoSubmitterDeps,
} from './submission-auto-submitter.svelte';

/**
 * 本地预审通过 → 5 秒倒计时 → 自动提交服务端（「设置 → KepCup Connect → 我的插件 → 待投稿」）：
 * 调度器是渲染层全局单例，不依赖页面挂载；这里用注入的假定时器验证倒计时、重启扫描、
 * 多草稿各自计时、状态回退取消、未登录重新计时、ID 冲突 / 提交失败不重试、并发只提交一次、
 * 表单覆盖与校验失败停表。
 */

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('svelte-sonner', () => ({ toast: toastMock }));
const coreMock = vi.hoisted(() => ({
  call: vi.fn(async () => ({ drafts: [] })),
  onEvent: vi.fn(() => () => undefined),
}));
vi.mock('$lib/rpc/client.svelte', () => ({ core: coreMock }));

interface Scheduled {
  ms: number;
  fn: () => void;
  cleared: boolean;
  fired: boolean;
}

type AuthState = 'ready' | 'signed-out' | 'unavailable';

function makeDraft(patch: Partial<PluginSubmissionDraft> = {}): PluginSubmissionDraft {
  return {
    id: 'draft-1',
    kind: 'new',
    targetPluginId: null,
    minVersionExclusive: null,
    filePath: '/tmp/demo-1.0.0.kepcup',
    fileName: 'demo-1.0.0.kepcup',
    status: 'passed',
    precheck: {
      fileName: 'demo-1.0.0.kepcup',
      sizeBytes: 2048,
      sha256: 'a'.repeat(64),
      pluginId: 'demo/tool',
      version: '1.0.0',
      name: 'Demo Tool',
      description: 'demo',
      author: null,
    },
    error: null,
    review: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...patch,
  };
}

function makePlugin(id: string, patch: Partial<MyPlugin> = {}): MyPlugin {
  return {
    id,
    ownerUserId: 'user-1',
    tier: 'community',
    status: 'pending_review',
    name: 'Demo Tool',
    description: 'demo',
    author: null,
    categories: [],
    latestVersion: '1.0.0',
    encrypted: false,
    createdAt: '2027-01-01T00:00:00Z',
    updatedAt: '2027-01-01T00:00:00Z',
    ...patch,
  } as MyPlugin;
}

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function initializedPersisted(): string {
  return JSON.stringify({ version: 1, initialized: true, blocked: {}, legacy: {} });
}

function makeRig(
  options: {
    auth?: AuthState;
    remoteIds?: string[] | null;
    drafts?: PluginSubmissionDraft[];
    apiAvailable?: boolean;
    /** 初始持久化字符串；缺省 = 已初始化的空状态（模拟正常重启）。传 null = 升级后首次启动。 */
    persisted?: string | null;
    listDraftsFails?: boolean;
  } = {},
) {
  let now = 100_000;
  let auth: AuthState = options.auth ?? 'ready';
  let remoteIds: string[] | null = options.remoteIds ?? [];
  let apiAvailable = options.apiAvailable ?? true;
  let persisted: string | null =
    options.persisted === undefined ? initializedPersisted() : options.persisted;
  let listDraftsFails = options.listDraftsFails ?? false;
  let eventsHandler: ((payload: unknown) => void) | null = null;
  let submitError: unknown = null;
  let submitGate: Promise<void> | null = null;
  let resolveGate: (() => void) | null = null;
  const scheduled: Scheduled[] = [];
  const removed: string[] = [];
  const drafts = new Map<string, PluginSubmissionDraft>();
  for (const draft of options.drafts === undefined ? [makeDraft()] : options.drafts) {
    drafts.set(draft.id, draft);
  }
  const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn() };

  const submit = async (
    method: 'submitPlugin' | 'submitPluginVersion',
    input: Record<string, unknown>,
  ): Promise<MyPlugin> => {
    void method;
    if (submitGate !== null) await submitGate;
    if (submitError !== null) throw submitError;
    return makePlugin(String(input.pluginId), { latestVersion: String(input.version) });
  };

  const submitPlugin = vi.fn(
    async (input: Record<string, unknown>) => await submit('submitPlugin', input),
  );
  const submitPluginVersion = vi.fn(
    async (input: Record<string, unknown>) => await submit('submitPluginVersion', input),
  );
  const listMyPlugins = vi.fn(async () => ({
    items: (remoteIds ?? []).map((id) => makePlugin(id)),
  }));
  const transferReadmeMedia = vi.fn(async ({ markdown }: { markdown: string }) => ({
    markdown: markdown.replace('https://img.example/a.png', 'kepcup-media://done'),
    converted: 1,
    warnings: [],
    skippedOverLimit: 0,
    maxImages: 10,
  }));
  const api = {
    listMyPlugins,
    submitPlugin,
    submitPluginVersion,
    transferReadmeMedia,
    updateMyPlugin: vi.fn(),
    withdrawPlugin: vi.fn(),
    unpublishPlugin: vi.fn(),
  } as unknown as ConnectPluginsApi;

  const emit = (payload: unknown): void => {
    eventsHandler?.(payload);
  };

  const removeDraft = vi.fn(async (id: string) => {
    removed.push(id);
    drafts.delete(id);
    // 模拟 core：删除本地条目后广播 draft=null。
    emit({ id, draft: null });
  });

  const deps: SubmissionAutoSubmitterDeps = {
    now: () => now,
    setTimeoutFn: (handler, ms) => {
      const entry: Scheduled = { ms, fn: handler, cleared: false, fired: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimeoutFn: (handle) => {
      (handle as Scheduled).cleared = true;
    },
    getPluginsApi: () => (apiAvailable ? api : null),
    checkAuth: async () => auth,
    listDrafts: async () => {
      if (listDraftsFails) throw new Error('core unavailable');
      return [...drafts.values()].map((draft) => ({ ...draft }));
    },
    removeDraft,
    subscribeDraftEvents: (handler) => {
      eventsHandler = handler;
      return () => {
        eventsHandler = null;
      };
    },
    fetchRemotePluginIds: async () => remoteIds,
    readPersisted: () => persisted,
    writePersisted: (value) => {
      persisted = value;
    },
    toast,
  };

  const store = new SubmissionAutoSubmitter(deps);
  const submitted: Array<{ draftId: string; plugin: MyPlugin; auto: boolean }> = [];
  store.onSubmitted((event) => {
    submitted.push({ draftId: event.draftId, plugin: event.plugin, auto: event.auto });
  });

  const rig = {
    store,
    toast,
    apiFns: { submitPlugin, submitPluginVersion, listMyPlugins, transferReadmeMedia },
    removed,
    submitted,
    scheduled,
    drafts,
    pending: (): Scheduled[] => scheduled.filter((entry) => !entry.cleared && !entry.fired),
    get persistedValue(): string | null {
      return persisted;
    },
    setPersisted(next: string | null): void {
      persisted = next;
    },
    setListDraftsFails(next: boolean): void {
      listDraftsFails = next;
    },
    get now(): number {
      return now;
    },
    advance(ms: number): void {
      now += ms;
    },
    setAuth(next: AuthState): void {
      auth = next;
    },
    setApiAvailable(next: boolean): void {
      apiAvailable = next;
    },
    setRemoteIds(next: string[] | null): void {
      remoteIds = next;
    },
    setSubmitError(next: unknown): void {
      submitError = next;
    },
    holdSubmit(): void {
      submitGate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
    },
    releaseSubmit(): void {
      resolveGate?.();
      submitGate = null;
      resolveGate = null;
    },
    emit,
    async fireEntry(entry: Scheduled): Promise<void> {
      entry.fired = true;
      entry.fn();
      await flush();
    },
    async firePending(): Promise<void> {
      const entry = rig.pending()[0];
      if (entry === undefined) throw new Error('no scheduled timer');
      await rig.fireEntry(entry);
    },
  };
  return rig;
}

beforeEach(() => {
  toastMock.success.mockReset();
  toastMock.error.mockReset();
  toastMock.warning.mockReset();
  coreMock.call.mockClear();
  coreMock.onEvent.mockClear();
});

describe('autoSubmitSecondsRemaining', () => {
  it('ceils remaining time to at least 1 second and returns null without a deadline', () => {
    expect(autoSubmitSecondsRemaining(null, 1000)).toBeNull();
    expect(autoSubmitSecondsRemaining(6000, 1000)).toBe(5);
    expect(autoSubmitSecondsRemaining(5001, 1000)).toBe(5);
    expect(autoSubmitSecondsRemaining(4000, 1000)).toBe(3);
    expect(autoSubmitSecondsRemaining(1000, 5000)).toBe(1);
  });
});

describe('SubmissionAutoSubmitter', () => {
  it('submits 5 seconds after a draft passes, removes the local draft and notifies listeners', async () => {
    const rig = makeRig();
    await rig.store.start();
    expect(rig.pending().map((entry) => entry.ms)).toEqual([AUTO_SUBMIT_DELAY_MS]);
    expect(rig.store.deadlineOf('draft-1')).toBe(100_000 + AUTO_SUBMIT_DELAY_MS);
    expect(rig.store.entryOf('draft-1')?.phase).toBe('counting');

    rig.advance(AUTO_SUBMIT_DELAY_MS);
    await rig.firePending();

    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledWith({
      filePath: '/tmp/demo-1.0.0.kepcup',
      fileName: 'demo-1.0.0.kepcup',
      pluginId: 'demo/tool',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      sizeBytes: 2048,
      encrypted: false,
    });
    expect(rig.removed).toEqual(['draft-1']);
    expect(rig.toast.success).toHaveBeenCalledWith(t('plugins.mine.submitted'));
    expect(rig.submitted).toHaveLength(1);
    expect(rig.submitted[0]).toMatchObject({ draftId: 'draft-1', auto: true });
    expect(rig.submitted[0]?.plugin.id).toBe('demo/tool');
    expect(rig.store.entryOf('draft-1')).toBeNull();
    expect(rig.store.deadlineOf('draft-1')).toBeNull();
    expect(rig.pending()).toEqual([]);
  });

  it('submits version drafts through submitPluginVersion with the target plugin', async () => {
    const rig = makeRig({
      drafts: [
        makeDraft({
          kind: 'version',
          targetPluginId: 'demo/tool',
          minVersionExclusive: '1.0.0',
          precheck: {
            fileName: 'demo-1.1.0.kepcup',
            sizeBytes: 4096,
            sha256: 'b'.repeat(64),
            pluginId: 'demo/tool',
            version: '1.1.0',
            name: 'Demo Tool',
            description: '',
            author: null,
          },
        }),
      ],
    });
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.submitPlugin).not.toHaveBeenCalled();
    expect(rig.apiFns.submitPluginVersion).toHaveBeenCalledTimes(1);
    expect(rig.apiFns.submitPluginVersion).toHaveBeenCalledWith({
      pluginId: 'demo/tool',
      version: '1.1.0',
      filePath: '/tmp/demo-1.0.0.kepcup',
      fileName: 'demo-1.1.0.kepcup',
      sha256: 'b'.repeat(64),
      sizeBytes: 4096,
      encrypted: false,
    });
  });

  it('arms each draft independently without a mounted page, ignoring duplicate events', async () => {
    const second = makeDraft({
      id: 'draft-b',
      updatedAt: 2000,
      precheck: {
        fileName: 'demo-1.0.0.kepcup',
        sizeBytes: 2048,
        sha256: 'c'.repeat(64),
        pluginId: 'demo/other',
        version: '1.0.0',
        name: 'Other',
        description: '',
        author: null,
      },
    });
    const rig = makeRig({ drafts: [second] });
    await rig.store.start();
    expect(rig.pending()).toHaveLength(1);
    const entryB = rig.pending()[0]!;

    // 页面没挂载（没有组件订阅）也照样计时：另一条草稿通过后各自一个定时器。
    const first = makeDraft({ id: 'draft-a', updatedAt: 3000 });
    rig.emit({ id: 'draft-a', draft: first });
    expect(rig.pending()).toHaveLength(2);
    expect(rig.store.deadlineOf('draft-a')).toBe(rig.now + AUTO_SUBMIT_DELAY_MS);

    // 同一版本的重复事件不会重置计时 / 重复排定时器。
    rig.emit({ id: 'draft-a', draft: first });
    expect(rig.pending()).toHaveLength(2);

    // 只让 draft-a 的定时器到点：只提交它，draft-b 仍在计时。
    const entryA = rig.pending()[1]!;
    await rig.fireEntry(entryA);
    expect(rig.removed).toEqual(['draft-a']);
    expect(rig.submitted).toHaveLength(1);
    expect(rig.submitted[0]?.draftId).toBe('draft-a');
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.pending()).toEqual([entryB]);
    expect(rig.store.deadlineOf('draft-b')).not.toBeNull();

    await rig.fireEntry(entryB);
    expect(rig.removed).toEqual(['draft-a', 'draft-b']);
    expect(rig.submitted).toHaveLength(2);
    expect(rig.store.deadlineOf('draft-b')).toBeNull();
  });

  it('re-arms passed drafts found at startup (app restart) with a fresh 5 second countdown', async () => {
    const rig = makeRig({ drafts: [makeDraft({ id: 'draft-old', updatedAt: 123 })] });
    expect(rig.pending()).toEqual([]);
    await rig.store.start();
    expect(rig.store.entryOf('draft-old')).toMatchObject({
      phase: 'counting',
      deadline: rig.now + AUTO_SUBMIT_DELAY_MS,
    });
    // start() 幂等：重复调用不会多排定时器。
    await rig.store.start();
    expect(rig.pending()).toHaveLength(1);

    await rig.firePending();
    expect(rig.removed).toEqual(['draft-old']);
    expect(rig.submitted[0]?.auto).toBe(true);
  });

  it('does not arm drafts that are still prechecking or failed at startup', async () => {
    const rig = makeRig({
      drafts: [
        makeDraft({ id: 'draft-pre', status: 'prechecking', precheck: null }),
        makeDraft({ id: 'draft-fail', status: 'failed', precheck: null, error: 'bad' }),
      ],
    });
    await rig.store.start();
    expect(rig.pending()).toEqual([]);
    expect(rig.store.entryOf('draft-pre')).toBeNull();
    expect(rig.store.entryOf('draft-fail')).toBeNull();
  });

  it('cancels the timer when a draft regresses, is deleted, or passes again after a new precheck', async () => {
    const rig = makeRig({ drafts: [] });
    await rig.store.start();
    rig.emit({ id: 'draft-1', draft: makeDraft() });
    expect(rig.pending()).toHaveLength(1);

    // 状态回退（重新选择文件 → prechecking）：取消计时。
    rig.emit({ id: 'draft-1', draft: makeDraft({ status: 'prechecking', precheck: null }) });
    expect(rig.pending()).toEqual([]);
    expect(rig.store.deadlineOf('draft-1')).toBeNull();

    // 再次通过（新的 updatedAt）：重新计时。
    rig.emit({ id: 'draft-1', draft: makeDraft({ updatedAt: 5000 }) });
    expect(rig.pending()).toHaveLength(1);
    expect(rig.store.entryOf('draft-1')?.phase).toBe('counting');

    // 条目被删除：取消计时并清理状态。
    rig.emit({ id: 'draft-1', draft: null });
    expect(rig.pending()).toEqual([]);
    expect(rig.store.entryOf('draft-1')).toBeNull();
  });

  it('ignores malformed draft events', async () => {
    const rig = makeRig({ drafts: [] });
    await rig.store.start();
    rig.emit({ id: '' });
    rig.emit(null);
    rig.emit({ id: 'draft-1', draft: { id: 'draft-1', status: 'passed' } });
    expect(rig.pending()).toEqual([]);
    expect(rig.store.entryOf('draft-1')).toBeNull();
  });

  it('does not submit when signed out, toasts login once and retries 5 seconds after retryBlocked', async () => {
    const rig = makeRig({ auth: 'signed-out' });
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.submitPlugin).not.toHaveBeenCalled();
    expect(rig.removed).toEqual([]);
    expect(rig.store.entryOf('draft-1')?.phase).toBe('needs-auth');
    expect(rig.toast.warning).toHaveBeenCalledTimes(1);
    expect(rig.toast.warning).toHaveBeenCalledWith(t('plugins.mine.loginToSubmit'));
    expect(rig.pending()).toEqual([]);

    // 重复的 passed 事件不会绕过登录检查重新计时 / 重复提示。
    rig.emit({ id: 'draft-1', draft: makeDraft() });
    expect(rig.pending()).toEqual([]);
    expect(rig.store.entryOf('draft-1')?.phase).toBe('needs-auth');
    expect(rig.toast.warning).toHaveBeenCalledTimes(1);

    // 登录完成：重新计 5 秒再试。
    rig.setAuth('ready');
    rig.store.retryBlocked();
    expect(rig.store.entryOf('draft-1')).toMatchObject({
      phase: 'counting',
      deadline: rig.now + AUTO_SUBMIT_DELAY_MS,
    });
    expect(rig.pending()).toHaveLength(1);
    await rig.firePending();
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.removed).toEqual(['draft-1']);
  });

  it('does not submit when the Connect plugin API is unavailable and retries after it becomes available', async () => {
    const rig = makeRig({ apiAvailable: false });
    await rig.store.start();
    await rig.firePending();

    expect(rig.store.entryOf('draft-1')?.phase).toBe('unavailable');
    expect(rig.toast.warning).not.toHaveBeenCalled();
    expect(rig.apiFns.submitPlugin).not.toHaveBeenCalled();
    expect(rig.pending()).toEqual([]);

    rig.setApiAvailable(true);
    rig.store.retryBlocked();
    expect(rig.pending()).toHaveLength(1);
    await rig.firePending();
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
  });

  it('stops auto-submit when the plugin id already exists on the server', async () => {
    const rig = makeRig({ remoteIds: ['demo/tool'] });
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.submitPlugin).not.toHaveBeenCalled();
    expect(rig.removed).toEqual([]);
    expect(rig.store.entryOf('draft-1')).toMatchObject({
      phase: 'failed',
      error: t('plugins.mine.pluginIdExists'),
    });
    expect(rig.toast.error).toHaveBeenCalledWith(t('plugins.mine.pluginIdExists'));
    expect(rig.pending()).toEqual([]);

    // 失败后不自动重试（重复事件 / retryBlocked 都不再计时）。
    rig.emit({ id: 'draft-1', draft: makeDraft() });
    rig.store.retryBlocked();
    expect(rig.pending()).toEqual([]);
    expect(rig.apiFns.submitPlugin).not.toHaveBeenCalled();
  });

  it('checks the plugin id against the mounted page snapshot when a provider is registered', async () => {
    const rig = makeRig({ remoteIds: null });
    let snapshot: string[] | null = ['demo/tool'];
    rig.store.setRemotePluginIdsProvider(() => snapshot);
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.listMyPlugins).not.toHaveBeenCalled();
    expect(rig.store.entryOf('draft-1')?.phase).toBe('failed');
    expect(rig.apiFns.submitPlugin).not.toHaveBeenCalled();

    // 换成不冲突的快照（新副本）：手动重试可成功提交。
    snapshot = ['other/plugin'];
    rig.store.setRemotePluginIdsProvider(() => snapshot);
    const outcome = await rig.store.submitNow('draft-1');
    expect(outcome.ok).toBe(true);
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
  });

  it('does not auto-retry when submission fails and keeps the manual retry path working', async () => {
    const rig = makeRig();
    rig.setSubmitError(new Error('network down'));
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.removed).toEqual([]);
    const failed = rig.store.entryOf('draft-1');
    expect(failed?.phase).toBe('failed');
    expect(failed?.error).toContain('network down');
    expect(rig.toast.error).toHaveBeenCalledTimes(1);
    expect(rig.pending()).toEqual([]);

    // 不自动重试。
    rig.emit({ id: 'draft-1', draft: makeDraft() });
    rig.store.retryBlocked();
    await flush();
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.pending()).toEqual([]);

    // 手动提交仍可重试并成功。
    rig.setSubmitError(null);
    const outcome = await rig.store.submitNow('draft-1');
    expect(outcome.ok).toBe(true);
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(2);
    expect(rig.removed).toEqual(['draft-1']);
    expect(rig.store.entryOf('draft-1')).toBeNull();
    expect(rig.submitted.at(-1)?.auto).toBe(false);
  });

  it('only sends one request when the manual submit and the countdown overlap', async () => {
    const rig = makeRig();
    await rig.store.start();
    rig.holdSubmit();

    // 手动点击「立即提交」：取消定时器，走同一路径。
    const manual = rig.store.submitNow('draft-1');
    await flush(2);
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.pending()).toEqual([]);

    // 提交在途时再次手动点击 / 定时器到点：共享同一个在途请求，不重复发送。
    const again = rig.store.submitNow('draft-1');
    expect(rig.store.isSubmitting('draft-1')).toBe(true);
    rig.emit({ id: 'draft-1', draft: makeDraft() });
    expect(rig.pending()).toEqual([]);

    rig.releaseSubmit();
    const [first, second] = await Promise.all([manual, again]);
    expect(second).toEqual(first);
    expect(first.ok).toBe(true);
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.removed).toEqual(['draft-1']);
    expect(rig.submitted[0]?.auto).toBe(false);
  });

  it('uses the open dialog form values (encryption / README) for the auto submit', async () => {
    const rig = makeRig();
    const override: AutoSubmitFormOverride = {
      draftId: 'draft-1',
      encrypted: true,
      password: 'secret-pass',
      passwordConfirm: 'secret-pass',
      readmeMarkdown: '![x](https://img.example/a.png)',
      releaseNotes: 'notes',
    };
    rig.store.setFormOverride(override);
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.transferReadmeMedia).toHaveBeenCalledWith({
      markdown: '![x](https://img.example/a.png)',
    });
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledWith(
      expect.objectContaining({
        encrypted: true,
        password: 'secret-pass',
        readmeMarkdown: '![x](kepcup-media://done)',
      }),
    );
    expect(rig.store.isTransferringMedia('draft-1')).toBe(false);
  });

  it('uses release notes from the dialog form for version submissions', async () => {
    const rig = makeRig({
      drafts: [
        makeDraft({
          kind: 'version',
          targetPluginId: 'demo/tool',
          precheck: {
            fileName: 'demo-1.1.0.kepcup',
            sizeBytes: 4096,
            sha256: 'b'.repeat(64),
            pluginId: 'demo/tool',
            version: '1.1.0',
            name: 'Demo Tool',
            description: '',
            author: null,
          },
        }),
      ],
    });
    rig.store.setFormOverride({
      draftId: 'draft-1',
      encrypted: false,
      password: '',
      passwordConfirm: '',
      readmeMarkdown: '',
      releaseNotes: 'fixed stuff',
    });
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.submitPluginVersion).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'demo/tool', releaseNotes: 'fixed stuff' }),
    );
  });

  it('ignores a form override that belongs to another draft', async () => {
    const rig = makeRig();
    rig.store.setFormOverride({
      draftId: 'draft-other',
      encrypted: true,
      password: 'secret-pass',
      passwordConfirm: 'secret-pass',
      readmeMarkdown: 'readme',
      releaseNotes: 'notes',
    });
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.submitPlugin).toHaveBeenCalledWith(
      expect.not.objectContaining({ encrypted: true }),
    );
    expect(rig.apiFns.transferReadmeMedia).not.toHaveBeenCalled();
  });

  it('blocks on dialog form validation failure, warns once and recovers when the form becomes valid', async () => {
    const rig = makeRig();
    rig.store.setFormOverride({
      draftId: 'draft-1',
      encrypted: true,
      password: 'short',
      passwordConfirm: 'short',
      readmeMarkdown: '',
      releaseNotes: '',
    });
    await rig.store.start();
    await rig.firePending();

    expect(rig.apiFns.submitPlugin).not.toHaveBeenCalled();
    expect(rig.removed).toEqual([]);
    expect(rig.store.entryOf('draft-1')).toMatchObject({
      phase: 'needs-form',
      error: t('plugins.mine.passwordInvalid'),
    });
    expect(rig.pending()).toEqual([]);
    expect(rig.toast.warning).toHaveBeenCalledWith(t('plugins.mine.passwordInvalid'));
    expect(rig.toast.error).not.toHaveBeenCalled();

    // 仍不合规的表单改动不会反复计时 / 反复提示。
    rig.store.setFormOverride({
      draftId: 'draft-1',
      encrypted: true,
      password: 'bad',
      passwordConfirm: 'bad',
      readmeMarkdown: '',
      releaseNotes: '',
    });
    expect(rig.pending()).toEqual([]);
    expect(rig.toast.warning).toHaveBeenCalledTimes(1);

    // 改成合规口令：重新计 5 秒并用表单值提交。
    rig.store.setFormOverride({
      draftId: 'draft-1',
      encrypted: true,
      password: 'longenough',
      passwordConfirm: 'longenough',
      readmeMarkdown: '',
      releaseNotes: '',
    });
    expect(rig.pending()).toHaveLength(1);
    await rig.firePending();
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ encrypted: true, password: 'longenough' }),
    );
    expect(rig.removed).toEqual(['draft-1']);
  });

  it('recovers a validation-blocked draft when the form override is cleared (defaults to unencrypted)', async () => {
    const rig = makeRig();
    rig.store.setFormOverride({
      draftId: 'draft-1',
      encrypted: true,
      password: 'short',
      passwordConfirm: 'short',
      readmeMarkdown: '',
      releaseNotes: '',
    });
    await rig.store.start();
    await rig.firePending();
    expect(rig.pending()).toEqual([]);

    // 关闭弹框 / 清除表单覆盖：按默认不加密重新计 5 秒，不再永久卡在待投稿。
    rig.store.setFormOverride(null);
    expect(rig.pending()).toHaveLength(1);
    await rig.firePending();
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledWith(
      expect.not.objectContaining({ encrypted: true }),
    );
    expect(rig.removed).toEqual(['draft-1']);
  });

  it('shares one submission path between manual submitNow and the countdown', async () => {
    const rig = makeRig();
    await rig.store.start();
    const outcome = await rig.store.submitNow('draft-1', {
      draftId: 'draft-1',
      encrypted: false,
      password: '',
      passwordConfirm: '',
      readmeMarkdown: '',
      releaseNotes: '',
    });
    expect(outcome.ok).toBe(true);
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.removed).toEqual(['draft-1']);
    expect(rig.toast.success).toHaveBeenCalledWith(t('plugins.mine.submitted'));
    expect(rig.pending()).toEqual([]);
    expect(rig.store.entryOf('draft-1')).toBeNull();
  });

  it('does not toast success on manual failure but still surfaces the error', async () => {
    const rig = makeRig();
    rig.setSubmitError(new Error('rejected by server'));
    await rig.store.start();
    const outcome = await rig.store.submitNow('draft-1');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('failed');
      expect(outcome.error).toContain('rejected by server');
    }
    expect(rig.toast.success).not.toHaveBeenCalled();
    expect(rig.toast.error).not.toHaveBeenCalled();
    expect(rig.store.entryOf('draft-1')?.phase).toBe('failed');
    expect(rig.removed).toEqual([]);
  });

  it('does not auto-submit historical passed drafts on the first run after an upgrade', async () => {
    const rig = makeRig({
      drafts: [makeDraft({ id: 'legacy', updatedAt: 123 })],
      persisted: null,
    });
    await rig.store.start();
    // 升级前就存在的 passed 草稿：不自动计时，留给用户手动点。
    expect(rig.pending()).toEqual([]);
    expect(rig.store.entryOf('legacy')).toBeNull();
    expect(JSON.parse(rig.persistedValue ?? '{}')).toMatchObject({
      version: 1,
      initialized: true,
      legacy: { legacy: 123 },
    });

    // 重启后仍不会自动提交历史草稿。
    const restarted = makeRig({
      drafts: [makeDraft({ id: 'legacy', updatedAt: 123 })],
      persisted: rig.persistedValue,
    });
    await restarted.store.start();
    expect(restarted.pending()).toEqual([]);

    // 手动提交仍可用。
    const outcome = await restarted.store.submitNow('legacy');
    expect(outcome.ok).toBe(true);
    expect(restarted.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
  });

  it('arms drafts that pass after the first run and clears a legacy mark when the draft is re-prechecked', async () => {
    const rig = makeRig({
      drafts: [makeDraft({ id: 'legacy', updatedAt: 123 })],
      persisted: null,
    });
    await rig.store.start();
    expect(rig.pending()).toEqual([]);

    // 首次运行之后新通过预审的草稿正常进入 5 秒倒计时。
    rig.emit({ id: 'fresh', draft: makeDraft({ id: 'fresh', updatedAt: 500 }) });
    expect(rig.pending()).toHaveLength(1);

    // 历史草稿重新选择文件 / 重新预审通过（updatedAt 变化）：legacy 标记失效，重新计时。
    rig.emit({ id: 'legacy', draft: makeDraft({ id: 'legacy', updatedAt: 900 }) });
    expect(rig.pending()).toHaveLength(2);
    expect(JSON.parse(rig.persistedValue ?? '{}').legacy).not.toHaveProperty('legacy');
  });

  it('persists deterministic failures and does not auto-retry them after a restart', async () => {
    const rig = makeRig();
    rig.setSubmitError(new Error('rejected by server'));
    await rig.store.start();
    await rig.firePending();
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(rig.store.entryOf('draft-1')?.phase).toBe('failed');
    expect(JSON.parse(rig.persistedValue ?? '{}').blocked['draft-1']).toMatchObject({
      updatedAt: 2000,
    });

    // 模拟重启：新实例带同一份持久化状态，不再自动重试。
    const restarted = makeRig({
      drafts: [...rig.drafts.values()],
      persisted: rig.persistedValue,
    });
    await restarted.store.start();
    expect(restarted.pending()).toEqual([]);
    expect(restarted.apiFns.submitPlugin).not.toHaveBeenCalled();
    expect(restarted.store.entryOf('draft-1')).toMatchObject({ phase: 'failed' });
    expect(restarted.store.entryOf('draft-1')?.error).toContain('rejected by server');
    restarted.emit({ id: 'draft-1', draft: makeDraft() });
    expect(restarted.pending()).toEqual([]);

    // 重新选择文件 / 重新预审通过（updatedAt 变化）后清除失败标记，重新进入倒计时。
    restarted.emit({ id: 'draft-1', draft: makeDraft({ updatedAt: 7000 }) });
    expect(restarted.pending()).toHaveLength(1);
    await restarted.firePending();
    expect(restarted.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
    expect(restarted.removed).toEqual(['draft-1']);
  });

  it('persists validation and plugin-id conflict failures across restarts too', async () => {
    const conflict = makeRig({ remoteIds: ['demo/tool'] });
    await conflict.store.start();
    await conflict.firePending();
    expect(conflict.store.entryOf('draft-1')?.phase).toBe('failed');
    const restarted = makeRig({
      drafts: [...conflict.drafts.values()],
      persisted: conflict.persistedValue,
      remoteIds: ['demo/tool'],
    });
    await restarted.store.start();
    expect(restarted.pending()).toEqual([]);
    expect(restarted.store.entryOf('draft-1')?.error).toBe(t('plugins.mine.pluginIdExists'));

    const validation = makeRig();
    validation.store.setFormOverride({
      draftId: 'draft-1',
      encrypted: true,
      password: 'short',
      passwordConfirm: 'short',
      readmeMarkdown: '',
      releaseNotes: '',
    });
    await validation.store.start();
    await validation.firePending();
    const afterRestart = makeRig({
      drafts: [...validation.drafts.values()],
      persisted: validation.persistedValue,
    });
    await afterRestart.store.start();
    expect(afterRestart.pending()).toEqual([]);
    expect(afterRestart.store.entryOf('draft-1')?.error).toBe(t('plugins.mine.passwordInvalid'));
  });

  it('rescans passed drafts on retryBlocked when the startup draft list failed', async () => {
    const rig = makeRig({ listDraftsFails: true });
    await rig.store.start();
    expect(rig.pending()).toEqual([]);

    rig.setListDraftsFails(false);
    rig.store.retryBlocked();
    await flush();
    expect(rig.pending()).toHaveLength(1);
    await rig.firePending();
    expect(rig.apiFns.submitPlugin).toHaveBeenCalledTimes(1);
  });

  it('cancels timers and unsubscribes events on dispose', async () => {
    const rig = makeRig();
    await rig.store.start();
    expect(rig.pending()).toHaveLength(1);
    rig.store.dispose();
    expect(rig.pending()).toEqual([]);
    expect(rig.store.entryOf('draft-1')).toBeNull();
    rig.emit({ id: 'draft-2', draft: makeDraft({ id: 'draft-2' }) });
    expect(rig.pending()).toEqual([]);
  });
});
