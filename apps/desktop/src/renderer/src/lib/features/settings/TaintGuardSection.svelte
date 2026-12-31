<script lang="ts">
  import { errorText, t } from '$lib/i18n';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { toast } from 'svelte-sonner';
  import { Checkbox } from '$lib/components/ui/checkbox';

  /**
   * 连接应用污点防护开关（D73 P2，设置 → 通用 → 「连接应用污点防护」）。
   * 默认开启：员工读过连接应用的数据后，外发通道按规则确认。
   * 设置页与对话内设置卡（`connections.taint-guard`，`embedded`）共用这一块。
   */
  let {
    embedded = false,
    onSaved,
  }: {
    embedded?: boolean;
    onSaved?: () => void;
  } = $props();

  let taintGuard = $state(true);
  $effect(() => {
    const settings = settingsStore.settings;
    if (settings) taintGuard = settings.apps.taintGuard;
  });

  async function toggleTaintGuard(checked: boolean): Promise<void> {
    const current = settingsStore.settings;
    if (!current) return;
    try {
      await settingsStore.update({ apps: { ...current.apps, taintGuard: checked } });
      onSaved?.();
    } catch (error) {
      // 保存失败：开关回到已存的值，并提示原因。
      taintGuard = current.apps.taintGuard;
      toast.error(
        errorText(
          (error as { code?: string } | null)?.code,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }
</script>

<label class="flex items-start gap-3" data-testid="settings-taint-guard-row">
  <Checkbox
    bind:checked={taintGuard}
    onCheckedChange={(checked) => void toggleTaintGuard(checked === true)}
    data-testid="settings-taint-guard"
  />
  <span class="grid gap-0.5">
    <span class="text-sm font-medium">{t('settings.taintGuard')}</span>
    <span class="text-xs text-muted-foreground">{t('settings.taintGuardHint')}</span>
  </span>
</label>
{#if embedded}
  <span class="hidden" aria-hidden="true">{t('settings.taintGuard')}</span>
{/if}
