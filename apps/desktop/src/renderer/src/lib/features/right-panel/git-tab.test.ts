import { describe, expect, it } from 'vitest';
import type { GitChangedFile } from '@kepcup/shared';
import {
  clampGitGraphHeight,
  defaultGitGraphHeight,
  GIT_CHANGES_MIN_HEIGHT,
  GIT_GRAPH_DEFAULT_RATIO,
  GIT_GRAPH_HEADER_HEIGHT,
  GIT_GRAPH_MIN_HEIGHT,
  gitCommitTargetLabel,
  gitDiffScopeLabelKey,
  gitFileIconKind,
  gitGraphHeightBounds,
  gitStatusBadge,
  groupGitChanges,
  splitGitPath,
  uniqueChangedCount,
} from './git-tab';

function file(
  path: string,
  status: GitChangedFile['status'],
  staged = false,
  originalPath: string | null = null,
): GitChangedFile {
  return { path, originalPath, status, staged };
}

describe('Bot detail Git tab helpers', () => {
  it('splits file name and directory on both separators', () => {
    expect(splitGitPath('src/app/main.ts')).toEqual({ name: 'main.ts', dir: 'src/app' });
    expect(splitGitPath('README.md')).toEqual({ name: 'README.md', dir: '' });
    expect(splitGitPath('src\\win.ts')).toEqual({ name: 'win.ts', dir: 'src' });
  });

  it('maps every status to its VS Code-like letter, semantic colour token and label', () => {
    expect(gitStatusBadge('modified')).toMatchObject({
      letter: 'M',
      className: 'text-[var(--git-status-modified)]',
      labelKey: 'gitTab.status.modified',
    });
    expect(gitStatusBadge('typeChanged')).toMatchObject({
      letter: 'T',
      className: 'text-[var(--git-status-modified)]',
      labelKey: 'gitTab.status.typeChanged',
    });
    expect(gitStatusBadge('added').letter).toBe('A');
    expect(gitStatusBadge('deleted')).toMatchObject({
      letter: 'D',
      className: 'text-[var(--git-status-deleted)]',
    });
    expect(gitStatusBadge('renamed').className).toContain('--git-status-renamed');
    expect(gitStatusBadge('copied').letter).toBe('C');
    expect(gitStatusBadge('untracked').className).toContain('--git-status-untracked');
    expect(gitStatusBadge('conflicted')).toMatchObject({
      letter: '!',
      className: 'text-[var(--git-status-conflict)]',
    });
  });

  it('groups conflicts / staged / working-tree changes and sorts by path', () => {
    const groups = groupGitChanges([
      file('z.ts', 'modified', false),
      file('a.ts', 'added', true),
      file('conflict.ts', 'conflicted', false),
      file('b.ts', 'modified', false),
      file('m.ts', 'renamed', true, 'old.ts'),
      file('a.ts', 'modified', false),
    ]);
    expect(groups.conflicts.map((entry) => entry.path)).toEqual(['conflict.ts']);
    expect(groups.staged.map((entry) => entry.path)).toEqual(['a.ts', 'm.ts']);
    expect(groups.changes.map((entry) => entry.path)).toEqual(['a.ts', 'b.ts', 'z.ts']);
  });

  it('counts unique changed paths and labels the diff scope', () => {
    const files = [
      file('a.ts', 'modified', true),
      file('a.ts', 'modified', false),
      file('b.ts', 'untracked', false),
    ];
    expect(uniqueChangedCount(files)).toBe(2);
    expect(gitDiffScopeLabelKey(files[0]!)).toBe('gitTab.stagedLabel');
    expect(gitDiffScopeLabelKey(files[1]!)).toBe('gitTab.unstagedLabel');
    expect(gitDiffScopeLabelKey(file('c.ts', 'conflicted', false))).toBe('gitTab.conflictedLabel');
  });

  it('builds the commit placeholder target (branch, detached short sha, null)', () => {
    expect(
      gitCommitTargetLabel({
        branch: 'v0.6.21',
        detached: false,
        head: 'a'.repeat(40),
      }),
    ).toBe('v0.6.21');
    expect(
      gitCommitTargetLabel({
        branch: null,
        detached: true,
        head: '1234567890abcdef1234567890abcdef12345678',
      }),
    ).toBe('12345678');
    expect(gitCommitTargetLabel({ branch: null, detached: false, head: null })).toBeNull();
  });

  it('clamps resized graph height while keeping room for the Changes view', () => {
    const container = 600;
    const bounds = gitGraphHeightBounds(container);
    expect(bounds).toEqual({
      min: GIT_GRAPH_MIN_HEIGHT,
      max: container - GIT_CHANGES_MIN_HEIGHT,
    });
    expect(clampGitGraphHeight(10, container)).toBe(GIT_GRAPH_MIN_HEIGHT);
    expect(clampGitGraphHeight(200.4, container)).toBe(200);
    expect(clampGitGraphHeight(10_000, container)).toBe(container - GIT_CHANGES_MIN_HEIGHT);
    expect(clampGitGraphHeight(Number.NaN, container)).toBe(GIT_GRAPH_MIN_HEIGHT);
    expect(defaultGitGraphHeight(container)).toBe(Math.round(container * GIT_GRAPH_DEFAULT_RATIO));
  });

  it('lets the graph shrink below its preferred minimum in a very short tab', () => {
    const container = GIT_CHANGES_MIN_HEIGHT + GIT_GRAPH_HEADER_HEIGHT + 20;
    const bounds = gitGraphHeightBounds(container);
    expect(bounds.max).toBe(container - GIT_CHANGES_MIN_HEIGHT);
    expect(bounds.min).toBe(bounds.max);
    expect(clampGitGraphHeight(500, container)).toBe(bounds.max);
    // Barely mounted / measured yet: keep the default ratio as a sane fallback.
    expect(defaultGitGraphHeight(0)).toBe(GIT_GRAPH_MIN_HEIGHT);
    expect(gitGraphHeightBounds(0)).toEqual({
      min: GIT_GRAPH_MIN_HEIGHT,
      max: Number.POSITIVE_INFINITY,
    });
  });

  it('maps common file extensions to icon families (README/Svelte/code/json/etc.)', () => {
    expect(gitFileIconKind('README.md')).toBe('markdown');
    expect(gitFileIconKind('docs/readme')).toBe('markdown');
    expect(gitFileIconKind('apps/BotHomeTab.svelte')).toBe('svelte');
    expect(gitFileIconKind('src/index.ts')).toBe('code');
    expect(gitFileIconKind('package.json')).toBe('json');
    expect(gitFileIconKind('assets/logo.png')).toBe('image');
    expect(gitFileIconKind('app.css')).toBe('style');
    expect(gitFileIconKind('scripts/run.sh')).toBe('shell');
    expect(gitFileIconKind('.github/workflows/ci.yml')).toBe('config');
    expect(gitFileIconKind('notes.txt')).toBe('text');
    expect(gitFileIconKind('LICENSE')).toBe('file');
  });
});
