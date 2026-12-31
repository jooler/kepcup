<script lang="ts">
  import { X } from '@lucide/svelte';
  import { taskQuotaNotices } from '$lib/stores/task-quota-notices.svelte';
  import { t } from '$lib/i18n';

  /**
   * 模型额度耗尽排队通知堆叠（docs/design/30-supervisor-and-tasks.md §3.2）：
   * 不进通用 sonner Toaster（会受 `visibleToasts` 切片限制、挤占普通 toast 的
   * 可见槽位），独立固定在右下角（窄屏顶部居中，避开底部 tab 栏）；每条是独立
   * 红色卡片、没有自动关闭计时（只能点 × 手动关闭）、按任务向下无限叠加（容器
   * 封顶可滚动防溢出）。`height` 向 App 回传实测高度，供通用 Toaster 让位。
   */
  let { narrow = false, height = $bindable(0) }: { narrow?: boolean; height?: number } = $props();
</script>

{#if taskQuotaNotices.notices.length > 0}
  <div
    class="fixed flex w-[356px] max-w-[calc(100vw-32px)] flex-col gap-2 {narrow
      ? 'top-3 left-1/2 -translate-x-1/2'
      : 'right-4 bottom-4'}"
    style="z-index: 999999998; max-height: min(60vh, calc(100vh - 160px)); overflow-y: auto; overscroll-behavior: contain;"
    data-testid="task-quota-notice-stack"
    bind:clientHeight={height}
  >
    {#each taskQuotaNotices.notices as notice (notice.taskId)}
      <div
        role="alert"
        data-testid="task-quota-notice"
        data-task-id={notice.taskId}
        class="relative flex-none rounded-lg border border-red-700 bg-red-600 px-3 py-2.5 pr-9 text-white shadow-lg dark:border-red-500 dark:bg-red-700"
      >
        <p class="text-sm font-semibold">{t('task.quotaQueueNotice.title')}</p>
        <p class="mt-1 text-xs leading-relaxed text-red-50">
          {t('task.quotaQueueNotice.description', { title: notice.title })}
        </p>
        <button
          type="button"
          class="absolute top-1.5 right-1.5 inline-flex size-6 items-center justify-center rounded text-red-100 hover:bg-red-700 hover:text-white dark:hover:bg-red-800"
          aria-label={t('common.close')}
          data-testid="task-quota-notice-close"
          onclick={() => taskQuotaNotices.dismiss(notice.taskId)}
        >
          <X class="size-4" aria-hidden="true" />
        </button>
      </div>
    {/each}
  </div>
{/if}
