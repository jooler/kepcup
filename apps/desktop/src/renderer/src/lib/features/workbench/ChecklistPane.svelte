<script lang="ts">
  import type { ChecklistItem } from '@kepcup/shared';
  import { CHECKLIST_NOTES_MAX_CHARS, CHECKLIST_TITLE_MAX_CHARS } from '@kepcup/shared';
  import { Pencil, Search, Trash2 } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import { ageText } from './age-text';
  import { CHECKLIST_STATUSES, sortChecklist } from './checklist-model';
  import { workbench } from './workbench.svelte';

  /**
   * 待办清单（工作台左侧「待办」tab，docs/design/39-workbench.md；独立于右栏「事项」）：
   * 常驻输入框新建（回车保存）→ 筛选行（左侧：全部 / 未完成 / 已完成 `status`；右侧：搜索框 `query`）→ 列表。
   *
   * - 每行：勾选框（`checklist.setDone`）+ 标题 + Bot 来源徽标 + 编辑 / 删除按钮；点击标题展开
   *   说明与时间；编辑是行内表单（标题 + 备注，`checklist.update`）；删除要在这行里再确认一次
   *   （硬删，没有回收站）。
   * - 草稿、搜索词、筛选与宽屏左栏当前 tab 放 `workbench` store（切到对话会把工作台整棵卸载，
   *   切回来还在）；展开 / 编辑 / 删除确认是临时态，留组件里。
   * - 上限走 shared 常量（标题 / 备注），不硬编码数字。
   */
  let saving = $state(false);
  let inputEl = $state<HTMLInputElement | null>(null);
  let expandedId = $state<string | null>(null);
  let editingId = $state<string | null>(null);
  let editTitle = $state('');
  let editNotes = $state('');
  let editSaving = $state(false);
  let deleteConfirmId = $state<string | null>(null);
  let deletingId = $state<string | null>(null);
  /** 正在勾选 / 取消勾选的条目 id 集合（按 id 记录，不同行可以同时勾选）。 */
  let togglingIds = $state<string[]>([]);
  /** 根元素：行内编辑 / 删除确认出现时把焦点移进对应控件。 */
  let rootEl = $state<HTMLElement | null>(null);

  const items = $derived(sortChecklist(workbench.checklist));
  const searching = $derived(workbench.checklistQuery.trim() !== '');
  const filtered = $derived(searching || workbench.checklistStatus !== 'all');

  function isToggling(id: string): boolean {
    return togglingIds.includes(id);
  }

  // 行内编辑 / 删除确认刚出现时把焦点移进去（键盘与读屏用户不用再找）。
  $effect(() => {
    if (editingId === null) return;
    rootEl?.querySelector<HTMLInputElement>('[data-testid="checklist-edit-title"]')?.focus();
  });
  $effect(() => {
    if (deleteConfirmId === null) return;
    rootEl
      ?.querySelector<HTMLButtonElement>(
        `[data-item-id="${deleteConfirmId}"] [data-testid="checklist-delete-confirm-button"]`,
      )
      ?.focus();
  });

  async function add(): Promise<void> {
    const title = workbench.checklistDraft.trim();
    if (title.length === 0 || saving) return;
    saving = true;
    // 新建的是未完成条目：停在「已完成」筛选下会立刻被筛掉，回到「全部」。
    if (workbench.checklistStatus === 'done') workbench.setChecklistStatus('all');
    try {
      const ok = await workbench.createChecklist(title);
      if (ok) workbench.checklistDraft = '';
    } finally {
      saving = false;
      inputEl?.focus();
    }
  }

  function onAddKeydown(event: KeyboardEvent): void {
    // 输入法选词时的回车不算提交。
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void add();
  }

  function toggleExpanded(id: string): void {
    expandedId = expandedId === id ? null : id;
  }

  function botBadge(item: ChecklistItem): string | null {
    if (item.source !== 'bot') return null;
    const name =
      item.botId !== null ? contacts.bots.find((bot) => bot.id === item.botId)?.name : undefined;
    return name ?? t('workbench.checklist.byBot');
  }

  async function toggleDone(item: ChecklistItem, done: boolean): Promise<void> {
    if (isToggling(item.id)) return;
    togglingIds = [...togglingIds, item.id];
    try {
      await workbench.setChecklistDone(item.id, done);
    } finally {
      togglingIds = togglingIds.filter((id) => id !== item.id);
    }
  }

  function startEdit(item: ChecklistItem): void {
    editingId = item.id;
    editTitle = item.title;
    editNotes = item.notes;
    deleteConfirmId = null;
  }

  function cancelEdit(): void {
    editingId = null;
    editTitle = '';
    editNotes = '';
  }

  async function saveEdit(item: ChecklistItem): Promise<void> {
    if (editSaving) return;
    const title = editTitle.trim();
    if (title.length === 0) {
      toast.error(t('workbench.checklist.titleRequired'));
      return;
    }
    const patch: { title?: string; notes?: string } = {};
    if (title !== item.title) patch.title = title;
    if (editNotes !== item.notes) patch.notes = editNotes;
    if (patch.title === undefined && patch.notes === undefined) {
      cancelEdit();
      return;
    }
    editSaving = true;
    try {
      const ok = await workbench.updateChecklist(item.id, patch);
      if (ok) cancelEdit();
    } finally {
      editSaving = false;
    }
  }

  function onEditTitleKeydown(event: KeyboardEvent, item: ChecklistItem): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void saveEdit(item);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit();
    }
  }

  function onEditNotesKeydown(event: KeyboardEvent, item: ChecklistItem): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit();
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void saveEdit(item);
    }
  }

  async function remove(id: string): Promise<void> {
    if (deletingId !== null) return;
    deletingId = id;
    try {
      const ok = await workbench.deleteChecklist(id);
      if (ok) {
        if (expandedId === id) expandedId = null;
        if (editingId === id) cancelEdit();
        if (deleteConfirmId === id) deleteConfirmId = null;
      }
    } finally {
      deletingId = null;
    }
  }
</script>

<div
  bind:this={rootEl}
  class="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-3"
  data-testid="checklist-pane"
>
  <Input
    bind:ref={inputEl}
    bind:value={workbench.checklistDraft}
    maxlength={CHECKLIST_TITLE_MAX_CHARS}
    placeholder={t('workbench.checklist.inputPlaceholder')}
    class="h-9 shrink-0"
    onkeydown={onAddKeydown}
    data-testid="checklist-input"
  />
  <div class="flex shrink-0 items-center gap-2" data-testid="checklist-filter-row">
    <div
      class="flex shrink-0 items-center gap-1"
      role="group"
      aria-label={t('workbench.checklist.filterLabel')}
    >
      {#each CHECKLIST_STATUSES as status (status)}
        <button
          type="button"
          aria-pressed={workbench.checklistStatus === status}
          class="cursor-pointer rounded-md px-2 py-1 text-xs whitespace-nowrap transition-colors {workbench.checklistStatus ===
          status
            ? 'bg-muted font-medium text-foreground'
            : 'text-muted-foreground hover:text-foreground'}"
          onclick={() => workbench.setChecklistStatus(status)}
          data-testid={`checklist-filter-${status}`}
        >
          {t(`workbench.checklist.filter.${status}`)}
        </button>
      {/each}
    </div>
    <div class="relative ml-auto w-40 min-w-0 shrink">
      <Search
        class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        value={workbench.checklistQuery}
        oninput={(event) => workbench.setChecklistQuery(event.currentTarget.value)}
        placeholder={t('workbench.checklist.searchPlaceholder')}
        class="h-8 pl-8"
        data-testid="checklist-search"
      />
    </div>
  </div>
  <div
    class="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-1"
    data-testid="checklist-list"
  >
    {#if items.length === 0}
      {#if workbench.loadState === 'loading' || workbench.loadState === 'idle'}
        <p class="py-6 text-center text-sm text-muted-foreground" data-testid="checklist-loading">
          {t('workbench.loading')}
        </p>
      {:else if workbench.loadState !== 'error'}
        <p class="py-6 text-center text-sm text-muted-foreground" data-testid="checklist-empty">
          {filtered ? t('workbench.checklist.noMatch') : t('workbench.checklist.empty')}
        </p>
      {/if}
    {/if}
    {#each items as item (item.id)}
      {@const badge = botBadge(item)}
      {@const expanded = expandedId === item.id}
      <div
        class="rounded-lg border bg-card px-3 py-2 text-sm {item.done ? 'opacity-70' : ''}"
        data-testid="checklist-item"
        data-item-id={item.id}
        data-done={item.done ? 'true' : 'false'}
        data-source={item.source}
      >
        {#if editingId === item.id}
          <div class="flex flex-col gap-2" data-testid="checklist-edit-form">
            <Input
              bind:value={editTitle}
              maxlength={CHECKLIST_TITLE_MAX_CHARS}
              placeholder={t('workbench.checklist.titlePlaceholder')}
              class="h-8"
              onkeydown={(event) => onEditTitleKeydown(event, item)}
              data-testid="checklist-edit-title"
            />
            <Textarea
              bind:value={editNotes}
              maxlength={CHECKLIST_NOTES_MAX_CHARS}
              rows={2}
              placeholder={t('workbench.checklist.notesPlaceholder')}
              class="max-h-40 min-h-14 resize-none"
              onkeydown={(event) => onEditNotesKeydown(event, item)}
              data-testid="checklist-edit-notes"
            />
            <div class="flex items-center justify-end gap-1">
              <Button
                size="xs"
                variant="ghost"
                disabled={editSaving}
                onclick={cancelEdit}
                data-testid="checklist-edit-cancel"
              >
                {t('workbench.checklist.cancel')}
              </Button>
              <Button
                size="xs"
                disabled={editSaving}
                onclick={() => void saveEdit(item)}
                data-testid="checklist-edit-save"
              >
                {t('workbench.checklist.save')}
              </Button>
            </div>
          </div>
        {:else}
          <div class="flex items-start gap-2">
            <Checkbox
              class="mt-0.5"
              checked={item.done}
              disabled={isToggling(item.id)}
              onCheckedChange={(checked) => void toggleDone(item, checked === true)}
              aria-label={item.done
                ? t('workbench.checklist.markOpen', { title: item.title })
                : t('workbench.checklist.markDone', { title: item.title })}
              data-testid="checklist-check"
            />
            <button
              type="button"
              class="min-w-0 flex-1 cursor-pointer text-left"
              aria-expanded={expanded}
              onclick={() => toggleExpanded(item.id)}
              data-testid="checklist-item-toggle"
            >
              <span class="flex min-w-0 items-center gap-1.5">
                <span
                  class="min-w-0 break-words {item.done
                    ? 'text-muted-foreground line-through'
                    : ''}"
                  data-testid="checklist-title"
                >
                  {item.title}
                </span>
                {#if badge !== null}
                  <span
                    class="shrink-0 rounded-md bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-700 dark:text-violet-400"
                    title={t('workbench.checklist.byBotHint')}
                    data-testid="checklist-bot-badge"
                  >
                    {badge}
                  </span>
                {/if}
              </span>
              {#if item.notes.trim() !== '' && !expanded}
                <span
                  class="mt-0.5 line-clamp-1 block text-xs text-muted-foreground"
                  data-testid="checklist-notes-preview"
                >
                  {item.notes}
                </span>
              {/if}
            </button>
            <div class="flex shrink-0 items-center gap-0.5 text-muted-foreground">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t('workbench.checklist.edit')}
                title={t('workbench.checklist.edit')}
                onclick={() => startEdit(item)}
                data-testid="checklist-edit"
              >
                <Pencil />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t('workbench.checklist.delete')}
                title={t('workbench.checklist.delete')}
                onclick={() => (deleteConfirmId = deleteConfirmId === item.id ? null : item.id)}
                data-testid="checklist-delete"
              >
                <Trash2 />
              </Button>
            </div>
          </div>
          {#if expanded}
            <div class="mt-1.5 ml-6 flex flex-col gap-1">
              {#if item.notes.trim() !== ''}
                <p
                  class="text-xs break-words whitespace-pre-wrap text-muted-foreground"
                  data-testid="checklist-notes"
                >
                  {item.notes}
                </p>
              {/if}
              <span class="text-xs text-muted-foreground" data-testid="checklist-age">
                {item.done && item.doneAt !== null
                  ? t('workbench.checklist.doneAt', { when: ageText(item.doneAt) })
                  : ageText(item.createdAt)}
              </span>
            </div>
          {/if}
        {/if}
        {#if deleteConfirmId === item.id}
          <div
            class="mt-2 flex items-center justify-end gap-1 border-t border-border pt-2"
            data-testid="checklist-delete-confirm"
          >
            <span class="mr-auto text-xs text-muted-foreground">
              {t('workbench.checklist.deleteConfirmPrompt')}
            </span>
            <Button
              size="xs"
              variant="ghost"
              disabled={deletingId === item.id}
              onclick={() => (deleteConfirmId = null)}
              data-testid="checklist-delete-cancel"
            >
              {t('workbench.checklist.cancel')}
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={deletingId === item.id}
              onclick={() => void remove(item.id)}
              data-testid="checklist-delete-confirm-button"
            >
              {t('workbench.checklist.delete')}
            </Button>
          </div>
        {/if}
      </div>
    {/each}
  </div>
</div>
