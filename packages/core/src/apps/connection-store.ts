import { AppError, newId, type AppConnection, type AppConnectionStatus } from '@kepcup/shared';
import type { OAuthServerInfo } from '@earendil-works/pi-mcp/oauth';
import type { Clock } from '../infra/clock.js';
import type { Database } from '../data/types.js';
import { sqlIs } from '../domain/dialect.js';

/**
 * `app_connections` / `oauth_clients` 的行级访问（D73 P0，design 29 §12）。
 *
 * 这里只有**非机密**元数据：令牌与客户端 id / secret 在 secrets 表，经
 * `TokenVault` 读写。自定义 MCP server 的连接 id = connector_id =
 * `custom:{serverId}`，每个 server 至多一行；断开**不删行**（置 `not_connected`），
 * 只随 `mcp.removeServer`（`delete`）删除。
 */

const CUSTOM_PREFIX = 'custom:';

export function customConnectionId(serverId: string): string {
  return `${CUSTOM_PREFIX}${serverId}`;
}

/** 两个端点 URL 规范化后相同（`new URL().href`）；任一方缺失 / 无法解析 → 仅在两者逐字相同时为真。 */
export function sameEndpoint(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** 端点 URL 的 origin（scheme+host+port）；缺失 / 无法解析 → null（与任何值都视为不同源，除非两者都是 null）。 */
function originOf(url: string | null | undefined): string | null {
  if (url === undefined || url === null) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * 「还没成为账号」的临时行：目录连接在授权开始时就建了一行（`connecting`），流程走完
 * （含工具复核确认）才会成为账号，取消 / 失败则被删除。这种行始终不算已连接账号——既不进
 * `apps.connections.list`，也不计入目录卡片的 `connectedAccounts`，更不能被 Bot 选中：复核
 * 阶段的临时行已经有令牌，若把它当既有账号勾给 Bot，流程超时收尾删行后 Bot 里会留下删不掉
 * 的悬挂授权。自定义 server 的行（`custom:`）不在此列。
 */
export function isUnsettledScratch(row: Pick<AppConnection, 'id' | 'status'>): boolean {
  return row.status === 'connecting' && !isCustomConnectionId(row.id);
}

export function isCustomConnectionId(connectionId: string): boolean {
  return connectionId.startsWith(CUSTOM_PREFIX);
}

const CATALOG_PREFIX = 'conn_';

/**
 * 目录连接的 id（`newId('conn')`，`conn_…`）。这个前缀为目录连接保留：`McpService` 把目录连接
 * 合成的 server 的 id 直接取连接 id，`settings.update` 拒绝以它开头的自定义 server id。
 */
export function isCatalogConnectionId(connectionId: string): boolean {
  return connectionId.startsWith(CATALOG_PREFIX);
}

/** OAuth 客户端的来源（`oauth_clients.source`）。 */
export type OAuthClientSource = 'dcr' | 'manual' | 'preregistered';

export interface OAuthClientMeta {
  issuerHash: string;
  issuer: string;
  source: OAuthClientSource;
  /** 已向授权服务器登记的回调地址（DCR 端口预判用）。 */
  redirectUris: string[];
  createdAt: number;
  updatedAt: number;
}

export interface NewAppConnection {
  /** 缺省生成 `conn_…`；自定义 server 用 `customConnectionId(serverId)`。 */
  id?: string;
  connectorId: string;
  connectorVer?: string | null;
  label: string;
  accountSub?: string | null;
  serverUrl?: string | null;
  issuer?: string | null;
  scopes?: string[];
  tokenExpiresAt?: number | null;
  /** 缺省 `not_connected`。 */
  status?: AppConnectionStatus;
}

/** 可更新的列；未出现的键保持原值（`null` 表示清空可空列）。 */
export interface AppConnectionPatch {
  connectorVer?: string | null;
  label?: string;
  accountSub?: string | null;
  serverUrl?: string | null;
  issuer?: string | null;
  scopes?: string[];
  tokenExpiresAt?: number | null;
  status?: AppConnectionStatus;
  lastUsedAt?: number | null;
}

interface ConnectionRow {
  id: string;
  connector_id: string;
  connector_ver: string | null;
  label: string;
  account_sub: string | null;
  server_url: string | null;
  issuer: string | null;
  scopes: string;
  token_expires_at: number | null;
  status: string;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

interface ClientRow {
  issuer_hash: string;
  issuer: string;
  source: string;
  redirect_uris: string;
  created_at: number;
  updated_at: number;
}

function splitScopes(value: string): string[] {
  return value.split(/\s+/).filter((entry) => entry.length > 0);
}

function toConnection(row: ConnectionRow): AppConnection {
  return {
    id: row.id,
    connectorId: row.connector_id,
    connectorVer: row.connector_ver,
    label: row.label,
    accountSub: row.account_sub,
    serverUrl: row.server_url,
    issuer: row.issuer,
    scopes: splitScopes(row.scopes),
    tokenExpiresAt: row.token_expires_at,
    status: row.status as AppConnectionStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
  };
}

function parseRedirectUris(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

export class AppConnectionStore {
  readonly #db: Database;
  readonly #clock: Clock;
  /**
   * 运行时 step-up 挑战要求、尚未授予的 scope（D73 P2 §6.1）。进程内：没有合适的列，且迁移
   * 本期冻结；连接回到 `connected`（授权完成）/ 断开 / 删除时清除。
   */
  readonly #pendingScopes = new Map<string, string[]>();
  /** 自定义 server 的 URL 换了源（origin）之后的清理接入点（令牌、客户端、审计在运行时一侧）。 */
  #originChanged: ((info: { connectionId: string; before: AppConnection }) => void) | undefined;

  constructor(deps: { db: Database; clock: Clock }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
  }

  /** 接入「自定义 server 换源」的清理（`createAppRuntime`）：清 Token Vault 里该连接的令牌等。 */
  onCustomOriginChanged(
    handler: (info: { connectionId: string; before: AppConnection }) => void,
  ): void {
    this.#originChanged = handler;
  }

  async create(input: NewAppConnection): Promise<AppConnection> {
    const id = input.id ?? newId('conn');
    const now = this.#clock.now();
    await this.#db
      .prepare(
        `insert into app_connections
           (id, connector_id, connector_ver, label, account_sub, server_url, issuer, scopes,
            token_expires_at, discovery_json, status, created_at, updated_at, last_used_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, null)`,
      )
      .run(
        id,
        input.connectorId,
        input.connectorVer ?? null,
        input.label,
        input.accountSub ?? null,
        input.serverUrl ?? null,
        input.issuer ?? null,
        (input.scopes ?? []).join(' '),
        input.tokenExpiresAt ?? null,
        input.status ?? 'not_connected',
        now,
        now,
      );
    return await this.getRequired(id);
  }

  /**
   * 自定义 server 的唯一连接行：不存在则以 `init.status`（缺省 `not_connected`）创建，存在则只同步
   * `serverUrl`（server 的 URL 被编辑后保持一致）与可选的标签，其余不动——**换源**例外：见下。
   */
  async ensureCustom(
    serverId: string,
    init: { label: string; serverUrl: string | null; status?: AppConnectionStatus },
  ): Promise<AppConnection> {
    const id = customConnectionId(serverId);
    const existing = await this.get(id);
    if (!existing) {
      return await this.create({
        id,
        connectorId: id,
        label: init.label,
        serverUrl: init.serverUrl,
        status: init.status ?? 'not_connected',
      });
    }
    if (existing.serverUrl !== init.serverUrl) {
      // 令牌的受众是旧 server 的源（RFC 8707 / 设计 §5.6）：URL 换了 origin，旧令牌绝不能再随
      // 请求发给新主机。`settings.update` 路径已在替换前断开（`reconcileServers`，含吊销）；这里是
      // 兜底——任何绕过它改 URL 的路径都会在这里把连接重置为 `not_connected`，并通知运行时清掉
      // Vault 里的令牌（不向旧授权服务器发吊销：那会带着新 URL 的上下文）。同源（仅路径 / 查询
      // 变化）保持原样。
      if (originOf(existing.serverUrl) !== originOf(init.serverUrl)) {
        if (existing.issuer !== null || existing.accountSub !== null) await this.disconnect(id);
        this.#originChanged?.({ connectionId: id, before: existing });
      }
      return await this.update(id, { serverUrl: init.serverUrl });
    }
    return existing;
  }

  async get(id: string): Promise<AppConnection | null> {
    const row = (await this.#db.prepare('select * from app_connections where id = ?').get(id)) as
      ConnectionRow | undefined;
    return row ? toConnection(row) : null;
  }

  async getRequired(id: string): Promise<AppConnection> {
    const found = await this.get(id);
    if (!found) {
      throw new AppError('APP_CONNECTION_NOT_FOUND', `Connection "${id}" not found`, {
        connectionId: id,
      });
    }
    return found;
  }

  /** 按 Connector（+ 账号）查找；`accountSub` 省略 = 该 Connector 的任意一行（按创建顺序）。 */
  async findByConnector(
    connectorId: string,
    accountSub?: string | null,
  ): Promise<AppConnection | null> {
    const row = (
      accountSub === undefined
        ? await this.#db
            .prepare('select * from app_connections where connector_id = ? order by created_at, id')
            .get(connectorId)
        : await this.#db
            .prepare(
              `select * from app_connections where connector_id = ? and ${sqlIs(this.#db.dialect, 'account_sub')} order by created_at, id`,
            )
            .get(connectorId, accountSub)
    ) as ConnectionRow | undefined;
    return row ? toConnection(row) : null;
  }

  /** 某目录条目（slug）下的全部连接（多账号），按创建顺序。 */
  async listByConnector(connectorId: string): Promise<AppConnection[]> {
    const rows = (await this.#db
      .prepare('select * from app_connections where connector_id = ? order by created_at, id')
      .all(connectorId)) as ConnectionRow[];
    return rows.map(toConnection);
  }

  /** 默认不含 `custom:` 行（`apps.connections.list` 的 `includeCustom`）。 */
  async list(options: { includeCustom?: boolean } = {}): Promise<AppConnection[]> {
    const rows = (
      options.includeCustom === true
        ? await this.#db.prepare('select * from app_connections order by created_at, id').all()
        : await this.#db
            .prepare(
              'select * from app_connections where substr(id, 1, ?) != ? order by created_at, id',
            )
            .all(CUSTOM_PREFIX.length, CUSTOM_PREFIX)
    ) as ConnectionRow[];
    return rows.map(toConnection);
  }

  setPendingScopes(id: string, scopes: readonly string[]): void {
    const unique = [...new Set(scopes.filter((scope) => scope.length > 0))];
    if (unique.length === 0) this.#pendingScopes.delete(id);
    else this.#pendingScopes.set(id, unique);
  }

  getPendingScopes(id: string): string[] {
    return [...(this.#pendingScopes.get(id) ?? [])];
  }

  async update(id: string, patch: AppConnectionPatch): Promise<AppConnection> {
    await this.getRequired(id);
    if (patch.status === 'connected') this.#pendingScopes.delete(id);
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null): void => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.connectorVer !== undefined) set('connector_ver', patch.connectorVer);
    if (patch.label !== undefined) set('label', patch.label);
    if (patch.accountSub !== undefined) set('account_sub', patch.accountSub);
    if (patch.serverUrl !== undefined) set('server_url', patch.serverUrl);
    if (patch.issuer !== undefined) set('issuer', patch.issuer);
    if (patch.scopes !== undefined) set('scopes', patch.scopes.join(' '));
    if (patch.tokenExpiresAt !== undefined) set('token_expires_at', patch.tokenExpiresAt);
    if (patch.status !== undefined) set('status', patch.status);
    if (patch.lastUsedAt !== undefined) set('last_used_at', patch.lastUsedAt);
    set('updated_at', this.#clock.now());
    await this.#db
      .prepare(`update app_connections set ${sets.join(', ')} where id = ?`)
      .run(...values, id);
    return await this.getRequired(id);
  }

  async setStatus(id: string, status: AppConnectionStatus): Promise<AppConnection> {
    return await this.update(id, { status });
  }

  /** 存量基线标记（P1 工具锁定，迁移 0025）：true = 首次拉取到的工具直接批准。 */
  async setBaselinePending(id: string, pending: boolean, db: Database = this.#db): Promise<void> {
    await db
      .prepare('update app_connections set baseline_pending = ? where id = ?')
      .run(pending ? 1 : 0, id);
  }

  async isBaselinePending(id: string): Promise<boolean> {
    const row = (await this.#db
      .prepare('select baseline_pending as pending from app_connections where id = ?')
      .get(id)) as { pending: number } | undefined;
    return row?.pending === 1;
  }

  /** 工具调用成功后记录最近使用时间。 */
  async touch(id: string): Promise<void> {
    const now = this.#clock.now();
    await this.#db
      .prepare('update app_connections set last_used_at = ?, updated_at = ? where id = ?')
      .run(now, now, id);
  }

  /** 删除一行（`mcp.removeServer` 用于 `custom:` 行；目录连接的最终删除）。 */
  async delete(id: string): Promise<boolean> {
    this.#pendingScopes.delete(id);
    return (await this.#db.prepare('delete from app_connections where id = ?').run(id)).changes > 0;
  }

  /**
   * 断开的行语义：`custom:` 行**不删除**——置 `not_connected` 并清掉与账号 / 令牌
   * 相关的元数据（issuer、scope、到期、发现缓存），保留 server URL 与标签；其余
   * 连接删除整行。令牌 secrets 由 `TokenVault.clearConnection` 清理。
   */
  async disconnect(id: string): Promise<'reset' | 'deleted' | 'missing'> {
    if ((await this.get(id)) === null) return 'missing';
    this.#pendingScopes.delete(id);
    if (!isCustomConnectionId(id)) {
      await this.delete(id);
      return 'deleted';
    }
    await this.#db
      .prepare(
        `update app_connections
            set status = 'not_connected', account_sub = null, issuer = null, scopes = '',
                token_expires_at = null, discovery_json = null, updated_at = ?
          where id = ?`,
      )
      .run(this.#clock.now(), id);
    return 'reset';
  }

  /** 引用某 issuer 的连接数（`clearIssuerClientIfUnused` 判定用）。 */
  async countByIssuer(issuer: string): Promise<number> {
    // 末尾斜杠不同的写法是同一个 issuer（与客户端表的键一致）。
    const base = issuer.trim().replace(/\/+$/, '');
    const row = (await this.#db
      .prepare('select count(*) as n from app_connections where issuer = ? or issuer = ?')
      .get(base, `${base}/`)) as { n: number };
    return row.n;
  }

  async getDiscovery(id: string): Promise<OAuthServerInfo | null> {
    const row = (await this.#db
      .prepare('select discovery_json from app_connections where id = ?')
      .get(id)) as { discovery_json: string | null } | undefined;
    if (!row?.discovery_json) return null;
    try {
      const parsed: unknown = JSON.parse(row.discovery_json);
      return typeof parsed === 'object' && parsed !== null ? (parsed as OAuthServerInfo) : null;
    } catch {
      return null;
    }
  }

  /** 写发现结果缓存；`issuer` 一并更新（发现元数据里的 issuer，否则授权服务器 URL）。 */
  async setDiscovery(id: string, info: OAuthServerInfo, issuer: string): Promise<void> {
    await this.getRequired(id);
    await this.#db
      .prepare(
        'update app_connections set discovery_json = ?, issuer = ?, updated_at = ? where id = ?',
      )
      .run(JSON.stringify(info), issuer, this.#clock.now(), id);
  }

  // --- oauth_clients ---------------------------------------------------------

  async getClientMeta(issuerHash: string): Promise<OAuthClientMeta | null> {
    const row = (await this.#db
      .prepare('select * from oauth_clients where issuer_hash = ?')
      .get(issuerHash)) as ClientRow | undefined;
    if (!row) return null;
    return {
      issuerHash: row.issuer_hash,
      issuer: row.issuer,
      source: row.source as OAuthClientSource,
      redirectUris: parseRedirectUris(row.redirect_uris),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** 全部已存客户端的元数据（BYO 客户端列表）。 */
  async listClientMetas(): Promise<OAuthClientMeta[]> {
    const rows = (await this.#db
      .prepare('select * from oauth_clients order by created_at, issuer_hash')
      .all()) as ClientRow[];
    return rows.map((row) => ({
      issuerHash: row.issuer_hash,
      issuer: row.issuer,
      source: row.source as OAuthClientSource,
      redirectUris: parseRedirectUris(row.redirect_uris),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async putClientMeta(meta: {
    issuerHash: string;
    issuer: string;
    source: OAuthClientSource;
    redirectUris: string[];
  }): Promise<void> {
    const now = this.#clock.now();
    await this.#db
      .prepare(
        `insert into oauth_clients (issuer_hash, issuer, source, redirect_uris, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?)
         on conflict(issuer_hash) do update set
           issuer = excluded.issuer, source = excluded.source,
           redirect_uris = excluded.redirect_uris, updated_at = excluded.updated_at`,
      )
      .run(meta.issuerHash, meta.issuer, meta.source, JSON.stringify(meta.redirectUris), now, now);
  }

  async deleteClientMeta(issuerHash: string): Promise<boolean> {
    return (
      (await this.#db.prepare('delete from oauth_clients where issuer_hash = ?').run(issuerHash))
        .changes > 0
    );
  }
}
