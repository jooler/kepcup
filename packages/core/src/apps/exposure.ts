import {
  AVAILABLE_APPS_MAX,
  AVAILABLE_LOCAL_MAX,
  connectorMetaOf,
  type AppConnection,
  type AppConnectionStatus,
  type ConnectorCatalogEntry,
  type McpServer,
} from '@kepcup/shared';
import type { Tool as McpTool } from '@earendil-works/pi-mcp';
import { decideMcpTool, type McpToolDecision } from '../mcp/policy.js';
import type { McpService } from '../mcp/service.js';
import type { ToolRiskDetail } from '../mcp/risk.js';
import type { AppConnectionStore } from './connection-store.js';
import { isCustomConnectionId, isUnsettledScratch } from './connection-store.js';
import type { ConnectorCatalog } from './catalog.js';
import { applyCatalogOverlay, classifyAppToolRisk, type CatalogToolPolicyInput } from './policy.js';
import type { ToolLockService } from './tool-lock.js';

/**
 * 连接应用的工具暴露门面（D73 P1 §5.7，design 29 §6 / §7）：把「Bot 勾选的目录连接」解析为
 * 运行时要用的东西——合成的 MCP server（`id = connectionId`）、每个连接的绑定（slug / 账号 /
 * 风险与审批决定）、提示词里的 `<capabilities>`（D91）/ `<available_apps>` 数据。
 *
 * 只做读取与纯计算，不连接任何 server、不改任何状态。工具定义锁定（`approved_hash ===
 * current_hash`、未被停用）的过滤仍由 `ToolLockService` 经 `mcp.toolFilter` 在
 * `resolveMcpToolEntries` 里完成；这里只决定**哪些连接**参与（`connected` / `tools_changed`
 * 等可用状态），`expired` / `needs_scope` 等不暴露任何工具，只进入提示词状态行。
 */

/** 连接此刻是否值得去列工具（其余状态一律不暴露工具）。 */
const EXPOSABLE_STATUSES: ReadonlySet<AppConnectionStatus> = new Set([
  'connected',
  // 有待复核的新工具，但已批准的工具仍可用（锁定过滤会挡住待复核的）。
  'tools_changed',
  // 服务端暂时不可达：保留授权，照常尝试（失败只跳过，不拖垮 run）。
  'error',
]);

export function isExposableStatus(status: AppConnectionStatus): boolean {
  return EXPOSABLE_STATUSES.has(status);
}

/** 一个已授权连接的解析视图（连接行 + 目录条目）。 */
export interface ConnectedAppView {
  connection: AppConnection;
  entry: ConnectorCatalogEntry;
  slug: string;
  /** 目录里的应用名（`title`）。 */
  appName: string;
  accountLabel: string;
  /** 目录条目的一句话说明。 */
  description: string;
  tier: string;
}

/**
 * 工具包装 / 网关用的连接上下文：随 `wrapMcpTool` 带进 `mcpToolCall`，进入审批载荷与审计。
 */
export interface AppToolContext {
  connectionId: string;
  /** `app_connections.connector_id`（目录 slug），连接需求的 `catalog` 目标用它。 */
  connectorId: string;
  connectorSlug: string;
  accountLabel: string;
  /** 应用名（卡片里的「在 {app} 执行」）。 */
  appName: string;
  /** 目录条目的信任分级（D73 P3 §7.2：`community` 的写工具不提供「总是允许」）；未知分级按最严处理。 */
  tier: string;
}

/** `resolveMcpToolEntries` 为目录连接 server 使用的绑定。 */
export interface AppServerBinding extends AppToolContext {
  /** 工具的风险（W5 分级 + 目录叠加）与有效审批（用户逐工具策略 > 风险档默认）。 */
  decide(tool: McpTool): Promise<McpToolDecision>;
}

export interface BotAppsExposure {
  /** 参与工具解析的合成 server（可用状态的连接）。 */
  servers: McpServer[];
  /** 本 Bot 勾选且可解析的全部连接（含不可用状态的），供 `<capabilities>` 状态行与连接请求。 */
  views: ConnectedAppView[];
}

export interface ConnectedAppsDeps {
  store: Pick<AppConnectionStore, 'get'>;
  /**
   * 目录连接合成的 server 来源（`McpService.serverFor(connectionId)`，合成契约见
   * `mcp/service.ts` 的 `connectionToMcpServer`）：id = 连接 id，`name` = 应用名（账号）。
   */
  mcp: Pick<McpService, 'serverFor'>;
  catalog: Pick<ConnectorCatalog, 'list' | 'get'> & Partial<Pick<ConnectorCatalog, 'isLocal'>>;
  toolLock: Pick<ToolLockService, 'getUserPolicy'>;
  /**
   * P2 注入模型：连接器 slug 的属主插件（`PluginRegistry.ownerOf('connector', slug)`）。
   * 缺省 = 查不到属主（无插件连接器，`forBot` 的过滤恒放行——现状语义）。
   */
  pluginOwnerOf?: ((connectorSlug: string) => string | null | Promise<string | null>) | undefined;
}

function catalogPolicyOf(entry: ConnectorCatalogEntry): CatalogToolPolicyInput {
  const meta = connectorMetaOf(entry);
  return { tier: meta.tier, toolPolicy: meta.toolPolicy };
}

export class ConnectedApps {
  readonly #deps: ConnectedAppsDeps;

  constructor(deps: ConnectedAppsDeps) {
    this.#deps = deps;
  }

  /**
   * P2 注入模型：接入连接器属主插件查询（`start.ts` 在插件账本构造后接
   * `registry.ownerOf('connector', slug)`；McpService 先于插件系统构造，同 attach 模式）。
   */
  /** Owning plugin id of a catalog connector slug (null = local / no plugin owner). */
  async pluginOwnerOfEntry(connectorSlug: string): Promise<string | null> {
    return (await this.#deps.pluginOwnerOf?.(connectorSlug)) ?? null;
  }

  async attachPluginOwnerOf(
    query: (connectorSlug: string) => (string | null) | Promise<string | null>,
  ): Promise<void> {
    this.#deps.pluginOwnerOf = query;
  }

  /**
   * 连接 id → 属主插件 id（D105 P2 扩展的项目级连接授权用它校验 refId）：不存在 /
   * 自定义连接 / 目录里已下架的连接 = null。
   *
   * 临时行（connecting 的 scratch 行）也返回 null（审查 M3-b）：它还不是账号，三条删除路径
   * （授权放弃、同账号合并、启动恢复）都绕过 disconnector，一旦被授权就留下不会自愈的
   * 授权行。UI 本就不列它，这里堵住直调 RPC 的路径。
   */
  async pluginOwnerOfConnection(connectionId: string): Promise<string | null> {
    const view = await this.view(connectionId);
    if (view === null || isUnsettledScratch(view.connection)) return null;
    return await this.pluginOwnerOfEntry(view.slug);
  }

  /**
   * 目录条目：连接行的 `connector_id` 是目录 slug（兼容存清单 `name` 的行）。被发行门禁挡掉 /
   * 不在目录里 = null（连接成孤儿，不暴露）。
   */
  async entryOf(connectorId: string): Promise<ConnectorCatalogEntry | null> {
    return (
      (await this.#deps.catalog.get(connectorId)) ??
      (await this.#deps.catalog.list()).find((entry) => entry.name === connectorId) ??
      null
    );
  }

  /** 按目录 slug 取（门禁过滤后）的条目。 */
  async entryBySlug(slug: string): Promise<ConnectorCatalogEntry | null> {
    return await this.#deps.catalog.get(slug);
  }

  /** 目录连接的视图；不存在 / 自定义连接 / 条目不在目录里 = null。 */
  async view(connectionId: string): Promise<ConnectedAppView | null> {
    if (isCustomConnectionId(connectionId)) return null;
    const connection = await this.#deps.store.get(connectionId);
    if (connection === null) return null;
    const entry = await this.entryOf(connection.connectorId);
    if (entry === null) return null;
    return {
      connection,
      entry,
      slug: connectorMetaOf(entry).slug,
      appName: entry.title,
      accountLabel: connection.label,
      description: entry.description,
      tier: connectorMetaOf(entry).tier,
    };
  }

  /**
   * 连接行此刻的状态（目录连接与 `custom:{serverId}` 自定义连接都可查）；没有连接行 = null。
   * 纯读取，供能力目录（D91）给自定义 OAuth MCP 定状态。
   */
  async connectionStatus(connectionId: string): Promise<AppConnectionStatus | null> {
    return (await this.#deps.store.get(connectionId))?.status ?? null;
  }

  /** 是否是（可解析的）目录连接 id。 */
  async isAppConnection(connectionId: string): Promise<boolean> {
    return (await this.view(connectionId)) !== null;
  }

  /**
   * Bot 勾选的连接 → 合成 server（仅可用状态）与全部视图。不存在 / 已删除 / 孤儿的 id 静默
   * 跳过（删除连接时 `removeConnectionFromAll` 会清掉它们）。
   *
   * P2 注入模型：`extraPluginIds`（有效启用集，**必传**——P4 收口去掉 undefined=不过滤
   * 的旧口径）下，连接器贡献插件（经 {@link ConnectedAppsDeps.pluginOwnerOf} 查属主）
   * ∉ 启用集的连接整个不进视图与 server 列表（`app_connection_ids` 细选保留，属主放行才生效）。
   */
  async forBot(
    connectionIds: readonly string[],
    extraPluginIds: ReadonlySet<string>,
  ): Promise<BotAppsExposure> {
    const views: ConnectedAppView[] = [];
    const servers: McpServer[] = [];
    const seen = new Set<string>();
    for (const id of connectionIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const view = await this.view(id);
      if (view === null) continue;
      const owner = (await this.#deps.pluginOwnerOf?.(view.slug)) ?? null;
      if (owner !== null && !extraPluginIds.has(owner)) continue;
      views.push(view);
      if (!isExposableStatus(view.connection.status)) continue;
      const server = await this.#deps.mcp.serverFor(id);
      if (server !== undefined && server.enabled) servers.push(server);
    }
    return { servers, views };
  }

  /** `catalogPolicyFor`：工具锁定计算风险时叠加目录 `toolPolicy`（目录连接才有）。 */
  async catalogPolicyFor(connectionId: string): Promise<CatalogToolPolicyInput | undefined> {
    const view = await this.view(connectionId);
    return view === null ? undefined : catalogPolicyOf(view.entry);
  }

  /** 工具上下文（审批载荷 / 审计）。 */
  contextOf(view: ConnectedAppView): AppToolContext {
    return {
      connectionId: view.connection.id,
      connectorId: view.slug,
      connectorSlug: view.slug,
      accountLabel: view.accountLabel,
      appName: view.appName,
      tier: view.tier,
    };
  }

  /** 供 `resolveMcpToolEntries` 使用的绑定；非目录连接 server = undefined。 */
  async bindingFor(serverId: string): Promise<AppServerBinding | undefined> {
    const view = await this.view(serverId);
    if (view === null) return undefined;
    const policy = catalogPolicyOf(view.entry);
    return {
      ...this.contextOf(view),
      decide: async (tool) =>
        this.#decide(view.connection.id, tool.name, classifyAppToolRisk(tool, policy), view.tier),
    };
  }

  /**
   * 调用时的决定（网关 `mcpToolDecision`）：W5 判定 `base`（`McpService.riskOf`）叠加目录规则，
   * 再按用户逐工具策略（`app_connection_tools.user_policy`）> 风险档默认得出有效审批。
   */
  async decisionFor(
    connectionId: string,
    toolName: string,
    base: ToolRiskDetail,
  ): Promise<McpToolDecision | null> {
    const view = await this.view(connectionId);
    if (view === null) return null;
    return await this.#decide(
      connectionId,
      toolName,
      applyCatalogOverlay(base, toolName, catalogPolicyOf(view.entry)),
      view.tier,
    );
  }

  /**
   * 有效审批 = 用户逐工具策略 > 风险档默认。`developer` 分级（本机连接 / 未审核来源）按
   * `mcp/policy.ts` 的 `isDeveloperTier` 走：所有工具默认每次确认（只读也是），用户可逐工具放宽，
   * 破坏性恒每次确认（设计 29 §11.3；P2 起此前只对 MCPB server 生效，目录连接在本机连接上线时补齐）。
   */
  async #decide(
    connectionId: string,
    toolName: string,
    detail: ToolRiskDetail,
    tier: string,
  ): Promise<McpToolDecision> {
    const policy = await this.#deps.toolLock.getUserPolicy(connectionId, toolName);
    return decideMcpTool(
      {
        autoApprove: false,
        ...(tier === 'developer' ? { tier: 'developer' as const } : {}),
        ...(policy !== null ? { toolPolicies: { [toolName]: policy } } : {}),
      },
      toolName,
      { risk: detail.risk, source: detail.source },
    );
  }

  /**
   * `<available_apps>`：目录里**这个 Bot 还没有授权连接**的已发行条目（含用户已连接过、但没勾给
   * 这个 Bot 的应用——请求连接的卡片同样能把已有账号授权给它），≤ {@link AVAILABLE_APPS_MAX} 条。
   */
  async availableFor(
    authorized: readonly ConnectedAppView[],
    extraPluginIds: ReadonlySet<string>,
  ): Promise<ConnectorCatalogEntry[]> {
    const taken = new Set(authorized.map((view) => view.slug));
    const open: ConnectorCatalogEntry[] = [];
    for (const entry of await this.#deps.catalog.list()) {
      if (taken.has(connectorMetaOf(entry).slug)) continue;
      // D105 P2 §3.4：未启用插件的目录条目不进推荐位（本机连接无属主，恒放行）。
      const owner = (await this.#deps.pluginOwnerOf?.(connectorMetaOf(entry).slug)) ?? null;
      if (owner !== null && !extraPluginIds.has(owner)) continue;
      open.push(entry);
    }
    // 本机连接（用户刚添加、Bot 要帮着连的）永远占位：先放至多 {@link AVAILABLE_LOCAL_MAX} 个，再用
    // 预置 / 目录条目补满上限——预置条目再多也不会把它们挤出提示词。
    const localEntries: ConnectorCatalogEntry[] = [];
    const restEntries: ConnectorCatalogEntry[] = [];
    for (const entry of open) {
      const isLocal = (await this.#deps.catalog.isLocal?.(connectorMetaOf(entry).slug)) === true;
      (isLocal ? localEntries : restEntries).push(entry);
    }
    const local = localEntries.slice(0, AVAILABLE_LOCAL_MAX);
    const rest = restEntries.slice(0, AVAILABLE_APPS_MAX - local.length);
    return [...local, ...rest];
  }
}
