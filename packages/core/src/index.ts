export * from './infra/paths.js';
export * from './infra/clock.js';
export * from './infra/events.js';
export * from './infra/crypto.js';
export * from './infra/keystore.js';
export * from './infra/logger.js';
export * from './infra/db.js';
export * from './infra/migrate.js';
export * from './rpc/server.js';
export {
  withRpcConnection,
  currentRpcConnection,
  withConnectionScope,
} from './rpc/connection-scope.js';
export * from './process-entry.js';
export * from './create-core.js';
export * from './start.js';
// Async data-access contract (dual-database plan): types only, no driver is
// loaded. The SQLite adapter and the PostgreSQL adapter implement it later.
export type {
  Database,
  DatabaseProvider,
  RunResult,
  SqlDialect,
  Statement,
  TransactionMode,
  TransactionOptions,
} from './data/types.js';
// Full-text search contract (P3A): types only, so the PostgreSQL package can
// implement `SearchIndex` without loading core's runtime.
export type {
  DatabaseIndexFactory,
  MessageSearchRow,
  MemorySearchRow,
  ProfileSearchRow,
  SearchCapabilities,
  SearchHit,
  SearchIndex,
  SearchKind,
  SearchMode,
  SearchQuery,
  WikiSearchRow,
  WikiSearchScope,
} from './data/search.js';
// The SQLite adapter and provider behind that contract. `sqliteRaw` is the
// SQLite-only way back to the driver handle, for code not yet on the contract.
export {
  createSqliteDatabase,
  createSqliteProvider,
  isForeignKeyViolation,
  isUniqueViolation,
  sqliteRaw,
  type SqliteDatabaseOptions,
  type SqliteProviderOptions,
} from './data/index.js';
export type { RelayClientLike, RemoteHubDeps } from './remote/hub.js';
export {
  LOCAL_ONLY_METHODS,
  REMOTE_BLOCKED_DRAFT_EVENTS,
  REMOTE_BLOCKED_DRAFT_METHODS,
  remoteDraftBlockedError,
} from './remote/hub.js';
export {
  withClientIdentityBinding,
  type ClientIdentityBinding,
} from './collab/identity-binding.js';
export { sanitizeClientName } from './collab/client-name.js';
export type { RelayClientOptions } from './remote/relay-client.js';
export { withRemoteSource } from './remote/audit.js';
export { withCaller, currentCaller, type RpcCaller } from './rpc/caller.js';
export type { BotCardLine } from './tools/butler-tools.js';
export type {
  PrincipalDescription,
  PrincipalDirectory,
  ToolPolicyContext,
  ToolPolicy,
  HostToolsContext,
  HostToolsProvider,
  HostPromptSectionProvider,
  BotVisibilityHook,
  ExtraBotsProvider,
  RemoteDelegationPeer,
  RemoteTargetResolution,
  RemoteTargetQuery,
  RemoteDelegationSubmitInput,
  RemoteDelegationSubmitResult,
  RemoteDelegationCancelInput,
  RemoteDelegationOutcomeInput,
  RemoteMessageInput,
  RemoteMessageResult,
  RemoteDelegationSeam,
} from './principal/types.js';
export {
  createDesktopRemoteDelegationSeam,
  createTeamRemoteDelegationSeam,
  type DesktopRemoteDelegationSeamDeps,
  type TeamRemoteDelegationHooks,
  type TeamRemoteDelegationSeamDeps,
} from './principal/remote-delegation.js';
// C10 宿主贡献工具的宿主侧类型（团队层按它构造决议工具面）。
export type { ToolDefinition, ToolResult } from './agent/types.js';
// T9 只读缝（62.03 D137）：项目归属映射与账行形状（宿主分摊层用）。
export { projectScopeOf } from './domain/project-scope.js';
// Bot 可发现性判定：有效 profile（画像非空壳）即同等可发现 / 可协作。
export { hasValidBotProfile, isBotDiscoverable } from './domain/bot-readiness.js';
// C12 受众判定（62.05 §3，T10 memory-share 测试用）：单条目 × 会话受众的放行规则。
export { passesAudience, formatMemoryLine, RELEVANT_MEMORY_HEADER } from './memory/retrieve.js';
// M4 记忆桥接（Go pgvector 检索回退）：预算裁剪复用 core 的检索口径。
export { truncateToBudget } from './agent/tokens.js';
export type { UsageLedgerRow } from './domain/usage.js';
// M8 任务计数（team-server 按可见会话重算 doneCount）：run 状态口径的唯一来源。
export { ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES } from './domain/runs.js';
export { PrincipalOps, type PrincipalCardInput, type PrincipalCardPatch } from './principal/ops.js';
export { FrameCodec, RelayProtocolError } from './remote/codec.js';
export type { SessionKeys } from './remote/codec.js';
export type { SkillsService } from './skills/registry.js';
export type { PluginRegistry } from './plugins/registry.js';
export { PluginStore } from './plugins/store.js';
export { sanitizeSkillName } from './skills/parse.js';
export { PermissionDecisionService } from './decision/service.js';
export type { PermissionDecisionResult } from './decision/types.js';
export type { ScheduleService } from './schedule/service.js';
export type { TodoService } from './workbench/todo-service.js';
export type { MemoService } from './workbench/memo-service.js';
export type { WatchService, WatchFetcher } from './watch/service.js';
export { SchedulesStore } from './schedule/store.js';
export type { BrowserHostRpc, BrowserRpcClient } from './browser/facade.js';
export { createBrowserHostRpc } from './browser/facade.js';
export { BrowserTaskLeases, type BrowserTaskLeasePort } from './browser/leases.js';
