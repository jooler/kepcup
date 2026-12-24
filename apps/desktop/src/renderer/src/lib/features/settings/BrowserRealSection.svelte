<script lang="ts">
  import { onMount } from 'svelte';
  import { toast } from 'svelte-sonner';
  import type {
    RealBrowserCreatePairingOutput,
    RealBrowserRelayStatus,
    SettingValues,
  } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { applySettingItem } from '$lib/features/settings-card/apply';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';

  /**
   * 真实浏览器（可选驱动，docs/design/69-real-browser-driver.md）设置卡 / 设置页区块：
   * 全局安全开关（user-only，走设置目录条目 `browser.real-driver`，经 settings.items.apply
   * 条目级 CAS 写入）+ 允许域名白名单 + 本地 loopback relay 配对状态 / 生成一次性配对码 /
   * 重置配对 + 风险提示。默认关闭 = 内置 Electron BrowserHost。
   *
   * 配对状态与操作经 app RPC `browserReal.status / createPairing / resetPairing` 转调端口 B
   * 的 `realBrowser.*`（主进程本地 relay）。配对码只在这里展示一次（5 分钟、一次性），
   * 不写日志；状态接口只报是否已配对 / 扩展名与在线状态。
   */

  let {
    embedded = false,
    prefill: _prefill = null,
    messageId,
    onSaved,
  }: {
    /** 对话内设置卡：不渲染「保存」按钮（开关即存，文本在失焦时提交）。 */
    embedded?: boolean;
    prefill?: SettingValues | null;
    messageId?: string | undefined;
    onSaved?: () => void;
  } = $props();

  let enabled = $state(false);
  let origins = $state('');
  let busy = $state(false);
  let pairingBusy = $state(false);
  let status = $state<RealBrowserRelayStatus | null>(null);
  let statusError = $state<string | null>(null);
  let pairing = $state<RealBrowserCreatePairingOutput | null>(null);
  let seeded = false;

  // 设置快照到达 / 外部变更时同步控件（保存后刷新回到已存值）。
  $effect(() => {
    const settings = settingsStore.settings;
    if (settings === null) return;
    if (!seeded || !busy) {
      enabled = settings.browserRealEnabled === true;
      origins = settings.browserRealAllowedOrigins ?? '';
      seeded = true;
    }
  });

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function save(nextEnabled: boolean, nextOrigins: string): Promise<void> {
    busy = true;
    try {
      const values: SettingValues = { enabled: nextEnabled, allowedOrigins: nextOrigins };
      await applySettingItem({
        itemId: 'browser.real-driver',
        values,
        expected: null,
        ...(messageId !== undefined ? { messageId } : {}),
      });
      await settingsStore.refresh().catch(() => undefined);
      onSaved?.();
    } catch (error) {
      toast.error(t('browserReal.saveFailed', { error: errorText(error) }));
      const settings = settingsStore.settings;
      if (settings !== null) {
        enabled = settings.browserRealEnabled === true;
        origins = settings.browserRealAllowedOrigins ?? '';
      }
    } finally {
      busy = false;
    }
  }

  async function onToggle(checked: boolean): Promise<void> {
    enabled = checked;
    await save(checked, origins);
  }

  async function refreshStatus(): Promise<void> {
    try {
      status = (await core.call('browserReal.status')) as RealBrowserRelayStatus;
      statusError = null;
      if (pairing !== null && pairing.expiresAt <= Date.now()) pairing = null;
    } catch (error) {
      statusError = errorText(error);
    }
  }

  async function createPairing(): Promise<void> {
    pairingBusy = true;
    try {
      pairing = (await core.call('browserReal.createPairing')) as RealBrowserCreatePairingOutput;
      await refreshStatus();
    } catch (error) {
      toast.error(t('settingCard.actionFailed', { error: errorText(error) }));
    } finally {
      pairingBusy = false;
    }
  }

  async function resetPairing(): Promise<void> {
    pairingBusy = true;
    try {
      await core.call('browserReal.resetPairing');
      pairing = null;
      await refreshStatus();
      toast.success(t('browserReal.pairingReset'));
    } catch (error) {
      toast.error(t('settingCard.actionFailed', { error: errorText(error) }));
    } finally {
      pairingBusy = false;
    }
  }

  onMount(() => {
    void refreshStatus();
    const timer = setInterval(() => void refreshStatus(), 3000);
    return () => clearInterval(timer);
  });

  const portText = $derived(
    status !== null && status.listening && status.port > 0
      ? t('browserReal.relayRunning', { port: status.port })
      : t('browserReal.relayNotStarted'),
  );
  const pairingExpiresText = $derived(
    pairing === null
      ? ''
      : new Date(pairing.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  );
</script>

<section class="space-y-4" data-testid="browser-real-section">
  <div class="space-y-1">
    <label class="flex items-start gap-2 text-sm">
      <Checkbox
        checked={enabled}
        disabled={busy}
        onCheckedChange={(value) => void onToggle(value === true)}
        data-testid="browser-real-enabled"
      />
      <span class="grid gap-0.5">
        <span class="font-medium">{t('browserReal.enable')}</span>
        <span class="text-xs text-muted-foreground">{t('browserReal.enableHint')}</span>
      </span>
    </label>
  </div>

  <div class="space-y-1">
    <label class="text-sm font-medium" for="browser-real-origins">
      {t('browserReal.allowedOrigins')}
    </label>
    <textarea
      id="browser-real-origins"
      class="min-h-16 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
      rows="3"
      spellcheck="false"
      placeholder="example.com, docs.example.org"
      bind:value={origins}
      onblur={() => {
        if (!busy) void save(enabled, origins);
      }}
      data-testid="browser-real-origins"></textarea>
    <p class="text-xs text-muted-foreground">{t('browserReal.allowedOriginsHint')}</p>
    {#if !embedded}
      <div>
        <Button
          size="sm"
          disabled={busy}
          onclick={() => void save(enabled, origins)}
          data-testid="browser-real-save"
        >
          {t('browserReal.save')}
        </Button>
      </div>
    {/if}
  </div>

  <div class="space-y-2 rounded-lg border p-3" data-testid="browser-real-relay">
    <div class="flex items-center justify-between gap-2">
      <span class="text-sm font-medium">{t('browserReal.relay')}</span>
      <span class="text-xs text-muted-foreground" data-testid="browser-real-relay-state">
        {portText}
      </span>
    </div>
    {#if statusError !== null}
      <p class="text-xs text-destructive" data-testid="browser-real-status-error">{statusError}</p>
    {:else if status !== null}
      <div class="grid gap-1 text-xs text-muted-foreground" data-testid="browser-real-status">
        <span data-testid="browser-real-paired">
          {status.paired ? t('browserReal.paired') : t('browserReal.unpaired')} ·
          {status.connected ? t('browserReal.online') : t('browserReal.offline')}
        </span>
        {#if status.extension !== null}
          <span data-testid="browser-real-extension">
            {t('browserReal.extension', {
              name: status.extension.name,
              version: status.extension.version,
            })}
          </span>
        {/if}
      </div>
    {/if}
    <div class="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="secondary"
        disabled={pairingBusy}
        onclick={() => void createPairing()}
        data-testid="browser-real-create-pairing"
      >
        {t('browserReal.createPairing')}
      </Button>
      <Button
        size="sm"
        variant="secondary"
        disabled={pairingBusy}
        onclick={() => void resetPairing()}
        data-testid="browser-real-reset-pairing"
      >
        {t('browserReal.resetPairing')}
      </Button>
    </div>
    {#if pairing !== null}
      <div class="space-y-1 rounded-md bg-muted p-2" data-testid="browser-real-pairing">
        <p class="text-xs text-muted-foreground">
          {t('browserReal.pairingExpires', { time: pairingExpiresText })}
        </p>
        <code class="block font-mono text-xs break-all" data-testid="browser-real-pairing-code"
          >{pairing.code}</code
        >
      </div>
    {/if}
    <p class="text-xs text-muted-foreground">{t('browserReal.pairingHint')}</p>
  </div>

  <div class="space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
    <p class="text-sm font-medium">{t('browserReal.riskTitle')}</p>
    <p class="text-xs text-muted-foreground">{t('browserReal.riskBody')}</p>
  </div>
</section>
