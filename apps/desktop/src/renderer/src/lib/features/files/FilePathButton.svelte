<script lang="ts">
  import type { Snippet } from 'svelte';
  import { getChatSession } from '$lib/features/chats/chat-session-context';
  import { fileViewer, type FileViewerPathKind } from './file-viewer.svelte';

  /**
   * 消息气泡之外的文件/目录路径文本入口（审批卡路径、工作目录答复、任务卡
   * 隔离目录与改动文件等）：点击打开统一的 FileViewer 预览层——可预览的文件
   * 直接看内容，不能预览的（目录 / 远程路径 / 未纳入预览范围的路径）给出说明与
   * 「打开文件位置 / 打开方式 / 复制路径」。视觉上沿用路径文本样式，只加虚线下划
   * 线与悬停态提示可点击。
   *
   * 宿主会话在组件初始化时取（与 FileArtifacts 同一契约）：预览层的切换会话
   * 守卫跟着打开它的会话，而不是 App 根部的 chat.main。
   */
  let {
    path,
    kind = 'file',
    testId,
    class: className = '',
    children,
  }: {
    path: string;
    /** file = 本地文件路径；directory = 本机目录；remote = 远程主机上的路径。 */
    kind?: FileViewerPathKind;
    testId?: string;
    class?: string;
    /** 自定义显示文本（缺省显示完整路径）。 */
    children?: Snippet;
  } = $props();

  const session = getChatSession();

  function open(): void {
    fileViewer.showPath(path, session, kind);
  }
</script>

<button
  type="button"
  class="max-w-full cursor-pointer text-left break-all underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground hover:decoration-solid {className}"
  title={path}
  onclick={open}
  data-testid={testId}
  data-file-path={path}
  >{#if children}{@render children()}{:else}{path}{/if}</button
>
