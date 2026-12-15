import { describe, expect, it } from 'vitest';
import type { GitChangedFile } from '@kepcup/shared';
import {
  gitDiffScopeLabelKey,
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

  it('maps every status to its VS Code-like letter, colour and label', () => {
    expect(gitStatusBadge('modified').letter).toBe('M');
    expect(gitStatusBadge('added').letter).toBe('A');
    expect(gitStatusBadge('deleted').letter).toBe('D');
    expect(gitStatusBadge('renamed').letter).toBe('R');
    expect(gitStatusBadge('copied').letter).toBe('C');
    expect(gitStatusBadge('untracked').letter).toBe('U');
    expect(gitStatusBadge('conflicted').letter).toBe('!');
    expect(gitStatusBadge('modified').labelKey).toBe('gitTab.status.modified');
    expect(gitStatusBadge('added').className).toContain('emerald');
    expect(gitStatusBadge('deleted').className).toContain('red');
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
});
