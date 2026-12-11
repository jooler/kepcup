<script lang="ts">
  import {
    Check,
    Copy,
    File,
    FileQuestion,
    Folder,
    FolderOpen,
    Link2,
    Loader2,
    RefreshCw,
    Trash2,
  } from '@lucide/svelte';
  import type { BotHomeInfo } from '@kepcup/shared';
  import { errorText, t, type MessageKey } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { core } from '$lib/rpc/client.svelte';
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { botHomeErrorKey, formatBytes, formatEntryKind, summaryLabel } from './bot-home';

  /**
   * D154 Bot 详情「文件夹」tab（docs/design/67-bot-home.md §8.1）：Bot Home 的
   * 只读概览——路径复制、打开目录（仅桌面）、刷新、清空（二次确认）。不做内置
   * 文件浏览器 / 编辑器，完整浏览交给系统文件管理器。读取不创建目录；清空时
   * home 不存在由服务端 no-op。
   */
  let { botId }: { botId: string } = $props();

  let info = $state<BotHomeInfo | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let clearOpen = $state(false);
  let clearing = $state(false);
  /** 请求序号：切 Bot / 连续刷新时丢弃过期结果。 */
  let loadSeq = 0;

  /** 「打开目录」只对桌面端点提供：web / 移动端垫片没有系统文件管理器。 */
  const canOpenDirectory = $derived(
    window.kepcup?.isWeb !== true && typeof window.kepcup?.openPath === 'function',
  );
  const summary = $derived(info === null ? null : summaryLabel(info, t('botHome.approx')));
  const hasEntries = $derived(info !== null && info.entries.length > 0);

  $effect(() => {
    const id = botId;
    void load(id);
    // 切 Bot / 卸载时作废在途请求，旧结果不再写回。
    return () => {
      loadSeq += 1;
    };
  });

  function codeOf(error: unknown): string | undefined {
    return (error as { code?: string } | undefined)?.code;
  }

  function errorTextOf(error: unknown, fallbackKey: MessageKey): string {
    const code = codeOf(error);
    const key = botHomeErrorKey(code);
    return key === null ? errorText(code, t(fallbackKey)) : t(key);
  }

  async function load(id: string): Promise<void> {
    const seq = ++loadSeq;
    loading = true;
    loadError = null;
    try {
      const result = (await core.call('bots.home.info', { id })) as BotHomeInfo;
      if (seq !== loadSeq) return;
      info = result;
    } catch (error) {
      if (seq !== loadSeq) return;
      info = null;
      loadError = errorTextOf(error, 'botHome.loadFailed');
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  async function copyPath(): Promise<void> {
    const path = info?.path;
    if (path === undefined) return;
    try {
      await navigator.clipboard.writeText(path);
      toast.success(t('botHome.copied'));
    } catch {
      // 剪贴板 API 在非安全上下文 / 权限受限时不可用：提示用户手动选择路径。
      toast.error(t('botHome.copyFailed'));
    }
  }

  async function openDirectory(): Promise<void> {
    const path = info?.path;
    if (path === undefined || !canOpenDirectory) return;
    try {
      await window.kepcup.openPath(path);
    } catch {
      toast.error(t('botHome.openFailed'));
    }
  }

  async function confirmClear(): Promise<void> {
    if (clearing) return;
    clearing = true;
    try {
      const result = (await core.call('bots.home.clear', {
        id: botId,
        confirm: true,
      })) as { bytes: number; files: number };
      clearOpen = false;
      // home 不存在 / 已经是空目录：服务端 no-op，不报「清空 0 个文件」。
      toast.success(
        result.files === 0 && result.bytes === 0
          ? t('botHome.clearEmpty')
          : t('botHome.cleared', { files: result.files, size: formatBytes(result.bytes) }),
      );
    } catch (error) {
      toast.error(errorTextOf(error, 'botHome.clearFailed'));
    } finally {
      clearing = false;
    }
    // 成功与失败都重扫：失败常见原因是任务刚释放（BOT_HOME_BUSY），刷新能让
    // 用户看到最新占用；失败时列表保持旧数据直到新结果回来。
    await load(botId);
  }

  /** UTC 毫秒 → 本地短时间；0 表示没有（不存在的目录）。 */
  function whenText(ms: number): string {
    if (ms <= 0) return '—';
    return new Date(ms).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function entryIcon(kind: BotHomeInfo['entries'][number]['kind']): typeof File {
    switch (kind) {
      case 'dir':
        return Folder;
      case 'link':
        return Link2;
      case 'other':
        return FileQuestion;
      default:
        return File;
    }
  }
</script>

<div class="flex min-h-0 flex-1 flex-col gap-3" data-testid="bot-home-tab">
  <!-- 头部：完整路径 + 复制。路径可换行（窄栏 / 长路径不裁掉尾部）。 -->
  <div class="rounded-lg border bg-muted/30 px-2.5 py-2" title={t('botHome.path')}>
    <div class="flex items-start gap-2">
      <Folder class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <p
        class="min-w-0 flex-1 font-mono text-xs leading-5 break-all text-foreground/80"
        data-testid="bot-home-path"
      >
        {info?.path ?? '—'}
      </p>
      <button
        type="button"
        class="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-30"
        title={t('botHome.copyPath')}
        aria-label={t('botHome.copyPath')}
        disabled={info === null}
        onclick={() => void copyPath()}
        data-testid="bot-home-copy"
      >
        <Copy class="size-3.5" aria-hidden="true" />
      </button>
    </div>
  </div>

  <!-- 操作：打开目录（仅桌面）/ 刷新 / 清空（危险）。 -->
  <div class="flex flex-wrap items-center gap-1.5">
    {#if canOpenDirectory}
      <Button
        size="sm"
        variant="outline"
        class="gap-1"
        disabled={info === null || !info.exists}
        onclick={() => void openDirectory()}
        data-testid="bot-home-open"
      >
        <FolderOpen class="size-3.5" aria-hidden="true" />
        {t('botHome.openDirectory')}
      </Button>
    {/if}
    <Button
      size="sm"
      variant="outline"
      class="gap-1"
      disabled={loading}
      onclick={() => void load(botId)}
      data-testid="bot-home-refresh"
    >
      <RefreshCw class="size-3.5 {loading ? 'animate-spin' : ''}" aria-hidden="true" />
      {t('common.refresh')}
    </Button>
    <Button
      size="sm"
      variant="destructive"
      class="ml-auto gap-1"
      disabled={info === null || loading}
      onclick={() => (clearOpen = true)}
      data-testid="bot-home-clear"
    >
      <Trash2 class="size-3.5" aria-hidden="true" />
      {t('botHome.clear')}
    </Button>
  </div>

  <!-- 摘要：占用 / 文件数 / 最近修改；扫描截断时数字带「约」。 -->
  {#if info !== null && info.exists && summary !== null}
    <dl class="grid grid-cols-3 gap-2 text-xs" data-testid="bot-home-summary">
      <div class="rounded-md border px-2 py-1.5">
        <dt class="text-muted-foreground">{t('botHome.size')}</dt>
        <dd class="mt-0.5 font-medium tabular-nums" data-testid="bot-home-size">
          {summary.bytesText}
        </dd>
      </div>
      <div class="rounded-md border px-2 py-1.5">
        <dt class="text-muted-foreground">{t('botHome.files')}</dt>
        <dd class="mt-0.5 font-medium tabular-nums" data-testid="bot-home-files">
          {summary.filesText}
        </dd>
      </div>
      <div class="rounded-md border px-2 py-1.5">
        <dt class="text-muted-foreground">{t('botHome.updated')}</dt>
        <dd class="mt-0.5 font-medium" data-testid="bot-home-updated">
          {whenText(info.updatedAt)}
        </dd>
      </div>
    </dl>
  {/if}

  <!-- 顶层条目（不跟随符号链接；目录大小显示 —）。 -->
  <div class="min-h-0 flex-1 overflow-y-auto" data-testid="bot-home-scroll">
    {#if loading && info === null}
      <div class="flex items-center gap-2 py-8 text-sm text-muted-foreground">
        <Loader2 class="size-4 animate-spin" aria-hidden="true" />
        {t('botHome.loading')}
      </div>
    {:else if loadError !== null}
      <div class="rounded-md border border-destructive/30 px-3 py-2 text-sm text-destructive">
        <p data-testid="bot-home-error">{loadError}</p>
      </div>
    {:else if info !== null && !info.exists}
      <div
        class="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center"
        data-testid="bot-home-empty"
      >
        <Folder class="size-6 text-muted-foreground/60" aria-hidden="true" />
        <p class="max-w-64 text-sm text-muted-foreground">{t('botHome.empty')}</p>
      </div>
    {:else if info !== null && !hasEntries}
      <div
        class="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center"
        data-testid="bot-home-empty"
      >
        <Check class="size-6 text-muted-foreground/60" aria-hidden="true" />
        <p class="max-w-64 text-sm text-muted-foreground">{t('botHome.folderEmpty')}</p>
      </div>
    {:else if info !== null}
      <ul class="space-y-1 pr-1" data-testid="bot-home-entries">
        {#each info.entries as entry (entry.name)}
          {@const EntryIcon = entryIcon(entry.kind)}
          <li
            class="flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm"
            data-testid="bot-home-entry"
          >
            <EntryIcon class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate" title={entry.name}>{entry.name}</span>
            <span class="shrink-0 text-xs text-muted-foreground">
              {t(formatEntryKind(entry.kind))}
            </span>
            <span class="w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
              {entry.kind === 'dir' ? '—' : formatBytes(entry.bytes)}
            </span>
            <span class="shrink-0 text-xs text-muted-foreground">
              {whenText(entry.modifiedAt)}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
  </div>

  <!-- 清空二次确认：明确只删 Bot 文件夹内容，不动工作目录 / 对话 / 记忆。 -->
  <Dialog bind:open={clearOpen}>
    <DialogContent class="max-w-md" data-testid="bot-home-clear-dialog">
      <DialogHeader>
        <DialogTitle>{t('botHome.clearTitle')}</DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground" data-testid="bot-home-clear-body">
        {t('botHome.clearBody')}
      </p>
      <DialogFooter>
        <Button
          variant="outline"
          disabled={clearing}
          onclick={() => (clearOpen = false)}
          data-testid="bot-home-clear-cancel"
        >
          {t('botHome.clearCancel')}
        </Button>
        <Button
          variant="destructive"
          disabled={clearing}
          onclick={() => void confirmClear()}
          data-testid="bot-home-clear-confirm"
        >
          {clearing ? t('botHome.clearing') : t('botHome.clearConfirm')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</div>
