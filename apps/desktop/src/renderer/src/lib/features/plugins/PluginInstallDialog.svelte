<script lang="ts">
  import type { PluginInspectOutput } from '@kepcup/shared';
  import { Loader2 } from '@lucide/svelte';
  import { t, errorReasonText } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { core } from '$lib/rpc/client.svelte';
  import { environmentStore } from '$lib/stores/environment.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { plugins, type MarketplacePluginSource } from './plugins.svelte';
  import {
    buildPluginUserConfig,
    canInstallPlugin,
    clearPluginSensitive,
    initialPluginForm,
    missingPluginConfig,
    preservePluginForm,
    type PluginForm,
  } from './plugin-install';
  import { formatBytes } from '../settings/mcpb-install';
  import { RuntimeRecheck } from '../settings/runtime-recheck.svelte';
  import PluginConsentPanel from './PluginConsentPanel.svelte';
  import PluginInstallHintDialog from './PluginInstallHintDialog.svelte';

  /**
   * 本地安装插件对话框（D104 P0a-3，结构同 `McpbInstall.svelte`）：选路径（文件 / 文件夹）
   * → `plugins.inspect` 展示同意面板（含 MCPB 的 user_config 表单）→ 确认安装（`plugins.install`
   * 带回检视时的 sha256；包被替换则 core 拒绝）。路径输入框始终可手填（e2e 走这里，不碰
   * 原生文件对话框）。提交后立即清空敏感值；失败时对话框保持打开。
   * D105 P4：安装（非更新）成功后弹接入引导 `PluginInstallHintDialog`——市场与本地两条
   * 安装路径都经这里，Bot 发起的对话内确认卡不经过这里所以不弹。
   */

  const INSTALL_HINT_DISMISSED_KEY = 'kepcup.plugins.installHint.dismissed';

  let {
    open = $bindable(false),
    mode,
    marketplace,
  }: {
    open: boolean;
    /** `marketplace`：不选路径，打开即按 id 检视；已装同 id 时确认走 `plugins.update`。 */
    mode: 'file' | 'folder' | 'marketplace';
    marketplace?:
      { id: string; version?: string; encrypted?: boolean; password?: string } | undefined;
  } = $props();

  let path = $state('');
  /** 设计 72：加密插件解锁密码（仅内存，不落待安装记录 / localStorage）。 */
  let password = $state('');
  let inspecting = $state(false);
  let installing = $state(false);
  let info = $state<PluginInspectOutput | null>(null);
  let error = $state<string | null>(null);
  let form = $state<PluginForm>({});
  /** P1-2：权限扩大差异的确认勾选（勾选后才允许确认，随 plugins.install 带回）。 */
  let ackDiff = $state(false);
  /** P4：安装成功后的接入引导弹框（更新不弹）。 */
  let hintOpen = $state(false);
  let hintPlugin = $state<{ id: string; name: string } | null>(null);

  /** 当前目标是否加密（详情页目标显式传入，或从市场索引条目判定）。 */
  const encrypted = $derived(
    mode === 'marketplace' &&
      (marketplace?.encrypted === true ||
        plugins.market.find((entry) => entry.id === marketplace?.id)?.encrypted === true),
  );
  const passwordValid = $derived.by(() => {
    const bytes = new TextEncoder().encode(password).length;
    return bytes >= 8 && bytes <= 128;
  });
  const source = $derived(
    mode === 'marketplace'
      ? {
          kind: 'marketplace' as const,
          id: marketplace?.id ?? '',
          ...(marketplace?.version !== undefined ? { version: marketplace.version } : {}),
          ...(encrypted && password.length > 0 ? { password } : {}),
        }
      : { kind: mode, path: path.trim() },
  );
  const missing = $derived(info === null ? [] : missingPluginConfig(info, form));
  const installable = $derived(info !== null && canInstallPlugin(info, missing, ackDiff));

  /**
   * 市场包下载进度：由 `plugins` store 统一订阅 `plugins.package.progress`（弹框关闭 /
   * 组件卸载后下载继续、进度也不丢）；这里只读当前目标的那条准备记录。
   */
  const progress = $derived.by(() => {
    if (mode !== 'marketplace') return null;
    const target = marketplace?.id ?? info?.id;
    if (target === undefined) return null;
    const prep = plugins.preparationOf(target, marketplace?.version ?? info?.version);
    if (prep === null || prep.total === null || prep.received <= 0) return null;
    return { received: prep.received, total: prep.total, bps: prep.bps };
  });

  function codeOf(caught: unknown): string | undefined {
    return (caught as { code?: string } | undefined)?.code;
  }

  function reasonOf(caught: unknown): string {
    const message = (caught as Error | undefined)?.message;
    return errorReasonText(
      codeOf(caught),
      message !== undefined && message !== '' ? message : String(caught),
    );
  }

  function reset(): void {
    info = null;
    error = null;
    form = {};
    ackDiff = false;
  }

  /**
   * 检视请求序号：市场检视要拉索引 / 验签，可能耗时数秒；关掉对话框再打开另一个插件、
   * 或改路径连按回车时，晚返回的旧请求不得覆盖新目标，也不得提前把 loading 置回去。
   */
  let inspectSeq = 0;

  /**
   * 2026-12「待安装」：关闭对话框不再丢掉下载结果——
   * - 还在下载 / 检视：`plugins.keepPreparing()` 转后台，完成后自动落待安装；
   * - 已经下载完成但没点确认：直接落待安装（重复关闭只留一条）；
   * - 正在安装：不记（core 会继续完成，失败仍会 toast）。
   */
  function close(): void {
    const currentInfo = info;
    const wasInspecting = inspecting;
    open = false;
    path = '';
    inspectSeq += 1;
    inspecting = false;
    if (mode === 'marketplace' && !installing) {
      if (wasInspecting) {
        plugins.keepPreparing(source as MarketplacePluginSource);
      } else if (currentInfo !== null) {
        plugins.rememberPending(currentInfo);
      }
    }
    reset();
  }

  // 组件被卸载（切页签 / 关闭扩展中心）不会走 close()：在途准备转后台；已经下载完成
  // 但还没确认安装的同样落待安装（安装中的不记，core 会继续完成）。
  $effect(() => {
    return () => {
      if (mode !== 'marketplace' || installing) return;
      if (inspecting) {
        plugins.keepPreparing(source as MarketplacePluginSource);
      } else if (info !== null) {
        plugins.rememberPending(info);
      }
    };
  });

  // 市场模式：对话框打开即检视一次（没有路径可填，也没有选择按钮）。加密插件需先有
  // 解锁密码（详情页已填好则直接检视；从「待安装」重开时在弹框里输入后再检视）。
  let autoInspected = $state(false);
  $effect(() => {
    if (!open) {
      autoInspected = false;
      password = '';
      return;
    }
    if (mode === 'marketplace' && marketplace?.password !== undefined) {
      password = marketplace.password;
    }
  });
  $effect(() => {
    if (!open) return;
    if (mode !== 'marketplace' || autoInspected) return;
    if (encrypted && password.length === 0) return;
    autoInspected = true;
    void inspect();
  });

  async function pick(): Promise<void> {
    const picked =
      mode === 'file'
        ? await window.kepcup?.platform?.selectFile?.(['kepcup'])
        : await window.kepcup?.platform?.selectDirectory?.({
            message: t('plugins.pickFolderMessage'),
          });
    if (picked !== null && picked !== undefined) {
      path = picked;
      await inspect();
    }
  }

  /** 检视当前包；返回是否成功（「重新检测」的 toast 要区分重检成功但检视失败）。 */
  async function inspect(options?: { preserveForm?: boolean }): Promise<boolean> {
    if (mode !== 'marketplace' && path.trim().length === 0) return false;
    const seq = ++inspectSeq;
    // 「重新检测」后重新检视：保留已填的 user_config（只留仍存在的字段）。
    const previousForm = options?.preserveForm === true ? form : null;
    inspecting = true;
    reset();
    try {
      // 市场来源的下载 / 检视由 store 持有：关闭弹框后仍继续，完成后落待安装。
      const result =
        mode === 'marketplace'
          ? await plugins.prepareMarketplace(source as MarketplacePluginSource)
          : ((await core.call('plugins.inspect', { source })) as PluginInspectOutput);
      if (seq !== inspectSeq) return false;
      info = result;
      const initial = initialPluginForm(result);
      form = previousForm === null ? initial : preservePluginForm(result, initial, previousForm);
      return true;
    } catch (caught) {
      if (seq !== inspectSeq) return false;
      error = t('plugins.inspectFailed', { reason: reasonOf(caught) });
      return false;
    } finally {
      if (seq === inspectSeq) inspecting = false;
    }
  }

  /**
   * 「重新检测」运行时（缺 Node 时）：先 `environment.recheck` 让 core 失效登录 shell PATH /
   * 版本缓存，再重新检视；装上 / 选对 node 后同意面板与确认按钮自动恢复可用。
   */
  const runtimeRecheck = new RuntimeRecheck({
    recheck: () => environmentStore.recheck(),
    refresh: () => inspect({ preserveForm: true }),
  });

  async function recheckRuntime(): Promise<void> {
    const result = await runtimeRecheck.run();
    if (result === null) return;
    if (result.rechecked && result.refreshed) toast.success(t('settings.envRecheckDone'));
    else toast.error(t('settings.envActionFailed'));
  }

  /** 已装同 id 且检视判定为「更新」时走 `plugins.update`（市场来源），否则 `plugins.install`。 */
  const updating = $derived(info !== null && info.existing !== null && info.update !== null);

  /** 安装成功后的接入引导：本设备勾过「不再提醒」就不弹（键不在设置目录，先例 acpNoticeAck）。 */
  function maybeShowInstallHint(installed: { id: string; name: string }): void {
    try {
      if (localStorage.getItem(INSTALL_HINT_DISMISSED_KEY) === '1') return;
    } catch {
      // localStorage 不可用：按未勾处理，引导照常弹。
    }
    hintPlugin = installed;
    hintOpen = true;
  }

  async function install(): Promise<void> {
    if (info === null || !installable) return;
    const current = info;
    const payload = {
      sha256: current.packageSha256,
      userConfig: buildPluginUserConfig(current, form),
      acknowledgeDiff: ackDiff,
    };
    installing = true;
    try {
      if (updating && mode === 'marketplace') {
        await core.call('plugins.update', {
          id: current.id,
          ...(encrypted && password.length > 0 ? { password } : {}),
          ...payload,
        });
        toast.success(t('plugins.update.done', { name: current.name, version: current.version }));
      } else {
        await core.call('plugins.install', { source, ...payload });
        toast.success(t('plugins.toast.installed', { name: current.name }));
        maybeShowInstallHint({ id: current.id, name: current.name });
      }
      // 安装 / 更新成功：该插件的待安装记录不再需要（对账也会在刷新后清掉）。
      plugins.removePending(current.id);
      await plugins.afterMutation();
      close();
    } catch (caught) {
      toast.error(
        updating
          ? t('plugins.update.failed', { reason: reasonOf(caught) })
          : t('plugins.installFailed', { reason: reasonOf(caught) }),
      );
    } finally {
      // Never keep secret text in the form after a submit, successful or not.
      form = clearPluginSensitive(current, form);
      installing = false;
    }
  }
</script>

<Dialog
  bind:open
  onOpenChange={(next) => {
    if (!next) close();
  }}
>
  <DialogContent
    class="max-h-[85vh] overflow-y-auto sm:max-w-2xl"
    data-testid="plugins-install-dialog"
  >
    <DialogHeader>
      <DialogTitle>
        {updating ? t('plugins.update.title') : t('plugins.installTitle')}
      </DialogTitle>
      <DialogDescription>{t('plugins.installHint')}</DialogDescription>
    </DialogHeader>

    {#if mode === 'marketplace' && encrypted && info === null}
      <div class="grid gap-1.5" data-testid="plugins-install-unlock">
        <Label for="plugins-install-password">{t('plugins.market.detail.password')}</Label>
        <div class="flex items-center gap-2">
          <Input
            id="plugins-install-password"
            type="password"
            class="h-9 flex-1"
            bind:value={password}
            placeholder={t('plugins.market.detail.passwordPlaceholder')}
            onkeydown={(event) => {
              if (event.key === 'Enter' && passwordValid && !inspecting) void inspect();
            }}
            data-testid="plugins-install-password"
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={!passwordValid || inspecting}
            onclick={() => void inspect()}
            data-testid="plugins-install-unlock-download"
          >
            {inspecting ? t('plugins.inspecting') : t('plugins.market.detail.unlockInstall')}
          </Button>
        </div>
        {#if password.length > 0 && !passwordValid}
          <p class="text-xs text-destructive">{t('plugins.market.detail.passwordRequired')}</p>
        {/if}
      </div>
    {/if}

    {#if mode !== 'marketplace'}
      <div class="grid gap-1.5">
        <Label for="plugins-install-path-input">{t('plugins.pathLabel')}</Label>
        <div class="flex items-center gap-2">
          <Input
            id="plugins-install-path-input"
            class="h-9 flex-1"
            bind:value={path}
            placeholder={t('plugins.pathPlaceholder')}
            onkeydown={(event) => {
              if (event.key === 'Enter') void inspect();
            }}
            data-testid="plugins-install-path"
          />
          {#if mode === 'file' && window.kepcup?.platform?.selectFile !== undefined}
            <Button
              size="sm"
              variant="outline"
              onclick={() => void pick()}
              data-testid="plugins-install-pick"
            >
              {t('plugins.pickFile')}
            </Button>
          {:else if mode === 'folder' && window.kepcup?.platform?.selectDirectory !== undefined}
            <Button
              size="sm"
              variant="outline"
              onclick={() => void pick()}
              data-testid="plugins-install-pick"
            >
              {t('plugins.pickFolder')}
            </Button>
          {/if}
          <Button
            size="sm"
            disabled={inspecting || path.trim().length === 0}
            onclick={() => void inspect()}
            data-testid="plugins-install-inspect"
          >
            {inspecting ? t('plugins.inspecting') : t('plugins.inspect')}
          </Button>
        </div>
      </div>
    {/if}

    {#if error !== null}
      <p class="text-xs text-destructive" data-testid="plugins-install-error">{error}</p>
    {/if}

    {#if info !== null}
      <PluginConsentPanel
        bind:form
        bind:ackDiff
        {info}
        {missing}
        onRecheckRuntime={() => void recheckRuntime()}
        recheckingRuntime={runtimeRecheck.busy}
      />
    {/if}

    <!-- 检视（市场模式要拉索引/验签/下载，可能数秒）与安装期间给出行内等待提示，避免
        弹窗只剩标题和取消，被误以为失败。检视提示只在面板/错误都还没有时展示；
        有下载进度（市场包缓存未命中）时升级为进度条 + 速度。 -->
    {#if (inspecting && info === null && error === null) || installing}
      {#if progress !== null}
        {@const percent = Math.min(100, Math.floor((progress.received / progress.total) * 100))}
        <div class="grid gap-1.5" data-testid="plugins-install-status">
          <div class="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 class="size-4 animate-spin" aria-hidden="true" />
            <span>
              {t('plugins.downloadProgress', {
                received: formatBytes(progress.received),
                total: formatBytes(progress.total),
                percent,
                speed: formatBytes(Math.round(progress.bps)),
              })}
            </span>
          </div>
          <div class="h-1 overflow-hidden rounded-full bg-muted">
            <div
              class="h-full bg-primary transition-[width] duration-150"
              style={`width: ${percent}%`}
            ></div>
          </div>
        </div>
      {:else}
        <div
          class="flex items-center gap-2 text-sm text-muted-foreground"
          data-testid="plugins-install-status"
        >
          <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          <span>
            {installing
              ? t('plugins.installing')
              : mode === 'marketplace'
                ? t('plugins.inspectingMarketplace')
                : t('plugins.inspectingLocal')}
          </span>
        </div>
      {/if}
    {/if}

    <!-- 市场下载可以关闭弹框转后台：提前说明，避免用户把「取消」当成中断下载。 -->
    {#if mode === 'marketplace' && (inspecting || progress !== null)}
      <p class="text-xs text-muted-foreground" data-testid="plugins-install-background-hint">
        {t('plugins.pending.closeHint')}
      </p>
    {/if}

    <div class="flex items-center gap-2">
      {#if info !== null}
        <Button
          size="sm"
          disabled={!installable || installing}
          onclick={() => void install()}
          data-testid="plugins-install-confirm"
        >
          {installing
            ? t('plugins.installing')
            : updating
              ? t('plugins.update.button')
              : t('plugins.confirm')}
        </Button>
      {/if}
      <Button size="sm" variant="ghost" onclick={close} data-testid="plugins-install-cancel">
        {t('plugins.cancel')}
      </Button>
    </div>
  </DialogContent>
</Dialog>

<PluginInstallHintDialog bind:open={hintOpen} plugin={hintPlugin} />
