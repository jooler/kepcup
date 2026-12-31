<script lang="ts">
  import type { AccentColor } from '$lib/avatars/presets';
  import { avatarOnFillForeground } from '$lib/avatars/presets';
  import { messageBubbleStyle, uiConfig } from '$lib/uiConfig';
  import Markdown from './Markdown.svelte';
  import { lazyMarkdown } from './markdown-lazy.svelte';

  /**
   * 文本消息气泡（用户 / 对方两个外观）——数字员工对话（MessageBody）与
   * Connect 真人对话（ConnectMessageItem）共用的气泡外壳 + Markdown 正文：
   * 气泡圆角 / 内边距 / 字号取自 `$lib/uiConfig` 的 `messageBubble` 与
   * `messageBubbleStyle`（连排收角）；正文走同一条 Markdown 管线（streamdown
   * 懒加载 + 纯文本兜底）。
   *
   * - `tone='user'`：右对齐用户气泡（`bg-primary text-primary-foreground`；
   *   传了 `accent` 时用 Bot 强调色填充 + 对比前景色），带 `data-user-markdown`
   *   （Markdown 内链接 / 列表等词色继承气泡文字色，见 app.css）。
   * - `tone='bot'`：左对齐对方 / Bot 气泡（`bg-muted`）。
   *
   * 只有正文气泡在这里；附件行、语音气泡、撤回 / 状态等由上层按各自数据源管理。
   */
  let {
    content,
    fallback = undefined,
    tone,
    merge = { above: false, below: false },
    accent = null,
    mentions = [],
    tableFullscreen = 'pane',
    testId = undefined,
  }: {
    /** Markdown 正文（用户消息已由上层转成 markdown：@提及链接 / 硬换行）。 */
    content: string;
    /** 纯文本兜底（Markdown 管线未就绪时）；缺省用 content。 */
    fallback?: string;
    tone: 'user' | 'bot';
    merge?: { above: boolean; below: boolean };
    /** 用户气泡的 Bot 强调色；null = 主题 primary（非用户气泡忽略）。 */
    accent?: AccentColor | null;
    /** 用户消息的 @提及 token（注册表还原本地路径提及；空 = 无）。 */
    mentions?: readonly string[];
    /** 表格全屏查看的覆盖范围（见 Markdown.svelte）。 */
    tableFullscreen?: 'app' | 'pane';
    /** 气泡 data-testid；缺省按 side：user-bubble / bot-bubble（沿用数字员工对话）。 */
    testId?: string;
  } = $props();

  const plain = $derived(fallback ?? content);
  $effect(() => {
    lazyMarkdown.start();
  });
</script>

{#if tone === 'user'}
  <div
    class={accent ? '' : 'bg-primary text-primary-foreground'}
    style={messageBubbleStyle(uiConfig.messageBubble.user, merge, 'right')}
    style:background={accent?.hex}
    style:color={accent ? avatarOnFillForeground(accent) : undefined}
    data-testid={testId ?? 'user-bubble'}
    data-user-markdown
  >
    <!-- 正文与 Bot 气泡走同一条 markdown 管线；@提及已由 user-markdown 转成
         mention 链接、渲染成胶囊（非链接元素，点击不跳转）。气泡内的排版适配
         （currentColor 链接、行内代码底色、表格滚动）在 app.css 的
         [data-user-markdown] 段。 -->
    <div class="streamdown-wrap min-w-0">
      <Markdown
        {content}
        fallback={plain}
        userMessage
        surface={{ accent, isUserBubble: true }}
        {tableFullscreen}
        {mentions}
      />
    </div>
  </div>
{:else}
  <div
    class="max-w-full min-w-0 bg-muted"
    style={messageBubbleStyle(uiConfig.messageBubble.bot, merge, 'left')}
    data-testid={testId ?? 'bot-bubble'}
  >
    <div class="streamdown-wrap min-w-0 [&_pre]:rounded-md">
      <Markdown {content} fallback={plain} {tableFullscreen} />
    </div>
  </div>
{/if}
