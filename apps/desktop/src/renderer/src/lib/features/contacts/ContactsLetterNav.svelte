<script lang="ts">
  import { t } from '$lib/i18n';
  import type { ContactLetterRailEntry } from './contacts-index';

  /**
   * 通讯录右侧字母导航（手机联系人应用样式）：A–Z 固定展示，仅当有 # 分组时追加
   * #；没有联系人的字母置灰不可点。点击字母跳转到对应分组（父亲组件 scroll）；
   * 按住上下拖动（pointer capture）连续跳转，滚动时父亲的 activeLetter 高亮当前
   * 可见分组。
   */
  let {
    railEntries,
    activeLetter,
    onpick,
  }: {
    railEntries: ContactLetterRailEntry[];
    activeLetter: string | null;
    onpick: (letter: string) => void;
  } = $props();

  let railEl = $state<HTMLDivElement | null>(null);
  let dragging = $state(false);
  let lastPicked: string | null = null;

  function letterAt(clientY: number): string | null {
    if (railEl === null) return null;
    const rect = railEl.getBoundingClientRect();
    if (rect.height <= 0 || railEntries.length === 0) return null;
    const ratio = (clientY - rect.top) / rect.height;
    const index = Math.min(
      railEntries.length - 1,
      Math.max(0, Math.floor(ratio * railEntries.length)),
    );
    const entry = railEntries[index];
    return entry === undefined || entry.disabled ? null : entry.letter;
  }

  function pickAt(clientY: number): void {
    const letter = letterAt(clientY);
    if (letter === null || letter === lastPicked) return;
    lastPicked = letter;
    onpick(letter);
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    const letter = target?.closest<HTMLElement>('[data-letter]')?.dataset.letter;
    if (letter !== undefined) {
      const entry = railEntries.find((item) => item.letter === letter);
      if (entry === undefined || entry.disabled) return;
    }
    dragging = true;
    lastPicked = letter ?? null;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    // 点单个字母时由该按钮的 onclick 跳转（避免同一手势触发两次）；空白处按下直接按坐标跳。
    if (letter === undefined) pickAt(event.clientY);
  }

  function onPointerMove(event: PointerEvent): void {
    if (!dragging) return;
    pickAt(event.clientY);
  }

  function onPointerEnd(event: PointerEvent): void {
    if (!dragging) return;
    dragging = false;
    lastPicked = null;
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
  }
</script>

<div
  class="sticky top-2 flex max-h-[70vh] shrink-0 touch-none flex-col items-center justify-center gap-px self-start rounded-full py-1 text-[10px] leading-none select-none"
  role="navigation"
  aria-label={t('contacts.letterNav')}
  data-testid="contacts-letter-nav"
  bind:this={railEl}
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerup={onPointerEnd}
  onpointercancel={onPointerEnd}
>
  {#each railEntries as entry (entry.letter)}
    <button
      type="button"
      class="flex size-4 items-center justify-center rounded-full transition-colors {activeLetter ===
      entry.letter
        ? 'bg-primary font-semibold text-primary-foreground'
        : entry.disabled
          ? 'cursor-default text-muted-foreground/30'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
      disabled={entry.disabled}
      aria-label={entry.letter}
      aria-current={activeLetter === entry.letter ? 'true' : undefined}
      data-letter={entry.letter}
      data-testid={`contacts-letter-${entry.letter}`}
      onclick={() => {
        if (!entry.disabled) onpick(entry.letter);
      }}
    >
      {entry.letter}
    </button>
  {/each}
</div>
