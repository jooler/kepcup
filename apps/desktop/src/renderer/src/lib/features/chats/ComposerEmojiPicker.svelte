<script lang="ts">
  /**
   * 完整 emoji 选择器（Composer「+」菜单里 emoji 条目右侧「>」打开的下级容器）。
   * 纯渲染层、内置数据（emoji-data.ts），支持分类切换与关键词搜索；点击任意
   * emoji 经 `onpick` 插入输入框光标位置。按钮在 pointerdown 时阻止默认聚焦，
   * 避免 editor 失焦丢失光标位置。
   */
  import { t } from '$lib/i18n';
  import {
    EMOJI_CATEGORIES,
    searchEmojis,
    type EmojiCategory,
    type EmojiEntry,
  } from './emoji-data';

  let {
    onpick,
    embedded = false,
  }: {
    /** 第二个参数是点击事件，调用方可据此识别 Cmd/Ctrl 连续插入。 */
    onpick: (emoji: string, event?: MouseEvent) => void;
    embedded?: boolean;
  } = $props();

  const FALLBACK_CATEGORY: EmojiCategory = {
    id: 'smileys',
    labelKey: 'composer.emojiCategory.smileys',
    icon: '😀',
    emojis: [],
  };

  let query = $state('');
  let activeCategoryId = $state(EMOJI_CATEGORIES[0]?.id ?? FALLBACK_CATEGORY.id);

  const searching = $derived(query.trim().length > 0);
  const activeCategory = $derived(
    EMOJI_CATEGORIES.find((category) => category.id === activeCategoryId) ??
      EMOJI_CATEGORIES[0] ??
      FALLBACK_CATEGORY,
  );
  const visibleEmojis = $derived<readonly EmojiEntry[]>(
    searching ? searchEmojis(query) : activeCategory.emojis,
  );

  function keepEditorFocus(event: PointerEvent): void {
    // 保持编辑器选区：不把焦点移到 emoji 按钮上，点击后 insertText 仍落在原光标处。
    event.preventDefault();
  }
</script>

<div
  class={embedded
    ? 'flex w-full flex-col gap-1.5 border-t border-border pt-2'
    : 'flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-1.5 rounded-xl border bg-popover p-2 shadow-lg'}
  role="dialog"
  aria-label={t('composer.emojiPicker')}
  data-testid="composer-emoji-picker"
>
  <input
    type="search"
    class="h-7 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus-visible:border-ring"
    placeholder={t('composer.emojiSearch')}
    aria-label={t('composer.emojiSearch')}
    bind:value={query}
    data-testid="composer-emoji-search"
  />
  {#if !searching}
    <div
      class="flex items-center justify-between gap-0.5"
      role="tablist"
      aria-label={t('composer.emojiCategories')}
      data-testid="composer-emoji-categories"
    >
      {#each EMOJI_CATEGORIES as category (category.id)}
        <button
          type="button"
          role="tab"
          class="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded text-base transition-colors {category.id ===
          activeCategory.id
            ? 'bg-accent'
            : 'opacity-70 hover:bg-accent/60 hover:opacity-100'}"
          aria-selected={category.id === activeCategory.id}
          aria-label={t(category.labelKey)}
          title={t(category.labelKey)}
          onpointerdown={keepEditorFocus}
          onclick={() => (activeCategoryId = category.id)}
          data-testid={`composer-emoji-category-${category.id}`}
        >
          {category.icon}
        </button>
      {/each}
    </div>
  {/if}
  <div
    class="grid max-h-56 grid-cols-8 gap-0.5 overflow-y-auto"
    role="listbox"
    aria-label={searching ? t('composer.emojiSearchResults') : t(activeCategory.labelKey)}
    data-testid="composer-emoji-grid"
  >
    {#if visibleEmojis.length === 0}
      <p
        class="col-span-8 py-4 text-center text-xs text-muted-foreground"
        data-testid="composer-emoji-empty"
      >
        {t('composer.emojiNoMatch')}
      </p>
    {:else}
      {#each visibleEmojis as entry (entry.char)}
        <button
          type="button"
          role="option"
          aria-selected="false"
          class="flex size-8 cursor-pointer items-center justify-center rounded text-lg hover:bg-accent"
          title={entry.keywords}
          aria-label={entry.keywords}
          onpointerdown={keepEditorFocus}
          onclick={(event) => onpick(entry.char, event)}
          data-testid="composer-emoji-item"
        >
          {entry.char}
        </button>
      {/each}
    {/if}
  </div>
</div>
