<script lang="ts">
  import { mode } from 'mode-watcher';

  /**
   * Unified diff renderer for the git diff detail page, using the whitelisted
   * `@pierre/diffs` CodeView (same renderer as the workdir run-changes dialog).
   * Falls back to a plain `<pre>` when the patch cannot be parsed.
   */
  let { diffText }: { diffText: string } = $props();

  let hostEl = $state<HTMLDivElement | undefined>();
  let renderError = $state<string | null>(null);

  $effect(() => {
    const text = diffText;
    const host = hostEl;
    // Follow KepCup's theme toggle (mode-watcher) instead of relying only on the
    // OS color-scheme preference (CodeView's default themeType = 'system').
    const themeType = mode.current === 'dark' ? 'dark' : 'light';
    if (host === undefined) return;
    let cancelled = false;
    let dispose: (() => void) | null = null;
    renderError = null;
    void (async () => {
      try {
        const diffs = await import('@pierre/diffs');
        const patches = diffs.parsePatchFiles(text);
        const files = patches.flatMap((patch) => patch.files);
        if (cancelled) return;
        if (files.length === 0) {
          renderError = 'no files parsed from patch';
          return;
        }
        await diffs.getSharedHighlighter({
          themes: ['pierre-light', 'pierre-dark'],
          langs: [],
        });
        if (cancelled) return;
        // CodeView's setup(root) expects a plain scrollable host element (it
        // creates its own <diffs-container> items inside root). Mounting the
        // view onto a <diffs-container> custom element attaches the root's
        // shadow root, hiding CodeView's light-DOM children and leaving the
        // diff area blank.
        // @pierre/diffs is an imperative web-component library; the mount target
        // is a plain non-Svelte host div, so direct DOM work here cannot desync
        // the Svelte runtime.
        host.replaceChildren();
        const view = new diffs.CodeView({
          theme: { light: 'pierre-light', dark: 'pierre-dark' },
          themeType,
          diffStyle: 'unified',
        });
        view.setup(host);
        view.setItems(
          files.map((fileDiff, index) => ({
            id: `f${index}`,
            type: 'diff' as const,
            fileDiff,
          })),
        );
        view.render();
        dispose = () => {
          view.cleanUp();
          host.replaceChildren();
        };
        if (cancelled) {
          dispose();
          dispose = null;
        }
      } catch (error) {
        if (!cancelled) renderError = error instanceof Error ? error.message : String(error);
      }
    })();
    return () => {
      cancelled = true;
      dispose?.();
      dispose = null;
    };
  });
</script>

<div class="h-full min-h-0 overflow-auto" data-testid="git-diff-content">
  {#if renderError !== null}
    <pre class="min-h-full p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap">
      {diffText}
    </pre>
  {/if}
  <div
    bind:this={hostEl}
    class="h-full min-h-0 overflow-auto text-xs"
    class:hidden={renderError !== null}
  ></div>
</div>
