import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { rmSync } from './infra/fs-rm.js';
import { Buffer } from 'node:buffer';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  AGENT_CATALOG,
  AppError,
  MAIL_POLL_MIN_SEC,
  PLUGIN_INDEX_BASE_URL,
  PLUGIN_INDEX_MAX_BYTES,
  SETTING_CARD_RESOLVED_EVENT,
  TASK_SETTLE_SWEEP_MS,
  findAgentEntry,
  connectorMetaOf,
  systemInfoOutputSchema,
  systemPingOutputSchema,
  systemShutdownOutputSchema,
  remoteStatusOutputSchema,
  remoteCreatePairingOutputSchema,
  remoteConfigSetInputSchema,
  remoteConfigSetOutputSchema,
  updateActiveRunsOutputSchema,
  updateCancelActiveInputSchema,
  okOutputSchema,
  teamDelegationInboundCancelInputSchema,
  teamDelegationInboundInputSchema,
  teamDelegationInboundOutputSchema,
  teamDelegationLocalBotsOutputSchema,
  teamDelegationPendingInputSchema,
  teamDelegationPendingOutputSchema,
  teamDelegationUpdateInputSchema,
  teamMessageInboundInputSchema,
  teamMessageInboundOutputSchema,
  LOCAL_BOTS_FIELD_MAX_CHARS,
  STORAGE_MAINTENANCE_SWEEP_INTERVAL_MS,
  LOCAL_BOTS_REPORT_MAX_BOTS,
  browserControlReturnedInputSchema,
  browserControlReturnedOutputSchema,
  updateCancelActiveOutputSchema,
  diagnosticsOutputSchema,
  chatModelOptions,
  shareConsumeInputSchema,
  shareConsumeOutputSchema,
  shareTargetsSchema,
  indexPublicKeySchema,
  type AgentCatalogEntry,
  type AppNoticePayload,
  type Bot,
  type CoreStatus,
  type PermissionMode,
  type ProviderModel,
  type ShareConsumeInput,
  type ShareConsumeOutput,
  type ShareTargets,
} from '@kepcup/shared';
import type {
  IndexPublicKey,
  DiagnosticsDatabaseRow,
  DiagnosticsToolRow,
  PreregisteredClientTable,
} from '@kepcup/shared';
import { PrincipalOps } from './principal/ops.js';
import type {
  BotVisibilityHook,
  ExtraBotsProvider,
  HostPromptSectionProvider,
  HostToolsProvider,
  PrincipalDirectory,
  RemoteDelegationSeam,
  ToolPolicy,
} from './principal/types.js';
import { createDesktopRemoteDelegationSeam } from './principal/remote-delegation.js';
import { readdirSync } from 'node:fs';
import { directoryUsage, fileSizeOrNull } from './infra/disk-usage.js';
import {
  agentStateDir,
  ensureAgentProcessCwd,
  resolveBundledBinDir,
  resolvePaths,
  canonicalPath,
  type AppPaths,
} from './infra/paths.js';
import path from 'node:path';
import { createLogger, type CoreLogger } from './infra/logger.js';
import { selectKeystore, type Keystore } from './infra/keystore.js';
import { deriveKey, generateMasterKey, KEY_INFO, MASTER_KEY_BYTES } from './infra/crypto.js';
import { migrationTargetVersion } from './infra/migrate.js';
import { migrateEmbeddedMediaAtStartup } from './infra/media-migration.js';
import { migrateBotDirectConversationsAtStartup } from './domain/bot-direct-migration.js';
import { RunRequestPayloadStore } from './infra/run-payload-store.js';
import { restoreDatabaseBackup } from './infra/backup.js';
import { createSqliteProvider, type Database, type DatabaseProvider } from './data/index.js';
import './infra/test-hooks.js';
import { realTimerScheduler, systemClock, type Clock, type TimerScheduler } from './infra/clock.js';
import { createEventBus, type EventBus } from './infra/events.js';
import { withDirectConversationBots } from './infra/conversation-events.js';
import type { DirectoryFetch } from './plugins/marketplace-sync.js';
import type { RpcMethodSpec, RpcServerHandle } from './rpc/server.js';
import { SettingsService } from './domain/settings.js';
import { SecretsService } from './domain/secrets.js';
import { BotsService } from './domain/bots.js';
import { isBotDiscoverable } from './domain/bot-readiness.js';
import { BotAvatarService } from './domain/avatars.js';
import { UserProfileAvatarService } from './domain/user-profile.js';
import { BotTemplateService } from './domain/bot-templates.js';
import { ConversationsService } from './domain/conversations.js';
import { MessagesService } from './domain/messages.js';
// AI 内容举报（todo/ai-content-reporting.md §6.2 / §6.6）：本机 outbox 队列与消息 reaction。
import { ReportService } from './domain/reports.js';
import { ReactionsService } from './domain/reactions.js';
import { StickiesService } from './domain/stickies.js';
import { SidebarService } from './domain/sidebar.js';
import { AttachmentsService } from './domain/attachments.js';
import { JobsService } from './domain/jobs.js';
import { RunsService } from './domain/runs.js';
import { UsageService } from './domain/usage.js';
import { LifecycleService } from './domain/lifecycle.js';
import { ProjectsService } from './domain/projects.js';
import { DelegationsService } from './domain/delegations.js';
import { RemoteDelegationsService } from './domain/remote-delegations.js';
import { ProvidersService } from './domain/providers.js';
import { AuditService } from './domain/audit.js';
import { StorageMaintenanceService } from './domain/storage-maintenance.js';
import { BotHomeService } from './domain/bot-home.js';
import { GrantsService } from './permissions/grants.js';
import { PermissionRevocations } from './permissions/revocations.js';
import { BrowserProfilesService } from './browser/profiles.js';
import { BrowserTaskLeases } from './browser/leases.js';
import { ApprovalsService } from './permissions/approvals.js';
import { AllowlistService } from './permissions/allowlist.js';
import { PermissionModeService } from './permissions/mode.js';
import { PermissionModeStore } from './permissions/mode-store.js';
import {
  createDelegatorPermissionResolver,
  createPermissionScopeResolver,
} from './permissions/scope.js';
import { DECISION_LOG_FILE_NAME, DecisionLog } from './decision/log.js';
import { PermissionDecisionService } from './decision/service.js';
import { CheckpointService } from './workdir/checkpoints.js';
import { WorkdirRuntime } from './workdir/service.js';
import { writeDomainKeysConflict } from './workdir/domains.js';
import { TaskClaimRegistry } from './workdir/claims.js';
import { WorktreeService } from './workdir/worktree.js';
import { isInsidePath } from './sandbox/sensitive-paths.js';
import { WorkdirsService } from './domain/workdirs.js';
import {
  createSandboxBackend,
  createEnhancedSandboxBackend,
  type SandboxBackend,
} from './sandbox/index.js';
import { WslSandboxBackend } from './sandbox/backend-wsl.js';
import type { MountRegistration } from './sandbox/wsl/mounts.js';
import {
  WslSetup,
  createWslRunner,
  resolveRootfsTarPath,
  type WslRunner,
} from './sandbox/wsl/setup.js';
import { spawnCliRunner } from './sandbox/backend-container.js';
import { ensurePodmanSandboxImage } from './sandbox/podman-image.js';
import { LimaSetup } from './sandbox/lima/setup.js';
import { createLimaRunner } from './sandbox/lima/runner.js';
import { createWslFixtureRunner, wslFixtureScenarioFromEnv } from './sandbox/wsl/fixture-runner.js';
import { WSL_DISTRO_NAME } from './sandbox/wsl/constants.js';
import { type DistroToolchainInstaller } from './env/distro.js';
import { shQuote } from './infra/shell.js';
import { ToolGateway } from './gateway/index.js';
import { PiEngine } from './agent/pi-engine.js';
import { ToolEffectsStore } from './agent/effects/store.js';
import { createEffectRecorder } from './agent/effects/recorder.js';
import { modelRetryPolicyFromEnv } from './agent/model-retry.js';
import { ModelRateLimitNotifier } from './agent/model-rate-limit-notice.js';
import { ExternalAgentEngine } from './agent/external/engine.js';
import { LlmRouter } from './agent/llm-router.js';
import { AgentPermissionBridge } from './agent/external/permission-bridge.js';
import { HostMcpBridge } from './agent/external/mcp-bridge.js';
import { AgentHost, withUserPath, type AgentSpawner } from './agent/external/host.js';
import { assertAgentSelectable, effectiveAgentCatalog } from './agent/external/catalog.js';
import { agentConcurrency } from './agent/external/providers/index.js';
import { AgentInstaller, nodeRuntimeFromBinDir } from './agent/external/installer.js';
import { AgentsService } from './domain/agents.js';
import type { LaunchTarget } from './agent/external/types.js';
import { Scheduler } from './scheduler/scheduler.js';
import { SlotYieldingLeaseService } from './scheduler/slot-yielding-lease.js';
import { Orchestrator } from './dispatch/orchestrator.js';
import { ShareIntakeService } from './share/service.js';
import { episodeLimitsFromEnv } from './dispatch/episodes.js';
import { JobsRunner } from './dispatch/jobs-runner.js';
import { EnvManager } from './env/manager.js';
import { ENV_CATALOG, loadCatalogOverride } from './env/catalog.js';
import type { CatalogEntry } from './env/catalog.js';
import { MemoryService } from './memory/service.js';
import { MediaService } from './media/service.js';
import { SearchService } from './search/service.js';
import { McpService, serverForBot } from './mcp/service.js';
import { createManifestHeaderNormalizer } from './mcp/header-scheme.js';
import { decideMcpTool, type McpToolDecision } from './mcp/policy.js';
import type { Embedder } from './memory/embedder.js';
import { SkillImporter } from './skills/library.js';
import { SkillsService } from './skills/registry.js';
import { LocalSkillsService } from './skills/local.js';
import { WikiService } from './wiki/service.js';
import { WikiIndexManager } from './wiki/index-manager.js';
import { ScheduleService } from './schedule/service.js';
import { MemoService } from './workbench/memo-service.js';
import { ChecklistService, createChecklistWorkbenchLink } from './workbench/checklist-service.js';
import { ChecklistStore } from './workbench/checklist-store.js';
import { OkrService } from './okr/okr-service.js';
import { OkrStore } from './okr/okr-store.js';
import { OkrIdleMonitor } from './okr/okr-idle-monitor.js';
import { TodoService } from './workbench/todo-service.js';
import { BoardService } from './board/board-service.js';
import { BoardStore } from './board/board-store.js';
import { buildWorkbenchSection, describeTime } from './workbench/context.js';
import { WatchService } from './watch/service.js';
import { TriggerService } from './trigger/service.js';
import { MailService, visibleMailAccounts } from './mail/service.js';
import { ImService } from './im/service.js';
import { ImForwarder } from './im/forwarder.js';
import { createImRoutingAdapter } from './im/routing-adapter.js';
import { ChannelRoutingService } from './routing/service.js';
import { HandoverHost } from './dispatch/handover.js';
import type { GroupLeaderLifecycle } from './dispatch/group-leader.js';
import { SettingsCatalogHost } from './settings/host.js';
import { applyBotProfileUpdate, createPermissionEffects } from './settings/bot-profile-update.js';
import { SettingsWriteLock } from './settings/write-lock.js';
import { HandoverRegistry } from './handover/registry.js';
import { HandoverStore } from './handover/store.js';
import { ModelAdapter, type HandoverAgentPolicy } from './handover/adapters/model.js';
import { AppAdapter } from './handover/adapters/app.js';
import { McpAdapter } from './handover/adapters/mcp.js';
import { MailAdapter } from './handover/adapters/mail.js';
import { SshAdapter } from './handover/adapters/ssh.js';
import { ScheduleAdapter } from './handover/adapters/schedule.js';
import { TriggerAdapter } from './handover/adapters/trigger.js';
import { WatchAdapter } from './handover/adapters/watch.js';
import { SkillAdapter } from './handover/adapters/skill.js';
import { MemoryAdapter, type HandoverMemoryPort } from './handover/adapters/memory.js';
import { WikiAdapter } from './handover/adapters/wiki.js';
import { WidgetAdapter } from './handover/adapters/widget.js';
import { WorkflowAdapter, workflowHandoverPort } from './handover/adapters/workflow.js';
import type { HandoverBotWriter } from './handover/adapters/common.js';
import type { HandoverToolFacade } from './tools/handover-tools.js';
import type {
  OrchestratorTodoFacade,
  OrchestratorTriggerFacade,
  OrchestratorWatchFacade,
} from './dispatch/orchestrator.js';
import type { ScheduleToolFacade } from './tools/schedule-tools.js';
import type { WorkbenchToolFacade } from './tools/workbench-tools.js';
import type { ChecklistToolFacade } from './tools/checklist-tools.js';
import type { OkrToolFacade } from './tools/okr-tools.js';
import {
  createBrowserHostRpc,
  type BrowserHostRpc,
  type DeferredBrowserHostRpc,
} from './browser/facade.js';
import {
  createComputerHostRpc,
  type ComputerHostRpc,
  type DeferredComputerHostRpc,
} from './computer/facade.js';
import {
  createPowerHostRpc,
  type DeferredPowerHostRpc,
  type PowerHostRpc,
} from './power/facade.js';
import {
  createTeamDirectoryHostRpc,
  type DeferredTeamDirectoryHostRpc,
  type TeamDirectoryHostRpc,
} from './team-directory/facade.js';
import { createAppServices, type AppServices } from './apps/index.js';
import { createAppRuntime, type AppRuntime } from './apps/runtime.js';
import { McpbInstaller, envManagerRuntimeResolver } from './apps/mcpb/index.js';
import { useGuardedMcpFetch } from './apps/http-fetch-policy.js';
import type { ConnectorsProjector } from './plugins/projectors/connectors.js';
import { createPluginProjectors, type PluginProjector } from './plugins/projectors/index.js';
import { BuiltinPlugins } from './plugins/builtin.js';
import { PluginPackager } from './plugins/package.js';
import { PluginRegistry } from './plugins/registry.js';
import { effectivePluginIds } from './plugins/effective.js';
import { PluginInstallRequests } from './plugins/install-requests.js';
import {
  PluginInstanceService,
  PluginInstanceStore,
  pluginInstanceSecretName,
} from './plugins/instances.js';
import { PluginBotNotice, type PluginActivationEntry } from './plugins/bot-notice.js';
import { createMailMaterializer, reconcileMailInstanceRows } from './plugins/materializers/mail.js';
import { createCapabilityModelMaterializer } from './plugins/materializers/capability-model.js';
import { createMediaEntrySource } from './plugins/media-entry-source.js';
import { PluginHost } from './plugins/runtime/host.js';
import { CapabilityBridge } from './plugins/runtime/bridge.js';
import { PluginStorageStore } from './plugins/runtime/storage.js';
import { createMcpMaterializer, reconcileMcpInstanceRows } from './plugins/materializers/mcp.js';
import { createImMaterializer, reconcileImInstanceRows } from './plugins/materializers/im.js';
import {
  createDisabledSshMaterializer,
  createSshMaterializer,
} from './plugins/materializers/ssh.js';
import { SshHostsService } from './domain/ssh-hosts.js';
import { SshBroker } from './ssh/broker.js';
import { SshExecService } from './ssh/exec-service.js';
import { isSshFenceActive, SSH_OPS_PLUGIN_ID } from './ssh/fence.js';
import { SshSftpService } from './ssh/sftp-service.js';
import { SshHostGrants } from './ssh/grants.js';
import { SshKnownHostsService } from './ssh/known-hosts.js';
import { sshRoutineGate } from './ssh/routine-gate.js';
import { PluginStore } from './plugins/store.js';
import { AppToolGrants } from './apps/grants.js';
import { GitRemoteGrants } from './permissions/git-remote-grants.js';
import { TaintService } from './apps/taint.js';
import { McpAppUiService } from './apps/ui/service.js';
import { bindAppsUiMethods } from './rpc/apps-ui-bindings.js';
import { WidgetService } from './widgets/service.js';
import { MicroAppAiGateway } from './micro-apps/ai-gateway.js';
import { MicroAppStore } from './micro-apps/store.js';
import { WidgetQueryRunner } from './widgets/query-runner.js';
import { WidgetCraftService } from './widgets/craft/service.js';
import {
  createWidgetPreviewRpc,
  createWidgetPreviewRunner,
  type DeferredWidgetPreviewRpc,
  type WidgetPreviewHostRpc,
} from './widgets/preview.js';
import { bindWidgetsUiMethods } from './rpc/widgets-ui-bindings.js';
import { WorkflowService } from './workflows/service.js';
import { bindFilesPreviewMethods } from './rpc/files-preview-bindings.js';
import { ConnectorCatalog } from './apps/catalog.js';
import { createGuardedMcpFetch, LocalConnectors } from './apps/local-connectors.js';
import { createSafeFetch, loopbackHostOf } from './apps/auth/safe-fetch.js';
import { MarketplaceService } from './plugins/marketplace-service.js';
import { PluginSubmissionDrafts } from './plugins/submission-drafts.js';
import { precheckPluginSubmission } from './plugins/submission-precheck.js';
import { ConnectedApps, isExposableStatus } from './apps/exposure.js';
import { AppConnectionsService, createBotAppGrantWriter } from './apps/connections.js';
import { AppSkillsOffers } from './apps/skills-offer.js';
import { ToolLockService } from './apps/tool-lock.js';
import {
  createShellHostRpc,
  type DeferredShellHostRpc,
  type ShellHostRpc,
} from './apps/shell-facade.js';
import { bindAppMethods } from './rpc/bindings.js';
import { RemoteHub } from './remote/hub.js';
import { PresenceService } from './collab/presence.js';
import { DraftService } from './collab/drafts.js';
import type { CoreEventsMap } from './start-types.js';

/** Test hooks for the environment manager's system-item guidance (P06). */
export interface EnvManagerHooks {
  /** Records/replaces the macOS `xcode-select --install` action. */
  runSystemAction?: (entry: CatalogEntry) => Promise<void>;
  /** PATH used for kind='system' detection (fixture directory in tests). */
  systemDetectionPath?: string;
}

/**
 * P12 production adapter: distro-internal toolchain installs over WslSetup
 * (Windows hosts only — wired conditionally in createCoreServices).
 * Stages the linux artifact with the normal installer (checksum verified on
 * the host), pipes a tar of the staged directory into the distro as root,
 * and runs the verify command inside the distro.
 */
function createDistroToolchainInstaller(setup: WslSetup): DistroToolchainInstaller {
  const runner = createWslRunner();
  const distroArgs = (extra: string[]): string[] => [
    '-d',
    WSL_DISTRO_NAME,
    '-u',
    'root',
    '--',
    ...extra,
  ];
  return {
    async available() {
      const report = await setup.status();
      return report.state.install.kind === 'ok' && report.state.distro.kind === 'registered';
    },
    async extractDir(hostDir: string, distroDir: string) {
      const staging = `${hostDir}.distro.tar`;
      await new Promise<void>((resolve, reject) => {
        const pack = spawn('tar', ['-C', hostDir, '-cf', staging, '.'], {
          stdio: 'ignore',
          shell: false,
        });
        pack.on('error', reject);
        pack.on('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`tar 打包失败（退出码 ${code}）`)),
        );
      });
      try {
        const script = `mkdir -p ${shQuote(distroDir)} && tar -C ${shQuote(distroDir)} -xf -`;
        const result = await runner.run(distroArgs(['bash', '-c', script]), {
          stdinFile: staging,
          timeoutMs: 15 * 60_000,
        });
        if (result.exitCode !== 0) {
          throw new Error(
            `解压进发行版失败：${result.stderr.toString('utf8').trim() || `退出码 ${result.exitCode}`}`,
          );
        }
      } finally {
        rmSync(staging, { force: true });
      }
    },
    async installPythonViaUv(input: { pythonVersion: string; distroDir: string }) {
      // uv ships in the rootfs (/opt/kepcup/bin/uv); UV_PYTHON_INSTALL_DIR keeps
      // the install inside the distro toolchains root (P06 mechanism parity).
      const script =
        `export UV_PYTHON_INSTALL_DIR=${shQuote(input.distroDir)} UV_CACHE_DIR=/home/kepcup/cache/uv; ` +
        `/opt/kepcup/bin/uv python install ${shQuote(input.pythonVersion)} && ` +
        `/opt/kepcup/bin/uv python find ${shQuote(input.pythonVersion)}`;
      const result = await runner.run(distroArgs(['bash', '-c', script]), {
        timeoutMs: 30 * 60_000,
      });
      if (result.exitCode !== 0) {
        throw new Error(
          `发行版内 uv python install 失败：${result.stderr.toString('utf8').trim() || `退出码 ${result.exitCode}`}`,
        );
      }
      const printed = result.stdout.toString('utf8').trim().split('\n').pop()?.trim() ?? '';
      if (printed.length === 0 || !printed.startsWith('/')) {
        throw new Error('发行版内 uv python find 未返回安装目录');
      }
      return printed;
    },
    async verify(input: {
      command: string;
      expect: string;
      binName: string;
      binDir: string;
      targetDir: string;
    }) {
      // Same {bin}/{dir} substitution semantics as the host verifyInstall.
      const bin = `${input.binDir}/${input.binName}`;
      const resolved = input.command
        .replaceAll('{bin}', shQuote(bin))
        .replaceAll('{dir}', shQuote(input.targetDir));
      const script = `export PATH=${shQuote(`${input.binDir}:/opt/kepcup/bin:/usr/local/bin:/usr/bin:/bin`)}; ${resolved}`;
      const result = await runner.run(
        ['-d', WSL_DISTRO_NAME, '-u', 'root', '--', 'bash', '-c', script],
        {
          timeoutMs: 120_000,
        },
      );
      const stdout = result.stdout.toString('utf8');
      if (result.exitCode !== 0 || !stdout.includes(input.expect)) {
        throw new Error(
          `发行版内验证未通过（期望输出包含 "${input.expect}"）：${stdout.trim() || `退出码 ${result.exitCode}`}`,
        );
      }
    },
    async removeDir(distroDir: string) {
      const result = await runner.run(distroArgs(['bash', '-c', `rm -rf ${shQuote(distroDir)}`]), {
        timeoutMs: 60_000,
      });
      if (result.exitCode !== 0) {
        throw new Error(`发行版内目录删除失败（退出码 ${result.exitCode}）`);
      }
    },
  };
}

export interface CoreServicesOptions {
  /** Overrides KEPCUP_HOME. */
  home?: string | undefined;
  env?: NodeJS.ProcessEnv;
  appVersion?: string | undefined;
  dev?: boolean;
  clock?: Clock;
  /**
   * 任务失败自动重试的退避档位（缺省 = 生产档位 TASK_AUTO_RETRY_DELAYS_MS）；
   * 传空数组关闭（测试宿主默认关闭，避免失败路径用例受重试影响）。
   */
  taskAutoRetryDelaysMs?: readonly number[];
  /** Injectable timer arming (P10 schedule timer; tests drive it virtually). */
  timers?: TimerScheduler;
  /** Overrides keystore selection (tests inject a shared memory instance). */
  keystore?: Keystore;
  /** P06 test hook: replaces the pinned catalog (local file server, no real downloads). */
  envCatalog?: typeof ENV_CATALOG;
  /** P06 test hooks: system-item action/detection overrides. */
  envManagerHooks?: EnvManagerHooks;
  /**
   * P12 test hook: replaces the enhanced-level backend (macOS Lima / Linux
   * Podman). The default probes the real CLIs; tests inject a stub.
   */
  enhancedSandbox?: SandboxBackend | undefined;
  /**
   * P12 test hook: the distro-internal toolchain installer (Windows hosts).
   * The default talks to WslSetup; tests inject a fake.
   */
  distroInstaller?: DistroToolchainInstaller | undefined;
  /**
   * P12 test hook: platform override for the environment manager (drives the
   * wslDistro install branch on a non-Windows dev machine).
   */
  platform?: string | undefined;
  /**
   * P12-B test hook: replaces the WSL runner behind the sandbox backend and
   * the setup wizard (e2e drives the state machine on non-Windows machines).
   * The default is the production wsl.exe runner; only the launcher-set
   * KEPCUP_WSL_TEST_FIXTURE env activates the fixture instead.
   */
  wslRunner?: WslRunner | undefined;
  /** P07 test hook: replaces the configured embedder (deterministic vectors). */
  memoryEmbedder?: Embedder;
  /**
   * Replaces the default SQLite provider; server builds inject the PostgreSQL
   * one. The handles it opens are the async `Database` the whole core uses.
   */
  database?: DatabaseProvider | undefined;
  /**
   * P13 任务 5 test hook: overrides the migration directories (backup/restore
   * tests point `main` at a directory with an extra broken migration file).
   * The default is `migrationsUrl(kind)` next to the compiled module.
   */
  migrationsDirs?: Partial<Record<'main' | 'runs', string>>;
  /**
   * P11 test hook: the browser capability hosted by the main process. The
   * Electron entry binds the deferred default to the platform channel; tests
   * inject a fake directly.
   */
  browserRpc?: BrowserHostRpc;
  /**
   * D105 test hook: the computer-use capability hosted by the main process
   * (`computer.*`). Same deferred pattern as browserRpc — the Electron entry
   * binds the platform channel; tests inject a fake.
   */
  computerRpc?: ComputerHostRpc;
  /**
   * 电源控制 test hook（docs/design/70-macos-power-helper.md）：主进程端口 B
   * `powerControl.invoke` 的测试替身；同 computerRpc 的 deferred 模式。
   */
  powerRpc?: PowerHostRpc;
  /**
   * 团队目录 test hook（跨实例 Bot 发现）：主进程端口 B `teamDirectory.listBots`
   * 的测试替身；同 powerRpc 的 deferred 模式（Electron 入口绑定平台通道）。
   */
  teamDirectoryRpc?: TeamDirectoryHostRpc;
  /**
   * 额外 Bot 来源（`list_bots`）：宿主在本地通讯录外补充可见 Bot 名片（如团队
   * 服务器）。缺省 = 桌面端走 `teamDirectoryRpc` 门面（未绑定回 []）；测试可直接
   * 注入。
   */
  extraBots?: ExtraBotsProvider;
  /**
   * 跨实例委派缝（本地 Bot ↔ 团队服务端 Bot）：桌面缺省用端口 B 团队目录门面
   * （`teamDirectory.*` + `platform.teamDelegation`）；团队端 / 测试可注入自定
   * 义实现（`createTeamRemoteDelegationSeam`）。缺省未注入时桌面门面未绑定时
   * 远程不可用、本地委派行为不变。
   */
  remoteDelegation?: RemoteDelegationSeam;
  /**
   * D73 test hook: the system-shell capability hosted by the main process
   * (`shell.openExternal`). The Electron entry binds the deferred default to
   * the platform channel; tests inject a fake (typically driving testkit's
   * `simulateBrowser`) and count the calls.
   */
  shellRpc?: ShellHostRpc;
  /**
   * D87 P3b test hook: the widget preview host (`widgetPreview.run`, S2). The Electron entry
   * binds the deferred default to the platform channel; tests may inject a fake.
   */
  widgetPreviewRpc?: Pick<WidgetPreviewHostRpc, 'run'>;
  /**
   * D73 test hooks for the OAuth engine (all honoured only when NODE_ENV=test in
   * a test-hooks build, like KEPCUP_KEYSTORE): extra loopback hosts the SSRF-safe
   * fetch may reach over plain http (`hostname` or `host:port`, e.g. the fake
   * OAuth server), the CIMD client_id URL (a testkit file-server document), the
   * fixed callback port candidates and the flow time limit.
   */
  oauthLoopbackAllowlist?: string[];
  oauthCimdUrl?: string;
  oauthCallbackPorts?: number[];
  oauthFlowTimeoutMs?: number;
  /** D73 P2 test hook: pre-registered OAuth client table (replaces oauth-clients.json). */
  oauthPreregisteredClients?: PreregisteredClientTable;
  /**
   * D73 P3 §7.6 test hook (NODE_ENV=test in a test-hooks build only): maps a catalog entry's
   * declared https skill source to a local fixture repository (the catalog schema rejects local
   * paths, so tests can only get one in through here).
   */
  appSkillSourceOverride?: (source: string) => string;
  /**
   * D73 P3 §7.1 test hook (NODE_ENV=test in a test-hooks build only): the signed-directory
   * public key list (production list lives in shared `PLUGIN_INDEX_PUBLIC_KEYS`, empty
  /**
   * D104 P1-1 test hook (NODE_ENV=test in a test-hooks build only): the marketplace index
   * base URL (a loopback fake) and in-memory fetches for both the index and the package
   * downloads, plus the timer cadence. `keys` is legacy (official Connect market now uses
   * the direct unsigned index — design 72 §2.2).
   */
  pluginMarketplace?: {
    keys?: IndexPublicKey[];
    baseUrl?: string;
    fetch?: DirectoryFetch;
    downloadFetch?: DirectoryFetch;
    intervalMs?: number;
    initialDelayMs?: number;
  };
  /**
   * D104 P1-2 test hook (`__KEPCUP_TEST_HOOKS__` builds only): wraps the plugin
   * projectors so integration tests can inject update failures (rollback coverage).
   */
  projectorWrap?: (projector: PluginProjector) => PluginProjector;
  /**
   * D94 test hook (NODE_ENV=test in a test-hooks build only): overrides the
   * share intake daily sweep cadence so integration tests can observe the
   * timer firing without waiting a real day.
   */
  shareSweepIntervalMs?: number;
  /**
   * D73 P1 test hook (NODE_ENV=test in a test-hooks build only): tools seen for the
   * first time are approved straight away, like the stored-server baseline — so
   * fixtures that add a server through `settings.update` keep working. A tool whose
   * definition later *changes* is still locked.
   */
  toolLockTrustFirstList?: boolean;
  /**
   * D73 P2 test hook (test-hooks builds only): managed runtimes the MCPB installer resolves
   * without the environment manager (e.g. `{ node: { command: process.execPath } }`).
   * `null` forces the runtime MISSING (skips the system PATH fallback too) so runtime-absent
   * suites stay hermetic on machines that have a system-installed runtime.
   */
  mcpbRuntimes?: Partial<
    Record<'node' | 'python' | 'uv', { command: string; version?: string } | null>
  >;
  /**
   * D73 P1 test hook (NODE_ENV=test in a test-hooks build only): the connector catalog the
   * Bots' `<available_apps>` / app tools are built from. Test-hook builds default to an
   * EMPTY catalog (so unrelated suites do not see the shipped entries in their prompts).
   */
  connectorCatalog?: ConnectorCatalog;
  /**
   * P13 修复轮 test hook (BR-P13-007): wraps the pre-migration backup restore
   * so integration tests can inject a restore failure and pin the honest
   * statusReason. The default is the production restoreDatabaseBackup.
   */
  restoreBackup?: typeof restoreDatabaseBackup;
  /**
   * P13 修复轮 test hook (BR-P13-006): entry budget for the diagnostics disk
   * walk (defaults to DISK_WALK_ENTRY_BUDGET). Tests shrink it so the
   * truncation flag can be exercised without a six-figure file count.
   */
  diskUsageBudget?: number;
  /**
   * D72 test hook: extra agent catalog entries (e.g. a second fake agent),
   * appended to the curated AGENT_CATALOG before the release-gate filter.
   */
  agentCatalog?: AgentCatalogEntry[];
  /**
   * D72 test hook: how to start an entry (P1 has no installer). Returning null
   * falls back to the default resolver (system CLI on PATH).
   */
  agentLaunch?: (entry: AgentCatalogEntry) => LaunchTarget | null;
  /** D72 test hook: in-process agents instead of child processes. */
  agentSpawn?: AgentSpawner;
  /**
   * 62.11 主体缝（D138，docs/design/62-team-server/11-core-seams.md）。全部
   * 可选：不传任何一项 = 单用户运行时行为不变（工具面、提示词、workdir、
   * 权限、画像 / 记忆注入逐字节现状）。
   *
   * - `principals`（C2 主体目录）：发言人标签、`<user_identity>`、项目组人类
   *   成员行、按主体的画像 / 记忆注入；提供后全局无人值守失效（C14）。
   * - `toolPolicy`（C8 工具策略）：deny 的工具从最终工具面（内置 / ACP / 子代理 /
   *   MCP 懒解析）移除，提示词同步。
   * - `hostTools`（C10 宿主贡献工具）：按 (Bot, 会话, loop) 追加进工具面。
   * - `hostPromptSection`（T9，C10 提示词侧）：按 run 返回 `<host_rules>` 段
   *   正文（内置与 ACP 两条提示词路径）；null / 缺省 = 段不出现。
   * - `workdirRoots`（C9）：workdir 绑定与任务 cwd 只允许在这些根之下；
   *   `principalOps.provisionWorkdir` 在 roots[0] 建目录。
   * - `permissionCeiling`（C14）：授权级别上限（超过拒绝设置，如禁 bypass）。
   * - `botVisibility`：Bot 可见性钩子（团队服务端发现与委派目标校验按当前主体
   *   fail-closed）；缺省 = 不做可见性过滤（单用户现状）。
   */
  principals?: PrincipalDirectory;
  toolPolicy?: ToolPolicy;
  hostTools?: HostToolsProvider;
  hostPromptSection?: HostPromptSectionProvider;
  botVisibility?: BotVisibilityHook;
  workdirRoots?: string[];
  permissionCeiling?: PermissionMode;
  /**
   * D152 SSH 运维（桌面 only）：装配 `SshHostsService` / `SshKnownHostsService` /
   * `SshBroker` 与 `ssh-host` 实例 materializer，开放主机列表、测试连接与 host key
   * 信任 RPC。缺省 false = fail closed：team server / 测试宿主不启用
   * （实例 create / update 与 `ssh.hosts.*` 均报 SSH_UNSUPPORTED_HOST）。
   * `process-entry.ts`（Electron 桌面 core）显式传 true。
   */
  sshOps?: boolean | undefined;
}

export interface CoreDomainServices {
  /** W2 外部副作用台账（runs.db tool_effects）。 */
  effects: ToolEffectsStore;
  /** W3 用户撤销授权的内部事件（permission.revoked）：TaskHost 据此中断进行中的任务。 */
  revocations: PermissionRevocations;
  /** W8 共享浏览器资料（settings.browserProfiles）与 Bot 的资料切换。 */
  browserProfiles: BrowserProfilesService;
  settings: SettingsService;
  secrets: SecretsService;
  bots: BotsService;
  avatars: BotAvatarService;
  /** 用户个人资料头像（设置页「个人资料」，`user.avatar.*` RPC）。 */
  userProfileAvatars: UserProfileAvatarService;
  /** D48 Bot 模板导出/导入（`bots.template.*` RPC）。 */
  botTemplates: BotTemplateService;
  audit: AuditService;
  conversations: ConversationsService;
  messages: MessagesService;
  /**
   * AI 内容举报（todo/ai-content-reporting.md §6.2）：本机 report_outbox 发送
   * 队列（`reports.submit` RPC 的落点；start() 启动发送器，close() 前必须 stop()）。
   */
  reports: ReportService;
  /**
   * 消息 reaction（todo/ai-content-reporting.md §6.6）：本机 main.db
   * message_reactions（`messages.react` / `messages.reactions` RPC 的落点）。
   */
  reactions: ReactionsService;
  /** 辅助阅读便签（main.db stickies）。 */
  stickies: StickiesService;
  /** 左栏对话分组（main.db sidebar_sections / conversation_sidebar）。 */
  sidebar: SidebarService;
  attachments: AttachmentsService;
  jobs: JobsService;
  runs: RunsService;
  usage: UsageService;
  lifecycle: LifecycleService;
  projects: ProjectsService;
  /** 跨 Bot 委派行（D71）。 */
  delegations: DelegationsService;
  /** 团队端跨实例委派账本（main 0097 remote_delegations；桌面端空置）。 */
  remoteDelegations: RemoteDelegationsService;
  providers: ProvidersService;
  grants: GrantsService;
  approvals: ApprovalsService;
  allowlist: AllowlistService;
  /** 对话级权限级别（manual / auto / bypass）；按对话持久化（main 0090）。 */
  permissionMode: PermissionModeService;
  workdirs: WorkdirsService;
  /** D140-4: worktree isolation (host git; create / apply / reap). */
  worktrees: WorktreeService;
}

export interface CoreServices {
  status: CoreStatus;
  statusReason?: string | undefined;
  /**
   * 执行器是否已武装（jobsRunner.start() 起可能启动真实执行：D75 recovery
   * 的 re-queued 任务、到期 proactive 派发都在 domain/orchestrator 赋值之前
   * 发生）。update.activeRuns 的终局 error 放行空集只对「武装前失败」成立
   * ——武装后（含这一窗口内失败）在途状态未知，仍 fail-closed。
   */
  executorsArmed?: boolean | undefined;
  paths: AppPaths;
  logger: CoreLogger;
  clock: Clock;
  events: EventBus<CoreEventsMap>;
  sandbox: SandboxBackend;
  /** P12 enhanced-level backend (null on Windows — WSL serves both levels). */
  sandboxEnhanced: SandboxBackend | null;
  /**
   * P12-B Windows setup state machine behind the preparation wizard RPCs
   * (sandbox.wslStatus / wslPrepare / wslSkip). Null where there is nothing
   * to prepare: non-Windows hosts without the e2e fixture seam.
   */
  wslSetup: WslSetup | null;
  /**
   * macOS 增强沙箱（Lima）准备状态机：沙箱准备向导里创建 / 启动 / 初始化
   * 虚拟机。非 macOS 为 null（sandbox.lima* 返回 applicable:false）。
   */
  limaSetup: LimaSetup | null;
  /**
   * The main database handle (async contract): bots, conversations, messages,
   * settings and most domain tables. Null before boot opens it and after
   * `close()`; the provider owns its lifecycle.
   */
  mainDb: Database | null;
  /** The runs database handle, same rules as `mainDb` (runs, tasks, tool effects). */
  runsDb: Database | null;
  /**
   * The provider behind `mainDb` / `runsDb`. Set as soon as the databases are
   * being opened (also when the boot fails afterwards, so `close()` can still
   * release what was opened); null before that and after `close()`.
   */
  dbProvider: DatabaseProvider | null;
  /**
   * P13 任务 6 诊断: which keystore backs the master key ('system' keychain /
   * test-only 'memory'/'file' seams) or 'unavailable' when selection failed.
   * Never exposes key material — the kind only.
   */
  keystoreKind: 'system' | 'memory' | 'file' | 'unavailable';
  /** Null while locked / errored (no business services are constructed). */
  domain: CoreDomainServices | null;
  /** 存储扫描 / 清理 / 自动维护（设置「存储」分区，storage.* RPC）。 */
  storage: StorageMaintenanceService | null;
  orchestrator: Orchestrator | null;
  /**
   * 62.11 C15 宿主写入口（`principal/ops.ts`）：加人 / 系统消息 / 卡片 / 唤醒
   * Bot / 建工作目录的进程内 domain API（不注册 RPC）。locked / errored 时为
   * null（与其它业务服务同口径）。
   */
  principalOps: PrincipalOps | null;
  /** D94 分享接收（Share Extension）：null while locked / errored. */
  share: ShareIntakeService | null;
  /** Workdir runtime (P04): binding, leases, checkpoints, git remote. */
  workdirRuntime: WorkdirRuntime | null;
  /** D154 Bot Home: path guard, lazy creation, info scan and clear. */
  botHome: BotHomeService | null;
  /** D140-4: worktree isolation (create / apply / reap task trees). */
  worktrees: WorktreeService | null;
  /** P06 environment manager (null while locked / errored). */
  environment: EnvManager | null;
  /** P07 memory & profile domain (null while locked / errored). */
  memory: MemoryService | null;
  /** 国内厂商媒体网关（图片/语音/视频统一调用，null while locked / errored）。 */
  media: MediaService | null;
  search: SearchService | null;
  /** MCP 网关（D65）；测试夹具缺省为 null（不注册 MCP 工具）。 */
  mcp: McpService | null;
  /**
   * 外部智能体（D72）：生效目录（按发行门禁过滤）与进程宿主（null while
   * locked / errored）。
   */
  agents: {
    catalog(): readonly AgentCatalogEntry[];
    host: AgentHost;
    /** 宿主 MCP 桥（D72 §4.4）。 */
    bridge: HostMcpBridge;
  } | null;
  /** 外部智能体的安装 / 登录 / 状态服务（D72 P4，设置页「智能体」；null likewise）。 */
  agentsService: AgentsService | null;
  /** D72 P6 后台调用路由（null while locked / errored）。 */
  llmRouter: LlmRouter | null;
  /** P08 skills domain (null while locked / errored). */
  skills: SkillsService | null;
  /** P08 git import pipeline (null while locked / errored). */
  skillImporter: SkillImporter | null;
  /** 本机技能（~/.agents/skills 等）扫描 / 启用 / Bot 可见性（null likewise）。 */
  localSkills: LocalSkillsService | null;
  /** P08 skill marketplace over the app-shipped preset catalog (null likewise). */
  /** P09 wiki domain (null while locked / errored). */
  wiki: WikiService | null;
  /** D92 T1b WP9: project wiki wiki.db connection pool (null with the wiki domain). */
  wikiIndexes: WikiIndexManager | null;
  /** P10 proactive-messaging domain (null while locked / errored). */
  schedules: ScheduleService | null;
  /** D90 工作台事项 (null while locked / errored). */
  todos: TodoService | null;
  /** D103 项目看板 (null while locked / errored). */
  board: BoardService | null;
  /** D90 工作台备忘 (null while locked / errored). */
  memos: MemoService | null;
  /** 工作台待办清单（「待办」tab；null while locked / errored）. */
  checklists: ChecklistService | null;
  /** Bot OKR（右栏任务 tab 顶部；null while locked / errored）. */
  okrs: OkrService | null;
  /** W7 确定性监看 (null while locked / errored). */
  watches: WatchService | null;
  /** D146 条件触发器 (null while locked / errored). */
  triggers: TriggerService | null;
  /** D84 邮件通道 (null while locked / errored). */
  mail: MailService | null;
  /** D107 IM 通道（54 号文档）(null while locked / errored). */
  im: ImService | null;
  /**
   * D152 SSH 运维主机库存（桌面装配，`sshOps: true`）。team / 测试宿主
   * 恒 null：`ssh.hosts.*` 与实例创建 / 编辑报 SSH_UNSUPPORTED_HOST（fail closed）。
   */
  sshHosts: SshHostsService | null;
  /**
   * D152 SSH 连接 broker（桌面装配，`sshOps: true`）：探测 / 建连 / 复用 / 执行。
   * team / 测试宿主恒 null（RPC 报 SSH_UNSUPPORTED_HOST）。
   */
  sshBroker: SshBroker | null;
  /** D152 host key 信任（pin / 校验 / 替换）；与 `sshBroker` 同生命周期。 */
  sshKnownHosts: SshKnownHostsService | null;
  /**
   * D152 命令级持续授权（`ssh_host_grants`）：创建 / 命中 / 使用记录 / 撤销。桌面装配
   * （`sshOps: true`）才非 null；team 恒 null（SSH 工具不装配）。
   */
  sshHostGrants: SshHostGrants | null;
  /**
   * D152 远程执行服务（Phase 3B）：主机授权 → 例行门 / 污点 → 命令级 grant / 审批 →
   * 决策后复检 → broker.exec → 脱敏 / 截断 / 审计。与 `sshHosts` / `sshBroker` 同
   * 生命周期；team / 未启用 sshOps 恒 null（`ssh_*` 工具不注册）。
   */
  sshExec: SshExecService | null;
  /**
   * D152 SFTP 服务（Phase 5B）：`ssh_sftp_list`（只读免审批）/ `ssh_sftp_read` /
   * `ssh_sftp_write`（审批 + `sftp_read` / `sftp_write` grant）。与 `sshExec` 同
   * 生命周期；team / 未启用 sshOps 恒 null（SFTP 工具不注册）。
   */
  sshSftp: SshSftpService | null;
  /** D88 Bot 资产移交 (null while locked / errored). */
  handover: HandoverHost | null;
  /**
   * 对话内应用设置（todo/conversational-app-setup.md）：目录适配器、条目级 CAS 写入与设置卡
   * (null while locked / errored)。
   */
  settingsCatalog: SettingsCatalogHost | null;
  scheduler: Scheduler | null;
  jobsRunner: JobsRunner | null;
  /**
   * P11 browser capability (always present; the deferred default fails calls
   * with BROWSER_UNAVAILABLE until the process entry binds the platform port).
   */
  browserRpc: DeferredBrowserHostRpc;
  /** D73 system shell (open the browser for OAuth consent); same deferred pattern as browserRpc. */
  shellRpc: DeferredShellHostRpc;
  /** D105 计算机操控（computer.*）；同 browserRpc 的 deferred 模式。 */
  computerRpc: DeferredComputerHostRpc;
  /** 电源控制（powerControl.invoke）；同 computerRpc 的 deferred 模式。 */
  powerRpc: DeferredPowerHostRpc;
  /** 团队目录（teamDirectory.listBots）；同 powerRpc 的 deferred 模式。 */
  teamDirectoryRpc: DeferredTeamDirectoryHostRpc;
  /** D87 P3b widget preview host (S2 of the authoring loop); same deferred pattern as shellRpc. */
  widgetPreviewRpc: DeferredWidgetPreviewRpc;
  /** D73 connected apps: Token Vault, connection rows, interactive auth flows (null while locked / errored). */
  apps: AppServices | null;
  /** D73 runtime auth (provider registry, disconnect / removal, audit); null with `apps`. */
  appRuntime: AppRuntime | null;
  /** D73 P2 §6.5 MCPB local bundle installer; null with `apps`. */
  mcpb: McpbInstaller | null;
  /** D104 插件系统：账本 + 投影器 + 注册表；未装配时为 null（RPC 报 NOT_IMPLEMENTED）。 */
  plugins: PluginRegistry | null;
  /** D105 插件实例服务（配置 / 实例 RPC 与卸载级联）；未装配时为 null。 */
  pluginInstances: PluginInstanceService | null;
  /**
   * D125 P2 插件运行时（PluginHost：进程 / 握手 / 看门狗 / 调用队列 + 能力桥）；
   * 未装配时为 null（`plugins.runtime.*` 报 NOT_IMPLEMENTED）。
   */
  pluginRuntime: PluginHost | null;
  /** 2026-11-03（51 号文档 §15.8）：插件激活变化的 30 秒合并通报器；未装配时为 null。 */
  pluginBotNotice: PluginBotNotice | null;
  /** D104 P1-1 插件市场端点解析与同步；close() 停定时器，RPC 绑定取用。 */
  marketplace: MarketplaceService | null;
  /**
   * 扩展中心 → 我的 → 待投稿：本地投稿条目（落盘）+ core 托管的本地预审（后台继续）；
   * 未装配时为 null（相关 RPC 报 NOT_IMPLEMENTED）。
   */
  submissionDrafts: PluginSubmissionDrafts | null;
  /** D73 P1 tool-definition lock (all MCP servers); null with `apps`. */
  toolLock: ToolLockService | null;
  /** D73 P1 persistent per-(bot, connection, tool) grants; null with `apps`. */
  appToolGrants: AppToolGrants | null;
  /** D73 P2 taint state ((bot, conversation) read connected-app data → egress approvals). */
  taint: TaintService | null;
  /** D73 P3 §7.5 MCP Apps rendering (UI resources, UI-initiated tool calls, links); null with `apps`. */
  appUi: McpAppUiService | null;
  /** D81 Bot 自制交互组件（制作 loop 交付落库发卡 + 沙箱资源登记，D87）；null with `apps`. */
  widgets: WidgetService | null;
  /** D87 组件制作 loop（widget_craft 的执行体；基准评测直接调用）；null with `widgets`. */
  widgetCraft: WidgetCraftService | null;
  /** D74 Bot 工作流（定义文件存储 + 步骤执行）；未装配时为 null（相关 RPC 报 NOT_IMPLEMENTED）。 */
  workflows: WorkflowService | null;
  /** D112 微应用模型网关（ai.chat / ai.session：隔离 / 流式 / 预算 / 记账）；null with `widgets`. */
  microAppAi: MicroAppAiGateway | null;
  /** D112 P2 微应用数据面（collections / context 摘要 / 诊断 / 审计）；null with `widgets`. */
  microAppStore: MicroAppStore | null;
  /** D73 P1 connection → tool exposure facade (catalog connections as synthesized servers). */
  connectedApps: ConnectedApps | null;
  /** D73 P1 connector catalog (gate-filtered). */
  connectorCatalog: ConnectorCatalog | null;
  /** 本机连接（Bot 读文档生成、只存本机的目录条目）：提案 / 确认 / 删除；null with `apps`. */
  localConnectors: LocalConnectors | null;
  /** D73 P1 catalog connection service (connect flow host, tools / policy / grants management). */
  appConnections: AppConnectionsService | null;
  /** D73 P3 §7.6 bundled-skills offers after a catalog connection (installs go through skill_import). */
  appSkills: AppSkillsOffers | null;
  appMethods: Record<string, RpcMethodSpec>;
  platformMethods: Record<string, RpcMethodSpec>;
  /** D96 远程遥控收发中枢（端点注册表 / 事件扇出 / remote.* 处理）；成功启动后非空。 */
  remote: RemoteHub | null;
  /** D119 多客户端在线状态（纯内存；连接关闭由宿主 leave，TTL 兜底）。 */
  collabPresence: PresenceService;
  /** D120 共享草稿（单写者租约 + 版本化快照）；locked / errored 时为 null。 */
  collabDrafts: DraftService | null;
  /** Re-announce the current status to a freshly bound RPC client. */
  pushStatusTo(server: RpcServerHandle): void;
  /**
   * P13 任务 3: pushes the current platform-facing state (launch-at-login) to
   * a freshly bound port B channel, so the main process reconciles the OS
   * login item with the stored setting on every (re)bind.
   */
  pushPlatformStateTo(server: RpcServerHandle): void;
  /** P12: re-probes the enhanced backend for the skills verdict cache. */
  refreshEnhancedAvailability: () => void;
  /**
   * Test seam (`__KEPCUP_TEST_HOOKS__` builds only): resolves once all queued
   * sidebar-roster signature recomputations (and their
   * `platform.localBotsChanged` emissions) have settled; absent in packaged builds.
   */
  sidebarRosterSignatureSettled?: () => Promise<void>;
  close(): Promise<void>;
}

const voidInput = z.void();

/** Daily environment health check (docs/dev/phases/P06-environment.md 范围). */
const ENV_DOCTOR_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** D94 §6.7：分享清扫「启动 + 每日」的每日间隔。 */
const SHARE_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Consolidation due-check cadence (P07 任务 9: daily after 03:00 local). */
const CONSOLIDATION_CHECK_INTERVAL_MS = 30 * 60 * 1000;

/** Weekly wiki lint due-check cadence (P09; the job itself gates to one week). */
const WIKI_LINT_CHECK_INTERVAL_MS = 30 * 60 * 1000;

/** D140-4：孤儿 worktree 清理「启动 + 每日」的每日间隔。 */
const WORKTREE_REAPER_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Assembles the whole core service: paths, logger, keystore, master key,
 * encrypted databases, domain services and the response-loop machinery.
 * Startup order follows docs/dev/02-architecture.md ("启动、退出与崩溃恢复").
 *
 * An existing database while the master key is missing leads to `locked`;
 * a new key is never generated in that case.
 */
export async function createCoreServices(options: CoreServicesOptions = {}): Promise<CoreServices> {
  // Per-instance (not module state): every core built later in the same process —
  // each test builds many — must not inherit an earlier core's close().
  /** Holder so services.close() can clear the doctor timer created later. */
  const envDoctorTimerRef: { timer: NodeJS.Timeout | null } = { timer: null };
  /** Holder for the consolidation due-check timer (P07). */
  const consolidationTimerRef: { timer: NodeJS.Timeout | null } = { timer: null };
  /** Holder for the wiki lint due-check timer (P09). */
  const wikiLintTimerRef: { timer: NodeJS.Timeout | null } = { timer: null };
  /** Holder for the share intake daily sweep timer (D94 §6.7). */
  const shareSweepTimerRef: { timer: NodeJS.Timeout | null } = { timer: null };
  /** Holder so services.close() can dispose the OKR idle monitor created later. */
  const okrMonitorRef: { monitor: OkrIdleMonitor | null } = { monitor: null };
  /** Set by close() so late best-effort callbacks stop touching dead resources. */
  const servicesClosed: { closed: boolean } = { closed: false };
  const env = options.env ?? process.env;
  const clock = options.clock ?? systemClock;
  const envHome = env.KEPCUP_HOME;
  const homeOverride =
    options.home ?? (envHome !== undefined && envHome.length > 0 ? envHome : undefined);
  const paths = resolvePaths(homeOverride);

  mkdirSync(paths.home, { recursive: true });
  mkdirSync(paths.logsDir, { recursive: true });
  for (const cacheDir of [
    paths.cacheDir,
    paths.cacheNpmDir,
    paths.cachePipDir,
    paths.cacheXdgDir,
    paths.cacheCargoDir,
    paths.cachePycacheDir,
    paths.cacheUvDir,
    paths.cacheDownloadsDir,
  ]) {
    mkdirSync(cacheDir, { recursive: true });
  }
  mkdirSync(paths.toolchainsDir, { recursive: true });
  mkdirSync(paths.pluginsDir, { recursive: true });
  // D125 补丁：执行型插件的私有可写数据根（0700）。每个插件的
  // `{home}/plugin-data/{ns}/{name}/` 由安装 / 首次拉起时创建。
  mkdirSync(paths.pluginDataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(paths.pluginDataDir, 0o700);

  const logger = await createLogger({ logsDir: paths.logsDir, dev: options.dev === true });
  // 单聊 conversation.updated 出核前补 bot（见 conversation-events.ts）；
  // 查询函数在域服务建好后赋值，锁定/未解锁期间原样放行。DB 访问异步化后
  // 查询函数返回 Promise（总线层负责 await 与保序）。
  let lookupDirectBot: ((botId: string) => Bot | null | Promise<Bot | null>) | null = null;
  const events = withDirectConversationBots(createEventBus<CoreEventsMap>(), () => lookupDirectBot);
  // 应用状态提示（邮件连接中断、监看被暂停…）：推给界面弹一条轻量提示，不落库。
  // 需要用户处理的错误级提示在窗口不在前台时还发一条系统通知。
  const publishAppNotice = (notice: AppNoticePayload): void => {
    events.emit('app.notice', notice);
    if (notice.level === 'error' && notice.dismiss !== true) {
      events.emit('platform.notify', {
        conversationId: null,
        title: 'KepCup',
        body: notice.text,
      });
    }
  };
  // 多客户端在线状态（D119）：纯内存，宿主连接关闭时调用 leave，TTL 兜底。
  const collabPresence = new PresenceService({
    clock,
    publish: (name, payload) => events.emit(name, payload),
  });
  // BR-P13-007 test seam: production restore by default; tests inject a
  // failing wrapper to pin the honest migration-failure statusReason.
  const restoreBackup = options.restoreBackup ?? restoreDatabaseBackup;
  // Backend selection only reads paths/env; availability probing happens lazily.
  // P12: the enhanced backend is Lima (macOS) / Podman (Linux); null elsewhere.
  // The distro toolchain prefix is late-wired (EnvManager exists later).
  let distroToolchainPrefix: () => Promise<string | null> = () => Promise.resolve(null);
  /**
   * P12-B: one WSL runner + state machine shared by the sandbox backend probe
   * and the wizard RPCs. The fixture runner (test seam, never active outside
   * e2e) also selects the WSL backend as the default backend so the whole
   * per-command-confirm chain is drivable on non-Windows dev machines.
   * __KEPCUP_TEST_HOOKS__ folds to `false` in the packaged artifact: the
   * seam (and this whole module import) is dead-code-eliminated there.
   */
  const wslFixtureScenario = __KEPCUP_TEST_HOOKS__ ? wslFixtureScenarioFromEnv(env) : null;
  // D72 P6 e2e seam: testkit fake ACP agent from the environment (test builds only).
  const fakeAgentSeam = __KEPCUP_TEST_HOOKS__ ? fakeAcpAgentSeamFromEnv(env) : null;
  // D92 T1a WP8 e2e seam: KEPCUP_TEST_EPISODE_LIMITS="hops,pair" overrides the
  // episode breaker thresholds (episode-breaker.spec scripts a short ping-pong
  // instead of 12/8 live mentions). Test-hook builds only: the packaged
  // artifact folds this whole expression away.
  const episodeLimitsSeam = __KEPCUP_TEST_HOOKS__ === true ? episodeLimitsFromEnv(env) : undefined;
  const extraAgentEntries = options.agentCatalog ?? fakeAgentSeam?.catalog ?? [];
  const agentLaunch = options.agentLaunch ?? fakeAgentSeam?.launch;
  const wslRunner: WslRunner =
    options.wslRunner ??
    (wslFixtureScenario !== null
      ? createWslFixtureRunner(wslFixtureScenario)
      : createWslRunner(env));
  // KEPCUP_WSL_PROMPT=off（e2e seam，同 KEPCUP_ONBOARDING）：真实 Windows CI
  // runner 上 WSL 未就绪时首启「沙箱准备」提示框常开，盖住 backdrop 拦掉后续
  // 一切点击；off 即不创建 WslSetup（`sandbox.wslStatus` 回 applicable=false，
  // 提示框与向导走平台降级展示）。fixture 场景不读这个 seam，sandbox-wizard
  // 用例照常走真实路径。字符串必须留在 start.ts（打包产物 FORBIDDEN_MARKERS
  // 依赖 __KEPCUP_TEST_HOOKS__ 折叠把它 DCE 掉）。
  const wslSetupSuppressedByTestSeam =
    __KEPCUP_TEST_HOOKS__ === true && env.KEPCUP_WSL_PROMPT === 'off';
  const wslSetup =
    wslFixtureScenario !== null || (process.platform === 'win32' && !wslSetupSuppressedByTestSeam)
      ? new WslSetup({ paths, runner: wslRunner })
      : null;
  // macOS 增强沙箱（Lima）：向导内创建 / 启动 / 初始化虚拟机。仅 darwin
  // 构造；其他平台 sandbox.lima* 返回 applicable:false。
  const limaSetup =
    process.platform === 'darwin'
      ? new LimaSetup({ paths, runner: createLimaRunner(), env })
      : null;
  const sandbox = createSandboxBackend({
    paths,
    logger,
    env,
    ...(wslFixtureScenario !== null ? { platform: 'win32' } : {}),
    ...(wslFixtureScenario !== null ? { wslRunner } : {}),
    // One state machine behind the backend probe AND the wizard RPCs (real
    // Windows included) — two instances would race on the state file.
    ...(wslSetup !== null ? { wslSetup } : {}),
    distroToolchainPrefix: async () => distroToolchainPrefix(),
  });
  const sandboxEnhanced =
    options.enhancedSandbox !== undefined
      ? options.enhancedSandbox
      : createEnhancedSandboxBackend({ paths, logger, env });
  /**
   * Sync availability cache for the skills verdicts (the probe is async but
   * the registry decides synchronously). Refreshed at startup, on every
   * sandbox.status RPC and with the daily doctor; the gateway ROUTING still
   * probes the backend authoritatively per exec.
   */
  const enhancedAvailability = (() => {
    let cached = false;
    const refresh = (): void => {
      const source =
        sandboxEnhanced ??
        (process.platform === 'win32' && sandbox instanceof WslSandboxBackend ? sandbox : null);
      if (source === null) return;
      void source
        .probe()
        .then((verdict) => {
          cached = verdict.available;
        })
        .catch(() => {
          cached = false;
        });
    };
    refresh();
    return {
      available: (): boolean => cached,
      refresh,
    };
  })();
  const enhancedInstallHint = (): string => {
    if (process.platform === 'win32') {
      return 'Windows 上完成 WSL2 沙箱准备后，私有发行版同时充当增强沙箱（设置页 → 沙箱）。';
    }
    if (process.platform === 'linux') {
      return '可安装 rootless Podman 作为增强沙箱（发行版包管理器），或让员工通过环境管理器申请安装（环境项 podman）。';
    }
    return '可安装 Lima 作为增强沙箱（brew install lima），或让员工通过环境管理器申请安装（环境项 lima）。';
  };
  // Linux enhanced image: import a rootfs tar when one is available (dev
  // checkout / explicit KEPCUP_WSL_ROOTFS). Release packages no longer bundle
  // it — the default srt backend never needs it. The default srt backend does
  // not wait on this. A finished import drops the cached "image missing"
  // verdict so the next command can use it.
  if (sandboxEnhanced !== null && process.platform === 'linux') {
    const rootfs = resolveRootfsTarPath({
      env,
      searchRoot: path.dirname(fileURLToPath(import.meta.url)),
      arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    });
    let uid = 0;
    let gid = 0;
    try {
      const account = os.userInfo();
      uid = account.uid;
      gid = account.gid;
    } catch {
      // userInfo() can fail in some environments; keep uid/gid 0.
    }
    void ensurePodmanSandboxImage({
      runner: spawnCliRunner(),
      rootfs,
      uid,
      gid,
      logger,
    })
      .then((outcome) => {
        if (outcome !== 'imported') return;
        sandboxEnhanced.invalidate?.();
        enhancedAvailability.refresh();
      })
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'podman sandbox image import failed');
      });
  }
  const bundledBinDir = resolveBundledBinDir(env);
  if (bundledBinDir !== null) {
    // pi's tool helpers resolve rg via PATH; make the bundled binary win.
    process.env.PATH = `${bundledBinDir}${path.delimiter}${process.env.PATH ?? ''}`;
  }
  // Dock / Finder launches omit `~/.local/bin` and Homebrew — system Agent
  // CLIs and `#!/usr/bin/env node` shebangs need them.
  process.env.PATH = withUserPath(process.env).PATH ?? process.env.PATH;

  let status: CoreStatus = 'starting';
  let statusReason: string | undefined;
  /** 终局 error 的机器可读码（DB_FROM_NEWER_VERSION 等）；starting/ready 无。 */
  let statusCode: string | undefined;

  const setStatus = (next: CoreStatus, reason?: string, code?: string) => {
    status = next;
    statusReason = reason;
    statusCode = code;
    events.emit('core.status', {
      status,
      ...(reason !== undefined ? { reason } : {}),
      ...(code !== undefined ? { code } : {}),
    });
  };

  /** D75 §3.2 task reaper (armed after startup recovery, cleared by close()). */
  let taskSweepTimer: NodeJS.Timeout | null = null;
  /** D140-4: daily orphan worktree reaper (cleared by close()). */
  let worktreeReaperTimer: NodeJS.Timeout | null = null;
  /** 存储自动维护（启动 + 每日孤儿/超期请求存档/未引用媒体，cleared by close()). */
  let storageSweepTimer: NodeJS.Timeout | null = null;

  /** Never logs after close: pino's sync write throw would reject unhandled. */
  const warnQuietly = (message: string, error: unknown) => {
    if (servicesClosed.closed) return;
    try {
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, message);
    } catch {
      // Logger already torn down; nothing to report to.
    }
  };

  /**
   * Bounded wait for one shutdown drain. The timer is a deadline, not a sleep:
   * a stuck background query must not hold the process past the close budget;
   * the abandoned task is self-contained (its rejection is handled) and the
   * pool close rejects it as DB_CLOSED/after-end, never unhandled.
   */
  const settleWithin = async (task: Promise<void>, timeoutMs: number): Promise<void> => {
    // Guard the abandoned branch: if the deadline wins, a later rejection of
    // `task` is still handled instead of becoming unhandled.
    const guarded = task.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      guarded,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  };

  const services: CoreServices = {
    status,
    statusReason,
    executorsArmed: false,
    paths,
    logger,
    clock,
    events,
    sandbox,
    sandboxEnhanced,
    wslSetup,
    limaSetup,
    mainDb: null,
    runsDb: null,
    dbProvider: null,
    keystoreKind: 'unavailable',
    domain: null,
    storage: null,
    orchestrator: null,
    principalOps: null,
    share: null,
    workdirRuntime: null,
    botHome: null,
    worktrees: null,
    environment: null,
    memory: null,
    media: null,
    search: null,
    mcp: null,
    agents: null,
    agentsService: null,
    llmRouter: null,
    skills: null,
    skillImporter: null,
    localSkills: null,
    wiki: null,
    wikiIndexes: null,
    schedules: null,
    triggers: null,
    todos: null,
    board: null,
    memos: null,
    checklists: null,
    okrs: null,
    watches: null,
    mail: null,
    im: null,
    sshHosts: null,
    sshBroker: null,
    sshKnownHosts: null,
    sshHostGrants: null,
    sshExec: null,
    sshSftp: null,
    handover: null,
    settingsCatalog: null,
    scheduler: null,
    jobsRunner: null,
    browserRpc: createBrowserHostRpc(),
    shellRpc: createShellHostRpc(),
    widgetPreviewRpc: createWidgetPreviewRpc(),
    computerRpc: createComputerHostRpc(),
    powerRpc: createPowerHostRpc(),
    teamDirectoryRpc: createTeamDirectoryHostRpc(),
    apps: null,
    appRuntime: null,
    mcpb: null,
    plugins: null,
    pluginInstances: null,
    pluginRuntime: null,
    pluginBotNotice: null,
    marketplace: null,
    submissionDrafts: null,
    toolLock: null,
    appToolGrants: null,
    taint: null,
    appUi: null,
    widgets: null,
    widgetCraft: null,
    workflows: null,
    microAppAi: null,
    microAppStore: null,
    connectedApps: null,
    connectorCatalog: null,
    localConnectors: null,
    appConnections: null,
    appSkills: null,
    appMethods: {},
    platformMethods: {},
    remote: null,
    collabPresence,
    collabDrafts: null,
    pushStatusTo(server) {
      server.pushEvent('core.status', {
        status,
        ...(statusReason !== undefined ? { reason: statusReason } : {}),
        ...(statusCode !== undefined ? { code: statusCode } : {}),
      });
    },
    async pushPlatformStateTo(server) {
      // P13 任务 3: launch-at-login (settings default ON). Locked/errored
      // cores have no domain yet — the OS default stays enabled until the
      // user changes the setting in a working session.
      const enabled =
        services.domain !== null ? (await services.domain.settings.get()).launchAtLogin : true;
      server.pushEvent('platform.autostart', { enabled });
    },
    refreshEnhancedAvailability: enhancedAvailability.refresh,
    async close() {
      servicesClosed.closed = true;
      services.collabPresence.close();
      services.collabDrafts?.close();
      await services.remote?.close();
      services.jobsRunner?.stop();
      services.marketplace?.stop();
      services.submissionDrafts?.close();
      services.pluginBotNotice?.close();
      services.appSkills?.stop();
      try {
        services.schedules?.stop();
      } catch {
        // Timer already gone.
      }
      try {
        services.watches?.stop();
      } catch {
        // Timer already gone.
      }
      try {
        await services.triggers?.markCleanExit();
        services.triggers?.stop();
      } catch {
        // Diagnostics / timer already gone.
      }
      try {
        services.mail?.stop();
      } catch {
        // Session already gone.
      }
      try {
        services.im?.stop();
      } catch {
        // Session already gone.
      }
      // D152：应用退出销毁所有 SSH client / channel（在 DB 关闭之前）。
      try {
        await services.sshBroker?.disconnectAll();
      } catch {
        // Connections may already be gone.
      }
      envDoctorTimerRef.timer?.unref?.();
      if (envDoctorTimerRef.timer) clearInterval(envDoctorTimerRef.timer);
      if (consolidationTimerRef.timer) clearInterval(consolidationTimerRef.timer);
      if (wikiLintTimerRef.timer) clearInterval(wikiLintTimerRef.timer);
      if (shareSweepTimerRef.timer) clearInterval(shareSweepTimerRef.timer);
      if (taskSweepTimer !== null) clearInterval(taskSweepTimer);
      taskSweepTimer = null;
      if (worktreeReaperTimer !== null) clearInterval(worktreeReaperTimer);
      worktreeReaperTimer = null;
      if (storageSweepTimer !== null) clearInterval(storageSweepTimer);
      storageSweepTimer = null;
      // Environment installs and doctor rechecks are fire-and-forget (approval
      // callback / settings download / startup + daily check). Drain them
      // (including the post-install publish and the embedding-model rebuild
      // callback) before memory and the database close, so they cannot write a
      // row or publish after DB_CLOSED.
      try {
        await services.environment?.settle();
      } catch {
        // settle() already swallows per-install errors; never block shutdown.
      }
      // AllowlistService seeds in its constructor (several queries on boot);
      // a close right after listen can otherwise end the pool mid-seed. The
      // seed promise is self-contained, but waiting here normally finishes the
      // work while the handle is still open instead of abandoning it. The wait
      // is bounded so a stuck query cannot hold shutdown forever.
      try {
        await settleWithin(services.domain?.allowlist.settle() ?? Promise.resolve(), 2_000);
      } catch {
        // settle() never rejects; never block shutdown.
      }
      try {
        await services.memory?.closeAll();
      } catch {
        // Connections may already be gone (bot deletion race); nothing to do.
      }
      try {
        await services.wikiIndexes?.closeAll();
      } catch {
        // Same posture as memory: nothing to do on a close race.
      }
      try {
        await services.apps?.shutdown();
      } catch {
        // Auth flows may already be gone; nothing to do.
      }
      try {
        await services.mcp?.closeAll();
      } catch {
        // MCP servers may already be gone; nothing to do.
      }
      okrMonitorRef.monitor?.dispose();
      okrMonitorRef.monitor = null;
      services.agentsService?.dispose();
      services.agents?.host.dispose();
      // D125 P2：杀掉全部执行型插件进程（在 run DB / main DB 关闭之前）。
      services.pluginRuntime?.disposeAll();
      // D123: clear task peer-wait timers before the run DB closes.
      services.orchestrator?.dispose();
      await services.agents?.bridge.stop().catch(() => undefined);
      // D81：杀掉组件查询子进程（它另开了一条到 main.db 的只读连接）。
      services.widgets?.dispose();
      services.microAppAi?.dispose();
      // AI 内容举报发送器先停（§6.7）：清轮询定时器、不等在途网络，再关 main.db。
      try {
        services.domain?.reports.stop();
      } catch {
        // Timer already gone.
      }
      // Closes every handle the provider opened (main and runs first of all);
      // waits for a transaction still in flight.
      try {
        await services.dbProvider?.close();
      } catch (error) {
        // Same posture as memory and wiki above: the rest is released regardless.
        logger.warn({ error: String(error) }, 'closing the database provider failed');
      }
      services.mainDb = null;
      services.runsDb = null;
      services.dbProvider = null;
      events.clear();
      await logger.close();
    },
  };

  // P11: a test-injected in-process browser fake takes precedence; the real
  // app binds the platform channel in process-entry (services.browserRpc.bind).
  if (options.browserRpc !== undefined) services.browserRpc.bindFacade(options.browserRpc);
  if (options.shellRpc !== undefined) services.shellRpc.bindFacade(options.shellRpc);
  if (options.widgetPreviewRpc !== undefined) {
    services.widgetPreviewRpc.bindFacade(options.widgetPreviewRpc);
  }
  // D105：同 browserRpc 的测试注入优先。
  if (options.computerRpc !== undefined) services.computerRpc.bindFacade(options.computerRpc);
  if (options.powerRpc !== undefined) services.powerRpc.bindFacade(options.powerRpc);
  if (options.teamDirectoryRpc !== undefined) {
    services.teamDirectoryRpc.bindFacade(options.teamDirectoryRpc);
  }

  const systemMethods = createSystemMethods(services, options.appVersion, options.diskUsageBudget);
  const fail = (message: string, code?: string): CoreServices => {
    setStatus('error', message, code);
    services.status = status;
    services.statusReason = statusReason;
    services.appMethods = systemMethods;
    services.logger.error({ message }, 'core startup failed');
    return services;
  };

  services.appMethods = systemMethods;
  services.platformMethods = createPlatformMethods(services);

  logger.info({ dataDir: paths.home }, 'core starting');

  let keystore: Keystore;
  try {
    keystore = options.keystore ?? selectKeystore(env, paths.home);
    services.keystoreKind = keystore.kind;
  } catch (error) {
    services.keystoreKind = 'unavailable';
    return fail(error instanceof AppError ? error.message : 'Keystore selection failed');
  }

  try {
    const stored = keystore.getSecret();
    const mainDbExists = existsSync(paths.mainDbPath);
    let masterKey: Buffer;

    if (stored === null) {
      if (mainDbExists) {
        // Never generate a replacement key: without the original the data is
        // unrecoverable, and overwriting the keychain entry would hide that.
        return failLocked(
          services,
          setStatus,
          '无法从系统钥匙串读取主密钥，但数据目录中已存在加密数据库',
        );
      }
      masterKey = generateMasterKey();
      keystore.setSecret(masterKey.toString('base64'));
      logger.info('generated new master key');
    } else {
      masterKey = Buffer.from(stored, 'base64');
      if (masterKey.length !== MASTER_KEY_BYTES) {
        return failLocked(services, setStatus, '系统钥匙串中存储的密钥数据无效');
      }
      logger.info('loaded master key from keystore');
    }

    const provider =
      options.database ??
      createSqliteProvider({
        paths,
        masterKey,
        migrationsDirs: options.migrationsDirs,
        logger,
        nowMs: () => clock.now(),
        restoreBackup,
      });
    // Assigned before anything is opened: a boot that fails later still goes
    // through close(), which then releases whatever the provider did open.
    services.dbProvider = provider;
    // File-level pre-migration backup is executed by the SQLite provider's
    // openMain. An external provider reporting false (PostgreSQL) has no file
    // to back up or restore; core must not expect backups/ to exist for it.
    if (provider.supportsFileBackup === false) {
      logger.info(
        { supportsFileBackup: false },
        'database provider has no file-level backup; relying on external snapshots',
      );
    }
    const mainDb = await provider.openMain();
    const runsDb = await provider.openRuns();
    // 旧版把内嵌图片 base64 写进了 runs.db 的 request 步骤；启动时一次性搬到本地
    // 媒体目录并 VACUUM 回收体积（幂等，标记写在 main.db settings 的独立键）。
    // 迁移失败不阻断启动：旧库仍能靠读取侧保护启动，下次再重试。
    try {
      await migrateEmbeddedMediaAtStartup({ paths, mainDb, runsDb, logger });
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'embedded media migration failed; will retry on next start',
      );
    }
    // D157 阶段 3：把历史「一次委托一个 bot_direct 交换会话」按 Bot 对合并成
    // 持久配对会话（幂等；事务失败回滚，下次启动重试）。必须在 delegation
    // recover 的孤儿清理之前执行，让已被引用的遗留会话先回填 pair_key。
    try {
      await migrateBotDirectConversationsAtStartup({
        mainDb,
        runsDb,
        provider,
        paths,
        logger,
        nowMs: () => clock.now(),
      });
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'bot direct conversation migration failed; will retry on next start',
      );
    }

    // --- domain services ---------------------------------------------------
    const settings = new SettingsService(mainDb, clock, logger);
    // 真实浏览器可选驱动（docs/design/69-real-browser-driver.md）：每次调用现读设置，
    // 开启后 core 的浏览器交互方法路由到 realBrowser.*（默认关闭 = 内置 BrowserHost）。
    services.browserRpc.configureDriver({
      isRealEnabled: async () => (await settings.get()).browserRealEnabled === true,
    });
    // 真实浏览器开关开启时自动启动本地 relay（固定端口段）；已配对时主进程启动
    // 也会自行监听。设置变更后立即补起监听，不等用户点「生成配对码」。
    const ensureRealBrowserRelay = async (): Promise<void> => {
      try {
        if ((await settings.get()).browserRealEnabled !== true) return;
        await services.browserRpc.browserRealEnsureStarted();
      } catch (error) {
        // 端口 B 尚未绑定（process-entry 随后才 bind）：onBound 会再试，不告警。
        if (error instanceof AppError && error.code === 'BROWSER_UNAVAILABLE') return;
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'real browser relay auto start skipped',
        );
      }
    };
    void ensureRealBrowserRelay();
    events.on('settings.changed', ({ itemIds }) => {
      if (!itemIds.includes('browser.real-driver')) return;
      void ensureRealBrowserRelay();
    });
    services.browserRpc.onBound(() => {
      void ensureRealBrowserRelay();
    });
    // D154 补充 2「Bot Home 信任模式」：网关 / 审批 / ACP 权限桥共用同一个读取
    // 口（全局设置，默认开启）；每次现读，用户在设置里改完即刻生效。
    const botHomeTrusted = async () => (await settings.get()).botHomeTrusted === true;
    const secrets = new SecretsService({ db: mainDb, masterKey, clock, logger });
    // Warm the redaction cache so run-step payloads are scrubbed from boot.
    for (const name of await secrets.names()) await secrets.getValue(name);
    // Test/e2e-only seam: absent from the packaged artifact (P13 产物剔除).
    if (__KEPCUP_TEST_HOOKS__) await seedMockLlm(settings, env, logger);

    // 新建 Bot 恒内置任务引擎（跟随应用默认 settings.defaultTaskAgentId，2026-11
    // 修订）：没有「没有主模型时套用外部 Agent」的回退。
    const bots = new BotsService(mainDb, clock, logger);
    lookupDirectBot = async (botId) => bots.get(botId);
    const avatars = new BotAvatarService({ paths, clock, bots });
    const userProfileAvatars = new UserProfileAvatarService({ paths, clock, settings });
    const conversations = new ConversationsService(mainDb, clock, {
      onUpdated: (conversation) => events.emit('conversation.updated', { conversation }),
    });
    const messages = new MessagesService(mainDb, clock, provider.indexes, {
      // 归档会话被新消息自动恢复后补发 conversation.updated，左栏即时出现该条目。
      onConversationRestored: (conversationId) => {
        void conversations
          .get(conversationId)
          .then((conversation) => {
            if (conversation !== null) events.emit('conversation.updated', { conversation });
          })
          .catch((error: unknown) => {
            logger.warn(
              { conversationId, error: error instanceof Error ? error.message : String(error) },
              'restored conversation publish failed',
            );
          });
      },
    });
    // 项目组域服务先于 orchestrator 构造；removeMemberCascade 闭包引用其后的
    // lifecycle（仅运行期触发，无 TDZ 问题）。显式类型标注打断 projects →
    // lifecycle → orchestrator → projects 的推断环。
    const projects: ProjectsService = new ProjectsService({
      db: mainDb,
      clock,
      conversations,
      bots,
      removeMemberCascade: (conversationId, botId) =>
        lifecycle.removeProjectMember(conversationId, botId),
      publishConversation: async (conversationId) => {
        const conversation = await conversations.get(conversationId);
        if (!conversation) return;
        // 项目组带上成员头像预览：通讯录里的项目组卡片要画头像堆叠
        //（members 变动、更名、负责人更换都走这条推送）。
        events.emit('conversation.updated', {
          conversation:
            conversation.type === 'project'
              ? {
                  ...conversation,
                  memberPreviews: await projects.memberPreviews(conversationId),
                  // P2 注入模型：项目插件授权变更也走这条推送（设置分区回显）。
                  plugins: await projects.pluginsOf(conversationId),
                  // P2 扩展：项目级连接授权（设置分区回显）。
                  pluginConnections: await projects.pluginConnectionsOf(conversationId),
                }
              : conversation,
        });
      },
      // 可见系统消息（负责人更换 / 成员加入）：与 workdir/service.ts 的
      // #systemMessage 同一写法与发布方式。
      appendSystemEvent: async ({ conversationId, event, text }) => {
        const message = await messages.append({
          conversationId,
          senderType: 'system',
          kind: 'system_event',
          event,
          text,
        });
        events.emit('message.created', { conversationId, message });
      },
      workdirLabelOf: async (conversationId) => {
        const conversation = await conversations.get(conversationId);
        if (conversation === null || conversation.workdirId === null) return null;
        return (await workdirsService.get(conversation.workdirId))?.name ?? null;
      },
      // 数据卫生清理失败只记日志（复审 M3-a：不能因为清理失败让删除动作报错）。
      logger,
      // P2 注入模型：项目插件授权变更 → 扩展中心 / 右栏刷新。
      emitPluginsChanged: (pluginIds) => {
        events.emit('plugins.changed', { ids: pluginIds });
      },
    });
    bots.attachLeadProjectGuard((botId) => projects.ledProjectsOf(botId));
    const stickies = new StickiesService(mainDb, clock);
    // AI 内容举报（§6.2）：依赖 messages / bots / conversations / settings /
    // secrets 已就绪。KEPCUP_REPORT_ENDPOINT 是测试缝（todo §6.2「dev-only 门控」）：
    // 只在 __KEPCUP_TEST_HOOKS__ 构建（dev / e2e 假 Worker）生效；打包产物 define
    // false 折叠剔除，固定官方域名，环境变量无法重定向举报流量（dist.mjs /
    // pack-hooks.cjs marker 复核，P13 产物剔除惯例）。
    const reports = new ReportService({
      db: mainDb,
      clock,
      logger,
      bots,
      messages,
      conversations,
      settings,
      secrets,
      appVersion: options.appVersion ?? '0.0.0',
      ...(__KEPCUP_TEST_HOOKS__ === true && env.KEPCUP_REPORT_ENDPOINT
        ? { endpoint: env.KEPCUP_REPORT_ENDPOINT }
        : {}),
    });
    const reactions = new ReactionsService(mainDb, clock);
    const sidebar = new SidebarService(mainDb, clock);
    const delegations = new DelegationsService(mainDb, clock);
    const remoteDelegations = new RemoteDelegationsService(mainDb, clock);
    const attachments = new AttachmentsService({ db: mainDb, paths, clock });
    const jobs = new JobsService(mainDb, clock);
    // 本地文件引用只用于 SQLite 桌面/本机部署；PostgreSQL 等外部存储宿主保持
    // 原来的数据库内载荷，避免出现未随迁移搬到本机文件的悬空引用。
    const runs = new RunsService(
      runsDb,
      clock,
      logger,
      runsDb.dialect === 'sqlite' ? new RunRequestPayloadStore(paths) : undefined,
    );
    // W2 外部副作用台账（runs.db tool_effects）：store 供恢复 / RPC，recorder
    // 注入两个工具执行入口（PiEngine、宿主 MCP 桥）。
    const effects = new ToolEffectsStore(runsDb, clock);
    const usage = new UsageService(mainDb, clock, async (runId) => runs.principalOf(runId));
    // 国内厂商媒体网关先建（providers 按能力测试要路由到这里）。
    const media = new MediaService({ settings, secrets, logger, usage });
    // 联网检索网关（docs/design/21-web-search.md）：web_search/web_fetch 工具与
    // websearch.test 的后端。
    const search = new SearchService({ settings, secrets, logger });
    // MCP 网关（docs/design/23-mcp-and-subagent.md D65）：server 连接生命周期
    // 与 tools 列表缓存；状态经 mcp.server_status 事件出站。
    const mcp = new McpService({
      settings,
      secrets,
      logger,
      clock,
      statusSink: {
        emit: (payload) => events.emit('mcp.server_status', payload),
      },
    });
    // D73 连接应用：Token Vault + 连接行 + 交互授权流程（运行时 registry 由 McpService 一侧接入）。
    const apps = await createAppServices({
      db: mainDb,
      secrets,
      settings,
      clock,
      logger,
      events,
      shell: services.shellRpc,
      env,
      testHooks: __KEPCUP_TEST_HOOKS__ === true,
      test: {
        cimdUrl: options.oauthCimdUrl,
        // e2e（真实 Electron，没有 createCore 选项可传）：KEPCUP_TEST_OAUTH_LOOPBACK=host[,host…]；
        // 同样只在测试钩子构建里存在，`createAppServices` 另要求 NODE_ENV=test。
        loopbackAllowlist:
          options.oauthLoopbackAllowlist ??
          (__KEPCUP_TEST_HOOKS__ === true
            ? env.KEPCUP_TEST_OAUTH_LOOPBACK?.split(',')
                .map((host) => host.trim())
                .filter((host) => host.length > 0)
            : undefined),
        callbackPorts: options.oauthCallbackPorts,
        flowTimeoutMs: options.oauthFlowTimeoutMs,
        preregisteredClients: options.oauthPreregisteredClients,
      },
    });
    const providers = new ProvidersService({ settings, secrets, logger, media });
    const audit = new AuditService({ db: mainDb, clock });
    // 存储维护只对本机 SQLite 数据目录有意义：team-server 走 PostgreSQL、
    // 没有本机请求存档，扫 run_steps 全表毫无收益，因此非 SQLite 宿主不构造。
    const storage =
      mainDb.dialect === 'sqlite' && runsDb.dialect === 'sqlite'
        ? new StorageMaintenanceService({
            paths,
            mainDb,
            runsDb,
            audit,
            clock,
            logger,
          })
        : null;
    services.storage = storage;
    // D154 Bot Home: filesystem owner of `bots/{botId}/home/`. Constructed as
    // soon as runs / audit exist (gateway + approvals + Phase-4 RPC consume it).
    const botHome = new BotHomeService({ paths, runs, audit, clock });
    // D154 补充 3: a newly created Bot owns its home immediately (0700 + parent
    // guard). A hook failure must not fail `bots.create`; the startup backfill
    // below still covers anything created before this hook was attached.
    bots.attachBotCreatedHook((bot) => {
      try {
        botHome.ensure(bot.id);
      } catch (error) {
        logger.warn(
          { botId: bot.id, error: error instanceof Error ? error.message : String(error) },
          'bot home creation on bot create failed',
        );
      }
    });
    // D73 runtime auth: McpService ← registry (OAuth server tokens), interactive flows → registry.
    const appRuntime = createAppRuntime({ apps, mcp, secrets, audit, logger, clock, events });
    // D73 P1: tool-definition lock for every MCP server + persistent app-tool grants. The lock
    // registers each fresh tools/list (McpService) and filters what a Bot is offered.
    // D73 P1: the connector catalog + the exposure facade (catalog connections → synthesized
    // servers, risk overlay, Bot prompt sections). The tool lock reads catalog `toolPolicy`
    // through it, so it is declared first and filled right after the lock exists.
    // D104 P0b: builtin plugin loader — skill presets and (historically) the connector
    // catalog's bundled source. Since the marketplace conversion the app ships no
    // builtin plugins; the loader stays for dev/test overrides.
    const builtinPlugins = new BuiltinPlugins({ env, logger });
    const builtinConnectorSource = builtinPlugins.connectorSource();
    const connectorCatalog =
      options.connectorCatalog ??
      new ConnectorCatalog({
        logger,
        source: builtinConnectorSource,
        // D105：内置条目也带归属插件 id（插件圈定的连接管理网格依赖它）。
        sourceOwners: builtinConnectorSource.owners,
        // 测试构建且未显式指定内置插件目录 → 连接目录为空（与旧行为一致；判断
        // 变量换成 KEPCUP_BUILTIN_PLUGINS，原为旧连接器目录的环境变量）。
        ...(__KEPCUP_TEST_HOOKS__ === true && env.NODE_ENV === 'test' && !env.KEPCUP_BUILTIN_PLUGINS
          ? { source: { entries: [], iconsDir: null, iconPaths: new Map() } }
          : {}),
      });
    // 本机连接（todo/local-connector-authoring.md）：目录的第三个来源。无论目录是内部构造还是
    // 测试注入的，都在这里接上；冲突检查需要目录，所以事后互相接入。
    const localConnectors = new LocalConnectors({
      settings,
      clock,
      logger,
      events,
      auditor: appRuntime.auditor,
      store: apps.store,
      disconnector: appRuntime.disconnector,
      loopbackAllowlist: apps.loopbackAllowlist,
    });
    connectorCatalog.attachLocal(localConnectors);
    localConnectors.attachCatalog(connectorCatalog);
    // 本机条目的地址由 Bot 提供：其 MCP 流量同样走 SSRF 守卫（连接时校验解析地址、同源重定向）。
    // D104：插件登记的 server（http 端点）与其连接器条目同口径走守卫（纯谓词见 http-fetch-policy.ts）。
    const guardedMcpFetch = createGuardedMcpFetch(apps.loopbackAllowlist);
    mcp.attachHttpFetch(async (server) => {
      return (await useGuardedMcpFetch(server, { store: apps.store, catalog: connectorCatalog }))
        ? guardedMcpFetch
        : undefined;
    });
    const connectedAppsRef: { current?: ConnectedApps } = {};
    const toolLock = new ToolLockService({
      db: mainDb,
      clock,
      store: apps.store,
      logger,
      settings,
      catalogPolicyFor: async (connectionId) =>
        connectedAppsRef.current?.catalogPolicyFor(connectionId),
      onStatus: (payload) => events.emit('apps.connection_status', payload),
      hasTokens: async (connectionId) => (await apps.vault.getTokens(connectionId)) !== null,
      trustFirstList:
        __KEPCUP_TEST_HOOKS__ === true &&
        env.NODE_ENV === 'test' &&
        options.toolLockTrustFirstList === true,
    });
    mcp.attachToolLock(toolLock);
    const connectedApps = new ConnectedApps({
      store: apps.store,
      mcp,
      catalog: connectorCatalog,
      toolLock,
    });
    connectedAppsRef.current = connectedApps;
    // D73: Bot profiles may only authorize existing catalog connections (one per connector).
    // 授权流程尚未结算的行（`connecting`，含工具复核阶段）不是账号：写进 Profile 后流程一收尾
    // 就会留下删不掉的悬挂 id（`bots.update` 的校验会连带拒绝该 Bot 的其它修改）。
    bots.attachAppConnections({
      get: async (connectionId) => {
        const row = await apps.store.get(connectionId);
        return row !== null && row.status !== 'connecting' ? row : null;
      },
    });
    try {
      await toolLock.runBaseline();
    } catch (error) {
      // Retried on the next start; until then unmarked servers simply stay locked (fail-closed).
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'tool lock baseline failed',
      );
    }
    const appToolGrants = new AppToolGrants({ db: mainDb, clock });
    const gitRemoteGrants = new GitRemoteGrants({ db: mainDb, clock });
    // D73 P2 (design 29 §8.3): taint state for egress control; expired rows swept at start.
    const taint = new TaintService({ db: mainDb, clock, settings });
    await taint.sweepExpired();
    // Taint travels with a cross-bot handoff (design 29 §8.3, 不可被「转交」洗掉): A's task text
    // reaching the execution home taints (B, that conversation) — v2.3: the exchange
    // conversation where B actually works (v1 rows: B's DM); B's result reaching A's
    // conversation taints (A, that conversation). Group chats are covered by the
    // conversation-level check.
    // `onMoved` only guards against synchronous throws, so the listener stays
    // synchronous and logs the failure of the inheritance itself.
    delegations.onMoved((delegation) => {
      void (async () => {
        if (delegation.toConversationId === null) return;
        const fromA = {
          botId: delegation.fromBotId,
          conversationId: delegation.fromConversationId,
        };
        const toB = {
          botId: delegation.toBotId,
          conversationId: delegation.exchangeConversationId ?? delegation.toConversationId,
        };
        if (delegation.status === 'working') await taint.inherit(fromA, toB);
        else if (delegation.status === 'completed' && delegation.intent !== 'fyi') {
          await taint.inherit(toB, fromA);
        }
      })().catch((error) => {
        // Taint gates egress approvals, so a failed inheritance is an error,
        // not a warning; after close() there is no logger left to tell.
        if (servicesClosed.closed) return;
        try {
          logger.error(
            { error: error instanceof Error ? error.message : String(error) },
            'taint inheritance after a delegation move failed',
          );
        } catch {
          // Logger already torn down.
        }
      });
    });
    // D73 P1 (§5.4): catalog connections — the McpService's second server source, the catalog end of
    // the interactive flow (account identification, same-account reuse, first-connect tool review)
    // and connection management. Bot authorization goes through the bots domain layer.
    const appConnections = new AppConnectionsService({
      store: apps.store,
      vault: apps.vault,
      catalog: connectorCatalog,
      preregistered: apps.preregistered,
      toolLock,
      grants: appToolGrants,
      mcp,
      registry: appRuntime.registry,
      disconnector: appRuntime.disconnector,
      auditor: appRuntime.auditor,
      botGrants: createBotAppGrantWriter(bots, events),
      projectConnections: {
        purge: async (kind, refIds) => projects.purgeConnections(kind, refIds),
      },
      bots,
      settings,
      events,
      logger,
      clock,
    });
    mcp.attachConnections(appConnections.mcpSource());
    apps.flows.attachCatalogHost(appConnections.flowHost());
    // W3（D78）: user revocations (grants.revoke, MCP settings / bot selection)
    // interrupt the affected running tasks — TaskHost subscribes below.
    const revocations = new PermissionRevocations({
      onListenerError: (error) => warnQuietly('revocation listener failed', error),
    });
    const grants = new GrantsService({ db: mainDb, clock, revocations });
    // W8 共享浏览器资料：CRUD over settings.browserProfiles + the profile switch
    // (interrupt the bot's browser-using tasks, close its pages).
    const browserProfiles = new BrowserProfilesService({
      settings,
      bots,
      browser: services.browserRpc,
      clock,
      revocations,
      logger,
      publishBotUpdated: (bot) => events.emit('bot.updated', { bot }),
    });
    const allowlist = new AllowlistService({ db: mainDb, clock, osPlatform: process.platform });
    const workdirsService = new WorkdirsService({ db: mainDb, clock });

    // Port-B events travel on the same bus; the process entry forwards the
    // platform.* names to the main process (startCoreProcess wires this).
    // 全局无人值守模式已移除（其效果等价于把会话设为完全控制）。
    const permissionMode = new PermissionModeService({
      clock,
      logger,
      // 按对话持久化（main 0090）：启动载入、写入即落库，重启不回落 manual。
      store: new PermissionModeStore(mainDb),
      // 62.11 C14：授权级别上限（如禁用会脱离沙箱的 bypass）。缺省 = 无上限。
      ...(options.permissionCeiling !== undefined ? { ceiling: options.permissionCeiling } : {}),
      // Delegated work and board-card chats inherit the level of the
      // conversation they started from; a bot_direct run without a delegation
      // inherits the executing Bot's own direct chat (docs/design/13-permissions.md).
      resolveScope: createPermissionScopeResolver({ conversations, runs, delegations }),
      publish: (state) => events.emit('permissions.mode.changed', { state }),
    });
    // 委托第二轮机（2027-01-02）：bot_direct 配对会话里没有委派行的 bot_chat 轮
    // （message_bot 自由对话）及其按对端触发消息派生的任务（方向判定，审查 M1），
    // 执行方 B 按自身档位要弹卡时，回看发起方 A（配对的另一方 Bot）的权限档位——
    // A 为完全控制则按同一黑名单口径直接裁决（未命中黑名单放行、命中直接拒绝）。
    // B 自行 start_task 不继承对端档位。有委派行的 run 已由 resolveScope 继承发起
    // 对话的档位，这里不重复。无发起方归属返回 null，维持原流程。
    const delegatorPermission = createDelegatorPermissionResolver({
      conversations,
      runs,
      messages,
      delegations,
      permissionMode,
    });
    // 决策模型（第一个场景）：现有工具鉴权判定需要弹卡后，再问配置的决策模型
    // 是否真的需要弹卡（未配置 = 不参与；返回 null 时完全回退静态规则）。
    const permissionDecision = new PermissionDecisionService({
      settings,
      secrets,
      logger,
      decisionLog: new DecisionLog({
        filePath: path.join(paths.logsDir, DECISION_LOG_FILE_NAME),
      }),
    });
    // D152/2026-12-31: 完全控制（bypass）黑名单要过 SSH 围栏；effectivePluginSetFor
    // 在 gateway 装配段才赋值，这里晚绑定。
    let sshFenceActiveFor:
      | ((
          botId: string | null | undefined,
          conversationId: string | null | undefined,
        ) => Promise<boolean>)
      | null = null;
    const approvals = new ApprovalsService({
      db: mainDb,
      clock,
      ...(options.timers !== undefined ? { timers: options.timers } : {}),
      logger,
      paths,
      homeDir: os.homedir(),
      messages,
      conversations,
      bots,
      runs,
      // D154: the Bot Home exemption of the unattended / bypass data-directory
      // floor resolves the run's owning task through workdirRuntime, which is
      // constructed below — the closure binds lazily.
      owningTask: (identity) => workdirRuntime.owningTask(identity),
      // D154 补充 2: trusted home exemption of the unattended / bypass floor.
      botHomeTrusted,
      secrets,
      permissionMode,
      permissionDecision,
      delegatorPermission,
      // D152/2026-12-31: 完全控制（bypass）黑名单要过 SSH 围栏；effectivePluginSetFor
      // 在 gateway 装配段才定义，晚绑定。
      sshFence: {
        activeFor: async (identity) =>
          (await sshFenceActiveFor?.(identity.botId, identity.conversationId)) === true,
      },
      // Bound workdir path for decision-model context (lazy: workdirRuntime is
      // constructed below).
      workdirPath: async (identity) =>
        (await workdirRuntime.boundWorkdir(identity.conversationId, identity.botId))?.path ?? null,
      publish: (event, payload) => events.emit(event as never, payload as never),
      notify: (approval, description) => {
        // Fire-and-forget (ApprovalsDeps.notify is void): the bot-name lookup
        // can reject on a closed database, so give it an error exit.
        void (async () => {
          events.emit('platform.notify', {
            conversationId: approval.conversationId,
            title:
              approval.botId !== null ? ((await bots.get(approval.botId))?.name ?? '员工') : '员工',
            body: description,
          });
        })().catch((error) => {
          warnQuietly('approval notification failed', error);
        });
      },
      audit: (identity, action, detail) => {
        // Fire-and-forget (ApprovalsDeps.audit is void): a closed database must
        // not surface as an unhandled rejection.
        void (async () => {
          await audit.record(
            identity,
            action,
            JSON.parse(secrets.redact(JSON.stringify(detail))) as Record<string, unknown>,
          );
        })().catch((error) => {
          warnQuietly('approval audit failed', error);
        });
      },
      // W4: approval cards carry their tool call's ledger outcome (receipt).
      effects,
    });
    // D75 审查 H2: lease waits give their scheduler slot back (attached below).
    // D123: keys of domain-scoped write tasks decode to {root, patterns}.
    const leases = new SlotYieldingLeaseService(writeDomainKeysConflict);
    // D123 §5: in-memory claims, read by the gateway's write check and
    // written by TaskHost's claim/release tools.
    const taskClaims = new TaskClaimRegistry();
    // D140-4: worktree isolation (host-side git; readWorktreeMeta is used by
    // the gateway / sandbox on every command).
    const worktrees = new WorktreeService({ logger });
    const workdirRuntime = new WorkdirRuntime({
      db: mainDb,
      paths,
      clock,
      logger,
      workdirs: workdirsService,
      conversations,
      messages,
      runs,
      bots,
      grants,
      leases,
      // 62.11 C9：workdir 根约束（绑定与任务 cwd 只允许根之下）；roots[0] 也是
      // principalOps.provisionWorkdir 的建目录位置。缺省 = 不限制（现状）。
      ...(options.workdirRoots !== undefined ? { roots: options.workdirRoots } : {}),
      checkpoints: new CheckpointService({ paths, logger }),
      worktrees,
      publish: (event, payload) => events.emit(event, payload as never),
      // P11: binding changes retarget the network rules of open pages at once
      // (best-effort — the tools also re-send the context on every call).
      onBindingChanged: async (conversationId, allowLoopback) => {
        for (const botId of await conversations.memberBotIds(conversationId)) {
          services.browserRpc
            .setNetworkContext({ botId, conversationId, networkContext: { allowLoopback } })
            .catch(() => {
              // No open page for this pair (BROWSER_PAGE_CLOSED) or no host
              // yet (BROWSER_UNAVAILABLE): the next ensurePage re-syncs.
            });
        }
      },
    });
    // P06 environment manager: before the gateway (policy PATH) and the
    // orchestrator (request_environment + event delivery).
    // P07: 本地向量模型安装完成 → MemoryService 触发向量索引重建。Memory
    // 在 environment 之后构造，用可变引用回接（回调只在安装完成时触发，
    // 那时 memory 一定已赋值）。
    let memoryForEnv: MemoryService | null = null;
    const environment = new EnvManager({
      db: mainDb,
      paths,
      clock,
      logger,
      approvals,
      bots,
      conversations,
      settings,
      publish: (event, payload) => events.emit(event as never, payload as never),
      catalog: options.envCatalog ?? loadCatalogOverride(env) ?? ENV_CATALOG,
      env,
      onEmbeddingModelInstalled: async () => memoryForEnv?.handleEmbeddingModelInstalled(),
      ...(options.distroInstaller !== undefined
        ? { distroInstaller: options.distroInstaller }
        : process.platform === 'win32'
          ? {
              distroInstaller: createDistroToolchainInstaller(
                new WslSetup({ paths, runner: createWslRunner(env) }),
              ),
            }
          : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.envManagerHooks?.runSystemAction !== undefined
        ? { runSystemAction: options.envManagerHooks.runSystemAction }
        : {}),
      ...(options.envManagerHooks?.systemDetectionPath !== undefined
        ? { systemDetectionPath: options.envManagerHooks.systemDetectionPath }
        : {}),
    });
    // P12: in-distro toolchains join the WSL backend's policy PATH.
    distroToolchainPrefix = async () => environment.distroToolchainPathPrefix();
    // D73 P2 §6.5 MCPB bundles: runtimes come from the environment manager; installs started
    // from a conversation go through an `environment`-kind approval card (D41 rules).
    const envRuntimeResolver = envManagerRuntimeResolver(environment, options.platform);
    const mcpb = new McpbInstaller({
      paths,
      settings,
      secrets: {
        // Prototype methods need explicit forwarding; `hasValue` feeds replace mode
        // (plugin update keeps stored secrets for untouched sensitive fields).
        setValue: async (name, value) => secrets.setValue(name, value),
        removeByPrefix: async (prefix) => secrets.removeByPrefix(prefix),
        hasValue: async (name) => secrets.hasValue(name),
      },
      logger,
      homeDir: os.homedir(),
      audit,
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      resolveRuntime: (kind) => {
        const forced = __KEPCUP_TEST_HOOKS__ === true ? options.mcpbRuntimes?.[kind] : undefined;
        if (forced !== undefined) {
          return forced === null
            ? null
            : { command: forced.command, version: forced.version ?? null };
        }
        return envRuntimeResolver(kind);
      },
      requestApproval: (context, payload) =>
        new Promise<boolean>((resolve, reject) => {
          // The card is filed asynchronously; the decision itself arrives
          // later through the callback, so this stays a callback bridge. A
          // filing that fails must reject: otherwise the installer waits for
          // an approval that will never come.
          approvals
            .submitNonBlocking(
              {
                runId: '',
                botId: context.botId ?? null,
                conversationId: context.conversationId,
                loopType: 'host',
              },
              'environment',
              payload,
              (outcome) => resolve(outcome.decision === 'approved'),
            )
            .catch(reject);
        }),
      closeServer: (serverId) => mcp.closeServer(serverId),
      catalogEntry: async (slug) => connectorCatalog.get(slug),
    });
    // P12 红线：register the mountable directories once the domain services
    // exist (data home + bound workdirs + active grants).
    const mountRegistration: MountRegistration = {
      registeredWindowsPaths: async () => {
        const registered = new Set<string>([paths.home]);
        for (const boundPath of await workdirsService.allBoundPaths()) {
          registered.add(canonicalPath(boundPath));
        }
        for (const grantPath of await grants.listActivePaths())
          registered.add(canonicalPath(grantPath));
        return [...registered];
      },
    };
    for (const backend of [sandbox, sandboxEnhanced]) {
      if (backend !== null && 'setRegistration' in backend) {
        (backend as { setRegistration(registration: MountRegistration): void }).setRegistration(
          mountRegistration,
        );
      }
    }
    // P07 memory & profile domain: needs approvals (profile_change) and the
    // environment manager (system-initiated embedding-model request).
    const memory = new MemoryService({
      paths,
      provider,
      mainDb,
      runsDb,
      clock,
      logger,
      settings,
      secrets,
      // 厂商向量来源经媒体网关按适配器路由（百炼多模态/早期向量原生端点）。
      media,
      bots,
      conversations,
      messages,
      jobs,
      runs,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      environment,
      ...(options.memoryEmbedder !== undefined ? { embedderOverride: options.memoryEmbedder } : {}),
      approvals,
      ...(parseCurationDelayMs(env) !== undefined
        ? { curationDelayMs: parseCurationDelayMs(env) }
        : {}),
      ...(parseReflectionDebounceMs(env) !== undefined
        ? { reflectionDebounceMs: parseReflectionDebounceMs(env) }
        : {}),
      // 团队多成员部署（主体目录在场）：记忆写入校验按主体过滤可访问对话。
      ...(options.principals !== undefined ? { principalScoped: true } : {}),
      // P10 commitment linkage rides the internal event bus (start-types.ts).
      publish: (event, payload) => events.emit(event as never, payload as never),
    });
    memoryForEnv = memory;
    // P08 skills: registry first (the gateway needs readableDirs), the
    // importer afterwards (needs approvals + registry).
    const skills = new SkillsService({
      paths,
      db: mainDb,
      clock,
      logger,
      bots,
      publish: (event, payload) => events.emit(event as never, payload as never),
      jobs,
      environment: {
        depAvailable: async (dep) => environment.depAvailable(dep),
      },
      // P12: enhanced-sandbox availability for the effective verdicts.
      enhancedSandbox: {
        available: enhancedAvailability.available,
        installHint: enhancedInstallHint,
      },
    });
    const skillImporter = new SkillImporter({
      paths,
      clock,
      logger,
      approvals,
      skills,
      environment,
      // P12: the import card's compatibility verdict reflects the enhanced
      // backend state at scan time.
      enhancedSandbox: {
        available: enhancedAvailability.available,
      },
    });
    // Staged clones never survive a restart: pending approvals are cancelled
    // below (recoverInterrupted), so nothing can decide them anymore.
    skillImporter.sweepStaging();
    // 本机技能：只做静态扫描 + 物化到现有技能模型（启用时才写 bot_skills）。
    const localSkills = new LocalSkillsService({
      paths,
      db: mainDb,
      clock,
      logger,
      skills,
      bots,
      publish: (event, payload) => events.emit(event as never, payload as never),
      enhancedSandbox: {
        available: enhancedAvailability.available,
      },
    });
    // P09 wiki: before the gateway-independent orchestrator wiring; owns the
    // per-owner maintenance mutex, RPC reads and weekly lint scheduling (the
    // ingest/lint job runners consume it in jobs-runner).
    const wikiIndexes = new WikiIndexManager({
      paths,
      provider,
      clock: () => clock.now(),
      logger,
    });
    const wiki = new WikiService({
      paths,
      clock,
      logger,
      jobs,
      bots,
      conversations,
      indexFor: async (owner) =>
        owner.kind === 'bot'
          ? await memory.storeFor(owner.id)
          : await wikiIndexes.forProject(owner.id),
      publish: (event, payload) => events.emit(event as never, payload as never),
    });
    /**
     * 插件注册表的晚绑定 holder：gateway 装配（下方）先于 PluginRegistry 构造（config
     * 装配段），命令执行时才被 facade 闭包读取——与 pluginRegistryForSettings 同一模式。
     */
    let pluginRegistryForCommandEnv: PluginRegistry | null = null;
    /**
     * P2 注入模型：一次 (bot, conversation) 的有效启用集（`plugin_ids ∪ 项目叠加`），
     * 给网关 / 外部智能体权限桥的技能目录过滤用（与 orchestrator 的 #effectivePlugins
     * 同一套计算；这里按 run 身份现读，不进缓存）。恒返回集合——空集 = 未启用任何
     * 插件，其贡献不可见。
     */
    const effectivePluginSetFor = async (
      botId: string | null | undefined,
      conversationId: string | null | undefined,
    ): Promise<ReadonlySet<string>> => {
      if (botId === null || botId === undefined) return new Set();
      const bot = await bots.get(botId);
      if (bot === null) return new Set();
      const conversation =
        conversationId !== null && conversationId !== undefined
          ? await conversations.get(conversationId)
          : null;
      const overlay =
        conversation !== null && conversation.type === 'project'
          ? await projects.pluginsOf(conversation.id)
          : [];
      return effectivePluginIds(bot.profile, overlay);
    };
    sshFenceActiveFor = async (botId, conversationId) =>
      isSshFenceActive(await effectivePluginSetFor(botId, conversationId));
    const gateway = new ToolGateway({
      paths,
      sandbox,
      // D123 §5: task runtime claims, shared with TaskHost.
      claims: taskClaims,
      // P12: enhanced-level routing (Lima/Podman) for skills declaring
      // `sandbox: enhanced` — the routing predicate asks the skills service.
      enhanced: sandboxEnhanced ?? undefined,
      enhancedRouting: {
        requiredForBot: async (botId) => skills.enhancedSandboxRequired(botId),
      },
      audit,
      secrets,
      logger,
      approvals,
      grants,
      allowlist,
      permissionMode,
      workdirs: workdirRuntime,
      // D154: Bot Home path guard (structurally typed; the gateway does not
      // import the domain service).
      botHome,
      // D154 补充 2: home trust mode (read only for paths inside the home).
      botHomeTrusted,
      environment: {
        toolchainPathPrefix: async (platform) => environment.toolchainPathPrefix(platform),
        toolchainsRoot: () => paths.toolchainsDir,
        noteToolchainUse: async () => environment.noteToolchainUse(),
        // 插件命令环境（config.fields[].env）：与技能目录过滤同一套启用集算法，
        // 逐命令现读——commandEnvFor 负责取值（非敏感 config_json / 敏感 secrets
        // 解密）并把注入值登记进 redact 名单。holder 未挂上（极端时序）= 空环境。
        commandEnv: async (identity) =>
          (await pluginRegistryForCommandEnv?.commandEnvFor(
            await effectivePluginSetFor(identity.botId, identity.conversationId),
          )) ?? {},
      },
      skills: {
        // P2 注入模型：沙箱 / 文件工具的可读技能目录与 <skills> 段同源过滤（BR-P08-003）。
        readableDirs: async (botId, conversationId) =>
          skills.readableDirs(botId, await effectivePluginSetFor(botId, conversationId)),
      },
      // D152 SSH 围栏：只看 effective 插件集（`plugin_ids ∪ 项目叠加`），与宿主是否
      // 装配了 SSH 服务无关——`sshOps: false`（team / 测试宿主）时围栏
      // 仍然生效（安全侧：Bot 启用了插件就按围栏处理，不因宿主没装配而放开直连）。
      sshFence: {
        activeFor: async (identity) =>
          isSshFenceActive(await effectivePluginSetFor(identity.botId, identity.conversationId)),
      },
      // W5: risk re-resolved at call time from the server's current tool
      // annotations; policy / autoApprove re-read from settings. A server the
      // user switched off, or the bot no longer selects, is refused (enabled
      // false) so running tasks stop calling it.
      appGrants: appToolGrants,
      gitRemoteGrants,
      taint,
      mcpToolDecision: async ({ botId, conversationId, serverId, toolName, signal }) => {
        // D73 P1: a catalog connection's tool (server id = connection id). Same gates as a
        // custom server — the bot must have the connection selected, the connection must be
        // in a usable state — plus the tool lock and the catalog risk overlay.
        // 纵深防御注记：插件贡献连接器在注入侧（ConnectedApps.forBot）按属主插件 ∈ 启用集
        // 过滤，这里未复核属主——当前不可达（工具不在本轮索引里就无从发起；插件停用时
        // connectors projector 会把连接行置 disabled，isExposableStatus 同拒），若未来
        // 出现绕过注入面的调用入口需补同一判定。
        const appView = await connectedApps.view(serverId);
        if (appView !== null) {
          const appServer = (await mcp.serverFor(serverId)) ?? null;
          const selectedByBot =
            botId !== null &&
            ((await bots.get(botId))?.profile.runtime.app_connection_ids.includes(serverId) ??
              false);
          const denied: McpToolDecision = {
            risk: 'destructive',
            riskSource: 'default',
            approval: 'ask',
            approvalSource: 'default',
            enabled: false,
          };
          if (
            appServer === null ||
            !selectedByBot ||
            !isExposableStatus(appView.connection.status)
          ) {
            return denied;
          }
          const base = await mcp.resolveRisk(
            appServer,
            toolName,
            signal !== undefined ? { signal } : {},
          );
          const appDecision = (await connectedApps.decisionFor(serverId, toolName, base)) ?? denied;
          return (await mcp.toolApproved(appServer, toolName))
            ? appDecision
            : { ...appDecision, enabled: false };
        }
        const server = (await settings.get()).mcpServers.find((entry) => entry.id === serverId);
        // P2 注入模型口径收口：调用侧与注入侧（McpService.serversForBot）共用 serverForBot
        // 判定——插件贡献 server 按「应用级 enabled ∧ 插件 ∈ 有效启用集」放行（插件是唯一
        // 注入单位，Bot 详情添加即授权，不读 mcp_server_ids）；实例 server 在插件启用之上
        // 仍要求 mcp_server_ids 勾选；手动 / 独立 MCPB 维持勾选。启用集按 run 身份现读
        // （含项目叠加），与 <skills> / 沙箱目录过滤同源——两侧口径永不分叉。
        const selectedIds =
          botId !== null && botId !== undefined
            ? ((await bots.get(botId))?.profile.runtime.mcp_server_ids ?? [])
            : [];
        if (
          server === undefined ||
          !serverForBot(server, selectedIds, await effectivePluginSetFor(botId, conversationId))
        ) {
          return {
            risk: 'destructive',
            riskSource: 'default',
            approval: 'ask',
            approvalSource: 'default',
            enabled: false,
          };
        }
        const risk = await mcp.resolveRisk(
          server,
          toolName,
          signal !== undefined ? { signal } : {},
        );
        const decision = decideMcpTool(server, toolName, risk);
        // D73 P1: a tool whose definition is unreviewed (new / changed since it was offered, e.g.
        // mid-run) is not callable — same refusal as a tool the user switched off.
        return (await mcp.toolApproved(server, toolName))
          ? decision
          : { ...decision, enabled: false };
      },
    });

    // --- turn / task loop machinery ----------------------------------------
    const effectRecorder = createEffectRecorder({
      store: effects,
      redact: (text) => secrets.redact(text),
      logger,
      mcpRiskOf: async (serverId, toolName) =>
        (await connectedApps.decisionFor(serverId, toolName, mcp.riskOf(serverId, toolName)))
          ?.risk ?? mcp.riskOf(serverId, toolName).risk,
      // W4: a settled row linked to an approval refreshes that card's receipt.
      onSettled: async (effect) => {
        if (effect.approvalId !== null) await approvals.publishEffect(effect.approvalId);
      },
      // W4 复查 B1: only a hand-made refusal makes a denied row a duplicate.
      userDeniedApprovals: async (ids) => approvals.userDeniedIds(ids),
    });
    // D145 M2（Phase B）：codemode worker 上限。pi 全进程共享 worker 池（缺省 2，
    // 每次 codemode 调用时读 env）——脚本等审批期间占着 worker，并行任务各自跑
    // 脚本时 2 个上限会让第 3 个脚本排队 60 秒后失败。按任务并发上限（设置
    // general.task-concurrency 的全局值，默认 TASK_CONCURRENCY_GLOBAL=8）取值：
    // codemode 只进任务 run（O2），加上同 run 嵌套的子代理 / 组件制作 run（不另占
    // 调度名额），同时跑的 codemode 脚本数不超过全局并发上限。已显式设置的 env
    // 不覆盖；pi 每次调用都重读 env，设置改动时同步写回（见 settings.changed
    // 的 general.task-concurrency 分支）即生效。
    const codemodeWorkersExplicit =
      env.PI_CODEMODE_MAX_WORKERS !== undefined ||
      process.env.PI_CODEMODE_MAX_WORKERS !== undefined;
    const syncCodemodeWorkerLimit = (globalLimit: number): void => {
      if (codemodeWorkersExplicit) return;
      const value = String(globalLimit);
      env.PI_CODEMODE_MAX_WORKERS = value;
      process.env.PI_CODEMODE_MAX_WORKERS = value;
    };
    if (codemodeWorkersExplicit) {
      // 显式设置的 env（宿主注入 / 用户环境）照旧透传给 pi。
      process.env.PI_CODEMODE_MAX_WORKERS ??= env.PI_CODEMODE_MAX_WORKERS;
    } else {
      syncCodemodeWorkerLimit((await settings.get()).taskConcurrency.global);
    }
    // 厂商限流 / 并发上限错误通知：模型请求最终失败（重试耗尽 / fail-fast）时弹
    // app.notice（level=error），同一厂商 60 秒内只弹一条。
    const rateLimitNotifier = new ModelRateLimitNotifier({
      publish: publishAppNotice,
      resolveProviderName: async (providerId) =>
        (await settings.get()).modelProviders.find((provider) => provider.id === providerId)
          ?.name ?? providerId,
    });
    const engine = new PiEngine({
      settings,
      secrets,
      logger,
      modelRetry: modelRetryPolicyFromEnv(env),
      effects: effectRecorder,
      notifyRateLimit: (event) => {
        rateLimitNotifier.notify(event);
      },
    });
    // D72 外部智能体引擎：进程懒启动，未被 Bot 选用时不产生任何子进程。
    const agentCatalog = effectiveAgentCatalog(extraAgentEntries);
    // D72 P4: installs land in toolchains/agents/{id}@{version}; npx agents
    // run on the environment manager's Node (installed on demand).
    // AgentInstaller.invocation / systemInvocation 是同步 API（domain/agents.ts 的
    // 启动路径依赖它同步返回），而 env_installs 是异步读：启动时取一次快照。
    const installedNodeRow = await environment.activeRowFor('node');
    const installedNodeBinDir =
      installedNodeRow !== null ? environment.binDirsForRow(installedNodeRow)[0] : undefined;
    const installedNodeSnapshot =
      installedNodeBinDir !== undefined
        ? nodeRuntimeFromBinDir(installedNodeBinDir, process.platform).node
        : null;
    const agentInstaller = new AgentInstaller({
      logger,
      toolchainsDir: paths.toolchainsDir,
      downloadsDir: paths.cacheDownloadsDir,
      npmCacheDir: paths.cacheNpmDir,
      nodeRuntime: async () =>
        nodeRuntimeFromBinDir(await environment.ensureToolchain('node'), process.platform),
      installedNode: () => installedNodeSnapshot,
    });
    let agentsService: AgentsService | null = null;
    const agentHost = new AgentHost({
      logger,
      redact: (text) => secrets.redact(text),
      appVersion: options.appVersion ?? '0.0.0',
      // AgentsService resolves installs / system CLIs, injects API keys and
      // honours the agentLaunch test seam itself. It is assigned right below,
      // before any acquire can happen; its errors (not installed …) propagate.
      resolveLaunch: async (entry) => agentsService!.resolveLaunch(entry),
      ...(options.agentSpawn !== undefined ? { spawn: options.agentSpawn } : {}),
      dataHome: paths.home,
      stateDirFor: (agentId) => agentStateDir(paths, agentId),
      processCwdFor: (agentId) => ensureAgentProcessCwd(paths, agentId),
      loadUserConfigFor: async (agentId) =>
        (await settings.get()).agents[agentId]?.loadUserConfig === true,
      reuseLocalAuthFor: async (agentId) =>
        (await settings.get()).agents[agentId]?.reuseLocalAuth === true,
    });
    // D72 宿主 MCP 桥（127.0.0.1 随机端口）：外部 Agent run 的宿主工具经它注入；
    // 随 core 启停（关闭见 close()）。
    const hostBridge = new HostMcpBridge({
      logger,
      appVersion: options.appVersion ?? '0.0.0',
      audit: async (identity, action, detail) => gateway.audit(identity, action, detail),
      effects: effectRecorder,
    });
    try {
      await hostBridge.start();
    } catch (error) {
      // The core (and built-in bots) must still come up; agent runs that need
      // host tools fail with a readable reason (engine checks bridge.running).
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'host mcp bridge failed to start',
      );
    }
    // D72 P3 权限桥：外部 Agent 的 request_permission 分级 + agent_tool 审批卡。
    const agentPermissions = new AgentPermissionBridge({
      paths,
      taint,
      taintGuardEnabled: async () => (await settings.get()).apps.taintGuard,
      gateway,
      approvals,
      grants,
      allowlist,
      // P2 注入模型：外部 Agent 的技能目录同样按有效启用集过滤（与 <skills> 段同源）。
      skillDirs: async (botId, conversationId) =>
        skills.readableDirs(botId, await effectivePluginSetFor(botId, conversationId)),
      // D154 补充 2: home trust mode (writes / command exemptions).
      botHomeTrusted,
      redact: (text) => secrets.redact(text),
      // D75 审查 M2: the bound workdir when this run does not hold its lease.
      unleasedWorkdir: async (identity) => {
        const workdir = await workdirRuntime.boundWorkdir(identity.conversationId, identity.botId);
        if (workdir === null || workdir.status !== 'available') return null;
        return workdirRuntime.holdsLease(identity, workdir.path) ? null : workdir.path;
      },
      logger,
    });
    const externalEngine = new ExternalAgentEngine({
      host: agentHost,
      bridge: hostBridge,
      permissions: agentPermissions,
      catalog: () => agentCatalog,
      logger,
    });
    services.agents = { catalog: () => agentCatalog, host: agentHost, bridge: hostBridge };
    agentsService = new AgentsService({
      settings,
      secrets,
      bots,
      host: agentHost,
      installer: agentInstaller,
      catalog: () => agentCatalog,
      logger,
      publish: (event, payload) => events.emit(event, payload),
      appVersion: options.appVersion ?? '0.0.0',
      workDir: path.join(paths.cacheDir, 'agent-probe'),
      dataHome: paths.home,
      stateDirFor: (agentId) => agentStateDir(paths, agentId),
      processCwdFor: (agentId) => ensureAgentProcessCwd(paths, agentId),
      ...(agentLaunch !== undefined
        ? { launchOverride: (entry: AgentCatalogEntry) => agentLaunch(entry) ?? null }
        : {}),
      ...(options.agentSpawn !== undefined ? { spawn: options.agentSpawn } : {}),
      onConcurrencyChanged: async () =>
        services.scheduler?.setConcurrency((await settings.get()).providerConcurrency),
    });
    services.agentsService = agentsService;
    // 后台调用路由（2026-11 修订）：恒内置——外部智能体只驱动任务。
    const llmRouter = new LlmRouter({ settings, bots, builtin: engine });
    services.llmRouter = llmRouter;
    // 扩展中心 → 我的 → 待投稿：本地投稿条目落盘 + core 托管的后台预审（离开界面不中断）。
    const submissionDrafts = new PluginSubmissionDrafts({
      file: paths.pluginSubmissionDraftsPath,
      precheck: (filePath, signal) =>
        precheckPluginSubmission(filePath, {
          signal,
          resolveRoute: async () => await llmRouter.resolveDefault('plugin_review'),
        }),
      emit: (payload) => events.emit('plugins.submission.draft', payload),
      logger,
      clock,
    });
    await submissionDrafts.init();
    services.submissionDrafts = submissionDrafts;
    // D72: `agent:{id}` limits follow features.parallelSessions (unverified
    // agents run one session at a time, overrides clamped — design 28 §7).
    const scheduler = new Scheduler(logger, {
      agentConcurrency: (agentId, config) => {
        const entry = agentCatalog.find((candidate) => candidate.id === agentId);
        return entry === undefined ? 1 : agentConcurrency(config, entry);
      },
    });
    leases.attachScheduler(scheduler);
    // P10: the schedule service is constructed after the orchestrator (it
    // delivers through the orchestrator's mailboxes); the tool facade
    // delegates lazily.
    let scheduleService: ScheduleService | null = null;
    // D90: the workbench todo service is constructed after the orchestrator and the schedule
    // service; the orchestrator's delivery tracking reaches it through this lazy facade.
    let todoService: TodoService | null = null;
    let boardService: BoardService | null = null;
    let lifecycleForBoard: { deleteConversation(id: string): Promise<void> } | null = null;
    // 分组负责人跨成员操作（删除成员）：lifecycle 晚绑定（orchestrator 先构造）。
    const groupLeaderLifecycleRef: { current: GroupLeaderLifecycle | undefined } = {
      current: undefined,
    };
    const todoFacade: OrchestratorTodoFacade = {
      titleOf: async (todoId) => (await todoService?.titleOf(todoId)) ?? null,
      settleDelivered: async (todoRunId, resultMessageId) => {
        if (resultMessageId !== null)
          await todoService?.settleDelivered(todoRunId, resultMessageId);
      },
      settleUnclaimed: async (todoRunId) => todoService?.settleUnclaimed(todoRunId),
      settleFailed: async (todoRunId, outcome) => todoService?.settleFailed(todoRunId, outcome),
    };
    // D90: the butler's workbench tools + <workbench> section (lazy: the services are built after
    // the orchestrator; the butler check is the host's second look at the caller).
    let memoService: MemoService | null = null;
    // 工作台待办清单（「待办」tab）：所有 Bot、对话轮与任务轮都有的 checklist_* 工具。
    let checklistService: ChecklistService | null = null;
    const checklistFacade: ChecklistToolFacade = {
      list: async (filter) => checklistService!.list(filter),
      create: async (input) => checklistService!.create(input),
      update: async (id, patch, caller) =>
        checklistService!.update(id, patch, { source: 'bot', ...caller }),
      setDone: async (id, done, caller) =>
        checklistService!.setDone(id, done, { source: 'bot', ...caller }),
      delete: async (id, caller) => checklistService!.delete(id, { source: 'bot', ...caller }),
      listFeedback: async (itemId, ownerPrincipalId) =>
        checklistService!.listFeedback(itemId, ownerPrincipalId),
      addFeedback: async (itemId, content, caller) =>
        checklistService!.addFeedback(itemId, content, { source: 'bot', ...caller }),
    };
    // Bot OKR（右栏任务 tab 顶部）：所有 Bot、对话轮与任务轮都有的 okr_* 工具。
    let okrService: OkrService | null = null;
    const okrFacade: OkrToolFacade = {
      list: async (input) => okrService!.list(input),
      create: async (input) => okrService!.create(input),
      update: async (id, patch, ownerPrincipalId, botId) =>
        okrService!.update(id, patch, ownerPrincipalId, botId),
      delete: async (id, ownerPrincipalId, botId) =>
        okrService!.delete(id, ownerPrincipalId, botId),
      addKeyResult: async (goalId, title, ownerPrincipalId, botId) =>
        okrService!.addKeyResult(goalId, title, ownerPrincipalId, botId),
      updateKeyResult: async (keyResultId, patch, ownerPrincipalId, botId) =>
        okrService!.updateKeyResult(keyResultId, patch, ownerPrincipalId, botId),
      deleteKeyResult: async (keyResultId, ownerPrincipalId, botId) =>
        okrService!.deleteKeyResult(keyResultId, ownerPrincipalId, botId),
    };
    const workbenchTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const workbenchFacade: WorkbenchToolFacade = {
      isButler: async (botId) => (await bots.get(botId))?.systemRole === 'butler',
      // 62.11 C13：工具的创建 / 读写带当前运行主体的归属（tools 层传入）。
      listTodos: async (filter) => todoService!.list(filter),
      getTodo: async (id) => (await todoService!.get(id)).todo,
      createTodo: async (input) => todoService!.create(input),
      updateTodo: async (id, input) =>
        todoService!.update(id, input, input.ownerPrincipalId ?? null),
      startTodo: async (id, actor, ownerPrincipalId) =>
        todoService!.start(id, actor, ownerPrincipalId ?? null),
      completeTodo: async (id, ownerPrincipalId) =>
        todoService!.complete(id, 'user', ownerPrincipalId ?? null),
      cancelTodo: async (id, ownerPrincipalId) =>
        todoService!.cancel(id, 'user', ownerPrincipalId ?? null),
      listMemos: async (filter) => memoService!.list(filter),
      createMemo: async (input) => memoService!.create(input),
      updateMemo: async (id, patch, ownerPrincipalId) =>
        memoService!.update(id, patch, ownerPrincipalId ?? null),
      deleteMemo: async (id, ownerPrincipalId) => memoService!.delete(id, ownerPrincipalId ?? null),
      describeWhen: (row) => scheduleService!.describeWhen(row),
      isTainted: async (botId, conversationId) => taint.isTainted(botId, conversationId),
      now: () => clock.now(),
      describeTime: (ms) => describeTime(ms, clock.now(), workbenchTimeZone),
      contextSection: async () => {
        if (todoService === null || memoService === null) return '';
        return buildWorkbenchSection({
          todos: await todoService.list({
            statuses: ['draft', 'scheduled', 'in_progress', 'delivered'],
          }),
          memos: await memoService.list(),
          now: clock.now(),
          timeZone: workbenchTimeZone,
        });
      },
    };
    const scheduleFacade: ScheduleToolFacade = {
      // 62.11 C13：工具创建的排期带当前运行主体的归属（tools 层传入）。
      createFromWhen: async (input) => scheduleService!.createFromWhen(input),
      validateWhen: (when, timezone) => scheduleService!.validateWhen(when, timezone),
      describeWhen: (row) => scheduleService!.describeWhen(row),
      fireabilityWarnings: async (row) => scheduleService!.fireabilityWarnings(row),
      listForBotInConversation: async (botId, conversationId) =>
        scheduleService!.listForBotInConversation(botId, conversationId),
      cancelOwn: async (botId, scheduleId, ownerPrincipalId) =>
        scheduleService!.cancelOwn(botId, scheduleId, ownerPrincipalId ?? null),
      createOffer: async (input) => scheduleService!.createOffer(input),
      contextSection: async (botId, conversationId) =>
        (await scheduleService?.contextSection(botId, conversationId)) ?? '',
      displayTitle: async (scheduleId) => (await scheduleService?.displayTitle(scheduleId)) ?? null,
      validateWorkflowAction: async (input) => await orchestrator.validateWorkflowRun(input),
    };
    // W7: the watch service is constructed after the orchestrator (alerts
    // wake turns through its mailboxes); the tool facade delegates lazily.
    let watchService: WatchService | null = null;
    // D146: constructed after the orchestrator (trigger wakes go through its mailboxes).
    let triggerService: TriggerService | null = null;
    let mailService: MailService | null = null;
    // D88: the handover host is constructed after mail / schedules (its adapters use
    // them); the butler's tools reach it through this lazy facade.
    let handoverHost: HandoverHost | null = null;
    const handoverFacade: HandoverToolFacade = {
      inspect: async (identity, input) => handoverHost!.inspect(identity, input),
      propose: async (identity, input) => handoverHost!.propose(identity, input),
      validateRoutineWhen: (when, timezone) => handoverHost!.validateRoutineWhen(when, timezone),
      modelOptions: async () => (await handoverHost?.modelOptions()) ?? [],
    };
    const watchFacade: OrchestratorWatchFacade = {
      // 62.11 C13：工具创建的监看带当前运行主体的归属（tools 层传入）。
      create: async (input) => watchService!.create(input),
      listForBotInConversation: async (botId, conversationId) =>
        watchService!.listForBotInConversation(botId, conversationId),
      stopOwn: async (botId, conversationId, watchId, ownerPrincipalId) =>
        watchService!.stopOwn(botId, conversationId, watchId, ownerPrincipalId ?? null),
      contextSection: async (botId, conversationId) =>
        (await watchService?.contextSection(botId, conversationId)) ?? '',
      renderContextLine: async (message) =>
        (await watchService?.renderContextLine(message)) ?? '（监看记录已清理）',
    };
    const triggerFacade: OrchestratorTriggerFacade = {
      create: async (input) => triggerService!.create(input),
      listForBotInConversation: async (botId, conversationId) =>
        triggerService!.listForBotInConversation(botId, conversationId),
      cancelOwn: async (botId, conversationId, triggerId) =>
        triggerService!.cancelOwn(botId, conversationId, triggerId),
      describe: (row) => triggerService!.describe(row),
      fireabilityWarnings: async (botId, conversationId) =>
        triggerService!.fireabilityWarnings(botId, conversationId),
      contextSection: async (botId, conversationId) =>
        (await triggerService?.contextSection(botId, conversationId)) ?? '',
      validateWorkflowAction: async (input) => await orchestrator.validateWorkflowRun(input),
    };
    // D73 P3 §7.5: MCP Apps cards (tool results with `_meta.ui.resourceUri`) + UI-initiated calls.
    const appUi = new McpAppUiService({
      mcp,
      gateway,
      messages,
      publishMessage: (message) =>
        events.emit('message.created', { conversationId: message.conversationId, message }),
      appContextFor: async (serverId) => {
        const view = await connectedApps.view(serverId);
        return view === null ? undefined : connectedApps.contextOf(view);
      },
      // 本机连接 / developer 分级的条目声明 `ui: false`：不渲染它们返回的界面（评审 A4）。
      uiAllowed: async (serverId) => {
        const view = await connectedApps.view(serverId);
        return (
          view === null ||
          (view.tier !== 'developer' && !(await connectorCatalog.isLocal(view.slug)))
        );
      },
      secrets,
      shell: services.shellRpc,
      clock,
      logger,
    });
    // D73 P3: a closed / removed / disconnected app's UI resources die with it (pending approvals cancelled).
    mcp.onServerClosed((serverId) => appUi.store.invalidateServer(serverId));

    // D81 Bot 自制交互组件：任务工具落库发卡 + 沙箱资源登记（复用 kepcup-app:// 管线）。
    const widgetService = new WidgetService({
      db: mainDb,
      paths,
      messages,
      publishMessage: (message) =>
        events.emit('message.created', { conversationId: message.conversationId, message }),
      secrets,
      shell: services.shellRpc,
      // 组件查询模板只在独立只读子进程里执行（时限 / 内存上限，设计 32 §6.1）。
      queryRunner: new WidgetQueryRunner({
        database: { path: paths.mainDbPath, key: deriveKey(masterKey, KEY_INFO.mainDb) },
        logger,
      }),
      clock,
      logger,
    });

    // D87 组件制作 loop：widget_craft 的宿主状态机（阶段 run 嵌套在任务 run 下，交付凭检查回执）。
    // S2 预览宿主由主进程经端口 B 绑定（`widgetPreview.run`）；未绑定（无界面装配）时 S2 记
    // skipped，交付为「未经运行验证」。
    const widgetCraft = new WidgetCraftService({
      engine,
      router: llmRouter,
      settings,
      bots,
      runs,
      usage,
      secrets,
      widgets: widgetService,
      paths,
      logger,
      clock,
      publishRunStatus: (run) => events.emit('run.status', { run }),
      // 审查模型可用性：厂商在、有 key、模型登记了（换了厂商 / 删了 key 时退回制作的模型）。
      modelUsable: async (modelRef) => {
        const slash = modelRef.indexOf('/');
        if (slash <= 0) return false;
        const providerId = modelRef.slice(0, slash);
        const modelId = modelRef.slice(slash + 1);
        try {
          const provider = (await providers.list()).find((info) => info.id === providerId);
          return (
            provider !== undefined &&
            provider.hasKey &&
            provider.models.some((m) => m.id === modelId)
          );
        } catch {
          return false;
        }
      },
      preview: (opts) =>
        createWidgetPreviewRunner({
          rpc: services.widgetPreviewRpc,
          screenshots: opts.screenshots,
        }),
      // D112 P3（55 §11）：修改已有微应用时 SPEC 先读最近 24h 运行时诊断。
      readDiagnostics: async (botId, widgetId) => {
        const store = services.microAppStore;
        if (store === null) return null;
        const owned = (await widgetService.listForBot(botId)).some(
          (item) => item.widgetId === widgetId,
        );
        if (!owned) return null;
        const read = await store.diagnosticsRead(widgetId);
        if (read.entries.length === 0) return null;
        const lines = read.entries
          .slice(0, 8)
          .map(
            (entry) =>
              `- [v${entry.version}] ${entry.code} ×${entry.count}（${entry.phase}）${entry.detail}`,
          );
        return [
          ...lines,
          ...(read.truncated
            ? ['-（更多条目省略；可用 micro_app_diagnostics_read 工具看全量）']
            : []),
        ].join('\n');
      },
      // GATE 的 app.capability-unavailable（55 §11）：宿主缺配置的能力提前标出 + 设置深链。
      capabilityAvailability: async (capability) => {
        if (capability === 'ai.chat') {
          const ai = services.microAppAi;
          if (ai === null || !(await ai.modelAvailable())) {
            return { available: false, reason: '没有可用的内置模型（未配置模型）' };
          }
          return { available: true };
        }
        if (capability === 'media.listen' || capability === 'media.speak') {
          const media = services.media;
          if (media === null) return { available: false, reason: '媒体模块未就绪' };
          const kind = capability === 'media.listen' ? 'asr' : 'tts';
          if (!(await media.capabilityConfigured(kind))) {
            return {
              available: false,
              reason: kind === 'asr' ? '未配置语音识别（ASR）模型' : '未配置语音合成（TTS）模型',
            };
          }
          return { available: true };
        }
        return undefined;
      },
    });
    try {
      widgetCraft.sweepDrafts();
    } catch (error) {
      logger.warn({ error: String(error) }, 'widget draft sweep failed');
    }

    // D112 P2 微应用数据面：collections / context.update 摘要 / 运行时诊断 / 审计。
    const microAppStore = new MicroAppStore({
      db: mainDb,
      clock,
      logger,
      appendMessage: async (input) =>
        messages.append({
          conversationId: input.conversationId,
          senderType: input.senderType,
          kind: input.kind,
          text: input.text,
        }),
      publishMessage: (message) =>
        events.emit('message.created', { conversationId: message.conversationId, message }),
    });
    try {
      await microAppStore.pruneDiagnostics();
    } catch {
      // 启动修剪失败不阻塞（下次记录时还会顺带做）。
    }

    // D112 微应用模型网关：ai.chat / ai.session 的 core 侧（上下文隔离 / 流式 / 三级
    // 预算 / 记账归 widgets.bot_id）。流式增量经 `micro-app.stream` 事件回渲染端桥宿主。
    const microAppAi = new MicroAppAiGateway({
      db: mainDb,
      resolveContext: async (resourceId) => widgetService.microAppContextOf(resourceId),
      settings,
      secrets,
      engine,
      bots,
      usage,
      emitStream: (event) => events.emit('micro-app.stream', event),
      clock,
      logger,
      notifyRateLimit: (event) => {
        rateLimitNotifier.notify(event);
      },
    });

    // 对话内应用设置（todo/conversational-app-setup.md）：目录适配器 + 三个工具 + 设置卡的宿主。
    // 设置卡落定后经 orchestrator 唤醒出卡 Bot（晚绑定：orchestrator 在下面构造）。
    // Bot 条目写入与 `bots.update` RPC 同一个 applyBotProfileUpdate（校验、中断任务、收回授权）。
    const settingsPermissionEffects = createPermissionEffects({
      revocations,
      publish: (event, payload) => events.emit(event as never, payload as never),
      listBots: async () => bots.listActive(),
      mcpRiskOf: (serverId, toolName) => mcp.riskOf(serverId, toolName).risk,
      mcpKnownTools: (serverId) => mcp.knownToolNames(serverId),
      // D152 4B 审查 P1：ssh-ops 从某个 Bot 的启用集移除时撤销它的 SSH 能力。晚绑定：
      // SSH 服务在本函数后段才构造；撤销事件与 tasks.interrupted 由服务内部的
      // emitRevocation 包装发布。
      revokeSsh: async (botId) => (await services.sshHosts?.revokeForBotCapability(botId)) ?? 0,
    });
    // 定时 / 监看服务同样在下面才构造；这里先占位，构造完再换上只回条数的读法。
    const linkCounts = {
      schedules: (_botId: string): Promise<number> => Promise.resolve(0),
      watches: (_botId: string): Promise<number> => Promise.resolve(0),
      triggers: (_botId: string): Promise<number> => Promise.resolve(0),
    };
    // 插件注册表在设置宿主之后才构造（它依赖 MCP 撤销效果）；`mail.plugin` 适配器经这个
    // 晚绑定引用读已安装插件，构造完立即赋值（同 remoteHub 的做法）。
    let pluginRegistryForSettings: PluginRegistry | null = null;
    // P4-M2：实例服务同样晚绑定（构造在设置宿主之后）；`mcp.instance` 适配器用它列实例概要。
    let pluginInstancesForSettings: PluginInstanceService | null = null;
    const settingsCatalog = new SettingsCatalogHost({
      db: mainDb,
      messages,
      clock,
      logger,
      lock: new SettingsWriteLock(),
      settings,
      secrets,
      providers,
      bots,
      plugins: {
        list: async () => (await pluginRegistryForSettings?.list()) ?? [],
        instances: async (pluginId) => (await pluginInstancesForSettings?.list(pluginId)) ?? [],
      },
      mail: { list: async () => (await mailService?.list()) ?? [] },
      botProfiles: {
        apply: async (botId, profile) =>
          applyBotProfileUpdate(
            {
              bots,
              settings,
              agentCatalog: () => agentCatalog,
              browserProfiles,
              effects: settingsPermissionEffects,
              publish: (event, payload) => events.emit(event as never, payload as never),
            },
            botId,
            profile,
          ),
      },
      mcpServers: {
        revokeChanges: (previous, next) =>
          settingsPermissionEffects.revokeMcpServerChanges(previous, next),
      },
      conversations,
      projects: {
        update: async (conversationId, patch) => {
          await projects.update(conversationId, patch);
        },
        setLead: async (conversationId, botId) => {
          await projects.setLead(conversationId, botId);
        },
      },
      workdirs: {
        get: async (id) => workdirsService.get(id),
      },
      appConnections: {
        list: async () => appConnections.catalogConnectionOptions(),
        peekTool: async (connectionId, toolName) =>
          appConnections.peekCatalogTool(connectionId, toolName),
      },
      agentCatalog: () => agentCatalog,
      agentOptions: (agentId) => agentsService.optionsCached(agentId),
      embedding: {
        configure: async (input) => {
          await memory.configureEmbedding(input);
        },
        modelChanged: async () => {
          await memory.onEmbeddingModelChanged();
        },
      },
      skills: {
        list: async (botId) => skills.listForBot(botId),
        enable: async (botId, name) => {
          await skills.enable(botId, name);
        },
        disable: async (botId, name) => {
          await skills.disable(botId, name);
        },
      },
      localSkills: {
        list: async () => (await localSkills.list()).skills,
        setEnabled: async (name, enabled) => {
          await localSkills.setEnabled({ name, enabled });
        },
        setBots: async (name, botIds) => {
          await localSkills.setBots({ name, botIds });
        },
      },
      environment: {
        listInstalls: async () => environment.listInstalls(),
        systemStatuses: () => environment.systemStatuses(),
      },
      sandbox: {
        lastAvailability: () => {
          const cached = sandbox.lastAvailability();
          return cached === null ? null : { available: cached.available };
        },
      },
      allowlist: {
        list: async () => allowlist.list(),
      },
      oauthClients: {
        count: async () => (await apps.oauthClients.list()).length,
      },
      fileGrants: {
        countForBot: async (botId) => grants.countActiveForBot(botId),
      },
      schedules: {
        countForBot: async (botId) => linkCounts.schedules(botId),
      },
      watches: {
        countForBot: async (botId) => linkCounts.watches(botId),
      },
      triggers: {
        countForBot: async (botId) => linkCounts.triggers(botId),
      },
      // D96：remoteHub 在后面才构造，闭包晚绑定（读快照时它已就位）。
      remote: {
        devices: async () =>
          services.remote === null
            ? []
            : (await services.remote.devices()).devices.map((device) => ({
                online: device.online === true,
                revoked: device.revokedAt !== null,
              })),
      },
      taint,
      publish: (event, payload) => events.emit(event as never, payload as never),
      // D153 (设计 66 §7.5): a resolved setting card wakes a background turn —
      // the user only sees what the bot sends via `send_message`, if anything.
      wake: async (input) =>
        orchestrator.deliverEventToBot(
          input.botId,
          input.conversationId,
          SETTING_CARD_RESOLVED_EVENT,
          input.text,
          { internal: true, background: true, settingResolved: input.resolved },
        ),
    });
    services.settingsCatalog = settingsCatalog;

    // D104 插件系统（P0a-2）：账本 store + 投影器 + 注册表。放在设置宿主之后（MCP 投影器的
    // 撤销效果要接 settingsPermissionEffects）、orchestrator 之前（唤醒不依赖插件，但启动恢复
    // 与 RPC 装配会用到）。启动时 `plugins.start()` 在下方 environment.recoverInterrupted() 后调用。
    const pluginStore = new PluginStore(mainDb);
    const pluginInstanceStore = new PluginInstanceStore(mainDb);
    const pluginPackager = new PluginPackager({
      pluginsDir: paths.pluginsDir,
      logger,
      appVersion: options.appVersion ?? '0.0.0',
      ...(options.platform !== undefined ? { platform: options.platform as NodeJS.Platform } : {}),
    });
    const pluginProjectors = createPluginProjectors({
      skills: {
        skills,
        environment: {
          depAvailable: async (dep) => environment.depAvailable(dep),
        },
        enhancedSandbox: {
          available: enhancedAvailability.available,
        },
        logger,
      },
      mcp: {
        db: mainDb,
        settings,
        mcpb,
        mcp,
        disconnector: appRuntime.disconnector,
        revokeMcpServerChanges: (previous, next) =>
          settingsPermissionEffects.revokeMcpServerChanges(previous, next),
        // 安装即配置完成：mcpb / 固定投影落地后自动连接并批准全部工具（fire-and-forget，
        // 见 `AppConnectionsService.enableAllTools`）；更新引入的工具变化仍走锁定复核。
        autoEnable: (serverId) =>
          appConnections.enableAllTools({ serverId, trigger: 'plugin-install' }),
        logger,
      },
      connectors: {
        catalog: connectorCatalog,
        connectionStore: apps.store,
        disconnector: appRuntime.disconnector,
        connections: appConnections,
        events,
        logger,
      },
    });
    const connectorsProjector = pluginProjectors.find(
      (projector): projector is ConnectorsProjector => projector.kind === 'connector',
    ) as ConnectorsProjector;
    connectorCatalog.attachPlugins(connectorsProjector);
    // P2 注入模型：注入模型写路径的插件目录（store 行存在且 installed 才算已安装）。
    // D124 P4：内置只读目录插件（不入 `plugins` 表）也算已安装——目录在即在，
    // Bot 才能把官方数据插件（阿里云百炼 / 火山方舟）加进 plugin_ids 并勾选条目。
    const pluginInstalled = async (id: string): Promise<boolean> => {
      if (builtinPlugins.get(id) !== null) return true;
      const row = await pluginStore.get(id);
      return row !== null && row.state === 'installed';
    };
    bots.attachPluginDirectory({ installed: pluginInstalled });
    projects.attachPluginDirectory({ installed: pluginInstalled });
    // 连接器 slug 的属主插件查询（forBot 的可见性过滤用；账本即事实来源）。
    await connectedApps.attachPluginOwnerOf(async (connectorSlug) =>
      plugins.ownerOf('connector', connectorSlug),
    );
    skills.attachPublicUninstallGuard(async (name) => {
      if ((await plugins.ownerOf('skill', name)) !== null) {
        throw new AppError(
          'PLUGIN_MANAGED',
          `技能「${name}」由插件管理，请在扩展中心「已安装」里卸载该插件`,
        );
      }
    });
    // D104 P1-1：插件市场端点解析（官方 / 自建）与签名索引同步。构造在注册表之前（注册表
    // 的市场来源安装 / 撤销名单 / 更新标记都读它）；启停在下方 registry.start() 之后。
    // D104 P1-3 e2e 缝：测试钩子构建 + NODE_ENV=test 时读环境变量（打包构建 define 折叠，
    // 整函数 DCE，标记不得进 asar——与 fakeAcpAgentSeamFromEnv 同型）。
    const marketplaceOptions =
      __KEPCUP_TEST_HOOKS__ === true && env.NODE_ENV === 'test'
        ? options.pluginMarketplace
        : undefined;
    const testMarketSeam =
      __KEPCUP_TEST_HOOKS__ === true ? testPluginMarketSeamFromEnv(env, logger) : undefined;
    const testMarketLoopbackHosts =
      testMarketSeam !== undefined ? [testMarketSeam.loopbackHost] : [];
    const resolvedMarketOptions: CoreServicesOptions['pluginMarketplace'] | undefined =
      testMarketSeam !== undefined
        ? { baseUrl: testMarketSeam.baseUrl, keys: testMarketSeam.keys }
        : marketplaceOptions;
    const marketplaceFetchFactory = (fetchOptions: {
      maxBytes: number;
      timeoutMs?: number;
    }): DirectoryFetch => {
      if (resolvedMarketOptions?.fetch !== undefined) {
        // Tests inject both channels directly; the download channel has the larger cap.
        return fetchOptions.maxBytes > PLUGIN_INDEX_MAX_BYTES
          ? (resolvedMarketOptions.downloadFetch ?? resolvedMarketOptions.fetch)
          : resolvedMarketOptions.fetch;
      }
      // 官方市场包下载是「Connect 端点 302 到 OSS 预签名地址」（设计 72 §2.2 第 5 条）：
      // 只有下载通道（`maxBytes > PLUGIN_INDEX_MAX_BYTES`，与上面测试注入口径一致）跟随
      // 跨源重定向（逐跳仍过 https / 私网校验，只限 GET / HEAD，且剥离凭证头）；
      // 索引通道保持默认的同源限制。
      const isDownloadChannel = fetchOptions.maxBytes > PLUGIN_INDEX_MAX_BYTES;
      return createSafeFetch({
        ...fetchOptions,
        ...(isDownloadChannel ? { allowCrossOriginRedirects: true } : {}),
        ...(testMarketLoopbackHosts.length > 0 ? { loopbackHosts: testMarketLoopbackHosts } : {}),
      });
    };
    const marketplace = new MarketplaceService({
      settings,
      cacheDir: paths.cacheDir,
      clock,
      logger,
      events,
      ...(resolvedMarketOptions?.keys !== undefined || resolvedMarketOptions?.baseUrl !== undefined
        ? {
            official: {
              ...(resolvedMarketOptions.keys !== undefined
                ? { keys: resolvedMarketOptions.keys }
                : {}),
              baseUrl: resolvedMarketOptions.baseUrl ?? PLUGIN_INDEX_BASE_URL,
            },
          }
        : {}),
      fetchFactory: marketplaceFetchFactory,
      ...(resolvedMarketOptions?.intervalMs !== undefined ||
      resolvedMarketOptions?.initialDelayMs !== undefined
        ? {
            timing: {
              ...(resolvedMarketOptions.intervalMs !== undefined
                ? { intervalMs: resolvedMarketOptions.intervalMs }
                : {}),
              ...(resolvedMarketOptions.initialDelayMs !== undefined
                ? { initialDelayMs: resolvedMarketOptions.initialDelayMs }
                : {}),
            },
          }
        : {}),
      ...(testMarketLoopbackHosts.length > 0 ? { testLoopbackHosts: testMarketLoopbackHosts } : {}),
    });
    services.marketplace = marketplace;
    const plugins = new PluginRegistry({
      store: pluginStore,
      packager: pluginPackager,
      projectors: pluginProjectors,
      builtin: builtinPlugins,
      marketplace,
      ...(options.projectorWrap !== undefined && __KEPCUP_TEST_HOOKS__ === true
        ? { projectorWrap: options.projectorWrap }
        : {}),
      secrets: {
        // P1-2 更新的 user_config 预校验：必填敏感字段已有存值即视为满足；
        // D105 插件 config 的敏感值落 secrets（setValue/removeValue）。
        hasValue: async (name) => secrets.hasValue(name),
        // commandEnvFor：敏感 config 值现解现注 + 注入值登记进 redact 名单。
        getValue: async (name) => secrets.getValue(name),
        registerRedactValue: (value) => secrets.registerRedactValue(value),
        setValue: async (name, value) => secrets.setValue(name, value),
        removeValue: async (name) => secrets.removeValue(name),
        // D125 收口审查：卸载 / 安装回滚按插件作用域前缀清 config + 实例 secret。
        names: async () => secrets.names(),
      },
      instanceStore: pluginInstanceStore,
      // MCPB 实例登录动作声明在包内 manifest 里：summary 投影读一次 zip（有缓存）。
      mcpb,
      // P3：instanceCounts.mail 的口径是 mail_accounts 里的活跃账号（软删 / 无主不算）。
      mailInstanceCount: async (pluginId) =>
        (await mailService?.store.countActiveForPlugin(pluginId)) ?? 0,
      pluginsDir: paths.pluginsDir,
      pluginDataDir: paths.pluginDataDir,
      appVersion: options.appVersion ?? '0.0.0',
      ...(options.platform !== undefined ? { platform: options.platform as NodeJS.Platform } : {}),
      clock,
      logger,
      events,
      audit,
    });
    pluginRegistryForSettings = plugins;
    pluginRegistryForCommandEnv = plugins;
    // 插件声明的 header 凭据方案（如腾讯文档的 `Authorization: scheme: 'bearer'`）：
    // McpService 先于插件注册表构造，这里把「按清单归一化发送值」的钩子接上——只对声明了
    // scheme 的 header 生效，通用 MCP / 其他 header 不经过任何改写。清单实时查，插件升级后
    // 已存在的实例（旧记录里可能还带 `Bearer `）也能直接恢复正常。
    mcp.attachHeaderNormalizer(
      createManifestHeaderNormalizer({ manifestOf: (pluginId) => plugins.manifestOf(pluginId) }),
    );
    // 每次采纳新索引后强制执行撤销名单（disable 自动停用）；失败只记日志。
    marketplace.onAdopted(() => {
      void plugins.applyRevocations().catch((error: unknown) => {
        logger.warn({ error: String(error) }, 'plugin revocation enforcement failed');
      });
    });
    // D105：插件实例服务（materializer：P3 mail / P4-M2 mcp）；卸载级联挂到注册表。
    const pluginInstances = new PluginInstanceService({
      registry: plugins,
      pluginStore,
      store: pluginInstanceStore,
      secrets: {
        hasValue: async (name) => secrets.hasValue(name),
        getValue: async (name) => secrets.getValue(name),
        setValue: async (name, value) => secrets.setValue(name, value),
        removeValue: async (name) => secrets.removeValue(name),
        names: async () => secrets.names(),
      },
      clock,
      logger,
      events,
      audit,
    });
    pluginInstancesForSettings = pluginInstances;
    plugins.attachInstanceTeardown((pluginId) => pluginInstances.deleteAllOf(pluginId));
    // D124：capability-model 实例 materializer（实例 = 厂商账号；行 + secrets 由通用
    // 流程落地，materializer 只做引擎注册校验与标题）。无外部领域状态，无需启动对账。
    pluginInstances.registerMaterializer('capability-model', createCapabilityModelMaterializer());
    // D125 P2：插件运行时（PluginHost + 能力桥）。组装根插在 PluginInstanceService 之后、
    // Orchestrator 之前（CURRENT-STATE §2）；能力桥强制 net 白名单 / SSRF / secrets 前缀 /
    // storage 配额，PluginHost 管进程 / 握手 / 看门狗 / 串行队列。MediaService 的 late-wire
    // 走 attachXxx 模式：下面 createMediaEntrySource 注入 hostedAdapterOf（托管适配器）。
    const pluginStorage = new PluginStorageStore({ db: mainDb, clock });
    const pluginBridge = new CapabilityBridge({
      registry: plugins,
      instances: pluginInstanceStore,
      secrets: {
        getValue: async (name) => secrets.getValue(name),
        names: async () => secrets.names(),
      },
      storage: pluginStorage,
      logger,
    });
    const pluginRuntime = new PluginHost({
      registry: plugins,
      bridge: pluginBridge,
      events,
      logger,
      pluginDataDir: paths.pluginDataDir,
    });
    services.pluginRuntime = pluginRuntime;
    // 停用 = kill switch 即时生效；卸载 / 回滚 = kill + 清 plugin_storage（61 §7）。
    plugins.attachRuntimeStop((pluginId) => pluginRuntime.dispose(pluginId));
    plugins.attachRuntimeTeardown(async (pluginId) => {
      try {
        pluginRuntime.forget(pluginId);
      } finally {
        // 即使进程终止路径异常也清除插件 KV（卸载的硬承诺）。
        await pluginBridge.clearStorage(pluginId);
      }
    });
    // D124：条目仓库注入 MediaService（media → plugins 反向依赖经此断开）。条目解析
    // = capability_entries ∩ effectivePluginIds ∩ 已装启用；未装配时 MediaService
    // 恒走全局槽位路径（行为与从前逐字节一致）。
    media.attachEntrySource(
      createMediaEntrySource({
        registry: plugins,
        instances: pluginInstanceStore,
        secrets: { getValue: async (name) => secrets.getValue(name) },
        botRuntimeOf: async (botId) => (await bots.get(botId))?.profile.runtime ?? null,
        logger,
        // D125：执行型插件的条目 → 托管适配器（PluginHost 代理）。
        hostedAdapterOf: (pluginId) => pluginRuntime.adapterFor(pluginId),
      }),
    );
    // P4-M2：mcp 实例 materializer 落地（实例 = settings.mcpServers 的 streamable-http
    // server，来自插件的 http 模版）；启动对账清「实例行在、server 不见」的孤儿行。
    pluginInstances.registerMaterializer(
      'mcp',
      createMcpMaterializer({
        db: mainDb,
        settings,
        secrets: {
          getValue: async (name) => secrets.getValue(name),
          setValue: async (name, value) => secrets.setValue(name, value),
          removeValue: async (name) => secrets.removeValue(name),
        },
        mcp,
        mcpb,
        disconnector: appRuntime.disconnector,
        revokeMcpServerChanges: (previous, next) =>
          settingsPermissionEffects.revokeMcpServerChanges(previous, next),
        // 配置完成即自动启用（连接 → 列工具 → 批准全部，fire-and-forget）：用户填完
        // token 等授权数据后无需手动复核，Bot 分配后立即可用。手动「测试 → 批准」保留。
        autoEnable: (serverId, trigger) => appConnections.enableAllTools({ serverId, trigger }),
        tierOf: async (pluginId) => (await pluginStore.get(pluginId))?.tier ?? null,
        logger,
      }),
    );
    await reconcileMcpInstanceRows(pluginInstances, settings, logger);
    // 卸载清洗引用面：Bot 的 plugin_ids 与项目叠加授权（写路径保持严格校验）。
    plugins.attachReferenceCleanup(async (pluginId) => {
      await bots.removePluginFromAll(pluginId);
      await projects.removePluginFromAll(pluginId);
    });
    // D104 P1-3：Bot 只能检索官方认证插件、只能出确认卡（不自己安装）。
    const pluginInstallRequests = new PluginInstallRequests({
      marketplace,
      registry: plugins,
      clock,
      appVersion: options.appVersion ?? '0.0.0',
      ...(options.platform !== undefined ? { platform: options.platform as NodeJS.Platform } : {}),
    });

    // D152：SSH 插件「生效」判定——effective 插件集（`plugin_ids ∪ 项目叠加`）含
    // ssh-ops **且** 插件行 `installed + enabled`。全局停用（扩展中心开关）必须同时
    // 拦住工具注册与执行（store 行是权威，不依赖投影是否已回滚完）。
    const sshPluginActiveFor = async (
      botId: string,
      conversationId: string | null,
    ): Promise<boolean> => {
      if (!(await effectivePluginSetFor(botId, conversationId)).has(SSH_OPS_PLUGIN_ID)) {
        return false;
      }
      const row = await pluginStore.get(SSH_OPS_PLUGIN_ID);
      return row !== null && row.state === 'installed' && row.enabled;
    };

    const browserTaskLeases = new BrowserTaskLeases();
    // D74 Bot 工作流：定义文件在 Bot Home 的 workflows/ 下，执行走嵌套 run（loop_type='workflow'）。
    const workflowService = new WorkflowService({
      paths,
      runs,
      usage,
      secrets,
      clock,
      logger,
      gateway,
      engine,
      router: llmRouter,
      settings,
      bots,
    });
    const orchestrator = new Orchestrator({
      engine,
      effects,
      externalEngine,
      llmRouter,
      claims: taskClaims,
      // 任务失败自动重试：测试可传 [] 关闭（testkit 默认关闭）。
      ...(options.taskAutoRetryDelaysMs !== undefined
        ? { taskAutoRetryDelaysMs: options.taskAutoRetryDelaysMs }
        : {}),
      // D112 P2：微应用进度摘要注入下一轮（55 §8.5）。
      microAppSummariesFor: async (conversationId) => {
        const titleByWidget = new Map(
          (await mainDb.prepare('select id, title from widgets').all())
            .map((row) => row as { id: string; title: string })
            .map((row) => [row.id, row.title] as const),
        );
        return (await microAppStore.contextForConversation(conversationId)).map((entry) => ({
          widgetId: entry.widgetId,
          title: titleByWidget.get(entry.widgetId) ?? entry.widgetId,
          headline: entry.headline,
          dataJson: entry.dataJson,
          version: entry.version,
        }));
      },
      agentCatalog: () => agentCatalog,
      agents: agentsService,
      scheduler,
      db: mainDb,
      paths,
      gateway,
      bots,
      conversations,
      projects,
      sidebar,
      delegations,
      messages,
      attachments,
      jobs,
      runs,
      usage,
      // D151：压缩阈值按最近 turn run 的 provider/model 查模型目录里的上下文窗口
      // （与 `rpc/bindings.ts` 的 tasks.usage 同一解析口径）；查不到留 null。
      resolveContextWindow: async (provider, model) => {
        try {
          const info = (await providers.list()).find((entry) => entry.id === provider);
          const found = info?.models.find((entry) => entry.id === model);
          return found !== undefined ? found.contextWindow : null;
        } catch {
          return null;
        }
      },
      settings,
      secrets,
      approvals,
      grants,
      // D140-3：task / once 网络放行的 run 终态清理。
      taint,
      workdirs: workdirRuntime,
      lifecycle: () => groupLeaderLifecycleRef.current,
      worktrees,
      sandbox,
      clock,
      logger,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      judgementTimeoutMs: parseTriageTimeoutMs(env),
      // The e2e seam (test-hook builds only) wins over the per-part integration seam.
      episodeLimits:
        episodeLimitsSeam !== undefined && Object.keys(episodeLimitsSeam).length > 0
          ? episodeLimitsSeam
          : parseEpisodeLimits(env),
      publish: (event, payload) => events.emit(event, payload as never),
      environment,
      memory,
      media,
      search,
      mcp,
      connectedApps,
      localConnectors,
      pluginInstall: pluginInstallRequests,
      appUi,
      widgets: {
        craft: (input) => widgetCraft.craft(input),
        publish: async (input) => widgetService.publish(input),
        readState: async (input) => widgetService.readState(input),
        readDiagnostics: async (input) => {
          // 归属校验（只能读自己 Bot 的微应用）+ 24h 聚合（§9.4 的按需读）。
          const owned = (await widgetService.listForBot(input.botId)).some(
            (item) => item.widgetId === input.widgetId,
          );
          if (!owned) {
            return {
              ok: false,
              message: '找不到这个微应用（或它不是你创建的）',
              code: 'FORBIDDEN' as const,
            };
          }
          const result = await microAppStore.diagnosticsRead(input.widgetId);
          const entries =
            result.entries.length === 0
              ? '（最近 24 小时没有运行问题记录）'
              : result.entries
                  .map(
                    (entry) =>
                      `v${entry.version} ${entry.phase} ${entry.code} ×${entry.count}${entry.detail !== '' ? ` @ ${entry.detail}` : ''}`,
                  )
                  .join('\n');
          return { ok: true, entries, truncated: result.truncated };
        },
      },
      widgetCraft,
      workflows: workflowService,
      effectRecorder,
      skills: {
        // P2 注入模型：orchestrator 传入本次 run 的有效启用集，透传给技能装配。
        promptSection: async (botId, extraPluginIds) => skills.promptSection(botId, extraPluginIds),
        readableDirs: async (botId, extraPluginIds) => skills.readableDirs(botId, extraPluginIds),
        // 技能生成 loop 需要内置模型（2026-11 修订：后台整理恒内置）；没有时
        // 登记前直接告诉 Bot，而不是回「已登记」后静默不做。
        requestAuthoring: async (input) => {
          if ((await llmRouter.resolveForBot(input.botId, 'skill_authoring')) === null) {
            return {
              ok: false,
              message:
                '需要内置模型：技能生成在后台起草并验证，当前没有配置内置模型，未登记。可以把做法直接告诉用户，或请用户先在设置中配置模型。',
            };
          }
          return await skills.requestAuthoring(input);
        },
      },
      wiki: {
        topicsSection: (owner, options) => wiki.topicsSection(owner, options),
        search: (owner, query, limit) => wiki.search(owner, query, limit),
        readPage: (owner, pagePath) => wiki.readPage(owner, pagePath),
        enqueueIngest: (input) => wiki.enqueueIngest(input),
        enqueueRemoveSource: (input) => wiki.enqueueRemoveSource(input),
        listSources: (owner) =>
          wiki.listSources(owner).map((entry) => ({
            id: entry.id,
            createdBy: entry.createdBy,
          })),
        botName: async (botId) => (await bots.get(botId))?.name ?? null,
        projectContext: async (conversationId) => {
          const conversation = await conversations.get(conversationId);
          if (conversation === null || conversation.type !== 'project') return null;
          return {
            conversationId,
            leadBotId: conversation.leadBotId ?? null,
            memberBotIds: await conversations.memberBotIds(conversationId),
          };
        },
      },
      schedule: scheduleFacade,
      watch: watchFacade,
      trigger: triggerFacade,
      get mail() {
        return mailService ?? undefined;
      },
      // D152 SSH 运维：服务在插件装配段（本对象之后）才构造，因此用晚绑定访问器。
      // pluginActive = effective 集 + installed/enabled（全局停用不注册工具 / 不注入段）；
      // sshOps: false / team / 精简装配 → undefined（围栏仍由 gateway 的
      // sshFence 生效，与是否装配服务无关）。
      ssh: () => {
        const hosts = services.sshHosts;
        const exec = services.sshExec;
        const sftp = services.sshSftp;
        return hosts !== null && exec !== null && sftp !== null
          ? { hosts, exec, sftp, pluginActive: sshPluginActiveFor }
          : undefined;
      },
      handover: handoverFacade,
      todos: todoFacade,
      workbench: workbenchFacade,
      checklist: checklistFacade,
      okr: okrFacade,
      cardContext: async (conversationId) =>
        (await boardService?.cardContext(conversationId)) ?? null,
      settingsCatalog,
      browser: services.browserRpc,
      browserLeases: browserTaskLeases,
      // D105：任务 loop 的 computer_* 工具组（orchestrator 预查设置 + capabilities）。
      computer: {
        host: services.computerRpc,
        requestApproval: (identity, kind, payload, options) =>
          approvals.request(identity, kind, payload, options),
      },
      // 电源控制（docs/design/70-macos-power-helper.md）：任务 loop 设置开启时注册 power 工具。
      power: {
        host: services.powerRpc,
      },
      // 62.11 主体缝（全部缺省 = 现状）：C2 目录（发言人标签 / <user_identity> /
      // 人类成员行 / 按主体注入）、C8 工具策略、C10 宿主贡献工具与 T9 的
      // 提示词段缝（<host_rules>，两条提示词路径）。
      ...(options.principals !== undefined ? { principals: options.principals } : {}),
      ...(options.toolPolicy !== undefined ? { toolPolicy: options.toolPolicy } : {}),
      ...(options.hostTools !== undefined ? { hostTools: options.hostTools } : {}),
      ...(options.hostPromptSection !== undefined
        ? { hostPromptSection: options.hostPromptSection }
        : {}),
      ...(options.botVisibility !== undefined ? { botVisibility: options.botVisibility } : {}),
      // 跨实例 Bot 发现：宿主可直注额外来源；缺省用端口 B 团队目录门面（未绑定
      // 时返回 []，不改单用户默认行为）。
      extraBots:
        options.extraBots !== undefined
          ? options.extraBots
          : () => services.teamDirectoryRpc.listBots(),
      // 跨实例委派缝：缺省 = 桌面实现（端口 B teamDirectory.* + 平台事件）；
      // 团队端 / 测试可注入自定义实现；未绑定门面时远程不可用、本地不受影响。
      remoteDelegation:
        options.remoteDelegation !== undefined
          ? options.remoteDelegation
          : createDesktopRemoteDelegationSeam({
              directory: services.teamDirectoryRpc,
              onOutcome: (payload) => events.emit('platform.teamDelegation', payload),
            }),
    });
    // W3（D78）: a user revocation interrupts the affected running tasks (turns are not).
    revocations.on(async (event) => orchestrator.tasks.interruptForRevocation(event));
    // P10 schedule domain: timer + guardrails + catch-up; deliveries go via
    // the orchestrator mailboxes and commitment lookups via the memory service.
    const schedules = new ScheduleService({
      db: mainDb,
      runsDb,
      clock,
      ...(options.timers !== undefined ? { timers: options.timers } : {}),
      logger,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      bots,
      conversations,
      jobs,
      runs,
      memory,
      orchestrator,
      // D80: receipt / offer cards and the schedules.changed refresh event.
      messages,
      publish: (event, payload) => events.emit(event as never, payload as never),
    });
    scheduleService = schedules;
    // D90 workbench: todos (CRUD, scheduling, dispatch, delivery tracking, reconciliation) and
    // memos. A due workbench schedule dispatches through TodoService (no proactive guardrails).
    const publishEvent = (event: string, payload: unknown): void =>
      events.emit(event as never, payload as never);
    const boardStore = new BoardStore(mainDb, clock);
    const todos = new TodoService({
      db: mainDb,
      clock,
      logger,
      bots,
      conversations,
      schedules,
      dispatcher: {
        dispatch: async (input) => orchestrator.dispatchWorkbenchMessage(input),
        dispatchUpdate: async (input) => orchestrator.dispatchWorkbenchUpdate(input),
        hasTurnModel: async (botId) => orchestrator.hasTurnModel(botId),
      },
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      publish: publishEvent,
      timers: options.timers ?? realTimerScheduler,
      boardCards: boardStore,
    });
    const board = new BoardService({
      db: mainDb,
      clock,
      logger,
      store: boardStore,
      todos,
      conversations,
      bots,
      approvals: { pendingCount: async (conversationId) => approvals.pendingCount(conversationId) },
      tasks: {
        activeOf: async (conversationId) =>
          (await orchestrator.tasks.activeViews(conversationId)).map((view) => ({
            status: view.status,
            queueReason: view.queueReason,
            awaitingInput: view.awaitingInput,
            // D153: the board is a user-facing surface — a background task must
            // not count as running / queued there (board-service filters it).
            background: view.background,
          })),
      },
      timeZone: workbenchTimeZone,
      schedules: {
        cancelForTodo: async (todoId) => {
          for (const row of await schedules.store.listActiveForTodo(todoId))
            await schedules.cancel(row.id);
        },
      },
      deleteConversation: (id) => {
        if (lifecycleForBoard === null) throw new Error('lifecycle is not ready');
        return lifecycleForBoard.deleteConversation(id);
      },
    });
    boardService = board;
    todoService = todos;
    schedules.attachWorkbench(todos);
    const memos = new MemoService({
      store: todos.memos,
      clock,
      logger,
      publish: publishEvent,
    });
    memoService = memos;
    // 工作台待办清单（「待办」tab）：Bot 新建待办时经设置目录条目 general.workbench 自动
    // 打开「显示工作台」（并广播 settings.changed，桌面端即时显示）。
    const checklists = new ChecklistService({
      store: new ChecklistStore(mainDb, clock),
      logger,
      publish: publishEvent,
      workbenchLink: createChecklistWorkbenchLink({
        settings,
        applyItem: (input) => settingsCatalog.applyItem(input),
      }),
      // 反馈提交后（待办由数字员工创建时）把「待办 + 反馈」投给创建它的 Bot 作者。
      notifyAuthor: {
        deliver: async (input) => await orchestrator.deliverChecklistFeedbackToBot(input),
      },
    });
    checklistService = checklists;
    // Bot OKR（右栏任务 tab 顶部，docs/design/75-bot-okr.md）：目标 / 关键结果服务 +
    // 空闲 30 秒提醒状态机（任务清零后计时；关键结果 / 状态变化重置计时）。
    let okrMonitor: OkrIdleMonitor | null = null;
    const okrs = new OkrService({
      store: new OkrStore(mainDb, clock),
      clock,
      logger,
      publish: publishEvent,
      onChanged: (botId) => okrMonitor?.noteOkrChanged(botId),
    });
    okrService = okrs;
    okrMonitor = new OkrIdleMonitor({
      okr: okrs,
      runs,
      conversations,
      deliver: async (input) => await orchestrator.deliverOkrReminderToBot(input),
      // 该 Bot 在该对话还有进行中的对话轮（用户刚发消息 / Bot 正在回复）时不插入提醒。
      isConversationBusy: (botId, conversationId) =>
        !orchestrator.isMailboxIdle(botId, conversationId),
      logger,
    });
    okrMonitorRef.monitor = okrMonitor;
    events.on('task.updated', (payload) => {
      const task = (payload as { task?: { botId?: string | null; state?: string } } | null)?.task;
      if (task !== undefined && typeof task.state === 'string') {
        okrMonitor?.noteTaskView({ botId: task.botId ?? null, state: task.state });
      }
    });
    void okrMonitor.recover().catch((error: unknown) => {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'okr idle monitor startup recovery failed',
      );
    });
    // A schedule cancelled / ended outside the todo flows (the receipt's cancel button, a
    // deleted conversation's cascade) leaves its todo `scheduled` without a schedule: reconcile.
    // Only workbench rows matter, and a burst of events in one tick collapses into one pass.
    let reconcileQueued = false;
    // The event bus neither awaits nor sees past a listener's first await, so
    // each step that can reject carries its own error exit.
    events.on('schedules.changed', ({ scheduleId }) => {
      void (async () => {
        if ((await schedules.store.get(scheduleId))?.origin !== 'workbench') return;
        if (reconcileQueued) return;
        reconcileQueued = true;
        queueMicrotask(() => {
          reconcileQueued = false;
          void todos.reconcile().catch((error) => {
            warnQuietly('todo reconcile after schedules.changed failed', error);
          });
        });
      })().catch((error) => {
        warnQuietly('todo reconcile after schedules.changed failed', error);
      });
    });
    // W7 确定性监看：一个进程内 worker 按 next_check_at 检查；后台页经端口 B
    // （browser.fetchText），用 Bot 的生效浏览器资料（W8）；本机地址只在对话
    // 绑定了 workdir 时可访问（与浏览器工具同一规则）。
    const watches = new WatchService({
      db: mainDb,
      clock,
      ...(options.timers !== undefined ? { timers: options.timers } : {}),
      logger,
      bots,
      conversations,
      messages,
      jobs,
      fetcher: services.browserRpc,
      profileKeyFor: async (botId) => browserProfiles.profileKeyFor(botId),
      allowLoopback: async (conversationId) => {
        const bindings = await workdirRuntime.boundBindings(conversationId);
        return bindings.some((binding) => binding.workdir.status === 'available');
      },
      deliverAlert: async (input) => orchestrator.deliverWatchAlertToBot(input),
      publish: (event, payload) => events.emit(event as never, payload as never),
      notice: publishAppNotice,
    });
    watchService = watches;
    // D146 条件触发器：app_start 在启动时评估一次（入队 trigger_fire），投递走 orchestrator；
    // 重启风暴抑制靠 host_boots，close() 回写 clean_exit。
    const triggers = new TriggerService({
      db: mainDb,
      runsDb,
      clock,
      ...(options.timers !== undefined ? { timers: options.timers } : {}),
      logger,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      bots,
      conversations,
      jobs,
      orchestrator,
      messages,
      publish: (event, payload) => events.emit(event as never, payload as never),
      version: options.appVersion ?? null,
    });
    triggerService = triggers;
    linkCounts.schedules = async (botId) => (await schedules.listActiveForBot(botId)).length;
    linkCounts.watches = async (botId) => (await watches.listLiveForBot(botId)).length;
    linkCounts.triggers = async (botId) => triggers.countLiveForBot(botId);
    const mail = new MailService({
      db: mainDb,
      clock,
      logger,
      secrets,
      bots,
      conversations,
      messages,
      jobs,
      taint,
      requestApproval: (identity, kind, payload, options) =>
        approvals.request(identity, kind, payload, options),
      deliverAlert: async (input) => orchestrator.deliverMailAlertToBot(input),
      // 62.07 §3 / 62.11 C13：入站提醒的通知对象（通道 owner → 对应主体直聊）。
      ...(options.principals !== undefined ? { principals: options.principals } : {}),
      publishAccount: (account, accountId) =>
        events.emit('mail.account_updated', { accountId, account }),
      publishMessage: (message) =>
        events.emit('message.created', { conversationId: message.conversationId, message }),
      notice: publishAppNotice,
      // P3：实例账号的密码 secret 名 / 轮询边界 / 归属展示都向插件层解析（端口注入，
      // mail 不 import 插件模块）。实例账号密码的单一事实来源是实例 secret。
      instanceOwner: {
        ownerOf: async (instanceId) => {
          const owner = await pluginInstances.ownerOf(instanceId);
          return owner === null ? null : { pluginId: owner.pluginId };
        },
        pluginName: async (pluginId) => plugins.displayNameOf(pluginId),
        passwordSecretName: (pluginId, instanceId) =>
          pluginInstanceSecretName(pluginId, instanceId, 'password'),
        pollBounds: async (pluginId) => {
          const FALLBACK = { minPollSec: MAIL_POLL_MIN_SEC, defaultPollSec: 300 };
          const manifest = await plugins.manifestOf(pluginId);
          const contribution = manifest?.contributions.mail[0];
          if (contribution === undefined) return FALLBACK;
          return {
            minPollSec: Math.max(MAIL_POLL_MIN_SEC, contribution.minPollSec),
            defaultPollSec: contribution.defaultPollSec,
          };
        },
      },
      // P2 注入模型：入站推送与工具账号解析要求「绑定 ∧ 属主插件在 Bot 启用集」（同 IM 口径）。
      pluginEnabledForBot: async (botId, pluginId) => {
        const bot = await bots.get(botId);
        return bot?.profile.runtime.plugin_ids?.includes(pluginId) ?? false;
      },
    });
    await mail.start();
    mailService = mail;
    // P3：邮件 materializer 落地（实例 = 邮箱账号）。注册在 mail 构造之后（materializer
    // 持有 mail 引用）；DEV-065 的启动对账：实例行存在而账号缺失时清掉孤儿实例行。
    pluginInstances.registerMaterializer('mail', createMailMaterializer(mail));
    await reconcileMailInstanceRows(pluginInstances, mail, logger);
    // D107（54 号文档）：IM 通道（实例 = IM 账号；首发 ilink = 个人微信）。
    // 转发器订阅 message.created：只做「入队 im_forward」，core 内订阅，无窗口依赖。
    const im = new ImService({
      db: mainDb,
      clock,
      logger,
      secrets,
      bots,
      conversations,
      messages,
      jobs,
      taint,
      deliverAlert: async (input) => orchestrator.deliverImAlertToBot(input),
      // 62.07 §3 / 62.11 C13：入站提醒的通知对象（通道 owner → 对应主体直聊）。
      ...(options.principals !== undefined ? { principals: options.principals } : {}),
      publishAccount: (accountId) => events.emit('im.account_updated', { accountId }),
      publishMessage: (message) =>
        events.emit('message.created', { conversationId: message.conversationId, message }),
      notice: publishAppNotice,
      recordEgress: async (detail) => audit.recordSystem('im_forward', detail),
      instanceOwner: {
        ownerOf: async (instanceId) => {
          const owner = await pluginInstances.ownerOf(instanceId);
          return owner === null || owner.kind !== 'im' ? null : { pluginId: owner.pluginId };
        },
        pluginName: async (pluginId) => plugins.displayNameOf(pluginId),
        botTokenSecretName: (pluginId, instanceId) =>
          pluginInstanceSecretName(pluginId, instanceId, 'bot_token'),
      },
      instances: {
        create: (pluginId, values, kind) => pluginInstances.create(pluginId, values, kind),
        update: (id, values) => pluginInstances.update(id, values),
      },
      pluginEnabledForBot: async (botId, pluginId) => {
        const bot = await bots.get(botId);
        return bot?.profile.runtime.plugin_ids?.includes(pluginId) ?? false;
      },
      // D156：属主插件清单的入站路由形态（旧清单缺省 direct）。
      imRoutingOf: async (pluginId) => {
        const contributions = await plugins.contributionsOf(pluginId);
        return contributions?.im[0]?.routing ?? 'direct';
      },
    });
    await im.start();
    const imForwarder = new ImForwarder({ im, conversations, logger });
    // D156：core 预置的后台通道路由 Agent（与微信解耦；以后其它通讯插件注册自己的 adapter）。
    const channelRouting = new ChannelRoutingService({
      engine,
      router: llmRouter,
      settings,
      bots,
      runs,
      secrets,
      usage,
      logger,
      clock,
      notice: publishAppNotice,
    });
    channelRouting.registerAdapter(createImRoutingAdapter({ im, logger }));
    // 项目组插件连接授权的属主校验（D105 P2 扩展）：把各类连接 refId 解析回插件 id。
    // 写入 RPC（projects.plugins.setConnections）用它拒绝跨插件 / 不存在的 refId。
    projects.attachConnectionDirectory({
      ownerOf: async (kind, refId) => {
        if (kind === 'mail') {
          try {
            return (await mail.get(refId)).pluginId ?? null;
          } catch {
            return null;
          }
        }
        if (kind === 'im') {
          return (
            (await im.listAccounts()).find((account) => account.id === refId)?.pluginId ?? null
          );
        }
        if (kind === 'mcp') {
          const owner = await pluginInstances.ownerOf(refId);
          return owner !== null && owner.kind === 'mcp' ? owner.pluginId : null;
        }
        // 临时行（授权流程未走完的 scratch）不算账号，不可被授权（复审 M3-b）：它的三条
        // 删除路径都绕过 disconnector，授权行会留下且不会自愈。
        return await connectedApps.pluginOwnerOfConnection(refId);
      },
    });
    events.on('message.created', (payload) => {
      void imForwarder.handleMessage(payload.message).catch((error) => {
        warnQuietly('im forwarder dispatch failed', error);
      });
    });
    // IM materializer 落地（实例 = IM 账号）+ 启动对账（同 mail 的 DEV-065 纪律）。
    pluginInstances.registerMaterializer('im', createImMaterializer(im));
    await reconcileImInstanceRows(pluginInstances, im, logger);
    // D152 SSH 运维（Phase 2：库存 + materializer + broker / known hosts；审批 / 工具 /
    // 围栏在 Phase 3）。桌面装配显式传 `sshOps: true`；team 不传 →
    // fail-closed stub，避免静默落实例（创建 / 编辑与 `ssh.hosts.*` 均报
    // SSH_UNSUPPORTED_HOST）。
    if (options.sshOps === true) {
      // Broker 与 known hosts 互相引用：known hosts 的 trust 要重新探测（broker），
      // broker 的 hostVerifier / 断会话要 known hosts / hosts 的 store。用 `let` +
      // 闭包断开构造环（两者都只在真正调用时解引用）。
      let sshBrokerRef: SshBroker | null = null;
      // D152 Phase 4A：SshHostsService 的撤销路径要撤 grants，而 grants 在 hosts 之后
      // 构造（它只需要 db / clock / audit）。同样用晚绑定闭包断开构造顺序。
      let sshHostGrantsRef: SshHostGrants | null = null;
      const sshHosts = new SshHostsService({
        db: mainDb,
        clock,
        dropSessions: async (hostId) => {
          await sshBrokerRef?.disconnectHost(hostId);
        },
        // Phase 3C：取消某个 (Bot, 主机) 绑定时只断这条会话；其它 Bot 的同主机会话
        // 不受影响（会话键含 botId）。绑定变更的审计在 setBindings 内写。
        dropBotHostSession: async (botId, hostId) => {
          await sshBrokerRef?.disconnect(botId, hostId);
        },
        audit,
        statusOf: (hostId) => sshBrokerRef?.statusOf(hostId) ?? 'disconnected',
        // Phase 4A：绑定移除 / 主机删除 / 身份变更 / Bot 删除 / 插件停用 / 移交共用
        // 同一条撤销链——撤 grants（带 `ssh_grant_revoked` 审计）、取消待决 ssh 审批、
        // 发 `scope:'ssh'` 撤销事件（TaskHost 中断在途任务）。
        revokeGrantsForHost: async (hostId) => (await sshHostGrantsRef?.revokeForHost(hostId)) ?? 0,
        revokeGrantsForBotHost: async (botId, hostId) =>
          (await sshHostGrantsRef?.revokeForBotAndHost(botId, hostId)) ?? 0,
        revokeGrantsForBot: async (botId) => (await sshHostGrantsRef?.revokeForBot(botId)) ?? 0,
        cancelPendingSshForHost: async (hostId, botId) => {
          await approvals.cancelPendingForSshHost(hostId, botId);
        },
        cancelPendingSshForBot: async (botId) => {
          await approvals.cancelPendingForSshBot(botId);
        },
        // D152 4B 审查：所有 SSH 撤销路径都经这里——事件送达后，中断了几个任务就推一条
        // `tasks.interrupted`（reason `ssh_revoked`、scope `ssh`；0 不推），与 W3 的
        // MCP / 路径撤销提示同一契约。
        emitRevocation: async (event) => {
          const count = await revocations.emit(event);
          if (count > 0) {
            events.emit('tasks.interrupted', {
              count,
              reason: 'ssh_revoked',
              scope: 'ssh',
            });
          }
          return count;
        },
        logger,
      });
      const sshKnownHosts = new SshKnownHostsService({
        db: mainDb,
        clock,
        hosts: sshHosts,
        audit,
        probePresentedKey: async (hostId) => {
          if (sshBrokerRef === null) {
            throw new AppError('SSH_CONNECT_FAILED', 'SSH 运维尚未就绪');
          }
          return await sshBrokerRef.probePresentedKey(hostId);
        },
        // 信任 / 替换后旧会话不再可信（同 host key 的信任根变了）。
        dropSessions: async (hostId) => {
          await sshBrokerRef?.disconnectHost(hostId);
        },
      });
      const sshBroker = new SshBroker({
        hosts: sshHosts,
        knownHosts: sshKnownHosts,
        secrets,
        instances: pluginInstances,
        clock,
        logger,
        timers: options.timers ?? realTimerScheduler,
        events: {
          emit: (name, payload) => events.emit(name, payload),
        },
        audit,
      });
      sshBrokerRef = sshBroker;
      pluginInstances.registerMaterializer('ssh-host', createSshMaterializer(sshHosts));
      // D152 命令级持续授权：`(bot, host, verb, command hash, conversation)`，7 天过期；
      // 创建 / 使用 / 撤销写 `ssh_grant_*` 审计（只带 actionPreview / hash 前缀）。
      // `redact` 让 action_preview 在落库 / 审计前先过已知 secret 脱敏（纵深防御）。
      const sshHostGrants = new SshHostGrants({
        db: mainDb,
        clock,
        audit,
        redact: (text) => secrets.redact(text),
      });
      sshHostGrantsRef = sshHostGrants;
      // D152 Phase 4A：过期授权在启动时补写 `revoked_at = expires_at`（lazy 过期本来
      // 就满足语义；sweep 只是让过期行不再参与扫描 / UI 展示。行保留作审计）。
      try {
        const swept = await sshHostGrants.sweepExpired();
        if (swept > 0) logger.info({ count: swept }, 'expired ssh grants marked revoked');
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'ssh grant expiry sweep failed',
        );
      }
      // D152 Phase 4A：ssh-ops 停用 / 卸载 → 撤销全部 SSH 能力（断会话、撤 grants、
      // 取消待决审批、发 plugin_disabled 撤销事件）。卸载时钩子在实例 teardown 之前
      // 运行（主机 / 绑定行还在），teardown 随后软删主机。
      // D152 5A 复审 P1：同一插件的 A 被 B 当跳板时，teardown 的删除拦截会让**卸载**
      // 半途失败、留下 live 主机 / secrets。只在卸载时清掉本插件主机涉及的跳板边；
      // 停用保留链（主机 / 绑定本就保留，重新启用后链仍可用）。卸载时主机随后全部
      // 软删，链也不会以孤儿形式留存。
      plugins.attachPluginRemovalHook(async (pluginId, change) => {
        if (pluginId !== SSH_OPS_PLUGIN_ID) return;
        if (change !== 'disabled' && change !== 'uninstalled') return;
        await sshHosts.revokeAllForPluginDisabled();
        if (change === 'uninstalled') await sshHosts.clearJumpEdgesForPlugin(pluginId);
      });
      // D152 Phase 3B：远程执行的唯一入口（网关 → 工具层 → 本服务 → broker）。校验 /
      // 污点 / 例行门 / grant / 审批 / 决策后复检 / 脱敏 / 审计都收在这里；插件生效
      // 与围栏 / 工具注册同源（effective 集 + installed/enabled），网络策略读 Bot
      // 自己的 profile，Bot 软删行直接拒绝。
      const sshExec = new SshExecService({
        hosts: sshHosts,
        grants: sshHostGrants,
        approvals,
        broker: sshBroker,
        routineGate: sshRoutineGate,
        secrets,
        audit,
        clock,
        logger,
        bots,
        sshPluginActive: sshPluginActiveFor,
        // 未知 Bot / 读失败一律 none（fail closed，不绕过用户的断网选择）。
        networkPolicyOf: async (botId) => {
          const bot = await bots.get(botId);
          return bot?.profile.runtime.network_policy ?? 'none';
        },
        taint,
        // 纯只读远程命令在任意权限档（含 manual）、未污点时免审批；权限档仅记入审计。
        permissionMode,
      });
      // D152 Phase 5B：SFTP。与 exec 同一授权门 / 污点 / grant / 决策后复检；区别是
      // 下载只写 workspace 的 `.ssh-transfers`、上传只接受 workspace 内的普通文件。
      const sshSftp = new SshSftpService({
        hosts: sshHosts,
        grants: sshHostGrants,
        approvals,
        broker: sshBroker,
        secrets,
        audit,
        clock,
        logger,
        bots,
        sshPluginActive: sshPluginActiveFor,
        networkPolicyOf: async (botId) => {
          const bot = await bots.get(botId);
          return bot?.profile.runtime.network_policy ?? 'none';
        },
        taint,
        workspacePath: (identity) => gateway.workspacePath(identity),
      });
      services.sshHosts = sshHosts;
      services.sshKnownHosts = sshKnownHosts;
      services.sshBroker = sshBroker;
      services.sshHostGrants = sshHostGrants;
      services.sshExec = sshExec;
      services.sshSftp = sshSftp;
    } else {
      pluginInstances.registerMaterializer('ssh-host', createDisabledSshMaterializer());
    }
    // 2026-11-03（51 号文档 §15.8）：插件启用说明 + 激活变化通报。用户停手 30 秒后把
    // 「启用集 + 每个插件的 usage + 就绪状态」合并成一条内部事件发给 Bot。D153：这一轮
    // 是后台事务（background）——全部就绪时直接结束，有遗漏（没连账号 / 添加了账号没勾选
    // 绑定）时由 Bot 用 send_message 主动提醒用户。
    const pluginBotNotice = new PluginBotNotice({
      timers: options.timers ?? realTimerScheduler,
      logger,
      enabledPluginIds: async (botId) => (await bots.get(botId))?.profile.runtime.plugin_ids ?? [],
      snapshot: async (botId, pluginIds) => {
        const summaries = new Map((await plugins.list()).map((plugin) => [plugin.id, plugin]));
        const bot = await bots.get(botId);
        const boundSlugs = new Set<string>();
        let unavailableConnections = 0;
        for (const connectionId of bot?.profile.runtime.app_connection_ids ?? []) {
          const connection = await apps.store.get(connectionId);
          if (connection === null) continue;
          if (isExposableStatus(connection.status)) boundSlugs.add(connection.connectorId);
          else unavailableConnections += 1;
        }
        // 连接器 slug 的属主（账本之外再读目录：内置插件不进账本）。
        const connectorOwners = new Map<string, string>();
        for (const entry of await connectorCatalog.list()) {
          const slug = connectorMetaOf(entry).slug;
          const owner = await connectorCatalog.pluginIdOf(slug);
          if (owner !== null) connectorOwners.set(slug, owner);
        }
        const mailAccounts = (await mailService?.list()) ?? [];
        const imAccounts = await im.listAccounts();
        const enabled: PluginActivationEntry[] = [];
        for (const id of pluginIds) {
          const plugin = summaries.get(id);
          if (plugin === undefined) continue;
          const reasons: string[] = [];
          if (!plugin.enabled) {
            reasons.push('插件已在扩展中心停用，启用后才能使用');
          } else if (plugin.state !== 'installed') {
            reasons.push('插件尚未完成安装或正在卸载，当前不可用');
          }
          const ownedSlugs = new Set(
            plugin.items
              .filter(
                (item) =>
                  item.kind === 'connector' && item.missing !== true && item.yielded !== true,
              )
              .map((item) => item.ref),
          );
          // yielded（与其他应用 slug / 名称冲突而让位）的连接器：用户无法连接，单独说明。
          const yieldedSlugs = new Set(
            plugin.items
              .filter((item) => item.kind === 'connector' && item.yielded === true)
              .map((item) => item.ref),
          );
          for (const [slug, owner] of connectorOwners) {
            if (owner === id && !yieldedSlugs.has(slug)) ownedSlugs.add(slug);
          }
          if (ownedSlugs.size > 0) {
            const slots = [...ownedSlugs];
            const bound = slots.filter((slug) => boundSlugs.has(slug));
            if (bound.length === 0) {
              if (unavailableConnections > 0) {
                reasons.push('已绑定的账号当前不可用，需要重新连接');
              } else if (yieldedSlugs.size > 0) {
                reasons.push('连接器与其他应用冲突而让位，当前无法连接');
              } else {
                reasons.push('尚未连接账号或未在员工详情勾选绑定任何账号');
              }
            } else if (bound.length < slots.length) {
              reasons.push(`还有 ${slots.length - bound.length} 个连接器尚未绑定账号`);
            }
          } else if (yieldedSlugs.size > 0) {
            reasons.push('连接器与其他应用冲突而让位，当前无法连接');
          }
          if (plugin.counts.mail > 0 || plugin.providesInstances.includes('mail')) {
            const accounts = mailAccounts.filter((account) => account.pluginId === id);
            if (accounts.length === 0) reasons.push('尚未添加任何邮箱账号');
            else if (!accounts.some((account) => account.botIds.includes(botId))) {
              reasons.push('已添加邮箱账号，但未勾选绑定到本员工');
            }
          }
          if (plugin.counts.im > 0 || plugin.providesInstances.includes('im')) {
            const accounts = imAccounts.filter((account) => account.pluginId === id);
            if (accounts.length === 0) reasons.push('尚未添加任何即时通讯账号（如微信）');
            else if (!accounts.some((account) => account.botIds.includes(botId))) {
              reasons.push('已添加账号，但未在插件卡片里勾选绑定到本员工');
            }
          }
          // P4-M2：mcp 实例 = 工具服务，注入 = 插件启用 ∧ 本 Bot 在插件卡里勾选
          // 授权（`mcp_server_ids`）；固定投影贡献（counts.mcp）随启用自动可用，无需此步。
          if (plugin.providesInstances.includes('mcp')) {
            const instanceServerIds = (await settings.get()).mcpServers
              .filter(
                (server) => server.source?.kind === 'instance' && server.source.pluginId === id,
              )
              .map((server) => server.id);
            if (instanceServerIds.length === 0) {
              reasons.push('尚未添加任何工具服务');
            } else {
              const selected = new Set(
                (await bots.get(botId))?.profile.runtime.mcp_server_ids ?? [],
              );
              if (!instanceServerIds.some((serverId) => selected.has(serverId))) {
                reasons.push('已添加工具服务，但未在插件卡里勾选授权给本员工');
              }
            }
          }
          enabled.push({
            id,
            name: plugin.name,
            usage: plugin.usage,
            enabled: plugin.enabled,
            status: reasons.join('；'),
          });
        }
        return { enabled };
      },
      displayNameOf: async (pluginId) => (await plugins.displayNameOf(pluginId)) ?? pluginId,
      conversationFor: async (botId) => {
        try {
          // 没有直聊时创建一个（与 wiki 入库同口径）：提醒必须有落点，否则用户
          // 修好绑定之前永远不会知道 Bot 需要什么。
          return (await conversations.openDirect(botId)).conversation.id;
        } catch {
          return null;
        }
      },
      // D153: the notice starts a background transaction — the bot only speaks
      // when a prerequisite is missing (`send_message`), never to report state.
      deliver: async ({ botId, conversationId, event, text }) => {
        if (servicesClosed.closed) return;
        await orchestrator.deliverEventToBot(botId, conversationId, event, text, {
          internal: true,
          background: true,
        });
      },
    });
    // 重启基线：已启用的插件不算这一轮新增，只有真实变化才通报。
    for (const bot of await bots.listActive()) {
      pluginBotNotice.hydrate(bot.id, bot.profile.runtime.plugin_ids ?? []);
    }
    services.pluginBotNotice = pluginBotNotice;
    // 统一触发（长期收益）：Bot runtime（plugin_ids / app_connection_ids）的任何
    // 写入都经 `bot.updated` 进来，不再依赖每个 RPC 各自记得调用 note()；
    // 是否有真实变化由 PluginBotNotice 的整份状态签名判定。
    const noticeRuntime = new Map<string, string>();
    const noticeRuntimeKey = (bot: Bot): string =>
      JSON.stringify([
        bot.profile.runtime.plugin_ids ?? [],
        bot.profile.runtime.app_connection_ids,
      ]);
    for (const bot of await bots.listActive()) noticeRuntime.set(bot.id, noticeRuntimeKey(bot));
    events.on('bot.updated', ({ bot }) => {
      const next = noticeRuntimeKey(bot);
      const previous = noticeRuntime.get(bot.id);
      noticeRuntime.set(bot.id, next);
      if (previous === undefined) {
        // 启动后新建的 Bot：以创建时的启用集作基线，避免第一次只改绑定时把已有插件
        // 误报成「本批新增」。
        pluginBotNotice.hydrate(bot.id, bot.profile.runtime.plugin_ids ?? []);
        return;
      }
      if (previous !== next) pluginBotNotice.note(bot.id);
    });
    // D88 Bot 资产移交：适配器框架 + 宿主（移交卡、确定性执行、恢复）。
    const handoverBotWriter: HandoverBotWriter = {
      get: async (botId) => bots.get(botId),
      updateProfile: async (botId, mutate) => {
        const updated = await bots.update(botId, mutate((await bots.getOrThrow(botId)).profile));
        events.emit('bot.updated', { bot: updated });
        return updated;
      },
    };
    const handoverRevoke = async (serverId: string, botIds: string[]): Promise<void> => {
      const count = await revocations.emit({ scope: 'mcp', botIds, serverId });
      if (count > 0) {
        events.emit('tasks.interrupted', { count, reason: 'permission_revoked', scope: 'mcp' });
      }
    };
    const handoverModelOptions = async () => chatModelOptions(await providers.list());
    // 换外部智能体时的规则与 bots.update / 新建 Bot 同源（目录、默认权限档）。
    const handoverAgents: HandoverAgentPolicy = {
      selectable: (agentId) => {
        try {
          assertAgentSelectable(agentCatalog, agentId);
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      defaultPermission: (agentId) =>
        findAgentEntry(agentCatalog, agentId)?.tier === 'preview' ? 'ask' : 'workspace',
    };
    // P1：记忆按条复制、承诺随定时任务迁移（每个 Bot 一个 memory.db，按 Bot 取库）。
    const handoverMemory: HandoverMemoryPort = {
      get: async (botId, itemId) => memory.getItemFor(botId, itemId),
      activeItems: async (botId) => memory.activeItemsFor(botId),
      search: async (botId, query, limit) => memory.searchActiveFor(botId, query, limit),
      findCopy: async (botId, handoverId, fromItemId) =>
        memory.findHandoverCopy(botId, handoverId, fromItemId),
      activeWithContent: async (botId, content) => memory.activeWithContentFor(botId, content),
      insertCopy: async (botId, item) => memory.insertHandoverCopy(botId, item),
      embed: (botId, item) => memory.embedItem(botId, item),
      voidCommitment: async (botId, itemId) => memory.voidCommitment(botId, itemId),
    };
    const handoverConversations = {
      get: async (conversationId: string) => conversations.get(conversationId),
      memberBotIds: async (conversationId: string) => conversations.memberBotIds(conversationId),
      // 62.11 C3: the owner scopes the opened chat per principal (the handover's
      // source conversation owner); omitted = the single-user chat.
      directIdFor: async (botId: string, ownerPrincipalId?: string | null) =>
        (
          await conversations.openDirect(
            botId,
            ownerPrincipalId != null && ownerPrincipalId.length > 0
              ? { ownerPrincipalId }
              : undefined,
          )
        ).conversation.id,
    };
    // Explicit annotation: the adapters' `ownerPrincipalOfHandover` closures
    // capture `handover` (the host owns the answer), which would otherwise make
    // the initializer self-referential for type inference.
    const handover: HandoverHost = new HandoverHost({
      db: mainDb,
      logger,
      bots,
      conversations,
      messages,
      approvals,
      store: new HandoverStore({ db: mainDb, clock }),
      registry: new HandoverRegistry([
        new ModelAdapter({
          bots: handoverBotWriter,
          modelOptions: handoverModelOptions,
          agents: handoverAgents,
        }),
        new AppAdapter({
          bots: handoverBotWriter,
          connections: apps.store,
          appName: async (connectionId) =>
            (await connectedApps.view(connectionId))?.appName ?? null,
          revoke: handoverRevoke,
        }),
        new McpAdapter({
          bots: handoverBotWriter,
          servers: async () => (await settings.get()).mcpServers,
          revoke: handoverRevoke,
        }),
        new MailAdapter({
          mail: {
            // 移交盘点只列该 Bot 当前可见的账号（属主插件在启用集里；无主历史账号恒可见）。
            accountsForBot: async (botId) => {
              const bot = await bots.get(botId);
              const enabled = new Set(bot?.profile.runtime.plugin_ids ?? []);
              return visibleMailAccounts(await mail.accountsForBot(botId), enabled);
            },
            boundBotIds: async (accountId) =>
              (await mail.store.get(accountId)) === null
                ? null
                : (await mail.store.bindings(accountId)).map((binding) => binding.botId),
            addBinding: async (accountId, botId) => mail.addBinding(accountId, botId),
            removeBinding: async (accountId, botId) => mail.removeBinding(accountId, botId),
            retargetPendingAlerts: async (accountId, fromBotId, toBotId) =>
              mail.retargetPendingAlerts(accountId, fromBotId, toBotId),
          },
        }),
        new ScheduleAdapter({
          todos: {
            onScheduleTransferred: async (moved) => todos.onScheduleTransferred(moved),
            isBoardTodo: (todoId) => todos.isBoardTodo(todoId),
          },
          schedules: {
            listActiveForBot: async (botId) => schedules.listActiveForBot(botId),
            get: async (scheduleId) => schedules.store.get(scheduleId),
            transferTo: async (scheduleId, target) => schedules.transferTo(scheduleId, target),
            transferredTo: async (scheduleId, botId) => schedules.transferredTo(scheduleId, botId),
            describeWhen: (row) => schedules.describeWhen(row),
          },
          conversations: handoverConversations,
          memory: handoverMemory,
          // 62.11 C3: transferred assets land in the target bot's chat of the
          // handover's source conversation owner.
          ownerPrincipalOfHandover: async (handoverId) =>
            handover.ownerPrincipalOfHandover(handoverId),
        }),
        new WatchAdapter({
          watches: {
            listLiveForBot: async (botId) => watches.listLiveForBot(botId),
            get: async (watchId) => watches.get(watchId),
            countLiveForBot: async (botId) => watches.countLiveForBot(botId),
            transferTo: async (watchId, target) => watches.transferTo(watchId, target),
            profileKeyFor: (botId) => watches.profileKeyFor(botId),
            allowsLoopback: (conversationId) => watches.allowsLoopback(conversationId),
          },
          conversations: handoverConversations,
          ownerPrincipalOfHandover: async (handoverId) =>
            handover.ownerPrincipalOfHandover(handoverId),
        }),
        new TriggerAdapter({
          triggers: {
            listLiveForBot: async (botId) => triggers.listLiveForBot(botId),
            get: async (triggerId) => triggers.get(triggerId),
            countLiveForBot: async (botId) => triggers.countLiveForBot(botId),
            transferTo: async (triggerId, target) => triggers.transferTo(triggerId, target),
            describe: (row) => triggers.describe(row),
          },
          conversations: handoverConversations,
          ownerPrincipalOfHandover: async (handoverId) =>
            handover.ownerPrincipalOfHandover(handoverId),
        }),
        new SkillAdapter({
          skills: {
            privateEntries: async (botId) =>
              (await skills.listForBot(botId)).filter((entry) => entry.scope === 'private'),
            privateEntry: async (botId, name) =>
              (await skills.botSkillRow(botId, name)) === null
                ? null
                : await skills.entryFor(botId, name),
            contentAvailable: async (botId, name) => {
              const row = await skills.botSkillRow(botId, name);
              return row !== null && (await skills.dirOf(row)) !== null;
            },
            isHandoverCopy: async (fromBotId, toBotId, name) =>
              skills.isHandoverCopy(fromBotId, toBotId, name),
            copyForHandover: (input) => skills.copyForHandover(input),
          },
        }),
        new MemoryAdapter({ memory: handoverMemory, clock: () => clock.now() }),
        // P2：Wiki 与组件在后台 handover_copy 作业里复制。
        new WikiAdapter({
          // D92 T1b WP9: handover stays bot-only — every call pins the bot owner.
          wiki: {
            exists: (botId) => wiki.exists({ kind: 'bot', id: botId }),
            pageStats: (botId) => wiki.pageStats(botId),
            tree: (botId) => wiki.tree({ kind: 'bot', id: botId }),
            pageTitle: (botId, pagePath) => {
              try {
                return wiki.readPage({ kind: 'bot', id: botId }, pagePath).title;
              } catch {
                return pagePath;
              }
            },
            search: (botId, query, limit) => wiki.search({ kind: 'bot', id: botId }, query, limit),
            copySize: (botId, pages) => wiki.copySize(botId, pages),
            pageConflict: (fromBotId, toBotId, pagePath) =>
              wiki.pageConflict(fromBotId, toBotId, pagePath),
            copyForHandover: (input) => wiki.copyForHandover(input),
          },
          publish: (event, payload) => events.emit(event as never, payload as never),
        }),
        new WidgetAdapter({
          widgets: {
            candidates: async (botId) => widgetService.handoverCandidates(botId),
            conversationScopedCount: async (botId) => widgetService.conversationScopedCount(botId),
            findCopy: async (widgetId, toBotId) =>
              widgetService.findHandoverCopy(widgetId, toBotId),
            blocker: async (widgetId, toBotId, toName) =>
              widgetService.handoverCopyBlocker(widgetId, toBotId, toName),
            copy: async (widgetId, toBotId, toName) =>
              widgetService.copyForHandover(widgetId, toBotId, toName),
          },
        }),
        // D74 P2：工作流目录随移交迁到接手方（阶段 3 复制、阶段 5 清理来源）。
        new WorkflowAdapter({ workflows: workflowHandoverPort(workflowService) }),
        // D152 §9.6：SSH 主机绑定作为移交项（grant 不随行；两边会话断开）。
        // `sshOps: false`（team / 精简装配）不注册，盘点里不出现。
        ...(services.sshHosts !== null
          ? [
              new SshAdapter({
                hosts: {
                  list: async (botId) => services.sshHosts!.listBoundHostSummaries(botId),
                  get: async (hostId) => {
                    const host = await services.sshHosts!.get(hostId);
                    return host === null ? null : { id: host.id };
                  },
                  bind: async (botId, hostId) => services.sshHosts!.bindBot(botId, hostId),
                  unbind: async (botId, hostId) =>
                    services.sshHosts!.unbindBot(botId, hostId, 'handover'),
                  isBound: async (botId, hostId) => services.sshHosts!.isBound(botId, hostId),
                  prepareTarget: async (botId, hostId) =>
                    services.sshHosts!.prepareHandoverTarget(botId, hostId),
                },
              }),
            ]
          : []),
      ]),
      modelOptions: handoverModelOptions,
      agents: handoverAgents,
      updateProfile: handoverBotWriter.updateProfile,
      schedule: scheduleFacade,
      jobs,
      copyLeftovers: {
        discard: (handoverId, toBotId) => wiki.discardHandoverLeftovers(handoverId, toBotId),
        sweep: (keep) => wiki.sweepHandoverLeftovers(keep),
      },
      assetCounts: async (botId) => ({
        memory: (await memory.activeItemsFor(botId)).length,
        wikiPages: wiki.pageStats(botId).length,
        skills: await skills.skillCount(botId),
        widgets: (await widgetService.listForBot(botId)).length,
        workflows: await workflowService.handoverCount(botId),
      }),
      publish: (event, payload) => events.emit(event as never, payload as never),
      deliverEvent: async (botId, conversationId, event, text, opts) => {
        await orchestrator.deliverEventToBot(botId, conversationId, event, text, opts);
      },
    });
    handoverHost = handover;
    // Commitment linkage (docs/design/04-memory.md): a due-dated commitment
    // creates a one-shot task; void / retracted cancels it. Internal events;
    // the bus does not await its listeners, so each logs its own failure.
    events.on('memory.commitment_created', (payload) => {
      void schedules.onCommitmentCreated(payload).catch((error) => {
        warnQuietly('commitment schedule creation failed', error);
      });
    });
    events.on('memory.commitment_invalidated', (payload) => {
      void schedules.onCommitmentInvalidated(payload.botId, payload.commitmentId).catch((error) => {
        warnQuietly('commitment schedule cancellation failed', error);
      });
    });
    const lifecycle = new LifecycleService({
      paths,
      logger,
      mainDb,
      runsDb,
      bots,
      conversations,
      projects,
      // D154: deletionPreview reports the Bot Home occupancy (best effort).
      botHome,
      messages,
      attachments,
      jobs,
      grants,
      abortRunsForConversation: (id) => orchestrator.abortRunsForConversation(id),
      abortRunsForBot: (id) => orchestrator.abortRunsForBot(id),
      abortRunsForBotInConversation: async (botId, conversationId) =>
        orchestrator.abortRunsForBotInConversation(botId, conversationId),
      onProjectMemberRemoved: async (botId, conversationId) =>
        orchestrator.projectMemberRemoved(botId, conversationId),
      delegations: {
        onConversationDeleted: async (conversationId) =>
          orchestrator.delegationsOnConversationDeleted(conversationId),
        prepareBotDeletion: async (botId) => orchestrator.delegationsOnBotDeleted(botId),
      },
      // D73 P2: taint rows follow their conversation / the bot's own direct chats.
      taint: {
        deleteForConversation: async (conversationId) =>
          taint.deleteForConversation(conversationId),
        deleteForBotInConversations: async (botId, ids) =>
          taint.deleteForBotInConversations(botId, ids),
      },
      // D73 P1: the bot's persistent app-tool grants are revoked with the bot / its membership.
      appGrants: {
        revokeForBot: async (botId) => appToolGrants.revokeForBot(botId),
        revokeForBotInConversation: async (botId, conversationId) =>
          appToolGrants.revokeForBotInConversation(botId, conversationId),
      },
      // git 远程操作的持续授权同上（本对话内 / 对该 Bot）。
      gitRemoteGrants: {
        revokeForBot: async (botId) => gitRemoteGrants.revokeForBot(botId),
        revokeForBotInConversation: async (botId, conversationId) =>
          gitRemoteGrants.revokeForBotInConversation(botId, conversationId),
      },
      // D72 P5: kept agent sessions die with their conversation / bot / membership.
      agentSessions: {
        onConversationDeleted: async (conversationId) =>
          orchestrator.agentSessionsOnConversationDeleted(conversationId),
        prepareBotDeletion: async (botId) => orchestrator.agentSessionsOnBotDeleted(botId),
        onProjectMemberRemoved: async (botId, conversationId) =>
          orchestrator.agentSessionsOnProjectMemberRemoved(botId, conversationId),
      },
      memory: {
        onConversationDeleted: async (conversationId, memberBotIds) =>
          memory.onConversationDeleted(conversationId, memberBotIds),
        onProjectMemberRemoved: async (botId, conversationId) =>
          memory.onProjectMemberRemoved(botId, conversationId),
        prepareBotDeletion: async (botId) => memory.prepareBotDeletion(botId),
        memoryItemCount: async (botId) => memory.memoryItemCount(botId),
      },
      // Bot OKR：删除 Bot 时清掉它的 OKR 行并取消它的空闲提醒计时。
      okr: {
        prepareBotDeletion: async (botId) => {
          okrMonitorRef.monitor?.forgetBot(botId);
          await okrs.deleteByBot(botId);
        },
      },
      skills: {
        prepareBotDeletion: async (botId) => skills.prepareBotDeletion(botId),
        skillCount: async (botId) => skills.skillCount(botId),
      },
      wiki: {
        prepareBotDeletion: (botId) => wiki.prepareBotDeletion(botId),
        prepareProjectDeletion: (projectId) => wiki.prepareProjectDeletion(projectId),
        wikiPageCount: async (botId) => wiki.pageCount({ kind: 'bot', id: botId }),
      },
      wikiIndex: {
        closeProject: async (projectId) => wikiIndexes.closeProject(projectId),
      },
      schedules: {
        deleteForConversation: async (conversationId) =>
          schedules.deleteForConversation(conversationId),
        prepareBotDeletion: async (botId) => schedules.prepareBotDeletion(botId),
        cancelForBotInConversation: async (botId, conversationId) =>
          schedules.cancelForBotInConversation(botId, conversationId),
      },
      // D90: todos fall back to draft when their executor / group / schedule's conversation goes.
      workbench: {
        onConversationDeleting: async (conversationId) =>
          todos.onConversationDeleting(conversationId),
        onExecutorChanged: async () => todos.onExecutorChanged(),
      },
      board: {
        onProjectDeleting: (projectId) => board.onProjectDeleting(projectId),
        onMemberRemoved: async (projectId, botId) => board.onMemberRemoved(projectId, botId),
        onBotDeleting: async (botId) => board.onBotDeleting(botId),
      },
      // W7: watches of a deleted conversation / bot (or a bot removed from the group) are removed.
      watches: {
        deleteForConversation: async (conversationId) =>
          watches.deleteForConversation(conversationId),
        prepareBotDeletion: async (botId) => watches.prepareBotDeletion(botId),
        removeForBotInConversation: async (botId, conversationId) =>
          watches.removeForBotInConversation(botId, conversationId),
      },
      // D146：触发器算 Bot 的个人资产，随对话 / Bot 删除清理、移出项目组即取消。
      triggers: {
        deleteForConversation: async (conversationId) =>
          triggers.deleteForConversation(conversationId),
        prepareBotDeletion: async (botId) => triggers.prepareBotDeletion(botId),
        cancelForBotInConversation: async (botId, conversationId) =>
          triggers.cancelForBotInConversation(botId, conversationId),
      },
      mail: {
        prepareBotDeletion: async (botId) => mail.prepareBotDeletion(botId),
      },
      // D107：删除 Bot 时清它的 IM 绑定（账号保留，同 mail）。
      im: {
        prepareBotDeletion: async (botId) => im.prepareBotDeletion(botId),
      },
      // D152：删除 Bot 时撤销 SSH 能力（绑定 / grants / 会话 / 待决 ssh 审批 /
      // 在途任务）；主机保留。sshOps 未装配时 services.sshHosts 为 null。
      ...(services.sshHosts !== null
        ? {
            ssh: {
              prepareBotDeletion: async (botId) =>
                await services.sshHosts!.prepareBotDeletion(botId),
              removeProjectMember: async (botId, conversationId) => {
                await services.sshHostGrants?.revokeForBotAndConversation(botId, conversationId);
                await approvals.cancelPendingForSshConversation(conversationId, botId);
                const count = await revocations.emit({
                  scope: 'ssh',
                  reason: 'plugin_disabled',
                  botIds: [botId],
                  conversationId,
                });
                if (count > 0) {
                  events.emit('tasks.interrupted', {
                    count,
                    reason: 'ssh_revoked',
                    scope: 'ssh',
                  });
                }
              },
            },
          }
        : {}),
      // D81: a deleted bot's widgets (conversation deletion cascades through the FK).
      widgets: {
        prepareBotDeletion: async (botId) => widgetService.deleteForBot(botId),
      },
      // P11: pages die with their conversation / bot; clearBotData also wipes
      // the partition and tombstones the bot against late ensurePage calls.
      browser: {
        closeForConversation: async (conversationId, memberBotIds) => {
          for (const botId of memberBotIds) {
            await services.browserRpc.close({ botId, conversationId, permanent: true });
          }
        },
        closeForBotInConversation: async (botId, conversationId) => {
          await services.browserRpc.close({ botId, conversationId, permanent: true });
        },
        prepareBotDeletion: async (botId) => {
          await services.browserRpc.clearBotData({ botId });
        },
      },
    });
    const jobsRunner = new JobsRunner({
      engine,
      router: llmRouter,
      scheduler,
      jobs,
      settings,
      bots,
      conversations,
      messages,
      usage,
      runs,
      secrets,
      orchestrator,
      logger,
      memory,
      clock,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      ...(options.principals !== undefined ? { principalScoped: true } : {}),
      skills,
      sandbox,
      paths,
      publish: (event, payload) => events.emit(event as never, payload as never),
      wiki,
      wikiIndexFor: async (owner) =>
        owner.kind === 'bot'
          ? await memory.storeFor(owner.id)
          : await wikiIndexes.forProject(owner.id),
      schedules,
      watches,
      triggers,
      mail,
      im,
      routing: channelRouting,
      handover,
      gateway,
      attachments,
    });

    lifecycleForBoard = lifecycle;
    groupLeaderLifecycleRef.current = {
      deleteBot: (botId) => lifecycle.deleteBot(botId),
      projectConversationIdsOf: (botId) => lifecycle.projectConversationIdsOf(botId),
    };
    await jobs.resetRunningToPending();
    // Provider limits apply before recovery launches anything (re-queued
    // tasks, wake runs — D75 审查 LOW-5).
    scheduler.setConcurrency((await settings.get()).providerConcurrency);
    // D75 W3 (design 30 §4.3): every status change of a task — whoever
    // publishes it (task host, executor, lease waits) — redraws its card.
    events.on('run.status', ({ run }) => {
      if (run.loopType === 'task') orchestrator.tasks.publishUpdate(run.id);
    });
    // D75 §7.4: task repair → blanket interruption → re-queue + reconciliation.
    await orchestrator.recoverInterrupted();
    // D88: after the pending cards were cancelled above — cancelled cards close their
    // handovers, interrupted executions continue with their remaining items.
    try {
      await handover.recover();
    } catch (error) {
      warnQuietly('handover recovery failed', error);
    }
    // D75 §3.2 reaper: re-deliver unconsumed task results, enforce the
    // wall-clock / token caps.
    taskSweepTimer = setInterval(() => {
      if (taskSweepTimer === null) return;
      void orchestrator.tasks.sweep().catch((error) => {
        warnQuietly('task sweep failed', error);
      });
    }, TASK_SETTLE_SWEEP_MS);
    taskSweepTimer.unref?.();
    // D70：存量用户（升级前已完成引导）没有管家——启动时幂等补建（不访谈，
    // 只发确定性欢迎语）。新用户的管家由引导完成时的 butler.ensure 建立。
    if ((await settings.get()).onboarding.completed) {
      try {
        await orchestrator.ensureButler();
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'butler ensure at startup failed',
        );
      }
    }
    // P06: installs never survive a restart — anything stuck `installing` is
    // a dead process's work. Doctor runs at startup and once a day
    // (docs/dev/phases/P06-environment.md 范围: 体检时机), both best-effort.
    await environment.recoverInterrupted();
    // D104: interrupted plugin installs / uninstalls are rolled back the same way, and
    // the installed+enabled plugins' runtime state (connector entries) is rebuilt. A
    // failure here must never keep core from starting — the list simply shows what is
    // missing until the next restart.
    try {
      await plugins.start();
    } catch (error) {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'plugin registry start failed',
      );
    }
    // 插件安装 / 更新 / 启停 / 撤销都会广播 `plugins.changed`：用到该插件的 Bot
    // 一律重算状态（更新带来的 usage 变化也在此覆盖）。放在 plugins.start() 之后，
    // 避免启动恢复 / 对账产生的广播误唤醒。
    events.on('plugins.changed', ({ ids }) => {
      void (async () => {
        const affected = new Set(ids);
        for (const bot of await bots.listActive()) {
          if ((bot.profile.runtime.plugin_ids ?? []).some((id) => affected.has(id))) {
            pluginBotNotice.note(bot.id);
          }
        }
      })().catch((error) => {
        warnQuietly('plugin change notice failed', error);
      });
    });
    // 安装通报是 Bot 内部事务（事件自带 internal 标记）：照常触发 Bot 续任务，
    // 但不进用户可见对话。D153：这一轮是后台事务（background）——需要用户操作时
    // 由 Bot 用 send_message 主动说明。
    environment.setNotifier((botId, conversationId, event, text, opts) => {
      // System-approval / install callbacks can race stack.cleanup() (CI macOS
      // saw "database connection is not open" as an unhandled rejection after
      // every test had already passed). Skip once services are closing, and
      // keep the delivery off the environment manager's own flow.
      if (servicesClosed.closed) return;
      void orchestrator
        .deliverEventToBot(botId, conversationId, event, text, {
          ...opts,
          background: true,
        })
        .catch((error) => {
          warnQuietly('environment notify failed', error);
        });
    });
    const dailyDoctorTimer = setInterval(() => {
      if (servicesClosed.closed) return;
      // P12: keep the skills enhanced-verdict cache fresh with the doctor.
      services.refreshEnhancedAvailability();
      void environment.recheck().catch((error) => {
        warnQuietly('daily environment check failed', error);
      });
    }, ENV_DOCTOR_INTERVAL_MS);
    dailyDoctorTimer.unref?.();
    envDoctorTimerRef.timer = dailyDoctorTimer;
    // P07 consolidation due-check: startup catch-up + every 30 minutes; the
    // job itself runs once per bot per local day after 03:00.
    const consolidationTimer = setInterval(() => {
      if (servicesClosed.closed) return;
      void memory.enqueueDueConsolidations().catch((error) => {
        warnQuietly('consolidation scheduling failed', error);
      });
    }, CONSOLIDATION_CHECK_INTERVAL_MS);
    consolidationTimer.unref?.();
    consolidationTimerRef.timer = consolidationTimer;
    try {
      await memory.enqueueDueConsolidations();
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'startup consolidation scheduling failed',
      );
    }
    // P09 weekly lint due-check: startup catch-up + every 30 minutes; the job
    // itself runs once per bot per week since the last wiki lint (BR-P09-003:
    // ingest completions do not reset the clock).
    const wikiLintTimer = setInterval(() => {
      if (servicesClosed.closed) return;
      void wiki.enqueueDueLints().catch((error) => {
        warnQuietly('wiki lint scheduling failed', error);
      });
    }, WIKI_LINT_CHECK_INTERVAL_MS);
    wikiLintTimer.unref?.();
    wikiLintTimerRef.timer = wikiLintTimer;
    try {
      // BR-P09-009: reconcile git worktrees against wiki_fts before anything
      // schedules maintenance (a crash between commit and incremental FTS
      // update is healed here).
      await wiki.reconcileFts();
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'startup wiki fts reconciliation failed',
      );
    }
    try {
      await wiki.enqueueDueLints();
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'startup wiki lint scheduling failed',
      );
    }
    // A close racing this best-effort check must not log into a dead logger
    // (the sync throw inside pino becomes an unhandled rejection).
    void environment.recheck().catch((error) => {
      warnQuietly('environment startup check failed', error);
    });
    // D154 补充（2026-12-11）：启动时对已存在的 active Bot 幂等补齐 home。
    // 运行时新建的 Bot 仍在首个 cwd=home 的任务启动时懒创建；这里只覆盖启动
    // 那一刻已有的 Bot。单个 Bot 失败只记 warn，绝不阻塞启动。
    // 启动自愈：历史不一致行（profile.identity.name 已写、bots.name 仍是占位名）
    // 以 profile 为准回写展示名，避免侧栏与 Bot 自我认知分叉。
    try {
      const repaired = await bots.repairNameMismatches();
      if (repaired.length > 0) {
        logger.info({ bots: repaired, count: repaired.length }, 'bot name mismatch repaired');
      }
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'bot name mismatch repair failed',
      );
    }
    try {
      const activeBots = await bots.listActive();
      const backfill = botHome.backfill(activeBots.map((bot) => bot.id));
      for (const failure of backfill.failed) {
        logger.warn(
          { botId: failure.botId, code: failure.code, message: failure.message },
          'bot home backfill failed',
        );
      }
      logger.info(
        { bots: activeBots.length, created: backfill.created, existing: backfill.existing },
        'bot home backfill finished',
      );
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'bot home backfill failed',
      );
    }
    // 从这里起可能启动真实执行（见 CoreServices.executorsArmed 注释）——此后
    // 终局失败时 update.activeRuns 不再放行空集（fail-closed，红线「不得强制
    // 中断」）。
    services.executorsArmed = true;
    await jobsRunner.start();
    // AI 内容举报发送器（§6.7）：崩溃残留 sending → pending，启动立即 tick 一轮
    //（关应用时没发完的举报续发）。
    await services.domain?.reports.start();
    // P10: fire tasks missed while the app was closed, then arm the single
    // schedule timer (docs/dev/phases/P10-proactive.md 范围: 错过补触发).
    // D90: memos trashed longer than the retention window go for good; todos whose executor /
    // schedule vanished while the app was closed fall back to draft BEFORE catch-up dispatches.
    try {
      await memos.purgeExpired();
    } catch (error) {
      warnQuietly('startup memo purge failed', error);
    }
    try {
      await todos.reconcile();
    } catch (error) {
      warnQuietly('startup todo reconcile failed', error);
    }
    try {
      await schedules.catchUpMissed();
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'startup schedule catch-up failed',
      );
    }
    // D146: app_start triggers evaluate once per process start (enqueue only; the
    // jobs runner does the waking). A broken evaluation must never block startup.
    try {
      await triggers.evaluateAppStart(await triggers.recordBoot());
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'startup app_start trigger evaluation failed',
      );
    }
    await schedules.start();
    // W7: overdue watches check right away, then the worker follows next_check_at.
    // In the app port B is bound after this (process-entry): checks that found
    // no browser host are deferred without counting a failure, and binding
    // the host wakes the worker.
    await watches.start();
    services.browserRpc.onBound(() => watches.wake());
    // Checkpoint retention sweep (docs/dev/phases/P04-project.md): background,
    // best-effort — a swept repo only makes old reverts report unavailable.
    void workdirRuntime
      .applyRetention()
      .then((swept) => {
        if (swept.length > 0) logger.info({ swept }, 'checkpoint retention applied');
      })
      .catch((error) => {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'checkpoint retention failed',
        );
      });

    // Orphaned attachments (rows never bound to a message past their TTL, and
    // files no row references — e.g. the pre-D86 send queue's leftovers):
    // best-effort, conservative, logged.
    try {
      const swept = await attachments.sweepOrphans();
      if (swept.expiredRows > 0 || swept.orphanFiles > 0) {
        logger.info(swept, 'orphaned attachments swept');
      }
    } catch (error) {
      warnQuietly('attachment orphan sweep failed', error);
    }

    // D140-4: orphan worktree reaper (once at startup, then daily). Trees
    // without a non-terminal task, older than the retention window, and not
    // part of any registered mount are removed; the audit names them.
    const reapWorktrees = (): void => {
      void (async () => {
        const reaped = await worktrees.reap({
          workdirs: (await workdirsService.listAll()).map((workdir) => workdir.path),
          activeTasks: await runs.listNonTerminalTasks(),
          // A tree that is (or contains) a registered mount is user-visible data.
          isMounted: async (candidate) =>
            (await mountRegistration.registeredWindowsPaths()).some(
              (registered) =>
                isInsidePath(candidate, registered) || isInsidePath(registered, candidate),
            ),
          now: clock.now(),
        });
        if (reaped.length === 0) return;
        logger.info({ reaped }, 'orphan worktrees reaped');
        try {
          // A sweep has no run context (no run id / bot) — recordSystem is the
          // host-action form of the audit (audit_log.run_id stays null).
          await audit.recordSystem('worktree_reaped', { paths: reaped });
        } catch (error) {
          warnQuietly('worktree reap audit failed', error);
        }
      })().catch((error) => {
        // The startup sweep can outlive a fast close: the raw logger would
        // throw on the closed DB instead of reporting anything.
        warnQuietly('worktree reaper failed', error);
      });
    };
    reapWorktrees();
    worktreeReaperTimer = setInterval(reapWorktrees, WORKTREE_REAPER_INTERVAL_MS);
    worktreeReaperTimer.unref?.();

    // 存储自动维护（设置「存储」分区的后台部分）：仅本机 SQLite 宿主，启动 + 每日，
    // 只做 auto-safe 动作（孤儿/超期请求存档、未引用海报）；失败只 warn，不阻塞启动。
    if (storage !== null) {
      const runStorageMaintenance = (): void => {
        if (servicesClosed.closed) return;
        void storage
          .sweep()
          .then((results) => {
            if (results === null) return;
            const changed = results.filter(
              (item) =>
                item.freedBytes > 0 ||
                item.deletedFiles > 0 ||
                item.compressedFiles > 0 ||
                item.failures.length > 0,
            );
            if (changed.length > 0) {
              logger.info(
                {
                  results: changed.map((item) => ({
                    id: item.id,
                    freedBytes: item.freedBytes,
                    deletedFiles: item.deletedFiles,
                    compressedFiles: item.compressedFiles,
                    failures: item.failures.length,
                  })),
                },
                'storage maintenance sweep finished',
              );
            }
          })
          .catch((error) => {
            warnQuietly('storage maintenance sweep failed', error);
          });
      };
      runStorageMaintenance();
      storageSweepTimer = setInterval(runStorageMaintenance, STORAGE_MAINTENANCE_SWEEP_INTERVAL_MS);
      storageSweepTimer.unref?.();
    }

    // Exposed for diagnostics and tests; the provider opened them and closes
    // them in `close()`.
    services.mainDb = mainDb;
    services.runsDb = runsDb;
    // D48 Bot 模板：导入时外部智能体引擎在本机不可用（实验开关/目录）→ 回退内置。
    const botTemplates = new BotTemplateService({
      paths,
      clock,
      logger,
      bots,
      avatars,
      skills,
      workflows: {
        exportForTemplate: (botId) => workflowService.collectForTemplate(botId),
        importFromTemplate: (botId, workflow) =>
          workflowService.installFromTemplate(botId, workflow),
      },
      agentSelectable: (agentId) => {
        try {
          assertAgentSelectable(agentCatalog, agentId);
          return true;
        } catch {
          return false;
        }
      },
    });
    services.domain = {
      settings,
      secrets,
      bots,
      avatars,
      userProfileAvatars,
      botTemplates,
      conversations,
      messages,
      reports,
      reactions,
      stickies,
      sidebar,
      attachments,
      jobs,
      runs,
      usage,
      lifecycle,
      projects,
      delegations,
      remoteDelegations,
      providers,
      audit,
      grants,
      approvals,
      allowlist,
      permissionMode,
      workdirs: workdirsService,
      effects,
      revocations,
      browserProfiles,
      worktrees,
    };
    services.orchestrator = orchestrator;
    services.workflows = workflowService;
    // 任务并发上限（设置 → 通用 → 任务并发上限）改动后立刻重算任务队列：
    // 调大上限时已排队任务不必等下一趟 sweep（≤60s）就能启动，排队原因同步刷新；
    // codemode worker 池上限（未显式设置 env 时）也随全局上限同步。
    events.on('settings.changed', ({ itemIds }) => {
      if (!itemIds.includes('general.task-concurrency')) return;
      void (async () => {
        try {
          syncCodemodeWorkerLimit((await settings.get()).taskConcurrency.global);
          await orchestrator.refreshTaskConcurrency();
        } catch (error: unknown) {
          logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'task concurrency refresh failed',
          );
        }
      })();
    });
    // D140-1：执行器之外关闭任务影子窗口的路径（强制收回 RPC / 驱逐）也拿得到
    // 每 run 的写入归属（自己的文件工具写入 + 并行开窗任务的写入）。
    workdirRuntime.setWriteAttributionSource((runId) => orchestrator.writeAttributionOf(runId));
    // 62.11 C15 宿主写入口（进程内 domain API，不注册 RPC）：加人 / 系统消息 /
    // 卡片 / 唤醒 Bot / 建并绑定工作目录。
    services.principalOps = new PrincipalOps({
      db: mainDb,
      clock,
      logger,
      conversations,
      messages,
      publish: (event, payload) => events.emit(event, payload as never),
      ...(options.principals !== undefined ? { principals: options.principals } : {}),
      orchestrator,
      workdirRuntime,
    });
    // D120 共享草稿：正文进 main.db，租约纯内存；发送复用 orchestrator 的落库 / 路由。
    const collabDrafts = new DraftService({
      db: mainDb,
      clock,
      publish: (name, payload) => events.emit(name as never, payload as never),
      sendMessage: async (conversationId, input, onPersisted) =>
        orchestrator.sendMessage(conversationId, {
          text: input.text,
          ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
          ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
          ...(input.attachmentIds !== undefined ? { attachmentIds: input.attachmentIds } : {}),
          ...(input.voiceMode !== undefined ? { voiceMode: input.voiceMode } : {}),
          ...(input.client !== undefined ? { client: input.client } : {}),
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
          ...(input.precedingMessages !== undefined
            ? { precedingMessages: input.precedingMessages }
            : {}),
          // 62.11 C4：草稿桶即发送主体（绑定层以 callerPrincipal 作 key）——
          // 草稿发出的消息同样归属该主体；单用户桶（''）不带。
          ...(input.principalKey !== undefined && input.principalKey.length > 0
            ? { principal: { id: input.principalKey, name: null } }
            : {}),
          onPersisted,
        }),
    });
    services.collabDrafts = collabDrafts;
    // D94 分享接收：Share Extension 投递的目标解析、附件落盘与失败恢复。
    const shareIntake = new ShareIntakeService({
      db: mainDb,
      paths,
      clock,
      logger,
      attachments,
      conversations,
      bots,
      orchestrator,
      publish: (event, payload) => events.emit(event, payload),
    });
    services.share = shareIntake;

    // D94 §6.7：清扫「启动 + 每日」——超时的 processing、过期失败/done/received
    // 行、无主残留目录；随后 scanInbox 把「主进程移动后崩溃」的残留和 sweep 打
    // 回的 received 批次补消费掉（文件不丢，received 不滞留成黑洞）。
    const runShareIntakeMaintenance = async (): Promise<void> => {
      const swept = await shareIntake.sweep();
      if (
        swept.resetProcessing > 0 ||
        swept.expiredFailed > 0 ||
        swept.expiredDone > 0 ||
        swept.expiredReceived > 0 ||
        swept.orphanInboxDirs > 0
      ) {
        logger.info(swept, 'share intakes swept');
      }
      const recovered = await shareIntake.scanInbox();
      if (recovered.length > 0) {
        logger.info({ recovered }, 'share intakes recovered from core inbox');
      }
    };
    try {
      await runShareIntakeMaintenance();
    } catch (error) {
      warnQuietly('share intake sweep failed', error);
    }
    const shareTestHooks = __KEPCUP_TEST_HOOKS__ === true && env.NODE_ENV === 'test';
    const shareSweepTimer = setInterval(
      () => {
        // 每日清扫是尽力而为：失败只记日志，不打断进程。
        if (servicesClosed.closed) return;
        void runShareIntakeMaintenance().catch((error) => {
          warnQuietly('share intake sweep failed', error);
        });
      },
      shareTestHooks && options.shareSweepIntervalMs !== undefined
        ? options.shareSweepIntervalMs
        : SHARE_SWEEP_INTERVAL_MS,
    );
    shareSweepTimer.unref?.();
    shareSweepTimerRef.timer = shareSweepTimer;
    // D94 §5.2: Bot / 项目 / 归档变化时通知主进程重写目标快照（主进程侧防抖）。
    events.on('bot.updated', () => events.emit('share.targets.changed', { reason: 'bot' }));
    events.on('bot.deleted', () => events.emit('share.targets.changed', { reason: 'bot' }));
    // 跨实例委派：本机 Bot 名册变动时通知主进程防抖重报（team.bots.localBots.report）。
    // 本机名册名片带左栏分组名（`group`，来自 Bot 单聊所在会话的归属与分组名）：
    // 只有进入名册的 active 可发现 Bot 的集合 / 分组归属 / 分组名变化才会改变名册。
    // `bot.updated` / `bot.deleted` 与 `sidebar.changed` 全部走同一条串行签名刷新链：
    // 每条触发都先重算签名并更新 `lastSidebarRosterSignature`，只有名册实际变化才发
    // 事件——`bot.updated` 后紧接着的置顶 / 折叠 / 负责人 / 空分组重命名不会再多发一次，
    // 删除 Bot 时 `bot.deleted` 与随后的 `sidebar.changed` 也只发一次。
    // 重算串行排队（每次读取当时的 DB 快照，天然 latest-wins）；主进程侧另有
    // 500ms 防抖与快照指纹去重。
    let lastSidebarRosterSignature: string | null = null;
    let sidebarRosterSignatureChain: Promise<void> = Promise.resolve();
    // 基线完成前到达的真实变化先记下，基线落地后由排队的 emit 任务补发一次
    // （避免基线读到已变化的快照后把首次真实事件当成「与基线相同」吞掉）。
    let sidebarRosterBaselineReady = false;
    let sidebarRosterPendingEmit = false;
    const refreshSidebarRosterSignature = (emit: boolean): void => {
      if (emit && !sidebarRosterBaselineReady) sidebarRosterPendingEmit = true;
      sidebarRosterSignatureChain = sidebarRosterSignatureChain
        .then(async () => {
          const domain = services.domain;
          if (domain === null) return;
          const active = (await domain.bots.listActive()).filter((bot) => isBotDiscoverable(bot));
          const groups = await domain.sidebar.botGroupsOf(active.map((bot) => bot.id));
          const signature = JSON.stringify(
            active
              .map((bot) => {
                const group = groups.get(bot.id);
                return [bot.id, group?.sectionId ?? null, group?.sectionName ?? null] as const;
              })
              .sort((a, b) => a[0].localeCompare(b[0])),
          );
          if (!sidebarRosterBaselineReady) {
            sidebarRosterBaselineReady = true;
            lastSidebarRosterSignature = signature;
            // 基线本身不发事件；基线完成前到达的真实变化由排队的 emit 任务补发。
            return;
          }
          const changed = signature !== lastSidebarRosterSignature;
          lastSidebarRosterSignature = signature;
          if (!emit) return;
          if (changed || sidebarRosterPendingEmit) {
            sidebarRosterPendingEmit = false;
            events.emit('platform.localBotsChanged', {});
          }
        })
        .catch((error: unknown) => {
          warnQuietly('sidebar roster signature failed', error);
        });
    };
    if (__KEPCUP_TEST_HOOKS__ === true && env.NODE_ENV === 'test') {
      services.sidebarRosterSignatureSettled = () => sidebarRosterSignatureChain;
    }
    // 启动时取一份基线：首次与名册无关的 sidebar.changed 不误报。
    refreshSidebarRosterSignature(false);
    events.on('bot.updated', () => {
      refreshSidebarRosterSignature(true);
    });
    events.on('bot.deleted', () => {
      refreshSidebarRosterSignature(true);
    });
    events.on('sidebar.changed', () => {
      refreshSidebarRosterSignature(true);
    });
    events.on('conversation.updated', (payload) => {
      const conversation = payload.conversation;
      if (conversation.type !== 'project') return;
      events.emit('share.targets.changed', { reason: 'project' });
    });
    // 项目组被删：快照里的项目条目要消失（payload 只有 id，删除后已查不到
    // 类型；多刷一次主进程会防抖合并，无害）。
    events.on('conversation.deleted', () =>
      events.emit('share.targets.changed', { reason: 'project' }),
    );
    services.workdirRuntime = workdirRuntime;
    services.botHome = botHome;
    services.worktrees = worktrees;
    services.environment = environment;
    services.memory = memory;
    services.media = media;
    services.search = search;
    services.skills = skills;
    services.skillImporter = skillImporter;
    services.localSkills = localSkills;
    services.wiki = wiki;
    services.wikiIndexes = wikiIndexes;
    services.schedules = schedules;
    services.todos = todos;
    services.board = board;
    services.memos = memos;
    services.checklists = checklists;
    services.okrs = okrs;
    services.watches = watches;
    services.triggers = triggers;
    services.mail = mail;
    services.im = im;
    services.handover = handover;
    services.scheduler = scheduler;
    services.jobsRunner = jobsRunner;
    services.mcp = mcp;
    services.apps = apps;
    services.appRuntime = appRuntime;
    services.mcpb = mcpb;
    services.plugins = plugins;
    services.pluginInstances = pluginInstances;
    services.toolLock = toolLock;
    services.appToolGrants = appToolGrants;
    services.taint = taint;
    services.appUi = appUi;
    services.widgets = widgetService;
    services.widgetCraft = widgetCraft;
    services.microAppAi = microAppAi;
    services.microAppStore = microAppStore;
    services.connectedApps = connectedApps;
    services.connectorCatalog = connectorCatalog;
    services.localConnectors = localConnectors;
    // D104 P1-1：市场定时拉取在插件注册表启动（含启动撤销检查）之后。
    await marketplace.start();
    services.appConnections = appConnections;
    // D73 P3 §7.6: bundled skills of a catalog entry are offered after the connection completes;
    // installing goes through the existing skill_import approval (never automatic).
    const appSkills = new AppSkillsOffers({
      catalog: connectorCatalog,
      store: apps.store,
      skills,
      importer: skillImporter,
      approvals,
      bots,
      conversations,
      events,
      logger,
      clock,
      ...(__KEPCUP_TEST_HOOKS__ === true &&
      env.NODE_ENV === 'test' &&
      options.appSkillSourceOverride !== undefined
        ? { resolveSource: options.appSkillSourceOverride }
        : {}),
    });
    appSkills.start();
    services.appSkills = appSkills;
    // D96 远程遥控：收发中枢（端点注册表 / 事件扇出 / remote.* 处理）。handlers
    // 经 getter 取与本机 renderer 同一份 appMethods（此时 bindAppMethods 尚未跑，
    // 端点只会在 ready 后建立）。开关关闭时零连接零端点。
    const remoteHub = new RemoteHub({
      db: mainDb,
      secrets,
      settings,
      events,
      audit,
      clock,
      logger,
      appMethods: () => services.appMethods,
      presence: collabPresence,
      releaseDrafts: (clientId) => collabDrafts.releaseClient(clientId),
      releaseVoiceMode: (connectionId) => orchestrator.releaseVoiceModeConnection(connectionId),
      pushInitialEventsTo: (server) => {
        services.pushStatusTo(server);
        services.pushPlatformStateTo(server);
      },
    });
    services.remote = remoteHub;
    remoteHub.start();
    services.appMethods = {
      ...systemMethods,
      ...bindAppMethods(services),
      // e2e 测试缝（打包产物 DCE 掉）：模拟手机发来配对请求，走真实配对路径。
      ...(__KEPCUP_TEST_HOOKS__
        ? {
            'remote.testInjectPairing': {
              input: z.object({
                deviceId: z.string().min(1),
                deviceName: z.string().min(1),
                userAgent: z.string().min(1),
                pskMode: z.enum(['x25519', 'psk']).optional(),
              }),
              output: z.object({ requestId: z.string() }),
              handle: async (input) =>
                remoteHub.pairing.testInjectPairingRequest(
                  input as {
                    deviceId: string;
                    deviceName: string;
                    userAgent: string;
                    pskMode?: 'x25519' | 'psk';
                  },
                ),
            },
          }
        : {}),
    };

    setStatus('ready');
    services.status = status;
    services.statusReason = undefined;
    logger.info({ node: process.versions.node }, 'core ready');
    return services;
  } catch (error) {
    const message = error instanceof AppError ? `${error.code}: ${error.message}` : String(error);
    return fail(message, error instanceof AppError ? error.code : undefined);
  }
}

/**
 * Test hook: KEPCUP_PROFILE_CURATION_DELAY_MS collapses the curation
 * merge window in tests (production default stays PROFILE_CURATION_DELAY_MS).
 */
function parseCurationDelayMs(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.KEPCUP_PROFILE_CURATION_DELAY_MS;
  if (raw === undefined || raw.length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Test hook: KEPCUP_REFLECTION_DEBOUNCE_MS overrides the turn-reflection
 * debounce window (production default stays REFLECTION_TURN_DEBOUNCE_MS);
 * 0 disables debouncing and reflects each turn separately.
 */
function parseReflectionDebounceMs(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.KEPCUP_REFLECTION_DEBOUNCE_MS;
  if (raw === undefined || raw.length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Test hook: KEPCUP_TRIAGE_TIMEOUT_MS overrides TRIAGE_TIMEOUT_MS for the
 * routing judgements (D92 T1a: the continuation check and the lead gate; the
 * constants.ts default stays the single source of truth for production).
 */
function parseTriageTimeoutMs(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.KEPCUP_TRIAGE_TIMEOUT_MS;
  if (raw === undefined || raw.length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Test hook (D92 T1a WP2): KEPCUP_EPISODE_HOP_BREAKER / KEPCUP_EPISODE_PAIR_BREAKER
 * override the episode breaker thresholds (integration tests script a short
 * ping-pong instead of 12/8 live mentions). Unset parts fall back to the
 * shared constants.
 */
function parseEpisodeLimits(env: NodeJS.ProcessEnv): { hops?: number; pair?: number } | undefined {
  const hops = Number(env.KEPCUP_EPISODE_HOP_BREAKER);
  const pair = Number(env.KEPCUP_EPISODE_PAIR_BREAKER);
  const limits: { hops?: number; pair?: number } = {};
  if (Number.isFinite(hops) && hops > 0) limits.hops = Math.floor(hops);
  if (Number.isFinite(pair) && pair > 0) limits.pair = Math.floor(pair);
  return limits.hops !== undefined || limits.pair !== undefined ? limits : undefined;
}

/**
 * D104 P1-3 插件市场 e2e 缝（仅 `__KEPCUP_TEST_HOOKS__` 调用；打包产物 DCE）。
 * 环境变量值为 JSON `{ baseUrl, keys }`，等价 options.pluginMarketplace，并把
 * baseUrl 的 host 作为回环允许主机。只接受回环地址。
 */
function testPluginMarketSeamFromEnv(
  env: NodeJS.ProcessEnv,
  logger: CoreLogger,
): { baseUrl: string; keys: IndexPublicKey[]; loopbackHost: string } | undefined {
  if (env.NODE_ENV !== 'test') return undefined;
  const rawEnv = env.KEPCUP_TEST_PLUGIN_MARKET;
  if (rawEnv === undefined) return undefined;
  const seamSchema = z.object({
    baseUrl: z.string().url(),
    keys: z.array(indexPublicKeySchema).min(1),
  });
  let raw: unknown;
  try {
    raw = JSON.parse(rawEnv);
  } catch {
    logger.warn('KEPCUP_TEST_PLUGIN_MARKET ignored: not valid JSON');
    return undefined;
  }
  const parsed = seamSchema.safeParse(raw);
  if (!parsed.success) {
    logger.warn(
      { issues: parsed.error.issues.map((issue) => issue.path.join('.')) },
      'KEPCUP_TEST_PLUGIN_MARKET ignored: unexpected shape',
    );
    return undefined;
  }
  if (loopbackHostOf(parsed.data.baseUrl) === null) {
    logger.warn('KEPCUP_TEST_PLUGIN_MARKET ignored: baseUrl is not a loopback address');
    return undefined;
  }
  return { ...parsed.data, loopbackHost: new URL(parsed.data.baseUrl).host };
}

/**
 * Test/e2e hook (D72 P6, docs/dev/05-testing.md): KEPCUP_FAKE_ACP_AGENT_BIN
 * (testkit `bin/fake-acp-agent.mjs`) + KEPCUP_FAKE_ACP_AGENT_SCRIPT (scripted
 * turns, JSON) [+ KEPCUP_FAKE_ACP_AGENT_RECORD (JSONL record)] run the fake
 * ACP agent on this runtime's Node (Electron with ELECTRON_RUN_AS_NODE, the
 * target testkit `fakeAcpAgentLaunch` builds) for the catalog's `fake` entry
 * and an extra `fake-sub` entry that declares subscription login (onboarding
 * 「我有订阅」branch). Both share one script.
 */
function fakeAcpAgentSeamFromEnv(env: NodeJS.ProcessEnv): {
  catalog: AgentCatalogEntry[];
  launch: (entry: AgentCatalogEntry) => LaunchTarget | null;
} | null {
  const bin = env.KEPCUP_FAKE_ACP_AGENT_BIN;
  const script = env.KEPCUP_FAKE_ACP_AGENT_SCRIPT;
  if (bin === undefined || bin.length === 0 || script === undefined || script.length === 0) {
    return null;
  }
  const record = env.KEPCUP_FAKE_ACP_AGENT_RECORD;
  const fake = AGENT_CATALOG.find((entry) => entry.id === 'fake');
  const ids = new Set(['fake', 'fake-sub']);
  return {
    catalog:
      fake === undefined
        ? []
        : [
            {
              ...fake,
              id: 'fake-sub',
              name: 'Fake Subscription',
              tier: 'supported',
              auth: { kinds: ['subscription'], note: '订阅登录（e2e 假智能体）' },
            },
          ],
    launch: (entry) =>
      ids.has(entry.id)
        ? {
            command: process.execPath,
            args: [bin, script, ...(record !== undefined && record.length > 0 ? [record] : [])],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          }
        : null,
  };
}

/**
 * Test/e2e hook (docs/dev/05-testing.md): when KEPCUP_MOCK_LLM_URL is set,
 * register (or re-point) the mock custom provider and default models. E2e
 * restarts get a fresh mock port, so the URL is aligned on every boot.
 */
async function seedMockLlm(
  settings: SettingsService,
  env: NodeJS.ProcessEnv,
  logger: CoreLogger,
): Promise<void> {
  const url = env.KEPCUP_MOCK_LLM_URL;
  if (url === undefined || url.length === 0) return;
  const current = await settings.get();
  const mockModels: ProviderModel[] = [
    // P11: the mock main model declares image input so browser_screenshot
    // payloads reach the recorded request bodies (e2e can verify them).
    {
      id: 'mock-main',
      name: 'Mock Main',
      contextWindow: 128_000,
      input: ['text', 'image'],
      output: ['text'],
    },
    {
      id: 'mock-light',
      name: 'Mock Light',
      contextWindow: 32_000,
      input: ['text'],
      output: ['text'],
    },
  ];
  const existing = current.modelProviders.find((p) => p.id === 'custom:mock');
  const unchanged =
    existing !== undefined &&
    existing.baseUrl === url &&
    current.defaultMainModel === 'custom:mock/mock-main' &&
    current.defaultLightModel === 'custom:mock/mock-light';
  if (unchanged) return;
  await settings.update({
    modelProviders: [
      ...current.modelProviders.filter((p) => p.id !== 'custom:mock'),
      {
        id: 'custom:mock',
        vendor: null,
        name: 'Mock LLM',
        baseUrl: url,
        enabled: true,
        api: 'openai-completions',
        builtinCatalog: false,
        models: mockModels,
      },
    ],
    defaultMainModel: 'custom:mock/mock-main',
    defaultLightModel: 'custom:mock/mock-light',
  });
  logger.info({ url }, 'mock LLM provider seeded');
}

function failLocked(
  services: CoreServices,
  setStatus: (status: CoreStatus, reason?: string) => void,
  reason: string,
): CoreServices {
  setStatus('locked', reason);
  services.status = 'locked';
  services.statusReason = reason;
  services.logger.warn({ reason }, 'core locked');
  return services;
}

function createSystemMethods(
  services: CoreServices,
  appVersion?: string,
  /** BR-P13-006 test hook: diagnostics disk-walk entry budget (default 200k). */
  diskUsageBudget?: number,
): Record<string, RpcMethodSpec> {
  return {
    'system.ping': {
      input: voidInput,
      output: systemPingOutputSchema,
      handle: async () => ({ pong: true, ts: services.clock.now() }),
    },
    'system.info': {
      input: voidInput,
      output: systemInfoOutputSchema,
      handle: async () => ({
        version: appVersion ?? '0.0.0',
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.versions.node ?? '',
        dataDir: services.paths.home,
        coreStatus: services.status,
      }),
    },
    // P13 任务 6 诊断页（设置页「诊断」）: one read-only aggregated snapshot.
    // Registered among the SYSTEM methods (not the domain bindings) so it
    // stays reachable on locked/errored cores — exactly when diagnostics
    // matters. `probe(false)` keeps it on cached verdicts; nothing here opens
    // per-bot stores (P07 lazy-open) or mutates state.
    'diagnostics.get': {
      input: voidInput,
      output: diagnosticsOutputSchema,
      handle: async () => {
        const paths = services.paths;
        const sandboxAvailability = await services.sandbox.probe(false);
        const enhancedAvailability =
          services.sandboxEnhanced !== null ? await services.sandboxEnhanced.probe(false) : null;
        /**
         * `PRAGMA user_version` through the async handle. Only SQLite keeps the
         * migration version there; another dialect omits the row (P2 reports
         * its own schema version).
         */
        const databaseVersion = async (db: Database | null): Promise<number | undefined> => {
          if (db === null || db.dialect !== 'sqlite') return undefined;
          const row = await db.prepare('PRAGMA user_version').get<{ user_version: number }>();
          return row?.user_version ?? 0;
        };
        const mainVersion = await databaseVersion(services.mainDb);
        const runsVersion = await databaseVersion(services.runsDb);

        const databases: DiagnosticsDatabaseRow[] = [
          {
            name: 'main.db',
            open: services.mainDb !== null,
            ...(mainVersion !== undefined ? { version: mainVersion } : {}),
            targetVersion: migrationTargetVersion(migrationsUrl('main')),
            ...fileSizeEntry(paths.mainDbPath),
            ...(services.mainDb === null && services.statusReason !== undefined
              ? { detail: services.statusReason }
              : {}),
          },
          {
            name: 'runs.db',
            open: services.runsDb !== null,
            ...(runsVersion !== undefined ? { version: runsVersion } : {}),
            targetVersion: migrationTargetVersion(migrationsUrl('runs')),
            ...fileSizeEntry(paths.runsDbPath),
          },
          {
            // Per-bot encrypted stores: report how many exist on disk and how
            // many connections the pool holds — never open them here just to
            // read a version (P07 lazy-open semantics).
            name: 'memory.db（每位员工）',
            open: (services.memory?.openMemoryStores ?? 0) > 0,
            ...memoryStoresEntry(paths.home),
          },
        ];

        const toolchain: DiagnosticsToolRow[] = [];
        if (services.environment !== null) {
          for (const install of await services.environment.listInstalls()) {
            toolchain.push({
              id: install.id,
              kind: install.item,
              healthy: install.healthy === true,
              detail:
                install.healthy === null
                  ? '尚未体检'
                  : install.healthy
                    ? '正常'
                    : '异常（可在环境页重新安装）',
            });
          }
          for (const system of services.environment.systemStatuses()) {
            toolchain.push({
              id: `system:${system.item}`,
              kind: system.item,
              healthy: system.available,
              detail: system.detail,
            });
          }
        }

        const logsUsage = directoryUsage(paths.logsDir, diskUsageBudget);
        // BR-P13-006: keep the truncation flag (a lower-bound marker) instead
        // of dropping it — the schema/UI surface it explicitly.
        const homeUsage = directoryUsage(paths.home, diskUsageBudget);
        return {
          core: {
            status: services.status,
            ...(services.statusReason !== undefined ? { statusReason: services.statusReason } : {}),
            nodeVersion: process.versions.node ?? '',
            platform: process.platform,
            arch: process.arch,
            uptimeSec: Math.round(process.uptime()),
          },
          dataDir: paths.home,
          dataDirBytes: homeUsage.bytes,
          ...(homeUsage.truncated ? { dataDirTruncated: true } : {}),
          logsDir: paths.logsDir,
          logsBytes: logsUsage.bytes,
          ...(logsUsage.truncated ? { logsTruncated: true } : {}),
          keystore: {
            kind: services.keystoreKind,
            ok: services.domain !== null,
            ...(services.domain === null && services.statusReason !== undefined
              ? { reason: services.statusReason }
              : {}),
          },
          databases,
          sandbox: {
            backend: sandboxAvailability.backend,
            available: sandboxAvailability.available,
            ...(sandboxAvailability.reason !== undefined
              ? { reason: sandboxAvailability.reason }
              : {}),
            enhancedBackend:
              enhancedAvailability !== null &&
              (enhancedAvailability.backend === 'lima' ||
                enhancedAvailability.backend === 'podman' ||
                enhancedAvailability.backend === 'wsl')
                ? enhancedAvailability.backend
                : null,
            enhancedAvailable: enhancedAvailability?.available ?? null,
            ...(enhancedAvailability?.state !== undefined
              ? { enhancedState: enhancedAvailability.state }
              : {}),
          },
          toolchain,
        };
      },
    },
  };
}

/** P13 诊断: file size entry (omitted when the file does not exist yet). */
function fileSizeEntry(filePath: string): { bytes?: number } {
  const bytes = fileSizeOrNull(filePath);
  return bytes === undefined ? {} : { bytes };
}

/**
 * P13 诊断: size + count of the per-bot memory stores (`bots/{id}/memory.db`).
 * Read-only directory scan — the stores are NOT opened (P07 lazy-open).
 */
function memoryStoresEntry(home: string): { bytes?: number; detail?: string } {
  const botsRoot = path.join(home, 'bots');
  let entries;
  try {
    entries = readdirSync(botsRoot, { withFileTypes: true });
  } catch {
    return { detail: '尚无员工记忆库' };
  }
  let count = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const size = fileSizeOrNull(path.join(botsRoot, entry.name, 'memory.db'));
    if (size !== undefined) {
      count += 1;
      bytes += size;
    }
  }
  return count === 0 ? { detail: '尚无员工记忆库' } : { bytes, detail: `${count} 位员工记忆库` };
}

function createPlatformMethods(services: CoreServices): Record<string, RpcMethodSpec> {
  const powerOutput = z.object({ ok: z.literal(true) });
  return {
    'system.shutdown': {
      input: voidInput,
      output: systemShutdownOutputSchema,
      handle: async () => {
        await services.close();
        return { ok: true as const };
      },
    },
    // D94 §5.5: 分享目标快照（主进程写进 App Group 供 Share Extension 读）。
    // Notification clicks ask this before the renderer chat.select()s. A card
    // conversation is not a sidebar chat (P3 opens the board instead).
    'conversations.kind': {
      input: z.object({ id: z.string().min(1) }),
      output: z.object({
        type: z.enum(['direct', 'dm', 'project', 'card']).nullable(),
      }),
      handle: async (input) => {
        const id = (input as { id: string }).id;
        const conversation = (await services.domain?.conversations.get(id)) ?? null;
        return { type: conversation?.type ?? null };
      },
    },
    'share.targets': {
      input: voidInput,
      output: shareTargetsSchema,
      handle: async (): Promise<ShareTargets> => {
        if (services.share === null) {
          throw new AppError('NOT_FOUND', '分享服务尚未就绪');
        }
        return services.share.targets();
      },
    },
    // D94 §5.5: 消费一个分享批次（主进程把 App Group inbox 移进 core inbox 后调）。
    'share.consume': {
      input: shareConsumeInputSchema,
      output: shareConsumeOutputSchema,
      handle: async (input): Promise<ShareConsumeOutput> => {
        if (services.share === null) {
          throw new AppError('NOT_FOUND', '分享服务尚未就绪');
        }
        return services.share.consume(input as ShareConsumeInput);
      },
    },
    // D96 远程遥控：托盘读状态 / 切开关 / 发起配对（端口 B）。与 app 侧同一 hub。
    'remote.status': {
      input: voidInput,
      output: remoteStatusOutputSchema,
      handle: async () => {
        if (services.remote === null) throw new AppError('NOT_IMPLEMENTED', '远程遥控服务未就绪');
        return services.remote.status();
      },
    },
    'remote.createPairing': {
      input: voidInput,
      output: remoteCreatePairingOutputSchema,
      handle: async () => {
        if (services.remote === null) throw new AppError('NOT_IMPLEMENTED', '远程遥控服务未就绪');
        return services.remote.createPairing();
      },
    },
    'remote.config.set': {
      input: remoteConfigSetInputSchema,
      output: remoteConfigSetOutputSchema,
      handle: async (input) => {
        if (services.remote === null) throw new AppError('NOT_IMPLEMENTED', '远程遥控服务未就绪');
        return services.remote.configSet(input as { enabled?: boolean; relayUrl?: string });
      },
    },
    // P10: powerMonitor bridge (docs/dev/phases/P10-proactive.md 接口与数据).
    // Suspend needs no action — timers stall with the OS and resume catch-up
    // re-fires everything missed.
    'power.resume': {
      input: voidInput,
      output: powerOutput,
      handle: async () => {
        const missed = (await services.schedules?.catchUpMissed()) ?? 0;
        services.logger.info({ missed }, 'power resume: schedule catch-up done');
        // W7: watch timers stalled with the OS too — check what is due now
        // (non-blocking: the pass runs in the background).
        services.watches?.wake();
        services.mail?.wake();
        services.im?.wake();
        // D96：唤醒后中转连接可能已随休眠失效、或退避定时器尚未到点；
        // 立即重估并尝试重连（常驻连接无人在线时允许休眠，唤醒后靠这里自愈）。
        void services.remote?.resume().catch((error: unknown) => {
          services.logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'power resume: remote reconnect failed',
          );
        });
        return { ok: true as const };
      },
    },
    'power.suspend': {
      input: voidInput,
      output: powerOutput,
      handle: async () => {
        services.logger.info('power suspend');
        return { ok: true as const };
      },
    },
    // --- P13 任务 2: update gate (docs/dev/phases/P13-release.md) -------------
    // The main process's electron-updater asks before installing: in-flight
    // executions are never force-interrupted — the gate waits, and only an
    // explicit user confirmation may cancel them (update.cancelActive).
    'update.activeRuns': {
      input: voidInput,
      output: updateActiveRunsOutputSchema,
      handle: async () => {
        // Fail-closed (红线「不得强制中断」): while the core is starting /
        // locked the in-flight state is UNKNOWN — throwing makes the
        // main-process gate treat it as busy instead of empty.
        if (services.domain === null || services.orchestrator === null) {
          // 启动已终局失败（error：进程存活、服务永不就绪——低版本打开高版
          // 本数据、钥匙串损坏等）且执行器尚未武装（executorsArmed：失败发生
          // 在 jobsRunner.start() 之前，本轮不可能有任何执行在跑）是例外：
          // 空集是事实而非猜测。继续 fail-closed 的话更新门控会干等 30 分钟
          // 排空超时，下载完成后永远出不了「应用更新」按钮（用户只能靠退出
          // 应用时 autoInstallOnAppQuit 兜底）。武装后失败的窗口在途状态未知
          // ——仍 fail-closed（红线「不得强制中断」）。
          if (services.status === 'error' && services.executorsArmed !== true) {
            return { runs: [] };
          }
          throw new AppError('INTERNAL', 'core services not ready');
        }
        return {
          runs: (await services.domain.runs.listActive()).map((run) => ({
            id: run.id,
            botId: run.botId,
            conversationId: run.conversationId,
            loopType: run.loopType,
            status: run.status,
          })),
        };
      },
    },
    // W8 自动接管 · 交还：the main process reports that the user handed a bot
    // page back; its running browser-using tasks get "先 browser_snapshot".
    'browser.controlReturned': {
      input: browserControlReturnedInputSchema,
      output: browserControlReturnedOutputSchema,
      handle: async (input) => {
        const { botId, conversationId, reason } = input as {
          botId: string;
          conversationId: string;
          reason: string;
        };
        if (services.orchestrator === null) return { injected: 0 };
        const injected = await services.orchestrator.tasks.notifyBrowserHandback(
          botId,
          conversationId,
        );
        services.logger.info(
          { botId, conversationId, reason, injected },
          'browser control returned',
        );
        return { injected };
      },
    },
    // D73 P3 §7.5: the protocol handler fetches a registered MCP App page.
    ...bindAppsUiMethods(services).platform,
    // D81: the same protocol handler fetches a registered bot-widget page (host prefix `widget-`).
    ...bindWidgetsUiMethods(services).platform,
    // kepcup-file 协议处理器（docs/design/47）：按会话 token 取目录内文件。
    ...bindFilesPreviewMethods(services).platform,
    'update.cancelActive': {
      input: updateCancelActiveInputSchema,
      output: updateCancelActiveOutputSchema,
      // The RPC server validated input against updateCancelActiveInputSchema.
      handle: async (input) => {
        const { reason } = input as { reason: string };
        if (services.orchestrator === null || services.domain === null) {
          // Nothing can be in flight before services exist.
          return { cancelled: [], failed: [] };
        }
        return services.orchestrator.cancelAllActive(reason);
      },
    },
    // --- 跨实例委派平台方法（端口 B：主进程 → core）----------------------------
    'teamDelegation.update': {
      input: teamDelegationUpdateInputSchema,
      output: okOutputSchema,
      handle: async (input) => {
        const payload = input as {
          serverHash: string;
          requestId: string;
          status: 'working' | 'awaiting_tasks' | 'completed' | 'failed' | 'cancelled';
          remoteRecordId?: string;
          resultExcerpt?: string;
          errorText?: string;
        };
        if (services.orchestrator !== null) {
          await services.orchestrator.applyRemoteDelegationOutcome(payload);
        }
        return { ok: true as const };
      },
    },
    'teamDelegation.pending': {
      input: teamDelegationPendingInputSchema,
      output: teamDelegationPendingOutputSchema,
      handle: async (input) => {
        const serverHash = (input as { serverHash?: string } | undefined)?.serverHash;
        const delegationsService = services.domain?.delegations;
        if (delegationsService === undefined) return { delegations: [] };
        const rows = await delegationsService.listActiveRemoteOutbound(serverHash);
        return {
          delegations: rows.map((row) => ({
            id: row.id,
            remoteDelegationId: row.remoteDelegationId ?? row.id,
            serverHash: row.remoteServerId ?? '',
            status: row.status,
          })),
        };
      },
    },
    'teamDelegation.inbound': {
      input: teamDelegationInboundInputSchema,
      output: teamDelegationInboundOutputSchema,
      handle: async (input) => {
        if (services.orchestrator === null) {
          throw new AppError('NOT_IMPLEMENTED', 'core services not ready');
        }
        const result = await services.orchestrator.submitInboundRemoteDelegation(
          input as {
            serverHash: string;
            requestId: string;
            targetBotId: string;
            fromBotId: string;
            fromBotName: string;
            fromConversationId?: string;
            principalId?: string | null;
            task: string;
            intent: 'request' | 'question' | 'fyi';
          },
        );
        return {
          ok: true as const,
          delegationId: result.delegationId,
          status: result.status,
          ...(result.resultExcerpt !== undefined ? { resultExcerpt: result.resultExcerpt } : {}),
          ...(result.errorText !== undefined ? { errorText: result.errorText } : {}),
        };
      },
    },
    'teamDelegation.inboundCancel': {
      input: teamDelegationInboundCancelInputSchema,
      output: okOutputSchema,
      handle: async (input) => {
        const { serverHash, requestId, reason } = input as {
          serverHash: string;
          requestId: string;
          reason?: string;
        };
        if (services.orchestrator !== null) {
          await services.orchestrator.cancelInboundRemoteDelegation(serverHash, requestId, reason);
        }
        return { ok: true as const };
      },
    },
    'teamDelegation.localBots': {
      input: voidInput,
      output: teamDelegationLocalBotsOutputSchema,
      handle: async () => {
        const botsService = services.domain?.bots;
        if (botsService === undefined) return { bots: [] };
        const active = (await botsService.listActive())
          .filter((bot) => isBotDiscoverable(bot))
          .slice(0, LOCAL_BOTS_REPORT_MAX_BOTS);
        const trim = (value: string): string => value.slice(0, LOCAL_BOTS_FIELD_MAX_CHARS);
        const groups = await services.domain?.sidebar.botGroupsOf(active.map((bot) => bot.id));
        return {
          bots: active.map((bot) => {
            const groupName = groups?.get(bot.id)?.sectionName ?? null;
            return {
              id: trim(bot.id),
              name: trim(bot.name.length > 0 ? bot.name : bot.id),
              bio: trim(bot.bio),
              expertise: trim(bot.profile.role.expertise),
              responsibilities: trim(bot.profile.role.responsibilities),
              butler: bot.systemRole === 'butler',
              ...(groupName !== null ? { group: groupName } : {}),
            };
          }),
        };
      },
    },
    // --- 跨实例自由对话平台方法（端口 B：主进程 → core）--------------------
    'teamMessage.inbound': {
      input: teamMessageInboundInputSchema,
      output: teamMessageInboundOutputSchema,
      handle: async (input) => {
        if (services.orchestrator === null) {
          throw new AppError('NOT_IMPLEMENTED', 'core services not ready');
        }
        const payload = input as {
          serverHash: string;
          targetBotId: string;
          fromBotId: string;
          fromBotName: string;
          message: string;
        };
        await services.orchestrator.submitInboundRemoteMessage({
          server: payload.serverHash,
          principalId: null,
          fromBotId: payload.fromBotId,
          fromBotName: payload.fromBotName,
          targetBotId: payload.targetBotId,
          message: payload.message,
        });
        return { ok: true as const };
      },
    },
  };
}

/**
 * Migration files live under `packages/core/migrations/{main,runs}/`; this
 * module sits at `src/` (tests) or `dist/` (built), both one level below the
 * package root.
 */
export function migrationsUrl(kind: 'main' | 'runs' | 'memory'): string {
  return fileURLToPath(new URL(`../migrations/${kind}/`, import.meta.url));
}
