import type { GitChangedFile, GitFileStatus, GitRemote, GitStatusResult } from '@kepcup/shared';
import type { MessageKey } from '$lib/i18n';

/**
 * Pure presentation helpers for the Bot detail Git tab (VS Code source control
 * look): path split, status badge letter/semantic colour/label, grouping into
 * merge changes / staged changes / working-tree changes, file icon kind and
 * the commit-input target label.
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
  /** Tailwind arbitrary utility pointing at a --git-status-* semantic token. */
  className: string;
  labelKey: MessageKey;
}

export function gitStatusBadge(status: GitFileStatus): GitStatusBadge {
  switch (status) {
    case 'added':
      return {
        letter: 'A',
        className: 'text-[var(--git-status-added)]',
        labelKey: 'gitTab.status.added',
      };
    case 'deleted':
      return {
        letter: 'D',
        className: 'text-[var(--git-status-deleted)]',
        labelKey: 'gitTab.status.deleted',
      };
    case 'renamed':
      return {
        letter: 'R',
        className: 'text-[var(--git-status-renamed)]',
        labelKey: 'gitTab.status.renamed',
      };
    case 'copied':
      return {
        letter: 'C',
        className: 'text-[var(--git-status-renamed)]',
        labelKey: 'gitTab.status.copied',
      };
    case 'typeChanged':
      return {
        letter: 'T',
        className: 'text-[var(--git-status-modified)]',
        labelKey: 'gitTab.status.typeChanged',
      };
    case 'untracked':
      return {
        letter: 'U',
        className: 'text-[var(--git-status-untracked)]',
        labelKey: 'gitTab.status.untracked',
      };
    case 'conflicted':
      return {
        letter: '!',
        className: 'text-[var(--git-status-conflict)]',
        labelKey: 'gitTab.status.conflicted',
      };
    default:
      return {
        letter: 'M',
        className: 'text-[var(--git-status-modified)]',
        labelKey: 'gitTab.status.modified',
      };
  }
}

export type GitGroupKey = 'conflicts' | 'staged' | 'changes';

export interface GitChangeGroups {
  conflicts: GitChangedFile[];
  staged: GitChangedFile[];
  changes: GitChangedFile[];
}

export type GitSortBy = 'name' | 'path' | 'status';
export type GitViewMode = 'list' | 'tree';

/** Commit commands in VS Code's `git.commit` submenu (SCM title `...` menu). */
export type GitMenuCommitMode =
  | 'commit'
  | 'commitStaged'
  | 'commitAll'
  | 'commitAmend'
  | 'commitStagedAmend'
  | 'commitAllAmend'
  | 'commitSigned'
  | 'commitStagedSigned'
  | 'commitAllSigned';

function gitBaseName(rawPath: string): string {
  return splitGitPath(rawPath).name;
}

function gitFileComparator(
  sortBy: GitSortBy,
): (left: GitChangedFile, right: GitChangedFile) => number {
  if (sortBy === 'name') {
    return (left, right) =>
      gitBaseName(left.path).localeCompare(gitBaseName(right.path), undefined, {
        numeric: true,
        sensitivity: 'base',
      }) || left.path.localeCompare(right.path);
  }
  if (sortBy === 'status') {
    return (left, right) =>
      gitStatusBadge(left.status).letter.localeCompare(gitStatusBadge(right.status).letter) ||
      left.path.localeCompare(right.path);
  }
  return (left, right) => left.path.localeCompare(right.path);
}

export function sortGitFiles(
  files: readonly GitChangedFile[],
  sortBy: GitSortBy = 'path',
): GitChangedFile[] {
  return [...files].sort(gitFileComparator(sortBy));
}

export function groupGitChanges(
  files: readonly GitChangedFile[],
  sortBy: GitSortBy = 'path',
): GitChangeGroups {
  const conflicts: GitChangedFile[] = [];
  const staged: GitChangedFile[] = [];
  const changes: GitChangedFile[] = [];
  for (const file of files) {
    if (file.status === 'conflicted') conflicts.push(file);
    else if (file.staged) staged.push(file);
    else changes.push(file);
  }
  const compare = gitFileComparator(sortBy);
  conflicts.sort(compare);
  staged.sort(compare);
  changes.sort(compare);
  return { conflicts, staged, changes };
}

/** Unique changed paths (a path staged and modified again counts once). */
export function uniqueChangedCount(files: readonly GitChangedFile[]): number {
  return new Set(files.map((file) => file.path)).size;
}

// --- tree view -----------------------------------------------------------------

export interface GitTreeFolderRow {
  kind: 'folder';
  /** Folder path relative to the workdir root, `/` separators. */
  path: string;
  name: string;
  depth: number;
  /** Number of changed files nested under this folder. */
  count: number;
}

export interface GitTreeFileRow {
  kind: 'file';
  entry: GitChangedFile;
  depth: number;
}

export type GitTreeRow = GitTreeFolderRow | GitTreeFileRow;

interface GitTreeNode {
  folders: Map<string, GitTreeNode>;
  files: GitChangedFile[];
}

function countTreeFiles(node: GitTreeNode): number {
  let count = node.files.length;
  for (const child of node.folders.values()) count += countTreeFiles(child);
  return count;
}

/**
 * Flattens changed files into VS Code-like tree rows: folder rows first, then
 * files, respecting collapsed folders. A folder's collapsed state is keyed by
 * its workdir-relative path via `isCollapsed`.
 */
export function buildGitTreeRows(
  files: readonly GitChangedFile[],
  isCollapsed: (folderPath: string) => boolean,
  options: { sortBy?: GitSortBy } = {},
): GitTreeRow[] {
  const root: GitTreeNode = { folders: new Map(), files: [] };
  for (const entry of files) {
    const segments = entry.path
      .replaceAll('\\', '/')
      .split('/')
      .filter((segment) => segment.length > 0);
    if (segments.length === 0) continue;
    segments.pop();
    let node = root;
    let prefix = '';
    for (const segment of segments) {
      prefix = prefix.length > 0 ? `${prefix}/${segment}` : segment;
      let child = node.folders.get(segment);
      if (child === undefined) {
        child = { folders: new Map(), files: [] };
        node.folders.set(segment, child);
      }
      node = child;
    }
    node.files.push(entry);
  }
  const compare = gitFileComparator(options.sortBy ?? 'path');
  const byName = (left: string, right: string): number =>
    left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
  const rows: GitTreeRow[] = [];
  const walk = (node: GitTreeNode, depth: number, prefix: string): void => {
    const folderEntries = [...node.folders.entries()].sort(([left], [right]) =>
      byName(left, right),
    );
    for (const [name, child] of folderEntries) {
      const folderPath = prefix.length > 0 ? `${prefix}/${name}` : name;
      rows.push({
        kind: 'folder',
        path: folderPath,
        name,
        depth,
        count: countTreeFiles(child),
      });
      if (!isCollapsed(folderPath)) walk(child, depth + 1, folderPath);
    }
    const sortedFiles = [...node.files].sort(compare);
    for (const entry of sortedFiles) rows.push({ kind: 'file', entry, depth });
  };
  walk(root, 0, '');
  return rows;
}

// --- push planning -------------------------------------------------------------

export interface GitPushPlan {
  remote?: string;
  branch?: string;
  setUpstream: boolean;
}

export type GitPushPlanResult =
  { kind: 'push'; plan: GitPushPlan } | { kind: 'no-branch' } | { kind: 'no-remote' };

/**
 * Decides how to push the current branch: plain `git push` when an upstream
 * exists, otherwise `--set-upstream` to origin (or the first remote). Detached
 * HEAD and missing remotes are reported separately so the UI can explain why.
 */
export function planGitPush(input: {
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  remotes: readonly Pick<GitRemote, 'name'>[];
}): GitPushPlanResult {
  if (input.upstream !== null && input.upstream.length > 0) {
    return { kind: 'push', plan: { setUpstream: false } };
  }
  if (input.detached || input.branch === null || input.branch.length === 0) {
    return { kind: 'no-branch' };
  }
  const remote =
    input.remotes.find((entry) => entry.name === 'origin')?.name ?? input.remotes[0]?.name;
  if (remote === undefined) return { kind: 'no-remote' };
  return {
    kind: 'push',
    plan: { remote, branch: input.branch, setUpstream: true },
  };
}

export function gitDiffScopeLabelKey(file: Pick<GitChangedFile, 'status' | 'staged'>): MessageKey {
  if (file.status === 'conflicted') return 'gitTab.conflictedLabel';
  return file.staged ? 'gitTab.stagedLabel' : 'gitTab.unstagedLabel';
}

/**
 * VS Code placeholder target: current branch, detached short SHA (8 chars), or
 * null when there is no branch (unborn / detached without a commit).
 */
export function gitCommitTargetLabel(
  status: Pick<GitStatusResult & { isRepo: true }, 'branch' | 'detached' | 'head'>,
): string | null {
  if (status.branch !== null && status.branch.length > 0) return status.branch;
  if (status.detached && status.head !== null) return status.head.slice(0, 8);
  return null;
}

/** Graph pane geometry: compact 32px title bar + 22px commit rows. */
export const GIT_GRAPH_HEADER_HEIGHT = 32;
export const GIT_GRAPH_DEFAULT_RATIO = 0.46;
export const GIT_GRAPH_MIN_HEIGHT = 96;
export const GIT_CHANGES_MIN_HEIGHT = 128;

export interface GitGraphHeightBounds {
  min: number;
  max: number;
}

/**
 * Allowed Graph pane height for the current Git tab height. Keeps enough room
 * for the Changes view (title bar + commit box) above it; when the whole tab is
 * shorter than both minimums, lets the Graph pane shrink to the remaining space.
 */
export function gitGraphHeightBounds(containerHeight: number): GitGraphHeightBounds {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) {
    return { min: GIT_GRAPH_MIN_HEIGHT, max: Number.POSITIVE_INFINITY };
  }
  const availableMax = Math.max(
    GIT_GRAPH_HEADER_HEIGHT,
    Math.floor(containerHeight - GIT_CHANGES_MIN_HEIGHT),
  );
  const min = Math.min(GIT_GRAPH_MIN_HEIGHT, availableMax);
  return { min, max: Math.max(min, availableMax) };
}

export function clampGitGraphHeight(height: number, containerHeight: number): number {
  const { min, max } = gitGraphHeightBounds(containerHeight);
  if (!Number.isFinite(height)) return min;
  return Math.round(Math.min(max, Math.max(min, height)));
}

export function defaultGitGraphHeight(containerHeight: number): number {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) return GIT_GRAPH_MIN_HEIGHT;
  return clampGitGraphHeight(containerHeight * GIT_GRAPH_DEFAULT_RATIO, containerHeight);
}

export type GitFileIconKind =
  | 'markdown'
  | 'svelte'
  | 'code'
  | 'json'
  | 'image'
  | 'style'
  | 'shell'
  | 'config'
  | 'text'
  | 'file';

/** Small file-type icon family for the resource row (maps to lucide glyphs). */
export function gitFileIconKind(rawPath: string): GitFileIconKind {
  const normalized = rawPath.replaceAll('\\', '/');
  const base = (normalized.slice(normalized.lastIndexOf('/') + 1) || normalized).toLowerCase();
  if (base === 'readme' || base.startsWith('readme.')) return 'markdown';
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1) : '';
  switch (ext) {
    case 'md':
    case 'mdx':
    case 'markdown':
      return 'markdown';
    case 'svelte':
    case 'vue':
      return 'svelte';
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'py':
    case 'go':
    case 'rs':
    case 'java':
    case 'c':
    case 'cc':
    case 'cpp':
    case 'h':
    case 'hpp':
    case 'rb':
    case 'php':
      return 'code';
    case 'json':
    case 'jsonc':
    case 'json5':
      return 'json';
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
    case 'svg':
    case 'ico':
    case 'bmp':
      return 'image';
    case 'css':
    case 'scss':
    case 'sass':
    case 'less':
    case 'styl':
      return 'style';
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'fish':
    case 'ps1':
      return 'shell';
    case 'yml':
    case 'yaml':
    case 'toml':
    case 'ini':
    case 'conf':
    case 'cfg':
    case 'env':
    case 'lock':
      return 'config';
    case 'txt':
    case 'log':
    case 'csv':
    case 'xml':
    case 'html':
    case 'htm':
      return 'text';
    default:
      return 'file';
  }
}
