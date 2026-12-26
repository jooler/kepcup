import { describe, expect, it } from 'vitest';
import type { GitChangedFile } from '@kepcup/shared';
import {
  buildGitTreeRows,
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
  planGitPush,
  sortGitFiles,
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

  it('sorts files by name, path and status without mutating the input', () => {
    const files = [
      file('src/z.ts', 'modified', false),
      file('docs/a.md', 'added', false),
      file('src/b.ts', 'deleted', false),
      file('package.json', 'untracked', false),
    ];
    const byName = sortGitFiles(files, 'name');
    expect(byName.map((entry) => entry.path)).toEqual([
      'docs/a.md',
      'src/b.ts',
      'package.json',
      'src/z.ts',
    ]);
    expect(sortGitFiles(files, 'path').map((entry) => entry.path)).toEqual([
      'docs/a.md',
      'package.json',
      'src/b.ts',
      'src/z.ts',
    ]);
    // Status order follows the badge letter (A, D, M, U).
    expect(sortGitFiles(files, 'status').map((entry) => entry.status)).toEqual([
      'added',
      'deleted',
      'modified',
      'untracked',
    ]);
    expect(files[0]!.path).toBe('src/z.ts');
    expect(groupGitChanges(files, 'name').changes.map((entry) => entry.path)).toEqual([
      'docs/a.md',
      'src/b.ts',
      'package.json',
      'src/z.ts',
    ]);
  });

  it('builds tree rows with folder counts and collapsed folders', () => {
    const files = [
      file('src/lib/a.ts', 'modified', false),
      file('src/b.ts', 'modified', false),
      file('package.json', 'modified', false),
      file('docs/readme.md', 'added', false),
    ];
    const all = buildGitTreeRows(files, () => false, { sortBy: 'name' });
    expect(
      all.map((row) =>
        row.kind === 'folder'
          ? `dir:${row.depth}:${row.path}:${row.count}`
          : `file:${row.depth}:${row.entry.path}`,
      ),
    ).toEqual([
      'dir:0:docs:1',
      'file:1:docs/readme.md',
      'dir:0:src:2',
      'dir:1:src/lib:1',
      'file:2:src/lib/a.ts',
      'file:1:src/b.ts',
      'file:0:package.json',
    ]);
    const collapsed = buildGitTreeRows(files, (folderPath) => folderPath === 'src', {
      sortBy: 'name',
    });
    expect(
      collapsed.map((row) =>
        row.kind === 'folder' ? `dir:${row.path}:${row.count}` : `file:${row.entry.path}`,
      ),
    ).toEqual(['dir:docs:1', 'file:docs/readme.md', 'dir:src:2', 'file:package.json']);
    const collapsedNested = buildGitTreeRows(files, (folderPath) => folderPath === 'src/lib', {
      sortBy: 'name',
    });
    expect(
      collapsedNested.map((row) =>
        row.kind === 'folder' ? `dir:${row.path}:${row.count}` : `file:${row.entry.path}`,
      ),
    ).toEqual([
      'dir:docs:1',
      'file:docs/readme.md',
      'dir:src:2',
      'dir:src/lib:1',
      'file:src/b.ts',
      'file:package.json',
    ]);
  });

  it('plans push with upstream, set-upstream to origin, or explains why it cannot', () => {
    expect(
      planGitPush({
        branch: 'main',
        detached: false,
        upstream: 'origin/main',
        remotes: [{ name: 'origin' }],
      }),
    ).toEqual({ kind: 'push', plan: { setUpstream: false } });
    expect(
      planGitPush({
        branch: 'feature/x',
        detached: false,
        upstream: null,
        remotes: [{ name: 'upstream' }, { name: 'origin' }],
      }),
    ).toEqual({
      kind: 'push',
      plan: { remote: 'origin', branch: 'feature/x', setUpstream: true },
    });
    expect(
      planGitPush({
        branch: 'feature/x',
        detached: false,
        upstream: null,
        remotes: [{ name: 'fork' }],
      }),
    ).toEqual({
      kind: 'push',
      plan: { remote: 'fork', branch: 'feature/x', setUpstream: true },
    });
    expect(planGitPush({ branch: 'main', detached: false, upstream: null, remotes: [] })).toEqual({
      kind: 'no-remote',
    });
    expect(
      planGitPush({
        branch: null,
        detached: true,
        upstream: null,
        remotes: [{ name: 'origin' }],
      }),
    ).toEqual({ kind: 'no-branch' });
  });
});
