<script lang="ts">
  import type { PluginConsentMcp, PluginInspectOutput } from '@kepcup/shared';
  import { t, listSeparator } from '$lib/i18n';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import { formatBytes, runtimeDownloadUrl, runtimeLabel } from '../settings/mcpb-install';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import type { PluginForm } from './plugin-install';
  import { runtimeDisclosureView } from './plugin-runtime-disclosure';
  import PluginFieldForm from './PluginFieldForm.svelte';

  /**
   * 插件同意面板（D104 设计 51 §5 第 5 步）：`plugins.inspect` 推导结果的渲染，本地安装
   * 对话框、市场详情（P1）与 Bot 确认卡（P1）共用。权限与内容都来自 core 的推导，
   * 不采信清单自述；有阻断项时不渲染 user_config 表单（装不了就不用填）。
   */

  let {
    info,
    form = $bindable(),
    missing,
    ackDiff = $bindable(false),
    testid = 'plugins-consent',
    onRecheckRuntime = undefined,
    recheckingRuntime = false,
  }: {
    info: PluginInspectOutput;
    form: PluginForm;
    missing: string[];
    /** P1-2：权限扩大时的确认勾选（未勾选时确认按钮禁用）。 */
    ackDiff?: boolean;
    testid?: string;
    /**
     * 运行时缺失行旁的「重新检测」：父组件调 `environment.recheck`（失效登录 shell PATH /
     * 版本缓存）后再重新检视当前包刷新本面板。不传则不显示按钮。
     */
    onRecheckRuntime?: (() => void) | undefined;
    /** 「重新检测」在途：按钮置灰、文案切「检测中…」。 */
    recheckingRuntime?: boolean;
  } = $props();

  const updating = $derived(info.update !== null);
  const hasBlockers = $derived(
    info.blockers.length > 0 ||
      info.conflicts.length > 0 ||
      (info.existing !== null && info.update === null),
  );
  const mcpbItems = $derived(
    info.mcp.filter(
      (item): item is Extract<PluginConsentMcp, { kind: 'mcpb' }> =>
        item.kind === 'mcpb' && !item.template,
    ),
  );
  /** D125 P4：执行型插件的能力披露（null = 数据型，整块不渲染）。 */
  const runtimeView = $derived(runtimeDisclosureView(info.runtime));
  /** web-shell（remote 端点）没有系统浏览器通路：按约定置灰为「仅桌面」而非可点无效。 */
  const canOpenExternal = $derived(endpointSupports('open-external'));

  /** 运行时缺失：跳官网下载页（仅桌面端点可用，web 下按钮已置灰）。 */
  function openRuntimeDownload(kind: 'node' | 'python' | 'uv'): void {
    window.kepcup.openExternal(runtimeDownloadUrl(kind)).catch(() => undefined);
  }
</script>

<div class="space-y-3" data-testid={testid}>
  <div class="flex flex-wrap items-center gap-2">
    <Badge>{info.name}</Badge>
    <span class="text-xs text-muted-foreground"
      >{t('plugins.version', { version: info.version })}</span
    >
    <Badge variant="outline">{t(`plugins.origin.${info.origin}`)}</Badge>
    <Badge
      variant="outline"
      class={info.tier === 'developer' ? 'border-destructive text-destructive' : ''}
    >
      {t(`plugins.tier.${info.tier}`)}
    </Badge>
  </div>
  {#if info.author !== null && info.author.length > 0}
    <p class="text-xs text-muted-foreground">{t('plugins.consent.author')} {info.author}</p>
  {/if}
  {#if info.description.length > 0}
    <p class="text-xs text-muted-foreground">{info.description}</p>
  {/if}
  <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
    <span class="text-muted-foreground">{t('plugins.consent.sha')}</span>
    <code class="break-all" data-testid={`${testid}-sha`}>{info.packageSha256}</code>
    <span class="text-muted-foreground">{t('plugins.consent.size')}</span>
    <span>{formatBytes(info.sizeBytes)}</span>
  </div>

  {#if info.tier === 'developer'}
    <p
      class="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
      data-testid={`${testid}-developer-warn`}
    >
      {t('plugins.consent.developerWarn')}
    </p>
  {/if}

  {#if runtimeView !== null}
    <div class="space-y-2 rounded-md border px-2.5 py-1.5" data-testid={`${testid}-runtime`}>
      <Label class="text-xs">{t('plugins.consent.runtime')}</Label>
      <div class="grid gap-0.5" data-testid={`${testid}-runtime-network`}>
        <span class="text-xs font-medium">{t('plugins.consent.runtimeNetwork')}</span>
        {#if runtimeView.networkDomains.length === 0}
          <span class="text-xs text-muted-foreground">
            {t('plugins.consent.runtimeNetworkEmpty')}
          </span>
        {:else}
          {#each runtimeView.networkDomains as domain (domain)}
            <code class="text-xs break-all">{domain}</code>
          {/each}
          {#if runtimeView.networkWildcard}
            <span class="text-xs text-muted-foreground">
              {t('plugins.consent.runtimeNetworkWildcard')}
            </span>
          {/if}
        {/if}
      </div>
      <div class="grid gap-0.5" data-testid={`${testid}-runtime-credentials`}>
        <span class="text-xs font-medium">{t('plugins.consent.runtimeCredentials')}</span>
        {#if runtimeView.credentialFields.length === 0}
          <span class="text-xs text-muted-foreground">
            {t('plugins.consent.runtimeCredentialsEmpty')}
          </span>
        {:else}
          {#each runtimeView.credentialFields as field (field)}
            <code class="text-xs break-all">{field}</code>
          {/each}
        {/if}
      </div>
      <p class="text-xs text-muted-foreground" data-testid={`${testid}-runtime-storage`}>
        {t('plugins.consent.runtimeStorage', { quota: formatBytes(runtimeView.storageQuotaBytes) })}
      </p>
    </div>
  {/if}

  {#if hasBlockers}
    <div
      class="space-y-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
      data-testid={`${testid}-blockers`}
    >
      <p class="font-medium">{t('plugins.consent.blockers')}</p>
      {#each info.blockers as blocker (blocker)}
        <p>{blocker}</p>
      {/each}
      {#if info.conflicts.length > 0}
        <p class="font-medium">{t('plugins.consent.conflicts')}</p>
        {#each info.conflicts as conflict (`${conflict.kind}:${conflict.ref}`)}
          <p>
            {t('plugins.consent.conflictItem', { ref: conflict.ref, withWhat: conflict.withWhat })}
          </p>
        {/each}
      {/if}
      {#if info.existing !== null && info.update === null}
        <p>{t('plugins.consent.existing', { version: info.existing.version })}</p>
      {/if}
    </div>
  {/if}

  {#if updating}
    <div
      class="space-y-2 rounded-md border px-2.5 py-1.5"
      data-testid="plugins-install-update-block"
    >
      <p class="text-xs text-muted-foreground" data-testid={`${testid}-update-from`}>
        {t('plugins.update.from', { from: info.update!.from, to: info.version })}
      </p>
      {#if info.update?.permissionsExpanded === true}
        <div class="space-y-1" data-testid={`${testid}-update-added`}>
          <Label class="text-xs">{t('plugins.update.expanded')}</Label>
          {#each info.update.added as line (line)}
            <p class="text-xs">{line}</p>
          {/each}
          <label class="mt-1 flex items-center gap-2">
            <Checkbox
              checked={ackDiff}
              onCheckedChange={(checked) => {
                ackDiff = checked === true;
              }}
              data-testid="plugins-install-ack-diff"
            />
            <span class="text-xs">{t('plugins.update.ack')}</span>
          </label>
        </div>
      {/if}
    </div>
  {/if}

  {#if info.skills.length > 0}
    <div class="space-y-1.5">
      <Label class="text-xs">{t('plugins.consent.skills')}</Label>
      {#each info.skills as skill (skill.name)}
        <div class="grid gap-0.5">
          <span class="text-sm">{skill.name}</span>
          {#if skill.description.length > 0}
            <span class="text-xs text-muted-foreground">{skill.description}</span>
          {/if}
          {#if !skill.compatible}
            <span class="text-xs text-destructive">
              {t('plugins.consent.skillIncompatible', { reason: skill.incompatibleReason ?? '' })}
            </span>
          {/if}
          {#if skill.runtimeDeps.length > 0}
            <span class="text-xs text-muted-foreground">
              {t('plugins.consent.skillDeps', { deps: skill.runtimeDeps.join(listSeparator()) })}
            </span>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if info.configFields.length > 0}
    <div class="space-y-1.5" data-testid={`${testid}-plugin-config`}>
      <Label class="text-xs">{t('plugins.consent.pluginConfig')}</Label>
      {#each info.configFields as field (field.key)}
        <div class="grid gap-0.5">
          <span class="text-sm">
            {field.title}
            {#if field.required}
              <Badge variant="outline" class="ml-1 align-middle">
                {t('plugins.consent.required')}
              </Badge>
            {/if}
            {#if field.sensitive === true}
              <Badge variant="outline" class="ml-1 align-middle">
                {t('plugins.consent.sensitive')}
              </Badge>
            {/if}
          </span>
          {#if field.description !== undefined && field.description.length > 0}
            <span class="text-xs text-muted-foreground">{field.description}</span>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if info.mcp.length > 0}
    <div class="space-y-1.5">
      <Label class="text-xs">{t('plugins.consent.mcp')}</Label>
      {#each info.mcp as item (item.id)}
        <div class="grid gap-0.5">
          {#if item.kind === 'mcpb'}
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm">{item.displayName}</span>
              <Badge variant="outline">{item.serverType}</Badge>
            </div>
            {#if item.template}
              <p class="text-xs text-muted-foreground">
                {t('plugins.consent.mcpbTemplateHint')}
              </p>
            {/if}
            <Label class="mt-1 text-xs text-muted-foreground">{t('plugins.consent.mcpb')}</Label>
            <code class="block overflow-x-auto rounded bg-muted px-2 py-1.5 text-xs whitespace-pre"
              >{item.launchCommand}</code
            >
            {#if item.runtime !== null && !item.runtime.available}
              <div
                class="flex flex-wrap items-center gap-2"
                data-testid={`${testid}-runtime-missing-${item.id}`}
              >
                <span class="text-xs text-destructive">
                  {t('plugins.consent.runtimeMissing', {
                    runtime: runtimeLabel(item.runtime.kind),
                  })}
                </span>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={!canOpenExternal}
                  title={canOpenExternal ? undefined : t('settings.desktopOnly')}
                  onclick={() => openRuntimeDownload(item.runtime!.kind)}
                  data-testid={`${testid}-runtime-download-${item.id}`}
                >
                  {t('plugins.consent.runtimeDownload', {
                    runtime: runtimeLabel(item.runtime.kind),
                  })}
                </Button>
                {#if onRecheckRuntime !== undefined}
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={recheckingRuntime}
                    onclick={() => onRecheckRuntime?.()}
                    data-testid={`${testid}-runtime-recheck-${item.id}`}
                  >
                    {recheckingRuntime ? t('settings.envChecking') : t('settings.envRecheck')}
                  </Button>
                {/if}
              </div>
            {/if}
            <code class="text-xs break-all text-muted-foreground">{item.mcpbSha256}</code>
          {:else}
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm">{item.displayName}</span>
              <Badge variant="outline">{t('plugins.consent.mcpHttp', { host: item.host })}</Badge>
              {#if item.maxTools !== undefined && item.maxTools > 64}
                <Badge variant="outline">
                  {t('plugins.consent.mcpHttpToolCap', { cap: item.maxTools })}
                </Badge>
              {/if}
              {#if (item.fixedHeaders ?? []).length > 0}
                <Badge variant="outline">
                  {t('plugins.consent.mcpHttpFixedHeaders', {
                    headers: (item.fixedHeaders ?? []).join(', '),
                  })}
                </Badge>
              {/if}
            </div>
            <code class="text-xs break-all text-muted-foreground">{item.url}</code>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if !hasBlockers}
    {#if updating && mcpbItems.some((item) => item.userConfigFields.length > 0)}
      <p class="text-xs text-muted-foreground">{t('plugins.update.keepSecrets')}</p>
    {/if}
    {#each mcpbItems as item (item.id)}
      {#if item.userConfigFields.length > 0}
        <div class="space-y-2" data-testid={`${testid}-config-${item.id}`}>
          <Label class="text-xs">
            {t('plugins.consent.configTitle')} · {item.displayName}
          </Label>
          <!-- 必须 bind:：PluginFieldForm 的 setValue 整体替换 values 对象，普通传值只在
               子组件本地生效，父级 form 不更新 → 首次安装（必填敏感项无豁免）的必填校验
               恒报缺项、确认按钮禁用；市场更新流对敏感字段有「留空保留」豁免，不受影响。
               两个调用方（PluginInstallDialog / ConfirmPluginInstallBody）检视后都经
               initialPluginForm 预建 form[item.id]，键必存在，可直接 bind。 -->
          <PluginFieldForm
            fields={item.userConfigFields}
            bind:values={form[item.id]!}
            idScope={`plugin-field-${item.id}`}
            testid={`${testid}-fields-${item.id}`}
          />
        </div>
      {/if}
    {/each}
  {/if}

  {#if info.connectors.length > 0}
    <div class="space-y-1.5">
      <Label class="text-xs">{t('plugins.consent.connectors')}</Label>
      {#each info.connectors as connector (connector.slug)}
        <div class="grid gap-0.5">
          <span class="text-sm">{connector.title}</span>
          {#if connector.hosts.length > 0}
            <span class="text-xs text-muted-foreground">
              {t('plugins.consent.connectorHosts', {
                hosts: connector.hosts.join(listSeparator()),
              })}
            </span>
          {/if}
          {#if connector.scopes.length > 0}
            <span class="text-xs text-muted-foreground">
              {t('plugins.consent.connectorScopes', {
                scopes: connector.scopes.join(listSeparator()),
              })}
            </span>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if info.mail.length > 0}
    <div class="space-y-1.5">
      <Label class="text-xs">{t('plugins.consent.mail')}</Label>
      {#each info.mail as template (template.id)}
        <div class="grid gap-0.5">
          <span class="text-sm">{template.label}</span>
          <span class="text-xs text-muted-foreground">
            {template.imapHost} · {template.smtpHost}
          </span>
        </div>
      {/each}
    </div>
  {/if}

  {#if info.im.length > 0}
    <div class="space-y-1.5" data-testid={`${testid}-im`}>
      <Label class="text-xs">{t('plugins.consent.im')}</Label>
      {#each info.im as channel (channel.id)}
        <div class="grid gap-0.5">
          <span class="text-sm">{channel.label}</span>
          <span class="text-xs break-all text-muted-foreground">
            {t('plugins.consent.imEndpoint', { host: channel.apiHost })}
          </span>
          <span class="text-xs text-muted-foreground">
            {t('plugins.consent.imFeatures', {
              inbound: channel.inbound ? t('plugins.consent.imYes') : t('plugins.consent.imNo'),
              outbound: channel.outbound ? t('plugins.consent.imYes') : t('plugins.consent.imNo'),
            })}
          </span>
        </div>
      {/each}
    </div>
  {/if}

  {#if missing.length > 0}
    <p class="text-xs text-muted-foreground" data-testid={`${testid}-missing`}>
      {t('plugins.consent.requiredMissing', { fields: missing.join(listSeparator()) })}
    </p>
  {/if}
</div>
