<script lang="ts">
  import { onMount } from 'svelte';
  import { AppError } from '@kepcup/shared';
  import { toast } from 'svelte-sonner';
  import { t, errorText } from '$lib/i18n';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import PluginFieldForm from '$lib/features/plugins/PluginFieldForm.svelte';
  import PluginIcon from '$lib/features/plugins/PluginIcon.svelte';
  import { Button } from '$lib/components/ui/button';

  /**
   * 扩展中心 → 插件卡「管理」的插件设置页（声明了 config.fields 的插件）：
   * 与 mail / mcp / im / 能力模型的管理视图同形——由 ExtensionInstalled 的
   * contentView 分支挂载，返回导航在宿主，这里只渲染设置表单本体。
   *
   * - 表单字段来自插件清单的 `config.fields`（宿主自动表单）；敏感字段值只进
   *   secrets（回显「已保存」占位），非敏感值回显明文供复制。
   * - 保存走 `plugins.saveConfig`（core 校验必填 / 类型 / min/max，失败留在本页改）。
   */

  let { pluginId }: { pluginId: string } = $props();

  const plugin = $derived(plugins.plugins.find((candidate) => candidate.id === pluginId) ?? null);

  let values = $state<Record<string, unknown>>({});
  /** 有存值 secret 的敏感字段键（表单占位「已保存」；core 永不回传敏感明文）。 */
  let storedKeys = $state<string[]>([]);
  let loading = $state(true);
  let saving = $state(false);

  function explain(error: unknown): string {
    if (error instanceof AppError) return errorText(error.code, error.message);
    return error instanceof Error ? error.message : String(error);
  }

  onMount(() => {
    void (async () => {
      try {
        const config = await plugins.loadConfig(pluginId);
        values = { ...config.values };
        storedKeys = config.storedSensitiveKeys;
      } catch (error) {
        toast.error(t('plugins.toast.failed', { reason: explain(error) }));
      } finally {
        loading = false;
      }
    })();
  });

  async function save(): Promise<void> {
    saving = true;
    try {
      await plugins.saveConfig(pluginId, values);
      toast.success(t('plugins.config.saved'));
    } catch (error) {
      // core 校验（必填 / 类型 / min/max）失败：表单留在本页改。
      toast.error(t('plugins.toast.failed', { reason: explain(error) }));
    } finally {
      saving = false;
    }
  }
</script>

<div class="rounded-xl border bg-card px-4 py-3.5 text-sm" data-testid="plugins-config-page">
  <div class="flex items-center gap-2">
    {#if plugin}
      <PluginIcon src={plugin.iconDataUri} label={plugin.name} class="size-7" />
      <span class="font-medium">{plugin.name}</span>
    {/if}
    <span class="ms-auto text-xs text-muted-foreground">{t('plugins.config.heading')}</span>
  </div>

  {#if loading}
    <p class="mt-3 text-xs text-muted-foreground">{t('apps.catalog.loading')}</p>
  {:else if plugin && plugin.configFields.length > 0}
    <div class="mt-3 border-t pt-3">
      <PluginFieldForm
        fields={plugin.configFields}
        bind:values
        idScope="plugins-config-page"
        storedSensitiveKeys={storedKeys}
      />
      <div class="mt-3 flex items-center justify-end">
        <Button
          size="sm"
          disabled={saving}
          onclick={() => void save()}
          data-testid="plugins-config-page-save"
        >
          {t('settings.save')}
        </Button>
      </div>
    </div>
  {:else}
    <p class="mt-3 text-xs text-muted-foreground">{t('plugins.config.empty')}</p>
  {/if}
</div>
