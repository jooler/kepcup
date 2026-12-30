import { describe, expect, it } from 'vitest';
import type { MyPlugin } from '../connect-account/platform-connect-plugins';
import {
  canEditMyPlugin,
  canSubmitVersionFor,
  canUnpublishMyPlugin,
  canWithdrawMyPlugin,
  hostingExpiresText,
  isPluginPackagePath,
  myPluginStatusLabelKey,
  sortMyPlugins,
  validateMinePassword,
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
