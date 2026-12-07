<script lang="ts">
  /**
   * Bot 详情「插件」区块（P5 插件实体化）：只列**已添加给该 Bot** 的插件（卡片），
   * 右上角 `+` 打开「添加插件」弹框（已安装插件网格 + 搜索 + 添加到 Bot）；卡片右下角
   * 移除。展开仍承载连接账号 / 邮箱账号 / 手动工具服务的细选——控件从旧 apps / mcp /
   * mail 三区块原样搬入，Bot 私有语义不变。未添加的插件其能力对该 Bot 不可见；
   * InkCop 与智能体引擎不属插件，仍在各自区块。
   */
  import { untrack } from 'svelte';
  import type { AppChoiceGroup } from './bot-apps';
  import type {
    BotProfile,
    MailAccount,
    PluginInstanceSummary,
    PluginSummary,
  } from '@kepcup/shared';
  import { ChevronDown, Plus, Search, X } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t, errorText } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { appsStore } from '$lib/stores/apps.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { capabilityEntries } from '$lib/features/plugins/capability-entries.svelte';
  import PluginIcon from '$lib/features/plugins/PluginIcon.svelte';
  import BotMailBindings from '$lib/features/mail/BotMailBindings.svelte';
  import BotImBindings from '$lib/features/extension-center/BotImBindings.svelte';
  import BotSshHosts from './BotSshHosts.svelte';
  import { appIconSrc, appInitial } from '$lib/features/apps/app-catalog';
  import { CONNECTION_STATUS_LABEL_KEYS } from '$lib/features/apps/connect-flow';
  import { appUnattendedNotice, countRiskyTools, mcpUnattendedNotice } from '../approvals/mcp-risk';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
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
  import {
    accountHintKey,
    appChoiceGroups,
    appToolEstimate,
    danglingConnectionIds,
    selectAppConnection,
  } from './bot-apps';
  import {
    CAPABILITY_ENTRIES_MAX,
    ENTRY_GROUP_LABEL_KEYS,
    PLUGIN_KIND_LABEL_KEYS,
    addedPlugins,
    dedupeEntryRefs,
    enabledPluginCount,
    entryRefsOfEnabledPlugins,
    entryRefsStillKnown,
    groupEntriesByCapability,
    knownEntryRefKeys,
    manualToolServers,
    matchesPluginQuery,
    pluginKindBadges,
    pluginProvides,
    saveableEntryRefs,
    staleEnabledPluginIds,
    toggleEntryRef,
    togglePluginId,
  } from './bot-plugins';

  let {
    profile,
    /** 已有 Bot 时开关走 `plugins.setBotPlugins`；新建（无 id）直接写 profile 草稿。 */
    botId,
    /** 选中连接账号后的钩子：BotProfileForm 用来检查外部智能体 + apps 包的一次性说明。 */
    onConnectionSelected,
  }: {
    profile: BotProfile;
    botId?: string;
    onConnectionSelected?: () => void;
  } = $props();

  $effect(() => {
    plugins.start();
    void plugins.load().catch(() => undefined);
  });
  $effect(() => {
    // D124：模型条目视图（Bot 勾选数据源）；plugins.changed 由 store 自行重拉。
    capabilityEntries.start();
    void capabilityEntries.load().catch(() => undefined);
  });
  $effect(() => {
    appsStore.start();
  });

  // --- 「插件已停用」标记的邮件面（P4，P2 遗留②）：本 Bot 绑定的邮箱账号列表 -------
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
        // 标记是提示性的：拉不到（如旧端点）不阻塞区块。
      }
    };
    void load();
    return core.onEvent('mail.account_updated', () => {
      void load();
    });
  });

  // --- 启用开关（plugin_ids 整集写入） --------------------------------------
  let saving = $state(false);
  const enabledIds = $derived(new Set(profile.runtime.plugin_ids ?? []));
  /** 这个 Bot 已添加的插件（只列这些；未添加的能力对它不可见）。 */
  const added = $derived(addedPlugins(plugins.plugins, profile.runtime.plugin_ids));
  /** 已添加且仍在已装清单里的插件 id（有效条目的边界：既在 plugin_ids 又已安装）。 */
  const addedIds = $derived(added.map((plugin) => plugin.id));

  // 清单快照自愈：启用集引用了清单里没有的 id（快照停在安装前——事件偶发丢失 /
  // 插件在别处写入）时强拉一次清单，卡片不再依赖「刷新窗口」。判定与防循环边界
  // 在 `staleEnabledPluginIds`（bot-plugins.ts，含单测）。healed 记录**必须**是
  // 普通集合：它在 effect 内读写，若换成响应式 Set，.has() 会把写入变成依赖，
  // 自愈标记自己触发自己重跑成死循环。
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 非界面状态，见上。
  const healedMissingIds = new Set<string>();
  $effect(() => {
    if (!plugins.loaded || plugins.loading) return;
    const missing = staleEnabledPluginIds(enabledIds, plugins.plugins, healedMissingIds);
    if (missing.length === 0) return;
    for (const id of missing) healedMissingIds.add(id);
    void plugins.load(true).catch(() => undefined);
  });

  // --- 模型条目勾选（D124，capability_entries 整集写入） ---------------------
  /** Bot 已勾选的条目引用（去重；缺失视作空集）。 */
  const entryRefs = $derived(dedupeEntryRefs(profile.runtime.capability_entries));
  /** 已装插件的当前条目键集合（清单加载成功后才可信）。 */
  const knownEntryKeys = $derived(knownEntryRefKeys(capabilityEntries.groups));
  /**
   * 仍可写的引用：条目清单已加载时，插件更新删掉条目的残留引用一并剔除（否则
   * `setBotCapabilityEntries` 会因「条目不存在」整批拒绝，而卡上已无勾选框可取消）。
   */
  const liveEntryRefs = $derived(
    capabilityEntries.loaded ? entryRefsStillKnown(entryRefs, knownEntryKeys) : entryRefs,
  );
  /**
   * 计入 16 条上限的引用：只算来源插件仍「已添加 + 已安装」的条目。插件被移出 Bot /
   * 卸载后其引用永不生效（core `entriesFor` 与 plugin_ids 求交），却会占满上限且
   * 卡上没有可取消的勾选框——上限按有效引用计，下一次条目保存时残留引用被清掉。
   */
  const activeEntryRefs = $derived(entryRefsOfEnabledPlugins(liveEntryRefs, addedIds));
  /** 残留引用（来源插件已不在已装清单）：灰行展示，保存时不发送。 */
  const uninstalledEntryRefs = $derived(entryRefs.filter((ref) => !plugins.has(ref.plugin)));
  /** 展开区按能力分组的条目（每插件）。 */
  function entryGroupsOf(pluginId: string) {
    return groupEntriesByCapability(capabilityEntries.entriesOf(pluginId));
  }
  function entryRefOn(pluginId: string, entryId: string): boolean {
    return entryRefs.some((ref) => ref.plugin === pluginId && ref.entry === entryId);
  }
  function canCheckMoreEntries(): boolean {
    return activeEntryRefs.length < CAPABILITY_ENTRIES_MAX;
  }
  /** 「去配置」：跳扩展中心该插件的详情（模型条目 + 账号实例）。 */
  function openEntryConfig(pluginId: string): void {
    shell.extensionCenterPluginFocus = pluginId;
    shell.openExtensionCenter('installed');
  }

  /**
   * 条目勾选（与 `togglePlugin` 同交互）：有 Bot 即整集替换 RPC（失败 toast、
   * 本地不变＝回滚；成功后本地对齐避免回声窗口闪烁）；新建表单直接写草稿。
   * 不生效的残留引用（插件已卸载 / 已移出本 Bot / 插件更新删掉了该条目）不发送
   * （core 对未知 ref 整批拒绝，60 §决策 5 的落地）——有效边界 = 已添加 + 已安装 +
   * 当前清单里仍存在的条目。
   */
  async function toggleEntry(pluginId: string, entryId: string, on: boolean): Promise<void> {
    const kept = toggleEntryRef(profile.runtime.capability_entries, pluginId, entryId, on);
    const known = capabilityEntries.loaded ? entryRefsStillKnown(kept, knownEntryKeys) : kept;
    const next = saveableEntryRefs(known, addedIds);
    if (botId === undefined) {
      profile.runtime.capability_entries = next;
      return;
    }
    saving = true;
    try {
      await core.call('plugins.setBotCapabilityEntries', { botId, entries: next });
      profile.runtime.capability_entries = next;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(t('plugins.toast.failed', { reason: errorText(undefined, message) }));
    } finally {
      saving = false;
    }
  }

  // --- mcp 实例（P4-M2）：已添加插件的工具服务实例，展开区逐个勾选授权 ---------
  // 实例 server 的注入 = 插件启用 ∧ 本 Bot 勾选（`mcp_server_ids`），与 mail/im 的
  // 账号绑定同语义；数据随已添加插件集与 plugins.changed 刷新。
  let mcpInstances = $state<Record<string, PluginInstanceSummary[]>>({});
  $effect(() => {
    const pluginIds = added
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
        // 提示性数据：拉不到不阻塞区块（勾选列表留空，实例管理仍在插件卡）。
      }
    };
    void load();
    return core.onEvent('plugins.changed', () => {
      void load();
    });
  });
  /** 展开区的实例勾选项（按插件 id）；serverId 由 core 派生（summary 携带）。 */
  function instancesOf(pluginId: string): PluginInstanceSummary[] {
    return mcpInstances[pluginId] ?? [];
  }

  // --- 添加弹框：已安装插件的卡片网格 + 全宽搜索 ----------------------------
  let addOpen = $state(false);
  let addQuery = $state('');
  const addCandidates = $derived(
    plugins.plugins.filter((plugin) => matchesPluginQuery(plugin, addQuery)),
  );

  function openAddDialog(): void {
    addQuery = '';
    addOpen = true;
    // 打开即强拉一次清单：事件偶发丢失 / 跨弹窗时序下列表可能停在旧快照
    //（刚装的插件不出现，要刷新窗口才回来），以打开动作为准兜底。
    void plugins.load(true).catch(() => undefined);
  }

  async function addPlugin(plugin: PluginSummary): Promise<void> {
    if (enabledIds.has(plugin.id) || !plugin.enabled) return;
    await togglePlugin(plugin, true);
  }

  async function togglePlugin(plugin: PluginSummary, on: boolean): Promise<void> {
    const next = togglePluginId(profile.runtime.plugin_ids, plugin.id, on);
    if (botId === undefined) {
      // 新建表单还没有 id：启用集随 Profile 一起提交。
      profile.runtime.plugin_ids = next;
      return;
    }
    saving = true;
    try {
      await core.call('plugins.setBotPlugins', { botId, pluginIds: next });
      // core 广播 bots.changed → 右栏重克隆草稿；本地先行对齐，避免回声窗口闪烁。
      profile.runtime.plugin_ids = next;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(t('plugins.toast.failed', { reason: errorText(undefined, message) }));
    } finally {
      saving = false;
    }
  }

  // --- 类别徽标（协议不可见：mcp 显示「工具」，文案键见 bot-plugins.ts） ------

  // --- 展开细选 --------------------------------------------------------------
  let expanded = $state<string[]>([]);

  function toggleExpanded(pluginId: string): void {
    expanded = expanded.includes(pluginId)
      ? expanded.filter((id) => id !== pluginId)
      : [...expanded, pluginId];
  }

  // 停用插件时收起它的细选（「仅启用时可见」）。
  $effect(() => {
    const enabled = enabledIds;
    const open = untrack(() => expanded);
    const next = open.filter((id) => enabled.has(id));
    if (next.length !== open.length) expanded = next;
  });

  // --- 连接账号（现 bot-apps 控件，按插件归属分组） ---------------------------
  const appGroups = $derived(
    appChoiceGroups(appsStore.catalog, appsStore.connections, profile.runtime.app_connection_ids),
  );
  /** 连接器目录条目的来源插件 id（目录条目携带；本机自建 / 残留为 null）。 */
  function groupPluginId(group: AppChoiceGroup): string | null {
    return (
      appsStore.catalog.find((entry) => entry.connectorId === group.connectorId)?.pluginId ?? null
    );
  }

  function groupsOf(plugin: PluginSummary): AppChoiceGroup[] {
    return appGroups.filter((group) => groupPluginId(group) === plugin.id);
  }

  /** 本机自建连接（无属主插件）的分组：不受插件启用集约束，独立成组管理。 */
  const localGroups = $derived(appGroups.filter((group) => groupPluginId(group) === null));

  /**
   * Bot 已选用、但属主插件已不在已装清单的账号（插件卸载后残留）：单独列出便于移除。
   * 本机连接（属主为 null）不算残留——它们没有可卸载的插件。
   */
  const orphanGroups = $derived(
    appGroups.filter((group) => {
      const owner = groupPluginId(group);
      return owner !== null && group.selectedConnectionId !== null && !plugins.has(owner);
    }),
  );

  /** 属主插件已停用（或插件行上已勾账号但插件未启用）→ 行上标「插件已停用」。 */
  function pluginDisabledWithAccounts(plugin: PluginSummary): boolean {
    if (plugin.enabled && enabledIds.has(plugin.id)) return false;
    const hasConnections = groupsOf(plugin).some((group) => group.selectedConnectionId !== null);
    // P4（P2 遗留②复核）：邮件实例账号一并计入——绑定给本 Bot、属主是该插件的账号，
    // 插件未启用时对该 Bot 不可见（core 装配层同口径），提示标记覆盖到邮件。
    const hasMail =
      botId !== undefined &&
      mailAccounts.some(
        (account) => account.botIds.includes(botId) && account.pluginId === plugin.id,
      );
    return hasConnections || hasMail;
  }

  const selectedAppConnections = $derived(
    appsStore.connections.filter((connection) =>
      profile.runtime.app_connection_ids.includes(connection.id),
    ),
  );
  // 拉所选连接的工具清单——查询会连到服务端，所以只在选中集合（id）变化、或缓存被清
  // （`invalidateTools`：状态推送 / 连接完成）时重拉。已缓存的不会重复拉、失败的不会循环。
  const selectedAppKey = $derived(selectedAppConnections.map((c) => c.id).join(','));
  $effect(() => {
    const key = selectedAppKey;
    if (key.length === 0) return;
    const cache = appsStore.toolsByConnection;
    const ids = untrack(() => selectedAppConnections.map((c) => c.id));
    for (const id of ids) {
      if (cache[id] !== undefined) continue;
      // A failed query leaves the cache empty: the estimate reports it as unknown, never as 0.
      void appsStore.connectionTools(id).catch(() => undefined);
    }
  });
  const appTools = $derived(appToolEstimate(selectedAppConnections, appsStore.toolsByConnection));
  const appNotice = $derived(
    appUnattendedNotice({
      selectedConnectionCount: selectedAppConnections.length,
      unattendedEnabled: permissions.unattended.enabled,
    }),
  );

  function selectApp(connectorId: string, connectionId: string | null): void {
    profile.runtime.app_connection_ids = selectAppConnection(
      profile.runtime.app_connection_ids,
      appsStore.connections,
      connectorId,
      connectionId,
    );
    if (connectionId !== null) onConnectionSelected?.();
  }

  function removeApp(connectorId: string): void {
    selectApp(connectorId, null);
  }

  /**
   * 已选、但连接行已不存在的 id（流程收尾删行 / 别处断开）。不属于任何分组，单独列出并可移除；
   * 留着会让 core 拒绝这个 Bot 的所有 Profile 写入。连接列表还没读到时不要误报。
   */
  const danglingIds = $derived(
    appsStore.loaded
      ? danglingConnectionIds(profile.runtime.app_connection_ids, appsStore.connections).filter(
          // `custom:` 占位连接走 `mcp_server_ids`，连接列表默认不含，不是悬挂引用。
          (id) => !id.startsWith('custom:'),
        )
      : [],
  );

  function removeDangling(connectionId: string): void {
    profile.runtime.app_connection_ids = profile.runtime.app_connection_ids.filter(
      (id) => id !== connectionId,
    );
  }

  /** 账号选择器（从旧 apps 区块搬入）：只列有已连接账号的应用，多账号展开挑。 */
  let pickerTitle = $state('');
  let pickerOpen = $state(false);
  let pickerGroups = $state<AppChoiceGroup[]>([]);
  let expandedPickerApps = $state<string[]>([]);

  /**
   * 账号选择器：只列**已结算**且已有账号的应用（未连接 / 授权流程尚未走完的不进列表），
   * 多账号展开挑。选中即写回 Profile，**不重跑授权**。给 `connectorId` 时只看该应用
   * （行上的「选择账号 / 更换账号」）。
   */
  function openAppsPicker(plugin: PluginSummary, connectorId?: string): void {
    pickerGroups = groupsOf(plugin).filter(
      (group) =>
        group.accounts.length > 0 &&
        (connectorId === undefined || group.connectorId === connectorId),
    );
    expandedPickerApps = [];
    pickerTitle = plugin.name;
    pickerOpen = true;
  }

  function openLocalAppsPicker(): void {
    pickerGroups = localGroups.filter((group) => group.accounts.length > 0);
    expandedPickerApps = [];
    pickerTitle = t('botPanel.plugins.localAccounts');
    pickerOpen = true;
  }

  function togglePickerApp(connectorId: string): void {
    expandedPickerApps = expandedPickerApps.includes(connectorId)
      ? expandedPickerApps.filter((id) => id !== connectorId)
      : [...expandedPickerApps, connectorId];
  }

  function pickAppAccount(connectorId: string, connectionId: string): void {
    selectApp(connectorId, connectionId);
    pickerOpen = false;
    expandedPickerApps = [];
  }

  // --- 手动工具服务（现 bot-mcp 控件，仅手动 server） -------------------------
  // 插件承载的 server 不在这里：固定投影（plugin 来源）随插件启用集自动可用
  // （P2 §3.3）；实例来源（instance，P4-M2）在插件卡展开区逐个勾选授权。
  const mcpOptions = $derived(manualToolServers(settingsStore.settings?.mcpServers ?? []));
  // 无人值守风险提示覆盖**所有**勾选的 server（手动 + 实例——实例勾选也在
  // `mcp_server_ids` 里，风险语义相同）。
  const selectedMcpServers = $derived(
    (settingsStore.settings?.mcpServers ?? []).filter(
      (server) => server.enabled && profile.runtime.mcp_server_ids.includes(server.id),
    ),
  );
  let mcpRiskyCount = $state<number | null>(null);
  let mcpRiskUnknown = $state(false);
  const selectedMcpKey = $derived(selectedMcpServers.map((server) => server.id).join(','));
  $effect(() => {
    const key = selectedMcpKey;
    const unattendedOn = permissions.unattended.enabled;
    if (!unattendedOn || key.length === 0) {
      mcpRiskyCount = null;
      mcpRiskUnknown = false;
      return;
    }
    const servers = untrack(() => selectedMcpServers);
    let cancelled = false;
    // An unreachable server (error / rejection) is unknown, never "0 risky".
    void Promise.all(
      servers.map((server) =>
        settingsStore
          .mcpToolRisks(server.id)
          .then((report) =>
            report.error !== undefined ? null : countRiskyTools(server, report.tools),
          )
          .catch(() => null),
      ),
    ).then((counts) => {
      if (cancelled) return;
      mcpRiskyCount = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
      mcpRiskUnknown = counts.some((count) => count === null);
    });
    return () => {
      cancelled = true;
    };
  });
  const mcpNotice = $derived(
    mcpUnattendedNotice({
      selectedServerCount: selectedMcpServers.length,
      unattendedEnabled: permissions.unattended.enabled,
      riskyCount: mcpRiskyCount,
      riskUnknown: mcpRiskUnknown,
    }),
  );

  function toggleMcpServer(id: string, checked: boolean): void {
    const selected = profile.runtime.mcp_server_ids.filter((entry) => entry !== id);
    profile.runtime.mcp_server_ids = checked ? [...selected, id] : selected;
  }

  // --- 邮箱（现 BotMailBindings 控件）：邮件插件展开区承载；还没有邮件插件时，
  //     只有存量「系统账号」（无属主插件）才单独列出，避免空白邮箱段干扰插件列表。
  const mailPlugins = $derived(plugins.plugins.filter((plugin) => pluginProvides(plugin, 'mail')));
  const legacyMailAccounts = $derived(mailAccounts.filter((account) => account.pluginId === null));

  function openStore(): void {
    shell.openExtensionCenter('market');
  }

  function openCatalog(): void {
    shell.openExtensionCenter('connections');
  }

  const enabledSummary = $derived(enabledPluginCount(profile.runtime.plugin_ids, plugins.plugins));
</script>

<div class="space-y-2" data-testid="bot-plugins" data-settings-anchor="bot-plugins">
  <!-- 旧区块（应用 / MCP 服务器）深链锚点的别名落点：shared settings-catalog 的
       bot.apps / bot.mcp-servers 条目仍指向它们，收编后统一落到「插件」区块顶部。 -->
  <div class="hidden" data-settings-anchor="bot-apps"></div>
  <div class="hidden" data-settings-anchor="bot-mcp"></div>

  <div class="flex items-center gap-2">
    <Label>{t('botPanel.sections.plugins')}</Label>
    <span class="text-xs text-muted-foreground">
      {enabledSummary > 0
        ? t('botPanel.plugins.summaryEnabled', { count: enabledSummary })
        : t('botPanel.plugins.summaryNone')}
    </span>
    <Button
      size="icon"
      variant="ghost"
      class="ml-auto size-7 shrink-0 text-muted-foreground"
      title={t('botPanel.plugins.add')}
      aria-label={t('botPanel.plugins.add')}
      disabled={plugins.loading}
      onclick={openAddDialog}
      data-testid="bot-plugins-add"
    >
      <Plus class="size-4" aria-hidden="true" />
    </Button>
  </div>
  <p class="text-xs text-muted-foreground">{t('botPanel.plugins.hint')}</p>

  {#if plugins.loadError !== null}
    <p class="text-xs text-destructive" data-testid="bot-plugins-error">
      {t('plugins.loadFailed', { reason: plugins.loadError })}
    </p>
  {:else if plugins.plugins.length === 0 && !plugins.loading}
    <div class="flex items-center gap-2">
      <p class="min-w-0 flex-1 text-xs text-muted-foreground" data-testid="bot-plugins-empty">
        {t('botPanel.plugins.empty')}
      </p>
      <Button
        size="sm"
        variant="ghost"
        class="h-7 shrink-0 px-2 text-xs"
        onclick={openStore}
        data-testid="bot-plugins-open-store"
      >
        {t('botPanel.plugins.openStore')}
      </Button>
    </div>
  {:else if added.length === 0}
    <div
      class="flex items-center gap-2 rounded-lg border border-dashed px-3 py-2.5"
      data-testid="bot-plugins-none-added"
    >
      <p class="min-w-0 flex-1 text-xs text-muted-foreground">
        {t('botPanel.plugins.noneAdded')}
      </p>
      <Button
        size="sm"
        variant="secondary"
        class="h-7 shrink-0 gap-1 px-2 text-xs"
        onclick={openAddDialog}
        data-testid="bot-plugins-add-empty"
      >
        <Plus class="size-3.5" aria-hidden="true" />
        {t('botPanel.plugins.add')}
      </Button>
    </div>
  {:else}
    <div class="space-y-1.5">
      {#each added as plugin (plugin.id)}
        {@const kinds = pluginKindBadges(plugin)}
        {@const expandable =
          // `?? ''`：旧 core 进程（usage 字段引入前的构建）返回的清单没有该字段，别让它崩区块。
          (plugin.usage ?? '').length > 0 ||
          groupsOf(plugin).length > 0 ||
          pluginProvides(plugin, 'mcp') ||
          pluginProvides(plugin, 'mail') ||
          pluginProvides(plugin, 'im') ||
          plugin.providesInstances.includes('ssh-host') ||
          plugin.providesInstances.includes('capability-model')}
        <div
          class="rounded-lg border px-2.5 py-2"
          data-testid={`bot-plugins-${plugin.id}`}
          data-enabled="true"
        >
          <div class="flex items-start gap-2">
            <PluginIcon src={plugin.iconDataUri} label={plugin.name} class="size-8" />
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="min-w-0 truncate text-sm font-medium">{plugin.name}</span>
                {#each kinds as kind (kind)}
                  <Badge variant="secondary" data-testid={`bot-plugins-kind-${kind}-${plugin.id}`}>
                    {t(PLUGIN_KIND_LABEL_KEYS[kind])}
                  </Badge>
                {/each}
              </div>
              {#if plugin.description.length > 0}
                <p class="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {plugin.description}
                </p>
              {/if}
              {#if !plugin.enabled}
                <p
                  class="mt-0.5 text-xs text-muted-foreground"
                  data-testid={`bot-plugins-app-disabled-${plugin.id}`}
                >
                  {t('botPanel.plugins.appDisabled')}
                </p>
              {/if}
              {#if pluginDisabledWithAccounts(plugin)}
                <p
                  class="mt-0.5 text-xs text-muted-foreground"
                  data-testid={`bot-plugins-plugin-disabled-${plugin.id}`}
                >
                  {t('botPanel.plugins.pluginDisabled')}
                </p>
              {/if}
            </div>
            {#if expandable}
              <Button
                variant="ghost"
                size="icon"
                class="size-7 shrink-0 text-muted-foreground"
                title={t('botPanel.plugins.detail')}
                aria-label={t('botPanel.plugins.detail')}
                onclick={() => toggleExpanded(plugin.id)}
                data-testid={`bot-plugins-expand-${plugin.id}`}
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
              class="mt-2 space-y-2 border-t pt-2"
              data-testid={`bot-plugins-detail-${plugin.id}`}
            >
              {#if (plugin.usage ?? '').length > 0}
                <!-- 启用说明（2026-11-03 起清单必填）：展开即可看到「启用后还要做什么」。 -->
                <div data-testid={`bot-plugins-usage-${plugin.id}`}>
                  <p class="text-xs font-medium">{t('botPanel.plugins.usage')}</p>
                  <p class="mt-0.5 text-xs break-words whitespace-pre-line text-muted-foreground">
                    {plugin.usage}
                  </p>
                </div>
              {/if}
              {#if groupsOf(plugin).length > 0}
                <Label class="text-xs">{t('botPanel.plugins.connections')}</Label>
                <div class="space-y-2" data-testid={`bot-plugins-connections-${plugin.id}`}>
                  {#each groupsOf(plugin) as group (group.connectorId)}
                    {@const icon = appIconSrc(group.iconDataUri)}
                    {@const account =
                      group.accounts.find(
                        (entry) => entry.connection.id === group.selectedConnectionId,
                      ) ?? null}
                    <div
                      class="rounded-lg border px-2.5 py-2"
                      data-testid={`bot-apps-${group.connectorId}`}
                      data-selected={group.selectedConnectionId ?? ''}
                    >
                      <div class="flex items-center gap-2">
                        {#if icon !== null}
                          <img
                            src={icon}
                            alt=""
                            class="size-5 shrink-0 rounded"
                            aria-hidden="true"
                          />
                        {:else}
                          <span
                            class="flex size-5 shrink-0 items-center justify-center rounded bg-muted text-[11px] font-medium text-muted-foreground"
                            aria-hidden="true">{appInitial(group.title)}</span
                          >
                        {/if}
                        <span class="min-w-0 flex-1">
                          <!-- 已选账号：只以账号名为主行（连接器名不同时作副行）；未选：应用名 + 提示。 -->
                          <span class="block truncate text-sm font-medium"
                            >{account !== null ? account.label : group.title}</span
                          >
                          {#if account !== null && account.label !== group.title}
                            <span class="block truncate text-xs text-muted-foreground"
                              >{group.title}</span
                            >
                          {:else if account === null && group.accounts.length > 0}
                            <span class="block truncate text-xs text-muted-foreground"
                              >{t('contacts.appsNotConnected')}</span
                            >
                          {/if}
                        </span>
                        {#if account !== null && account.connection.status !== 'connected'}
                          <span
                            class={account.needsReconnect || account.connection.status === 'error'
                              ? 'rounded border border-amber-500/60 px-1 text-[10px] text-amber-700 dark:text-amber-400'
                              : 'rounded border px-1 text-[10px] text-muted-foreground'}
                            data-status={account.connection.status}
                            >{t(CONNECTION_STATUS_LABEL_KEYS[account.connection.status])}</span
                          >
                        {/if}
                        {#if account !== null}
                          {#if group.accounts.length > 1}
                            <!-- 同一应用还有别的账号：允许只改绑定，不重跑授权。 -->
                            <Button
                              size="sm"
                              variant="ghost"
                              class="h-7 shrink-0 px-2 text-xs"
                              onclick={() => openAppsPicker(plugin, group.connectorId)}
                              data-testid={`bot-apps-${group.connectorId}-change`}
                            >
                              {t('botPanel.plugins.changeAccount')}
                            </Button>
                          {/if}
                          <Button
                            variant="ghost"
                            size="icon"
                            class="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                            title={t('rightPanel.appsRemove')}
                            onclick={() => removeApp(group.connectorId)}
                            data-testid={`bot-apps-${group.connectorId}-remove`}
                          >
                            <X class="size-3.5" aria-hidden="true" />
                          </Button>
                        {:else if group.accounts.length > 0}
                          <Button
                            size="sm"
                            variant="secondary"
                            class="h-7 shrink-0 px-2 text-xs"
                            onclick={() => openAppsPicker(plugin, group.connectorId)}
                            data-testid={`bot-apps-${group.connectorId}-select`}
                          >
                            {t('botPanel.plugins.selectAccount')}
                          </Button>
                        {:else}
                          <!-- 还没有已连接账号：去扩展中心连接，Bot 侧不发起授权。 -->
                          <Button
                            size="sm"
                            variant="ghost"
                            class="h-7 shrink-0 px-2 text-xs"
                            onclick={openCatalog}
                            data-testid={`bot-apps-${group.connectorId}-connect`}
                          >
                            {t('contacts.appsConnect')}
                          </Button>
                        {/if}
                      </div>
                      {#if account !== null && accountHintKey(account.connection.status) !== null}
                        <p
                          class="mt-1 text-xs text-amber-700 dark:text-amber-400"
                          data-testid={`bot-apps-${group.connectorId}-hint`}
                        >
                          {t(accountHintKey(account.connection.status)!)}
                        </p>
                      {/if}
                    </div>
                  {/each}
                </div>
                <p class="text-xs text-muted-foreground">{t('contacts.appsHint')}</p>
              {/if}
              {#if plugin.providesInstances.includes('capability-model')}
                <!-- D124：模型条目按能力分组勾选（条目 > 全局槽位，60 §决策 6）；
                     未配凭据的条目置灰 + 「去配置」→ 插件详情账号实例区。 -->
                <div class="space-y-1.5" data-testid={`bot-plugins-entries-${plugin.id}`}>
                  <Label class="text-xs">{t('botPanel.plugins.entries')}</Label>
                  <p class="text-xs text-muted-foreground">{t('botPanel.plugins.entriesHint')}</p>
                  {#if capabilityEntries.loadError !== null}
                    <p class="text-xs text-destructive">
                      {t('plugins.capabilityModels.loadFailed', {
                        reason: capabilityEntries.loadError,
                      })}
                    </p>
                  {:else if capabilityEntries.entriesOf(plugin.id).length === 0}
                    <p class="text-xs text-muted-foreground">
                      {capabilityEntries.loading
                        ? t('apps.catalog.loading')
                        : t('plugins.capabilityModels.noEntries')}
                    </p>
                  {:else}
                    {#each entryGroupsOf(plugin.id) as group (group.capability)}
                      <div class="space-y-1">
                        <p class="text-xs font-medium text-muted-foreground">
                          {t(ENTRY_GROUP_LABEL_KEYS[group.capability])}
                        </p>
                        {#each group.entries as entry (entry.entryId)}
                          {@const on = entryRefOn(plugin.id, entry.entryId)}
                          <div
                            class="flex items-center gap-2"
                            data-testid={`bot-plugins-entry-${plugin.id}-${entry.entryId}`}
                            data-configured={entry.configured}
                          >
                            <label class="flex min-w-0 flex-1 items-center gap-2 text-sm">
                              <Checkbox
                                checked={on}
                                disabled={(!on && !canCheckMoreEntries()) || saving}
                                onCheckedChange={(checked) =>
                                  void toggleEntry(plugin.id, entry.entryId, checked === true)}
                                data-testid={`bot-plugins-entry-check-${plugin.id}-${entry.entryId}`}
                              />
                              <span class="min-w-0">
                                <span class="block truncate"
                                  >{entry.displayName ?? entry.model}</span
                                >
                                <span class="block truncate text-xs text-muted-foreground"
                                  >{entry.model}</span
                                >
                              </span>
                            </label>
                            {#if entry.configured}
                              <Badge variant="secondary" class="shrink-0 text-[10px]">
                                {t('botPanel.plugins.entryConfigured')}
                              </Badge>
                            {:else}
                              <Button
                                size="sm"
                                variant="ghost"
                                class="h-7 shrink-0 px-2 text-xs"
                                onclick={() => openEntryConfig(plugin.id)}
                                data-testid={`bot-plugins-entry-configure-${plugin.id}-${entry.entryId}`}
                              >
                                {t('botPanel.plugins.entryNotConfigured')} · {t(
                                  'botPanel.plugins.entryConfigure',
                                )}
                              </Button>
                            {/if}
                          </div>
                        {/each}
                      </div>
                    {/each}
                  {/if}
                </div>
              {/if}
              {#if pluginProvides(plugin, 'mail')}
                <BotMailBindings {botId} pluginId={plugin.id} />
              {/if}
              {#if pluginProvides(plugin, 'im')}
                <BotImBindings {botId} pluginId={plugin.id} />
              {/if}
              {#if plugin.providesInstances.includes('ssh-host')}
                <!-- D152：勾选 = 把主机绑定给本 Bot（`ssh_host_bots` 整集写入）；
                     每次执行仍需 ssh_exec 审批或命令级授权。 -->
                <BotSshHosts {botId} pluginId={plugin.id} />
              {/if}
              {#if plugin.providesInstances.includes('mcp')}
                <!-- P4-M2：实例型插件 = 工具服务逐个勾选授权（写入 `mcp_server_ids`）；
                     注入 = 插件启用 ∧ 本 Bot 勾选，与 mail/im 的账号绑定同语义。 -->
                <div class="grid gap-1.5" data-testid={`bot-plugins-mcp-instances-${plugin.id}`}>
                  {#if instancesOf(plugin.id).length === 0}
                    <p class="text-xs text-muted-foreground">
                      {t('botPanel.plugins.instanceServersEmpty')}
                    </p>
                  {:else}
                    {#each instancesOf(plugin.id) as instance (instance.id)}
                      <label class="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={instance.serverId !== undefined &&
                            profile.runtime.mcp_server_ids.includes(instance.serverId)}
                          onCheckedChange={(checked) =>
                            instance.serverId !== undefined &&
                            toggleMcpServer(instance.serverId, checked === true)}
                          data-testid={`bot-plugins-mcp-instance-${instance.serverId}`}
                        />
                        <span class="min-w-0 truncate">{instance.title}</span>
                      </label>
                    {/each}
                    <p class="text-xs text-muted-foreground">
                      {t('botPanel.plugins.instanceServersHint')}
                    </p>
                  {/if}
                </div>
              {:else if plugin.counts.mcp > 0}
                <p
                  class="text-xs text-muted-foreground"
                  data-testid={`bot-plugins-auto-${plugin.id}`}
                >
                  {t('botPanel.plugins.serversAuto')}
                </p>
              {/if}
            </div>
          {/if}

          <div class="mt-1.5 flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              class="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
              disabled={saving}
              onclick={() => void togglePlugin(plugin, false)}
              data-testid={`bot-plugins-remove-${plugin.id}`}
            >
              {t('botPanel.plugins.remove')}
            </Button>
          </div>
        </div>
      {/each}
    </div>
  {/if}

  {#if localGroups.some((group) => group.accounts.length > 0)}
    <!-- 本机自建连接的账号：不属于任何插件，独立成组（沿用旧 apps 区块的全局选择器语义）。 -->
    <div class="space-y-1.5" data-testid="bot-plugins-local-accounts">
      <div class="flex items-center gap-2">
        <Label class="text-xs">{t('botPanel.plugins.localAccounts')}</Label>
        <Button
          size="sm"
          variant="ghost"
          class="ml-auto h-7 gap-1 px-2 text-xs"
          onclick={openLocalAppsPicker}
          data-testid="bot-plugins-add-local"
        >
          <Plus class="size-3.5" aria-hidden="true" />
          {t('rightPanel.appsAdd')}
        </Button>
      </div>
      <div class="space-y-2">
        {#each localGroups as group (group.connectorId)}
          {#if group.selectedConnectionId !== null || group.accounts.length > 0}
            <div
              class="flex items-center gap-2 text-sm"
              data-testid={`bot-apps-${group.connectorId}`}
            >
              <span class="min-w-0 flex-1 truncate">{group.title}</span>
              {#if group.selectedConnectionId !== null}
                <span class="text-xs text-muted-foreground">
                  · {group.accounts.find(
                    (entry) => entry.connection.id === group.selectedConnectionId,
                  )?.label ?? ''}
                </span>
              {/if}
            </div>
          {/if}
        {/each}
      </div>
    </div>
  {/if}

  {#if orphanGroups.length > 0}
    <!-- 插件卸载后残留的已选账号：不再归属任何已装插件，列出便于移除。 -->
    <div class="space-y-1.5" data-testid="bot-plugins-orphans">
      <Label class="text-xs">{t('botPanel.plugins.otherAccounts')}</Label>
      {#each orphanGroups as group (group.connectorId)}
        {@const account =
          group.accounts.find((entry) => entry.connection.id === group.selectedConnectionId) ??
          null}
        <div class="flex items-center gap-2 text-sm" data-testid={`bot-apps-${group.connectorId}`}>
          <span class="min-w-0 flex-1 truncate">
            {group.title}
            {#if account !== null}
              <span class="text-xs text-muted-foreground">· {account.label}</span>
            {/if}
          </span>
          <Button
            variant="ghost"
            size="icon"
            class="size-7 shrink-0 text-muted-foreground hover:text-destructive"
            title={t('rightPanel.appsRemove')}
            onclick={() => removeApp(group.connectorId)}
            data-testid={`bot-apps-${group.connectorId}-remove`}
          >
            <X class="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      {/each}
    </div>
  {/if}

  {#if uninstalledEntryRefs.length > 0}
    <!-- D124：已卸载插件的残留条目引用（与 orphanGroups 同款语义）：灰行展示、
         不可勾选；保存任意勾选后随整集写入一并清理（core 拒绝未知 ref，渲染端不发送）。 -->
    <div class="space-y-1.5" data-testid="bot-plugins-uninstalled-entries">
      <Label class="text-xs">{t('botPanel.plugins.uninstalledEntries')}</Label>
      <p class="text-xs text-muted-foreground">{t('botPanel.plugins.uninstalledEntriesHint')}</p>
      {#each uninstalledEntryRefs as ref (ref.plugin + '/' + ref.entry)}
        <div
          class="flex items-center gap-2 text-sm"
          data-testid={`bot-plugins-entry-stale-${ref.plugin}-${ref.entry}`}
        >
          <Checkbox disabled checked={false} />
          <span class="min-w-0 flex-1 truncate text-muted-foreground">
            {capabilityEntries.pluginNameOf(ref.plugin)} · {ref.entry}
          </span>
          <Badge variant="outline" class="shrink-0 text-[10px]">
            {t('botPanel.plugins.entryUninstalled')}
          </Badge>
        </div>
      {/each}
    </div>
  {/if}

  {#if danglingIds.length > 0}
    <!-- 已选、但连接行已不存在（授权流程收尾删行 / 别处断开）：单独列出便于清理，
         否则 core 会拒绝这个 Bot 的整份 Profile 写入。 -->
    <div class="space-y-1.5" data-testid="bot-plugins-dangling">
      <Label class="text-xs">{t('botPanel.plugins.staleAccounts')}</Label>
      <p class="text-xs text-muted-foreground">{t('botPanel.plugins.staleAccountsHint')}</p>
      {#each danglingIds as id (id)}
        <div class="flex items-center gap-2 text-sm" data-testid={`bot-apps-stale-${id}`}>
          <code class="min-w-0 flex-1 truncate text-xs text-muted-foreground">{id}</code>
          <Button
            variant="ghost"
            size="icon"
            class="size-7 shrink-0 text-muted-foreground hover:text-destructive"
            title={t('rightPanel.appsRemove')}
            onclick={() => removeDangling(id)}
            data-testid={`bot-apps-stale-${id}-remove`}
          >
            <X class="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      {/each}
    </div>
  {/if}

  <!-- 手动工具服务（现 bot-mcp 控件，仅手动 server；插件承载的 server 在各插件卡里） -->
  {#if mcpOptions.length > 0}
    <div class="grid gap-1.5" data-testid="bot-mcp-servers">
      <Label>{t('botPanel.plugins.manualServers')}</Label>
      <div class="space-y-1.5">
        {#each mcpOptions as server (server.id)}
          <label class="flex items-center gap-2 text-sm">
            <Checkbox
              checked={profile.runtime.mcp_server_ids.includes(server.id)}
              onCheckedChange={(checked) => toggleMcpServer(server.id, checked === true)}
              data-testid={`bot-mcp-${server.id}`}
            />
            {server.name}
            {#if server.autoApprove}
              <span class="text-xs text-muted-foreground">({t('contacts.mcpAutoApproveTag')})</span>
            {/if}
          </label>
        {/each}
      </div>
      <p class="text-xs text-muted-foreground">{t('botPanel.plugins.manualServersHint')}</p>
    </div>
  {/if}

  <!-- 无人值守风险提示：覆盖全部勾选的 server（手动 + 插件实例），独立于上面的区块 -->
  {#if mcpNotice.show}
    <p
      class={mcpNotice.warning
        ? 'rounded bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-400'
        : 'text-xs text-amber-700 dark:text-amber-400'}
      data-testid="bot-mcp-unattended-notice"
      data-warning={mcpNotice.warning}
    >
      {t('contacts.mcpUnattendedNotice')}
      {#if mcpNotice.unknown}
        {t('contacts.mcpUnattendedUnknown')}
      {:else if mcpNotice.warning}
        {t('contacts.mcpUnattendedActive', { count: mcpNotice.riskyCount })}
      {/if}
    </p>
  {/if}

  {#if plugins.loaded && mailPlugins.length === 0 && legacyMailAccounts.length > 0}
    <!-- 还没有邮件插件：存量系统账号按系统账号放行（P2 §3.5），勾选控件保持可用。
         等 plugins store 加载完再判「无邮件插件」——否则账号先到、插件清单未到时，
         这块会用未圈定的全量列表短暂带出插件归属账号（瞬态泄漏）。 -->
    <BotMailBindings {botId} />
  {/if}

  {#if selectedAppConnections.length > 0}
    <p
      class="text-xs text-muted-foreground"
      data-testid="bot-apps-tool-count"
      data-count={appTools.count}
      data-unknown={appTools.unknown}
    >
      {appTools.unknown
        ? t('contacts.appsToolCountUnknown', { count: appTools.count })
        : t('contacts.appsToolCount', { count: appTools.count })}
    </p>
  {/if}
  {#if appNotice.show}
    <p
      class={appNotice.warning
        ? 'rounded bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-400'
        : 'text-xs text-amber-700 dark:text-amber-400'}
      data-testid="bot-apps-unattended-notice"
      data-warning={appNotice.warning}
    >
      {t('contacts.appsUnattendedNotice')}
      {#if appNotice.warning}
        {t('contacts.appsUnattendedActive')}
        {#if appTools.unknown}
          {t('contacts.appsUnattendedUnknown')}
        {:else if appTools.risky > 0}
          {t('contacts.appsUnattendedRisky', { count: appTools.risky })}
        {/if}
      {/if}
    </p>
  {/if}
</div>

<!-- 添加插件弹框：已安装插件的卡片网格 + 全宽搜索；添加是幂等的（已添加显示绿色状态）。 -->
<Dialog
  open={addOpen}
  onOpenChange={(next) => {
    if (!next) addOpen = false;
  }}
>
  <DialogContent class="sm:max-w-2xl" data-testid="bot-plugins-add-dialog">
    <DialogHeader>
      <DialogTitle>{t('botPanel.plugins.addTitle')}</DialogTitle>
      <DialogDescription>{t('botPanel.plugins.addHint')}</DialogDescription>
    </DialogHeader>
    <div class="relative">
      <Search
        class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        class="h-9 w-full pl-8"
        placeholder={t('botPanel.plugins.search')}
        bind:value={addQuery}
        data-testid="bot-plugins-add-search"
      />
    </div>
    <div class="max-h-[min(60vh,32rem)] overflow-y-auto pr-1" data-testid="bot-plugins-add-list">
      {#if plugins.plugins.length === 0}
        <p class="px-1 py-4 text-center text-xs text-muted-foreground">
          {t('botPanel.plugins.addDialogEmptyStore')}
        </p>
      {:else if addCandidates.length === 0}
        <p
          class="px-1 py-4 text-center text-xs text-muted-foreground"
          data-testid="bot-plugins-add-no-match"
        >
          {t('botPanel.plugins.noMatch')}
        </p>
      {:else}
        <div class="grid gap-2 sm:grid-cols-2">
          {#each addCandidates as plugin (plugin.id)}
            {@const isAdded = enabledIds.has(plugin.id)}
            {@const kinds = pluginKindBadges(plugin)}
            <div
              class="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3"
              data-testid={`bot-plugins-add-card-${plugin.id}`}
              data-added={isAdded}
            >
              <div class="flex items-start gap-2.5">
                <PluginIcon src={plugin.iconDataUri} label={plugin.name} class="size-9" />
                <div class="min-w-0 flex-1">
                  <div class="truncate text-sm font-medium" title={plugin.name}>{plugin.name}</div>
                  <div class="mt-1 flex flex-wrap items-center gap-1">
                    {#each kinds as kind (kind)}
                      <Badge variant="outline" class="text-[10px]">
                        {t(PLUGIN_KIND_LABEL_KEYS[kind])}
                      </Badge>
                    {/each}
                  </div>
                </div>
              </div>
              {#if plugin.description.length > 0}
                <p class="line-clamp-2 text-xs break-words text-muted-foreground">
                  {plugin.description}
                </p>
              {/if}
              {#if (plugin.usage ?? '').length > 0}
                <p
                  class="line-clamp-3 text-xs break-words text-muted-foreground"
                  title={plugin.usage}
                  data-testid={`bot-plugins-add-usage-${plugin.id}`}
                >
                  {t('botPanel.plugins.usage')}: {plugin.usage}
                </p>
              {/if}
              {#if !plugin.enabled}
                <p class="text-xs text-amber-700 dark:text-amber-400">
                  {t('botPanel.plugins.appDisabled')}
                </p>
              {/if}
              <div class="mt-auto flex justify-end pt-0.5">
                <Button
                  size="sm"
                  variant={isAdded ? 'default' : 'secondary'}
                  class={isAdded
                    ? 'bg-emerald-600 text-white hover:bg-emerald-600 disabled:opacity-100 dark:bg-emerald-600'
                    : ''}
                  disabled={isAdded || !plugin.enabled || saving}
                  onclick={() => void addPlugin(plugin)}
                  data-testid={`bot-plugins-add-to-bot-${plugin.id}`}
                >
                  {isAdded
                    ? t('botPanel.plugins.addedToBot')
                    : !plugin.enabled
                      ? t('botPanel.plugins.globallyDisabled')
                      : t('botPanel.plugins.addToBot')}
                </Button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
    <DialogFooter class="justify-between sm:justify-between">
      <Button variant="outline" size="sm" onclick={openStore} data-testid="bot-plugins-add-store">
        {t('botPanel.plugins.openStore')}
      </Button>
      <Button size="sm" onclick={() => (addOpen = false)} data-testid="bot-plugins-add-done">
        {t('botPanel.plugins.done')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<!-- 「添加账号」选择器（从旧 apps 区块搬入，限定在该插件的连接器里）：
     只列有已连接账号的应用；多账号展开挑账号，选中即用并关闭。 -->
<Dialog open={pickerOpen} onOpenChange={(next) => !next && (pickerOpen = false)}>
  <DialogContent class="max-w-md" data-testid="bot-apps-picker">
    <DialogHeader>
      <DialogTitle>{t('rightPanel.appsPickerTitle')} · {pickerTitle}</DialogTitle>
      <DialogDescription>{t('rightPanel.appsPickerHint')}</DialogDescription>
    </DialogHeader>
    <div class="max-h-80 space-y-1.5 overflow-y-auto" data-testid="bot-apps-picker-list">
      {#each pickerGroups as group (group.connectorId)}
        {@const icon = appIconSrc(group.iconDataUri)}
        {@const expandedPicker =
          group.accounts.length === 1 || expandedPickerApps.includes(group.connectorId)}
        <div class="rounded-md border" data-testid={`bot-apps-picker-${group.connectorId}`}>
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-accent/60"
            onclick={() =>
              group.accounts.length === 1
                ? pickAppAccount(group.connectorId, group.accounts[0]!.connection.id)
                : togglePickerApp(group.connectorId)}
          >
            {#if icon !== null}
              <img src={icon} alt="" class="size-5 shrink-0 rounded" aria-hidden="true" />
            {:else}
              <span
                class="flex size-5 shrink-0 items-center justify-center rounded bg-muted text-[11px] font-medium text-muted-foreground"
                aria-hidden="true">{appInitial(group.title)}</span
              >
            {/if}
            <span class="min-w-0 flex-1 truncate font-medium">{group.title}</span>
            <span class="shrink-0 text-xs text-muted-foreground">
              {t('rightPanel.appsAccountCount', { count: group.accounts.length })}
            </span>
            {#if group.accounts.length > 1}
              <ChevronDown
                class="size-4 shrink-0 text-muted-foreground transition-transform {expandedPicker
                  ? 'rotate-180'
                  : ''}"
                aria-hidden="true"
              />
            {/if}
          </button>
          {#if expandedPicker && group.accounts.length > 1}
            <div class="space-y-0.5 border-t px-2.5 py-1.5">
              {#each group.accounts as account (account.connection.id)}
                <button
                  type="button"
                  class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent/60"
                  onclick={() => pickAppAccount(group.connectorId, account.connection.id)}
                  data-testid={`bot-apps-${group.connectorId}-${account.connection.id}`}
                >
                  <span class="min-w-0 flex-1 truncate">{account.label}</span>
                  {#if account.connection.status !== 'connected'}
                    <span
                      class={account.needsReconnect || account.connection.status === 'error'
                        ? 'rounded border border-amber-500/60 px-1 text-[10px] text-amber-700 dark:text-amber-400'
                        : 'rounded border px-1 text-[10px] text-muted-foreground'}
                      data-status={account.connection.status}
                      >{t(CONNECTION_STATUS_LABEL_KEYS[account.connection.status])}</span
                    >
                  {/if}
                  {#if account.selected}
                    <span class="shrink-0 text-xs text-muted-foreground">✓</span>
                  {/if}
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {:else}
        <p
          class="px-3 py-4 text-center text-xs text-muted-foreground"
          data-testid="bot-apps-picker-empty"
        >
          {t('rightPanel.appsPickerEmpty')}
        </p>
      {/each}
    </div>
    <DialogFooter>
      <Button variant="outline" size="sm" onclick={openCatalog} data-testid="bot-apps-open-catalog">
        {t('rightPanel.appsOpenCatalog')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
