<script lang="ts">
  import type {
    Conversation,
    ImAccount,
    MailAccount,
    PluginInstanceSummary,
    PluginSummary,
    ProjectPluginConnection,
    ProjectPluginConnectionKind,
  } from '@kepcup/shared';
  import { AppError } from '@kepcup/shared';
  import { ChevronDown } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { errorText, t, type MessageKey } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { appsStore } from '$lib/stores/apps.svelte';
  import {
    PLUGIN_KIND_LABEL_KEYS,
    pluginKindBadges,
    pluginProvides,
    togglePluginId,
  } from '$lib/features/bot-panel/bot-plugins';
  import ExtensionPluginConfig from '$lib/features/extension-center/ExtensionPluginConfig.svelte';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import { shell } from '$lib/stores/shell.svelte';

  /**
   * 项目详情「插件」分区（P2 注入模型步骤 4）：项目会话内的叠加授权——启用的
   * 插件对**本项目会话与任务**里的所有成员 Bot 可用（`project_plugins` 表，
   * `projects.plugins.set` 整集写入），不改变成员 Bot 自己的启用集。
   *
   * 2026-12-01 扩展：多连接插件（邮箱 / 连接器账号 / IM 账号 / MCP 实例）需要精确
   * 指定「哪个连接授权在本项目组」——展开区列出该插件的连接多选，写入
   * `project_plugin_connections`（`projects.plugins.setConnections`，按插件+kind 整集
   * 替换）。勾选集 = 项目会话/任务内的精确授权集，对全体成员 Bot 可用，不写成员
   * Bot 自己的绑定；不勾 = 维持现状（只看成员 Bot 自己的绑定）。
   *
   * 插件声明了 `config.fields` 时，展开区直接复用扩展中心的插件级配置组件
   * （`ExtensionPluginConfig`，全局生效——这里只借它的表单）。
   *
   * 团队来源（`readOnly`）：仍展示已启用的插件与连接授权供查看，但开关 / 连接勾选
   * 全部禁用，全局插件配置（`ExtensionPluginConfig`）不渲染、去市场的入口隐藏；
   * 读取错误（`plugins.loadError`）与只读提示并存显示，不被覆盖。
   */
  let {
    conversationId,
    conversation,
    readOnly = false,
  }: {
    conversationId: string;
    conversation: Conversation;
    /** 团队来源：项目插件授权写入走本机 core，disable 不让点击报错。 */
    readOnly?: boolean;
  } = $props();

  $effect(() => {
    plugins.start();
    void plugins.load().catch(() => undefined);
  });
  $effect(() => {
    appsStore.start();
  });

  // 本地乐观状态：写成功后 core 广播项目事件、会话对象被刷新时重新对齐服务端值。
  let selected = $state<string[]>([]);
  let aligned: Conversation | null = null;
  $effect(() => {
    if (conversation === aligned) return;
    aligned = conversation;
    selected = conversation.plugins ?? [];
    connections = conversation.pluginConnections ?? [];
  });

  let saving = $state(false);

  async function togglePlugin(pluginId: string, on: boolean): Promise<void> {
    if (readOnly) return;
    const next = togglePluginId(selected, pluginId, on);
    selected = next;
    saving = true;
    try {
      await core.call('projects.plugins.set', { conversationId, pluginIds: next });
    } catch (caught) {
      // 回滚到会话当前值：下次事件刷新会再对齐一次。
      selected = conversation.plugins ?? [];
      const message = caught instanceof Error ? caught.message : String(caught);
      toast.error(
        t('plugins.toast.failed', {
          reason: errorText(caught instanceof AppError ? caught.code : undefined, message),
        }),
      );
    } finally {
      saving = false;
    }
  }

  function openStore(): void {
    if (readOnly) return;
    shell.openExtensionCenter('market');
  }

  // --- 连接数据源（复用现有 RPC / store，不新增读取接口） ----------------------
  let mailAccounts = $state<MailAccount[]>([]);
  $effect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const result = (await core.call('mail.accounts.list', undefined)) as {
          accounts: MailAccount[];
        };
        if (!cancelled) mailAccounts = result.accounts;
      } catch {
        // 连接列表是提示性的：拉不到不阻塞插件启用开关。
      }
    };
    void load();
    return core.onEvent('mail.account_updated', () => {
      void load();
    });
  });

  let imAccounts = $state<ImAccount[]>([]);
  $effect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const result = (await core.call('im.accounts.list')) as { accounts: ImAccount[] };
        if (!cancelled) imAccounts = result.accounts;
      } catch {
        // 同上：提示性数据。
      }
    };
    void load();
    return core.onEvent('im.account_updated', () => {
      void load();
    });
  });

  /** MCP 实例（providesInstances 含 mcp 的插件）；随插件清单 / plugins.changed 刷新。 */
  let mcpInstances = $state<Record<string, PluginInstanceSummary[]>>({});
  $effect(() => {
    const pluginIds = plugins.plugins
      .filter((plugin) => plugin.providesInstances.includes('mcp'))
      .map((plugin) => plugin.id);
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const results = await Promise.all(
          pluginIds.map(async (pluginId) => {
            const result = (await core.call('plugins.instances.list', {
              pluginId,
            })) as { instances: PluginInstanceSummary[] };
            return [pluginId, result.instances.filter((entry) => entry.kind === 'mcp')] as const;
          }),
        );
        if (!cancelled) mcpInstances = Object.fromEntries(results);
      } catch {
        // 提示性数据：拉不到不阻塞启用开关。
      }
    };
    void load();
    return core.onEvent('plugins.changed', () => {
      void load();
    });
  });

  // --- 展开区 ---------------------------------------------------------------
  let expanded = $state<string[]>([]);

  function toggleExpanded(pluginId: string): void {
    expanded = expanded.includes(pluginId)
      ? expanded.filter((id) => id !== pluginId)
      : [...expanded, pluginId];
  }

  // --- 连接多选（项目级授权） --------------------------------------------------
  let connections = $state<ProjectPluginConnection[]>([]);
  /** 正在保存的 `${pluginId}:${kind}`（该组勾选框禁用）。 */
  let savingKey = $state<string | null>(null);

  const KIND_LABEL_KEYS: Readonly<Record<ProjectPluginConnectionKind, MessageKey>> = {
    mail: 'projectSettings.plugins.kindMail',
    connector: 'projectSettings.plugins.kindConnector',
    im: 'projectSettings.plugins.kindIm',
    mcp: 'projectSettings.plugins.kindMcp',
  };

  interface ConnectionOption {
    id: string;
    label: string;
    detail?: string;
  }

  interface ConnectionGroup {
    kind: ProjectPluginConnectionKind;
    options: ConnectionOption[];
  }

  /** 该插件当前可授权的连接（按 kind 分组；无连接返回空数组）。 */
  function connectionGroupsOf(plugin: PluginSummary): ConnectionGroup[] {
    const groups: ConnectionGroup[] = [];
    if (pluginProvides(plugin, 'mail')) {
      const options = mailAccounts
        .filter((account) => account.pluginId === plugin.id)
        .map((account) => ({ id: account.id, label: account.label, detail: account.address }));
      if (options.length > 0) groups.push({ kind: 'mail', options });
    }
    if (pluginProvides(plugin, 'connector')) {
      const options = appsStore.catalog
        .filter((entry) => entry.pluginId === plugin.id)
        .flatMap((entry) =>
          appsStore.connections
            .filter((connection) => connection.connectorId === entry.connectorId)
            .map((connection) => ({
              id: connection.id,
              label: connection.label,
              detail: entry.title,
            })),
        );
      if (options.length > 0) groups.push({ kind: 'connector', options });
    }
    if (pluginProvides(plugin, 'im')) {
      const options = imAccounts
        .filter((account) => account.pluginId === plugin.id)
        .map((account) => ({ id: account.id, label: account.label }));
      if (options.length > 0) groups.push({ kind: 'im', options });
    }
    const instances = mcpInstances[plugin.id] ?? [];
    if (instances.length > 0) {
      groups.push({
        kind: 'mcp',
        options: instances.map((instance) => ({ id: instance.id, label: instance.title })),
      });
    }
    return groups;
  }

  function isConnectionSelected(
    pluginId: string,
    kind: ProjectPluginConnectionKind,
    refId: string,
  ): boolean {
    return connections.some(
      (row) => row.pluginId === pluginId && row.kind === kind && row.refId === refId,
    );
  }

  function selectedRefIdsOf(pluginId: string, kind: ProjectPluginConnectionKind): string[] {
    return connections
      .filter((row) => row.pluginId === pluginId && row.kind === kind)
      .map((row) => row.refId);
  }

  /**
   * 勾选 / 取消一条连接：乐观更新本地集，写 `projects.plugins.setConnections`
   * （按插件+kind 整集替换）；失败回滚并 toast（风格同 togglePlugin）。
   */
  async function toggleConnection(
    pluginId: string,
    kind: ProjectPluginConnectionKind,
    refId: string,
    on: boolean,
  ): Promise<void> {
    if (readOnly) return;
    const current = selectedRefIdsOf(pluginId, kind);
    const next = on ? [...new Set([...current, refId])] : current.filter((id) => id !== refId);
    const before = connections;
    connections = [
      ...connections.filter((row) => !(row.pluginId === pluginId && row.kind === kind)),
      ...next.map((id) => ({ pluginId, kind, refId: id })),
    ];
    savingKey = `${pluginId}:${kind}`;
    try {
      await core.call('projects.plugins.setConnections', {
        conversationId,
        pluginId,
        kind,
        refIds: next,
      });
    } catch (caught) {
      connections = before;
      const message = caught instanceof Error ? caught.message : String(caught);
      toast.error(
        t('plugins.toast.failed', {
          reason: errorText(caught instanceof AppError ? caught.code : undefined, message),
        }),
      );
    } finally {
      savingKey = null;
    }
  }
</script>

<section class="space-y-3" data-settings-anchor="project-plugins">
  <p class="text-xs text-muted-foreground" data-testid="project-plugins-hint">
    {t('projectSettings.plugins.hint')}
  </p>
  {#if readOnly}
    <p class="text-xs text-muted-foreground" data-testid="project-plugins-readonly-hint">
      {t('projectSettings.teamReadOnlyHint')}
    </p>
  {/if}
  {#if plugins.loadError !== null}
    <p class="text-xs text-destructive" data-testid="project-plugins-error">
      {t('plugins.loadFailed', { reason: plugins.loadError })}
    </p>
  {:else if plugins.plugins.length === 0 && !plugins.loading}
    <div class="flex items-center gap-2">
      <p class="text-xs text-muted-foreground" data-testid="project-plugins-empty">
        {t('projectSettings.plugins.empty')}
      </p>
      {#if !readOnly}
        <Button
          size="sm"
          variant="ghost"
          class="h-7 px-2 text-xs"
          onclick={openStore}
          data-testid="project-plugins-open-store"
        >
          {t('botPanel.plugins.openStore')}
        </Button>
      {/if}
    </div>
  {:else}
    <div class="space-y-1.5" data-testid="project-plugins">
      {#each plugins.plugins as plugin (plugin.id)}
        {@const kinds = pluginKindBadges(plugin)}
        {@const enabled = selected.includes(plugin.id)}
        {@const groups = connectionGroupsOf(plugin)}
        {@const hasConfig = plugin.configFields.length > 0}
        {@const expandable = hasConfig || groups.length > 0}
        <div
          class="rounded-lg border"
          data-testid={`project-plugins-${plugin.id}`}
          data-enabled={enabled ? 'true' : 'false'}
        >
          <div class="flex items-center gap-2 px-2.5 py-2 text-sm">
            <Checkbox
              checked={enabled}
              disabled={saving || readOnly}
              onCheckedChange={(checked) => void togglePlugin(plugin.id, checked === true)}
              data-testid={`project-plugins-toggle-${plugin.id}`}
            />
            <button
              type="button"
              class="min-w-0 flex-1 truncate text-left font-medium disabled:cursor-default"
              disabled={!expandable}
              onclick={() => toggleExpanded(plugin.id)}
              data-testid={`project-plugins-name-${plugin.id}`}
            >
              {plugin.name}
            </button>
            {#each kinds as kind (kind)}
              <Badge variant="secondary" data-testid={`project-plugins-kind-${kind}-${plugin.id}`}>
                {t(PLUGIN_KIND_LABEL_KEYS[kind])}
              </Badge>
            {/each}
            {#if expandable}
              <Button
                variant="ghost"
                size="icon"
                class="size-7 shrink-0 text-muted-foreground"
                title={t('projectSettings.plugins.detail')}
                aria-label={t('projectSettings.plugins.detail')}
                aria-expanded={expanded.includes(plugin.id)}
                onclick={() => toggleExpanded(plugin.id)}
                data-testid={`project-plugins-expand-${plugin.id}`}
              >
                <ChevronDown
                  class="size-4 transition-transform {expanded.includes(plugin.id)
                    ? 'rotate-180'
                    : ''}"
                  aria-hidden="true"
                />
              </Button>
            {/if}
          </div>

          {#if expanded.includes(plugin.id)}
            <div
              class="space-y-3 border-t px-2.5 py-2.5"
              data-testid={`project-plugins-detail-${plugin.id}`}
            >
              {#if !enabled}
                <p
                  class="text-xs text-muted-foreground"
                  data-testid={`project-plugins-enable-first-${plugin.id}`}
                >
                  {t('projectSettings.plugins.enableFirst')}
                </p>
              {/if}

              {#if hasConfig && !readOnly}
                <div data-testid={`project-plugins-config-${plugin.id}`}>
                  <p class="mb-1 text-xs font-medium">
                    {t('projectSettings.plugins.configHeading')}
                  </p>
                  <p class="mb-2 text-xs text-muted-foreground">
                    {t('projectSettings.plugins.configGlobalHint')}
                  </p>
                  <ExtensionPluginConfig pluginId={plugin.id} />
                </div>
              {/if}

              {#if groups.length > 0}
                <div data-testid={`project-plugins-connections-${plugin.id}`}>
                  <p class="text-xs font-medium">
                    {t('projectSettings.plugins.connections')}
                  </p>
                  <p class="mt-0.5 mb-2 text-xs text-muted-foreground">
                    {t('projectSettings.plugins.connectionsHint')}
                  </p>
                  <div class="space-y-2.5">
                    {#each groups as group (group.kind)}
                      {@const busy = savingKey === `${plugin.id}:${group.kind}`}
                      <div data-testid={`project-plugins-${group.kind}-${plugin.id}`}>
                        <p class="mb-1 text-xs text-muted-foreground">
                          {t(KIND_LABEL_KEYS[group.kind])}
                        </p>
                        <ul class="space-y-1">
                          {#each group.options as option (option.id)}
                            <li class="flex items-center gap-2">
                              <Checkbox
                                checked={isConnectionSelected(plugin.id, group.kind, option.id)}
                                disabled={!enabled || busy || readOnly}
                                onCheckedChange={(checked) =>
                                  void toggleConnection(
                                    plugin.id,
                                    group.kind,
                                    option.id,
                                    checked === true,
                                  )}
                                data-testid={`project-plugins-connection-${plugin.id}-${group.kind}-${option.id}`}
                              />
                              <span class="min-w-0 flex-1 truncate text-sm">{option.label}</span>
                              {#if option.detail !== undefined && option.detail !== ''}
                                <span class="max-w-48 truncate text-xs text-muted-foreground">
                                  {option.detail}
                                </span>
                              {/if}
                            </li>
                          {/each}
                        </ul>
                      </div>
                    {/each}
                  </div>
                </div>
              {:else}
                <div class="flex items-center gap-2">
                  <p class="min-w-0 flex-1 text-xs text-muted-foreground">
                    {t('projectSettings.plugins.noConnections')}
                  </p>
                  {#if !readOnly}
                    <Button
                      size="sm"
                      variant="ghost"
                      class="h-7 px-2 text-xs"
                      onclick={openStore}
                      data-testid={`project-plugins-open-extension-${plugin.id}`}
                    >
                      {t('projectSettings.plugins.openExtension')}
                    </Button>
                  {/if}
                </div>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</section>
