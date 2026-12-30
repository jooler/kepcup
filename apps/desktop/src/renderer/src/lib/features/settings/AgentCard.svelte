<script lang="ts">
  import type {
    AgentAuthMethodView,
    AgentStatus,
    AgentTestResult,
    AgentView,
    SettingValues,
  } from '@kepcup/shared';
  import { t, type MessageKey, listSeparator, agentText } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { agentsStore } from '$lib/stores/agents.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import AgentIcon from './AgentIcon.svelte';
  import {
    isApiKeyOnlyAgent,
    requiresOAuthPersonalConfirm,
    shouldShowLocalAuthPreferred,
    visibleAgentAuthMethods,
  } from './agent-card-model';

  /**
   * 一个外部智能体的目录卡片（D72，design 28 §2.2）：图标、名称、简介、许可、
   * tier、登录方式、条款提示；状态与操作（启用 = 安装确认卡 → 后台安装；
   * 登录 / API key / 退出；测试连接；停用 / 卸载，有 Bot 在用时列出受影响 Bot
   * 再确认）；高级（系统 CLI、个人配置、并发）。安装进度与登录输出经
   * `agent.status` 事件实时更新。
   *
   * 设置页「智能体」、对话内 Agent 设置卡（D58）与 onboarding 订阅分支共用
   * 同一份卡片与保存 RPC；`embedded` 时只保留「启用 / 安装确认 / 登录 /
   * API key / 测试连接」（停用、卸载与高级项只在设置页）。
   *
   * 对话内设置卡（todo/conversational-app-setup.md §6.1）另用：`prefill`（Bot 的非敏感预填，
   * `enabled: true` = 建议启用，未启用时在启用按钮旁给一行提示）与 `onSaved`（测试连接通过、
   * API key 保存成功后回调，卡片据此核对并标为已应用）。
   */
  let {
    agent,
    embedded = false,
    prefill = null,
    onTested,
    onSaved,
  }: {
    agent: AgentView;
    embedded?: boolean;
    /** 非敏感预填（对话内设置卡）。 */
    prefill?: SettingValues | null;
    /** 测试连接完成（对话内设置卡据此续跑）。 */
    onTested?: (result: AgentTestResult) => void;
    /** 设置完成（测试连接通过 / API key 已保存）。 */
    onSaved?: () => void;
  } = $props();

  const suggestEnable = $derived(prefill?.enabled === true && !agent.enabled);

  let busy = $state(false);
  /**
   * 测试结果记着是谁的：卡片实例会被列表复用（设置页右栏切换智能体不换
   * 实例），只显示与当前 `agent.id` 匹配的结果——谁的报错留在谁的界面。
   */
  let testResult = $state<{ id: string; result: AgentTestResult } | null>(null);
  let installSource = $state<'managed' | 'system'>('managed');
  let installOpen = $state(false);
  let confirmAction = $state<'disable' | 'uninstall' | null>(null);
  let confirmOpen = $state(false);
  let loginOpen = $state(false);
  let loginLoading = $state(false);
  let apiKeyDraft = $state('');
  let loginInputDraft = $state('');
  let optionsBusy = $state(false);
  /** 待确认的 oauth-personal 登录（条款封号风险，用户自决）。 */
  let oauthConfirmMethod = $state<AgentAuthMethodView | null>(null);
  let oauthConfirmOpen = $state(false);

  const detected = $derived(agentsStore.options[agent.id]);
  /**
   * 默认模型：core 与渲染层版本不一致时载荷可能缺这个字段（契约里它是可选的
   * `z.string().default('')`），缺省按「智能体自己的默认」处理，不让整页崩掉。
   */
  const defaultModel = $derived(agent.defaultModel ?? '');
  /** 纯 api-key 登录的智能体：登录 = 保存 key（core 在保存后自动完成官方登记）。 */
  const apiKeyOnly = $derived(isApiKeyOnlyAgent(agent));
  /**
   * 过滤可展示的登录方式按钮：保存 key 时 core 会对单一 agent 类 key 方式自动
   * 完成官方登记，因此纯 api-key 智能体隐藏该按钮；多方式智能体（如 Antigravity）
   * 在未保存 API key 前同样隐藏 `gemini-api-key`，避免无凭据点击误触发报错。
   */
  const authMethods = $derived(visibleAgentAuthMethods(agent));
  const showAuthMethods = $derived(authMethods.length > 0);
  const showLocalAuthPreferred = $derived(shouldShowLocalAuthPreferred(agent));

  const STATUS_VARIANT: Record<AgentStatus, 'default' | 'secondary' | 'destructive' | 'outline'> = {
    available: 'outline',
    installing: 'secondary',
    needs_auth: 'secondary',
    ready: 'default',
    update_available: 'secondary',
    incompatible: 'destructive',
    error: 'destructive',
  };

  function sizeText(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
    if (bytes >= 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024 / 1024))}MB`;
    return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  }

  function termsText(): string {
    const key = agent.termsNoticeKey ?? `agents.terms.${agent.id}`;
    const text = t(key as MessageKey);
    return text === key ? t('agents.termsGeneric') : text;
  }

  function errorOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function run(action: () => Promise<unknown>): Promise<void> {
    busy = true;
    try {
      await action();
    } catch (error) {
      toast.error(t('agents.actionFailed', { error: errorOf(error) }));
    } finally {
      busy = false;
    }
  }

  function openInstall(source: 'managed' | 'system' = agent.source): void {
    installSource = source;
    installOpen = true;
  }

  async function confirmInstall(): Promise<void> {
    installOpen = false;
    const source = installSource;
    await run(() => agentsStore.enable(agent.id, source));
  }

  const isDefaultAgent = $derived(settingsStore.settings?.defaultTaskAgentId === agent.id);

  function askDisable(action: 'disable' | 'uninstall'): void {
    if (action === 'disable' && agent.usedBy.length === 0 && !isDefaultAgent) {
      void run(() => agentsStore.disable(agent.id));
      return;
    }
    confirmAction = action;
    confirmOpen = true;
  }

  async function applyConfirmed(): Promise<void> {
    const action = confirmAction;
    if (action === null) return;
    confirmOpen = false;
    await run(() =>
      action === 'disable'
        ? agentsStore.disable(agent.id, true)
        : agentsStore.uninstall(agent.id, true),
    );
  }

  async function test(): Promise<void> {
    await run(async () => {
      const result = await agentsStore.test(agent.id);
      testResult = { id: agent.id, result };
      onTested?.(result);
      if (result.ok) onSaved?.();
    });
  }

  async function detectModels(): Promise<void> {
    optionsBusy = true;
    try {
      await agentsStore.loadOptions(agent.id, true);
    } catch (error) {
      toast.error(t('agents.actionFailed', { error: errorOf(error) }));
    } finally {
      optionsBusy = false;
    }
  }

  async function setDefaultModel(value: string): Promise<void> {
    await run(() => agentsStore.configure(agent.id, { model: value }));
  }

  async function openLogin(): Promise<void> {
    loginOpen = !loginOpen;
    apiKeyDraft = '';
    loginInputDraft = '';
    if (!loginOpen || agent.authMethods.length > 0) return;
    if (!agent.authKinds.some((kind) => kind !== 'api-key' && kind !== 'anonymous')) return;
    loginLoading = true;
    try {
      await agentsStore.login(agent.id);
    } catch (error) {
      toast.error(t('agents.actionFailed', { error: errorOf(error) }));
    } finally {
      loginLoading = false;
    }
  }

  async function saveApiKey(): Promise<void> {
    const key = apiKeyDraft.trim();
    if (key.length === 0) return;
    await run(async () => {
      await agentsStore.login(agent.id, { apiKey: key });
      apiKeyDraft = '';
      toast.success(t('agents.apiKeySaved'));
      onSaved?.();
    });
  }

  async function sendLoginInput(): Promise<void> {
    const line = loginInputDraft;
    loginInputDraft = '';
    await run(() => agentsStore.login(agent.id, { input: line }));
  }

  /** 凭据策略第一级：复用本机登录（默认隔离登录根的 Provider 才有此开关）。 */
  function setReuseLocalAuth(checked: boolean): void {
    void run(() => agentsStore.configure(agent.id, { reuseLocalAuth: checked }));
  }

  /**
   * 官方登录方式入口。oauth-personal 有条款封号风险（Google Antigravity 条款
   * 第 6 条：第三方软件经个人账号访问属违约）：点击先二次确认，由用户自决。
   */
  function loginWithMethod(method: AgentAuthMethodView): void {
    if (requiresOAuthPersonalConfirm(agent, method.id)) {
      oauthConfirmMethod = method;
      oauthConfirmOpen = true;
      return;
    }
    void run(() => agentsStore.login(agent.id, { methodId: method.id }));
  }

  async function confirmOAuthLogin(): Promise<void> {
    const method = oauthConfirmMethod;
    oauthConfirmOpen = false;
    oauthConfirmMethod = null;
    if (method === null) return;
    await run(() => agentsStore.login(agent.id, { methodId: method.id }));
  }

  function toggleSystemCli(checked: boolean): void {
    if (checked) void run(() => agentsStore.enable(agent.id, 'system'));
    else openInstall('managed');
  }

  function canLogin(): boolean {
    return agent.apiKeyEnv !== null || agent.authKinds.some((kind) => kind !== 'anonymous');
  }
</script>

<div
  class="space-y-2 rounded-xl border px-4 py-3.5"
  data-testid={`agent-card-${agent.id}`}
  data-settings-anchor={`agent-${agent.id}`}
>
  <div class="flex items-start gap-3">
    <AgentIcon icon={agent.icon} name={agent.name} size="lg" />
    <div class="min-w-0 flex-1 space-y-1">
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-sm font-medium">{agent.name}</span>
        <Badge variant="outline">{t(`agents.tier.${agent.tier}` as MessageKey)}</Badge>
        <Badge variant={STATUS_VARIANT[agent.status]} data-testid={`agent-status-${agent.id}`}>
          {t(`agents.status.${agent.status}` as MessageKey)}
        </Badge>
        <span class="text-xs text-muted-foreground"
          >{t('agents.version', { version: agent.version })}</span
        >
        {#if agent.website !== null}
          <a
            class="text-xs text-muted-foreground underline"
            href={agent.website}
            target="_blank"
            rel="noreferrer">{t('agents.website')}</a
          >
        {/if}
      </div>
      <p class="text-xs text-muted-foreground">
        {agentText(agent.id, 'description', agent.description)}
      </p>
      <p class="text-xs text-muted-foreground">
        {t('agents.license', { license: agent.license })} · {t('agents.authNote', {
          note: agentText(agent.id, 'authNote', agent.authNote),
        })}
      </p>
      <p class="text-xs text-amber-600 dark:text-amber-400">{termsText()}</p>
      {#if agent.authKinds.includes('anonymous')}
        <p class="text-xs text-muted-foreground">{t('agents.anonymousHint')}</p>
      {/if}
      {#if agent.statusDetail !== null}
        <p class="text-xs text-destructive">{agent.statusDetail}</p>
      {/if}
      {#if agent.progress !== null}
        <p class="text-xs text-muted-foreground" data-testid={`agent-progress-${agent.id}`}>
          {t(`agents.stage.${agent.progress.stage}` as MessageKey)}
          {#if agent.progress.receivedBytes !== undefined}
            · {sizeText(agent.progress.receivedBytes)}{agent.progress.totalBytes
              ? ` / ${sizeText(agent.progress.totalBytes)}`
              : ''}
          {/if}
        </p>
      {/if}
      {#if agent.usedBy.length > 0}
        <p class="text-xs text-muted-foreground">
          {t('agents.usedBy', { bots: agent.usedBy.map((bot) => bot.name).join(listSeparator()) })}
        </p>
      {/if}
    </div>
  </div>

  <div class="flex flex-wrap items-center gap-2">
    {#if !agent.enabled && agent.status !== 'installing' && agent.status !== 'incompatible'}
      <Button
        size="sm"
        disabled={busy}
        onclick={() => openInstall()}
        data-testid={`agent-enable-${agent.id}`}
      >
        {agent.status === 'error' ? t('agents.retry') : t('agents.enable')}
      </Button>
      {#if suggestEnable}
        <span class="text-xs text-muted-foreground" data-testid={`agent-suggest-enable-${agent.id}`}
          >{t('agents.suggestEnable')}</span
        >
      {/if}
    {/if}
    {#if agent.enabled && (agent.status === 'update_available' || agent.status === 'error')}
      <Button size="sm" disabled={busy} onclick={() => openInstall()}>
        {agent.status === 'error' ? t('agents.retry') : t('agents.update')}
      </Button>
    {/if}
    {#if agent.enabled && agent.status !== 'installing'}
      {#if canLogin()}
        <Button
          size="sm"
          variant={agent.status === 'needs_auth' ? 'default' : 'secondary'}
          onclick={() => void openLogin()}
          data-testid={`agent-login-${agent.id}`}
        >
          {t('agents.login')}
        </Button>
      {/if}
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        onclick={() => void test()}
        data-testid={`agent-test-${agent.id}`}
      >
        {busy ? t('agents.testing') : t('agents.test')}
      </Button>
      {#if !embedded}
        <Button size="sm" variant="ghost" onclick={() => askDisable('disable')}>
          {t('agents.disable')}
        </Button>
      {/if}
    {/if}
    {#if !embedded && (agent.installedVersion !== null || agent.enabled)}
      <Button
        size="sm"
        variant="ghost"
        class="text-destructive hover:text-destructive"
        disabled={agent.status === 'installing'}
        onclick={() => askDisable('uninstall')}
      >
        {t('agents.uninstall')}
      </Button>
    {/if}
  </div>

  {#if testResult !== null && testResult.id === agent.id}
    {#if testResult.result.ok}
      <p
        class="text-xs text-emerald-600 dark:text-emerald-400"
        data-testid={`agent-test-ok-${agent.id}`}
      >
        {t('agents.testOk', { ms: testResult.result.elapsedMs, reply: testResult.result.reply })}
      </p>
    {:else}
      <p class="text-xs text-destructive">
        {t('agents.testFailed', { error: testResult.result.error ?? '' })}
      </p>
    {/if}
  {/if}

  {#if agent.enabled && agent.status !== 'installing'}
    <div class="space-y-1.5 rounded-lg bg-muted/40 p-3" data-testid={`agent-options-${agent.id}`}>
      <div class="flex items-center gap-2">
        <span class="text-xs font-medium">{t('agents.detectedOptions')}</span>
        <Button
          size="sm"
          variant="ghost"
          class="ml-auto h-6 px-2 text-xs"
          disabled={optionsBusy}
          onclick={() => void detectModels()}
          data-testid={`agent-options-refresh-${agent.id}`}
        >
          {optionsBusy ? t('agents.detectingOptions') : t('agents.detectOptions')}
        </Button>
      </div>
      {#if detected === undefined}
        <p class="text-xs text-muted-foreground">{t('agents.detectOptionsHint')}</p>
      {:else if detected.error !== null}
        <p class="text-xs text-destructive">
          {t('agents.optionsError', { error: detected.error })}
        </p>
      {:else}
        <p class="text-xs text-muted-foreground">
          {t('common.labelColon', { label: t('agents.models') })}{detected.models.length > 0
            ? detected.models.map((model) => model.name).join(listSeparator())
            : t('agents.optionsNone')}
        </p>
        {#if detected.efforts.length > 0}
          <p class="text-xs text-muted-foreground">
            {t('common.labelColon', { label: t('agents.efforts') })}{detected.efforts
              .map((effort) => effort.name)
              .join(listSeparator())}
          </p>
        {/if}
      {/if}
      <p class="text-xs text-muted-foreground">{t('agents.detectedOptionsHint')}</p>
      <div class="grid gap-1.5 border-t pt-2">
        <Label for={`agent-default-model-${agent.id}`} class="text-xs"
          >{t('agents.defaultModel')}</Label
        >
        <select
          id={`agent-default-model-${agent.id}`}
          class="flex h-8 w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
          value={defaultModel}
          disabled={busy}
          onchange={(event) => void setDefaultModel(event.currentTarget.value)}
          data-testid={`agent-default-model-${agent.id}`}
        >
          <option value="">{t('agents.defaultModelAgent')}</option>
          {#each detected?.models ?? [] as choice (choice.value)}
            <option value={choice.value}>{choice.name}</option>
          {/each}
          {#if defaultModel.length > 0 && !(detected?.models ?? []).some((choice) => choice.value === defaultModel)}
            <option value={defaultModel}>{defaultModel}</option>
          {/if}
        </select>
        <p class="text-xs text-muted-foreground">{t('agents.defaultModelHint')}</p>
      </div>
    </div>
  {/if}

  {#if loginOpen}
    <div class="space-y-2 rounded-lg bg-muted/40 p-3" data-testid={`agent-login-panel-${agent.id}`}>
      <p class="text-xs text-muted-foreground">
        {apiKeyOnly ? t('agents.loginHintApiKey') : t('agents.loginHint')}
      </p>
      {#if agent.isolatesLocalAuth}
        <!-- 凭据策略第一级（本地直读）：默认隔离登录根的 Provider 才有开关。 -->
        <div class="space-y-1" data-testid={`agent-reuse-local-auth-${agent.id}`}>
          <label class="flex items-center gap-1.5 text-xs">
            <Checkbox
              checked={agent.reuseLocalAuth}
              disabled={busy}
              onCheckedChange={(checked) => setReuseLocalAuth(checked === true)}
            />
            {t('agents.reuseLocalAuth')}
          </label>
          <p class="pl-6 text-xs text-muted-foreground">{t('agents.reuseLocalAuthHint')}</p>
          <p
            class="pl-6 text-xs font-medium text-amber-700 dark:text-amber-400"
            data-testid={`agent-reuse-local-auth-warning-${agent.id}`}
          >
            {t('agents.reuseLocalAuthWarning')}
          </p>
        </div>
      {:else if showLocalAuthPreferred}
        <p class="text-xs text-muted-foreground">{t('agents.localAuthPreferred')}</p>
      {/if}
      {#if loginLoading}
        <p class="text-xs text-muted-foreground">{t('agents.loginLoading')}</p>
      {:else if showAuthMethods}
        <div class="flex flex-wrap gap-2">
          {#each authMethods as method (method.id)}
            <Button
              size="sm"
              variant="outline"
              disabled={agent.login?.running === true}
              onclick={() => loginWithMethod(method)}
              title={method.description}
            >
              {method.name}
              <span class="text-xs text-muted-foreground"
                >（{method.type === 'terminal'
                  ? t('agents.methodTerminal')
                  : t('agents.methodAgent')}）</span
              >
            </Button>
          {/each}
        </div>
      {:else if !apiKeyOnly && agent.apiKeyEnv === null && agent.authKinds.length > 0}
        <p class="text-xs text-muted-foreground">{t('agents.loginNoMethods')}</p>
      {/if}
      {#if agent.apiKeyEnv !== null}
        <div class="flex items-center gap-2">
          <Input
            class="h-8 flex-1"
            type="password"
            placeholder={agent.hasApiKey
              ? t('agents.apiKeySet')
              : t('agents.apiKeyLabel', { env: agent.apiKeyEnv })}
            bind:value={apiKeyDraft}
          />
          <Button
            size="sm"
            disabled={apiKeyDraft.trim().length === 0}
            onclick={() => void saveApiKey()}
          >
            {t('agents.apiKeySave')}
          </Button>
        </div>
      {/if}
      {#if agent.login !== null}
        <p class="text-xs">
          {#if agent.login.running}
            {t('agents.loginRunning')}
          {:else if agent.login.error === null && agent.login.exitCode === 0}
            <span class="text-emerald-600 dark:text-emerald-400">{t('agents.loginDone')}</span>
          {:else if agent.login.error !== null}
            <span class="text-destructive"
              >{t('agents.loginFailed', { error: agent.login.error })}</span
            >
          {/if}
        </p>
        {#if agent.login.output.length > 0}
          <pre
            class="max-h-48 overflow-auto rounded bg-background p-2 text-xs whitespace-pre-wrap"
            aria-label={t('agents.loginOutput')}>{agent.login.output}</pre>
        {/if}
        {#if agent.login.running}
          <div class="flex items-center gap-2">
            <Input
              class="h-8 flex-1"
              placeholder={t('agents.loginInputPlaceholder')}
              bind:value={loginInputDraft}
              onkeydown={(event) => {
                if (event.key === 'Enter') void sendLoginInput();
              }}
            />
            <Button size="sm" variant="secondary" onclick={() => void sendLoginInput()}>
              {t('agents.loginSend')}
            </Button>
          </div>
        {/if}
      {/if}
      {#if agent.authKinds.length > 0}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onclick={() => void run(() => agentsStore.logout(agent.id))}
        >
          {t('agents.logout')}
        </Button>
      {/if}
    </div>
  {/if}

  {#if !embedded}
    <details class="text-xs">
      <summary class="cursor-pointer text-muted-foreground">{t('agents.advanced')}</summary>
      <div class="mt-2 space-y-2">
        {#if agent.systemCli !== null}
          <label class="flex items-center gap-1.5">
            <Checkbox
              checked={agent.source === 'system'}
              disabled={busy || agent.status === 'installing'}
              onCheckedChange={(checked) => toggleSystemCli(checked === true)}
            />
            {t('agents.useSystemCli')}
          </label>
          <p class="pl-6 text-muted-foreground">
            {#if !agent.systemCli.found}
              {t('agents.systemCliMissing')}
            {:else if !agent.systemCli.compatible}
              {t('agents.systemCliIncompatible', {
                version: agent.systemCli.version ?? '?',
                range: agent.systemCli.versionRange ?? '',
              })}
            {:else}
              {t('agents.systemCliFound', {
                path: agent.systemCli.path ?? '',
                version: agent.systemCli.version ?? '?',
              })}
            {/if}
          </p>
        {/if}
        <label class="flex items-center gap-1.5">
          <Checkbox
            checked={agent.loadUserConfig}
            disabled={busy}
            onCheckedChange={(checked) =>
              void run(() => agentsStore.configure(agent.id, { loadUserConfig: checked === true }))}
          />
          {t('agents.loadUserConfig')}
        </label>
        <p class="pl-6 text-muted-foreground">{t('agents.loadUserConfigHint')}</p>
        <p
          class="pl-6 font-medium text-amber-700 dark:text-amber-400"
          data-testid={`agent-load-user-config-warning-${agent.id}`}
        >
          {t('agents.loadUserConfigWarning')}
        </p>
        <label class="flex items-center gap-2">
          {t('agents.concurrency')}
          <Input
            class="h-7 w-16"
            type="number"
            min="1"
            step="1"
            disabled={busy}
            value={agent.concurrency}
            onchange={(event) => {
              const parsed = Number(event.currentTarget.value);
              const value = Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : 1;
              void run(() => agentsStore.configure(agent.id, { concurrency: value }));
            }}
          />
        </label>
      </div>
    </details>
  {/if}
</div>

<!-- oauth-personal 二次确认：条款第 6 条封号风险，由用户自决（2026-11-26 凭据策略）。 -->
<Dialog bind:open={oauthConfirmOpen}>
  <DialogContent data-testid="agent-oauth-confirm-dialog">
    {#if oauthConfirmMethod !== null}
      <DialogHeader>
        <DialogTitle>{t('agents.oauthPersonalTitle', { name: agent.name })}</DialogTitle>
        <DialogDescription>{t('agents.oauthPersonalBody')}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button
          variant="outline"
          onclick={() => (oauthConfirmOpen = false)}
          data-testid="agent-oauth-cancel"
        >
          {t('agents.cancel')}
        </Button>
        <Button onclick={() => void confirmOAuthLogin()} data-testid="agent-oauth-confirm">
          {t('agents.oauthPersonalProceed')}
        </Button>
      </DialogFooter>
    {/if}
  </DialogContent>
</Dialog>

<Dialog bind:open={installOpen}>
  <DialogContent data-testid="agent-install-dialog">
    {#if installOpen}
      {@const plan = agent.install}
      <DialogHeader>
        <DialogTitle>{t('agents.installTitle', { name: agent.name })}</DialogTitle>
        <DialogDescription>{t('agents.installBody')}</DialogDescription>
      </DialogHeader>
      <ul class="space-y-1 text-sm">
        {#if installSource === 'system' || plan.kind === 'system'}
          <li>
            {t('agents.installSystem', {
              path: agent.systemCli?.path ?? plan.source,
            })}
          </li>
        {:else}
          <li>
            {plan.sizeBytes > 0
              ? t('agents.installSize', { size: sizeText(plan.sizeBytes) })
              : t('agents.installSizeUnknown')}
          </li>
          <li class="break-all">{t('agents.installSource', { source: plan.source })}</li>
          {#if plan.prerequisites.includes('node')}
            <li>{t('agents.installPrereqNode')}</li>
          {/if}
        {/if}
        <li>{t('agents.installLicense', { license: plan.license })}</li>
        <li class="text-amber-600 dark:text-amber-400">{termsText()}</li>
      </ul>
      <DialogFooter>
        <Button variant="outline" onclick={() => (installOpen = false)}>{t('agents.cancel')}</Button
        >
        <Button onclick={() => void confirmInstall()} data-testid="agent-install-confirm">
          {t('agents.installConfirm')}
        </Button>
      </DialogFooter>
    {/if}
  </DialogContent>
</Dialog>

<Dialog bind:open={confirmOpen}>
  <DialogContent data-testid="agent-confirm-dialog">
    {#if confirmAction !== null}
      <DialogHeader>
        <DialogTitle>
          {agent.usedBy.length > 0
            ? t('agents.affectedTitle', { name: agent.name })
            : confirmAction === 'disable'
              ? t('agents.disableTitle', { name: agent.name })
              : t('agents.uninstallTitle', { name: agent.name })}
        </DialogTitle>
        <DialogDescription>
          {#if agent.usedBy.length > 0}
            {t('agents.affectedBody', {
              bots: agent.usedBy.map((bot) => bot.name).join(listSeparator()),
            })}
          {/if}
          {#if confirmAction === 'uninstall'}
            {t('agents.uninstallBody')}
          {/if}
          {#if isDefaultAgent}
            <span class="mt-1 block" data-testid="agent-confirm-default-note"
              >{t('agents.defaultAgentAffected')}</span
            >
          {/if}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" onclick={() => (confirmOpen = false)}>{t('agents.cancel')}</Button
        >
        <Button
          variant="destructive"
          onclick={() => void applyConfirmed()}
          data-testid="agent-confirm"
        >
          {confirmAction === 'disable' ? t('agents.confirmDisable') : t('agents.confirmUninstall')}
        </Button>
      </DialogFooter>
    {/if}
  </DialogContent>
</Dialog>
