import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCore, type CoreHarness, type Keystore } from '@kepcup/core';
import type {
  BotVisibilityHook,
  DatabaseProvider,
  ExtraBotsProvider,
  HostPromptSectionProvider,
  HostToolsProvider,
  PrincipalDirectory,
  TimerScheduler,
  ToolPolicy,
} from '@kepcup/core';
import type { PermissionMode } from '@kepcup/shared';

export interface TestHome {
  home: string;
  cleanup(): Promise<void>;
}

/** Creates a temporary KEPCUP_HOME; remove in test teardown. */
export async function createTestHome(prefix = 'kepcup-test-'): Promise<TestHome> {
  const home = await mkdtemp(path.join(tmpdir(), prefix));
  return {
    home,
    async cleanup() {
      await rm(home, { recursive: true, force: true });
    },
  };
}

export type { CoreHarness };

export interface CreateTestCoreOptions {
  home?: string;
  appVersion?: string;
  /** Extra environment overrides (e.g. KEPCUP_MOCK_LLM_URL). */
  env?: NodeJS.ProcessEnv;
  /** Shared keystore for tests that restart the core on the same home. */
  keystore?: Keystore;
  /**
   * Database provider override (dual-database P2). The SQLite provider on
   * `home` is the default; pass `createPostgresProvider({ dsn, schemaPrefix })`
   * to run the same tests on PostgreSQL. The provider is owned by the caller,
   * while the core's `close()` closes whatever provider it was given.
   */
  database?: DatabaseProvider;
  /** P06 test hook: replaces the pinned catalog (never hits real servers). */
  envCatalog?: unknown;
  /** P06 test hooks: system-item action/detection overrides. */
  envManagerHooks?: unknown;
  /** P07 test hook: replaces the configured embedder (deterministic vectors). */
  memoryEmbedder?: unknown;
  /** P10: controllable clock (paired with a TestClock timer scheduler). */
  clock?: unknown;
  /** P10: virtual timer arming driven by the controllable clock. */
  timers?: TimerScheduler;
  /**
   * 任务失败自动重试的退避档位（CoreServicesOptions.taskAutoRetryDelaysMs）。
   * 测试默认 `[]`（关闭）：既有失败路径用例按「第一次失败即结算」断言，不受
   * 重试影响；需要验证重试策略的用例显式传 `TASK_AUTO_RETRY_DELAYS_MS`。
   */
  taskAutoRetryDelaysMs?: readonly number[];
  /** P11 test hook: fake browser host (pages/cookies/downloads assertions). */
  browserRpc?: unknown;
  /** P12 test hook: replaces the enhanced-level backend (Lima/Podman stub). */
  enhancedSandbox?: unknown;
  /** P12 test hook: fake distro-internal toolchain installer (Windows flows). */
  distroInstaller?: unknown;
  /** P12 test hook: platform override for the environment manager. */
  platform?: string;
  /** P13 修复轮 test hook (BR-P13-006): diagnostics disk-walk entry budget. */
  diskUsageBudget?: number;
  /** D72 test hooks: extra catalog entries / launch targets / in-process agents. */
  agentCatalog?: unknown[];
  agentLaunch?: (entry: { id: string }) => {
    command: string;
    args: string[];
    env: Record<string, string>;
  } | null;
  agentSpawn?: unknown;
  /** D73 test hook: replaces the main process's `shell.openExternal` (drive `simulateBrowser`). */
  shellRpc?: unknown;
  /** D87 P3b: fake widget preview host (`widgetPreview.run`). */
  widgetPreviewRpc?: unknown;
  /** D105 test hook: fake computer-use host (binds core's deferred computerRpc). */
  computerRpc?: unknown;
  /** D73 test hooks for the OAuth engine (see CoreServicesOptions.oauth*). */
  oauthLoopbackAllowlist?: string[];
  oauthCimdUrl?: string;
  oauthCallbackPorts?: number[];
  oauthFlowTimeoutMs?: number;
  /** D73 P2 test hook: pre-registered OAuth client table (replaces oauth-clients.json). */
  oauthPreregisteredClients?: Record<
    string,
    { issuer: string; clientId: string; clientSecret?: string }
  >;
  /**
   * D73 P1 test hook: tools seen for the first time are approved straight away (default
   * `true` in the harness, so fixtures that add an MCP server via `settings.update` keep
   * working); definition *changes* still lock. Pass `false` to exercise the real
   * "new tools are locked until approved" behaviour.
   */
  toolLockTrustFirstList?: boolean;
  /**
   * D73 P1 test hook: the connector catalog (a core `ConnectorCatalog` built from fake entries with
   * `source` / `approvedGates`). Test-hook builds default to an EMPTY catalog.
   */
  connectorCatalog?: unknown;
  /**
   * D73 P2 test hook: managed runtimes for MCPB bundles (e.g. `{ node: { command: process.execPath } }`).
   * `null` forces the runtime missing (skips the system PATH fallback).
   */
  mcpbRuntimes?: Partial<
    Record<'node' | 'python' | 'uv', { command: string; version?: string } | null>
  >;
  /**
   * D73 P3 §7.1 test hook (see CoreServicesOptions.directorySync): signed-directory public keys,
   * the loopback base URL of a fake directory, and the timer cadence.
   */
  directorySync?: {
    keys?: Array<{
      keyId: string;
      publicKey: string;
      validFrom: number;
      validUntil?: number;
      revoked?: boolean;
    }>;
    baseUrl?: string;
    intervalMs?: number;
    initialDelayMs?: number;
  };
  /**
   * D104 P1-1 test hook (see CoreServicesOptions.pluginMarketplace): marketplace public keys,
   * the index base URL, in-memory fetches for the index and package channels, and the timer
   * cadence.
   */
  /**
   * D104 P1-2 test hook (see CoreServicesOptions.projectorWrap): wrap plugin projectors
   * so integration tests can inject update failures (rollback coverage).
   */
  projectorWrap?: unknown;
  /**
   * D152 SSH 运维装配开关（见 CoreServicesOptions.sshOps）。缺省不传 = fail closed；
   * 需要主机实例 / `ssh.hosts.list` 的用例显式传 true。
   */
  sshOps?: boolean;
  pluginMarketplace?: {
    keys?: Array<{
      keyId: string;
      publicKey: string;
      validFrom: number;
      validUntil?: number;
      revoked?: boolean;
    }>;
    baseUrl?: string;
    fetch?: unknown;
    downloadFetch?: unknown;
    intervalMs?: number;
    initialDelayMs?: number;
  };
  /**
   * D138 principal seams (62.11; see CoreServicesOptions.principals and
   * siblings). All optional — omitting every one keeps single-user behaviour.
   */
  principals?: PrincipalDirectory;
  toolPolicy?: ToolPolicy;
  hostTools?: HostToolsProvider;
  /** T9（C10 提示词侧）：宿主 `<host_rules>` 段提供者（缺省 = 不注入）。 */
  hostPromptSection?: HostPromptSectionProvider;
  /** Bot 可见性钩子（见 CoreServicesOptions.botVisibility）。 */
  botVisibility?: BotVisibilityHook;
  /** 额外 Bot 来源（见 CoreServicesOptions.extraBots）。 */
  extraBots?: ExtraBotsProvider;
  workdirRoots?: string[];
  permissionCeiling?: PermissionMode;
}

/**
 * Starts the core in-process with the memory keystore and a temporary home.
 * Defaults follow docs/dev/05-testing.md ("Test fixtures").
 */
export async function createTestCore(options: CreateTestCoreOptions = {}): Promise<CoreHarness> {
  // D104 P0b: builtin plugins resolve the repo's real shipped resources by walking up —
  // that would leak marketplace/preset/catalog content into every test. Default to an
  // EMPTY builtin dir inside the test home unless the caller injects one explicitly.
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', KEPCUP_KEYSTORE: 'memory', ...options.env };
  if (env.KEPCUP_BUILTIN_PLUGINS === undefined && options.home !== undefined) {
    const empty = path.join(options.home, '.empty-builtin-plugins');
    mkdirSync(empty, { recursive: true });
    env.KEPCUP_BUILTIN_PLUGINS = empty;
  }
  return createCore({
    home: options.home,
    appVersion: options.appVersion ?? '0.0.0-test',
    env,
    ...(options.keystore ? { keystore: options.keystore } : {}),
    ...(options.database !== undefined ? { database: options.database } : {}),
    ...(options.envCatalog !== undefined ? { envCatalog: options.envCatalog as never } : {}),
    ...(options.envManagerHooks !== undefined
      ? { envManagerHooks: options.envManagerHooks as never }
      : {}),
    ...(options.memoryEmbedder !== undefined
      ? { memoryEmbedder: options.memoryEmbedder as never }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock as never } : {}),
    ...(options.timers !== undefined ? { timers: options.timers } : {}),
    ...(options.browserRpc !== undefined ? { browserRpc: options.browserRpc as never } : {}),
    ...(options.enhancedSandbox !== undefined
      ? { enhancedSandbox: options.enhancedSandbox as never }
      : {}),
    ...(options.distroInstaller !== undefined
      ? { distroInstaller: options.distroInstaller as never }
      : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.diskUsageBudget !== undefined ? { diskUsageBudget: options.diskUsageBudget } : {}),
    ...(options.agentCatalog !== undefined ? { agentCatalog: options.agentCatalog as never } : {}),
    ...(options.agentLaunch !== undefined ? { agentLaunch: options.agentLaunch } : {}),
    ...(options.agentSpawn !== undefined ? { agentSpawn: options.agentSpawn as never } : {}),
    ...(options.shellRpc !== undefined ? { shellRpc: options.shellRpc as never } : {}),
    ...(options.widgetPreviewRpc !== undefined
      ? { widgetPreviewRpc: options.widgetPreviewRpc as never }
      : {}),
    ...(options.computerRpc !== undefined ? { computerRpc: options.computerRpc as never } : {}),
    ...(options.oauthLoopbackAllowlist !== undefined
      ? { oauthLoopbackAllowlist: options.oauthLoopbackAllowlist }
      : {}),
    ...(options.oauthCimdUrl !== undefined ? { oauthCimdUrl: options.oauthCimdUrl } : {}),
    ...(options.oauthCallbackPorts !== undefined
      ? { oauthCallbackPorts: options.oauthCallbackPorts }
      : {}),
    ...(options.oauthFlowTimeoutMs !== undefined
      ? { oauthFlowTimeoutMs: options.oauthFlowTimeoutMs }
      : {}),
    ...(options.oauthPreregisteredClients !== undefined
      ? { oauthPreregisteredClients: options.oauthPreregisteredClients }
      : {}),
    ...(options.connectorCatalog !== undefined
      ? { connectorCatalog: options.connectorCatalog as never }
      : {}),
    ...(options.mcpbRuntimes !== undefined ? { mcpbRuntimes: options.mcpbRuntimes } : {}),
    ...(options.directorySync !== undefined ? { directorySync: options.directorySync } : {}),
    ...(options.pluginMarketplace !== undefined
      ? { pluginMarketplace: options.pluginMarketplace as never }
      : {}),
    ...(options.projectorWrap !== undefined
      ? { projectorWrap: options.projectorWrap as never }
      : {}),
    ...(options.principals !== undefined ? { principals: options.principals } : {}),
    ...(options.toolPolicy !== undefined ? { toolPolicy: options.toolPolicy } : {}),
    ...(options.hostTools !== undefined ? { hostTools: options.hostTools } : {}),
    ...(options.hostPromptSection !== undefined
      ? { hostPromptSection: options.hostPromptSection }
      : {}),
    ...(options.botVisibility !== undefined ? { botVisibility: options.botVisibility } : {}),
    ...(options.extraBots !== undefined ? { extraBots: options.extraBots } : {}),
    ...(options.workdirRoots !== undefined ? { workdirRoots: options.workdirRoots } : {}),
    ...(options.permissionCeiling !== undefined
      ? { permissionCeiling: options.permissionCeiling }
      : {}),
    ...(options.sshOps !== undefined ? { sshOps: options.sshOps } : {}),
    toolLockTrustFirstList: options.toolLockTrustFirstList ?? true,
    // 任务失败自动重试：测试宿主默认关闭（见 CreateTestCoreOptions 注释）。
    taskAutoRetryDelaysMs: options.taskAutoRetryDelaysMs ?? [],
  });
}
