<script lang="ts">
  import type { GitFileStatus } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { gitStatusBadge, splitGitPath } from './git-tab';
  import GitFileIcon from './GitFileIcon.svelte';
  import type { GitFileRowAction } from './git-row-types';

  let {
    path,
    originalPath = null,
    status,
    actions = [],
    onOpen,
    disabled = false,
    testid,
    selected = false,
    showDir = true,
    indent = 0,
    oncontextmenu = undefined,
  }: {
    path: string;
    originalPath?: string | null;
    status: GitFileStatus;
    actions?: GitFileRowAction[];
    onOpen: () => void;
    disabled?: boolean;
    testid?: string;
    selected?: boolean;
    /** Tree view shows the directory through folder rows, so file rows hide it. */
    showDir?: boolean;
    /** Extra left inset in px (tree depth). */
    indent?: number;
    oncontextmenu?: (event: MouseEvent) => void;
  } = $props();

  const parts = $derived(splitGitPath(path));
  const badge = $derived(gitStatusBadge(status));
  const statusLabel = $derived(t(badge.labelKey));
  const title = $derived(
    originalPath !== null
      ? `${originalPath} → ${path} • ${statusLabel}`
      : `${path} • ${statusLabel}`,
  );

  function activate(): void {
    if (disabled) return;
    onOpen();
  }
</script>

<div
  role="listitem"
  data-testid={testid}
  data-path={path}
  data-status={status}
  {oncontextmenu}
  class="group flex h-[22px] w-full items-center overflow-hidden pr-2 text-left text-[13px] leading-[22px] focus-within:bg-accent/70 hover:bg-accent/70 {selected
    ? 'bg-accent/70'
    : ''}"
>
  <button
    type="button"
    class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 overflow-hidden py-0 pr-1 text-left text-[13px] leading-[22px] outline-none select-none focus-visible:bg-accent/70 disabled:cursor-default disabled:opacity-50"
    style={`padding-left: ${String(8 + indent)}px;`}
    {title}
    aria-label={`${parts.name}, ${statusLabel}${parts.dir.length > 0 ? `, ${parts.dir}` : ''}`}
    {disabled}
    onclick={activate}
  >
    <GitFileIcon {path} />
    <span class="flex min-w-0 flex-1 items-baseline overflow-hidden whitespace-nowrap">
      <span class="truncate {status === 'deleted' ? 'line-through decoration-current/70' : ''}">
        {parts.name}
      </span>
      {#if showDir && parts.dir.length > 0}
        <span class="ml-1.5 truncate text-[0.9em] text-muted-foreground opacity-80"
          >{parts.dir}</span
        >
      {/if}
    </span>
  </button>

  {#if actions.length > 0}
    <span
      class="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
    >
      {#each actions as action (action.id)}
        {@const ActionIcon = action.icon}
        <button
          type="button"
          class="flex size-[18px] cursor-pointer items-center justify-center rounded-[3px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40 {action.danger
            ? 'hover:text-destructive'
            : ''}"
          title={action.label}
          aria-label={action.label}
          disabled={disabled || action.disabled === true}
          data-testid={action.testid}
          onclick={() => action.onActivate()}
        >
          <ActionIcon class="size-3.5" />
        </button>
      {/each}
    </span>
  {/if}

  <span
    class="flex w-4 shrink-0 items-center justify-center text-center text-[11px] font-semibold opacity-75 {badge.className}"
    aria-hidden="true"
    data-testid={testid !== undefined ? `${testid}-status` : undefined}
  >
    {badge.letter}
  </span>
</div>
