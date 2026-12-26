<script lang="ts">
  import { lazyMarkdown } from './markdown-lazy.svelte';
  import Markdown from './Markdown.svelte';
  import { insertHardLineBreaks } from './user-markdown';

  /**
   * 提问卡正文的 markdown 渲染（对话提问卡与任务提问卡共用）：
   *
   * - 复用消息气泡的 Markdown 组件（streamdown 同一套管线），行内代码 / 代码块 /
   *   加粗 / 列表 / 标题都按 Bot 消息的习惯渲染，不再原样露出反引号。
   * - `invertTheme`：提问卡明暗取反（卡片底色与页面主题相反，见
   *   question-card-inverted），shiki 代码 token 的主题要跟着卡片走。
   * - `plainLinks`：链接只保留样式，不跳转、不弹链接安全确认。
   * - 提问是纯文本写法（不是用户手写的 markdown），单换行要保留成硬换行——
   *   markdown 默认把段内单换行折成空格，这里用 user-markdown 的同一套规则
   *   补行尾两个空格，围栏代码块 / 行内代码内部不动。
   *
   * 只渲染正文：选项按钮、表单字段与已答行由卡片自己按纯文本输出。
   */
  let { content }: { content: string } = $props();

  const hasText = $derived(content.trim().length > 0);
  const markdown = $derived(insertHardLineBreaks(content));

  $effect(() => {
    if (hasText) lazyMarkdown.start();
  });
</script>

<div class="question-markdown">
  <Markdown content={markdown} fallback={content} invertTheme plainLinks tableFullscreen="pane" />
</div>
