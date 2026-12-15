import type { GitChangedFile, GitFileStatus } from '@kepcup/shared';
import type { MessageKey } from '$lib/i18n';

/**
 * Pure presentation helpers for the Bot detail Git tab (VS Code-like source
 * control): path split, status badge letter/colour/label, and grouping into
 * merge changes / staged changes / working-tree changes.
 */

export interface GitPathParts {
  name: string;
  dir: string;
}

export function splitGitPath(rawPath: string): GitPathParts {
  const normalized = rawPath.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return { name: normalized, dir: '' };
  return {
    name: normalized.slice(slash + 1) || normalized,
    dir: normalized.slice(0, slash),
  };
}

export interface GitStatusBadge {
  letter: string;
  className: string;
  labelKey: MessageKey;
}

export function gitStatusBadge(status: GitFileStatus): GitStatusBadge {
  switch (status) {
    case 'added':
      return {
        letter: 'A',
        className: 'text-emerald-600 dark:text-emerald-400',
        labelKey: 'gitTab.status.added',
      };
    case 'deleted':
      return {
        letter: 'D',
        className: 'text-red-600 dark:text-red-400',
        labelKey: 'gitTab.status.deleted',
      };
    case 'renamed':
      return {
        letter: 'R',
        className: 'text-sky-600 dark:text-sky-400',
        labelKey: 'gitTab.status.renamed',
      };
    case 'copied':
      return {
        letter: 'C',
        className: 'text-sky-600 dark:text-sky-400',
        labelKey: 'gitTab.status.copied',
      };
    case 'untracked':
      return {
        letter: 'U',
        className: 'text-emerald-600 dark:text-emerald-400',
        labelKey: 'gitTab.status.untracked',
      };
    case 'conflicted':
      return {
        letter: '!',
        className: 'text-red-600 dark:text-red-400',
        labelKey: 'gitTab.status.conflicted',
      };
    default:
      return {
        letter: 'M',
        className: 'text-amber-600 dark:text-amber-400',
        labelKey: 'gitTab.status.modified',
      };
  }
}

export interface GitChangeGroups {
  conflicts: GitChangedFile[];
  staged: GitChangedFile[];
  changes: GitChangedFile[];
}

export function groupGitChanges(files: readonly GitChangedFile[]): GitChangeGroups {
  const conflicts: GitChangedFile[] = [];
  const staged: GitChangedFile[] = [];
  const changes: GitChangedFile[] = [];
  for (const file of files) {
    if (file.status === 'conflicted') conflicts.push(file);
    else if (file.staged) staged.push(file);
    else changes.push(file);
  }
  const byPath = (left: GitChangedFile, right: GitChangedFile): number =>
    left.path.localeCompare(right.path);
  conflicts.sort(byPath);
  staged.sort(byPath);
  changes.sort(byPath);
  return { conflicts, staged, changes };
}

/** Unique changed paths (a path staged and modified again counts once). */
export function uniqueChangedCount(files: readonly GitChangedFile[]): number {
  return new Set(files.map((file) => file.path)).size;
}

export function gitDiffScopeLabelKey(file: Pick<GitChangedFile, 'status' | 'staged'>): MessageKey {
  if (file.status === 'conflicted') return 'gitTab.conflictedLabel';
  return file.staged ? 'gitTab.stagedLabel' : 'gitTab.unstagedLabel';
}
