<script lang="ts">
  import type { PluginSummary } from '@kepcup/shared';
  import { untrack } from 'svelte';
  import { ArrowLeft, ChevronDown, Ellipsis } from '@lucide/svelte';
  import { errorText, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { endpointSupports } from '../web-shell/endpoint';
  import { shell } from '$lib/stores/shell.svelte';
  import { appsStore } from '$lib/stores/apps.svelte';
  import { plugins } from '../plugins/plugins.svelte';
  import ExtensionConnections from './ExtensionConnections.svelte';
  import ExtensionMcp from './ExtensionMcp.svelte';
  import ExtensionMcpInstances from './ExtensionMcpInstances.svelte';
  import ExtensionMail from './ExtensionMail.svelte';
  import ExtensionIm from './ExtensionIm.svelte';
  import ExtensionSshHosts from './ExtensionSshHosts.svelte';
  import ExtensionCapabilityModels from './ExtensionCapabilityModels.svelte';
  import ExtensionLocalCollab from './ExtensionLocalCollab.svelte';
  import LocalConnectorsSection from './LocalConnectorsSection.svelte';
  import AppConnectionsList from '$lib/features/apps/AppConnectionsList.svelte';
  import AppConnectionDetail from '$lib/features/apps/AppConnectionDetail.svelte';
  import ConnectAppPanel from '$lib/features/apps/ConnectAppPanel.svelte';
  import { installedManageExit, installedManageView } from './installed-view';
  import McpSection from '$lib/features/settings/McpSection.svelte';
  import {
    FILTER_COUNT_KEYS,
    pluginFocusContentView,
    pluginMatchesExtensionFilter,
    type ExtensionCenterFilter,
    type ExtensionCenterKindFilter,
  } from './tabs';
  import PluginInstallDialog from '../plugins/PluginInstallDialog.svelte';
  import PluginIcon from '../plugins/PluginIcon.svelte';
  import ExtensionPluginConfig from './ExtensionPluginConfig.svelte';
  import PluginRuntimeStatus from '../plugins/PluginRuntimeStatus.svelte';
  import { pluginRuntime } from '../plugins/plugin-runtime.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';

  /**
   * 扩展中心 →「已安装」分组（D104 P0a-3；插件列表模型）：
   *
   * - 已安装 = **一张插件卡片网格**（core 只有一张插件注册表；技能 / 连接 / MCP / 邮件
   *   是插件的贡献类别，投影到各领域存储）。顶部筛选只过滤这张网格；「全部」显示全部
   *   插件，不按内容类型拆分列表。
   * - 每张卡片：名称 / 版本 / 来源徽标 / 描述 + 类别标签；操作收进右上角 ⋮ 菜单
   *   （启停 / 打开所在目录 / 更新 / 重新安装 / 卸载）；底部按贡献类别给「管理」入口：
   *   单连接插件**直达账号管理流**（1 个账号 = 详情，多个 = 账号列表，0 个 = 首连面板，
   *   不再经过应用卡网格），多连接插件进按插件圈定的目录网格，MCP / 邮箱进对应管理区；
   *   声明 config.fields 的插件给「管理」按钮进插件设置页（⋮ 菜单「设置…」同落点）——
   *   扩展中心只做管理与展示，不入侵插件自身逻辑。
   * - 页头的本地安装入口仅在桌面端点渲染；内置插件只读，不出操作菜单；
   *   被吊销的插件在页顶统一警告；「由插件管理」的锁定语义在 core 层（PLUGIN_MANAGED）。
   *
   * `bleed`：宽屏设置页里滚动区铺满整行（滚动条贴应用右缘），留白由滚动容器的
   * 内边距提供；窄屏「扩展」tab 页由外层容器给留白，保持默认 false。
   */

  let { bleed = false }: { bleed?: boolean } = $props();

  $effect(() => {
    plugins.start();
    // D125 P3：执行型插件运行状态（事件 + 初始快照）；非执行型插件没有条目。
    pluginRuntime.start();
    void plugins.load(true);
  });

  let installOpen = $state(false);
  let installMode = $state<'file' | 'folder' | 'marketplace'>('file');
  /** market 模式的目标插件（更新 / 重新安装）；file / folder 模式为 undefined。 */
  let installTarget = $state<{ id: string; version?: string } | undefined>(undefined);
  let checking = $state(false);
  let updatingAll = $state(false);
  let uninstallTarget = $state<string | null>(null);
  /** 插件卡片「管理」进入的内容管理视图；null = 插件网格。 */
  let contentView = $state<{
    kind: 'connector' | 'mcp' | 'mail' | 'im' | 'capability-model' | 'ssh' | 'config';
    pluginId: string;
  } | null>(null);
  /** 系统卡（本机应用协作 / 本机自建连接）的展开状态；折叠时只显示标题与说明。 */
  let systemLocalCollabOpen = $state(false);
  let systemLocalConnectorsOpen = $state(false);
  /** 账号管理流当前的应用（连接 slug：插件直达与本机自建共用一套组件）。 */
  let managingConnectorId = $state<string | null>(null);
  /** 账号管理流里点开的账号详情；null = 未点开（单账号由流自动直进详情）。 */
  let detailConnectionId = $state<string | null>(null);

  const hasUpdates = $derived(plugins.plugins.some((plugin) => plugin.updateAvailable !== null));

  /** 内容管理视图对应的插件摘要（mcp 分流实例视图 / McpSection 用）。 */
  const contentPlugin = $derived.by(() => {
    const view = contentView;
    if (view === null) return null;
    return plugins.plugins.find((plugin) => plugin.id === view.pluginId) ?? null;
  });

  /** 内容筛选：状态在 shell store（旧分组深链 / 设置卡深链会带筛选直达）。 */
  const filter = $derived(shell.extensionCenterFilter);

  $effect(() => {
    plugins.start();
    appsStore.start();
    void plugins.load(true);
  });

  // 深链 / 手动切换筛选时退出内容管理视图，回到插件网格。连接流程进行中例外：筛选值被
  // 深链重写（含重复设置同名筛选）不该打断正在等浏览器回调 / 待确认的流程——面板一卸载，
  // 进度提示与「确认并完成连接」就跟着没了。`untrack`：标记本身的变化不能反过来重置视图。
  $effect(() => {
    void filter;
    const keep = untrack(
      () =>
        managingConnectorId !== null &&
        appsStore.connectInProgress({ kind: 'catalog', connectorId: managingConnectorId }),
    );
    if (keep) return;
    contentView = null;
    managingConnectorId = null;
    detailConnectionId = null;
  });

  // D124：插件详情深链（设置页「插件提供」行 / Bot 详情条目的「去配置」）——消费即复位；
  // 深链会改写筛选，上面的复位 effect 先跑，这里随后落视图。清单尚未拉到（冷启动
  // 直达深链）不立即消费，等 load 完成后本 effect 随 plugins 重跑再落视图。
  $effect(() => {
    const view = pluginFocusContentView(
      shell.extensionCenterPluginFocus,
      plugins.loaded,
      plugins.plugins.map((plugin) => plugin.id),
    );
    if (view === null) return;
    shell.extensionCenterPluginFocus = null;
    contentView = view;
  });

  // localCollab 旧深链：展开并滚动到「本机应用协作」系统卡（shell 深链置位，消费即复位）。
  $effect(() => {
    if (!shell.extensionCenterSystemCardFocus) return;
    untrack(() => {
      shell.extensionCenterSystemCardFocus = false;
      systemLocalCollabOpen = true;
    });
    requestAnimationFrame(() => {
      document
        .getElementById('extension-system-local-collab')
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  });

  const FILTER_CHIPS: ReadonlyArray<{
    id: ExtensionCenterFilter;
    labelKey: Parameters<typeof t>[0];
  }> = [
    { id: 'all', labelKey: 'plugins.filter.all' },
    { id: 'skill', labelKey: 'plugins.kind.skill' },
    { id: 'connector', labelKey: 'plugins.kind.connector' },
    { id: 'mcp', labelKey: 'plugins.kind.mcp' },
    { id: 'mail', labelKey: 'plugins.kind.mail' },
    { id: 'im', labelKey: 'plugins.filter.im' },
    { id: 'ssh', labelKey: 'plugins.filter.ssh' },
  ];

  /** 各筛选下的插件数量（含「全部」）；为 0 的筛选也显示，点了给空态。 */
  const filterCounts = $derived.by(() => {
    // Plain Map: derived snapshot for filter chips, not reactive UI state.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const counts = new Map<ExtensionCenterFilter, number>([['all', plugins.plugins.length]]);
    for (const kind of Object.keys(FILTER_COUNT_KEYS) as ExtensionCenterKindFilter[]) {
      counts.set(
        kind,
        plugins.plugins.filter((plugin) => pluginMatchesExtensionFilter(plugin, kind)).length,
      );
    }
    return counts;
  });

  /** 网格里的插件（可更新的恒置顶）：筛选只按贡献类别过滤这一张列表。 */
  const visiblePlugins = $derived.by(() => {
    const sorted = [...plugins.plugins].sort(
      (a, b) => Number(b.updateAvailable !== null) - Number(a.updateAvailable !== null),
    );
    if (filter === 'all') return sorted;
    return sorted.filter((plugin) => pluginMatchesExtensionFilter(plugin, filter));
  });

  /** 被市场索引吊销的插件：不论哪种视图都在页顶统一警告。 */
  const revokedPlugins = $derived(plugins.plugins.filter((plugin) => plugin.revoked !== null));

  /** 卡片上的类别标签（非零贡献）。 */
  const KIND_TAG_KEYS = [
    ['skills', 'plugins.kind.skill'],
    ['connectors', 'plugins.kind.connector'],
    ['mcp', 'plugins.kind.mcp'],
    ['mail', 'plugins.kind.mail'],
    ['im', 'plugins.kind.im'],
  ] as const;

  /** 卡片的「管理」入口类别（按连接 → MCP → 邮件 → SSH 排序；纯技能插件没有管理面）。 */
  const MANAGE_KINDS: ReadonlyArray<{
    kind: 'connector' | 'mcp' | 'mail' | 'im' | 'capability-model' | 'ssh';
    countKey: 'connectors' | 'mcp' | 'mail' | 'im' | null;
    labelKey: Parameters<typeof t>[0];
  }> = [
    { kind: 'connector', countKey: 'connectors', labelKey: 'plugins.kind.connector' },
    { kind: 'mcp', countKey: 'mcp', labelKey: 'plugins.kind.mcp' },
    { kind: 'mail', countKey: 'mail', labelKey: 'plugins.kind.mail' },
    { kind: 'im', countKey: 'im', labelKey: 'plugins.kind.im' },
    // D124：能力模型插件 =「模型」管理入口（条目 + 账号实例）；`providesInstances`
    // 判定，countKey 为 null（条目不进插件卡的固定五键计数）。
    { kind: 'capability-model', countKey: null, labelKey: 'plugins.kind.capabilityModel' },
    // D152：SSH 主机同法判定（`providesInstances: ['ssh-host']`），0 主机也显示
    // 「管理」——添加第一台主机的唯一入口。
    { kind: 'ssh', countKey: null, labelKey: 'plugins.kind.ssh' },
  ];

  function manageKinds(plugin: PluginSummary): Array<{
    kind: 'connector' | 'mcp' | 'mail' | 'im' | 'capability-model' | 'ssh';
    labelKey: Parameters<typeof t>[0];
  }> {
    // P4-M2：实例型插件（counts / instanceCounts 为 0 的模版插件）也要出「管理」
    // 入口——添加第一个实例的唯一路径就是这张卡。
    return MANAGE_KINDS.filter(({ kind, countKey }) => {
      if (kind === 'capability-model') return plugin.providesInstances.includes('capability-model');
      if (kind === 'ssh') {
        // 与「已安装」SSH 筛选同一口径：声明实例供给（0 主机）或已有实例都出入口。
        return plugin.providesInstances.includes('ssh-host') || plugin.instanceCounts.ssh > 0;
      }
      if (countKey === 'connectors') return plugin.counts.connectors > 0;
      return (
        plugin.counts[countKey!] > 0 ||
        plugin.instanceCounts[countKey!] > 0 ||
        plugin.providesInstances.includes(countKey!)
      );
    }).map(({ kind, labelKey }) => ({ kind, labelKey }));
  }

  function openManage(
    plugin: PluginSummary,
    kind: 'connector' | 'mcp' | 'mail' | 'im' | 'capability-model' | 'ssh',
  ): void {
    if (kind === 'capability-model') {
      contentView = { kind, pluginId: plugin.id };
      return;
    }
    if (kind === 'ssh') {
      // D152：SSH 主机管理（列表 / 表单 / 删除）。0 主机也进得去（添加第一台）。
      contentView = { kind, pluginId: plugin.id };
      return;
    }
    if (kind === 'connector') {
      // 单连接插件直达账号管理流（账本 ref = 连接 slug = 目录 connectorId），
      // 不再经过应用卡网格；多连接插件回落到按插件圈定的目录网格。
      const refs = [
        ...new Set(
          plugin.items
            .filter((item) => item.kind === 'connector' && item.missing !== true)
            .map((item) => item.ref),
        ),
      ];
      if (refs.length === 1) {
        manage(refs[0]!);
        return;
      }
      if (refs.length === 0) {
        // 内置插件不进账本（items 恒空）：按目录条目的归属插件回退——
        // 恰一个属主连接器时同样直达；目录未加载则先刷新一次再判。
        const decide = (): void => {
          const owned = [
            ...new Set(
              appsStore.catalog
                .filter((entry) => entry.pluginId === plugin.id)
                .map((entry) => entry.connectorId),
            ),
          ];
          if (owned.length === 1) manage(owned[0]!);
          else contentView = { kind, pluginId: plugin.id };
        };
        if (appsStore.catalogLoaded) decide();
        else
          void appsStore
            .refresh()
            .then(decide)
            .catch(() => {
              contentView = { kind, pluginId: plugin.id };
            });
        return;
      }
    }
    contentView = { kind, pluginId: plugin.id };
  }

  // 连接 / 账号在流外被删（卸载插件、删除本机自建、失败的首次连接）后，别停在失效的
  // 详情 / 空列表上。判断口径在 installed-view.ts：授权流程期间连接行还是临时行，
  // `apps.connections.list` 不返回它（连接数恒为 0）——那不是「被删了」，不能清管理态，
  // 否则首连一开始就被弹回插件网格（用户报的两次跳回）。
  // 依赖只到 `loaded` / 连接列表；管理态与「流程进行中」按 untrack 读，标记变化不重置视图。
  $effect(() => {
    const loaded = appsStore.loaded;
    const connections = appsStore.connections;
    if (!loaded) return;
    const decision = installedManageExit({
      connections,
      managingConnectorId: untrack(() => managingConnectorId),
      detailConnectionId: untrack(() => detailConnectionId),
      connecting: untrack(() => {
        const connectorId = managingConnectorId;
        return (
          connectorId !== null && appsStore.connectInProgress({ kind: 'catalog', connectorId })
        );
      }),
    });
    if (decision.dropDetail) detailConnectionId = null;
    if (decision.dropManage) managingConnectorId = null;
  });

  /** 该连接器有进行中的连接流程（连接行还是临时行，账号数恒为 0）。 */
  const manageConnecting = $derived(
    managingConnectorId !== null &&
      appsStore.connectInProgress({ kind: 'catalog', connectorId: managingConnectorId }),
  );

  /** 插件网格之下的那一层：账号详情 / 账号列表 / 首连面板（纯函数，见 installed-view.ts）。 */
  const manageView = $derived(
    installedManageView({
      managingConnectorId,
      detailConnectionId,
      connections: appsStore.connections,
      connecting: manageConnecting,
    }),
  );

  /**
   * 进入一个连接应用的账号管理流；视图按当前账号数反应式选择——
   * 1 个账号直进详情，多个先列账号，0 个给连接面板（首连）。
   * 插件卡「管理」与本机自建「管理」共用。
   */
  function manage(connectorId: string): void {
    detailConnectionId = null;
    managingConnectorId = connectorId;
  }

  function codeOf(caught: unknown): string | undefined {
    return (caught as { code?: string } | undefined)?.code;
  }

  function reasonOf(caught: unknown): string {
    const message = (caught as Error | undefined)?.message;
    return errorText(
      codeOf(caught),
      message !== undefined && message !== '' ? message : String(caught),
    );
  }

  function openInstall(mode: 'file' | 'folder'): void {
    installMode = mode;
    installTarget = undefined;
    installOpen = true;
  }

  // --- 插件设置页（声明了 config.fields 的插件）：与其他管理视图同形， ----------------
  // --- 「管理」按钮 / ⋮ 菜单「设置…」都进 contentView 的 config 分支。 ---------------

  function openConfigPage(plugin: PluginSummary): void {
    contentView = { kind: 'config', pluginId: plugin.id };
  }

  function openUpdate(plugin: PluginSummary): void {
    installMode = 'marketplace';
    installTarget = { id: plugin.id };
    installOpen = true;
  }

  /** 本地来源的「重新安装」：同 id 重新选包 = 更新流（core 按 id 判定）。 */
  function openReinstall(): void {
    installMode = 'file';
    installTarget = undefined;
    installOpen = true;
  }

  async function checkUpdates(): Promise<void> {
    checking = true;
    try {
      await plugins.refreshMarket();
    } catch (caught) {
      toast.error(t('plugins.toast.failed', { reason: reasonOf(caught) }));
    } finally {
      checking = false;
    }
  }

  async function updateAll(): Promise<void> {
    updatingAll = true;
    try {
      const result = await plugins.updateAll();
      toast.success(t('plugins.update.allResult', { done: result.done, skipped: result.skipped }));
    } catch (caught) {
      toast.error(t('plugins.toast.failed', { reason: reasonOf(caught) }));
    } finally {
      updatingAll = false;
    }
  }

  function reveal(plugin: PluginSummary): void {
    if (plugin.dirPath !== null) void window.kepcup.showItemInFolder(plugin.dirPath);
  }

  async function toggle(plugin: PluginSummary, next: boolean): Promise<void> {
    try {
      await plugins.setEnabled(plugin.id, next);
      toast.success(
        t(next ? 'plugins.toast.enabled' : 'plugins.toast.disabled', { name: plugin.name }),
      );
    } catch (caught) {
      // 失败：store 未变，菜单项状态自动回位。
      toast.error(t('plugins.toast.failed', { reason: reasonOf(caught) }));
    }
  }

  async function confirmUninstall(): Promise<void> {
    const id = uninstallTarget;
    if (id === null) return;
    const name = plugins.nameOf(id);
    try {
      await plugins.uninstall(id);
      toast.success(t('plugins.toast.uninstalled', { name }));
      uninstallTarget = null;
    } catch (caught) {
      toast.error(t('plugins.toast.failed', { reason: reasonOf(caught) }));
    }
  }
</script>

<!-- 插件操作菜单：启停 / 打开所在目录 / 更新 / 重新安装 / 卸载。插件卡右上角与内容卡共用。 -->
{#snippet pluginMenu(plugin: PluginSummary)}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger
      class="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
      disabled={plugins.busy.has(plugin.id)}
      aria-label={t('plugins.menu.more')}
      title={t('plugins.menu.more')}
      data-testid={`plugins-menu-${plugin.id}`}
    >
      <Ellipsis class="size-4" aria-hidden="true" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Content class="w-44" align="end">
      <DropdownMenu.Item
        onSelect={() => void toggle(plugin, !plugin.enabled)}
        data-testid={`plugins-toggle-${plugin.id}`}
      >
        {plugin.enabled ? t('plugins.menu.disable') : t('plugins.menu.enable')}
      </DropdownMenu.Item>
      {#if plugin.configFields.length > 0}
        <DropdownMenu.Item
          onSelect={() => openConfigPage(plugin)}
          data-testid={`plugins-config-menu-${plugin.id}`}
        >
          {t('plugins.menu.settings')}
        </DropdownMenu.Item>
      {/if}
      {#if plugin.dirPath !== null && window.kepcup?.showItemInFolder !== undefined}
        <DropdownMenu.Item
          onSelect={() => reveal(plugin)}
          data-testid={`plugins-reveal-${plugin.id}`}
        >
          {t('plugins.reveal')}
        </DropdownMenu.Item>
      {/if}
      {#if plugin.updateAvailable !== null}
        <DropdownMenu.Item
          onSelect={() => openUpdate(plugin)}
          data-testid={`plugins-update-${plugin.id}`}
        >
          {t('plugins.update.button')}
        </DropdownMenu.Item>
      {/if}
      {#if plugin.origin === 'local'}
        <DropdownMenu.Item
          onSelect={() => openReinstall()}
          data-testid={`plugins-reinstall-${plugin.id}`}
        >
          {t('plugins.reinstall')}
        </DropdownMenu.Item>
      {/if}
      <DropdownMenu.Separator />
      <DropdownMenu.Item
        class="text-destructive hover:text-destructive"
        onSelect={() => (uninstallTarget = plugin.id)}
        data-testid={`plugins-uninstall-${plugin.id}`}
      >
        {t('plugins.uninstall')}
      </DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/snippet}

<!-- 归属插件的操作（内容卡右上角）：由 AppCatalogGrid 按 `entry.pluginId` 调用；内置插件只读，不出菜单。 -->
{#snippet pluginActions(pluginId: string)}
  {@const plugin = plugins.plugins.find((candidate) => candidate.id === pluginId)}
  {#if plugin !== undefined && plugin.origin !== 'builtin'}
    {@render pluginMenu(plugin)}
  {/if}
{/snippet}

<!--
  系统卡（D105 P4 §3.4）：本机应用协作（InkCop）与本机自建连接是宿主能力，**不是插件**——
  不进插件菜单、不计贡献筛选、无启停卸载；收编进「已安装 / 全部」网格末尾，旧 localCollab
  深链滚动到第一张卡。路标（把系统能力也表达为插件或长期保持系统卡）见设计文稿修正（P5）。
-->
{#snippet systemCards()}
  <div
    class="relative flex flex-col gap-1.5 rounded-xl border bg-card px-4 py-3.5 text-sm"
    id="extension-system-local-collab"
    data-testid="extension-system-card-local-collab"
  >
    <div class="flex flex-wrap items-center gap-2 pe-7">
      <span class="font-medium">{t('plugins.system.localCollab.title')}</span>
      <Badge variant="outline">{t('plugins.system.badge')}</Badge>
      <button
        type="button"
        class="absolute top-2.5 right-2.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-expanded={systemLocalCollabOpen}
        aria-label={systemLocalCollabOpen
          ? t('plugins.system.collapse')
          : t('plugins.system.expand')}
        onclick={() => (systemLocalCollabOpen = !systemLocalCollabOpen)}
        data-testid="extension-system-card-local-collab-toggle"
      >
        <ChevronDown
          class="size-4 transition-transform {systemLocalCollabOpen ? 'rotate-180' : ''}"
          aria-hidden="true"
        />
      </button>
    </div>
    <p class="text-xs text-muted-foreground">{t('extensionCenter.localCollab.hint')}</p>
    {#if systemLocalCollabOpen}
      <div class="border-t pt-3">
        <ExtensionLocalCollab embedded />
      </div>
    {/if}
  </div>
  <div
    class="relative flex flex-col gap-1.5 rounded-xl border bg-card px-4 py-3.5 text-sm"
    id="extension-system-local-connectors"
    data-testid="extension-system-card-local-connectors"
  >
    <div class="flex flex-wrap items-center gap-2 pe-7">
      <span class="font-medium">{t('plugins.system.localConnectors.title')}</span>
      <Badge variant="outline">{t('plugins.system.badge')}</Badge>
      <button
        type="button"
        class="absolute top-2.5 right-2.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-expanded={systemLocalConnectorsOpen}
        aria-label={systemLocalConnectorsOpen
          ? t('plugins.system.collapse')
          : t('plugins.system.expand')}
        onclick={() => (systemLocalConnectorsOpen = !systemLocalConnectorsOpen)}
        data-testid="extension-system-card-local-connectors-toggle"
      >
        <ChevronDown
          class="size-4 transition-transform {systemLocalConnectorsOpen ? 'rotate-180' : ''}"
          aria-hidden="true"
        />
      </button>
    </div>
    <p class="text-xs text-muted-foreground">{t('apps.local.section.hint')}</p>
    {#if systemLocalConnectorsOpen}
      <div class="border-t pt-3">
        <LocalConnectorsSection embedded onManage={manage} />
      </div>
    {/if}
  </div>
{/snippet}

<!-- 一张插件卡：名称 / 徽标 / 描述 + 类别标签；右上角 ⋮ 菜单；底部按贡献类别给管理入口。 -->
{#snippet pluginCard(plugin: PluginSummary)}
  {@const kinds = manageKinds(plugin)}
  <div
    class="relative flex flex-col gap-1.5 rounded-xl border bg-card px-4 py-3.5 text-sm"
    data-testid={`plugins-card-${plugin.id}`}
    data-plugin-id={plugin.id}
  >
    {#if plugin.origin !== 'builtin'}
      <div class="absolute top-2.5 right-2.5">{@render pluginMenu(plugin)}</div>
    {/if}
    <div class="flex flex-wrap items-center gap-2 pe-7">
      <PluginIcon src={plugin.iconDataUri} label={plugin.name} class="size-7" />
      <span class="font-medium">{plugin.name}</span>
      <span class="text-xs text-muted-foreground">
        {t('plugins.version', { version: plugin.version })}
      </span>
      <Badge variant="outline">{t(`plugins.origin.${plugin.origin}`)}</Badge>
      <Badge
        variant="outline"
        class={plugin.tier === 'developer' ? 'border-destructive text-destructive' : ''}
        data-testid={`plugins-tier-${plugin.id}`}
      >
        {t(`plugins.tier.${plugin.tier}`)}
      </Badge>
      {#if plugin.updateAvailable !== null}
        <Badge variant="outline" data-testid={`plugins-update-badge-${plugin.id}`}>
          {t('plugins.update.available', { version: plugin.updateAvailable.version })}
        </Badge>
      {/if}
      <!-- D125 P3：执行型插件运行状态徽标 / 活动入口（非执行型插件连组件都不挂载，
           无徽标 / 活动入口节点，数据型插件卡零可见变化）。 -->
      {#if pluginRuntime.isExecuting(plugin.id)}
        <PluginRuntimeStatus pluginId={plugin.id} class="ms-auto" />
      {/if}
    </div>
    {#if plugin.description.length > 0}
      <p class="text-xs text-muted-foreground">{plugin.description}</p>
    {/if}
    {#if !plugin.enabled}
      <p class="text-xs text-muted-foreground" data-testid={`plugins-disabled-${plugin.id}`}>
        {t('plugins.state.disabled')}
      </p>
    {/if}
    <div class="flex flex-wrap items-center gap-1">
      {#each KIND_TAG_KEYS as [countKey, labelKey] (countKey)}
        {#if plugin.counts[countKey] > 0}
          <Badge variant="secondary" data-testid={`plugins-tag-${countKey}-${plugin.id}`}>
            {t(labelKey)}
          </Badge>
        {/if}
      {/each}
    </div>
    {#if kinds.length > 0 || plugin.configFields.length > 0}
      <div class="mt-1 flex flex-wrap items-center justify-end gap-2">
        {#each kinds as entry (entry.kind)}
          <Button
            size="sm"
            variant="outline"
            onclick={() => openManage(plugin, entry.kind)}
            data-testid={`plugins-manage-${entry.kind}-${plugin.id}`}
          >
            {kinds.length > 1
              ? `${t('plugins.manage')} · ${t(entry.labelKey)}`
              : t('plugins.manage')}
          </Button>
        {/each}
        <!-- 声明了 config.fields 的插件：与其他管理视图同形的「管理」入口（进插件设置页）；
             纯 config 插件（如技能类）没有实例管理面，这是它们卡上唯一的可见操作，文案
             保持「管理」与其他插件一致；与实例类「管理」并存时改「设置…」区分落点。 -->
        {#if plugin.configFields.length > 0}
          <Button
            size="sm"
            variant="outline"
            onclick={() => openConfigPage(plugin)}
            data-testid={`plugins-manage-config-${plugin.id}`}
          >
            {kinds.length > 0 ? t('plugins.menu.settings') : t('plugins.manage')}
          </Button>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<div
  class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 {bleed
    ? 'px-6 pb-4 sm:px-16 sm:pb-6'
    : 'pr-0.5'}"
  data-testid="extension-installed"
>
  <!-- 列表工具栏只在插件网格层显示：进入某个插件的管理 / 账号详情 / 配置视图后，
       顶部只留各层自己的返回按钮，避免「已安装的插件」和安装 / 更新操作压在详情上方。 -->
  {#if contentView === null && manageView.kind === 'grid'}
    <div class="mb-3 flex items-start justify-between gap-2 px-0.5" data-testid="plugins-header">
      <div class="min-w-0">
        <h2 class="text-sm font-medium">{t('plugins.title')}</h2>
        <p class="text-xs text-muted-foreground">{t('plugins.hint')}</p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={checking || updatingAll || plugins.marketLoading}
          onclick={() => void checkUpdates()}
          data-testid="plugins-check-updates"
        >
          {checking ? t('plugins.update.checking') : t('plugins.update.check')}
        </Button>
        {#if hasUpdates}
          <Button
            size="sm"
            variant="secondary"
            disabled={updatingAll}
            onclick={() => void updateAll()}
            data-testid="plugins-update-all"
          >
            {t('plugins.update.all')}
          </Button>
        {/if}
        {#if endpointSupports('local-file-dialog')}
          <Button
            size="sm"
            variant="secondary"
            onclick={() => openInstall('file')}
            data-testid="plugins-install-file"
          >
            {t('plugins.installFile')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onclick={() => openInstall('folder')}
            data-testid="plugins-install-folder"
          >
            {t('plugins.installFolder')}
          </Button>
        {/if}
      </div>
    </div>
  {/if}

  {#if contentView === null && manageView.kind === 'grid'}
    {#if plugins.loadError !== null}
      <p class="px-0.5 text-xs text-destructive" data-testid="plugins-error">
        {t('plugins.loadFailed', { reason: plugins.loadError })}
      </p>
    {:else if plugins.plugins.length === 0 && !plugins.loading}
      <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-empty">
        {t('plugins.empty')}
      </p>
    {/if}
  {/if}

  {#if contentView === null}
    {@const view = manageView}
    {#if view.kind === 'detail'}
      <!-- 单账号直进详情（accounts.length === 1）与账号列表里点开的同一条路径；返回看是从哪层进来的。 -->
      <AppConnectionDetail
        connectionId={view.connectionId}
        onBack={() => {
          if (detailConnectionId !== null) detailConnectionId = null;
          else managingConnectorId = null;
        }}
      />
    {:else if view.kind !== 'grid'}
      <div class="space-y-3">
        <Button
          size="sm"
          variant="ghost"
          class="-ml-2 gap-1"
          onclick={() => (managingConnectorId = null)}
          data-testid="plugins-manage-back"
        >
          <ArrowLeft class="size-3.5" aria-hidden="true" />
          {t('plugins.backToList')}
        </Button>
        {#if view.kind === 'accounts'}
          <AppConnectionsList
            connectorId={view.connectorId}
            onOpen={(id) => (detailConnectionId = id)}
            onGoCatalog={() => (managingConnectorId = null)}
          />
        {:else}
          <!-- 首连面板（0 账号）与流程进行中都停在这里：授权期间连接行是临时行，账号数恒为 0，
               视图不能因此换层（见 installed-view.ts）。 -->
          {@const entry = appsStore.catalog.find(
            (candidate) => candidate.connectorId === view.connectorId,
          )}
          {#if entry !== undefined}
            <ConnectAppPanel
              target={{ kind: 'catalog', connectorId: view.connectorId }}
              name={entry.title}
              allowDisconnect={false}
              testid="plugins-manage-connect-panel"
            />
          {:else}
            <p class="text-xs text-muted-foreground">{t('apps.catalog.loading')}</p>
          {/if}
        {/if}
      </div>
    {:else}
      <div
        class="mb-2 flex flex-wrap items-center gap-1.5 px-0.5"
        role="group"
        data-testid="plugins-filters"
      >
        {#each FILTER_CHIPS as chip (chip.id)}
          <button
            type="button"
            class="rounded-full border px-2.5 py-0.5 text-xs transition-colors {filter === chip.id
              ? 'border-foreground bg-foreground text-background'
              : 'text-muted-foreground hover:text-foreground'}"
            onclick={() => (shell.extensionCenterFilter = chip.id)}
            data-testid={`plugins-filter-${chip.id}`}
            data-settings-anchor={`plugins-filter-${chip.id}`}
          >
            {t(chip.labelKey)}
            <span class="ms-0.5 opacity-70">{filterCounts.get(chip.id) ?? 0}</span>
          </button>
        {/each}
      </div>

      {#if revokedPlugins.length > 0}
        <div class="mb-3 grid gap-1">
          {#each revokedPlugins as plugin (plugin.id)}
            <p class="px-0.5 text-xs text-destructive" data-testid={`plugins-revoked-${plugin.id}`}>
              {plugin.name}：{plugin.revoked === 'disable'
                ? t('plugins.revoked.disable')
                : t('plugins.revoked.warn')}
            </p>
          {/each}
        </div>
      {/if}

      {#if visiblePlugins.length === 0 && plugins.plugins.length > 0 && !plugins.loading}
        <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-filter-empty">
          {t('plugins.filter.empty')}
        </p>
      {:else if visiblePlugins.length > 0 || filter === 'all'}
        <div
          class="grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-3"
          data-testid="plugins-grid"
        >
          {#each visiblePlugins as plugin (plugin.id)}
            {@render pluginCard(plugin)}
          {/each}
          {#if filter === 'all'}
            {@render systemCards()}
          {/if}
        </div>
      {/if}

      <!-- 手动工具服务（M2 顺延期间的保留入口，DEV-075）：插件圈定后插件卡只看得到
         自己投影的 server，新建 / .mcpb 安装与手动 server 的编辑在这个无圈定的全局
         管理区（custom-mcp 实例化落地后整块退役，见 todo/plugin-platform P4-M2）。 -->
      {#if filter === 'mcp'}
        <div class="mt-5 border-t pt-4" data-testid="manual-mcp-section">
          <McpSection />
        </div>
      {/if}
    {/if}
  {:else if contentView.kind === 'connector'}
    <div class="space-y-2" data-testid="plugins-content-connector">
      <Button
        size="sm"
        variant="ghost"
        class="-ml-2 gap-1"
        onclick={() => (contentView = null)}
        data-testid="plugins-content-back"
      >
        <ArrowLeft class="size-3.5" aria-hidden="true" />
        {t('plugins.backToList')}
      </Button>
      <ExtensionConnections embedded pluginId={contentView.pluginId} {pluginActions} />
    </div>
  {:else if contentView.kind === 'mcp'}
    <div class="space-y-2" data-testid="plugins-content-mcp">
      {#if contentPlugin?.providesInstances.includes('mcp')}
        <!-- P4-M2：实例型插件 = 实例列表 / 表单（凭据在这里增删改）；其下追加以插件圈定的
             MCP 服务器管理区（managedServerPluginId 已认实例来源）——启停、连接测试与逐工具
             策略与固定投影插件（MCPB）同一套界面。
             「返回插件列表」由实例视图在列表层渲染：进入添加 / 编辑后只留该层自己的返回。 -->
        <ExtensionMcpInstances
          embedded
          pluginId={contentView.pluginId}
          onBackToPlugins={() => (contentView = null)}
        />
        <div class="mt-3 border-t pt-2" data-testid="plugin-mcp-servers-section">
          <!-- 实例型插件：注入 = 插件启用 ∧ 逐实例勾选授权，顶部提示换成对应口径。 -->
          <ExtensionMcp
            embedded
            pluginId={contentView.pluginId}
            hintKey="extensionCenter.mcp.hintScopedInstances"
          />
        </div>
      {:else}
        <Button
          size="sm"
          variant="ghost"
          class="-ml-2 gap-1"
          onclick={() => (contentView = null)}
          data-testid="plugins-content-back"
        >
          <ArrowLeft class="size-3.5" aria-hidden="true" />
          {t('plugins.backToList')}
        </Button>
        <ExtensionMcp embedded pluginId={contentView.pluginId} />
      {/if}
    </div>
  {:else if contentView.kind === 'im'}
    <div class="space-y-2" data-testid="plugins-content-im">
      <Button
        size="sm"
        variant="ghost"
        class="-ml-2 gap-1"
        onclick={() => (contentView = null)}
        data-testid="plugins-content-back"
      >
        <ArrowLeft class="size-3.5" aria-hidden="true" />
        {t('plugins.backToList')}
      </Button>
      <ExtensionIm embedded pluginId={contentView.pluginId} />
    </div>
  {:else if contentView.kind === 'ssh'}
    <!-- D152：SSH 主机管理（列表 / 添加 / 编辑 / 删除）；Phase 1 不联网、无测试连接。 -->
    <div class="space-y-2" data-testid="plugins-content-ssh">
      <Button
        size="sm"
        variant="ghost"
        class="-ml-2 gap-1"
        onclick={() => (contentView = null)}
        data-testid="plugins-content-back"
      >
        <ArrowLeft class="size-3.5" aria-hidden="true" />
        {t('plugins.backToList')}
      </Button>
      <ExtensionSshHosts embedded pluginId={contentView.pluginId} />
    </div>
  {:else if contentView.kind === 'capability-model'}
    <!-- D124：能力模型插件的详情（模型条目 + 账号实例）——设置页「插件提供」与
         Bot 详情「去配置」的 deepLink 落点。 -->
    <div class="space-y-2" data-testid="plugins-content-capability-model">
      <Button
        size="sm"
        variant="ghost"
        class="-ml-2 gap-1"
        onclick={() => (contentView = null)}
        data-testid="plugins-content-back"
      >
        <ArrowLeft class="size-3.5" aria-hidden="true" />
        {t('plugins.backToList')}
      </Button>
      <ExtensionCapabilityModels pluginId={contentView.pluginId} />
    </div>
  {:else if contentView.kind === 'config'}
    <!-- 声明了 config.fields 的插件（如技能类）：插件设置页——与 mail / mcp 等管理
         视图同形，卡片底部「管理」与 ⋮ 菜单「设置…」共用同一落点。 -->
    <div class="space-y-2" data-testid="plugins-content-config">
      <Button
        size="sm"
        variant="ghost"
        class="-ml-2 gap-1"
        onclick={() => (contentView = null)}
        data-testid="plugins-content-back"
      >
        <ArrowLeft class="size-3.5" aria-hidden="true" />
        {t('plugins.backToList')}
      </Button>
      <ExtensionPluginConfig pluginId={contentView.pluginId} />
    </div>
  {:else}
    <div class="space-y-2" data-testid="plugins-content-mail">
      <Button
        size="sm"
        variant="ghost"
        class="-ml-2 gap-1"
        onclick={() => (contentView = null)}
        data-testid="plugins-content-back"
      >
        <ArrowLeft class="size-3.5" aria-hidden="true" />
        {t('plugins.backToList')}
      </Button>
      <ExtensionMail embedded pluginId={contentView.pluginId} />
    </div>
  {/if}
</div>

<PluginInstallDialog bind:open={installOpen} mode={installMode} marketplace={installTarget} />

<Dialog
  open={uninstallTarget !== null}
  onOpenChange={(next) => {
    if (!next) uninstallTarget = null;
  }}
>
  <DialogContent class="sm:max-w-md" data-testid="plugins-uninstall-dialog">
    <DialogHeader>
      <DialogTitle>{t('plugins.uninstallTitle')}</DialogTitle>
      <DialogDescription>
        {uninstallTarget === null
          ? ''
          : t('plugins.uninstallBody', { name: plugins.nameOf(uninstallTarget) })}
      </DialogDescription>
    </DialogHeader>
    <div class="flex items-center gap-2">
      <Button
        size="sm"
        variant="destructive"
        disabled={uninstallTarget !== null && plugins.busy.has(uninstallTarget)}
        onclick={() => void confirmUninstall()}
        data-testid="plugins-uninstall-confirm"
      >
        {t('plugins.uninstallConfirm')}
      </Button>
      <Button size="sm" variant="ghost" onclick={() => (uninstallTarget = null)}>
        {t('plugins.cancel')}
      </Button>
    </div>
  </DialogContent>
</Dialog>
