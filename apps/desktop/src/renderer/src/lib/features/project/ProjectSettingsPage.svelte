<script lang="ts">
  import type { ProjectSettingsSection } from '@kepcup/shared';
  import { chat } from '$lib/stores/chat.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import ProjectSettingsContent from './ProjectSettingsContent.svelte';

  /**
   * Project details page (D92 41 §11.3, WP7): a content-area page, not a
   * dialog. Master-detail: the left nav picks one section and only that
   * section's card is rendered. `shell.projectSettingsSection` is the single
   * source of truth (deep links, the nav and the members menu's "manage
   * members" all converge on it), and revoking access grants stays one step
   * away (a security control). 内容本体在 ProjectSettingsContent（通讯录的
   * 「项目组详情」页复用同一份）。
   */
  let { conversationId }: { conversationId: string } = $props();

  const conversation = $derived(
    chat.current?.conversation.id === conversationId ? chat.current.conversation : null,
  );
  const valid = $derived(conversation !== null && conversation.type === 'project');
  const members = $derived(
    chat.current?.conversation.id === conversationId ? (chat.current?.members ?? []) : [],
  );

  // Conversation switched away / not a project: drop the empty page and fold
  // the content area back to the chat view.
  $effect(() => {
    if (!valid) shell.projectView = 'chat';
  });

  // --- Section navigation -------------------------------------------------------

  const section = $derived(shell.projectSettingsSection);
  let scrollEl = $state<HTMLElement>();

  /** Switching cards starts at the top of the detail pane. */
  $effect(() => {
    void section;
    scrollEl?.scrollTo({ top: 0 });
  });

  function goToSection(next: ProjectSettingsSection): void {
    shell.projectSettingsSection = next;
  }
</script>

{#if !(conversation !== null && conversation.type === 'project')}
  <!-- Transitional frame while the conversation switches away: the effect
       above folds the view back to chat; render nothing here. -->
  <div class="h-full" data-testid="project-settings-page"></div>
{:else}
  <div
    class="h-full min-h-0 overflow-y-auto"
    data-testid="project-settings-page"
    bind:this={scrollEl}
  >
    <div class="mx-auto w-full max-w-4xl px-6 pt-8 pb-12">
      <ProjectSettingsContent
        {conversation}
        {members}
        {section}
        source={chat.currentSource}
        onSection={goToSection}
      />
    </div>
  </div>
{/if}
