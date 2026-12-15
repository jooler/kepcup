import type { Component } from 'svelte';

/** Hover action button descriptor rendered at the right edge of a git file row. */
export interface GitFileRowAction {
  id: string;
  label: string;
  icon: Component<{ class?: string }>;
  onActivate: () => void;
  disabled?: boolean;
  testid?: string;
  danger?: boolean;
}
