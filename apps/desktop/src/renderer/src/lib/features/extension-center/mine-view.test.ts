import { describe, expect, it, vi } from 'vitest';
import type { PluginSubmissionDraft } from '@kepcup/shared';
import type { MyPlugin } from '../connect-account/platform-connect-plugins';
import { readFileSync } from 'node:fs';
import {
  applyDraftEvent,
  canEditMyPlugin,
  canSubmitDraft,
  canSubmitDraftNow,
  canSubmitVersionFor,
  canUnpublishMyPlugin,
  canWithdrawMyPlugin,
  draftDetailActions,
  draftStatusLabelKey,
  draftTitle,
  hostingExpiresText,
  isPluginPackagePath,
  mineDialogCloseComplete,
  mineDialogInitialState,
  mineDialogOpen,
  mineDialogRequestClose,
  myPluginStatusLabelKey,
  newPluginIdTaken,
  newSubmissionStartInput,
  pickPluginPackageFile,
  readmeMediaReasonKey,
  removeDraftFromList,
  reselectDraftStartInput,
  reviewTransitionApproved,
  reviewTransitionToastKey,
  shortReadmeMediaUrl,
  sortMyPlugins,
  upsertDraft,
  validateMinePassword,
  versionSubmissionStartInput,
  withTransferredReadme,
} from './mine-view';

function plugin(overrides: Partial<MyPlugin> = {}): MyPlugin {
  return {
    id: 'io.a/b',
    ownerUserId: 'u1',
    tier: 'community',
    status: 'published',
    name: 'B',
    description: '',
    author: null,
    categories: ['skill'],
    latestVersion: '1.0.0',
    encrypted: false,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

const PRECHECK_OK = {
  fileName: 'demo.kepcup',
  sizeBytes: 2048,
  sha256: 'a'.repeat(64),
  pluginId: 'io.a/demo',
  version: '1.0.0',
  name: 'Demo',
  description: '',
  author: null,
};

function draft(overrides: Partial<PluginSubmissionDraft> = {}): PluginSubmissionDraft {
  return {
    id: 'draft-1',
    kind: 'new',
    targetPluginId: null,
    minVersionExclusive: null,
    filePath: '/tmp/demo.kepcup',
    fileName: 'demo.kepcup',
    status: 'passed',
    precheck: PRECHECK_OK,
    error: null,
    review: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('mine-view actions', () => {
  it('gates withdraw / unpublish / new version by status', () => {
    expect(canWithdrawMyPlugin(plugin({ status: 'pending_review', latestVersion: null }))).toBe(
      true,
    );
    expect(canWithdrawMyPlugin(plugin({ status: 'published', pendingVersion: '1.1.0' }))).toBe(
      true,
    );
    expect(canWithdrawMyPlugin(plugin({ status: 'published' }))).toBe(false);
    expect(canUnpublishMyPlugin(plugin({ status: 'published' }))).toBe(true);
    expect(canUnpublishMyPlugin(plugin({ status: 'unpublished' }))).toBe(false);
    expect(canSubmitVersionFor(plugin({ status: 'published', latestVersion: '1.0.0' }))).toBe(true);
    expect(canSubmitVersionFor(plugin({ status: 'unpublished', latestVersion: '1.0.0' }))).toBe(
      true,
    );
    expect(canSubmitVersionFor(plugin({ status: 'pending_review', latestVersion: null }))).toBe(
      false,
    );
    expect(
      canSubmitVersionFor(
        plugin({ status: 'published', latestVersion: '1.0.0', pendingVersion: '1.1.0' }),
      ),
    ).toBe(false);
    expect(canEditMyPlugin(plugin({ status: 'destroyed' }))).toBe(false);
  });

  it('maps status labels', () => {
    expect(myPluginStatusLabelKey('pending_review')).toBe('plugins.mine.status.pending_review');
    expect(myPluginStatusLabelKey('rejected')).toBe('plugins.mine.status.rejected');
  });

  it('sorts pending first then by updatedAt desc', () => {
    const sorted = sortMyPlugins([
      plugin({ id: 'a/b', status: 'published', updatedAt: '2026-12-01T00:00:00Z' }),
      plugin({ id: 'c/d', status: 'pending_review', updatedAt: '2026-12-02T00:00:00Z' }),
      plugin({ id: 'e/f', status: 'published', updatedAt: '2026-12-03T00:00:00Z' }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(['c/d', 'e/f', 'a/b']);
  });

  it('formats hosting expiry or returns null', () => {
    expect(
      hostingExpiresText(
        plugin({ hostingExpiresAt: '2027-01-01T00:00:00Z' }),
        'zh-CN',
        () => '2027年1月1日',
      ),
    ).toBe('2027年1月1日');
    expect(hostingExpiresText(plugin({}), 'zh-CN', () => 'x')).toBeNull();
  });

  it('validates encrypted password pairs by UTF-8 byte length', () => {
    expect(validateMinePassword(false, '', '')).toBeNull();
    expect(validateMinePassword(true, 'short', 'short')).toBe('plugins.mine.passwordInvalid');
    expect(validateMinePassword(true, 'long-enough', 'different!')).toBe(
      'plugins.mine.passwordMismatch',
    );
    expect(validateMinePassword(true, 'long-enough', 'long-enough')).toBeNull();
  });

  it('recognizes only .kepcup package paths (same rule as core precheck)', () => {
    expect(isPluginPackagePath('/tmp/foo.kepcup')).toBe(true);
    expect(isPluginPackagePath('  /tmp/foo.KEPCUP  ')).toBe(true);
    expect(isPluginPackagePath('C:\\tmp\\foo.kepcup')).toBe(true);
    expect(isPluginPackagePath('/tmp/foo.zip')).toBe(false);
    expect(isPluginPackagePath('/tmp/plugin-dir')).toBe(false);
    // 仅名为 .kepcup 的隐藏文件（没有文件名主体）不算插件包。
    expect(isPluginPackagePath('/tmp/.kepcup')).toBe(false);
    expect(isPluginPackagePath('.kepcup')).toBe(false);
    expect(isPluginPackagePath('/tmp/foo.kepcup.bak')).toBe(false);
  });

  it('picks a .kepcup file and returns null when unavailable or cancelled', async () => {
    const selectFile = vi.fn(async (_extensions: string[]) => '/tmp/demo.kepcup');
    expect(await pickPluginPackageFile(selectFile)).toBe('/tmp/demo.kepcup');
    expect(selectFile).toHaveBeenCalledWith(['kepcup']);
    expect(await pickPluginPackageFile(undefined)).toBeNull();
    expect(await pickPluginPackageFile(async () => null)).toBeNull();
  });
});

describe('local submission drafts', () => {
  it('maps draft status labels and titles', () => {
    expect(draftStatusLabelKey('prechecking')).toBe('plugins.mine.draftStatus.prechecking');
    expect(draftStatusLabelKey('passed')).toBe('plugins.mine.draftStatus.passed');
    expect(draftStatusLabelKey('failed')).toBe('plugins.mine.draftStatus.failed');
    expect(draftTitle(draft())).toBe('Demo');
    expect(draftTitle(draft({ status: 'prechecking', precheck: null }))).toBe('demo.kepcup');
  });

  it('only allows submitting a passed draft with a complete target', () => {
    expect(canSubmitDraft(draft())).toBe(true);
    expect(canSubmitDraft(draft({ status: 'prechecking', precheck: null }))).toBe(false);
    expect(canSubmitDraft(draft({ status: 'failed', precheck: null }))).toBe(false);
    expect(
      canSubmitDraft(
        draft({ kind: 'version', targetPluginId: 'io.a/b', minVersionExclusive: '1.0.0' }),
      ),
    ).toBe(true);
    expect(canSubmitDraft(draft({ kind: 'version', targetPluginId: null }))).toBe(false);
    expect(canSubmitDraftNow(draft(), 'ready')).toBe(true);
    expect(canSubmitDraftNow(draft(), 'signed-out')).toBe(false);
    expect(canSubmitDraftNow(draft(), 'loading')).toBe(false);
    expect(canSubmitDraftNow(draft(), 'unavailable')).toBe(false);
  });

  it('exposes draft detail actions per status', () => {
    expect(draftDetailActions(draft({ status: 'prechecking', precheck: null }))).toEqual({
      submit: false,
      reselect: false,
      retryPrecheck: false,
      remove: true,
    });
    expect(draftDetailActions(draft({ status: 'passed' }))).toEqual({
      submit: true,
      reselect: true,
      retryPrecheck: false,
      remove: true,
    });
    expect(draftDetailActions(draft({ status: 'failed', precheck: null }))).toEqual({
      submit: false,
      reselect: true,
      retryPrecheck: true,
      remove: true,
    });
  });

  it('flags a new-plugin draft whose plugin id already exists remotely', () => {
    const remote = [plugin({ id: 'io.a/demo' })];
    expect(newPluginIdTaken(draft(), remote)).toBe(true);
    expect(newPluginIdTaken(draft(), [plugin({ id: 'io.a/other' })])).toBe(false);
    // 版本投稿不走这个检查（目标插件本来就已存在），未预审完也不判断。
    expect(newPluginIdTaken(draft({ kind: 'version', targetPluginId: 'io.a/demo' }), remote)).toBe(
      false,
    );
    expect(newPluginIdTaken(draft({ status: 'prechecking', precheck: null }), remote)).toBe(false);
  });

  it('builds draft start inputs for new / version / reselect', () => {
    expect(newSubmissionStartInput('/tmp/a.kepcup')).toEqual({
      kind: 'new',
      path: '/tmp/a.kepcup',
    });
    expect(
      versionSubmissionStartInput(
        '/tmp/a.kepcup',
        plugin({ id: 'io.a/b', latestVersion: '1.2.0' }),
      ),
    ).toEqual({
      kind: 'version',
      path: '/tmp/a.kepcup',
      targetPluginId: 'io.a/b',
      minVersionExclusive: '1.2.0',
    });
    expect(versionSubmissionStartInput('/tmp/a.kepcup', plugin({ latestVersion: null }))).toEqual({
      kind: 'version',
      path: '/tmp/a.kepcup',
      targetPluginId: 'io.a/b',
    });
    // 重新选择文件保留条目 id / 类型 / 目标，仅替换路径。
    expect(
      reselectDraftStartInput(
        draft({
          id: 'd2',
          kind: 'version',
          targetPluginId: 'io.a/b',
          minVersionExclusive: '1.2.0',
        }),
        '/tmp/b.kepcup',
      ),
    ).toEqual({
      id: 'd2',
      kind: 'version',
      path: '/tmp/b.kepcup',
      targetPluginId: 'io.a/b',
      minVersionExclusive: '1.2.0',
    });
    expect(reselectDraftStartInput(draft({ id: 'd3' }), '/tmp/c.kepcup')).toEqual({
      id: 'd3',
      kind: 'new',
      path: '/tmp/c.kepcup',
    });
  });

  it('applies draft events: upsert keeps newest first and null removes', () => {
    const older = draft({ id: 'old', createdAt: 1000, updatedAt: 1000 });
    const newer = draft({ id: 'new', createdAt: 2000, updatedAt: 2000 });
    let list = applyDraftEvent([], { id: newer.id, draft: newer });
    expect(list.map((item) => item.id)).toEqual(['new']);
    list = applyDraftEvent(list, { id: older.id, draft: older });
    expect(list.map((item) => item.id)).toEqual(['new', 'old']);
    const updated = draft({ id: 'old', createdAt: 3000, updatedAt: 3000, status: 'failed' });
    list = upsertDraft(list, updated);
    expect(list.map((item) => item.id)).toEqual(['old', 'new']);
    expect(list[0]?.status).toBe('failed');
    list = applyDraftEvent(list, { id: 'old', draft: null });
    expect(list.map((item) => item.id)).toEqual(['new']);
    expect(removeDraftFromList(list, 'new')).toEqual([]);
  });

  it('maps review transitions to toast text keys', () => {
    expect(reviewTransitionToastKey('approved-new')).toBe('plugins.mine.reviewApproved');
    expect(reviewTransitionToastKey('rejected-new')).toBe('plugins.mine.reviewRejected');
    expect(reviewTransitionToastKey('approved-version')).toBe('plugins.mine.reviewVersionApproved');
    expect(reviewTransitionToastKey('rejected-version')).toBe('plugins.mine.reviewVersionRejected');
    expect(reviewTransitionApproved('approved-new')).toBe(true);
    expect(reviewTransitionApproved('approved-version')).toBe(true);
    expect(reviewTransitionApproved('rejected-new')).toBe(false);
    expect(reviewTransitionApproved('rejected-version')).toBe(false);
  });
});

describe('README media transfer in submission flow', () => {
  const result = (markdown: string, overrides: Record<string, unknown> = {}) => ({
    markdown,
    converted: 1,
    warnings: [],
    skippedOverLimit: 0,
    maxImages: 20,
    ...overrides,
  });

  it('submits the replaced readmeMarkdown containing kepcup-media:// refs', async () => {
    const submitted: Array<{ readmeMarkdown?: string }> = [];
    const { value, transferResult } = await withTransferredReadme(
      '![a](https://cdn.example.com/a.png)',
      async ({ markdown }) => {
        expect(markdown).toContain('https://cdn.example.com/a.png');
        return {
          markdown: '![a](kepcup-media://media_a)',
          converted: 1,
          warnings: [],
          skippedOverLimit: 0,
          maxImages: 20,
        };
      },
      async (readmeMarkdown) => {
        submitted.push({ readmeMarkdown });
        return 'ok';
      },
    );
    expect(value).toBe('ok');
    expect(submitted[0]?.readmeMarkdown).toBe('![a](kepcup-media://media_a)');
    expect(transferResult?.converted).toBe(1);
  });

  it('keeps original links and does not block the submission when images fail to transfer', async () => {
    const submitted: Array<{ readmeMarkdown?: string }> = [];
    const original = '![a](https://cdn.example.com/fail.png)![b](https://cdn.example.com/ok.png)';
    const { value, transferResult } = await withTransferredReadme(
      original,
      async () => ({
        markdown: '![a](https://cdn.example.com/fail.png)![b](kepcup-media://media_b)',
        converted: 1,
        warnings: [{ url: 'https://cdn.example.com/fail.png', reason: 'blocked-address' }],
        skippedOverLimit: 1,
        maxImages: 20,
      }),
      async (readmeMarkdown) => {
        submitted.push({ readmeMarkdown });
        return 'submitted';
      },
    );
    expect(value).toBe('submitted');
    expect(submitted[0]?.readmeMarkdown).toContain('https://cdn.example.com/fail.png');
    expect(submitted[0]?.readmeMarkdown).toContain('kepcup-media://media_b');
    expect(transferResult?.warnings[0]?.reason).toBe('blocked-address');
  });

  it('falls back to the original readmeMarkdown when the transfer call itself throws', async () => {
    const submitted: string[] = [];
    const original = '![a](https://cdn.example.com/a.png)';
    const { value, transferResult } = await withTransferredReadme(
      original,
      async () => {
        throw new Error('ipc failed');
      },
      async (readmeMarkdown) => {
        submitted.push(readmeMarkdown);
        return 'submitted';
      },
    );
    expect(value).toBe('submitted');
    expect(submitted).toEqual([original]);
    expect(transferResult).toBeNull();
  });

  it('skips the transfer for empty readme or when no transfer api exists', async () => {
    let transferCalls = 0;
    let received = '';
    await withTransferredReadme(
      '   ',
      async () => {
        transferCalls += 1;
        return result('x');
      },
      async (readmeMarkdown) => {
        received = readmeMarkdown;
      },
    );
    await withTransferredReadme('![a](https://x/a.png)', null, async (readmeMarkdown) => {
      received = readmeMarkdown;
    });
    expect(transferCalls).toBe(0);
    expect(received).toBe('![a](https://x/a.png)');
  });

  it('maps failure reasons to i18n keys and shortens long urls', () => {
    expect(readmeMediaReasonKey('blocked-address')).toBe('plugins.mine.mediaReason.blocked');
    expect(readmeMediaReasonKey('timeout')).toBe('plugins.mine.mediaReason.timeout');
    expect(readmeMediaReasonKey('too-large')).toBe('plugins.mine.mediaReason.tooLarge');
    expect(readmeMediaReasonKey('not-image')).toBe('plugins.mine.mediaReason.notImage');
    expect(readmeMediaReasonKey('upload-failed')).toBe('plugins.mine.mediaReason.uploadFailed');
    expect(readmeMediaReasonKey('http-status')).toBe('plugins.mine.mediaReason.downloadFailed');
    expect(shortReadmeMediaUrl('https://cdn.example.com/a.png')).toBe(
      'https://cdn.example.com/a.png',
    );
    expect(shortReadmeMediaUrl('x'.repeat(80), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});

describe('mine dialog close lifecycle', () => {
  // 退场动画（175ms）期间 form 必须保留，否则 DialogContent 只剩 p-4 空壳淡出。
  it('keeps form after close request and clears only on onOpenChangeComplete(false)', () => {
    const opened = mineDialogOpen({ kind: 'draft', draftId: 'd1' });
    expect(opened.open).toBe(true);
    expect(opened.form?.kind).toBe('draft');

    const closing = mineDialogRequestClose(opened);
    expect(closing.open).toBe(false);
    expect(closing.form?.kind).toBe('draft');

    // 动画结束、且仍处于关闭态，才清空表单。
    const cleared = mineDialogCloseComplete(closing, false);
    expect(cleared.open).toBe(false);
    expect(cleared.form).toBeNull();

    // 重复回调 / 打开完成回调（true）不会误清空。
    expect(mineDialogCloseComplete(cleared, false)).toBe(cleared);
    expect(mineDialogCloseComplete(closing, true)).toBe(closing);
  });

  it('does not let a stale close completion wipe a reopened dialog', () => {
    const closing = mineDialogRequestClose(mineDialogOpen({ kind: 'draft', draftId: 'd1' }));
    const reopened = mineDialogOpen({ kind: 'edit', plugin: plugin() });
    expect(closing.open).toBe(false);
    expect(mineDialogCloseComplete(reopened, false)).toBe(reopened);
    expect(reopened.open).toBe(true);
    expect(reopened.form?.kind).toBe('edit');
  });

  it('requesting close on an already closed dialog is a no-op', () => {
    const initial = mineDialogInitialState();
    expect(mineDialogRequestClose(initial)).toBe(initial);
    expect(initial).toEqual({ open: false, form: null });
  });

  it('ExtensionMine.svelte wires open separately from form and clears on onOpenChangeComplete', () => {
    const source = readFileSync(new URL('./ExtensionMine.svelte', import.meta.url), 'utf8');
    // 弹框 open 不再直接由 form 判空派生。
    expect(source).not.toContain('open={form !== null}');
    expect(source).toContain('open={dialogOpen}');
    expect(source).toContain('onOpenChangeComplete={handleOpenChangeComplete}');
    // 关闭请求不直接清 form：closeForm 只走 mineDialogRequestClose。
    const closeFn = source.slice(
      source.indexOf('function closeForm('),
      source.indexOf('function handleOpenChangeComplete('),
    );
    expect(closeFn).toContain('mineDialogRequestClose(dialog)');
    expect(closeFn).not.toContain('form = null');
    // 清理只在动画完成回调里做。
    const completeFn = source.slice(
      source.indexOf('function handleOpenChangeComplete('),
      source.indexOf('async function pickPackage('),
    );
    expect(completeFn).toContain('mineDialogCloseComplete(dialog, next)');
    expect(completeFn).toContain('resetForm()');
  });
});
