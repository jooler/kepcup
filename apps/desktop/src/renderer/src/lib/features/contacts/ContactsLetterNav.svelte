<script lang="ts">
  import { t } from '$lib/i18n';
  import type { ContactLetterRailEntry } from './contacts-index';
  import { ContactsLetterNavModel } from './contacts-letter-nav';

  /**
   * 通讯录右侧字母导航（手机联系人应用样式）：A–Z 固定展示，仅当有 # 分组时追加
   * #；没有联系人的字母置灰不可点。按下字母即跳转到对应分组（父组件 scroll），
   * 按住上下拖动连续跳转；键盘 / 辅助技术触发的 click 同样跳转。交互逻辑在
   * `ContactsLetterNavModel`（pointerdown 即选中：父容器 setPointerCapture 后
   * Chromium 会把 click 重定向到父容器，按钮 onclick 收不到指针点击）。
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

  const nav = new ContactsLetterNavModel({
    entries: () => railEntries,
    rect: () => {
      if (railEl === null) return null;
      const rect = railEl.getBoundingClientRect();
      return { top: rect.top, height: rect.height };
    },
    onpick: (letter) => onpick(letter),
  });

  function onPointerDown(event: PointerEvent): void {
    const target = event.target as HTMLElement | null;
    const targetLetter = target?.closest<HTMLElement>('[data-letter]')?.dataset.letter ?? null;
    const capture = nav.pointerDown({
      button: event.button,
      targetLetter,
      clientY: event.clientY,
    });
    if (capture) (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent): void {
    nav.pointerMove(event.clientY);
  }

  function onPointerEnd(event: PointerEvent): void {
    const el = event.currentTarget as HTMLElement;
    if (el.hasPointerCapture?.(event.pointerId)) el.releasePointerCapture(event.pointerId);
    nav.pointerUp();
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
      onclick={(event) => nav.click(event.detail, entry.letter)}
    >
      {entry.letter}
    </button>
  {/each}
</div>
