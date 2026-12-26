import type { GitFileStatus } from '@kepcup/shared';
import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * Full-screen git diff detail target (main-area view, same pattern as the task
 * run view): opened from a Git tab row (working tree / index) or from a
 * commit's expanded file list in the Graph, closed by its back button / Esc /
 * conversation switch. The previous main view is restored on close.
 */
export interface GitStatusDiffTarget {
  kind: 'status';
  source: SourceId;
  conversationId: string;
  path: string;
  originalPath: string | null;
  status: GitFileStatus;
  staged: boolean;
}

export interface GitCommitDiffTarget {
  kind: 'commit';
  source: SourceId;
  conversationId: string;
  path: string;
  originalPath: string | null;
  status: GitFileStatus;
  commit: string;
  /** First parent oid, or null for a root commit. */
  parent: string | null;
  shortHash: string;
  subject: string;
}

export type GitDiffTarget = GitStatusDiffTarget | GitCommitDiffTarget;

class GitDiffState {
  target = $state<GitDiffTarget | null>(null);
  /** Element to focus after an explicit return (same rule as the task page). */
  #focusReturn: HTMLElement | null = null;

  open(target: GitDiffTarget, trigger: HTMLElement | null = null): void {
    // 下层（对话区 / 任务页 / 委派详情）马上会被置 inert + aria-hidden：先把焦点移走。
    const active = releaseFocusBeforeHide();
    this.#focusReturn = trigger ?? active;
    this.target = target;
  }

  close(options: { restoreFocus?: boolean } = {}): void {
    if (this.target === null) return;
    this.target = null;
    const focus = options.restoreFocus === true ? this.#focusReturn : null;
    this.#focusReturn = null;
    restoreFocusAfterOverlay(focus);
  }
}

export const gitDiff = new GitDiffState();
