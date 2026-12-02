<script lang="ts">
  import type { StreamdownComponents } from 'streamdown-svelte';
  import { lazyMarkdown, MARKDOWN_CONTROLS } from './markdown-lazy.svelte';
  import { setMentionSurface } from './mention-surface-context';
  import type { MentionChipSurface } from './mention-chip-pill';
  import MentionLink from './MentionLink.svelte';

  /**
   * 消息正文的 Markdown 渲染入口（独立组件，Bot 与用户消息共用同一管线）：
   * 内部走懒加载的 streamdown/shiki/katex 管线，未就绪时按纯文本兜底（同样的
   * 字符，保留换行）。之后的特殊渲染逻辑（代码块增强、@引用、卡片注入等）都
   * 收敛在这里。
   *
   * `userMessage`：用户消息是完整文本（关掉流式残缺语法补全 remend），以及
   * `@提及` 已经被 user-markdown 转成 `#kepcup-mention:` 链接，需要用 MentionLink
   * 还原成胶囊。
   *
   * `surface`：气泡底色对应的强调色（仅用户气泡传），沿上下文下发给 Markdown
   * 深处的 MentionLink → MentionChip，用来决定胶囊的补底 / 前景（见
   * mention-chip-pill.ts：同色固定补白底、双自动取反色前景、当前非自动而目标
   * 自动用白色）。不传时胶囊保持无底色无边框。
   */
  let {
    content,
    fallback = content,
    userMessage = false,
    surface = null,
  }: {
    content: string;
    /** 纯文本兜底内容（管线未就绪时）；缺省用 content。 */
    fallback?: string;
    userMessage?: boolean;
    /** 气泡表面（用户气泡传 `{ accent, isUserBubble: true }`）。 */
    surface?: MentionChipSurface | null;
  } = $props();

  // 传函数不传快照：MentionLink 在 $derived 里调用，surface 变化能被追踪到。
  setMentionSurface(() => surface);

  /** 模块级常量：引用稳定，避免每次渲染都换 components 对象。 */
  const USER_OPTIONS = {
    parseIncompleteMarkdown: false,
    components: { a: MentionLink } satisfies StreamdownComponents,
  };
</script>

{#if lazyMarkdown.component}
  {@const Markdown = lazyMarkdown.component}
  <Markdown
    {content}
    controls={MARKDOWN_CONTROLS}
    plugins={lazyMarkdown.plugins}
    {...userMessage ? USER_OPTIONS : {}}
  />
{:else}
  <!-- 管线未就绪的纯文本兜底：与 streamdown 一致，放不下的长 token 横向滚动 -->
  <div class="overflow-x-auto whitespace-pre-wrap">{fallback}</div>
{/if}
