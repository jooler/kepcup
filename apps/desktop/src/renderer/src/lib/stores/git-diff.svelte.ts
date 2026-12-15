import type { GitFileStatus } from '@kepcup/shared';

/**
 * Full-screen git diff detail target (main-area view, same pattern as the task
 * run view): opened from a Git tab row, closed by its back button / Esc /
 * conversation switch. The previous main view is restored on close.
 */
export interface GitDiffTarget {
  conversationId: string;
  path: string;
  originalPath: string | null;
  status: GitFileStatus;
  staged: boolean;
}

class GitDiffState {
  target = $state<GitDiffTarget | null>(null);
  /** Element to focus after an explicit return (same rule as the task page). */
  #focusReturn: HTMLElement | null = null;

  open(target: GitDiffTarget, trigger: HTMLElement | null = null): void {
    this.#focusReturn = trigger;
    this.target = target;
  }

  close(options: { restoreFocus?: boolean } = {}): void {
    if (this.target === null) return;
    this.target = null;
    const focus = options.restoreFocus === true ? this.#focusReturn : null;
    this.#focusReturn = null;
    if (focus === null) return;
    setTimeout(() => {
      if (focus.isConnected) focus.focus({ preventScroll: true });
    }, 0);
  }
}

export const gitDiff = new GitDiffState();
