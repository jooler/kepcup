<script lang="ts">
  import { Hourglass } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { leaseWaitingText } from './lease-waiting';

  /**
   * 等待写入租约的状态文字（design 08 §并发 / design 12 状态行）。对话轮与
   * 任务共用一个实现：持有者正在做的事完整展示——换行 + 悬停看全文，不用
   * 省略号截断（审查 S3）。
   */
  let { name, reason }: { name: string; reason: string | null } = $props();

  const text = $derived(leaseWaitingText({ name, reason }, t));
</script>

<span
  class="inline-flex min-w-0 items-start gap-1.5 break-words whitespace-normal"
  data-testid="lease-waiting-text"
  title={text}
>
  <Hourglass class="mt-0.5 size-3.5 shrink-0 animate-pulse" aria-hidden="true" />
  <span class="min-w-0 break-words" data-testid="lease-waiting-reason">{text}</span>
</span>
