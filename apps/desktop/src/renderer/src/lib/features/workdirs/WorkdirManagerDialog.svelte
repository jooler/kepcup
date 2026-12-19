<script lang="ts">
  import { FolderOpen, Plus, Settings2, Star, TriangleAlert } from '@lucide/svelte';
  import type { ConversationWorkdirBinding } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';

  let {
    open = $bindable(false),
    conversationId,
    bindings,
    disabled = false,
    onAdd,
    onSettings,
  }: {
    open?: boolean;
    conversationId: string;
    bindings: ConversationWorkdirBinding[];
    disabled?: boolean;
    /** Picks a new directory and opens the pending settings dialog. */
    onAdd: () => void;
    onSettings: (binding: ConversationWorkdirBinding) => void;
  } = $props();

  let pendingRemoveId = $state<string | null>(null);
  let removeTimer: ReturnType<typeof setTimeout> | undefined;
  let busy = $state(false);

  $effect(() => {
    if (!open) {
      pendingRemoveId = null;
      clearTimeout(removeTimer);
    }
  });

  function armRemove(workdirId: string): void {
    if (pendingRemoveId !== workdirId) {
      pendingRemoveId = workdirId;
      clearTimeout(removeTimer);
      removeTimer = setTimeout(() => {
        if (pendingRemoveId === workdirId) pendingRemoveId = null;
      }, 5000);
      return;
    }
    clearTimeout(removeTimer);
    pendingRemoveId = null;
    void removeBinding(workdirId);
  }

  async function removeBinding(workdirId: string): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await workdirs.unbind(conversationId, workdirId);
    } catch {
      // workdirs.unbind already toasted the failure.
    } finally {
      busy = false;
    }
  }

  async function promote(binding: ConversationWorkdirBinding): Promise<void> {
    if (busy || disabled) return;
    busy = true;
    try {
      await workdirs.select(conversationId, binding.workdir.path, { asPrimary: true });
    } catch {
      // workdirs.select already toasted the failure.
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-w-lg" data-testid="workdir-manager-dialog">
    <Dialog.Header>
      <Dialog.Title>{t('workdirs.managerTitle')}</Dialog.Title>
      <Dialog.Description>{t('workdirs.managerDescription')}</Dialog.Description>
    </Dialog.Header>
    <div class="max-h-80 space-y-2 overflow-y-auto" data-testid="workdir-binding-list">
      {#each bindings as binding (binding.workdir.id)}
        <div
          class="flex items-center gap-2 rounded-md border border-border/60 px-2.5 py-2"
          data-testid={`workdir-binding-${binding.workdir.id}`}
        >
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 text-sm">
              {#if binding.workdir.status === 'missing'}
                <TriangleAlert class="size-3.5 shrink-0 text-amber-600" aria-hidden="true" />
              {:else}
                <FolderOpen class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              {/if}
              <span class="truncate font-medium">{binding.workdir.name}</span>
              {#if binding.isPrimary}
                <span
                  class="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary"
                  data-testid="workdir-primary-badge"
                >
                  <Star class="size-2.5" aria-hidden="true" />
                  {t('workdirs.primaryBadge')}
                </span>
              {:else}
                <span
                  class="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                >
                  {t('workdirs.additionalBadge')}
                </span>
              {/if}
            </div>
            <div class="truncate font-mono text-[11px] text-muted-foreground">
              {binding.workdir.path}
            </div>
            {#if binding.workdir.status === 'missing'}
              <div class="text-[11px] text-amber-600">{t('workdirs.missingWarning')}</div>
            {/if}
          </div>
          <div class="flex shrink-0 items-center gap-1">
            {#if !binding.isPrimary}
              <Button
                variant="outline"
                size="sm"
                class="h-7 px-2 text-xs"
                disabled={disabled || busy}
                onclick={() => void promote(binding)}
                data-testid="workdir-set-primary"
              >
                {t('workdirs.setPrimary')}
              </Button>
            {/if}
            <Button
              variant="outline"
              size="sm"
              class="h-7 px-2 text-xs"
              disabled={disabled || busy}
              onclick={() => onSettings(binding)}
              data-testid="workdir-binding-settings"
              title={t('workdirs.settingsTitle')}
            >
              <Settings2 class="size-3.5" aria-hidden="true" />
              {t('workdirs.settingsAction')}
            </Button>
            <Button
              variant={pendingRemoveId === binding.workdir.id ? 'destructive' : 'outline'}
              size="sm"
              class="h-7 px-2 text-xs"
              disabled={disabled || busy}
              onclick={() => armRemove(binding.workdir.id)}
              data-testid="workdir-binding-remove"
            >
              {pendingRemoveId === binding.workdir.id
                ? t('workdirs.removeBindingConfirm')
                : t('workdirs.removeBinding')}
            </Button>
          </div>
        </div>
      {/each}
    </div>
    <Dialog.Footer class="mt-2 flex items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        disabled={disabled || busy}
        onclick={onAdd}
        data-testid="workdir-add-other"
      >
        <Plus class="size-3.5" aria-hidden="true" />
        {bindings.length === 0 ? t('workdirs.none') : t('workdirs.addOther')}
      </Button>
      <div class="flex-1"></div>
      <Button
        variant="outline"
        size="sm"
        onclick={() => (open = false)}
        data-testid="workdir-manager-close"
      >
        {t('contacts.cancel')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
