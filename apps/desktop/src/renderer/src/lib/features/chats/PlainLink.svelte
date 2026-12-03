<script lang="ts">
  /**
   * 提问卡正文里的链接（streamdown `components.a` 覆盖，配合 Markdown 的
   * `plainLinks`）：只保留链接的视觉提示，输出 `<span>`——不渲染 `<a>`、不
   * 跳转，也不会弹 streamdown 的「打开链接」确认。提问是写给用户读的文案，
   * 点开链接会把卡片变成交互入口；需要访问时用户可自行复制文本。
   *
   * 非可点击元素不能用 `<a href>` 或 button，否则会被当成操作区抢走点击。
   */
  import type { Snippet } from 'svelte';

  let { children }: { children?: Snippet } = $props();
</script>

<span class="underline decoration-dotted underline-offset-2" data-testid="question-link"
  >{@render children?.()}</span
>
