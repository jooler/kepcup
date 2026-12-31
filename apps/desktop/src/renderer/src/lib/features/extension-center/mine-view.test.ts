import { describe, expect, it } from 'vitest';
import type { MyPlugin } from '../connect-account/platform-connect-plugins';
import { readFileSync } from 'node:fs';
import {
  canEditMyPlugin,
  canSubmitVersionFor,
  canUnpublishMyPlugin,
  canWithdrawMyPlugin,
  hostingExpiresText,
  isPluginPackagePath,
  mineDialogCloseComplete,
  mineDialogInitialState,
  mineDialogOpen,
  mineDialogRequestClose,
  myPluginStatusLabelKey,
  readmeMediaReasonKey,
  shortReadmeMediaUrl,
  sortMyPlugins,
  validateMinePassword,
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

describe('mine-view actions', () => {
  it('gates withdraw / unpublish / new version by status', () => {
    expect(canWithdrawMyPlugin(plugin({ status: 'pending_review', latestVersion: null }))).toBe(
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

  it('recognizes .kepcup package paths', () => {
    expect(isPluginPackagePath('/tmp/foo.kepcup')).toBe(true);
    expect(isPluginPackagePath('/tmp/foo.zip')).toBe(false);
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
    const opened = mineDialogOpen({ kind: 'submit' });
    expect(opened.open).toBe(true);
    expect(opened.form?.kind).toBe('submit');

    const closing = mineDialogRequestClose(opened);
    expect(closing.open).toBe(false);
    expect(closing.form?.kind).toBe('submit');

    // 动画结束、且仍处于关闭态，才清空表单。
    const cleared = mineDialogCloseComplete(closing, false);
    expect(cleared.open).toBe(false);
    expect(cleared.form).toBeNull();

    // 重复回调 / 打开完成回调（true）不会误清空。
    expect(mineDialogCloseComplete(cleared, false)).toBe(cleared);
    expect(mineDialogCloseComplete(closing, true)).toBe(closing);
  });

  it('does not let a stale close completion wipe a reopened dialog', () => {
    const closing = mineDialogRequestClose(mineDialogOpen({ kind: 'submit' }));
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
