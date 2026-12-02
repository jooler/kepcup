import type {
  AppCatalogEntry,
  AppConnectFlowPayload,
  AppConnectionStatusPayload,
  AppConnection,
  AppConnectTarget,
  AppCatalogChangedPayload,
  AppToolView,
  LocalConnectorView,
} from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import {
  applyConnectionStatus,
  applyFlowEvent,
  connectionForTarget,
  isTerminalPhase,
  needsClientCredentials,
  targetKey,
  type FlowView,
} from '$lib/features/apps/connect-flow';

/**
 * 连接应用（D73，docs/design/29-connected-apps.md §5 / §6）的客户端状态：连接
 * 列表（`apps.connections.list`，含自定义 server 的占位连接）+ 交互授权流程
 * （`apps.connect_flow` 事件按 flowId 累积）。设置页与对话内连接卡通过
 * ConnectAppPanel 共用本 store。令牌与客户端密钥从不进入渲染端：手填 client
 * secret 只经 `setClientCredentials` 单向写入，不保存、不回显。
 *
 * 事件可能先于 `apps.connect` 的返回到达：流程一律先按 flowId 入表，`flowIdByTarget`
 * 在 RPC 返回后再挂上目标。
 */
class AppsState {
  connections = $state<AppConnection[]>([]);
  /** 目录（`apps.catalog.list`，仅发行门禁放行的条目；含每条的已连接账号数）。 */
  catalog = $state<AppCatalogEntry[]>([]);
  catalogLoaded = $state(false);
  /** 最近一次目录读取失败的错误文本（null = 无）；目录从未加载成功时界面据此显示重试，而不是一直「正在读取」。 */
  catalogError = $state<string | null>(null);
  /** flowId → 流程视图（终态保留，直到同目标发起新流程或显式清除）。 */
  flows = $state<Record<string, FlowView>>({});
  /** 目标键 → 当前流程 id。 */
  flowIdByTarget = $state<Record<string, string>>({});
  /**
   * 已发起、尚未到终态的连接目标（目标键 → true）。首连期间 core 先把令牌落到**临时行**
   * （`status: 'connecting'`），`apps.connections.list` 明确不返回这类行（`isUnsettledScratch`），
   * 所以界面在流程期间看到的连接数恒为 0——「这个应用一条连接都没有」是流程本身的状态，
   * 不是被删掉了。视图据此豁免「连接被删」的判断，否则首连一开始就被弹回插件网格。
   * 在 `connect()` 里**同步**打标（状态事件可能先于 RPC 返回到达）。撤标只发生在这一代
   * 连接真正结束时：`done` / `cancelled` / 失败、这次 `connect()` 抛错、显式 `clearFlow`、
   * core 重启。`failed` + `OAUTH_CLIENT_REQUIRED` 不是结束——流程停在原地面板上等手填
   * 客户端，撤标会把这张表单卸掉。更早那一次流程的终态也不能撤掉下一次连接的标记。
   */
  connectingTargets = $state<Record<string, true>>({});
  loaded = $state(false);
  /**
   * 连接 id → 工具清单（`apps.connections.tools`，Bot 表单的工具数估计 / 风险提示用）。
   * 查询会连到服务端，所以只按需拉、按连接缓存；该连接状态变化（含 `tools_changed`）时失效。
   */
  toolsByConnection = $state<Record<string, AppToolView[]>>({});
  readonly #toolsInflight = new Map<string, Promise<AppToolView[]>>();
  /** 本机连接（`apps.localConnectors.list`，设计 29 §17）：扩展中心「本机自建」区的数据。 */
  localConnectors = $state<LocalConnectorView[]>([]);
  localLoaded = $state(false);
  /** 正在删除的本机条目（防重复点击）。 */
  removingLocal = $state<Record<string, boolean>>({});
  #started = false;
  #sawReady = false;
  /** flowId → 发起它的目标（`clearFlow` 据此清理）。 */
  readonly #targetByFlow = new Map<string, AppConnectTarget>();
  /**
   * 同一目标上 `connect()` / `clearFlow` 的代数。终态事件只撤自己那一代的标记：
   * RPC 还在飞时收到上一次流程的 `failed`，不能把这一次的标记清掉。
   */
  readonly #connectEpoch = new Map<string, number>();
  /** flowId → 发起它的那一代 `connect()`。 */
  readonly #flowEpoch = new Map<string, number>();
  /** 连接列表请求序号：后发起的结果才落状态（见 `refresh`）。 */
  #listFetch = 0;

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#sawReady = core.coreStatus?.status === 'ready';
    core.onEvent('apps.connect_flow', (payload) => {
      this.#onFlowEvent(payload as AppConnectFlowPayload);
    });
    core.onEvent('apps.connection_status', (payload) => {
      const { connectionId, status, removed } = payload as AppConnectionStatusPayload;
      this.invalidateTools(connectionId);
      const next = applyConnectionStatus(this.connections, connectionId, status, removed === true);
      if (next === null) void this.refresh().catch(() => undefined);
      else this.connections = next;
      // 行被删了：目录卡片上的账号数也要跟着变（不等下一次手动刷新）。
      if (removed === true) void this.refreshCatalog().catch(() => undefined);
    });
    // 本机条目被添加 / 删除：重拉目录与本机列表；删除时立刻丢掉对它的引用（流程提示、本机列表行）。
    core.onEvent('apps.catalog_changed', (payload) => {
      const { connectorId, change } = payload as AppCatalogChangedPayload;
      if (change === 'removed') this.#dropLocal(connectorId);
      void this.refreshLocal().catch(() => undefined);
      void this.refreshCatalog().catch(() => undefined);
      if (change === 'removed') void this.refresh().catch(() => undefined);
    });
    // core 重启 / 端口重绑：断连期间的推送已丢失，重拉连接列表。
    core.onEvent('core.status', (payload) => {
      if ((payload as { status?: string }).status !== 'ready') return;
      if (this.#sawReady) {
        // 重启后进行中的流程全部没了：撤掉标记，并作废这一代。还在飞的 connect()
        // 返回时不得把已经死掉的流程再挂回目标。
        for (const [key, epoch] of this.#connectEpoch) this.#connectEpoch.set(key, epoch + 1);
        this.connectingTargets = {};
        void this.refresh().catch(() => undefined);
        void this.refreshLocal().catch(() => undefined);
      }
      this.#sawReady = true;
    });
    void this.refresh().catch(() => undefined);
    void this.refreshLocal().catch(() => undefined);
  }

  #onFlowEvent(payload: AppConnectFlowPayload): void {
    this.flows = applyFlowEvent(this.flows, payload);
    // 终态一律拉最新连接列表与目录：完成 → 新账号 / 标签 / 状态；取消 / 失败 → 首次连接的临时行
    // 已被 core 删掉（`removed` 事件通常先到，这里兜底对齐，不让界面停在旧数据上）。
    if (isTerminalPhase(payload.phase)) {
      this.#unmarkIfCurrent(payload.flowId);
      if (payload.connectionId !== undefined) this.invalidateTools(payload.connectionId);
      void this.refresh().catch(() => undefined);
    }
  }

  /**
   * 终态属于「当前这一代」连接时才撤标。`OAUTH_CLIENT_REQUIRED` 的 `failed` 是停等，
   * 不是结束（同一条流程还会继续发 `discovering`）。
   */
  #unmarkIfCurrent(flowId: string): void {
    const target = this.#targetByFlow.get(flowId);
    if (target === undefined) return;
    const key = targetKey(target);
    const epoch = this.#flowEpoch.get(flowId);
    if (epoch === undefined || this.#connectEpoch.get(key) !== epoch) return;
    const view = this.flows[flowId];
    if (view === undefined || !isTerminalPhase(view.phase)) return;
    if (needsClientCredentials(view)) return;
    this.#unmarkConnecting(key);
    this.#flowEpoch.delete(flowId);
  }

  /**
   * 该目标是否有连接流程在跑（首连的临时行不在 `apps.connections.list` 里，界面看不到）。
   * 视图用它豁免「连接被删 / 0 账号」的判断——流程期间这些是过程状态，不是用户动作的结果。
   */
  connectInProgress(target: AppConnectTarget): boolean {
    return this.connectingTargets[targetKey(target)] === true;
  }

  #markConnecting(key: string): void {
    if (this.connectingTargets[key] === true) return;
    this.connectingTargets = { ...this.connectingTargets, [key]: true };
  }

  #unmarkConnecting(key: string): void {
    if (this.connectingTargets[key] !== true) return;
    const { [key]: _done, ...rest } = this.connectingTargets;
    void _done;
    this.connectingTargets = rest;
  }

  /** 丢弃某连接缓存的工具清单（下次 `connectionTools` 重拉）。 */
  invalidateTools(connectionId: string): void {
    this.#toolsInflight.delete(connectionId);
    if (!(connectionId in this.toolsByConnection)) return;
    const { [connectionId]: _dropped, ...rest } = this.toolsByConnection;
    void _dropped;
    this.toolsByConnection = rest;
  }

  /**
   * 某连接的工具清单（含锁定状态 / 策略 / 是否暴露），按连接缓存、并发去重。
   * 查询失败抛错（调用方按「未知」处理，不要当成 0 个工具）。
   */
  async connectionTools(connectionId: string): Promise<AppToolView[]> {
    const cached = this.toolsByConnection[connectionId];
    if (cached !== undefined) return cached;
    const inflight = this.#toolsInflight.get(connectionId);
    if (inflight !== undefined) return inflight;
    const request = (async () => {
      try {
        const { tools } = (await core.call('apps.connections.tools', { connectionId })) as {
          tools: AppToolView[];
        };
        this.toolsByConnection = { ...this.toolsByConnection, [connectionId]: tools };
        return tools;
      } finally {
        this.#toolsInflight.delete(connectionId);
      }
    })();
    this.#toolsInflight.set(connectionId, request);
    return request;
  }

  /**
   * 拉取连接列表（含自定义 server 的占位连接 `custom:{serverId}`）与目录（条目带已连接
   * 账号数，随连接变化一起刷新）。
   */
  async refresh(): Promise<void> {
    const ticket = ++this.#listFetch;
    try {
      const { connections } = (await core.call('apps.connections.list', {
        includeCustom: true,
      })) as { connections: AppConnection[] };
      // 慢返回的旧请求不能盖住后发起的列表。首连结算后如果被「还没有这个账号」的旧列表
      // 盖住，退出判断会把刚连上的应用当成已删除，面板被卸掉、人被弹回插件网格。
      if (ticket !== this.#listFetch) return;
      this.connections = connections;
      this.loaded = true;
    } finally {
      // 连接列表读失败也要读目录：目录与连接列表互不依赖，别让前者拖住后者的加载态。
      await this.refreshCatalog().catch(() => undefined);
    }
  }

  async refreshCatalog(): Promise<void> {
    if (!this.catalogLoaded) this.catalogError = null;
    try {
      const { entries } = (await core.call('apps.catalog.list')) as {
        entries: AppCatalogEntry[];
      };
      this.catalog = entries;
      this.catalogLoaded = true;
      this.catalogError = null;
    } catch (error) {
      this.catalogError =
        error instanceof Error && error.message.length > 0 ? error.message : String(error);
      throw error;
    }
  }

  async refreshLocal(): Promise<void> {
    const { connectors } = (await core.call('apps.localConnectors.list')) as {
      connectors: LocalConnectorView[];
    };
    this.localConnectors = connectors;
    this.localLoaded = true;
  }

  /** 本机条目没了：删本机列表行并收起它的流程提示（不再引用不存在的条目）。 */
  #dropLocal(connectorId: string): void {
    this.localConnectors = this.localConnectors.filter((item) => item.connectorId !== connectorId);
    this.clearFlow({ kind: 'catalog', connectorId });
    this.catalog = this.catalog.filter((entry) => entry.connectorId !== connectorId);
  }

  /**
   * 用户在确认卡上点「添加」：core 落库并广播 `apps.catalog_changed`；这里等目录与本机列表
   * 都刷新后再返回，调用方紧接着渲染连接面板时条目已在目录里（面板按条目取标题 / 权限）。
   */
  async confirmLocal(
    proposalId: string,
    options: { acknowledgeCrossSiteIssuer?: boolean } = {},
  ): Promise<{ connectorId: string; title: string }> {
    const result = (await core.call('apps.localConnectors.confirm', {
      proposalId,
      ...(options.acknowledgeCrossSiteIssuer === true ? { acknowledgeCrossSiteIssuer: true } : {}),
    })) as {
      connectorId: string;
      title: string;
    };
    await Promise.all([this.refreshCatalog(), this.refreshLocal()]).catch(() => undefined);
    return result;
  }

  /** 确认卡上点「取消」：丢弃提案（幂等）。 */
  async rejectLocal(proposalId: string): Promise<void> {
    await core.call('apps.localConnectors.reject', { proposalId });
  }

  /**
   * 删除本机条目（core 先断开它的全部账号：吊销、清令牌 / DCR 客户端、移出 Bot 授权，再删条目）。
   * 条目已不存在（NOT_FOUND）按成功处理；同一条目并发点击只发一次。
   */
  async removeLocal(connectorId: string): Promise<void> {
    if (this.removingLocal[connectorId] === true) return;
    this.removingLocal = { ...this.removingLocal, [connectorId]: true };
    try {
      try {
        await core.call('apps.localConnectors.remove', { connectorId });
      } catch (error) {
        if ((error as { code?: string } | undefined)?.code !== 'NOT_FOUND') throw error;
      }
      this.#dropLocal(connectorId);
      await this.refresh().catch(() => undefined);
      await this.refreshLocal().catch(() => undefined);
    } finally {
      const { [connectorId]: _done, ...rest } = this.removingLocal;
      void _done;
      this.removingLocal = rest;
    }
  }

  /** 目录条目（断开后残留的连接可能查不到 → null）。 */
  entryFor(connectorId: string): AppCatalogEntry | null {
    return this.catalog.find((entry) => entry.connectorId === connectorId) ?? null;
  }

  connectionFor(target: AppConnectTarget): AppConnection | null {
    return connectionForTarget(this.connections, target);
  }

  /** 目标当前的流程（含刚结束的终态）；无则 null。 */
  flowFor(target: AppConnectTarget): FlowView | null {
    const flowId = this.flowIdByTarget[targetKey(target)];
    return flowId === undefined ? null : (this.flows[flowId] ?? null);
  }

  /** 目标有进行中（非终态）的流程。 */
  hasActiveFlow(target: AppConnectTarget): boolean {
    const flow = this.flowFor(target);
    return flow !== null && !isTerminalPhase(flow.phase);
  }

  /**
   * 发起连接（`apps.connect`）。同一目标并发调用 core 会返回同一 flowId（后到的
   * `grantBotId` 不生效——项目组里第二张卡片完成后自行补写 Profile，见
   * ConnectAppSetupBody）；这里把该 flowId 挂到目标上。`connectionId` = 重新授权
   * 既有的目录连接（过期 / 追加权限）而不是新建账号。返回 flowId，供面板追踪。
   */
  async connect(
    target: AppConnectTarget,
    options: { scopes?: string[]; grantBotId?: string; connectionId?: string } = {},
  ): Promise<string> {
    const key = targetKey(target);
    const epoch = (this.#connectEpoch.get(key) ?? 0) + 1;
    this.#connectEpoch.set(key, epoch);
    // 先打标再发 RPC：core 建临时行后立刻广播 `apps.connection_status`，那次刷新里临时行还不在
    // 连接列表里；标记若晚一步，视图已经按「0 账号」判断过一轮。
    this.#markConnecting(key);
    try {
      const { flowId } = (await core.call('apps.connect', {
        target,
        ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
        ...(options.grantBotId !== undefined ? { grantBotId: options.grantBotId } : {}),
        ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
      })) as { flowId: string };
      // 代数已经往前走（又点了一次，或中途 clearFlow）：不要把旧 flowId 写回目标，
      // 也不要撤掉新一代的标记。终态若早于这次返回，挂上目标后就地收尾。
      if (this.#connectEpoch.get(key) !== epoch) return flowId;
      this.#targetByFlow.set(flowId, target);
      this.#flowEpoch.set(flowId, epoch);
      this.flowIdByTarget = { ...this.flowIdByTarget, [key]: flowId };
      this.#unmarkIfCurrent(flowId);
      return flowId;
    } catch (error) {
      if (this.#connectEpoch.get(key) === epoch) this.#unmarkConnecting(key);
      throw error;
    }
  }

  /** `awaiting_consent` 下用户核对授权域名后继续：core 经主进程打开系统浏览器。 */
  async continueFlow(flowId: string): Promise<void> {
    await core.call('apps.connect.continue', { flowId });
  }

  async cancel(flowId: string): Promise<void> {
    await core.call('apps.connect.cancel', { flowId });
  }

  /** `reviewing_tools` 下用户确认工具清单：core 批准全部待复核工具 → `connected` → `done`。 */
  async confirmTools(flowId: string, acknowledgeCommunity = false): Promise<void> {
    await core.call('apps.connect.confirmTools', {
      flowId,
      ...(acknowledgeCommunity ? { acknowledgeCommunity: true } : {}),
    });
  }

  /** 收起目标的流程提示（终态的失败 / 取消卡片）。 */
  clearFlow(target: AppConnectTarget): void {
    const key = targetKey(target);
    // 代数往前走：正在飞的 `connect()` 返回后不得把刚收起的标记补回来。
    this.#connectEpoch.set(key, (this.#connectEpoch.get(key) ?? 0) + 1);
    this.#unmarkConnecting(key);
    const flowId = this.flowIdByTarget[key];
    if (flowId === undefined) return;
    const { [key]: _removed, ...rest } = this.flowIdByTarget;
    void _removed;
    this.flowIdByTarget = rest;
    const { [flowId]: _flow, ...flows } = this.flows;
    void _flow;
    this.flows = flows;
    this.#targetByFlow.delete(flowId);
  }

  /** 断开连接（吊销 + 清令牌）；状态变化由 `apps.connection_status` / 刷新带回。 */
  async disconnect(connectionId: string): Promise<void> {
    await core.call('apps.disconnect', { connectionId });
    await this.refresh().catch(() => undefined);
  }

  /**
   * `OAUTH_CLIENT_REQUIRED` 失败后手填客户端：flowId 定位 issuer；secret 只写不读，
   * 调用后调用方应立刻清空输入。core 保存后在**同一条流程**上自行续跑（发出
   * `discovering` 事件），无需再次 `apps.connect`；返回同一 flowId 供面板继续追踪。
   */
  async setClientCredentials(
    flowId: string,
    clientId: string,
    clientSecret?: string,
  ): Promise<string> {
    await core.call('apps.setClientCredentials', {
      flowId,
      clientId,
      ...(clientSecret !== undefined && clientSecret.length > 0 ? { clientSecret } : {}),
    });
    return flowId;
  }
}

export const appsStore = new AppsState();
