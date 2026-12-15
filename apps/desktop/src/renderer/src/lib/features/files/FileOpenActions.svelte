<script lang="ts">
  import { AppWindow, ChevronDown, ExternalLink, FolderOpen } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import { t } from '$lib/i18n';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import {
    fileOpenApps,
    fileOpenHasPicker,
    openFileDefault,
    openFileWith,
    openFileWithPicker,
    revealFile,
    type FileOpenApp,
  } from './file-open';

  /**
   * 文件卡的行动作（D95 扩展）：文件夹按钮（在文件管理器中显示）+ 带下拉的
   * 打开按钮。主按钮用系统默认程序打开；下拉列出本机已安装、能打开该文件的
   * 应用（macOS LaunchServices；Linux 走 GIO 的 MIME 关联；Windows 没有枚举，
   * 改为系统「打开方式」选择器——注册表关联枚举会误报，选择器就是资源管理器
   * 右键的同一张对话框）。两种用途共用：文件列表行里的紧凑图标组，与
   * FileViewer 的说明面板 / 顶部工具栏。
   */
  let {
    path,
    variant = 'compact',
    testId = 'file-open-actions',
  }: {
    path: string;
    variant?: 'compact' | 'panel';
    testId?: string;
  } = $props();

  const canOpen = $derived(endpointSupports('open-external'));
  const canReveal = $derived(endpointSupports('reveal-in-file-manager'));
  /** Windows 的系统「打开方式」选择器（枚举在此平台故意为空）。 */
  const hasPicker = fileOpenHasPicker();
  let apps = $state<FileOpenApp[]>([]);
  let appsLoading = $state(false);
  let appsLoaded = $state(false);
  /** 图标 data URL 解码失败的应用（path → true）：回退通用应用图标，不留破图。 */
  let failedIcons = $state<Record<string, boolean>>({});

  async function loadApps(): Promise<void> {
    if (appsLoading || appsLoaded || !canOpen) return;
    appsLoading = true;
    try {
      apps = await fileOpenApps(path);
      appsLoaded = true;
    } finally {
      appsLoading = false;
    }
  }

  async function openDefault(): Promise<void> {
    if (!canOpen) return;
    try {
      await openFileDefault(path);
    } catch {
      toast.error(t('files.openFailed'));
    }
  }

  async function openWith(app: FileOpenApp): Promise<void> {
    if (!canOpen) return;
    try {
      await openFileWith(path, app.path);
    } catch {
      toast.error(t('files.openFailed'));
    }
  }

  async function openPicker(): Promise<void> {
    if (!canOpen || !hasPicker) return;
    try {
      await openFileWithPicker(path);
    } catch {
      toast.error(t('files.openFailed'));
    }
  }

  async function reveal(): Promise<void> {
    if (!canReveal) return;
    try {
      await revealFile(path);
    } catch {
      toast.error(t('files.revealFailed'));
    }
  }

  const iconButtonClass =
    'flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40';
  const panelButtonClass =
    'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40';
  const splitShellClass =
    'flex shrink-0 items-center overflow-hidden rounded-md border border-border/60 bg-background/70';
  const splitPanelShellClass =
    'flex shrink-0 items-center overflow-hidden rounded-full border border-border/60 bg-background/70';
</script>

{#snippet appMenu()}
  <DropdownMenu.Content
    align={variant === 'panel' ? 'center' : 'end'}
    class="w-60"
    data-testid={`${testId}-open-menu`}
  >
    {#if appsLoading}
      <div class="px-2 py-1.5 text-xs text-muted-foreground">{t('files.openWithLoading')}</div>
    {:else if apps.length > 0}
      {#each apps as app (app.path)}
        <DropdownMenu.Item
          class="gap-2 px-2 py-1.5"
          onSelect={() => void openWith(app)}
          data-testid={`${testId}-open-app`}
        >
          {#if app.icon !== null && failedIcons[app.path] !== true}
            <img
              src={app.icon}
              alt=""
              class="size-4 shrink-0"
              aria-hidden="true"
              draggable="false"
              onerror={() => {
                failedIcons = { ...failedIcons, [app.path]: true };
              }}
            />
          {:else}
            <AppWindow class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {/if}
          <span class="min-w-0 flex-1 truncate">{app.name}</span>
        </DropdownMenu.Item>
      {/each}
    {:else if !hasPicker}
      <div class="px-2 py-1.5 text-xs text-muted-foreground" data-testid={`${testId}-open-none`}>
        {t('files.noOpenWithApp')}
      </div>
    {/if}
    {#if hasPicker}
      {#if apps.length > 0}<DropdownMenu.Separator />{/if}
      <!-- Windows: no enumeration, the OS「打开方式」dialog itself picks the app
           (and doubles as the recovery path for a type with no default app). -->
      <DropdownMenu.Item
        class="gap-2 px-2 py-1.5"
        onSelect={() => void openPicker()}
        data-testid={`${testId}-open-picker`}
      >
        <AppWindow class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate">{t('files.chooseApp')}</span>
      </DropdownMenu.Item>
    {/if}
  </DropdownMenu.Content>
{/snippet}

{#if variant === 'panel'}
  <div class="flex flex-wrap items-center justify-center gap-2" data-testid={testId}>
    <button
      type="button"
      class={panelButtonClass}
      disabled={!canReveal}
      title={canReveal ? t('files.openLocation') : t('settings.desktopOnly')}
      onclick={() => void reveal()}
      data-testid={`${testId}-reveal`}
    >
      <FolderOpen class="size-3.5" aria-hidden="true" />
      {t('files.openLocation')}
    </button>
    <div class={splitPanelShellClass}>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        disabled={!canOpen}
        title={canOpen ? t('files.open') : t('settings.desktopOnly')}
        onclick={() => void openDefault()}
        data-testid={`${testId}-open`}
      >
        <ExternalLink class="size-3.5" aria-hidden="true" />
        {t('files.open')}
      </button>
      <span class="h-4 w-px shrink-0 bg-border/60" aria-hidden="true"></span>
      <DropdownMenu.Root onOpenChange={(next) => next && void loadApps()}>
        <DropdownMenu.Trigger
          class="flex h-full items-center px-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          disabled={!canOpen}
          aria-label={t('files.openWith')}
          title={canOpen ? t('files.openWith') : t('settings.desktopOnly')}
          data-testid={`${testId}-open-menu-trigger`}
        >
          <ChevronDown class="size-3.5" aria-hidden="true" />
        </DropdownMenu.Trigger>
        {@render appMenu()}
      </DropdownMenu.Root>
    </div>
  </div>
{:else}
  <div class="flex shrink-0 items-center gap-0.5" data-testid={testId}>
    <button
      type="button"
      class={iconButtonClass}
      disabled={!canReveal}
      aria-label={t('files.openLocation')}
      title={canReveal ? t('files.openLocation') : t('settings.desktopOnly')}
      onclick={() => void reveal()}
      data-testid={`${testId}-reveal`}
    >
      <FolderOpen class="size-3.5" aria-hidden="true" />
    </button>
    <div class={splitShellClass}>
      <button
        type="button"
        class={iconButtonClass}
        disabled={!canOpen}
        aria-label={t('files.open')}
        title={canOpen ? t('files.open') : t('settings.desktopOnly')}
        onclick={() => void openDefault()}
        data-testid={`${testId}-open`}
      >
        <ExternalLink class="size-3.5" aria-hidden="true" />
      </button>
      <span class="h-3 w-px shrink-0 bg-border/60" aria-hidden="true"></span>
      <DropdownMenu.Root onOpenChange={(next) => next && void loadApps()}>
        <DropdownMenu.Trigger
          class="flex h-6 items-center px-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          disabled={!canOpen}
          aria-label={t('files.openWith')}
          title={canOpen ? t('files.openWith') : t('settings.desktopOnly')}
          data-testid={`${testId}-open-menu-trigger`}
        >
          <ChevronDown class="size-3" aria-hidden="true" />
        </DropdownMenu.Trigger>
        {@render appMenu()}
      </DropdownMenu.Root>
    </div>
  </div>
{/if}
