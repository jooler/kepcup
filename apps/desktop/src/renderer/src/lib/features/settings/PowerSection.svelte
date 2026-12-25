<script lang="ts">
  import { onMount } from 'svelte';
  import type { PowerHostActionResult, PowerHostStatus } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { ENDPOINT_KIND, endpointSupports } from '$lib/features/web-shell/endpoint';
  import SettingsCatalogFields from './SettingsCatalogFields.svelte';

  /**
   * 设置页「电源控制」分区（docs/design/70-macos-power-helper.md）。
   *
   * - 上方开关走设置目录条目 `power.control`（user-only、默认关闭）：开启即视为
   *   用户一次性预授权，Bot 任务里关机 / 重启 / 休眠不再弹应用内审批卡。
   * - macOS：安装 root LaunchDaemon helper；Linux：一次性安装 polkit 规则（pkexec 一次
   *   管理员授权）；Windows：系统自带 shutdown.exe / rundll32.exe，无需安装。
   *   运行期三种平台都不弹任何系统授权框或确认框（无人值守场景）。
   * - 远程 web 端点没有本机电源执行器，整段只提示桌面端使用；不支持的平台显示提示。
   */

  const webEndpoint = ENDPOINT_KIND !== 'desktop' || !endpointSupports('power-control');

  type Busy = 'install' | 'uninstall' | 'cancel' | 'refresh' | null;

  let status = $state<PowerHostStatus | null>(null);
  let busy = $state<Busy>(null);
  let error = $state<string | null>(null);

  function errorText(value: unknown): string {
    return value instanceof Error ? value.message : String(value);
  }

  async function refresh(silent = false): Promise<void> {
    if (webEndpoint || !window.kepcup?.powerStatus) return;
    if (!silent) busy = 'refresh';
    try {
      status = await window.kepcup.powerStatus();
    } catch (err) {
      error = errorText(err);
    } finally {
      if (!silent) busy = null;
    }
  }

  async function runAction(
    action: 'install' | 'uninstall' | 'cancel',
    call: (() => Promise<PowerHostActionResult>) | undefined,
  ): Promise<void> {
    if (call === undefined) return;
    busy = action;
    error = null;
    try {
      const result = await call();
      status = result.status;
      if (!result.ok) error = result.error?.message ?? t('settings.powerErrorUnknown');
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = null;
    }
  }

  function install(): Promise<void> {
    return runAction('install', window.kepcup?.powerInstall?.bind(window.kepcup));
  }

  function uninstall(): Promise<void> {
    return runAction('uninstall', window.kepcup?.powerUninstall?.bind(window.kepcup));
  }

  function cancelPending(): Promise<void> {
    return runAction('cancel', window.kepcup?.powerCancel?.bind(window.kepcup));
  }

  function pendingActionLabel(action: 'shutdown' | 'restart'): string {
    return action === 'shutdown'
      ? t('settings.powerPendingShutdown')
      : t('settings.powerPendingRestart');
  }

  function formatTime(epochMs: number): string {
    try {
      return new Date(epochMs).toLocaleString(undefined, {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
    } catch {
      return new Date(epochMs).toISOString();
    }
  }

  onMount(() => {
    if (webEndpoint) return;
    void refresh(true);
    // 待执行的关机 / 重启在执行器侧独立计时；定期刷新状态即可看到最新计划与取消结果。
    const timer = setInterval(() => {
      if (busy === null) void refresh(true);
    }, 3000);
    return () => clearInterval(timer);
  });
</script>

<div class="space-y-3">
  <div>
    <h3 class="text-base font-medium">{t('settings.powerSectionTitle')}</h3>
    <p class="mt-1 text-sm text-muted-foreground">{t('settings.powerSectionHint')}</p>
  </div>

  {#if webEndpoint}
    <p
      class="rounded-lg border border-dashed p-3 text-sm text-muted-foreground"
      data-testid="power-web-hint"
    >
      {t('settings.powerWebOnlyHint')}
    </p>
  {:else if status === null}
    <p class="text-sm text-muted-foreground" data-testid="power-loading">
      {t('settings.powerLoading')}
    </p>
  {:else if !status.supported}
    <p
      class="rounded-lg border border-dashed p-3 text-sm text-muted-foreground"
      data-testid="power-mac-only-hint"
    >
      {t('settings.powerMacOnlyHint')}
    </p>
  {:else}
    <SettingsCatalogFields itemIds={['power.control']} />

    {#if status.platform === 'win32'}
      <div class="space-y-2 rounded-lg border p-3" data-testid="power-helper-panel">
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm">{t('settings.powerWindowsTitle')}</span>
          <span
            class="text-xs {status.available ? 'text-emerald-600' : 'text-destructive'}"
            data-testid="power-helper-running-state"
          >
            {status.available
              ? t('settings.powerWindowsReady')
              : t('settings.powerWindowsUnavailable')}
          </span>
        </div>

        {#if status.error}
          <p class="text-xs text-destructive" data-testid="power-status-error">{status.error}</p>
        {/if}

        {#if status.pending}
          <div
            class="flex items-center justify-between gap-2 rounded-md border p-2"
            data-testid="power-pending"
          >
            <span class="text-sm">
              {t('settings.powerPending', {
                action: pendingActionLabel(status.pending.action),
                time: formatTime(status.pending.executeAt),
              })}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onclick={() => void cancelPending()}
            >
              {busy === 'cancel' ? t('settings.powerCancelling') : t('settings.powerCancelPending')}
            </Button>
          </div>
        {/if}

        <div class="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onclick={() => void refresh(false)}
          >
            {t('settings.powerRefresh')}
          </Button>
        </div>

        <p class="text-xs text-muted-foreground" data-testid="power-install-hint">
          {t('settings.powerWindowsHint')}
        </p>

        {#if error}
          <p class="text-xs text-destructive" data-testid="power-action-error">{error}</p>
        {/if}
      </div>
    {:else if status.platform === 'linux'}
      <div class="space-y-2 rounded-lg border p-3" data-testid="power-helper-panel">
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm">{t('settings.powerLinuxTitle')}</span>
          <span
            class="text-xs {status.helperInstalled ? 'text-emerald-600' : 'text-muted-foreground'}"
            data-testid="power-helper-installed-state"
          >
            {status.helperInstalled
              ? t('settings.powerLinuxRuleInstalled')
              : t('settings.powerLinuxRuleNotInstalled')}
          </span>
        </div>

        <div class="flex items-center justify-between gap-2">
          <span class="text-sm">{t('settings.powerHelperRunningLabel')}</span>
          <span
            class="text-xs {status.available ? 'text-emerald-600' : 'text-destructive'}"
            data-testid="power-helper-running-state"
          >
            {status.available
              ? t('settings.powerLinuxAvailable')
              : t('settings.powerLinuxUnavailable')}
          </span>
        </div>

        {#if status.error}
          <p class="text-xs text-destructive" data-testid="power-status-error">{status.error}</p>
        {/if}

        {#if status.pending}
          <div
            class="flex items-center justify-between gap-2 rounded-md border p-2"
            data-testid="power-pending"
          >
            <span class="text-sm">
              {t('settings.powerPending', {
                action: pendingActionLabel(status.pending.action),
                time: formatTime(status.pending.executeAt),
              })}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onclick={() => void cancelPending()}
            >
              {busy === 'cancel' ? t('settings.powerCancelling') : t('settings.powerCancelPending')}
            </Button>
          </div>
        {/if}

        <div class="flex flex-wrap items-center gap-2">
          {#if !status.helperInstalled}
            <Button
              size="sm"
              disabled={busy !== null || !status.helperBundled}
              onclick={() => void install()}
            >
              {busy === 'install'
                ? t('settings.powerLinuxInstalling')
                : t('settings.powerLinuxInstall')}
            </Button>
          {:else}
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onclick={() => void uninstall()}
            >
              {busy === 'uninstall'
                ? t('settings.powerLinuxUninstalling')
                : t('settings.powerLinuxUninstall')}
            </Button>
          {/if}
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onclick={() => void refresh(false)}
          >
            {t('settings.powerRefresh')}
          </Button>
        </div>

        {#if !status.helperInstalled}
          <p class="text-xs text-muted-foreground" data-testid="power-install-hint">
            {t('settings.powerLinuxInstallHint')}
          </p>
          <p class="text-xs text-muted-foreground">{t('settings.powerLinuxRuleMissingHint')}</p>
        {/if}

        {#if error}
          <p class="text-xs text-destructive" data-testid="power-action-error">{error}</p>
        {/if}
      </div>
    {:else}
      <div class="space-y-2 rounded-lg border p-3" data-testid="power-helper-panel">
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm">{t('settings.powerHelperTitle')}</span>
          <span
            class="text-xs {status.helperInstalled ? 'text-emerald-600' : 'text-muted-foreground'}"
            data-testid="power-helper-installed-state"
          >
            {status.helperInstalled
              ? t('settings.powerHelperInstalled')
              : t('settings.powerHelperNotInstalled')}
          </span>
        </div>

        {#if !status.helperBundled}
          <p class="text-xs text-destructive" data-testid="power-helper-missing">
            {t('settings.powerHelperMissingBuild')}
          </p>
        {/if}

        {#if status.helperInstalled}
          <div class="flex items-center justify-between gap-2">
            <span class="text-sm">{t('settings.powerHelperRunningLabel')}</span>
            <span
              class="text-xs {status.helperRunning ? 'text-emerald-600' : 'text-destructive'}"
              data-testid="power-helper-running-state"
            >
              {status.helperRunning
                ? t('settings.powerHelperRunning', { version: status.helperVersion ?? '' })
                : t('settings.powerHelperStopped')}
            </span>
          </div>
        {/if}

        {#if status.error}
          <p class="text-xs text-destructive" data-testid="power-status-error">{status.error}</p>
        {/if}

        {#if status.pending}
          <div
            class="flex items-center justify-between gap-2 rounded-md border p-2"
            data-testid="power-pending"
          >
            <span class="text-sm">
              {t('settings.powerPending', {
                action: pendingActionLabel(status.pending.action),
                time: formatTime(status.pending.executeAt),
              })}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onclick={() => void cancelPending()}
            >
              {busy === 'cancel' ? t('settings.powerCancelling') : t('settings.powerCancelPending')}
            </Button>
          </div>
        {/if}

        <div class="flex flex-wrap items-center gap-2">
          {#if !status.helperInstalled}
            <Button
              size="sm"
              disabled={busy !== null || !status.helperBundled}
              onclick={() => void install()}
            >
              {busy === 'install' ? t('settings.powerInstalling') : t('settings.powerInstall')}
            </Button>
          {:else}
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onclick={() => void uninstall()}
            >
              {busy === 'uninstall'
                ? t('settings.powerUninstalling')
                : t('settings.powerUninstall')}
            </Button>
          {/if}
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onclick={() => void refresh(false)}
          >
            {t('settings.powerRefresh')}
          </Button>
        </div>

        {#if !status.helperInstalled}
          <p class="text-xs text-muted-foreground" data-testid="power-install-hint">
            {t('settings.powerInstallHint')}
          </p>
        {/if}

        {#if error}
          <p class="text-xs text-destructive" data-testid="power-action-error">{error}</p>
        {/if}
      </div>
    {/if}

    <div class="space-y-1 rounded-lg border border-dashed p-3" data-testid="power-risk-note">
      <p class="text-sm font-medium">{t('settings.powerRiskTitle')}</p>
      <p class="text-xs text-muted-foreground">{t('settings.powerRiskBody')}</p>
    </div>
  {/if}
</div>
