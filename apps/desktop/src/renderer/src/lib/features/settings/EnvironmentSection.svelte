<script lang="ts">
  import type {
    DiagnosticsOutput,
    EnvInstall,
    SettingFieldSpec,
    SettingItem,
    SettingValues,
    SystemInfoOutput,
  } from '@kepcup/shared';
  import { getSettingItem } from '@kepcup/shared';
  import { settingFieldHint, settingFieldText, settingItemText, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { core } from '$lib/rpc/client.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { environmentStore } from '$lib/stores/environment.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { applySettingItem } from '$lib/features/settings-card/apply';
  import { buildEnvironmentReport, environmentHasError } from './environment-report';
  import { nodeRuntimeView, type NodeRuntimeSourceKey } from './node-runtime-view';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';

  /**
   * 环境页的工具链：已安装列表、重新检测、失败项重装、卸载确认。
   * `embedded`：对话内设置卡只露出列表、重新检测、失败项重装。卸载是破坏性操作，
   * 留在设置页。安装仍走原来的环境审批，卡片里不另做安装表单。
   * user-only 没有预填，`prefill` 收下但不用来填任何东西。重新检测或重装成功后 `onSaved`。
   */
  let {
    embedded = false,
    prefill: _prefill = null,
    onSaved,
  }: {
    /** 对话内设置卡。设置页不传。 */
    embedded?: boolean;
    /** 空白卡不采用。保留参数以对齐其它嵌入组件的调用形状。 */
    prefill?: SettingValues | null;
    /** 重新检测或重装成功后通知设置卡结卡。 */
    onSaved?: () => void;
  } = $props();

  let confirmRemove = $state<EnvInstall | null>(null);
  let removeDialogOpen = $state(false);
  let removing = $state(false);
  let checking = $state(false);
  let asking = $state(false);

  /**
   * 「Node.js 运行时」行（「插件需要 node」根因修复）：状态来自 `environment.list` /
   * `environment.recheck` 的 `runtimes`（见 environmentStore），路径配置读设置目录条目
   * `environment.node`（user-only）。页内已有的「重新检测」同时刷新这一行。
   */
  const NODE_ITEM_ID = 'environment.node';
  const nodeItem: SettingItem | null = getSettingItem(NODE_ITEM_ID);
  const nodePathField: SettingFieldSpec | null =
    nodeItem?.fields.find((field) => field.name === 'path') ?? null;
  /** 本机文件对话框只在桌面端点可用（web / node 单测没有 selectFile）。 */
  const canPickFile =
    typeof window !== 'undefined' && window.kepcup?.platform?.selectFile !== undefined;

  const nodeRuntime = $derived(
    nodeRuntimeView(environmentStore.runtimes, settingsStore.settings?.customNodePath ?? ''),
  );
  /** 尚未拉过环境列表、也没有这一行：显示「检测中」而不是误报未检测到。 */
  const nodeRuntimePending = $derived(!environmentStore.loaded && !nodeRuntime.found);
  const nodeTitle = $derived(
    nodeItem === null ? 'Node.js' : settingItemText(NODE_ITEM_ID, 'title', nodeItem.title),
  );
  const nodePathLabel = $derived(
    nodePathField === null
      ? ''
      : settingFieldText(NODE_ITEM_ID, nodePathField.name, nodePathField.label),
  );
  const nodePathHint = $derived(
    nodePathField?.hint === undefined
      ? null
      : settingFieldHint(NODE_ITEM_ID, nodePathField.name, nodePathField.hint),
  );

  let nodePathDraft = $state('');
  let nodePathSynced = $state(false);
  /** 在途保存数（按钮置灰 / 防重入）；串行队列保证失焦保存与「选择文件…」不互相覆盖。 */
  let pendingNodeSaves = $state(0);
  let nodeSaveQueue: Promise<void> = Promise.resolve();
  const savingNodePath = $derived(pendingNodeSaves > 0);

  // 设置快照到达后把已保存的自定义路径填进输入框（同 FieldEditorCard 的种子值做法）。
  $effect(() => {
    if (nodePathSynced || settingsStore.settings === null) return;
    nodePathSynced = true;
    nodePathDraft = settingsStore.settings.customNodePath ?? '';
  });

  function runtimeSourceLabel(source: NodeRuntimeSourceKey): string {
    switch (source) {
      case 'custom':
        return t('settings.envRuntimeSourceCustom');
      case 'managed':
        return t('settings.envRuntimeSourceManaged');
      case 'system':
        return t('settings.envRuntimeSourceSystem');
    }
  }

  /** 保存自定义 Node 路径（留空 = 自动检测）：写入走设置目录条目，存完重算运行时状态。 */
  async function commitNodePath(): Promise<void> {
    if (nodeItem === null || nodePathField === null) return;
    const next = nodePathDraft.trim();
    pendingNodeSaves += 1;
    const run = nodeSaveQueue.then(async () => {
      const saved = (settingsStore.settings?.customNodePath ?? '').trim();
      if (next === saved) return;
      await applySettingItem({
        itemId: NODE_ITEM_ID,
        values: { [nodePathField.name]: next },
        expected: null,
      });
      // 用户在保存期间又改了输入框：不回写旧值，留给后续失焦 / 回车提交。
      if (nodePathDraft.trim() === next) nodePathDraft = next;
      await settingsStore.refresh().catch(() => undefined);
      // core 的 runtimeStatuses 现读设置：改完路径重新取一次列表，这一行立即反映生效 / 回退。
      await environmentStore.refresh().catch(() => undefined);
    });
    nodeSaveQueue = run.catch(() => undefined);
    try {
      await run;
    } catch (error) {
      toast.error(
        t('settingCard.actionFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      // 保存失败退回已存值（仅在用户没再改动输入框时），别让草稿显得已生效。
      if (nodePathDraft.trim() === next) {
        nodePathDraft = settingsStore.settings?.customNodePath ?? '';
      }
    } finally {
      pendingNodeSaves -= 1;
    }
  }

  /** 「选择文件…」：本机文件对话框选 node 可执行文件，选完立即保存。 */
  async function pickNodePath(): Promise<void> {
    const picked = await window.kepcup?.platform?.selectFile?.([]);
    if (picked === null || picked === undefined) return;
    nodePathDraft = picked;
    await commitNodePath();
  }

  /** 「自动检测」：清空自定义路径（留空 = 自动探测）。 */
  async function clearNodePath(): Promise<void> {
    nodePathDraft = '';
    await commitNodePath();
  }

  function onNodePathKeydown(event: KeyboardEvent & { currentTarget: HTMLInputElement }): void {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    }
  }

  const sandboxStatus = $derived(settingsStore.sandboxStatus);
  const envNeedsAttention = $derived(
    environmentStore.loaded &&
      environmentHasError({
        installs: environmentStore.installs,
        system: environmentStore.system,
        sandbox: sandboxStatus,
      }),
  );

  $effect(() => {
    environmentStore.start();
    void environmentStore.refresh();
    // SandboxSection on the same settings page loads sandbox.status; keeping a
    // second probe here would run two self-tests on the first render.
  });

  function sizeText(bytes: number | null): string {
    if (bytes === null || bytes <= 0) return '—';
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
    if (bytes >= 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024 / 1024))}MB`;
    return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  }

  function timeText(ms: number | null): string {
    if (ms === null) return '—';
    return new Date(ms).toLocaleString();
  }

  function statusBadge(install: EnvInstall): {
    label: string;
    variant: 'default' | 'destructive' | 'secondary' | 'outline';
  } {
    switch (install.status) {
      case 'installed':
        return { label: t('settings.envStatusInstalled'), variant: 'default' };
      case 'installing':
        return { label: t('settings.envStatusInstalling'), variant: 'secondary' };
      case 'failed':
        return { label: t('settings.envStatusFailed'), variant: 'destructive' };
      case 'removed':
        return { label: t('settings.envStatusRemoved'), variant: 'outline' };
    }
  }

  async function recheck(): Promise<void> {
    checking = true;
    try {
      await environmentStore.recheck();
      toast.success(t('settings.envRecheckDone'));
      if (embedded) onSaved?.();
    } catch {
      toast.error(t('settings.envActionFailed'));
    } finally {
      checking = false;
    }
  }

  async function remove(): Promise<void> {
    if (confirmRemove === null) return;
    removing = true;
    try {
      await environmentStore.remove(confirmRemove.id);
      toast.success(t('settings.envRemoved'));
      removeDialogOpen = false;
      confirmRemove = null;
    } catch {
      toast.error(t('settings.envActionFailed'));
    } finally {
      removing = false;
    }
  }

  async function reinstall(install: EnvInstall): Promise<void> {
    try {
      await environmentStore.reinstall(install.id);
      toast.success(t('settings.envReinstallStarted'));
      if (embedded) onSaved?.();
    } catch {
      toast.error(t('settings.envActionFailed'));
    }
  }

  /**
   * 环境页自助：把当前错误整理成报告，以用户消息发给唯一的管家 Bot
   * （`butler.ensure` 幂等返回直聊会话）。管家能否直接修复取决于当前权限级别，
   * 它会在对话里走正常的审批流程；不能修复时由它给出步骤。
   */
  async function askButler(): Promise<void> {
    asking = true;
    try {
      // The report uses the status the page already shows: a forced probe can
      // block for the whole sandbox self-test timeout, which is exactly the
      // broken state this button exists for. The butler can re-probe itself.
      // A failed refresh still sends the cached rows — the butler needs the
      // error even when the environment RPC is the thing that's broken.
      let installs = environmentStore.installs;
      let system = environmentStore.system;
      try {
        const env = await environmentStore.refresh();
        installs = env.installs;
        system = env.system;
      } catch {
        // keep the cached rows
      }
      let info: SystemInfoOutput | null = null;
      try {
        info = (await core.call('system.info')) as SystemInfoOutput;
      } catch {
        info = null;
      }
      // Diagnostics adds keystore / database / toolchain details the environment
      // rows do not carry. It never probes the sandbox (only cached verdicts),
      // so it stays cheap next to the removed forced probe.
      let diagnostics: DiagnosticsOutput | null = null;
      try {
        diagnostics = (await core.call('diagnostics.get')) as DiagnosticsOutput;
      } catch {
        diagnostics = null;
      }
      const report = buildEnvironmentReport({
        installs,
        system,
        sandbox: settingsStore.sandboxStatus,
        info,
        diagnostics,
        progress: environmentStore.progress,
      });
      const ensured = (await core.call('butler.ensure', {})) as { conversationId: string };
      await chat.select(ensured.conversationId);
      // The composer's send gate: without a model the butler run would fail
      // into a setup card after the toast said "sent".
      if (chat.gateForSend()) {
        toast.error(t('settings.envAskButlerNeedsSetup'));
        return;
      }
      const result = await chat.send(ensured.conversationId, report);
      if (!result.ok) {
        toast.error(t('settings.envAskButlerFailed', { reason: result.code ?? 'INTERNAL' }));
        return;
      }
      toast.success(t('settings.envAskButlerSent'));
    } catch (error) {
      toast.error(
        t('settings.envAskButlerFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      asking = false;
    }
  }
</script>

<section
  class="space-y-3"
  data-testid={embedded ? 'environment-toolchains-embedded' : 'settings-environment'}
>
  {#if !embedded}
    <div class="flex items-start justify-between gap-4">
      <div class="space-y-1">
        <h3 class="text-sm font-medium">{t('settings.envSection')}</h3>
        <p class="text-xs text-muted-foreground">{t('settings.envNote')}</p>
      </div>
      {#if envNeedsAttention}
        <Button
          size="sm"
          class="rounded-full bg-blue-600 text-white hover:bg-blue-700"
          disabled={asking}
          onclick={() => void askButler()}
          data-testid="environment-ask-butler"
        >
          {asking ? t('settings.envAskButlerBusy') : t('settings.envAskButler')}
        </Button>
      {/if}
    </div>
  {/if}

  {#if environmentStore.installs.length === 0 && environmentStore.system.length === 0}
    <p class="text-xs text-muted-foreground" data-testid="environment-empty">
      {t('settings.envEmpty')}
    </p>
  {:else}
    <ul class="space-y-2">
      {#each environmentStore.installs as install (install.id)}
        <li
          class="rounded-md border px-3 py-2 text-sm"
          data-testid={`environment-install-${install.item}`}
        >
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium">{install.item} {install.version}</span>
            <Badge
              variant={statusBadge(install).variant}
              data-testid={`environment-status-${install.item}`}
            >
              {statusBadge(install).label}
            </Badge>
            <span class="text-xs text-muted-foreground"
              >{t('settings.envSize')}{sizeText(install.sizeBytes)}</span
            >
            <span class="text-xs text-muted-foreground"
              >{t('settings.envLastUsed')}{timeText(install.lastUsedAt)}</span
            >
            <div class="ml-auto flex gap-2">
              {#if install.status === 'failed'}
                <Button
                  size="sm"
                  variant="secondary"
                  onclick={() => void reinstall(install)}
                  data-testid={`environment-reinstall-${install.item}`}
                >
                  {t('settings.envReinstall')}
                </Button>
              {/if}
              {#if !embedded && (install.status === 'installed' || install.status === 'failed')}
                <Button
                  size="sm"
                  variant="ghost"
                  onclick={() => {
                    confirmRemove = install;
                    removeDialogOpen = true;
                  }}
                  data-testid={`environment-remove-${install.item}`}
                >
                  {t('settings.envRemove')}
                </Button>
              {/if}
            </div>
          </div>
          {#if install.status === 'failed' && install.healthy === false}
            <p class="mt-1 text-xs text-destructive">{t('settings.envUnhealthy')}</p>
          {/if}
        </li>
      {/each}
      {#each environmentStore.system as entry (entry.item)}
        <li
          class="rounded-md border px-3 py-2 text-sm"
          data-testid={`environment-system-${entry.item}`}
        >
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium">{entry.item}</span>
            <Badge
              variant={entry.available ? 'default' : 'outline'}
              data-testid={`environment-system-status-${entry.item}`}
            >
              {entry.available ? t('settings.envSystemAvailable') : t('settings.envSystemMissing')}
            </Badge>
            <span class="text-xs text-muted-foreground">{entry.detail}</span>
          </div>
        </li>
      {/each}
    </ul>
  {/if}

  <div class="flex gap-2">
    <Button
      size="sm"
      variant="outline"
      disabled={checking}
      onclick={() => void recheck()}
      data-testid="environment-recheck"
    >
      {checking ? t('settings.envChecking') : t('settings.envRecheck')}
    </Button>
  </div>

  <div class="space-y-2 rounded-md border px-3 py-2 text-sm" data-testid="environment-node-runtime">
    <div class="flex flex-wrap items-center gap-2">
      <span class="font-medium" data-testid="environment-node-title">{nodeTitle}</span>
      {#if nodeRuntimePending}
        <span class="text-xs text-muted-foreground">{t('settings.envChecking')}</span>
      {:else}
        <Badge
          variant={nodeRuntime.available ? 'default' : 'outline'}
          data-testid="environment-node-status"
        >
          {nodeRuntime.available
            ? t('settings.envSystemAvailable')
            : t('settings.envSystemMissing')}
        </Badge>
        {#if nodeRuntime.available}
          {#if nodeRuntime.version !== null}
            <span class="text-xs text-muted-foreground" data-testid="environment-node-version">
              {nodeRuntime.version}
            </span>
          {/if}
          {#if nodeRuntime.source !== null}
            <span class="text-xs text-muted-foreground" data-testid="environment-node-source">
              {runtimeSourceLabel(nodeRuntime.source)}
            </span>
          {/if}
        {/if}
      {/if}
    </div>
    {#if nodeRuntime.available && nodeRuntime.path.length > 0}
      <code
        class="block text-xs break-all text-muted-foreground"
        data-testid="environment-node-path"
      >
        {nodeRuntime.path}
      </code>
    {/if}
    {#if nodeRuntime.detail.length > 0}
      <p class="text-xs text-muted-foreground" data-testid="environment-node-detail">
        {nodeRuntime.detail}
      </p>
    {/if}
    {#if nodeRuntime.customFallback}
      <p class="text-xs text-amber-600 dark:text-amber-400" data-testid="environment-node-fallback">
        {t('settings.envNodeFallback')}
      </p>
    {:else if !nodeRuntimePending && !nodeRuntime.available}
      <p class="text-xs text-muted-foreground" data-testid="environment-node-missing">
        {t('settings.envNodeMissingHint')}
      </p>
    {/if}
    {#if !embedded && nodeItem !== null && nodePathField !== null}
      <div class="grid gap-1.5 pt-1">
        <Label for="environment-node-path-input" class="text-xs">{nodePathLabel}</Label>
        <div class="flex flex-wrap items-center gap-2">
          <Input
            id="environment-node-path-input"
            class="h-9 min-w-0 flex-1"
            bind:value={nodePathDraft}
            placeholder={t('settings.envNodePathPlaceholder')}
            onblur={() => void commitNodePath()}
            onkeydown={onNodePathKeydown}
            data-testid="environment-node-path-input"
          />
          {#if canPickFile}
            <Button
              size="sm"
              variant="outline"
              disabled={savingNodePath}
              onclick={() => void pickNodePath()}
              data-testid="environment-node-path-pick"
            >
              {t('settings.envNodePathPick')}
            </Button>
          {/if}
          {#if nodePathDraft.trim().length > 0 || nodeRuntime.customPath.length > 0}
            <Button
              size="sm"
              variant="ghost"
              disabled={savingNodePath}
              onclick={() => void clearNodePath()}
              data-testid="environment-node-path-auto"
            >
              {t('settings.envNodePathAuto')}
            </Button>
          {/if}
        </div>
        {#if nodePathHint !== null}
          <p class="text-xs text-muted-foreground" data-testid="environment-node-path-hint">
            {nodePathHint}
          </p>
        {/if}
      </div>
    {/if}
  </div>
</section>

{#if !embedded}
  <Dialog bind:open={removeDialogOpen}>
    <DialogContent data-testid="environment-remove-dialog">
      <DialogHeader>
        <DialogTitle
          >{t('settings.envRemoveTitle', {
            item: confirmRemove !== null ? `${confirmRemove.item} ${confirmRemove.version}` : '',
          })}</DialogTitle
        >
        <DialogDescription>{t('settings.envRemoveBody')}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" onclick={() => (removeDialogOpen = false)}
          >{t('settings.envRemoveCancel')}</Button
        >
        <Button
          variant="destructive"
          disabled={removing}
          onclick={() => void remove()}
          data-testid="environment-remove-confirm"
        >
          {t('settings.envRemove')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
{/if}
