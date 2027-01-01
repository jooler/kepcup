<script lang="ts">
  import { Loader2 } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { errorText, i18n, t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import {
    getConnectAccountApi,
    parseConnectAccountError,
  } from '../connect-account/platform-connect-account';
  import {
    getConnectPluginsApi,
    type ConnectPluginsApi,
    type MyPlugin,
  } from '../connect-account/platform-connect-plugins';
  import type { PluginsSubmissionPrecheckOutput, ReadmeMediaTransferResult } from '@kepcup/shared';
  import { formatBytes } from '../settings/mcpb-install';
  import {
    canEditMyPlugin,
    canSubmitVersionFor,
    canUnpublishMyPlugin,
    canWithdrawMyPlugin,
    emptyPrecheckState,
    hostingExpiresText,
    myPluginStatusLabelKey,
    pickPluginPackageFile,
    readmeMediaReasonKey,
    runPluginPackagePrecheck,
    shortReadmeMediaUrl,
    sortMyPlugins,
    mineDialogCloseComplete,
    mineDialogInitialState,
    mineDialogOpen,
    mineDialogRequestClose,
    validateMinePassword,
    withTransferredReadme,
    type MineDialogState,
    type PrecheckFlowDeps,
    type PrecheckState,
  } from './mine-view';

  /**
   * 扩展中心 →「我的」分组（设计 72 §7 第 2 条）：展示本人投稿 / 已上架 / 被拒绝 /
   * 已下架插件（含托管到期时间），提供投稿入口、编辑、撤回投稿、自主下架、投稿新版本；
   * 对应 Connect 用户端点（Bearer）。未登录 / 非桌面环境时给出提示。
   *
   * 投稿前先走本地预审（`plugins.submission.precheck`：选择已打包好的 .kepcup 文件，
   * 不支持选择文件夹；静态预检 ZIP / manifest / 单文件 ≤5000 行后解压到临时目录，
   * 由独立预审 agent 做防恶意代码审查），通过后主进程按预签名 PUT 直传 OSS 再提交。
   */

  let { bleed = false }: { bleed?: boolean } = $props();

  let auth = $state<'loading' | 'signed-out' | 'ready' | 'unavailable'>('loading');
  let api = $state<ConnectPluginsApi | null>(null);
  let items = $state<MyPlugin[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let busy = $state<string | null>(null);

  // open 与 form 分离：关闭时先收起弹框，等退场动画结束（onOpenChangeComplete(false)）
  // 再清空 form，避免动画期间内容已被卸载、只剩空壳淡出。
  let dialog = $state<MineDialogState>(mineDialogInitialState());
  let dialogOpen = $derived(dialog.open);
  let form = $derived(dialog.form);
  let saving = $state(false);
  let transferringMedia = $state(false);
  let formError = $state<string | null>(null);
  let path = $state('');
  let prechecking = $state(false);
  let precheck = $state<PluginsSubmissionPrecheckOutput | null>(null);
  let precheckPath = $state('');
  let precheckError = $state<string | null>(null);
  let encrypted = $state(false);
  let password = $state('');
  let passwordConfirm = $state('');
  let readmeMarkdown = $state('');
  let releaseNotes = $state('');
  let editName = $state('');
  let editDescription = $state('');
  let editReadme = $state('');

  $effect(() => {
    void init();
  });

  function localeDate(date: Date, locale: string): string {
    try {
      return new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(date);
    } catch {
      return date.toLocaleDateString();
    }
  }

  function reasonOf(caught: unknown): string {
    const parsed = parseConnectAccountError(caught);
    const code = (caught as { code?: string } | undefined)?.code ?? parsed.code ?? undefined;
    return errorText(code, parsed.message);
  }

  async function init(): Promise<void> {
    const pluginsApi = getConnectPluginsApi();
    const accountApi = getConnectAccountApi();
    if (pluginsApi === null || accountApi === null) {
      auth = 'unavailable';
      return;
    }
    api = pluginsApi;
    try {
      const status = await accountApi.status();
      if (!status.authenticated) {
        auth = 'signed-out';
        return;
      }
      auth = 'ready';
      await load();
    } catch (caught) {
      auth = 'signed-out';
      error = reasonOf(caught);
    }
  }

  async function load(): Promise<void> {
    if (api === null) return;
    loading = true;
    try {
      const result = await api.listMyPlugins();
      items = sortMyPlugins(result.items ?? []);
      error = null;
    } catch (caught) {
      error = reasonOf(caught);
    } finally {
      loading = false;
    }
  }

  function resetForm(): void {
    path = '';
    prechecking = false;
    precheck = null;
    precheckPath = '';
    precheckError = null;
    encrypted = false;
    password = '';
    passwordConfirm = '';
    readmeMarkdown = '';
    releaseNotes = '';
    formError = null;
    transferringMedia = false;
  }

  function openSubmit(): void {
    resetForm();
    dialog = mineDialogOpen({ kind: 'submit' });
  }

  function openVersion(plugin: MyPlugin): void {
    resetForm();
    dialog = mineDialogOpen({ kind: 'version', plugin });
  }

  function openEdit(plugin: MyPlugin): void {
    resetForm();
    editName = plugin.name;
    editDescription = plugin.description;
    editReadme = plugin.readmeMarkdown ?? '';
    dialog = mineDialogOpen({ kind: 'edit', plugin });
  }

  /** 请求关闭：只收起弹框，表单内容保留到退场动画结束后再清空。 */
  function closeForm(): void {
    dialog = mineDialogRequestClose(dialog);
  }

  function handleOpenChangeComplete(next: boolean): void {
    const cleared = mineDialogCloseComplete(dialog, next);
    if (cleared === dialog) return;
    dialog = cleared;
    resetForm();
  }

  async function pickPackage(): Promise<void> {
    const picked = await pickPluginPackageFile(window.kepcup?.platform?.selectFile);
    if (picked === null) return;
    path = picked;
    applyPrecheckState(emptyPrecheckState());
    await runPrecheck();
  }

  /** 手动改路径后上次预审结果与错误都失效，需要重新预审。 */
  function updatePath(next: string): void {
    if (next === path) return;
    path = next;
    applyPrecheckState(emptyPrecheckState());
  }

  function applyPrecheckState(state: PrecheckState): void {
    precheck = state.precheck;
    precheckPath = state.precheckPath;
    precheckError = state.precheckError;
  }

  function precheckFlowDeps(): PrecheckFlowDeps {
    return {
      callPrecheck: (input) =>
        core.call('plugins.submission.precheck', input) as Promise<PluginsSubmissionPrecheckOutput>,
      invalidPackageText: t('plugins.mine.precheckFailed', {
        reason: t('plugins.mine.packageInvalid'),
      }),
      failedText: (reason) => t('plugins.mine.precheckFailed', { reason }),
      errorCodeText: (code) => errorText(code, ''),
      parseError: (caught) => {
        const parsed = parseConnectAccountError(caught);
        const code = (caught as { code?: string } | undefined)?.code ?? parsed.code ?? undefined;
        return { code, message: parsed.message };
      },
    };
  }

  async function runPrecheck(): Promise<void> {
    const filePath = path.trim();
    if (filePath.length === 0) return;
    prechecking = true;
    precheck = null;
    precheckPath = '';
    precheckError = null;
    try {
      applyPrecheckState(await runPluginPackagePrecheck(filePath, precheckFlowDeps()));
    } finally {
      prechecking = false;
    }
  }

  function submitDisabled(): boolean {
    if (saving) return true;
    if (form === null || form.kind === 'edit') return false;
    if (precheck === null) return true;
    if (form.kind === 'version' && precheck.pluginId !== form.plugin.id) return true;
    return false;
  }

  function notifyReadmeMedia(result: ReadmeMediaTransferResult | null): void {
    if (result === null) return;
    if (result.converted > 0) {
      toast.success(t('plugins.mine.mediaConverted', { count: result.converted }));
    }
    if (result.skippedOverLimit > 0) {
      toast.warning(
        t('plugins.mine.mediaLimit', {
          max: result.maxImages,
          count: result.skippedOverLimit,
        }),
      );
    }
    if (result.warnings.length > 0) {
      const shown = result.warnings.slice(0, 3).map((warning) =>
        t('plugins.mine.mediaWarningItem', {
          url: shortReadmeMediaUrl(warning.url),
          reason: t(readmeMediaReasonKey(warning.reason)),
        }),
      );
      const rest = result.warnings.length - shown.length;
      const details = rest > 0 ? `${shown.join('; ')} (+${rest})` : shown.join('; ');
      toast.warning(t('plugins.mine.mediaWarnings', { details }));
    }
  }

  async function submitPackage(): Promise<void> {
    if (api === null || !dialog.open || form === null || precheck === null) return;
    if (form.kind !== 'submit' && form.kind !== 'version') return;
    const passwordProblem = validateMinePassword(encrypted, password, passwordConfirm);
    if (passwordProblem !== null) {
      formError = t(passwordProblem);
      return;
    }
    const currentForm = form;
    const currentPrecheck = precheck;
    // precheck 与 precheckPath 成对写入：有预审结论时上传路径必为预审记录的那一个。
    const currentUploadPath = precheckPath;
    const pluginsApi = api;
    saving = true;
    formError = null;
    transferringMedia = currentForm.kind === 'submit';
    try {
      const { transferResult } = await withTransferredReadme(
        currentForm.kind === 'submit' ? readmeMarkdown : '',
        pluginsApi.transferReadmeMedia?.bind(pluginsApi),
        async (finalReadme) => {
          transferringMedia = false;
          const uploadPath = currentUploadPath;
          if (currentForm.kind === 'submit') {
            return pluginsApi.submitPlugin({
              filePath: uploadPath,
              fileName: currentPrecheck.fileName,
              pluginId: currentPrecheck.pluginId,
              version: currentPrecheck.version,
              sha256: currentPrecheck.sha256,
              sizeBytes: currentPrecheck.sizeBytes,
              encrypted,
              ...(encrypted ? { password } : {}),
              ...(finalReadme.trim().length > 0 ? { readmeMarkdown: finalReadme } : {}),
            });
          }
          return pluginsApi.submitPluginVersion({
            pluginId: currentForm.plugin.id,
            version: currentPrecheck.version,
            filePath: uploadPath,
            fileName: currentPrecheck.fileName,
            sha256: currentPrecheck.sha256,
            sizeBytes: currentPrecheck.sizeBytes,
            encrypted,
            ...(encrypted ? { password } : {}),
            ...(releaseNotes.trim().length > 0 ? { releaseNotes } : {}),
          });
        },
      );
      notifyReadmeMedia(transferResult);
      toast.success(t('plugins.mine.submitted'));
      if (dialog.form === currentForm) closeForm();
      await load();
    } catch (caught) {
      formError = t('plugins.mine.actionFailed', { reason: reasonOf(caught) });
    } finally {
      password = '';
      passwordConfirm = '';
      transferringMedia = false;
      saving = false;
    }
  }

  async function saveEdit(): Promise<void> {
    if (api === null || !dialog.open || form === null || form.kind !== 'edit') return;
    const currentForm = form;
    const pluginsApi = api;
    saving = true;
    transferringMedia = true;
    formError = null;
    try {
      const { transferResult } = await withTransferredReadme(
        editReadme,
        pluginsApi.transferReadmeMedia?.bind(pluginsApi),
        async (finalReadme) => {
          transferringMedia = false;
          return pluginsApi.updateMyPlugin({
            pluginId: currentForm.plugin.id,
            name: editName.trim(),
            description: editDescription.trim(),
            readmeMarkdown: finalReadme,
          });
        },
      );
      notifyReadmeMedia(transferResult);
      toast.success(t('plugins.mine.updated'));
      if (dialog.form === currentForm) closeForm();
      await load();
    } catch (caught) {
      formError = t('plugins.mine.actionFailed', { reason: reasonOf(caught) });
    } finally {
      transferringMedia = false;
      saving = false;
    }
  }

  async function withdraw(plugin: MyPlugin): Promise<void> {
    if (api === null || busy !== null) return;
    if (!window.confirm(t('plugins.mine.withdrawConfirm'))) return;
    busy = plugin.id;
    try {
      await api.withdrawPlugin({ pluginId: plugin.id });
      toast.success(t('plugins.mine.withdrawn'));
      await load();
    } catch (caught) {
      toast.error(t('plugins.mine.actionFailed', { reason: reasonOf(caught) }));
    } finally {
      busy = null;
    }
  }

  async function unpublish(plugin: MyPlugin): Promise<void> {
    if (api === null || busy !== null) return;
    if (!window.confirm(t('plugins.mine.unpublishConfirm'))) return;
    busy = plugin.id;
    try {
      await api.unpublishPlugin({ pluginId: plugin.id });
      toast.success(t('plugins.mine.unpublished'));
      await load();
    } catch (caught) {
      toast.error(t('plugins.mine.actionFailed', { reason: reasonOf(caught) }));
    } finally {
      busy = null;
    }
  }
</script>

<div
  class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 {bleed
    ? 'px-6 pb-4 sm:px-16 sm:pb-6'
    : 'pr-0.5'}"
  data-testid="extension-mine"
>
  <div class="mb-3 flex items-start justify-between gap-2 px-0.5">
    <div class="min-w-0">
      <h2 class="text-sm font-medium">{t('plugins.mine.title')}</h2>
      <p class="mt-0.5 text-xs text-muted-foreground">{t('plugins.mine.subtitle')}</p>
    </div>
    <div class="flex shrink-0 items-center gap-1.5">
      {#if auth === 'ready'}
        <Button
          size="sm"
          variant="ghost"
          onclick={() => void load()}
          disabled={loading}
          data-testid="plugins-mine-refresh"
        >
          {t('plugins.mine.refresh')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onclick={openSubmit}
          data-testid="plugins-mine-submit"
        >
          {t('plugins.mine.submit')}
        </Button>
      {/if}
    </div>
  </div>

  {#if auth === 'loading'}
    <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-loading">
      {t('plugins.mine.loading')}
    </p>
  {:else if auth === 'unavailable'}
    <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-unavailable">
      {t('plugins.mine.unavailable')}
    </p>
  {:else if auth === 'signed-out'}
    <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-login-required">
      {t('plugins.mine.loginRequired')}
    </p>
  {:else if error !== null && items.length === 0}
    <div class="flex flex-col items-start gap-2 px-0.5">
      <p class="text-xs text-destructive" role="alert" data-testid="plugins-mine-error">
        {t('plugins.mine.actionFailed', { reason: error })}
      </p>
      <Button size="sm" variant="secondary" onclick={() => void load()}>
        {t('plugins.mine.retry')}
      </Button>
    </div>
  {:else if items.length === 0 && !loading}
    <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-empty">
      {t('plugins.mine.empty')}
    </p>
  {:else}
    <div class="flex flex-col gap-2" data-testid="plugins-mine-list">
      {#each items as plugin (plugin.id)}
        {@const expires = hostingExpiresText(plugin, i18n.locale, localeDate)}
        <div class="rounded-lg border bg-card p-3" data-testid={`plugins-mine-card-${plugin.id}`}>
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                <span class="truncate text-sm font-medium">{plugin.name}</span>
                <span class="text-xs text-muted-foreground">{plugin.id}</span>
                {#if plugin.latestVersion !== null}
                  <span class="text-xs text-muted-foreground">v{plugin.latestVersion}</span>
                {/if}
                <Badge variant={plugin.status === 'published' ? 'secondary' : 'outline'}>
                  {t(myPluginStatusLabelKey(plugin.status))}
                </Badge>
                {#if plugin.encrypted}
                  <Badge variant="outline">{t('plugins.market.encryptedBadge')}</Badge>
                {/if}
              </div>
              {#if plugin.description.length > 0}
                <p class="mt-1 text-xs break-words text-muted-foreground">{plugin.description}</p>
              {/if}
              <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {#if plugin.pendingVersion}
                  <span data-testid={`plugins-mine-pending-version-${plugin.id}`}>
                    {t('plugins.mine.pendingVersion', { version: plugin.pendingVersion })}
                  </span>
                {/if}
                {#if expires !== null}
                  <span data-testid={`plugins-mine-hosting-${plugin.id}`}>
                    {t('plugins.mine.hostingExpiresAt', { date: expires })}
                  </span>
                {/if}
              </div>
              {#if plugin.status === 'rejected' && plugin.rejectReason}
                <p
                  class="mt-1 text-xs text-destructive"
                  data-testid={`plugins-mine-reject-${plugin.id}`}
                >
                  {t('plugins.mine.rejectReason', { reason: plugin.rejectReason })}
                </p>
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-1">
              {#if canEditMyPlugin(plugin)}
                <Button
                  size="sm"
                  variant="ghost"
                  onclick={() => openEdit(plugin)}
                  data-testid={`plugins-mine-edit-${plugin.id}`}
                >
                  {t('plugins.mine.edit')}
                </Button>
              {/if}
              {#if canSubmitVersionFor(plugin)}
                <Button
                  size="sm"
                  variant="ghost"
                  onclick={() => openVersion(plugin)}
                  data-testid={`plugins-mine-new-version-${plugin.id}`}
                >
                  {t('plugins.mine.newVersion')}
                </Button>
              {/if}
              {#if canUnpublishMyPlugin(plugin)}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy === plugin.id}
                  onclick={() => void unpublish(plugin)}
                  data-testid={`plugins-mine-unpublish-${plugin.id}`}
                >
                  {t('plugins.mine.unpublish')}
                </Button>
              {/if}
              {#if canWithdrawMyPlugin(plugin)}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy === plugin.id}
                  onclick={() => void withdraw(plugin)}
                  data-testid={`plugins-mine-withdraw-${plugin.id}`}
                >
                  {t('plugins.mine.withdraw')}
                </Button>
              {/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

<Dialog
  open={dialogOpen}
  onOpenChange={(next) => {
    if (!next) closeForm();
  }}
  onOpenChangeComplete={handleOpenChangeComplete}
>
  <DialogContent class="max-h-[85vh] overflow-y-auto sm:max-w-xl" data-testid="plugins-mine-dialog">
    {#if form !== null}
      <DialogHeader>
        <DialogTitle>
          {form.kind === 'submit'
            ? t('plugins.mine.submitTitle')
            : form.kind === 'version'
              ? t('plugins.mine.submitVersionTitle')
              : t('plugins.mine.editTitle')}
        </DialogTitle>
        {#if form.kind === 'version'}
          <DialogDescription>{form.plugin.id}</DialogDescription>
        {/if}
      </DialogHeader>

      {#if form.kind === 'edit'}
        <div class="grid gap-3">
          <div class="grid gap-1.5">
            <Label for="plugins-mine-edit-name">{t('plugins.mine.name')}</Label>
            <Input id="plugins-mine-edit-name" bind:value={editName} maxlength={100} />
          </div>
          <div class="grid gap-1.5">
            <Label for="plugins-mine-edit-description">{t('plugins.mine.description')}</Label>
            <Textarea
              id="plugins-mine-edit-description"
              bind:value={editDescription}
              rows={3}
              maxlength={500}
            />
          </div>
          <div class="grid gap-1.5">
            <Label for="plugins-mine-edit-readme">{t('plugins.mine.readme')}</Label>
            <Textarea id="plugins-mine-edit-readme" bind:value={editReadme} rows={6} />
          </div>
        </div>
      {:else}
        <div class="grid gap-3">
          <p class="text-xs text-muted-foreground">{t('plugins.mine.precheckHint')}</p>
          <div class="grid gap-1.5">
            <Label for="plugins-mine-package-path">{t('plugins.mine.packagePath')}</Label>
            <div class="flex items-center gap-2">
              <Input
                id="plugins-mine-package-path"
                class="h-9 flex-1"
                value={path}
                oninput={(event) => updatePath(event.currentTarget.value)}
                placeholder={t('plugins.mine.packagePathPlaceholder')}
                data-testid="plugins-mine-package-path"
              />
              {#if window.kepcup?.platform?.selectFile !== undefined}
                <Button
                  size="sm"
                  variant="outline"
                  onclick={() => void pickPackage()}
                  data-testid="plugins-mine-pick"
                >
                  {t('plugins.mine.pickPackage')}
                </Button>
              {/if}
              <Button
                size="sm"
                variant="secondary"
                disabled={prechecking || path.trim().length === 0}
                onclick={() => void runPrecheck()}
                data-testid="plugins-mine-precheck"
              >
                {prechecking ? t('plugins.mine.prechecking') : t('plugins.mine.precheck')}
              </Button>
            </div>
          </div>
          {#if precheckError !== null}
            <p class="text-xs text-destructive" data-testid="plugins-mine-precheck-error">
              {precheckError}
            </p>
          {/if}
          {#if precheck !== null}
            <p
              class="text-xs text-emerald-600 dark:text-emerald-500"
              data-testid="plugins-mine-precheck-ok"
            >
              {t('plugins.mine.precheckPassed', {
                id: precheck.pluginId,
                version: precheck.version,
                size: formatBytes(precheck.sizeBytes),
                sha: precheck.sha256.slice(0, 12),
              })}
            </p>
            {#if precheck.review !== undefined}
              <p class="text-xs text-muted-foreground" data-testid="plugins-mine-precheck-review">
                {t('plugins.mine.precheckReviewSummary', {
                  summary: precheck.review.summary,
                })}
              </p>
            {/if}
          {/if}
          <label class="flex items-center gap-2 text-xs">
            <input type="checkbox" bind:checked={encrypted} data-testid="plugins-mine-encrypted" />
            <span>{t('plugins.mine.encrypted')}</span>
          </label>
          {#if encrypted}
            <div class="grid gap-1.5">
              <Label for="plugins-mine-password">{t('plugins.mine.password')}</Label>
              <Input
                id="plugins-mine-password"
                type="password"
                bind:value={password}
                data-testid="plugins-mine-password"
              />
            </div>
            <div class="grid gap-1.5">
              <Label for="plugins-mine-password-confirm">{t('plugins.mine.passwordConfirm')}</Label>
              <Input
                id="plugins-mine-password-confirm"
                type="password"
                bind:value={passwordConfirm}
                data-testid="plugins-mine-password-confirm"
              />
            </div>
          {/if}
          {#if form.kind === 'submit'}
            <div class="grid gap-1.5">
              <Label for="plugins-mine-readme">{t('plugins.mine.readme')}</Label>
              <Textarea id="plugins-mine-readme" bind:value={readmeMarkdown} rows={5} />
            </div>
          {:else}
            <div class="grid gap-1.5">
              <Label for="plugins-mine-release-notes">{t('plugins.mine.releaseNotes')}</Label>
              <Textarea id="plugins-mine-release-notes" bind:value={releaseNotes} rows={4} />
            </div>
          {/if}
        </div>
      {/if}

      {#if formError !== null}
        <p class="text-xs text-destructive" role="alert" data-testid="plugins-mine-form-error">
          {formError}
        </p>
      {/if}

      <div class="flex items-center gap-2">
        {#if form.kind === 'edit'}
          <Button
            size="sm"
            disabled={saving}
            onclick={() => void saveEdit()}
            data-testid="plugins-mine-save"
          >
            {transferringMedia
              ? t('plugins.mine.readmeMediaTransferring')
              : saving
                ? t('plugins.mine.saving')
                : t('plugins.mine.save')}
          </Button>
        {:else}
          <Button
            size="sm"
            disabled={submitDisabled()}
            onclick={() => void submitPackage()}
            data-testid="plugins-mine-submit-action"
          >
            {transferringMedia
              ? t('plugins.mine.readmeMediaTransferring')
              : saving
                ? t('plugins.mine.submitting')
                : t('plugins.mine.submitAction')}
          </Button>
        {/if}
        <Button size="sm" variant="ghost" onclick={closeForm} data-testid="plugins-mine-cancel">
          {t('plugins.mine.close')}
        </Button>
        {#if saving}
          <Loader2 class="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        {/if}
      </div>
    {/if}
  </DialogContent>
</Dialog>
