<script lang="ts">
  import { onMount } from 'svelte';
  import { Server } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import {
    AppError,
    type PluginFieldSummary,
    type PluginInstanceSummary,
    type SshHostSummary,
  } from '@kepcup/shared';
  import { t, errorText } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import PluginFieldForm from '$lib/features/plugins/PluginFieldForm.svelte';
  import {
    initialSshHostValues,
    sshHostAuthLabelKey,
    sshHostCreatePayload,
    sshHostListFacts,
    sshHostFormFieldTextKeys,
    sshHostsForPlugin,
    sshHostUpdatePayload,
    toggleClearSensitiveKey,
    validateSshHostForm,
  } from './ssh-host-form';

  /**
   * 扩展中心「已安装 → SSH 运维 → 管理」（D152 Phase 1B，65 号文档 §5.2 / §5.3）：
   * 主机列表 + 添加 / 编辑 / 删除。主机字段由 core 的 `ssh-host` kind 内置，表单复用
   * 通用 `PluginFieldForm`；敏感值只显示「已设置」占位，可显式清除（`clearSecrets`），
   * 永不回显。
   *
   * Phase 1 不做测试连接 / 指纹 / 跳板 / Bot 绑定：创建不联网，列表只展示
   * `verified_at` 徽标（未验证 / 已验证），不展示 fingerprint、publicKey 或 known_hosts。
   */

  let {
    embedded = false,
    pluginId,
  }: { embedded?: boolean; pluginId: string } = $props();

  let instances = $state<PluginInstanceSummary[]>([]);
  let hosts = $state<SshHostSummary[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);

  let view = $state<'list' | 'add' | 'edit'>('list');
  let editTarget = $state<PluginInstanceSummary | null>(null);
  let values = $state<Record<string, unknown>>({});
  let clearSecrets = $state<string[]>([]);
  let busy = $state(false);
  let formError = $state('');
  let deleteTarget = $state<PluginInstanceSummary | null>(null);
  let deleteBusy = $state(false);

  const plugin = $derived(plugins.plugins.find((candidate) => candidate.id === pluginId) ?? null);
  const fields = $derived(plugin?.instanceFields ?? []);
  const sensitiveKeys = $derived(
    fields.filter((field) => field.sensitive === true).map((field) => field.key),
  );
  const storedKeys = $derived(editTarget?.storedSensitiveKeys ?? []);
  /** 只认 `kind: 'ssh-host'` 的实例（同插件将来可能还有其他实例 kind）。 */
  const sshInstances = $derived(instances.filter((instance) => instance.kind === 'ssh-host'));

  /** core 内置字段的标题 / 说明是核心派生中文；表单按 key 映射成当前语言。 */
  const localizedFields = $derived.by(() =>
    fields.map((field) => {
      const text = sshHostFormFieldTextKeys(field.key);
      if (text === null) return field;
      return { ...field, title: t(text.title), description: t(text.description) };
    }),
  );

  function explain(error: unknown): string {
    if (error instanceof AppError) return errorText(error.code, error.message);
    return error instanceof Error && error.message.length > 0 ? error.message : String(error);
  }

  async function reload(): Promise<void> {
    loading = true;
    try {
      const [hostResult, instanceResult] = await Promise.all([
        core.call('ssh.hosts.list', undefined) as Promise<{ hosts: SshHostSummary[] }>,
        core.call('plugins.instances.list', { pluginId }) as Promise<{
          instances: PluginInstanceSummary[];
        }>,
      ]);
      const sshHostInstances = instanceResult.instances.filter(
        (instance) => instance.kind === 'ssh-host',
      );
      instances = sshHostInstances;
      hosts = sshHostsForPlugin(
        hostResult.hosts,
        sshHostInstances.map((instance) => instance.id),
      );
      loadError = null;
    } catch (error) {
      loadError = explain(error);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    // 失败由 plugins store 记录在 `plugins.loadError`（组件显示错误 + 重试），不吞掉。
    void plugins.load();
    void reload();
    return core.onEvent('plugins.changed', () => {
      void reload();
    });
  });

  /**
   * SSH 下拉选项本地化：`auth_method` 的 `private_key` / `password` 显示为「私钥」/
   * 「密码」；其它字段（未来新增的 options 字段）回退原值。
   */
  function optionText(field: PluginFieldSummary, option: string): string {
    return field.key === 'auth_method' ? t(sshHostAuthLabelKey(option)) : option;
  }

  function hostOf(instanceId: string): SshHostSummary | null {
    return hosts.find((host) => host.instanceId === instanceId) ?? null;
  }

  function openAdd(): void {
    editTarget = null;
    values = initialSshHostValues(null);
    clearSecrets = [];
    formError = '';
    view = 'add';
  }

  function openEdit(instance: PluginInstanceSummary): void {
    editTarget = instance;
    values = initialSshHostValues(hostOf(instance.id));
    clearSecrets = [];
    formError = '';
    view = 'edit';
  }

  /** 清除 / 撤销：加入或移出 `clearSecrets`；标记清除时同时清空输入框。 */
  function toggleClear(key: string): void {
    const clearing = clearSecrets.includes(key);
    clearSecrets = toggleClearSensitiveKey(clearSecrets, key, !clearing);
    if (!clearing) values = { ...values, [key]: '' };
  }

  // 用户在已标记清除的输入框里重新输入 = 改主意：自动移出 clearSecrets（保留新值）。
  $effect(() => {
    if (clearSecrets.length === 0) return;
    const remaining = clearSecrets.filter((key) => {
      const raw = values[key];
      if (typeof raw === 'string') return raw.trim() === '';
      return raw === undefined || raw === null;
    });
    if (remaining.length !== clearSecrets.length) clearSecrets = remaining;
  });

  async function save(): Promise<void> {
    // 与按钮 disabled 双保险：程序化 / 隐式提交也不能在插件未装载或停用时写入。
    if (plugin === null || !plugin.enabled) return;
    formError = '';
    const errorKey = validateSshHostForm(values, storedKeys, clearSecrets);
    if (errorKey !== null) {
      formError = t(errorKey);
      return;
    }
    busy = true;
    try {
      if (editTarget === null) {
        await core.call(
          'plugins.instances.create',
          sshHostCreatePayload(pluginId, values, sensitiveKeys),
        );
        toast.success(t('ssh.list.added'));
      } else {
        await core.call(
          'plugins.instances.update',
          sshHostUpdatePayload(editTarget.id, values, sensitiveKeys, clearSecrets),
        );
        toast.success(t('ssh.list.updated'));
      }
      await reload();
      view = 'list';
      editTarget = null;
    } catch (error) {
      formError = explain(error);
      toast.error(formError);
    } finally {
      busy = false;
    }
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget;
    if (target === null) return;
    deleteBusy = true;
    try {
      await core.call('plugins.instances.delete', { id: target.id });
      deleteTarget = null;
      if (editTarget?.id === target.id) {
        editTarget = null;
        view = 'list';
      }
      await reload();
    } catch (error) {
      toast.error(explain(error));
    } finally {
      deleteBusy = false;
    }
  }
</script>

<div
  class={embedded ? 'min-w-0 pt-3' : 'min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 pr-0.5'}
  data-testid="extension-ssh-hosts"
>
  {#if view === 'list'}
    <div class="mb-3 flex items-start justify-between gap-2">
      <div class="min-w-0">
        <h2 class="text-sm font-medium">{t('ssh.list.title')}</h2>
        <p class="text-xs text-muted-foreground">{t('ssh.list.intro')}</p>
      </div>
      <Button
        size="sm"
        disabled={plugin === null || !plugin.enabled}
        onclick={openAdd}
        data-testid="ssh-hosts-add"
      >
        {t('ssh.list.add')}
      </Button>
    </div>

    {#if !plugins.loaded && plugins.loading}
      <p class="px-0.5 text-xs text-muted-foreground" data-testid="ssh-hosts-plugin-loading">
        {t('apps.catalog.loading')}
      </p>
    {:else if plugins.loadError !== null}
      <div
        class="rounded-xl border border-dashed px-4 py-6 text-center text-sm"
        data-testid="ssh-hosts-plugin-error"
      >
        <p class="text-destructive">
          {t('plugins.loadFailed', { reason: plugins.loadError })}
        </p>
        <Button
          size="sm"
          variant="outline"
          class="mt-2"
          disabled={plugins.loading}
          onclick={() => void plugins.load(true)}
          data-testid="ssh-hosts-plugin-retry"
        >
          {t('ssh.list.retry')}
        </Button>
      </div>
    {:else if plugin === null && plugins.loaded}
      <div
        class="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground"
        data-testid="ssh-hosts-no-plugin"
      >
        <p>{t('ssh.list.noPlugin')}</p>
      </div>
    {:else if plugin === null}
      <p class="px-0.5 text-xs text-muted-foreground">{t('apps.catalog.loading')}</p>
    {:else}
      {#if !plugin.enabled}
        <div
          class="mb-3 rounded-xl border border-dashed px-4 py-3 text-center text-sm text-muted-foreground"
          data-testid="ssh-hosts-plugin-disabled"
        >
          <p>{t('ssh.list.pluginDisabled', { plugin: plugin.name })}</p>
        </div>
      {/if}
      {#if loadError !== null}
        <div
          class="rounded-xl border border-dashed px-4 py-6 text-center text-sm"
          data-testid="ssh-hosts-error"
        >
          <p class="text-destructive">{t('ssh.list.loadFailed', { reason: loadError })}</p>
          <Button
            size="sm"
            variant="outline"
            class="mt-2"
            disabled={loading}
            onclick={() => void reload()}
            data-testid="ssh-hosts-retry"
          >
            {t('ssh.list.retry')}
          </Button>
        </div>
      {:else if sshInstances.length === 0 && loading}
        <p class="px-0.5 text-xs text-muted-foreground" data-testid="ssh-hosts-loading">
          {t('apps.catalog.loading')}
        </p>
      {:else if sshInstances.length === 0}
        <div
          class="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground"
          data-testid="ssh-hosts-empty"
        >
          <Server class="mx-auto mb-2 size-5" aria-hidden="true" />
          <p>{t('ssh.list.empty')}</p>
        </div>
      {:else}
        <ul class="space-y-2">
          {#each sshInstances as instance (instance.id)}
            {@const host = hostOf(instance.id)}
            {@const facts = host === null ? null : sshHostListFacts(host)}
            <li>
              <button
                type="button"
                class="flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left text-sm hover:bg-accent/40"
                onclick={() => openEdit(instance)}
                data-testid={`ssh-host-${instance.id}`}
              >
                <span class="min-w-0">
                  <span class="block truncate font-medium">{facts?.label ?? instance.title}</span>
                  <span class="block truncate text-xs text-muted-foreground">
                    {facts?.endpoint ?? '—'}
                  </span>
                </span>
                {#if facts !== null}
                  <span class="flex shrink-0 flex-wrap items-center justify-end gap-1.5 text-xs">
                    <span class="text-muted-foreground">{t(facts.authLabelKey)}</span>
                    <Badge
                      variant={facts.verifiedLabelKey === 'ssh.status.verified'
                        ? 'secondary'
                        : 'outline'}
                      data-testid={`ssh-host-verified-${instance.id}`}
                    >
                      {t(facts.verifiedLabelKey)}
                    </Badge>
                  </span>
                {/if}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  {:else}
    <div class="space-y-3" data-testid={`ssh-host-${view}-view`}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="-ml-2 gap-1"
        onclick={() => {
          view = 'list';
          editTarget = null;
        }}
        data-testid="ssh-host-back"
      >
        {t('ssh.list.back')}
      </Button>
      <div>
        <h2 class="text-sm font-medium">
          {view === 'add' ? t('ssh.list.add') : t('ssh.list.edit')}
        </h2>
        <p class="text-xs text-muted-foreground">{t('ssh.list.intro')}</p>
        {#if view === 'edit'}
          <p class="mt-1 text-xs text-muted-foreground">{t('ssh.form.storedPlaceholder')}</p>
        {/if}
      </div>

      {#if plugin === null}
        <p class="text-sm text-muted-foreground">{t('ssh.list.noPlugin')}</p>
      {:else if localizedFields.length === 0}
        <p class="text-xs text-muted-foreground">{t('apps.catalog.loading')}</p>
      {:else}
        {#if !plugin.enabled}
          <p class="text-sm text-muted-foreground" data-testid="ssh-host-plugin-disabled">
            {t('ssh.list.pluginDisabled', { plugin: plugin.name })}
          </p>
        {/if}
        <form
          class="space-y-3"
          onsubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          data-testid={`ssh-host-${view}-form`}
        >
          <PluginFieldForm
            fields={localizedFields}
            bind:values
            idScope={`ssh-host-${view}`}
            testid={`ssh-host-${view}-fields`}
            storedSensitiveKeys={storedKeys}
            onClearSensitive={toggleClear}
            clearedSensitiveKeys={clearSecrets}
            optionText={optionText}
          />
          {#if formError !== ''}
            <p class="text-sm text-destructive" data-testid="ssh-host-form-error">{formError}</p>
          {/if}
          <div class="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              disabled={busy || !plugin.enabled}
              data-testid="ssh-host-save"
            >
              {busy ? t('ssh.list.saving') : t('ssh.list.save')}
            </Button>
            {#if view === 'edit' && editTarget !== null}
              <Button
                type="button"
                variant="outline"
                disabled={busy || deleteBusy}
                onclick={() => (deleteTarget = editTarget)}
                data-testid="ssh-host-delete"
              >
                {t('ssh.list.delete')}
              </Button>
            {/if}
          </div>
        </form>
      {/if}
    </div>
  {/if}
</div>

<Dialog
  open={deleteTarget !== null}
  onOpenChange={(next) => {
    if (!next && !deleteBusy) deleteTarget = null;
  }}
>
  <DialogContent class="sm:max-w-md" data-testid="ssh-host-delete-dialog">
    <DialogHeader>
      <DialogTitle>{t('ssh.list.deleteConfirmTitle')}</DialogTitle>
      <DialogDescription>
        {deleteTarget === null
          ? ''
          : t('ssh.list.deleteConfirmBody', {
              name: hostOf(deleteTarget.id)?.label ?? deleteTarget.title,
            })}
      </DialogDescription>
    </DialogHeader>
    <div class="flex items-center gap-2">
      <Button
        size="sm"
        variant="destructive"
        disabled={deleteBusy}
        onclick={() => void confirmDelete()}
        data-testid="ssh-host-delete-confirm"
      >
        {t('ssh.list.deleteConfirmYes')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={deleteBusy}
        onclick={() => (deleteTarget = null)}
      >
        {t('plugins.cancel')}
      </Button>
    </div>
  </DialogContent>
</Dialog>
