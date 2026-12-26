import { SvelteMap } from 'svelte/reactivity';
import type { GitSortBy, GitViewMode } from './git-tab';

/**
 * Per-conversation + workdir Git tab state shared across component remounts
 * (switching tabs, hiding/showing the right panel). Keeps the commit draft,
 * in-flight commit status and reload counters alive so a commit that finishes
 * after the tab was left still clears the draft and reloads status/Graph when
 * the tab is reopened.
 */
export class GitTabState {
  draft = $state('');
  committing = $state(false);
  commitError = $state<string | null>(null);
  graphReloadKey = $state(0);
  statusReloadKey = $state(0);
  /** User-dragged Graph pane height in px; null = default split ratio. */
  graphHeight = $state<number | null>(null);
  graphCollapsed = $state(false);
  /** Changes view sort order and list/tree presentation (VS Code View & Sort). */
  sortBy = $state<GitSortBy>('name');
  viewMode = $state<GitViewMode>('list');
}

const states = new SvelteMap<string, GitTabState>();

export function gitTabStateKey(conversationId: string, workdirId: string | null): string {
  return `${conversationId}:${workdirId ?? ''}`;
}

export function gitTabStateFor(key: string): GitTabState {
  const existing = states.get(key);
  if (existing !== undefined) return existing;
  const created = new GitTabState();
  states.set(key, created);
  if (states.size > 100) {
    const oldest = states.keys().next().value;
    if (oldest !== undefined && oldest !== key) states.delete(oldest);
  }
  return created;
}
