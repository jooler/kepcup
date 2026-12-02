<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { ArrowLeft } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { appsStore } from '$lib/stores/apps.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { Button } from '$lib/components/ui/button';
  import AppCatalogGrid from '$lib/features/apps/AppCatalogGrid.svelte';
  import AppConnectionsList from '$lib/features/apps/AppConnectionsList.svelte';
  import AppConnectionDetail from '$lib/features/apps/AppConnectionDetail.svelte';
  import LocalConnectorsSection from './LocalConnectorsSection.svelte';
  import { manageTarget } from '$lib/features/apps/app-catalog';
  import { connectionsManageExit } from './installed-view';

  /**
   * 扩展中心 →「连接」分组（X2，设计 29 §16）：已适配（发行构建里=已放行）的预置连接应用
   * 卡片——一键连接 → 账号 → Bot 勾选；已连接的显示状态与账号数，点「管理」进该应用的
   * 账号详情（权限、逐工具策略、待复核 diff、重新授权、断开）。数据来自 `apps.catalog.list`
   * （发行门禁在 core 侧过滤，开发构建显示全部），连接面板复用设置「应用」的同一套组件。
   *
   * 这里**没有**「填一个 URL」的入口：条目不在目录里 = 当前不支持。自定义 MCP 与手填
   * OAuth 客户端在扩展中心「MCP」分组。
   */

  /** 正在管理的应用账号列表（多账号时的中间层）；null = 目录。 */
  let managingConnectorId = $state<string | null>(null);
  /** 账号详情。 */
  let detailConnectionId = $state<string | null>(null);

  $effect(() => {
    appsStore.start();
    contacts.start();
  });

  // 连接行被删了（取消 / 失败的首次连接、断开）：别停在一个不存在的详情 / 空账号列表上。
  // 授权流程进行中例外：那期间连接行还是临时行，`apps.connections.list` 不返回它——
  // 「该应用一条连接都没有」是流程本身的状态，不是被删了（见 installed-view.ts）。
  $effect(() => {
    const loaded = appsStore.loaded;
    const connections = appsStore.connections;
    if (!loaded) return;
    const decision = connectionsManageExit({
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

  /** 点「管理」：只有一个账号直接进详情，多个账号先列出来。 */
  function manage(connectorId: string): void {
    const target = manageTarget(appsStore.connections, connectorId);
    if (target.kind === 'detail') {
      managingConnectorId = null;
      detailConnectionId = target.connectionId;
    } else if (target.kind === 'list') {
      managingConnectorId = connectorId;
      detailConnectionId = null;
    }
  }
  /**
   * embedded：嵌进「已安装」的插件管理视图（不再是独立页签），去掉自带的滚动容器。
   * pluginId：只显示该插件贡献的连接条目（从插件卡「管理」进入时圈定），并隐藏本机自建区。
   */
  let {
    embedded = false,
    pluginId = undefined,
    /** 归属插件的操作（启停 / 打开目录 / 卸载）：渲染在插件贡献的应用卡片上。 */
    pluginActions,
  }: { embedded?: boolean; pluginId?: string; pluginActions?: Snippet<[string]> } = $props();
</script>

<div
  class={embedded ? 'min-w-0 pt-3' : 'min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 pr-0.5'}
  data-testid="extension-connections"
>
  {#if detailConnectionId !== null}
    <AppConnectionDetail
      connectionId={detailConnectionId}
      onBack={() => (detailConnectionId = null)}
    />
  {:else if managingConnectorId !== null}
    <div class="space-y-3">
      <Button
        size="sm"
        variant="ghost"
        class="-ml-2 gap-1"
        onclick={() => (managingConnectorId = null)}
        data-testid="extension-connections-back"
      >
        <ArrowLeft class="size-3.5" aria-hidden="true" />
        {t('extensionCenter.connections.back')}
      </Button>
      <AppConnectionsList
        connectorId={managingConnectorId}
        onOpen={(id) => (detailConnectionId = id)}
        onGoCatalog={() => (managingConnectorId = null)}
      />
    </div>
  {:else}
    <AppCatalogGrid onManage={manage} {pluginId} {pluginActions} />
    <!-- 本机自建（设计 29 §17）：始终显示（无条目时是空态）；本机条目只在这里出现，不进上面的网格。
         按插件圈定时不显示（本机自建与插件无关）。 -->
    {#if pluginId === undefined}
      <LocalConnectorsSection onManage={manage} />
    {/if}
  {/if}
</div>
