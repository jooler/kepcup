import { describe, expect, it } from 'vitest';
import type { PluginSubmissionDraft } from '@kepcup/shared';
import type { MyPlugin } from '../connect-account/platform-connect-plugins';
import {
  MINE_TABS,
  PINNED_REVIEW_GRACE_MS,
  WITHDRAWN_REJECT_REASON,
  bucketMine,
  classifyReviewTransition,
  collectReviewTransitions,
  hasPendingReview,
  isPendingReview,
  isPinnedAwaitingRemote,
  isWithdrawnSubmission,
  mineTabEmptyKey,
  mineTabLabelKey,
  nextPinnedReviewId,
  pendingReviewCount,
  pendingReviewKey,
  pluginBadgeKey,
  remoteTabOf,
  remoteTabsOf,
  sortDrafts,
} from './mine-tabs';

function plugin(overrides: Partial<MyPlugin> = {}): MyPlugin {
  return {
    id: 'io.a/demo',
    ownerUserId: 'u1',
    tier: 'community',
    status: 'published',
    name: 'Demo',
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

function draft(overrides: Partial<PluginSubmissionDraft> = {}): PluginSubmissionDraft {
  return {
    id: 'd1',
    kind: 'new',
    targetPluginId: null,
    minVersionExclusive: null,
    filePath: '/tmp/demo.kepcup',
    fileName: 'demo.kepcup',
    status: 'prechecking',
    precheck: null,
    error: null,
    review: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('mine tabs', () => {
  it('lists the four tabs in the required order', () => {
    expect(MINE_TABS).toEqual(['listed', 'reviewing', 'drafts', 'failed']);
    expect(mineTabLabelKey('drafts')).toBe('plugins.mine.tab.drafts');
    expect(mineTabEmptyKey('failed')).toBe('plugins.mine.emptyFailed');
  });

  it('treats pending_review and pendingVersion as pending review', () => {
    expect(isPendingReview(plugin({ status: 'pending_review' }))).toBe(true);
    expect(isPendingReview(plugin({ status: 'published', pendingVersion: '1.1.0' }))).toBe(true);
    expect(isPendingReview(plugin({ status: 'published', pendingVersion: null }))).toBe(false);
    expect(isPendingReview(plugin({ status: 'rejected' }))).toBe(false);
  });

  it('routes remote plugins into tabs', () => {
    expect(remoteTabOf(plugin({ status: 'pending_review' }))).toBe('reviewing');
    // 已上架插件的新版本在审：留在「已上架」（主页签）且同时出现在「审核中」。
    expect(remoteTabOf(plugin({ status: 'published', pendingVersion: '1.1.0' }))).toBe('listed');
    expect(remoteTabsOf(plugin({ status: 'published', pendingVersion: '1.1.0' }))).toEqual([
      'listed',
      'reviewing',
    ]);
    expect(remoteTabOf(plugin({ status: 'published' }))).toBe('listed');
    expect(remoteTabOf(plugin({ status: 'unpublished' }))).toBe('listed');
    expect(remoteTabOf(plugin({ status: 'rejected' }))).toBe('failed');
    expect(remoteTabOf(plugin({ status: 'destroyed' }))).toBeNull();
    // 撤回的新投稿不是「审核未通过」：回到待投稿页签。
    const withdrawn = plugin({ status: 'rejected', rejectReason: WITHDRAWN_REJECT_REASON });
    expect(isWithdrawnSubmission(withdrawn)).toBe(true);
    expect(isWithdrawnSubmission(plugin({ status: 'rejected', rejectReason: '内容不合规' }))).toBe(
      false,
    );
    expect(remoteTabOf(withdrawn)).toBe('drafts');
    expect(remoteTabsOf(withdrawn)).toEqual(['drafts']);
  });

  it('maps badge keys: pending new version vs pending new plugin', () => {
    expect(pluginBadgeKey(plugin({ status: 'pending_review' }))).toBe('plugins.mine.tab.reviewing');
    expect(pluginBadgeKey(plugin({ status: 'published', pendingVersion: '1.1.0' }))).toBe(
      'plugins.mine.newVersionReviewing',
    );
    expect(pluginBadgeKey(plugin({ status: 'published' }))).toBe('plugins.mine.status.published');
    expect(pluginBadgeKey(plugin({ status: 'rejected' }))).toBe('plugins.mine.status.rejected');
  });

  it('buckets and sorts each tab, pinning the submitted plugin first in reviewing', () => {
    const older = '2026-12-01T00:00:00Z';
    const newer = '2026-12-02T00:00:00Z';
    const remote = [
      plugin({ id: 'io.a/unpub', status: 'unpublished', updatedAt: newer }),
      plugin({ id: 'io.a/pub-old', status: 'published', updatedAt: older }),
      plugin({ id: 'io.a/pub-new', status: 'published', updatedAt: newer }),
      plugin({
        id: 'io.a/rev-old',
        status: 'pending_review',
        updatedAt: older,
        latestVersion: null,
      }),
      plugin({
        id: 'io.a/rev-new',
        status: 'pending_review',
        updatedAt: newer,
        latestVersion: null,
      }),
      plugin({
        id: 'io.a/ver-pending',
        status: 'published',
        pendingVersion: '1.1.0',
        updatedAt: older,
      }),
      plugin({ id: 'io.a/rejected', status: 'rejected', updatedAt: older }),
      plugin({
        id: 'io.a/withdrawn',
        status: 'rejected',
        rejectReason: WITHDRAWN_REJECT_REASON,
        updatedAt: newer,
        latestVersion: null,
      }),
      plugin({ id: 'io.a/destroyed', status: 'destroyed', updatedAt: newer }),
    ];
    const drafts = [
      draft({ id: 'old', createdAt: 1000, updatedAt: 1000 }),
      draft({ id: 'new', createdAt: 2000, updatedAt: 2000 }),
    ];
    const buckets = bucketMine(remote, drafts, 'io.a/rev-old');
    // 已上架且有待审新版：同时留在「已上架」与「审核中」。
    expect(buckets.listed.map((item) => item.id)).toEqual([
      'io.a/pub-new',
      'io.a/pub-old',
      'io.a/ver-pending',
      'io.a/unpub',
    ]);
    expect(buckets.reviewing.map((item) => item.id)).toEqual([
      'io.a/rev-old',
      'io.a/rev-new',
      'io.a/ver-pending',
    ]);
    expect(buckets.failed.map((item) => item.id)).toEqual(['io.a/rejected']);
    expect(buckets.drafts.map((item) => item.id)).toEqual(['new', 'old']);
    expect(buckets.withdrawn.map((item) => item.id)).toEqual(['io.a/withdrawn']);
    // 不存在的置顶 id 不影响排序。
    const unpinned = bucketMine(remote, drafts, 'io.a/missing');
    expect(unpinned.reviewing.map((item) => item.id)).toEqual([
      'io.a/rev-new',
      'io.a/rev-old',
      'io.a/ver-pending',
    ]);
  });

  it('sorts drafts by createdAt desc with updatedAt tie-breaker', () => {
    const sorted = sortDrafts([
      draft({ id: 'a', createdAt: 1000, updatedAt: 1000 }),
      draft({ id: 'b', createdAt: 2000, updatedAt: 2000 }),
      draft({ id: 'c', createdAt: 2000, updatedAt: 3000 }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(['c', 'b', 'a']);
  });

  it('counts and keys pending review plugins', () => {
    const list = [
      plugin({ id: 'io.a/one', status: 'pending_review', pendingVersion: '1.0.0' }),
      plugin({ id: 'io.a/two', status: 'published', pendingVersion: '1.1.0' }),
      plugin({ id: 'io.a/three', status: 'published' }),
    ];
    expect(pendingReviewCount(list)).toBe(2);
    expect(hasPendingReview(list)).toBe(true);
    expect(hasPendingReview([plugin({ status: 'published' })])).toBe(false);
    expect(pendingReviewKey(list)).toBe('io.a/one@1.0.0|io.a/two@1.1.0');
    // 顺序不影响结果，待审版本变化会改变 key。
    expect(pendingReviewKey([...list].reverse())).toBe('io.a/one@1.0.0|io.a/two@1.1.0');
    expect(
      pendingReviewKey([
        plugin({ id: 'io.a/one', status: 'pending_review', pendingVersion: '1.0.1' }),
        plugin({ id: 'io.a/two', status: 'published', pendingVersion: '1.1.0' }),
      ]),
    ).toBe('io.a/one@1.0.1|io.a/two@1.1.0');
  });
});

describe('review transition classification', () => {
  it('detects new-plugin approval / rejection', () => {
    const pending = plugin({
      status: 'pending_review',
      latestVersion: null,
      pendingVersion: '1.0.0',
    });
    expect(
      classifyReviewTransition(pending, plugin({ status: 'published', latestVersion: '1.0.0' })),
    ).toBe('approved-new');
    expect(
      classifyReviewTransition(pending, plugin({ status: 'rejected', latestVersion: null })),
    ).toBe('rejected-new');
    expect(classifyReviewTransition(pending, pending)).toBeNull();
    expect(classifyReviewTransition(pending, null)).toBeNull();
  });

  it('detects new-version approval / rejection', () => {
    const pending = plugin({
      status: 'published',
      latestVersion: '1.0.0',
      pendingVersion: '1.1.0',
    });
    expect(
      classifyReviewTransition(
        pending,
        plugin({ status: 'published', latestVersion: '1.1.0', pendingVersion: null }),
      ),
    ).toBe('approved-version');
    expect(
      classifyReviewTransition(
        pending,
        plugin({ status: 'published', latestVersion: '1.0.0', pendingVersion: null }),
      ),
    ).toBe('rejected-version');
    expect(
      classifyReviewTransition(
        pending,
        plugin({ status: 'rejected', latestVersion: '1.0.0', pendingVersion: null }),
      ),
    ).toBe('rejected-version');
    expect(classifyReviewTransition(pending, pending)).toBeNull();
  });

  it('ignores plugins that were not pending before', () => {
    expect(
      classifyReviewTransition(plugin({ status: 'published' }), plugin({ status: 'published' })),
    ).toBeNull();
  });

  it('does not treat a withdrawn new submission as a rejection transition', () => {
    const pending = plugin({
      status: 'pending_review',
      latestVersion: null,
      pendingVersion: '1.0.0',
    });
    const withdrawn = plugin({
      status: 'rejected',
      latestVersion: null,
      rejectReason: WITHDRAWN_REJECT_REASON,
    });
    expect(classifyReviewTransition(pending, withdrawn)).toBeNull();
    expect(collectReviewTransitions([pending], [withdrawn])).toEqual([]);
  });

  it('collects transitions for existing plugins only', () => {
    const prev = [
      plugin({ id: 'io.a/one', status: 'pending_review', latestVersion: null }),
      plugin({ id: 'io.a/two', status: 'published', latestVersion: '1.0.0' }),
    ];
    const next = [
      plugin({
        id: 'io.a/one',
        status: 'rejected',
        latestVersion: null,
        name: 'One',
      }),
      plugin({ id: 'io.a/two', status: 'published', latestVersion: '1.0.0' }),
      plugin({ id: 'io.a/new', status: 'pending_review', latestVersion: null }),
    ];
    expect(collectReviewTransitions(prev, next)).toEqual([
      { plugin: next[0], transition: 'rejected-new' },
    ]);
    expect(collectReviewTransitions(prev, next.slice(1))).toEqual([]);
  });
});

describe('pinned review grace', () => {
  it('keeps the pinned id while the plugin is pending or briefly missing, clears after grace', () => {
    const pending = plugin({
      id: 'io.a/pin',
      status: 'pending_review',
      latestVersion: null,
      pendingVersion: '1.0.0',
    });
    const listed = plugin({ id: 'io.a/other', status: 'published' });
    expect(isPinnedAwaitingRemote('io.a/pin', [listed])).toBe(true);
    expect(isPinnedAwaitingRemote('io.a/pin', [pending])).toBe(false);
    expect(isPinnedAwaitingRemote(null, [listed])).toBe(false);

    // 列表已包含且仍在审：保留置顶。
    expect(nextPinnedReviewId('io.a/pin', 1_000, [pending], 2_000)).toBe('io.a/pin');
    // 列表已包含但已有结果：结束置顶。
    expect(
      nextPinnedReviewId(
        'io.a/pin',
        1_000,
        [plugin({ id: 'io.a/pin', status: 'published' })],
        2_000,
      ),
    ).toBeNull();
    // 列表还没读到新投稿：宽限期内保留（轮询继续），超时后清除。
    expect(nextPinnedReviewId('io.a/pin', 1_000, [listed], 1_000 + PINNED_REVIEW_GRACE_MS)).toBe(
      'io.a/pin',
    );
    expect(
      nextPinnedReviewId('io.a/pin', 1_000, [listed], 1_000 + PINNED_REVIEW_GRACE_MS + 1),
    ).toBeNull();
    expect(nextPinnedReviewId(null, 1_000, [listed], 2_000)).toBeNull();
  });
});
