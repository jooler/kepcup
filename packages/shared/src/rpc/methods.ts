import { z } from 'zod';
import { agentCatalogEntrySchema } from '../domain/agent-catalog.js';
import {
  gitBranchesResultSchema,
  gitCommitFilesResultSchema,
  gitCommitResultSchema,
  gitDiffResultSchema,
  gitLogFilterSchema,
  gitLogResultSchema,
  gitMutationResultSchema,
  gitRemoteTagsResultSchema,
  gitRemotesResultSchema,
  gitStashesResultSchema,
  gitStashPushResultSchema,
  gitStatusResultSchema,
  gitTagsResultSchema,
} from '../domain/git.js';
import { askUserValuesSchema } from '../domain/ask-user.js';
import { COMPUTER_INVOKE_METHODS, computerProviderCapabilitiesSchema } from '../domain/computer.js';
import { powerInvokeInputSchema, powerInvokeOutputSchema } from '../domain/power.js';
import {
  teamDelegationInboundCancelInputSchema,
  teamDelegationInboundInputSchema,
  teamDelegationInboundOutputSchema,
  teamDelegationLocalBotsOutputSchema,
  teamDelegationPendingInputSchema,
  teamDelegationPendingOutputSchema,
  teamDelegationUpdateInputSchema,
  teamDirectoryCancelInputSchema,
  teamDirectoryDelegateInputSchema,
  teamDirectoryDelegateOutputSchema,
  teamDirectoryStatusInputSchema,
  teamDirectoryStatusOutputSchema,
  teamDirectoryListBotsOutputSchema,
  teamDirectoryMessageBotInputSchema,
  teamDirectoryMessageBotOutputSchema,
  teamMessageInboundInputSchema,
  teamMessageInboundOutputSchema,
} from '../domain/team-directory.js';
import { PROJECT_TITLE_MAX } from '../domain/project-title.js';
import {
  widgetPreviewRunInputSchema,
  widgetPreviewRunOutputSchema,
} from '../domain/widget-craft.js';
import {
  mailAccountGetOutputSchema,
  mailAccountIdInputSchema,
  mailAccountSetBotsInputSchema,
  mailAccountUpdateInputSchema,
  mailAccountsListOutputSchema,
  mailBindingResumeInputSchema,
  mailBotSetAccountsInputSchema,
} from '../domain/mail.js';
import {
  imAccountGetOutputSchema,
  imAccountsListOutputSchema,
  imAccountIdInputSchema,
  imAccountSetBotsInputSchema,
  imBindingSetForwardInputSchema,
  imQrcodeCreateInputSchema,
  imQrcodeCreateOutputSchema,
  imQrcodePollInputSchema,
  imQrcodePollOutputSchema,
} from '../domain/im.js';
import {
  appsSkillsInstallInputSchema,
  appsSkillsInstallOutputSchema,
  appsSkillsOffersInputSchema,
  appsSkillsOffersOutputSchema,
} from '../domain/app-skills.js';
import {
  clientMessageIdSchema,
  collabClientRefSchema,
  collabDraftClaimInputSchema,
  collabDraftClaimOutputSchema,
  collabDraftGetInputSchema,
  collabDraftGetOutputSchema,
  collabDraftReleaseInputSchema,
  collabDraftSendInputSchema,
  collabDraftUpdateInputSchema,
  collabDraftUpdateOutputSchema,
  precedingMessageSchema,
  collabPresenceLeaveInputSchema,
  collabPresenceListInputSchema,
  collabPresenceListOutputSchema,
  collabPresenceUpdateInputSchema,
} from '../domain/collab.js';
import { handoverViewSchema } from '../domain/handover.js';
import {
  SIDEBAR_HIDDEN_ENTRIES_MAX,
  SIDEBAR_SECTION_NAME_MAX_CHARS,
  sidebarBotGroupSchema,
  sidebarConnectItemKindSchema,
  sidebarLayoutSchema,
} from '../domain/sidebar.js';
import {
  settingCardStateSchema,
  settingTargetSchema,
  settingValuesSchema,
} from '../settings-catalog/cards.js';
import {
  appsLocalConnectorsConfirmInputSchema,
  appsLocalConnectorsConfirmOutputSchema,
  appsLocalConnectorsListOutputSchema,
  appsLocalConnectorsRejectInputSchema,
  appsLocalConnectorsRemoveInputSchema,
} from '../domain/local-connectors.js';
import {
  filePreviewResourceInputSchema,
  filePreviewResourceOutputSchema,
  filePreviewSessionInputSchema,
  filePreviewSessionOutputSchema,
} from '../domain/file-preview.js';
import {
  appsUiCallToolInputSchema,
  appsUiCallToolOutputSchema,
  appsUiCloseInputSchema,
  appsUiOpenInputSchema,
  appsUiOpenLinkInputSchema,
  appsUiOpenLinkOutputSchema,
  appsUiOpenOutputSchema,
  appsUiResourceInputSchema,
  appsUiResourceOutputSchema,
} from '../domain/apps-ui.js';
import {
  widgetsDeleteInputSchema,
  widgetsDeleteOutputSchema,
  widgetsListInputSchema,
  widgetsListOutputSchema,
  widgetsPublishInputSchema,
  widgetsPublishOutputSchema,
  widgetsRunCardInputSchema,
  widgetsRunCardOutputSchema,
  widgetsUiCloseInputSchema,
  widgetsUiOpenInputSchema,
  widgetsUiOpenLinkInputSchema,
  widgetsUiOpenLinkOutputSchema,
  widgetsUiOpenOutputSchema,
  widgetsUiPosterInputSchema,
  widgetsUiPosterOutputSchema,
  widgetsUiQueryInputSchema,
  widgetsUiQueryOutputSchema,
  widgetsUiReplyInputSchema,
  widgetsUiReplyOutputSchema,
  widgetsUiResourceInputSchema,
  widgetsUiResourceOutputSchema,
  widgetsUiSourceInputSchema,
  widgetsUiSourceOutputSchema,
  widgetsUiStorageInputSchema,
  widgetsUiStorageOutputSchema,
} from '../domain/widgets-ui.js';
import {
  presentListReportsInputSchema,
  presentListReportsOutputSchema,
} from '../domain/present.js';
import {
  workflowsDeleteInputSchema,
  workflowsDeleteOutputSchema,
  workflowsDuplicateInputSchema,
  workflowsDuplicateOutputSchema,
  workflowsExportInputSchema,
  workflowsExportOutputSchema,
  workflowsGetInputSchema,
  workflowsGetOutputSchema,
  workflowsImportInputSchema,
  workflowsImportOutputSchema,
  workflowsListInputSchema,
  workflowsListOutputSchema,
  workflowsRestoreVersionInputSchema,
  workflowsRestoreVersionOutputSchema,
  workflowsRunInputSchema,
  workflowsRunOutputSchema,
  workflowsRunsInputSchema,
  workflowsRunsOutputSchema,
  workflowsSaveInputSchema,
  workflowsSaveOutputSchema,
  workflowsVersionGetInputSchema,
  workflowsVersionGetOutputSchema,
  workflowsVersionsInputSchema,
  workflowsVersionsOutputSchema,
} from '../domain/workflows.js';
import {
  microAppsAiCancelInputSchema,
  microAppsAiChatInputSchema,
  microAppsAiDisposeInputSchema,
  microAppsAiChatOutputSchema,
  microAppsAiSessionCreateInputSchema,
  microAppsAiSessionCreateOutputSchema,
  microAppsAiSessionHistoryInputSchema,
  microAppsAiSessionHistoryOutputSchema,
  microAppsAiSessionResetInputSchema,
  microAppsAiSessionSendInputSchema,
  microAppsAiSessionSendOutputSchema,
  microAppsMediaSynthesizeInputSchema,
  microAppsMediaSynthesizeOutputSchema,
  microAppsMediaTranscribeInputSchema,
  microAppsMediaTranscribeOutputSchema,
  microAppsClearContextInputSchema,
  microAppsClearContextOutputSchema,
  microAppsDocOutputSchema,
  microAppsDocsOutputSchema,
  microAppsCollectionsDeleteInputSchema,
  microAppsCollectionsGetInputSchema,
  microAppsCollectionsListInputSchema,
  microAppsCollectionsPutInputSchema,
  microAppsCollectionsQueryInputSchema,
  microAppsContextClearInputSchema,
  microAppsContextUpdateInputSchema,
  microAppsDiagnosticsRecordInputSchema,
  microAppsListInputSchema,
  microAppsListOutputSchema,
  microAppsPreflightInputSchema,
  microAppsPreflightOutputSchema,
  microAppsRollbackInputSchema,
  microAppsRollbackOutputSchema,
} from '../domain/micro-app.js';
import {
  mcpbInspectInputSchema,
  mcpbInspectOutputSchema,
  mcpbInstallInputSchema,
  mcpbInstallOutputSchema,
} from '../domain/mcpb.js';
import {
  botsTemplateExportInputSchema,
  botsTemplateExportOutputSchema,
  botsTemplateImportInputSchema,
  botsTemplateImportOutputSchema,
  botsTemplateInspectInputSchema,
  botsTemplateInspectOutputSchema,
  botsTemplatePreviewInputSchema,
  botsTemplatePreviewOutputSchema,
} from '../domain/bot-template.js';
import {
  oauthClientsListOutputSchema,
  oauthClientsRemoveInputSchema,
  oauthClientsSetInputSchema,
} from '../domain/oauth-clients.js';
import {
  appCatalogEntrySchema,
  appToolGrantViewSchema,
  appToolViewSchema,
  appToolsPendingSchema,
} from '../domain/app-connections.js';
import {
  agentIdInputSchema,
  agentOutputSchema,
  agentsAffectingOutputSchema,
  agentsConfigureInputSchema,
  agentsConfirmInputSchema,
  agentsEffortsInputSchema,
  agentsEffortsOutputSchema,
  agentsEnableInputSchema,
  agentsListOutputSchema,
  agentsLoginInputSchema,
  agentsLogoutInputSchema,
  agentsOptionsInputSchema,
  agentsOptionsOutputSchema,
  agentsTestOutputSchema,
} from '../domain/agent-status.js';
import {
  agentSettingInputSchema,
  allowlistEntrySchema,
  appAuthReasonSchema,
  appConnectionSchema,
  appConnectTargetSchema,
  approvalDurationSchema,
  approvalSchema,
  attachmentSchema,
  botProfileSchema,
  botSchema,
  botHomeInfoSchema,
  botAvatarMaskSchema,
  botAvatarPaddingSchema,
  botAccentColorSchema,
  delegationSchema,
  taskViewSchema,
  taskRunUsageSchema,
  toolEffectSchema,
  conversationSchema,
  conversationTypeSchema,
  providerInstanceSchema,
  // T8 缓存视图类型（镜像 conversation/message 的服务端形状）。
  type Conversation,
  type Message,
  capabilityModelsSchema,
  embeddingStatusSchema,
  envInstallSchema,
  envRuntimeStatusSchema,
  envSystemStatusSchema,
  episodeSchema,
  grantSchema,
  memoryItemSchema,
  messageSchema,
  onboardingStatePatchSchema,
  profileCardSchema,
  profileItemSchema,
  workdirProtectRulesSchema,
  workdirSchema,
  conversationWorkdirBindingSchema,
  runChangeSchema,
  providerConcurrencySchema,
  runSchema,
  runStepSchema,
  memoSchema,
  memoGroupSchema,
  checklistItemSchema,
  checklistFeedbackSchema,
  okrGoalSchema,
  scheduleEntrySchema,
  scheduleSchema,
  settingsSchema,
  taskConcurrencySettingsInputSchema,
  taskLoopSettingsInputSchema,
  taskViewModeSchema,
  appLanguageSchema,
  todoAssigneeSchema,
  todoEntrySchema,
  todoRunSchema,
  todoStatusSchema,
  browserProfileSchema,
  skillCandidateSchema,
  mcpServerSchema,
  mcpToolPolicySchema,
  mcpToolRiskSchema,
  mcpToolRiskSourceSchema,
  webSearchProviderSchema,
  webSearchConfigSchema,
  skillEntrySchema,
  localSkillsListSchema,
  skillHistoryEntrySchema,
  projectPluginConnectionKindSchema,
  pluginMarketplacePublicKeySchema,
  pluginMarketplaceUrlSchema,
  permissionModeSchema,
  permissionModeStateSchema,
  usageStatsInputSchema,
  usageStatsOutputSchema,
  usageSummaryOutputSchema,
  usageCompactionInputSchema,
  usageCompactionOutputSchema,
  wikiHistoryEntrySchema,
  wikiPageSchema,
  wikiSearchHitSchema,
  type ProviderInfo,
  type WebSearchKeyState,
  fetchedProviderModelSchema,
} from '../domain/types.js';
import { wikiOwnerSchema } from '../domain/wiki.js';
import { boardCardSchema, boardColumnSchema, boardSummarySchema } from '../domain/board.js';
import {
  pluginInspectOutputSchema,
  pluginsInstallInputSchema,
  pluginsInstallOutputSchema,
  pluginsListOutputSchema,
  pluginsSetEnabledInputSchema,
  pluginsSetEnabledOutputSchema,
  pluginsUninstallInputSchema,
  pluginsInspectInputSchema,
  pluginsMarketplaceListOutputSchema,
  pluginsMarketplaceDetailInputSchema,
  pluginsMarketplaceDetailOutputSchema,
  pluginsMarketplaceSearchInputSchema,
  pluginsMarketplaceSearchOutputSchema,
  pluginsSubmissionPrecheckInputSchema,
  pluginsSubmissionPrecheckOutputSchema,
  pluginsSubmissionDraftsListOutputSchema,
  pluginsSubmissionDraftStartInputSchema,
  pluginsSubmissionDraftStartOutputSchema,
  pluginsSubmissionDraftRemoveInputSchema,
  pluginsMarketplaceRefreshOutputSchema,
  pluginsUpdateInputSchema,
  pluginsUpdateOutputSchema,
  pluginsConfigGetInputSchema,
  pluginsConfigGetOutputSchema,
  pluginsConfigSetInputSchema,
  pluginsInstancesListInputSchema,
  pluginsInstancesListOutputSchema,
  pluginsInstancesCreateInputSchema,
  pluginsInstancesCreateOutputSchema,
  pluginsInstancesUpdateInputSchema,
  pluginsInstancesUpdateOutputSchema,
  pluginsInstancesDeleteInputSchema,
  pluginsInstancesLoginInputSchema,
  pluginsSetBotPluginsInputSchema,
  pluginsEnableForBotsInputSchema,
  pluginsListCapabilityEntriesOutputSchema,
  pluginsSetBotCapabilityEntriesInputSchema,
  pluginsTestCapabilityEntryInputSchema,
  pluginsRuntimeListOutputSchema,
  pluginsRuntimeRestartInputSchema,
} from '../domain/plugins.js';
import {
  sshBotHostsListInputSchema,
  sshBotHostsListOutputSchema,
  sshBotHostsSetInputSchema,
  sshGrantRevokeInputSchema,
  sshGrantsListInputSchema,
  sshGrantsListOutputSchema,
  sshHostListKeysInputSchema,
  sshHostListKeysOutputSchema,
  sshHostListJumpsInputSchema,
  sshHostListJumpsOutputSchema,
  sshHostParseConfigInputSchema,
  sshHostParseConfigOutputSchema,
  sshHostReplaceKeyInputSchema,
  sshHostSetJumpsInputSchema,
  sshHostTestInputSchema,
  sshHostTestOutputSchema,
  sshHostsListOutputSchema,
  sshHostTrustKeyInputSchema,
} from '../domain/ssh.js';
import {
  pairingOfferSchema,
  pairedDeviceSchema,
  pendingPairingRequestSchema,
  relayEndpointSchema,
  remoteAnchorStateSchema,
  remoteDeviceIdSchema,
  remotePushTokenRegistrationSchema,
  type PairingOffer,
} from '../domain/remote.js';
import { modelCapabilitySchema, providerApiSchema } from '../domain/vendors.js';
import { agentIdSchema } from '../domain/agent-catalog.js';
import type { BrowserNetworkContext } from '../browser/net-rules.js';
import {
  BROWSER_PROFILE_NAME_MAX_CHARS,
  GIT_COMMIT_MESSAGE_MAX_CHARS,
  GIT_LOG_DEFAULT_LIMIT,
  GIT_LOG_MAX_LIMIT,
  GIT_LOG_MAX_SKIP,
  GIT_MUTATION_MAX_PATHS,
  CHECKLIST_FEEDBACK_MAX_CHARS,
  CHECKLIST_NOTES_MAX_CHARS,
  CHECKLIST_TITLE_MAX_CHARS,
  OKR_GOAL_TITLE_MAX_CHARS,
  OKR_KEY_RESULTS_MAX,
  OKR_KEY_RESULT_TITLE_MAX_CHARS,
  MEMO_BODY_MAX_CHARS,
  MEMO_GROUP_TITLE_MAX_CHARS,
  PROJECT_GOAL_MAX_CHARS,
  RERANK_DOCUMENT_MAX_CHARS,
  RERANK_MAX_DOCUMENTS,
  RERANK_MAX_TOP_N,
  RERANK_QUERY_MAX_CHARS,
  TASK_INSTRUCTION_MAX_CHARS,
  TODO_NOTES_MAX_CHARS,
  TODO_TITLE_MAX_CHARS,
  WATCH_SELECTOR_MAX_CHARS,
} from '../constants.js';
import { watchEntrySchema } from '../domain/watches.js';
import { triggerEntrySchema } from '../domain/triggers.js';
import {
  STICKIE_TEXT_MAX_CHARS,
  stickiePositionSchema,
  stickieScopeSchema,
  stickieSchema,
} from '../domain/stickies.js';
import {
  shareConsumeInputSchema,
  shareConsumeOutputSchema,
  shareFailedDiscardInputSchema,
  shareFailedListOutputSchema,
  shareFailedRetryInputSchema,
  shareFailedRetryOutputSchema,
  shareTargetsSchema,
  type ShareConsumeInput,
  type ShareConsumeOutput,
  type ShareTargets,
} from '../domain/share.js';
import {
  MESSAGE_REACTION_SCOPE_PATTERN,
  REPORT_EXCLUDED_MESSAGE_IDS_MAX,
  reactionSummarySchema,
  reportReactionEmojiSchema,
  reportSourceSchema,
  reportTeamSnapshotSchema,
} from '../domain/report.js';

/** Every RPC method: `domain.action`. Wire name is the dotted key. */
export const systemPingOutputSchema = z.object({
  pong: z.literal(true),
  ts: z.number(),
});
export type SystemPingOutput = z.infer<typeof systemPingOutputSchema>;

export const systemInfoOutputSchema = z.object({
  version: z.string(),
  platform: z.string(),
  arch: z.string(),
  nodeVersion: z.string(),
  dataDir: z.string(),
  coreStatus: z.enum(['starting', 'ready', 'locked', 'error']),
});
export type SystemInfoOutput = z.infer<typeof systemInfoOutputSchema>;

export const systemShutdownOutputSchema = z.object({ ok: z.literal(true) });

// --- diagnostics (P13 任务 6, 设置页「诊断」) --------------------------------
// One aggregated, read-only snapshot per refresh. Everything the task book
// lists: core status, databases (open state + migration version), keystore,
// sandbox, toolchain (P06 doctor rows), disk usage, logs directory. The path
// of the logs directory is returned so the renderer can hand it to the main
// process ("在文件管理器中打开" is a main-process capability).

export const diagnosticsDatabaseRowSchema = z.object({
  name: z.string(),
  open: z.boolean(),
  /** `PRAGMA user_version` of the open database. */
  version: z.number().int().optional(),
  /** Highest migration file version next to the compiled module. */
  targetVersion: z.number().int().optional(),
  bytes: z.number().int().optional(),
  /** Human-readable extra (per-bot memory库 count, failure detail…). */
  detail: z.string().optional(),
});
export type DiagnosticsDatabaseRow = z.infer<typeof diagnosticsDatabaseRowSchema>;

export const diagnosticsToolRowSchema = z.object({
  /** Row id: catalog item id or `system:{item}` for live-detected entries. */
  id: z.string(),
  kind: z.string(),
  healthy: z.boolean(),
  detail: z.string(),
});
export type DiagnosticsToolRow = z.infer<typeof diagnosticsToolRowSchema>;

export const diagnosticsOutputSchema = z.object({
  core: z.object({
    status: z.enum(['starting', 'ready', 'locked', 'error']),
    statusReason: z.string().optional(),
    nodeVersion: z.string(),
    platform: z.string(),
    arch: z.string(),
    /** Utility-process uptime in seconds (the core service's lifetime). */
    uptimeSec: z.number().int(),
  }),
  dataDir: z.string(),
  dataDirBytes: z.number().int(),
  /**
   * BR-P13-006: the walk hit the entry budget — `dataDirBytes` is a LOWER
   * bound (the UI says so explicitly instead of dropping the flag).
   */
  dataDirTruncated: z.boolean().optional(),
  logsDir: z.string(),
  logsBytes: z.number().int(),
  /** Same lower-bound flag as dataDirTruncated, for the logs directory. */
  logsTruncated: z.boolean().optional(),
  keystore: z.object({
    kind: z.string(),
    ok: z.boolean(),
    reason: z.string().optional(),
  }),
  databases: z.array(diagnosticsDatabaseRowSchema),
  sandbox: z.object({
    backend: z.string(),
    available: z.boolean(),
    reason: z.string().optional(),
    enhancedBackend: z.string().nullable(),
    enhancedAvailable: z.boolean().nullable(),
    /** Same structured state as sandbox.status (lets diagnostics stop saying 未安装 for a missing VM). */
    enhancedState: z
      .enum(['cli_missing', 'instance_missing', 'instance_stopped', 'instance_unprovisioned'])
      .optional(),
  }),
  toolchain: z.array(diagnosticsToolRowSchema),
});
export type DiagnosticsOutput = z.infer<typeof diagnosticsOutputSchema>;
export type SystemShutdownOutput = z.infer<typeof systemShutdownOutputSchema>;

// --- T7 桌面融合视图（62.08 §3 / T7 §2 凭据与多账号，PLATFORM_RPC_METHODS 契约）--
// Desktop-only: the MAIN process owns team-server credentials (safeStorage 加密
// 落 <userData>/team-servers.json) and the fusion WS bridge（web 端不实现——T5 的
// 同源 web 上下文不经这些方法；core 也不实现）。渲染层经桌面 preload 桥调用。
// token 永不出主进程：list 的输出没有 token 字段，也不存在把 token 交给渲染层的
// 方法（含 remember=false 的会话内存 token）。

/** T7：某服务器上曾登录过的成员账号（登录选择器数据，62.10 §4「微信式」）。 */
export const teamServerAccountSchema = z.object({
  memberId: z.string().min(1),
  username: z.string(),
  displayName: z.string(),
  /** true = token 已加密落盘可跨重启使用；false = 仅本次会话（内存）持有。 */
  remembered: z.boolean(),
});
export type TeamServerAccount = z.infer<typeof teamServerAccountSchema>;

/** T7：桥接状态机（任何变化经 ipc 事件 team-servers:changed 通知渲染层）。 */
export const teamServerStatusSchema = z.enum([
  'idle',
  'connecting',
  'connected',
  'unauthenticated',
  'error',
  /** 连续多次握手 / 重试未果：UI 显示「服务器不可用」；桥仍后台退避重试。 */
  'unreachable',
]);
export type TeamServerStatus = z.infer<typeof teamServerStatusSchema>;

/** T7：list() 的单条目（serverHash = sha256(url) 前 16 hex，同 remoteProfileHash）。 */
export const teamServerEntrySchema = z.object({
  serverHash: z.string().min(1),
  /** Normalized origin + path（同 resolveRemoteMode 的清洗规则）。 */
  url: z.string(),
  /**
   * 用户在本机给服务器起的显示名（仅本机设置，不上传服务器；'' = 未设——
   * UI 显示回退到 url）。
   */
  name: z.string(),
  /**
   * 是否启用（本机配置，默认 true）。停用后该服务器不进入渲染层来源清单：
   * 左栏 / 通知 / 后台同步等团队面全部休眠，但地址、账号与 token 配置保留。
   */
  enabled: z.boolean(),
  accounts: z.array(teamServerAccountSchema),
  /** 同一时刻每服务器只激活一个账号；null = 已登出 / 未登录。 */
  activeMemberId: z.string().nullable(),
  status: teamServerStatusSchema,
});
export type TeamServerEntry = z.infer<typeof teamServerEntrySchema>;

export const platformTeamServersListOutputSchema = z.array(teamServerEntrySchema);
export type PlatformTeamServersListOutput = z.infer<typeof platformTeamServersListOutputSchema>;

export const platformTeamServersAddInputSchema = z.object({
  /** Team server URL（http/https、无内嵌凭据；query / hash 由主进程剥离）。 */
  url: z.string().min(1),
});
export const platformTeamServersAddOutputSchema = z.object({ serverHash: z.string().min(1) });

export const platformTeamServersServerHashInputSchema = z.object({
  serverHash: z.string().min(1),
});

/**
 * 本机重命名服务器（设置 - 团队服务器）：name trim 后落 team-servers.json；
 * 空串 = 清除名称（UI 回退显示 url）。名字只存本机，不上传服务器。
 */
export const platformTeamServersRenameInputSchema = z.object({
  serverHash: z.string().min(1),
  name: z.string().max(100),
});

/**
 * 启用 / 停用某台团队服务器：停用断开桥接并隐藏全部团队来源（配置保留）；
 * 启用立即建连（有 active token 才握手，否则等登录）。
 */
export const platformTeamServersSetEnabledInputSchema = z.object({
  serverHash: z.string().min(1),
  enabled: z.boolean(),
});

export const platformTeamServersLoginInputSchema = z.object({
  serverHash: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
  /** false = token 仅内存持有；safeStorage 不可用时主进程强制按 false 处理。 */
  remember: z.boolean(),
});
export const platformTeamServersLoginOutputSchema = z.object({
  member: z.object({ id: z.string().min(1), displayName: z.string() }),
});

export const platformTeamServersSwitchAccountInputSchema = z.object({
  serverHash: z.string().min(1),
  memberId: z.string().min(1),
});

/**
 * T5 连接流程（健康检查）：添加服务器时先探测 `GET /api/auth/whoami`（主进程
 * fetch，6s 超时）再登记——「确认服务可用，再出现登录表单」。分类口径与
 * authed-transport 的 probeServerAuth 一致：401/403 = 团队服务器密码模式未登录；
 * 200 + member = 已认证（携 token 场景）；404 = 配对模式（个人服务器，
 * 不是团队服务器）；其它 / 非 JSON = unknown；网络错误 = unreachable。
 */
export const platformTeamServersProbeInputSchema = z.object({
  url: z.string().min(1),
});
export const platformTeamServersProbeOutputSchema = z.object({
  reachable: z.boolean(),
  /** 'team' = KepCup 团队服务器；'personal' = 配对模式个人服务器；'unknown' = 非 KepCup 服务。 */
  kind: z.enum(['team', 'personal', 'unknown']),
  /** kind='team' 且会话有效时 true（whoami 200 + member）。 */
  authenticated: z.boolean().optional(),
  member: z.object({ id: z.string().min(1), displayName: z.string() }).optional(),
  /**
   * 失败 / 未识别时的可读原因（网络错误文本、HTTP 状态等）。设置界面的
   * 「无法连接」弹框直接展示，便于用户区分「服务器没起」「端口不对」「不是
   * 团队服务器」。成功探测（kind='team'）不带该字段。
   */
  detail: z.string().optional(),
});
export type PlatformTeamServersProbeOutput = z.infer<typeof platformTeamServersProbeOutputSchema>;

// --- T8 客户端本地缓存（62.10 D136 / T8 §2，PLATFORM_RPC_METHODS 契约）--------
// Desktop-only: the MAIN process owns the encrypted per-partition mirror
// (<userData>/team-cache/<serverHash>/<memberId>/cache.db, better-sqlite3-
// multiple-ciphers 整库加密 + safeStorage 保护的分区密钥；附件逐文件 AEAD)。
// web 端不实现——web 的缓存走渲染层 IndexedDB 适配器（同名 TeamCacheStore 接口，
// 不加密，平台限制文档明示）；core 也不实现。渲染层经桌面 preload 桥调用。
// 缓存是只读镜像：这里没有任何把本地改动回写服务端的通路；分区只服务当前
// 登录成员（成员资格由渲染层同步引擎保证——分区库内部不再校验成员）。

/** 缓存的会话视图：与 team.bootstrap / conversations.list 的字段完全一致（镜像）。 */
export const conversationCacheSchema = conversationSchema;
export type ConversationCache = Conversation;

/** 缓存的消息视图：与 messages.list 的字段完全一致（含卡片内容的原样 JSON）。 */
export const messageCacheSchema = messageSchema;
export type MessageCache = Message;

/**
 * 分区标识的格式钉死（T8 审查修正）：serverHash / memberId 会拼进文件系统路径
 * （`<userData>/team-cache/<serverHash>/<memberId>/`），必须在 schema 层拒绝
 * `..` / `/` / `\` / 绝对路径等任何路径注入形状——serverHash 恰为
 * `teamServerHash`（= remoteProfileHash，sha256(url) 前 16 位小写 hex，同
 * remote-mode.ts 的 REMOTE_PROFILE_PATTERN）；memberId 为团队服务器铸造的
 * `mbr_` 前缀 + 白名单字符集（数字 / 字母，ULID 兼容）。service.ts 再做一道
 * 同款校验（双保险：直连 in-process 调用不过 zod）。
 */
export const TEAM_CACHE_SERVER_HASH_PATTERN = /^[0-9a-f]{16}$/;
export const TEAM_CACHE_MEMBER_ID_PATTERN = /^mbr_[0-9A-Za-z]{1,64}$/;

const platformTeamCachePartitionInputSchema = z.object({
  serverHash: z.string().regex(TEAM_CACHE_SERVER_HASH_PATTERN),
  memberId: z.string().regex(TEAM_CACHE_MEMBER_ID_PATTERN),
});

export const platformTeamCacheOpenInputSchema = platformTeamCachePartitionInputSchema;
export const platformTeamCacheOpenOutputSchema = z.object({ ok: z.literal(true) });

export const platformTeamCacheCloseInputSchema = platformTeamCachePartitionInputSchema;
export const platformTeamCacheCloseOutputSchema = z.object({ ok: z.literal(true) });

export const platformTeamCachePutConversationsInputSchema =
  platformTeamCachePartitionInputSchema.extend({
    /** Upsert 全量；replace=true = 对账（删除列表里不存在的行，bootstrap 收敛用）。 */
    conversations: z.array(conversationCacheSchema),
    replace: z.boolean().optional(),
  });
export const platformTeamCachePutConversationsOutputSchema = z.object({ ok: z.literal(true) });

export const platformTeamCachePutMessagesInputSchema = platformTeamCachePartitionInputSchema.extend(
  {
    conversationId: z.string().min(1),
    /** 按 seq upsert；replace=true = 该会话全量重置（损坏 / seq 越界重拉用）。 */
    messages: z.array(messageCacheSchema),
    replace: z.boolean().optional(),
  },
);
export const platformTeamCachePutMessagesOutputSchema = z.object({ ok: z.literal(true) });

export const platformTeamCacheGetConversationsInputSchema = platformTeamCachePartitionInputSchema;
export const platformTeamCacheGetConversationsOutputSchema = z.object({
  conversations: z.array(conversationCacheSchema),
});

export const platformTeamCacheGetMessagesInputSchema = platformTeamCachePartitionInputSchema.extend(
  {
    conversationId: z.string().min(1),
    /** seq < beforeSeq（上滑分页）；缺省 = 最新一页。语义对齐 core messages.list。 */
    beforeSeq: z.number().int().optional(),
    limit: z.number().int().min(1).max(200).default(60),
  },
);
export const platformTeamCacheGetMessagesOutputSchema = z.object({
  /** 按 seq 升序返回（core messages.list 同款：desc 取页后再反转）。 */
  messages: z.array(messageCacheSchema),
});

export const platformTeamCachePutAttachmentInputSchema =
  platformTeamCachePartitionInputSchema.extend({
    /** 附件 id（attachments.get 的 id；文件名落盘前先哈希，防路径注入）。 */
    key: z.string().min(1),
    /** base64 字节；主进程写盘前按分区密钥派生子密钥 AEAD 加密（AAD 绑定 key）。 */
    bytes: z.string().min(1),
  });
export const platformTeamCachePutAttachmentOutputSchema = z.object({ ok: z.literal(true) });

export const platformTeamCacheGetAttachmentInputSchema =
  platformTeamCachePartitionInputSchema.extend({
    key: z.string().min(1),
  });
export const platformTeamCacheGetAttachmentOutputSchema = z.union([
  z.object({ bytes: z.string() }),
  z.object({ missing: z.literal(true) }),
]);

export const platformTeamCacheClearPartitionInputSchema = platformTeamCachePartitionInputSchema;
export const platformTeamCacheClearPartitionOutputSchema = z.object({ ok: z.literal(true) });

export const platformTeamCacheClearServerInputSchema = z.object({
  serverHash: z.string().regex(TEAM_CACHE_SERVER_HASH_PATTERN),
});
export const platformTeamCacheClearServerOutputSchema = z.object({ ok: z.literal(true) });

/** 设置卡「缓存占用」：分区占用（库 + 附件文件）与附件上限读数。 */
export const platformTeamCacheUsageInputSchema = platformTeamCachePartitionInputSchema;
export const platformTeamCacheUsageOutputSchema = z.object({
  /** 分区尚未建立（从未缓存过）时为 null。 */
  cacheBytes: z.number().nullable(),
  attachmentLimitBytes: z.number(),
});

/** 设置卡「附件上限」：写 <userData>/team-cache/prefs.json（非敏感，不进设置目录）。 */
export const platformTeamCacheSetAttachmentLimitInputSchema = z.object({
  limitBytes: z.number().int().min(1),
});
export const platformTeamCacheSetAttachmentLimitOutputSchema = z.object({ ok: z.literal(true) });

// --- update gate (P13 任务 2, port B platform methods) ----------------------
// The main process owns electron-updater; the core only answers "is anything
// executing?" and cancels on explicit user confirmation. Never forced.

export const updateActiveRunInfoSchema = z.object({
  id: z.string(),
  botId: z.string().nullable(),
  conversationId: z.string().nullable(),
  loopType: z.string(),
  status: z.string(),
});
export type UpdateActiveRunInfo = z.infer<typeof updateActiveRunInfoSchema>;

export const updateActiveRunsOutputSchema = z.object({ runs: z.array(updateActiveRunInfoSchema) });
export type UpdateActiveRunsOutput = z.infer<typeof updateActiveRunsOutputSchema>;

export const updateCancelActiveInputSchema = z.object({
  /** Audit/human-readable cause, e.g. "user confirmed update install". */
  reason: z.string().min(1).max(500),
});
export const updateCancelActiveOutputSchema = z.object({
  cancelled: z.array(z.string()),
  failed: z.array(z.object({ id: z.string(), reason: z.string() })),
});
export type UpdateCancelActiveOutput = z.infer<typeof updateCancelActiveOutputSchema>;

export const voidInputSchema = z.void();
const voidInput = voidInputSchema;
export const okOutputSchema = z.object({ ok: z.literal(true) });
const okOutput = okOutputSchema;
export const conversationsMarkReadOutputSchema = okOutputSchema;
export const conversationsDeleteOutputSchema = okOutputSchema;

// --- settings -------------------------------------------------------------

export const settingsGetOutputSchema = settingsSchema;
// Plain optionals instead of settingsSchema.partial(): zod would apply the
// inner defaults for missing keys and a partial update would erase stored
// custom providers / model defaults.
export const settingsUpdateInputSchema = z.object({
  appLanguage: appLanguageSchema.optional(),
  /** 供应商实例统一列表（整体覆盖 patch；legacy customProviders/vendorProviders 已由读路径迁移）。 */
  modelProviders: z.array(providerInstanceSchema).optional(),
  defaultMainModel: z.string().optional(),
  defaultLightModel: z.string().optional(),
  /** D87 P3c 组件审查模型；'' = 跟随 Bot 主模型。 */
  widgetReviewModel: z.string().optional(),
  /** D112 微应用模型；'' = 跟随 Bot 轻量模型。 */
  microAppModel: z.string().optional(),
  /** 能力模型配置（整体覆盖 patch；UI 传完整 capabilityModels）。 */
  capabilityModels: capabilityModelsSchema.optional(),
  providerConcurrency: providerConcurrencySchema.optional(),
  /** P13 任务 3: launch at login (main process applies it to the OS). */
  launchAtLogin: z.boolean().optional(),
  /** 侧栏工作台入口开关（D90）。 */
  workbenchEnabled: z.boolean().optional(),
  /** 侧栏「显示管家」开关（默认开启；旧配置无该字段按 true 处理）。 */
  showButler: z.boolean().optional(),
  /** 侧栏「显示数字员工之间的对话」开关（默认关闭；旧配置无该字段按 false 处理）。 */
  showBotPairs: z.boolean().optional(),
  /** 工作台引导已永久关闭。 */
  workbenchNudgeDismissed: z.boolean().optional(),
  /** 事项按自定义顺序（手动拖拽）排序；false = 按开始时间排序（D90 §5.2）。 */
  workbenchTodoCustomOrder: z.boolean().optional(),
  /** D93 任务 Loop：空转检测与软预算。 */
  taskLoop: taskLoopSettingsInputSchema.optional(),
  /** 任务并发上限（设置 → 通用 → 任务并发上限）。 */
  taskConcurrency: taskConcurrencySettingsInputSchema.optional(),
  /**
   * D151 P0.5：系统提示词易变段下沉的内部回滚开关（默认开；不登记设置目录、
   * 不做 UI，仅调试 / 回滚用）。
   */
  promptCacheStability: z.boolean().optional(),
  /**
   * D151 P1 对话上下文自动压缩的开关与阈值（P4 才登记设置目录条目与 UI；
   * 一律顶层标量，generic 适配器只支持顶层键）。
   */
  conversationCompactionEnabled: z.boolean().optional(),
  conversationCompactionMaxRounds: z.number().int().min(1).max(1000).optional(),
  /** 与 settingsSchema 同范围；输入不带默认值（optional patch）。 */
  conversationCompactionContextRatio: z.number().min(0.3).max(0.9).optional(),
  conversationCompactionKeepRecentRounds: z.number().int().min(0).max(100).optional(),
  /** 任务详情页「执行过程」视图模式（设置 → 通用 → 任务视图模式）。 */
  taskViewMode: taskViewModeSchema.optional(),
  /** InkCop 同机协作（v0.3）：部分 patch；systemBotId 仅兼容旧配置。 */
  inkcopLocalCollab: z
    .object({
      enabled: z.boolean().optional(),
      systemBotId: z.string().optional(),
      apiKey: z.string().optional(),
      baseUrl: z.string().optional(),
    })
    .optional(),
  /** P13 任务 4: first-run wizard completion flags (partial patch). */
  onboarding: onboardingStatePatchSchema.optional(),
  /** MCP server 列表（D65）：整体覆盖 patch；密钥走 mcp.setSecret，UI 写占位符。 */
  mcpServers: z.array(mcpServerSchema).optional(),
  /** 联网检索供应商（docs/design/21-web-search.md）：整体覆盖 patch；key 走 websearch.setKey。 */
  webSearch: webSearchConfigSchema.optional(),
  /** 外部智能体启用状态（D72）：整体覆盖 patch。 */
  agents: z.record(agentIdSchema, agentSettingInputSchema).optional(),
  /** 计算机操控（D105）：安全开关（平铺布尔，受 user-only 档位约束）。 */
  computerUseEnabled: z.boolean().optional(),
  /** 电源控制（macOS 特权 helper）：全局安全开关（平铺布尔，user-only；运行期不弹确认）。 */
  powerEnabled: z.boolean().optional(),
  /** D154 补充 2：Bot 文件夹信任模式（平铺布尔，全局 user-only 安全开关）。 */
  botHomeTrusted: z.boolean().optional(),
  /** 真实浏览器可选驱动（平铺布尔，全局 user-only 安全开关，默认关闭）。 */
  browserRealEnabled: z.boolean().optional(),
  /** 连接应用设置（D73 P2）：部分 patch；只开放 `developerMode`（其余字段 core 自有）。 */
  apps: z
    .object({
      developerMode: z.boolean().optional(),
      taintGuard: z.boolean().optional(),
    })
    .optional(),
  /**
   * 默认任务执行引擎（'' = 内置智能体；目录 agent id = 外部智能体）。
   * Bot `runtime.agent.id` 为空（跟随应用默认）时由它驱动任务。
   */
  defaultTaskAgentId: z.string().optional(),
  /** 后台任务模型（整理类后台 loop 用）；'' = 轻量模型 → 主模型。 */
  backgroundModel: z.string().optional(),
  /** D96 远程遥控：总开关与中转地址（部分 patch；条目 `remote.enabled` / `remote.relay`）。 */
  remoteEnabled: z.boolean().optional(),
  remoteRelayUrl: relayEndpointSchema.optional(),
  /**
   * D104 P1-1 插件市场：定时检查开关、市场地址与自建签名公钥（部分 patch；条目
   * `plugins.updates` / `plugins.marketplace`）。公钥是供应链信任根，目录档位 user-only。
   */
  pluginAutoCheckUpdates: z.boolean().optional(),
  pluginMarketplaceUrl: pluginMarketplaceUrlSchema.optional(),
  /** 自定义 Node.js 可执行文件路径（绝对路径；'' = 自动检测）。 */
  customNodePath: z.string().max(4096).optional(),
  pluginMarketplacePublicKey: pluginMarketplacePublicKeySchema.optional(),
  /** 用户个人资料（Profile）：显示名与头像引用（条目 `profile.user-name` / `profile.user-avatar`）。 */
  userProfileName: z.string().optional(),
  userProfileAvatar: z.string().optional(),
  /**
   * D89 审查修复：这份补丁是从哪一版设置快照改出来的（只需带补丁里的顶层键）。给了就由 core 按
   * 键三方合并（`mergeThreeWay`）：表单没改的字段保留最新值（Bot 直改、设置卡、别处保存的不被
   * 过期表单覆盖），按 id 寻址的数组按条合并；两边都改了同一字段以这次保存为准。不给 = 整体覆盖
   * （老行为）。
   */
  base: z.record(z.string(), z.unknown()).optional(),
});

// --- 设置目录（todo/conversational-app-setup.md §4.1 / §6）---------------------

/**
 * 卡片 / 设置页按目录条目保存（条目级 CAS）：core 在设置写锁内「读 → 只比对并改本条目的
 * 字段 → 写回」，不发整对象，撤销或过期卡不会覆盖兄弟字段的并发修改。来自渲染层（用户亲手
 * 填写），`values` 可以含敏感字段（如 Key），core 按条目适配器分发到 secrets，永不回显。
 */
export const settingsItemsApplyInputSchema = z.object({
  itemId: z.string().min(1),
  values: settingValuesSchema,
  /**
   * 期望的当前值（卡片出卡时的 `before`）：与 core 读到的本条目非敏感字段逐键比对，不一致即
   * `conflict`、不写入。null = 不比对（设置页直接保存、渲染层条目）。
   */
  expected: settingValuesSchema.nullable(),
  /** 作用对象（bot / group / workdir 条目必填对应 id）。 */
  target: settingTargetSchema.optional(),
  /** 从设置卡应用时带卡片消息 id：成功后卡片标 applied 并唤醒 Bot（§6.2）。 */
  messageId: z.string().min(1).optional(),
});
export const settingsItemsApplyOutputSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('applied'),
    itemId: z.string(),
    /** 写入前的非敏感字段值（回执 / 撤销用）；渲染层条目为 null。 */
    before: settingValuesSchema.nullable(),
    /** 写入后的非敏感字段值（敏感字段不回显）。 */
    values: settingValuesSchema,
  }),
  z.object({
    status: z.literal('conflict'),
    itemId: z.string(),
    /** 当前的非敏感字段值：卡片据此刷新「当前 → 建议」对比后再让用户确认。 */
    current: settingValuesSchema.nullable(),
  }),
]);
export type SettingsItemsApplyOutput = z.infer<typeof settingsItemsApplyOutputSchema>;

/** 设置卡动作（同 D80 提议卡）：卡片的消息 id。 */
export const settingsCardInputSchema = z.object({ messageId: z.string().min(1) });
/**
 * 「我已设置好」的输入。`auto`：打开对话时渲染层对待处理卡片的自动核对（用户没点任何东西）——
 * 只在条目相对出卡时确实变过才结卡，否则原样 pending，不唤醒 Bot（同一张卡有限频）。
 */
export const settingsCardsCompleteInputSchema = settingsCardInputSchema.extend({
  auto: z.boolean().optional(),
});
/** 「不用了」：卡片标 dismissed，唤醒 Bot 一次（§6.2）；已落定的卡原样返回其状态。 */
export const settingsCardsDismissOutputSchema = z.object({ state: settingCardStateSchema });
/**
 * 「我已设置好」（link 卡 / 渲染层条目，§6.1）：core 能用适配器核对的核对一次——
 * `verified`：true 核对通过、false 核对未通过（卡片保持 pending 并提示）、null 无法核对
 * （渲染层 / 只读条目，按用户所说标 applied）。
 */
export const settingsCardsCompleteOutputSchema = z.object({
  state: settingCardStateSchema,
  verified: z.boolean().nullable(),
});
/**
 * 回执卡「撤销」（§5.3）：用卡上保存的旧值经同一套 CAS 写回；当前值已不是新值 → conflict、
 * 不覆盖。撤销成功卡片标 reverted，不唤醒 Bot。
 */
export const settingsCardsUndoOutputSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('reverted'), values: settingValuesSchema }),
  z.object({ status: z.literal('conflict'), current: settingValuesSchema.nullable() }),
]);
export type SettingsCardsUndoOutput = z.infer<typeof settingsCardsUndoOutputSchema>;

// --- MCP（D65）--------------------------------------------------------------

export const mcpTestInputSchema = z.object({
  server: mcpServerSchema,
  /**
   * 草稿态密钥覆盖（设置页表单「保存前测试」）：键为 env / header 变量名，
   * 仅本次连接测试生效，不落 secrets 表；同名占位符优先取这里的值。
   */
  secretValues: z
    .object({
      env: z.record(z.string(), z.string()).optional(),
      header: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});
export const mcpTestOutputSchema = z.object({
  tools: z.array(z.string()),
  /** 未能解析的占位符密钥名（secret:env:x / secret:header:y）。 */
  missingSecrets: z.array(z.string()).default([]),
  /** D73：OAuth server 未连接 / 授权失效 / 需追加权限时 `tools` 为空，并带原因与可读说明。 */
  needsAuth: appAuthReasonSchema.optional(),
  message: z.string().optional(),
  /**
   * D73 P1：测试时看到的每个工具的定义哈希（工具名 → sha256）。保存后传给
   * `apps.tools.approveAfterTest`，只批准「测试时看到的那份定义」（测试与保存之间被改动的
   * 定义仍然锁定）。
   */
  toolHashes: z.record(z.string(), z.string()).optional(),
});

/** D73：显式删除自定义 server，并清理其 `mcp:{id}:*` 密钥、令牌与连接行。 */
export const mcpRemoveServerInputSchema = z.object({ serverId: z.string().min(1) });

// --- 连接应用（D73，docs/design/29-connected-apps.md） -----------------------

const appFlowIdInputSchema = z.object({ flowId: z.string().min(1) });
/** `apps.connect`：P0 只接受 `custom` 目标；同一目标并发调用返回同一 flowId。 */
export const appsConnectInputSchema = z.object({
  target: appConnectTargetSchema,
  /** 追加授权时的完整 scope 集合（旧 ∪ 新）；缺省按服务端 / 目录默认。 */
  scopes: z.array(z.string()).optional(),
  /**
   * 连接完成后由 core 把连接 id 写进该 Bot 的 `app_connection_ids`（P1；不由渲染端改 Profile）。
   * 仅 `catalog` 目标有意义。与进行中的同目标流程去重时并入其 Bot 集合（完成时每个 Bot 都授权）。
   */
  grantBotId: z.string().optional(),
  /**
   * 重新授权一个已有的目录连接（过期 / 权限追加）：令牌换到该行上而不是新建账号。仅 `catalog`
   * 目标；`connectorId` 必须与该连接一致。
   */
  connectionId: z.string().min(1).optional(),
});
export const appsConnectOutputSchema = z.object({ flowId: z.string() });
export const appsConnectContinueInputSchema = appFlowIdInputSchema;
export const appsConnectCancelInputSchema = appFlowIdInputSchema;
/** 首连工具复核通过（`reviewing_tools` 阶段）：批准全部待复核工具 → connected。拒绝 = `apps.connect.cancel`。 */
export const appsConnectConfirmToolsInputSchema = appFlowIdInputSchema.extend({
  /**
   * 社区应用（D73 P3 §7.2）：用户已勾选「我了解风险」。目录条目分级为 `community` 的流程
   * 缺它（或为 false）时 core 拒绝确认；其他分级忽略。
   */
  acknowledgeCommunity: z.boolean().optional(),
});
export const appsConnectionsListInputSchema = z
  .object({
    /** 默认不返回 `custom:` 行（自定义 server 的占位连接）。 */
    includeCustom: z.boolean().optional(),
  })
  .default({});
export const appsConnectionsListOutputSchema = z.object({
  connections: z.array(appConnectionSchema),
});
export const appsDisconnectInputSchema = z.object({ connectionId: z.string().min(1) });

// --- 连接应用 P2：BYO / 预注册 OAuth 客户端、开发者模式（§6.4 / §6.6） -------
export const appsOauthClientsListOutputSchema = oauthClientsListOutputSchema;
export const appsOauthClientsSetInputSchema = oauthClientsSetInputSchema;
export const appsOauthClientsRemoveInputSchema = oauthClientsRemoveInputSchema;

/**
 * 开发者模式的「授权流程事件日志」一行：来自 `apps.connect_flow` 的脱敏副本，永不含令牌 /
 * code / state；授权地址只保留 host + path。
 */
export const appFlowLogEntrySchema = z.object({
  at: z.number(),
  flowId: z.string(),
  phase: z.string(),
  authorizationHost: z.string().optional(),
  /** 仅 `scheme://host/path`，不含 query / fragment。 */
  authorizationUrl: z.string().optional(),
  /** 本次所用客户端的来源（`client_selected` 条目）。 */
  clientSource: z.enum(['preregistered', 'manual', 'cimd', 'dcr']).optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  issuer: z.string().optional(),
});
export type AppFlowLogEntry = z.infer<typeof appFlowLogEntrySchema>;
export const appsFlowLogInputSchema = z.object({ serverId: z.string().min(1) });
export const appsFlowLogOutputSchema = z.object({ entries: z.array(appFlowLogEntrySchema) });

/** 原始工具定义（含 annotations / inputSchema，原样 JSON）。 */
export const mcpRawToolsInputSchema = z.object({ serverId: z.string().min(1) });
export const mcpRawToolsOutputSchema = z.object({
  tools: z.array(z.record(z.string(), z.unknown())),
});
export const mcpRefreshToolsInputSchema = mcpRawToolsInputSchema;
export const mcpRefreshToolsOutputSchema = mcpRawToolsOutputSchema;

// --- 连接应用 P1：目录 / 连接管理 / 工具复核 / 持续授权 ---------------------
export const appsCatalogListOutputSchema = z.object({ entries: z.array(appCatalogEntrySchema) });
export const appsConnectionsUpdateInputSchema = z.object({
  connectionId: z.string().min(1),
  /** 账号显示名。 */
  label: z.string().trim().min(1).max(100).optional(),
  /** true = 停用（保留授权，不再暴露给 Bot）；false = 启用。 */
  disabled: z.boolean().optional(),
});
export const appsConnectionsUpdateOutputSchema = z.object({ connection: appConnectionSchema });
export const appsConnectionIdInputSchema = z.object({ connectionId: z.string().min(1) });
/** 目录连接的逐工具策略（存 `app_connection_tools.user_policy`）；自定义 server 继续用 `settings.mcpServers[].toolPolicies`。 */
export const appsConnectionsSetToolPolicyInputSchema = z.object({
  connectionId: z.string().min(1),
  toolName: z.string().min(1),
  /** 空对象 = 清除，回到风险档默认。 */
  policy: mcpToolPolicySchema,
});
export const appsConnectionsToolsOutputSchema = z.object({
  tools: z.array(appToolViewSchema),
  /** 待复核（新增 / 定义变化）的工具数。 */
  pending: appToolsPendingSchema,
});
export const appsConnectionsReviewToolsInputSchema = z.object({
  connectionId: z.string().min(1),
  /** 复核通过的工具名；其余保持锁定。 */
  accept: z.array(z.string().min(1)).max(500),
});
export const appsConnectionsReviewToolsOutputSchema = z.object({
  approved: z.array(z.string()),
  tools: z.array(appToolViewSchema),
  pending: appToolsPendingSchema,
});
export const appsConnectionsGrantsOutputSchema = z.object({
  grants: z.array(appToolGrantViewSchema),
});
export const appsGrantsRevokeInputSchema = z.object({ grantId: z.string().min(1) });
/**
 * D73 P2：Bot 详情的污点外发汇总——仅统计由无人值守设置触发的自动批准外发
 * （审计 `egress_tainted` 中 `via === 'unattended'` 或无 `via` 的旧行；`auto` / `bypass`
 * 权限级别的自动批准保留在审计中但不计入）。
 */
export const appsEgressSummaryInputSchema = z.object({ botId: z.string().min(1) });
/**
 * 关闭「污点外发」汇总 = 删除该 Bot 计入汇总的 `egress_tainted` 记录（与汇总同一口径）；
 * `auto` / `bypass` 审计行保留。返回删除条数。
 */
export const appsEgressClearInputSchema = z.object({ botId: z.string().min(1) });
export const appsEgressClearOutputSchema = z.object({ deleted: z.number().int().min(0) });
export const appsEgressSummaryOutputSchema = z.object({
  /** 放行的次数（审计 `approved !== false`）。 */
  total: z.number().int().min(0),
  /** 被无人值守底线拒绝的次数（`approved: false`）。 */
  refused: z.number().int().min(0),
  recent: z.array(
    z.object({
      at: z.number(),
      conversationId: z.string().nullable(),
      channel: z.string(),
      target: z.string(),
      approved: z.boolean(),
    }),
  ),
});
/** 自定义 server「测试 → 保存」：保存后批准测试时看到的工具定义（见 `mcp.test` 的 `toolHashes`）。 */
export const appsToolsApproveAfterTestInputSchema = z.object({
  serverId: z.string().min(1),
  toolHashes: z.record(z.string(), z.string()),
});
export const appsToolsApproveAfterTestOutputSchema = z.object({
  approved: z.array(z.string()),
  pending: appToolsPendingSchema,
});
/** 手填客户端：issuer 只有在失败的流程里才知道，所以以 flowId 定位；只写不读回。 */
export const appsSetClientCredentialsInputSchema = z.object({
  flowId: z.string().min(1),
  clientId: z.string().min(1).max(512),
  clientSecret: z.string().max(2048).optional(),
});

/**
 * 主进程服务的外部打开：只允许 https，或主机为回环地址的 http（main 侧再校验）。
 * 长度上限是防滥用护栏，不是防线本身（协议 / 主机 / 凭据校验在 main 侧
 * `isOpenableExternalUrl`）。重新授权按设计全量回拼已授予 scope（D73「重新授权
 * 绝不能丢掉以前授予/追加过的 scope」），授权 URL 随授权服务器支持的 scope 列表
 * 增长——Cloudflare 2026-12 实测 500+ scope 时授权 URL 8540 字符，旧 8192 上限会
 * 把合法重连拒成「Invalid input for shell.openExternal」。
 */
const SHELL_OPEN_EXTERNAL_URL_MAX_CHARS = 65536;
export const shellOpenExternalInputSchema = z.object({
  url: z.string().min(1).max(SHELL_OPEN_EXTERNAL_URL_MAX_CHARS),
});
export const shellOpenExternalOutputSchema = z.object({ ok: z.boolean() });
export type ShellOpenExternalInput = z.infer<typeof shellOpenExternalInputSchema>;
export type ShellOpenExternalOutput = z.infer<typeof shellOpenExternalOutputSchema>;

/**
 * W5：设置页逐工具策略用的工具风险档。core 按已保存的 server 配置连接并列出
 * 工具（应用级未启用的 server 用一次性连接，不落缓存）；toolPolicies 里有、
 * 但工具列表里已没有的工具以 missing:true 返回（设置页标灰，配置保留）。
 */
export const mcpToolRisksInputSchema = z.object({ serverId: z.string().min(1) });
export const mcpToolRisksOutputSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().default(''),
      risk: mcpToolRiskSchema,
      source: mcpToolRiskSourceSchema,
      missing: z.boolean().default(false),
    }),
  ),
  /** 连接失败时的原因（tools 仍含 missing 的已配置工具）。 */
  error: z.string().optional(),
});
export type McpToolRisksOutput = z.infer<typeof mcpToolRisksOutputSchema>;

/** MCP 密钥（D65）：只写不读——渲染层传明文值，core 落 secrets 表字段级加密。 */
export const mcpSecretKindSchema = z.enum(['env', 'header']);
export const mcpSetSecretInputSchema = z.object({
  serverId: z.string().min(1),
  kind: mcpSecretKindSchema,
  name: z.string().min(1).max(200),
  value: z.string().max(20_000),
});
export const mcpRemoveSecretInputSchema = z.object({
  serverId: z.string().min(1),
  kind: mcpSecretKindSchema,
  name: z.string().min(1).max(200),
});

// --- providers ------------------------------------------------------------

export const providersListOutputSchema = z.object({
  providers: z.custom<ProviderInfo[]>((v) => Array.isArray(v)),
});
export const providerNameInputSchema = z.object({ provider: z.string().min(1) });
export const providersSetKeyInputSchema = providerNameInputSchema.extend({
  key: z.string().min(1).max(4096),
});
/** 追加一个 Key（同一供应商的多个 Key 轮流使用）；setKey 仍是整体替换。 */
export const providersAddKeyInputSchema = providersSetKeyInputSchema;
export const providersRemoveKeyAtInputSchema = providerNameInputSchema.extend({
  index: z.number().int().min(0),
});
/** 更新单个 Key 的标注：别名（空串清除）与启停；下标非法时报 INVALID_INPUT。 */
export const providersSetKeyMetaInputSchema = providerNameInputSchema.extend({
  index: z.number().int().min(0),
  alias: z.string().max(100).optional(),
  enabled: z.boolean().optional(),
});
export const providersTestInputSchema = providerNameInputSchema.extend({
  /** Optional model id override; defaults to the provider's first model. */
  model: z.string().min(1).optional(),
  /**
   * 按能力测试（国内厂商与自定义接口的媒体能力各异）：缺省 = 对话探测；
   * 指定后路由到对应接口的最小真实调用（图片/语音为一次最小生成，视频为
   * 提交任务后立即取消，向量为一次单词 embed）。
   */
  capability: modelCapabilitySchema.optional(),
  /**
   * 未保存先测（与 websearch.test 同一取向）：填写了 Key 就用入参直接探测、
   * 不落库；缺省用已存 key。
   */
  keyOverride: z.string().min(1).max(4096).optional(),
  /**
   * 只测某一条已存 Key（`providers.list` 的 `keyPreviews` 下标，0-based）：
   * core 从密钥表解析该条 Key 作为本次探测的覆盖值（明文不出 core）；缺省 =
   * 按轮换取启用中的 Key。与 `keyOverride` 互斥。
   */
  keyIndex: z.number().int().min(0).optional(),
});
/**
 * 拉取供应商可用模型列表（设置页「获取模型」）：按线协议适配列表端点与认证头
 * （OpenAI 风格 GET {base}/models + Bearer；Anthropic 风格 GET {base}/v1/models
 * + x-api-key）。`provider` 用于详情页从 secrets 解析已存 Key；新增表单传
 * `keyOverride` 用未保存的 Key（与 providers.test 同一取向），两者都缺省时
 * 无认证探测（本地服务）。
 */
export const providersFetchModelsInputSchema = z.object({
  provider: z.string().min(1).optional(),
  baseUrl: z.string().url(),
  api: providerApiSchema,
  keyOverride: z.string().min(1).max(4096).optional(),
});
export const providersFetchModelsOutputSchema = z.object({
  models: z.array(fetchedProviderModelSchema),
});

// --- media（统一媒体调用：按厂商自动路由） ------------------------------------
// 一组厂商无关的调用入口：入参的 model 是**裸模型 id**（省略时用
// settings.capabilityModels 里对应能力的配置），core 的 media 网关解析出
// 厂商后路由到各自的适配器（见 packages/core/src/media/ 与
// docs/design/16-capability-models.md）。新增厂商 = 增加描述符
// （shared/domain/vendors.ts）+ 适配器（core/media/adapters/）。
//
// DEV-133：image / video 的 generateImage / generateVideo / videoStatus RPC
// 已删除——图像 / 视频生成统一由能力模型插件条目提供（Bot 工具域），不再
// 暴露全局槽位 RPC；渲染层生产代码只使用 synthesizeSpeech / transcribeSpeech。

export const mediaSynthesizeSpeechInputSchema = z.object({
  /** 省略时用 capabilityModels.tts 的模型。 */
  model: z.string().min(1).optional(),
  text: z.string().min(1).max(50_000),
  /** 音色（厂商各自命名，如百炼 longxiaochun / cosyvoice 代际音色）。 */
  voice: z.string().max(200).optional(),
  format: z.enum(['mp3', 'wav', 'opus']).optional(),
  speed: z.number().min(0.25).max(4).optional(),
});
export const mediaSynthesizeSpeechOutputSchema = z.object({
  audioBase64: z.string(),
  mimeType: z.string(),
});

export const mediaTranscribeSpeechInputSchema = z.object({
  /** 省略时用 capabilityModels.asr 的模型。 */
  model: z.string().min(1).optional(),
  audioBase64: z.string().min(1).max(20_000_000),
  audioMime: z.string().min(3).max(100),
  language: z.string().max(20).optional(),
});
export const mediaTranscribeSpeechOutputSchema = z.object({ text: z.string() });

export const mediaRerankInputSchema = z.object({
  /** 省略时用 capabilityModels.rerank 的模型。 */
  model: z.string().min(1).optional(),
  /** 上限与 core `MediaService.rerank` 的截断 / 封顶同值（shared constants）。 */
  query: z.string().min(1).max(RERANK_QUERY_MAX_CHARS),
  documents: z.array(z.string().max(RERANK_DOCUMENT_MAX_CHARS)).min(1).max(RERANK_MAX_DOCUMENTS),
  /** 只返回前 N 条；缺省取上限（RERANK_MAX_TOP_N）。 */
  topN: z.number().int().min(1).max(RERANK_MAX_TOP_N).optional(),
});
export const mediaRerankOutputSchema = z.object({
  results: z.array(
    z.object({
      /** 输入文档下标。 */
      index: z.number().int().min(0),
      /** 相关性得分（各家口径不同，仅在同一次请求内可比）。 */
      score: z.number(),
    }),
  ),
});

export const mediaUnderstandImageInputSchema = z.object({
  /** 省略时用 capabilityModels.multimodal 的模型。 */
  model: z.string().min(1).optional(),
  /** 图片（URL 或 data URI）。 */
  images: z.array(z.string().min(1).max(2_000_000)).min(1).max(3),
  prompt: z.string().min(1).max(8000),
});
export const mediaUnderstandImageOutputSchema = z.object({ text: z.string() });

// --- inkcop local bridge (v0.4) -------------------------------------------

export const inkcopAgentSchema = z.object({
  key: z.string().min(1),
  name: z.string(),
  kind: z.enum(['main', 'app']),
  /** 契约 v0.4：能力说明；主智能体 = 主对话角色定义。 */
  description: z.string().optional(),
});
export type InkcopAgent = z.infer<typeof inkcopAgentSchema>;

export const inkcopHealthOutputSchema = z.object({
  online: z.boolean(),
  version: z.number().optional(),
  app: z.string().optional(),
  tip: z.string().optional(),
  /** v0.3：401 / 未配置密钥。 */
  authError: z.boolean().optional(),
  /** 同机 endpoint.json 探测到的 token，供 UI 预填。 */
  discoveredApiKey: z.string().optional(),
  /** 同机 endpoint.json 的 baseUrl（或拼出的 loopback）。 */
  discoveredBaseUrl: z.string().optional(),
});
export const inkcopListAgentsOutputSchema = z.object({
  online: z.boolean(),
  agents: z.array(inkcopAgentSchema),
  tip: z.string().optional(),
  authError: z.boolean().optional(),
});

// --- bots -----------------------------------------------------------------

export const botsListOutputSchema = z.object({ bots: z.array(botSchema) });
export const botIdInputSchema = z.object({ id: z.string().min(1) });
export const botGetOutputSchema = z.object({ bot: botSchema.nullable() });
const namedProfile = botProfileSchema.refine((profile) => profile.identity.name.trim().length > 0, {
  path: ['identity', 'name'],
  message: '员工名称不能为空',
});
export const botsCreateInputSchema = z
  .object({
    profile: botProfileSchema,
    /**
     * 对话式创建（UI 改版，参考 Grok Bot）：profile 可为空壳（名字占位），
     * 创建后进入 setup interview——Bot 主动提问、经 setup 工具完善自己的
     * profile，完成后自行结束（setup_state 清空）。默认 false 走原路径。
     */
    interview: z.boolean().default(false),
  })
  .refine((input) => input.interview || input.profile.identity.name.trim().length > 0, {
    path: ['profile', 'identity', 'name'],
    message: '员工名称不能为空',
  });
export const botsUpdateInputSchema = z.object({
  id: z.string().min(1),
  profile: namedProfile,
  /**
   * D89 审查修复：表单是从哪一版 Profile 改出来的。给了就由 core 与最新 Profile 三方合并——表单没
   * 碰的字段（如 Bot 刚直改的模型）不被过期表单覆盖；不给 = 整份覆盖（老行为）。
   */
  base: z.record(z.string(), z.unknown()).optional(),
});
/**
 * Upload an avatar image for a bot. The renderer sends the (already
 * downscaled) bytes; core writes the file under `bots/{id}/avatar/` and
 * points `identity.avatar` at it (`upload:{fileName}`). SVG stays vector, so
 * it is uploaded as-is rather than rasterized.
 */
export const botsAvatarUploadInputSchema = z.object({
  id: z.string().min(1),
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']),
  bytesBase64: z.string().min(1),
});
export const botsAvatarUploadOutputSchema = botGetOutputSchema;
/** Read back an uploaded avatar (file name comes from `bot.avatar`). */
export const botsAvatarDataInputSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
});
export const botsAvatarDataOutputSchema = z.object({ mime: z.string(), base64: z.string() });
/**
 * 设置 Bot 头像的遮罩形状（圆 / 圆角方）。单独一条 RPC 而不进 `bots.update`：
 * `bots.update` 是整份 Profile 的三方合并语义，遮罩不是 Profile 字段（只影响上传
 * 图片的裁切外观，存在 `bots.avatar_mask` 列）。
 */
export const botsAvatarMaskInputSchema = z.object({
  id: z.string().min(1),
  mask: botAvatarMaskSchema,
});
/**
 * 设置 Bot 上传头像的内边距（像素，0-16）。与遮罩同一条 RPC 模式：不是 Profile
 * 字段（`bots.update` 是整份 Profile 的三方合并），单独写 `bots.avatar_padding` 列、
 * 单独发布 bot.updated。
 */
export const botsAvatarPaddingInputSchema = z.object({
  id: z.string().min(1),
  padding: botAvatarPaddingSchema,
});
/**
 * 设置 Bot 的强调色（应用腔调色）。与遮罩 / 内边距同一模式：不是 Profile 字段
 * （`bots.update` 是整份 Profile 的三方合并），单独写 `bots.accent_color` 列、
 * 单独发布 bot.updated；与上传头像完全解耦（上传 / 裁切 / 遮罩 / 内边距都不改它）。
 */
export const botsAccentColorInputSchema = z.object({
  id: z.string().min(1),
  color: botAccentColorSchema,
});
/**
 * Upload the user's own avatar (Profile settings). Core writes the file under
 * `user/avatar/`, keeps only the latest upload, points
 * `settings.userProfileAvatar` at it (`upload:{fileName}`) and publishes
 * `settings.changed`. The renderer sends already cropped square bytes.
 */
export const userAvatarUploadInputSchema = z.object({
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  bytesBase64: z.string().min(1),
});
export const userAvatarUploadOutputSchema = z.object({ avatar: z.string() });
/** Read back the user avatar (file name comes from `settings.userProfileAvatar`). */
export const userAvatarDataInputSchema = z.object({ file: z.string().min(1) });
export const userAvatarDataOutputSchema = z.object({ mime: z.string(), base64: z.string() });
export const botsDeletionPreviewOutputSchema = z.object({
  conversations: z.number().int(),
  messages: z.number().int(),
  memoryItems: z.number().int(),
  wikiPages: z.number().int(),
  skills: z.number().int(),
  /** Projects this bot leads (D92 T1a): the lead must be replaced first. */
  ledProjects: z.array(z.object({ id: z.string(), title: z.string().nullable() })),
  /**
   * D154: files / bytes held by the Bot Home (`bots/{id}/home/`). When the
   * folder does not exist, or its path is unsafe (`BOT_HOME_INVALID`), the
   * preview degrades to `0` with `homeTruncated: true` — "no confirmed
   * occupancy" — and never blocks deleting the bot (design 67 §9). A scan
   * that hit the file / time cap also reports `homeTruncated: true`.
   */
  homeBytes: z.number().int().nonnegative(),
  homeFiles: z.number().int().nonnegative(),
  homeTruncated: z.boolean(),
});

/**
 * D154: read the Bot Home summary (`bots.home.info`). The `{ id }` input is
 * shared with the other `bots.*` methods; reading never creates the folder.
 */
export const botsHomeInfoInputSchema = botIdInputSchema;
export const botsHomeInfoOutputSchema = botHomeInfoSchema;
/**
 * D154: clear the Bot Home (`bots.home.clear`). Destructive, so the caller
 * must pass an explicit `confirm: true`; the output reports what was removed.
 */
export const botsHomeClearInputSchema = botIdInputSchema.extend({
  confirm: z.literal(true),
});
export const botsHomeClearOutputSchema = z.object({
  ok: z.literal(true),
  bytes: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
});

/**
 * 代答场景的一次性轻量生成（T10 / 62.06 §3）：宿主给一段对话记录与要求，让
 * 指定 Bot 以自己的人设产出一条不调用任何工具的回复文本。通用能力——任何宿主
 * 都可用（分身代回只是其中一种调用方），core 不解释调用场景。
 *
 * - `transcript` ≤ 50 条、每条 ≤ 4000 字：足够覆盖一次代答的上下文，同时把
 *   单次调用的上下文体量压在轻量模型预算内；
 * - `instructions` ≤ 2000 字：调用方对本轮生成的要求（口吻 / 边界），core 原样
 *   注入，不追加任何本机数据（记忆 / 画像原文都不注入——调用方自担内容边界）。
 */
export const botsComposeReplyTranscriptEntrySchema = z.strictObject({
  /** 说话者标签：建议用人名（如成员 / 同事的显示名）或 'user' / 'assistant'。 */
  speaker: z.string().min(1).max(120),
  /** 该说话者的一轮发言原文。 */
  text: z.string().min(1).max(4000),
});
export const botsComposeReplyInputSchema = z.strictObject({
  botId: z.string().min(1),
  transcript: z.array(botsComposeReplyTranscriptEntrySchema).min(1).max(50),
  instructions: z.string().min(1).max(2000),
});
export const botsComposeReplyOutputSchema = z.strictObject({
  /** 生成的回复文本（模型原文；调用方负责长度裁剪与发送）。 */
  text: z.string(),
});
export const interviewStartOutputSchema = z.object({
  conversationId: z.string().min(1),
});
/**
 * 管家（D70）：确保唯一管家存在并打开其私聊。`interview`（新用户引导）让
 * 新建的管家进入组队访谈；存量用户的管家不访谈。幂等。
 */
export const butlerEnsureInputSchema = z.object({ interview: z.boolean().optional() });
/** 路由卡「交给它处理」（D70 §2.4）：以用户消息让管家去委派。 */
export const butlerAcceptRouteInputSchema = z.object({ messageId: z.string().min(1) });
export const butlerAcceptRouteOutputSchema = z.object({ message: messageSchema });
export const butlerEnsureOutputSchema = z.object({
  bot: botSchema,
  conversationId: z.string().min(1),
  created: z.boolean(),
});
/** 初始化问询的用户回答：不走草稿，直接落为带 setupAnswer 标记的用户消息。 */
export const interviewAnswerInputSchema = z.object({
  conversationId: z.string().min(1),
  text: z.string().min(1),
});
export const interviewAnswerOutputSchema = z.object({
  message: messageSchema,
});
/**
 * 访谈目录卡作答（docs/design/19 D59）：path 非空 = 选择目录（绑定 workdir），
 * null = 暂不设置。作答后缓冲的用户消息才一起投递给 Bot（首个响应 run）。
 */
export const interviewAnswerPathInputSchema = z.object({
  conversationId: z.string().min(1),
  path: z.string().min(1).nullable(),
});
export const interviewAnswerPathOutputSchema = z.object({
  message: messageSchema,
});

// --- conversations --------------------------------------------------------

export const conversationsListOutputSchema = z.object({
  conversations: z.array(conversationSchema),
});
/**
 * Bot↔Bot 持久配对会话列表项（D157）：会话视图（含最近消息预览）+ 进行中的
 * 委托数（左栏「处理中」标记的数据源）。
 */
export const botPairConversationSchema = z.object({
  conversation: conversationSchema,
  activeDelegationCount: z.number().int().min(0),
});
export const conversationsListPairsOutputSchema = z.object({
  conversations: z.array(botPairConversationSchema),
});
/**
 * 通讯录名册：所有会话（含已从对话列表移除的归档会话），带 Bot / 成员头像预览。
 * 对话列表用 `conversations.list`（不含归档）；通讯录用这一份。
 */
export const conversationsAllOutputSchema = z.object({
  conversations: z.array(conversationSchema),
});
export const conversationsOpenDirectInputSchema = z.object({ botId: z.string().min(1) });
export const conversationsOpenDirectOutputSchema = z.object({
  conversation: conversationSchema,
  created: z.boolean(),
});
export const conversationsDeleteInputSchema = z.object({ id: z.string().min(1) });
export const conversationsArchiveInputSchema = z.object({ id: z.string().min(1) });
export const conversationsArchiveOutputSchema = z.object({ conversation: conversationSchema });
export const conversationsMarkReadInputSchema = z.object({
  conversationId: z.string().min(1),
  seq: z.number().int(),
});
/**
 * 语音对话模式开关（53 号修订 v3）：渲染层进入 / 退出模式时同步给 core。
 * 会话级即时态（重启即失效）——core 用它给对话轮注入语音回复规则、把 Bot
 * 回复标记为 `origin:'voice'`；不落库、不改变对话本身。
 */
export const conversationsSetVoiceModeInputSchema = z.object({
  conversationId: z.string().min(1),
  active: z.boolean(),
});
export const conversationsSetVoiceModeOutputSchema = okOutputSchema;
export const conversationGetInputSchema = z.object({ id: z.string().min(1) });
export const conversationGetOutputSchema = z.object({
  conversation: conversationSchema.nullable(),
});

// --- projects (P05 groups → D92 T1a project teams) ---------------------------

export const projectsCreateInputSchema = z
  .object({
    title: z.string().min(1).max(PROJECT_TITLE_MAX),
    goal: z.string().max(PROJECT_GOAL_MAX_CHARS).optional(),
    leadBotId: z.string().min(1),
    memberBotIds: z.array(z.string().min(1)),
    /**
     * Human principals joining the project (62.11 C3). A non-empty list relaxes
     * the bot-member floor from 2 to 1 — the human participants keep the group
     * collaborative on their own. The binding layer enrolls the caller as the
     * project lead when a caller context is present; any further client-supplied
     * ids are a team-layer concern (T4 enrolls members only via
     * `team.projects.addMembers`).
     */
    principalIds: z.array(z.string().min(1)).optional(),
  })
  .superRefine((input, ctx) => {
    const hasPrincipals = Array.isArray(input.principalIds) && input.principalIds.length > 0;
    if (input.memberBotIds.length < (hasPrincipals ? 1 : 2)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['memberBotIds'],
        message: '项目组成员数量不足',
      });
    }
    if (!input.memberBotIds.includes(input.leadBotId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['leadBotId'],
        message: '负责人必须是项目成员',
      });
    }
  });
export const projectsCreateOutputSchema = z.object({ conversation: conversationSchema });
export const projectsSetLeadInputSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
});
export const projectsSetLeadOutputSchema = z.object({ conversation: conversationSchema });
export const projectsUpdateInputSchema = z
  .object({
    conversationId: z.string().min(1),
    title: z.string().min(1).max(PROJECT_TITLE_MAX).optional(),
    goal: z.string().max(PROJECT_GOAL_MAX_CHARS).nullable().optional(),
  })
  .refine((input) => input.title !== undefined || input.goal !== undefined, {
    message: '至少修改一项（title 或 goal）',
  });
export const projectsUpdateOutputSchema = z.object({ conversation: conversationSchema });
export const conversationIdInputSchema = z.object({ conversationId: z.string().min(1) });
export const projectsAddMembersInputSchema = z.object({
  conversationId: z.string().min(1),
  botIds: z.array(z.string().min(1)).min(1),
});
export const projectsRemoveMemberInputSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
});
/** D105 P2：项目会话内叠加授权的插件集（project_plugins 表，整体替换）。 */
export const projectsPluginsSetInputSchema = z.object({
  conversationId: z.string().min(1),
  pluginIds: z.array(z.string().min(1).max(200)).max(200),
});

/**
 * 项目组插件连接授权（project_plugin_connections 表）：整体替换该插件在该 kind 下的
 * 授权连接集。refId 须属于该插件的该 kind 连接（mail=邮箱账号 id、connector=连接 id、
 * im=IM 账号 id、mcp=MCP 实例 id）。
 */
export const projectsPluginsSetConnectionsInputSchema = z.object({
  conversationId: z.string().min(1),
  pluginId: z.string().min(1).max(200),
  kind: projectPluginConnectionKindSchema,
  refIds: z.array(z.string().min(1).max(200)).max(200),
});
export const projectMemberSchema = z.object({ bot: botSchema, joinedAt: z.number() });
export type ProjectMember = z.infer<typeof projectMemberSchema>;
export const conversationsMembersInputSchema = z.object({ conversationId: z.string().min(1) });
export const conversationsMembersOutputSchema = z.object({
  members: z.array(projectMemberSchema),
});

// --- episodes (D92 T1a collaboration rounds) ----------------------------------

export const episodesGetInputSchema = z.object({ id: z.string().min(1) });
export const episodesGetOutputSchema = z.object({ episode: episodeSchema });
export const episodesResumeInputSchema = episodesGetInputSchema;
export const episodesResumeOutputSchema = episodesGetOutputSchema;
export const episodesStopInputSchema = episodesGetInputSchema;
export const episodesStopOutputSchema = episodesGetOutputSchema;

// --- messages -------------------------------------------------------------

export const messagesListInputSchema = z
  .object({
    conversationId: z.string().min(1),
    /** Load messages with seq < beforeSeq (pagination); omitted = latest page. */
    beforeSeq: z.number().int().optional(),
    /**
     * Load messages with seq > afterSeq (62.11 C6 incremental pull): ascending
     * order, capped by `limit`.
     */
    afterSeq: z.number().int().optional(),
    /**
     * Incremental pull by content-change time (UTC ms, 62.11 C6): returns the
     * visible messages with coalesce(updatedAt, createdAt) > changedSince —
     * including edited / recalled rows — capped at the conversation's current
     * lastSeq. Feed the previous page's output `cursor` back in here.
     */
    changedSince: z.number().int().optional(),
    limit: z.number().int().min(1).max(200).default(60),
  })
  .superRefine((input, ctx) => {
    // The pagination / incremental cursors are mutually exclusive.
    const provided = (['beforeSeq', 'afterSeq', 'changedSince'] as const).filter(
      (key) => input[key] !== undefined,
    );
    if (provided.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...provided.slice(1)],
        message: 'beforeSeq / afterSeq / changedSince 不能同时使用',
      });
    }
  });
export const messagesListOutputSchema = z.object({
  messages: z.array(messageSchema),
  /**
   * Present on `changedSince` pulls (62.11 C6): the batch's max
   * coalesce(updatedAt, createdAt), the value to pass as the next pull's
   * `changedSince`. Absent on ordinary pages.
   */
  cursor: z.number().optional(),
});
export const messagesEditInputSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1).max(100_000),
});
/** 撤回一条用户消息（design/02 §撤回与编辑）：置 status='recalled'，从可见历史移除。 */
export const messagesRecallInputSchema = z.object({
  id: z.string().min(1),
});

/**
 * 发送一条用户消息（直发，无待发送队列）：单次发送 = 一条消息 = 一个批次
 * （batchId core 侧生成）。空文本 + 纯附件允许（docs/design/20-conversation-media.md）；
 * 渲染层保证非空组合。
 */
export const messagesSendInputSchema = z.object({
  conversationId: z.string().min(1),
  text: z.string().max(100_000),
  mentions: z.array(z.string().min(1)).optional(),
  replyTo: z.string().min(1).nullable().optional(),
  /** 随消息发送的附件（attachments.upload 先行上传）：core 校验归属后挂到本消息。 */
  attachmentIds: z.array(z.string().min(1)).optional(),
  /**
   * 语音对话模式（53 号修订 v2 V2-1）：本消息来自语音模式发送。正文即用户语音的
   * 转写文本，随附音频附件仅为原始录音存档；core 据此在 content 记 origin: 'voice'，
   * 上下文据此标注（不派 transcribe_audio，回复将由客户端自动转语音播报）。
   */
  voiceMode: z.boolean().optional(),
  /**
   * 62.06 / 62.04 §3（团队服务器 T1）：本端分身代用户发出的消息（senderType 仍是
   * 'user'，经成员本人连接发出）。core 据此在 content 记 origin: 'avatar'；单一
   * 运行端的强制由团队层负责（T10）。休眠：不传 = 现状。
   */
  origin: z.literal('avatar').optional(),
  /** origin = 'avatar' 时：代回的本端 Bot 名（bot id 属本端，服务端只存名）。 */
  avatar: z.object({ botName: z.string() }).optional(),
  /** D121：发这条消息的客户端（设备），UI 显示「来自 X」。 */
  client: collabClientRefSchema.optional(),
  /** 乐观发送：客户端预生成的本条消息 id（缺省由 core 生成）。 */
  messageId: clientMessageIdSchema.optional(),
  /**
   * 乐观发送失败、随本条新消息一并提交的先前消息（按顺序先落库，同一批次）：
   * 用户没有撤回 / 重试失败消息，直接又发新消息时，它们当作成功进入上下文。
   */
  precedingMessages: z.array(precedingMessageSchema).max(20).optional(),
});
export const messagesSendOutputSchema = z.object({
  message: messageSchema,
  runId: z.string().nullable(),
});

/**
 * 全局消息搜索（左栏搜索框：按关键词跨对话检索消息内容）。范围限定为调用者
 * 可访问的会话（团队部署按主体过滤，桌面单用户为本机可见会话 + 本人配对会话），
 * 只返回用户可见的文本消息（不含私有 task_event / 内部事件 / 已撤回 / 中途权限卡）。
 * `snippet` 是服务端截取的纯文本命中片段，渲染层只做纯文本高亮。
 */
export const messagesSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(200),
  /** 返回条数上限（默认 20，最多 50）。 */
  limit: z.number().int().min(1).max(50).default(20),
});
export const messageSearchHitSchema = z.object({
  messageId: z.string(),
  conversationId: z.string(),
  conversationType: conversationTypeSchema,
  /** 所属对话展示名（direct = Bot 名，project = 项目名，bot_direct = A ⇄ B）；dm 可能为空，由渲染层解析。 */
  conversationTitle: z.string().nullable(),
  seq: z.number(),
  senderType: z.enum(['user', 'bot', 'system']),
  senderBotId: z.string().nullable(),
  senderName: z.string().nullable(),
  createdAt: z.number(),
  snippet: z.string(),
});
export type MessageSearchHit = z.infer<typeof messageSearchHitSchema>;
export const messagesSearchOutputSchema = z.object({
  hits: z.array(messageSearchHitSchema),
});
export type MessagesSearchOutput = z.infer<typeof messagesSearchOutputSchema>;

/**
 * 消息 reaction（AI 内容举报 §5.6）：只存本机 main.db，不进消息内容、不进
 * Bot 上下文、不参与团队同步。`scope` 隔离本机与团队会话 id（`local` 或
 * `team:<serverHash>`）；emoji 只接受固定集合（reportReactionEmojiSchema），
 * null = 取消。不校验消息是否存在（团队消息可能不在本机库）。
 */
export const messagesReactInputSchema = z.object({
  scope: z.string().regex(MESSAGE_REACTION_SCOPE_PATTERN),
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  /** 每条 (scope, messageId, clientId) 最多一个 emoji；幂等键之一。 */
  clientId: z.string().min(1),
  emoji: reportReactionEmojiSchema.nullable(),
});
export const messagesReactOutputSchema = z.object({
  reactions: z.array(reactionSummarySchema),
});
/** 一次取整个 conversation 的聚合（消息分页加载后不用逐条请求）。 */
export const messagesReactionsInputSchema = z.object({
  scope: z.string().regex(MESSAGE_REACTION_SCOPE_PATTERN),
  conversationId: z.string().min(1),
  clientId: z.string().min(1),
});
export const messagesReactionsOutputSchema = z.object({
  reactions: z.array(reactionSummarySchema),
});

// --- reports（AI 内容举报，todo/ai-content-reporting.md §5 / §6.5）-----------
/**
 * 点 👎 后渲染层把被举报消息交给 core。core 校验「是可举报的 Bot 消息」并
 * （local 来源）从本地 DB 重读正文构建 payload、入 `report_outbox` 队列异步
 * 上报——本方法不做网络等待。`rejected` 只表示「不是可举报的 Bot 消息」，
 * UI 静默。`snapshot` 仅团队来源（source.kind='team'）必填：团队消息不在本地
 * DB，core 无法重读；local 来源忽略该字段。payload 结构见 reportPayloadSchema。
 */
export const reportsSubmitInputSchema = z.object({
  /** 渲染层 clientIdentity.id（localStorage 稳定 id，幂等与限流的主体）。 */
  clientId: z.string().min(1).max(128),
  source: reportSourceSchema,
  messageId: z.string().min(1),
  conversationId: z.string().min(1),
  /** v1 只出 `desktop`；上限与 Worker 校验的 client.surface（32 字符）一致。 */
  surface: z.string().max(32).optional(),
  snapshot: reportTeamSnapshotSchema.optional(),
  /** Renderer-hidden rows omitted from local reply/context collection; the target remains reportable. */
  excludedMessageIds: z
    .array(z.string().min(1).max(128))
    .max(REPORT_EXCLUDED_MESSAGE_IDS_MAX)
    .optional(),
});
export const reportsSubmitOutputSchema = z.object({
  status: z.enum(['queued', 'duplicate', 'rejected']),
  /** rejected / duplicate 时的补充说明（诊断用，UI 不展示）。 */
  reason: z.string().optional(),
});
export type ReportsSubmitOutput = z.infer<typeof reportsSubmitOutputSchema>;

/**
 * 撤回尚未发出的举报（§6.5）：按 (clientId, messageId) 删 `report_outbox` 里
 * 仍可撤的行（pending / failed；failed 从未送达，一并清理）。`cancelled` =
 * 行已删除（去重唯一索引槽位随之释放，同内容窗口内可重新举报），无 reason；
 * `not_revocable` = 行已进入发送流程（sending/sent）或本 client 无记录——已
 * 发出的举报无法由客户端撤回，用户侧删除走隐私政策两通道。UI 全程静默。
 */
export const reportsCancelInputSchema = z.object({
  /** 渲染层 clientIdentity.id：只撤本 client 的行，不泄露他人举报存在性。 */
  clientId: z.string().min(1).max(128),
  messageId: z.string().min(1).max(128),
});
export const reportsCancelOutputSchema = z.object({
  status: z.enum(['cancelled', 'not_revocable']),
  /** 仅 not_revocable 时携带：行处于 sent/sending；none = 本 client 无行。 */
  reason: z.enum(['sent', 'sending', 'none']).optional(),
});
export type ReportsCancelOutput = z.infer<typeof reportsCancelOutputSchema>;

// --- attachments ----------------------------------------------------------

export const attachmentsUploadInputSchema = z.object({
  conversationId: z.string().min(1),
  fileName: z.string().min(1).max(255),
  mime: z.string().min(1).max(255),
  bytesBase64: z.string().min(1).max(40_000_000),
});
export const attachmentsUploadOutputSchema = z.object({ attachment: attachmentSchema });
export const attachmentsGetInputSchema = z.object({ id: z.string().min(1) });
export const attachmentsGetOutputSchema = z.object({
  attachment: attachmentSchema,
  dataBase64: z.string(),
});
/**
 * 批量查附件状态（输入框草稿水合 / 发送失败判因；不读字节）：pending = 仍可发送，
 * sent = 已随消息发出，missing = 不存在 / 不属于该对话 / 文件已被回收。
 */
export const attachmentsStatusInputSchema = z.object({
  conversationId: z.string().min(1),
  ids: z.array(z.string().min(1)).min(1).max(100),
});
export const attachmentsStatusOutputSchema = z.object({
  statuses: z.array(z.object({ id: z.string(), state: z.enum(['pending', 'sent', 'missing']) })),
});
/** 移除未发送的附件（输入框里已上传、尚未随消息发出的 chip）。 */
export const attachmentsDetachInputSchema = z.object({ id: z.string().min(1) });
export const attachmentsDetachOutputSchema = z.object({ ok: z.literal(true) });

// --- bot file artifacts ---------------------------------------------------
/**
 * 读取 Bot 刚写入的本地文件用于覆盖层预览。`conversationId` 把可读范围限定在
 * 该对话消息里出现过的文件（`hasArtifactPath`），避免渲染层拿这个 RPC 当
 * 任意路径读取器。
 */
export const filesPreviewInputSchema = z.object({
  conversationId: z.string().min(1),
  path: z.string().min(1),
});
export const filesPreviewOutputSchema = z.object({
  path: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  dataBase64: z.string(),
});

// --- 目录预览协议（kepcup-file，「完整 WebApp 档」） -----------------------------
// `files.previewSession` 是 app 方法（renderer → core）；`files.previewResource` 是平台
// 方法（主进程协议处理器 → core，PlatformRpcMethods）。schema 见 domain/file-preview.ts。

// --- web search（联网检索供应商，docs/design/21-web-search.md） ----------------

export const webSearchTestInputSchema = z.object({
  provider: webSearchProviderSchema,
  /**
   * 未保存时先用入参 key 测试（不落库）；缺省 = 用已存 Key 池里首个启用的 Key。
   * 与 `keyIndex` 互斥。
   */
  key: z.string().min(1).max(500).optional(),
  /**
   * 只测某一条已存 Key（`websearch.keys` 的 `keyPreviews` 下标，0-based）：
   * core 从密钥表解析该条 Key 作为本次探测值（明文不出 core）；停用的 Key
   * 也可显式测试。与 `key` 互斥。
   */
  keyIndex: z.number().int().min(0).optional(),
});
export const webSearchTestOutputSchema = z.object({
  ok: z.boolean(),
  /** 成功时的结果条数与耗时；失败时给可直接展示的错误说明。 */
  resultCount: z.number().int().min(0).optional(),
  elapsedMs: z.number().int().min(0).optional(),
  error: z.string().max(500).nullable(),
});
export const webSearchSetKeyInputSchema = z.object({
  provider: webSearchProviderSchema,
  key: z.string().min(1).max(500),
});
export const webSearchRemoveKeyInputSchema = z.object({ provider: webSearchProviderSchema });
/** 追加一个 Key（同一检索供应商的多个 Key 轮流使用）；setKey 仍是整体替换。 */
export const webSearchAddKeyInputSchema = webSearchSetKeyInputSchema;
/** 按下标删除一条已存 Key（其余条目重新编号，标注保留）。 */
export const webSearchRemoveKeyAtInputSchema = z.object({
  provider: webSearchProviderSchema,
  index: z.number().int().min(0),
});
/** 更新单个 Key 的标注：别名（空串清除，上限 100 字符）与启停。 */
export const webSearchSetKeyMetaInputSchema = z.object({
  provider: webSearchProviderSchema,
  index: z.number().int().min(0),
  alias: z.string().max(100).optional(),
  enabled: z.boolean().optional(),
});
export const webSearchKeysOutputSchema = z.object({
  providers: z.custom<WebSearchKeyState[]>((value) => Array.isArray(value)),
});

// --- runs -----------------------------------------------------------------

export const runIdInputSchema = z.object({ runId: z.string().min(1) });
export const runsCancelOutputSchema = z.object({ run: runSchema.nullable() });
export const runsRetryOutputSchema = z.object({ run: runSchema.nullable() });
/**
 * 「缺设置」卡片被用户关闭（未完成配置）：一次性通知 run 所属的 Bot（internal
 * event，触发对话轮给新的反馈）。notified=false = 无可通知（run 不存在、无
 * setup、main-model 缺失、非失败状态或已通知过）。
 */
export const runsSetupDismissedOutputSchema = z.object({ notified: z.boolean() });
/**
 * 用户关闭失败横幅（或由此收起的设置卡）：把该失败标成已读。run 行保留
 * （步骤、重试来源都还在），刷新后不再恢复横幅。run 不存在时 run 为 null。
 */
export const runsDismissFailureOutputSchema = z.object({ run: runSchema.nullable() });
/**
 * W3（D78）：`reviewed` = 用户已在「检查后重试」面板核实中断前的外部操作。
 * 中断任务有外部副作用台账行时不带它会得到 REVIEW_REQUIRED；其他调用方不传。
 */
export const runsRetryInputSchema = runIdInputSchema.extend({ reviewed: z.boolean().optional() });
export const runsStepsInputSchema = runIdInputSchema.extend({
  /**
   * false = 只返回时间线需要的非 request 步骤。request 步骤是模型完整请求载荷，
   * 体积大且 UI 时间线不渲染；历史脏数据里的巨型请求不应被搬进渲染层。
   */
  includeRequest: z.boolean().optional(),
});
export const runsStepsOutputSchema = z.object({ steps: z.array(runStepSchema) });
export const runsListInputSchema = z.object({
  conversationId: z.string().min(1),
  limit: z.number().int().min(1).max(100).default(20),
  /**
   * D75 审查 L3: every active run of the conversation instead (no limit) —
   * the status line must see all in-flight tasks, not only the latest runs.
   */
  active: z.boolean().optional(),
});
export const runsListOutputSchema = z.object({ runs: z.array(runSchema) });

// --- sandbox (P02) ----------------------------------------------------------

export const sandboxStatusInputSchema = z.object({
  /** Re-run the availability probe instead of returning the cached result. */
  probe: z.boolean().optional(),
});
export type SandboxStatusInput = z.infer<typeof sandboxStatusInputSchema>;
export const sandboxStatusOutputSchema = z.object({
  platform: z.string(),
  /**
   * Default backend kind (docs/dev/02-architecture.md "沙箱"): 'srt' on
   * macOS/Linux, 'wsl' on Windows (private WSL2 distro), 'none' when every
   * command would be refused.
   */
  backend: z.enum(['srt', 'wsl', 'lima', 'podman', 'none']),
  available: z.boolean(),
  /** Localized reason when unavailable. */
  reason: z.string().optional(),
  /** Localized repair hint (e.g. a sudo command to run). */
  fixHint: z.string().optional(),
  /**
   * P12 enhanced level (macOS: lima, Linux: podman, Windows: null — the WSL
   * distro serves as both levels). Null while unknown (probe pending).
   */
  enhanced: z
    .object({
      backend: z.enum(['lima', 'podman', 'wsl']),
      available: z.boolean(),
      reason: z.string().optional(),
      fixHint: z.string().optional(),
      /**
       * Structured unavailable state: 'cli_missing' = the CLI is not
       * installed; the others mean the backend is installed but its VM /
       * image is not ready. Lets the settings page stop labeling a missing
       * VM as "未安装".
       */
      state: z
        .enum(['cli_missing', 'instance_missing', 'instance_stopped', 'instance_unprovisioned'])
        .optional(),
    })
    .nullable()
    .optional(),
});
export type SandboxStatusOutput = z.infer<typeof sandboxStatusOutputSchema>;

/**
 * P12-B Windows 沙箱准备向导 (docs/dev/phases/P12-windows-and-enhanced-sandbox.md
 * 任务 7). `applicable` is false on non-Windows hosts (and only true elsewhere
 * through the e2e fixture seam) — the wizard then shows the platform's
 * enhanced-sandbox entry instead of the Windows flow. The phase enum mirrors
 * the core WslSetup state machine; `install`/`distro` are the structured
 * probe verdicts (wsl parse.ts), `reason`/`fixHint` its localized output.
 */
export const sandboxWslStatusOutputSchema = z.object({
  applicable: z.boolean(),
  phase: z.enum([
    'idle',
    'enabling',
    'awaiting_reboot',
    'importing',
    'configuring',
    'ready',
    'failed',
    'policy_disabled',
  ]),
  /** User skipped preparation — the per-command confirm mode keeps running. */
  skipped: z.boolean(),
  install: z.enum(['ok', 'policy_disabled', 'needs_enable', 'not_installed']),
  distro: z.enum(['absent', 'wsl1', 'registered']),
  reason: z.string().optional(),
  fixHint: z.string().optional(),
});
export type SandboxWslStatusOutput = z.infer<typeof sandboxWslStatusOutputSchema>;
export const sandboxWslSkipOutputSchema = z.object({ skipped: z.boolean() });
export type SandboxWslSkipOutput = z.infer<typeof sandboxWslSkipOutputSchema>;

/**
 * macOS 增强沙箱（Lima）准备向导：创建 / 启动 / 初始化虚拟机。非 macOS 返回
 * `applicable:false`，向导继续渲染只读的增强级状态。
 */
export const sandboxLimaStatusOutputSchema = z.object({
  applicable: z.boolean(),
  phase: z.enum(['idle', 'creating', 'starting', 'provisioning', 'ready', 'failed']),
  instance: z.enum(['missing', 'stopped', 'running']),
  /** 向导应展示的主操作（core 侧统一推导，UI 不嗅探 reason 文本）。 */
  action: z.enum(['create', 'start', 'provision', 'retry', 'wait', 'none']),
  reason: z.string().optional(),
  fixHint: z.string().optional(),
  /** 当前步骤的进度文本（创建/启动/初始化期间）。 */
  progress: z.string().optional(),
});
export type SandboxLimaStatusOutput = z.infer<typeof sandboxLimaStatusOutputSchema>;

// --- approvals (P03) --------------------------------------------------------

export const approvalsListInputSchema = z.object({
  conversationId: z.string().min(1).optional(),
});
export const approvalsListOutputSchema = z.object({ approvals: z.array(approvalSchema) });
export const approvalsDecideInputSchema = z.object({
  id: z.string().min(1),
  approve: z.boolean(),
  /**
   * Access approvals: 仅这一次 / 本对话内一直允许；`mcp_tool`（D73）卡片按
   * `payload.durations` 另可选 `bot`（对该 Bot 总是允许）。core 对不在可选范围内的值降为 `once`。
   */
  duration: approvalDurationSchema.optional(),
  /**
   * `butler_proposal` only (D70): indexes into payload.bots the user kept;
   * an empty selection with approve=true counts as a denial.
   */
  selection: z.array(z.number().int().nonnegative()).optional(),
  /**
   * W4：渲染端显示的审批内容的 `payloadHash`（approval 输出里的同名字段）。
   * 与服务端不符 → APPROVAL_STALE（可选：旧调用方不传）。
   */
  payloadHash: z.string().min(1).optional(),
  /** `butler_proposal` only (D80): kept routines as `"{botIndex}:{routineIndex}"`. */
  routineSelection: z.array(z.string().regex(/^\d+:\d+$/)).optional(),
  /**
   * `bot_handover` only (D88): item keys the user kept (`resp:to` / `resp:from` for the
   * responsibilities rewrite); keys outside the card are rejected. Nothing kept and no new
   * bot = a denial.
   */
  handoverSelection: z.array(z.string().min(1)).optional(),
  /**
   * `butler_proposal` with `proposalType: 'project'` only (D92 T1a WP4): the lead the user
   * picked on the card; must be one of the payload's `memberBotIds`.
   */
  leadBotId: z.string().min(1).optional(),
  /** D121：做决定的客户端（设备）；多端竞争失败方显示「已被 X 处理」。 */
  client: collabClientRefSchema.optional(),
});
export const approvalsDecideOutputSchema = z.object({ approval: approvalSchema });

// --- bot asset handover (D88) -----------------------------------------------------

export const handoversGetInputSchema = z.object({ approvalId: z.string().min(1) });
export const handoversGetOutputSchema = z.object({ handover: handoverViewSchema.nullable() });

// --- cross-bot delegation (D71) -------------------------------------------------

export const delegationIdInputSchema = z.object({ id: z.string().min(1) });
export const delegationGetOutputSchema = z.object({ delegation: delegationSchema.nullable() });

// --- tasks (D75 W3, design 30 §4.3 / §2.4.6) --------------------------------

export const taskIdInputSchema = z.object({ taskId: z.string().min(1) });
export const taskGetOutputSchema = z.object({ task: taskViewSchema.nullable() });
/**
 * W2 外部副作用台账：任务（沿续接链 continuedFromRunIds 回溯，含各 run 的
 * SubAgent 子 run）的 tool_effects 行，按创建时间排序（W3 检查后重试面板）。
 */
export const effectsListOutputSchema = z.object({ effects: z.array(toolEffectSchema) });
/** Non-terminal tasks of a conversation (status line seed on conversation open). */
export const tasksActiveInputSchema = z.object({ conversationId: z.string().min(1) });
/** 任务详情页的上下文用量（usage_ledger 按 run_id 聚合，见 taskRunUsageSchema）。 */
export const tasksUsageOutputSchema = z.object({ usage: taskRunUsageSchema.nullable() });
export const tasksActiveOutputSchema = z.object({ tasks: z.array(taskViewSchema) });
/** The user picked an option on a task question card: injected straight into the task. */
export const tasksAnswerInputSchema = z.object({
  messageId: z.string().min(1),
  /** 单选：点选的候选；多选 / 表单：卡片上显示的一行（core 以 `values` 为准重新生成）。 */
  answer: z.string().min(1).max(4000),
  /** D87 P4 L2：多选 = 选中的候选列表；表单 = 字段名 → 文本。单选不带。 */
  values: askUserValuesSchema.optional(),
});
/**
 * 对话提问卡（`conversation_question`，`ask_user` 的对话轮形态）：用户作答后
 * 卡片写回 `answer`，并落一条带 `questionAnswer` 标记的用户消息唤醒发问的 Bot。
 */
export const questionsAnswerInputSchema = z.object({
  messageId: z.string().min(1),
  /** 单选：点选的候选；多选 / 表单：卡片上显示的一行（core 以 `values` 为准重新生成）。 */
  answer: z.string().min(1).max(4000),
  /** 多选 = 选中的候选列表；表单 = 字段名 → 文本。单选不带。 */
  values: askUserValuesSchema.optional(),
});
/**
 * D115 任务直注：用户在任务详情页注入坞对非终态任务自由文本追加指令。语义与
 * 对话轮的 `inject_task` 完全一致（等问即回答 / 运行中 steer / 未启动入简报 /
 * 外部 Agent `queued`），见 docs/design/56 §1。
 */
export const tasksInjectInputSchema = z
  .object({
    taskId: z.string().min(1),
    /** 指令文本；纯附件注入（只发图片/文件）时可为空（attachments 不可为空）。 */
    text: z.string().max(TASK_INSTRUCTION_MAX_CHARS).default(''),
    /** 随注入直发的附件（attachments.upload 先行上传到任务所在会话）：core 校验归属后挂到注入条目。 */
    attachmentIds: z.array(z.string().min(1)).max(8).optional(),
  })
  .refine((input) => input.text.trim().length > 0 || (input.attachmentIds?.length ?? 0) > 0, {
    message: 'text 与 attachmentIds 至少一项非空',
  });
export const tasksInjectOutputSchema = z.object({
  delivery: z.enum(['delivered', 'queued']),
});
/**
 * D116 每 Bot 任务列表（Bot 详情「任务」tab）：该 Bot 拉起的全部任务（跨对话
 * 全集），created_at 倒序。见 docs/design/56 §2。
 */
export const TASKS_LIST_BY_BOT_PAGE_SIZE = 25;

export const tasksListByBotCursorSchema = z.object({
  createdAt: z.number().int().nonnegative(),
  taskId: z.string().min(1),
});
export type TasksListByBotCursor = z.infer<typeof tasksListByBotCursorSchema>;

export const tasksListByBotScopeSchema = z.enum(['all', 'active', 'done']);
export type TasksListByBotScope = z.infer<typeof tasksListByBotScopeSchema>;

export const tasksListByBotInputSchema = z.object({
  botId: z.string().min(1),
  limit: z.number().int().min(1).max(200).default(TASKS_LIST_BY_BOT_PAGE_SIZE),
  /** Keyset 游标：上一页最后一行；省略 / null = 第一页。 */
  cursor: tasksListByBotCursorSchema.nullable().default(null),
  /**
   * 任务状态范围（2027-01-02）：
   * - all（缺省，兼容旧客户端）= 全部任务；
   * - active = 只列进行中（submitted / running，供任务 tab 主列表全部加载）；
   * - done = 只列终态（completed / failed / cancelled / interrupted，供「已完成」二级页懒加载分页）。
   */
  scope: tasksListByBotScopeSchema.default('all'),
});
export const tasksListByBotOutputSchema = z.object({
  tasks: z.array(taskViewSchema),
  hasMore: z.boolean(),
  nextCursor: tasksListByBotCursorSchema.nullable(),
  /**
   * 该 Bot 已完成任务（终态）总数：轻量 COUNT，只在第一页（无游标）返回，
   * 翻页响应省略（客户端沿用首屏值），供「已完成」条目直接展示总数而不拉全量
   * 条目。团队端按成员会话可见性重算后返回；老版本 core 不返回（缺省 = 未知）。
   */
  doneCount: z.number().int().nonnegative().optional(),
});
/**
 * 左栏 Bot 条目的「进行中任务数」徽标：跨对话聚合每个 Bot 名下未结束的任务
 * （submitted / running，即 `tasks.active` 的活动口径）。只返回 id 归属、不返回
 * 视图——徽标只需要计数，渲染层再用 `task.updated` 增量维护（不为每条进度
 * 事件重拉全量）。团队端不暴露（成员方法策略 deny，本地桌面 UI 专用）。
 */
export const tasksActiveByBotInputSchema = z.void();
export const tasksActiveByBotOutputSchema = z.object({
  tasks: z.array(z.object({ taskId: z.string().min(1), botId: z.string().min(1) })),
});
/**
 * 项目组「任务」页：该项目会话及其成员子会话（看板卡片的 card 会话，D103）里
 * 拉起的**全部**任务（进行中 + 已结束），created_at 倒序、截断到 `limit`。
 * 成员归属由视图的 botId 决定（分组在渲染层做）；非项目会话返回空列表。
 */
export const tasksListByProjectInputSchema = z.object({
  projectId: z.string().min(1),
  limit: z.number().int().min(1).max(200).default(100),
});
export const tasksListByProjectOutputSchema = z.object({ tasks: z.array(taskViewSchema) });

// --- grants (P03) -----------------------------------------------------------

export const grantsListInputSchema = z.object({ conversationId: z.string().min(1) });
export const grantsListOutputSchema = z.object({ grants: z.array(grantSchema) });
export const grantIdInputSchema = z.object({ id: z.string().min(1) });

// --- command allowlist (P03) -------------------------------------------------

export const allowlistListOutputSchema = z.object({ entries: z.array(allowlistEntrySchema) });
export const allowlistAddInputSchema = z.object({
  pattern: z
    .string()
    .min(1)
    .max(200)
    .regex(/^\S.*\S$|^\S$/, '条目不能有首尾空白'),
});
export const allowlistUpdateInputSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean(),
});

// --- per-conversation permission level ---------------------------------------

export const permissionModeGetInputSchema = z.object({
  conversationId: z.string().min(1),
});
export const permissionModeSetInputSchema = z.object({
  conversationId: z.string().min(1),
  mode: permissionModeSchema,
  /** Only for `auto` / `bypass`: hours until auto-off; null / omitted = manual off. */
  hours: z.number().int().min(1).max(168).nullable().optional(),
  /** `auto` / `bypass` require the explicit risk check in the enable dialog. */
  acknowledgeRisk: z.literal(true).optional(),
});
export const permissionModeOutputSchema = permissionModeStateSchema;

// --- workdirs (P04) ---------------------------------------------------------

export const workdirsListOutputSchema = z.object({ workdirs: z.array(workdirSchema) });
export const workdirsGetInputSchema = z.object({ id: z.string().min(1) });
export const workdirsGetOutputSchema = z.object({ workdir: workdirSchema.nullable() });
export const workdirsBindingsInputSchema = z.object({
  conversationId: z.string().min(1),
});
export const workdirsBindingsOutputSchema = z.object({
  bindings: z.array(conversationWorkdirBindingSchema),
});
export const workdirsSelectInputSchema = z.object({
  conversationId: z.string().min(1),
  /** realpath of the picked directory; core re-realpaths and validates. */
  path: z.string().min(1),
  /**
   * Default true (legacy single-workdir semantics: bind / switch the primary).
   * false binds the directory as an additional workdir (or promotes it to
   * primary when the conversation has no bound workdir yet).
   */
  asPrimary: z.boolean().optional(),
});
export const workdirsSelectOutputSchema = z.object({
  workdir: workdirSchema,
  bindings: z.array(conversationWorkdirBindingSchema),
});
export const workdirsUnbindInputSchema = z.object({
  conversationId: z.string().min(1),
  /** Omitted = clear every binding (legacy unbind); set = remove just this one. */
  workdirId: z.string().min(1).optional(),
});
export const workdirsUpdateInputSchema = z.object({
  id: z.string().min(1),
  // 名称不可改：工作目录名固定为所选文件夹的名字（bind 时取 basename）。
  protectRules: workdirProtectRulesSchema.optional(),
  allowedPorts: z
    .array(z.tuple([z.number().int().min(1).max(65535), z.number().int().min(1).max(65535)]))
    .nullable()
    .optional(),
});
export const workdirsRemoveInputSchema = z.object({ id: z.string().min(1) });
export const workdirsDiffInputSchema = z.object({ runId: z.string().min(1) });
export const workdirsDiffOutputSchema = z.object({
  change: runChangeSchema.nullable(),
  /** Unified diff (before → after); empty when nothing changed or reverted. */
  diffText: z.string(),
});
export const workdirsRevertInputSchema = z.object({
  runId: z.string().min(1),
  /** Confirmed after a previous call reported conflicts. */
  force: z.boolean().optional(),
});
export const workdirsRevertOutputSchema = z.object({
  ok: z.boolean(),
  /** Files changed after the after-snapshot; revert refused while non-empty and force is not set. */
  conflicts: z.array(z.string()),
  reverted: z.array(z.string()),
});
export const workdirsRevokeLeaseInputSchema = z.object({ conversationId: z.string().min(1) });
export const workdirsRevokeLeaseOutputSchema = z.object({ revoked: z.boolean() });

// --- read-only git workspace view (Bot detail Git tab) -----------------------

export const gitStatusInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitStatusOutputSchema = gitStatusResultSchema;
export const gitDiffInputSchema = z.object({
  conversationId: z.string().min(1),
  /** Path relative to the bound workdir root, `/` separators. */
  path: z.string().min(1).max(4096),
  staged: z.boolean(),
  /** Previous path of a staged rename/copy, so git can render the rename. */
  originalPath: z.string().min(1).max(4096).nullable().optional(),
});
export const gitDiffOutputSchema = gitDiffResultSchema;

// --- git history (read-only) + local write operations (Bot detail Git tab) ----

export const gitLogInputSchema = z.object({
  conversationId: z.string().min(1),
  limit: z.number().int().min(1).max(GIT_LOG_MAX_LIMIT).default(GIT_LOG_DEFAULT_LIMIT),
  skip: z.number().int().min(0).max(GIT_LOG_MAX_SKIP).default(0),
  /** `auto` = HEAD + upstream; `all` = every local/remote/tag ref. */
  filter: gitLogFilterSchema.default('auto'),
});
export const gitLogOutputSchema = gitLogResultSchema;
export const gitCommitFilesInputSchema = z.object({
  conversationId: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{4,64}$/i),
  parent: z
    .string()
    .regex(/^[0-9a-f]{4,64}$/i)
    .nullable()
    .optional(),
});
export const gitCommitFilesOutputSchema = gitCommitFilesResultSchema;
export const gitCommitDiffInputSchema = z.object({
  conversationId: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{4,64}$/i),
  parent: z
    .string()
    .regex(/^[0-9a-f]{4,64}$/i)
    .nullable()
    .optional(),
  path: z.string().min(1).max(4096),
  originalPath: z.string().min(1).max(4096).nullable().optional(),
});
export const gitCommitDiffOutputSchema = gitDiffResultSchema;

const gitMutationPathsSchema = z
  .array(z.string().min(1).max(4096))
  .min(1)
  .max(GIT_MUTATION_MAX_PATHS);
export const gitStageInputSchema = z.object({
  conversationId: z.string().min(1),
  paths: gitMutationPathsSchema,
});
export const gitUnstageFileSchema = z.object({
  path: z.string().min(1).max(4096),
  /** Staged rename/copy source path; unstage must reset both sides of the rename. */
  originalPath: z.string().min(1).max(4096).nullable().optional(),
});
export const gitUnstageInputSchema = z.object({
  conversationId: z.string().min(1),
  files: z.array(gitUnstageFileSchema).min(1).max(GIT_MUTATION_MAX_PATHS),
});
export const gitDiscardInputSchema = z.object({
  conversationId: z.string().min(1),
  /** Tracked working-tree paths only; untracked removal is intentionally unsupported. */
  paths: gitMutationPathsSchema,
});
export const gitCommitInputSchema = z.object({
  conversationId: z.string().min(1),
  message: z.string().max(GIT_COMMIT_MESSAGE_MAX_CHARS),
  /** Stage all working-tree changes in the workdir subtree before committing. */
  stageAll: z.boolean().default(false),
  /** Amend the last commit (`--amend`); an empty message reuses the previous one. */
  amend: z.boolean().default(false),
  /** Add a Signed-off-by trailer (`--signoff`). */
  signoff: z.boolean().default(false),
});
export const gitStageOutputSchema = gitMutationResultSchema;
export const gitUnstageOutputSchema = gitMutationResultSchema;
export const gitDiscardOutputSchema = gitMutationResultSchema;
export const gitCommitOutputSchema = gitCommitResultSchema;

// --- git branches / tags / remotes / stashes / network ----------------------

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Ref token (branch / tag / remote ref / sha) accepted by git commands. */
export function isSafeGitRefName(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false;
  if (
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock')
  ) {
    return false;
  }
  if (value.includes('..') || value.includes('//') || value.includes('@{')) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
    if ('~^:?*[\\'.includes(value[index]!)) return false;
  }
  return true;
}

const gitRefNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(isSafeGitRefName, 'Invalid git ref name');

const gitRemoteNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Invalid remote name');

const gitRemoteUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => !hasControlChar(value) && !value.startsWith('-'), 'Invalid remote URL');

const gitStashMessageSchema = z.string().max(500);

// Local-only read RPCs (shared read surface, conversation-scoped like git.log).
export const gitBranchesInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitBranchesOutputSchema = gitBranchesResultSchema;
export const gitTagsInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitTagsOutputSchema = gitTagsResultSchema;
export const gitRemotesInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitRemotesOutputSchema = gitRemotesResultSchema;
export const gitStashesInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitStashesOutputSchema = gitStashesResultSchema;

// Local desktop-only mutations and network operations.
export const gitCheckoutInputSchema = z.object({
  conversationId: z.string().min(1),
  /** Existing branch / remote branch / tag / commit, or the new branch name when `create` is true. */
  ref: gitRefNameSchema,
  /** Create a new branch named `ref` and check it out. */
  create: z.boolean().default(false),
  /** Optional start point when creating a branch (defaults to HEAD). */
  startPoint: gitRefNameSchema.nullable().optional(),
});
export const gitCheckoutOutputSchema = gitMutationResultSchema;
export const gitPullInputSchema = z.object({
  conversationId: z.string().min(1),
  /** Rebase local commits on top of the upstream (`pull --rebase`). */
  rebase: z.boolean().default(false),
  /** Explicit remote/branch for "Pull from..." (`git pull <remote> <branch>`). */
  remote: gitRemoteNameSchema.optional(),
  branch: gitRefNameSchema.optional(),
});
export const gitPullOutputSchema = gitMutationResultSchema;
export const gitPushInputSchema = z.object({
  conversationId: z.string().min(1),
  remote: gitRefNameSchema.optional(),
  branch: gitRefNameSchema.optional(),
  setUpstream: z.boolean().default(false),
  /** Uses `--force-with-lease` (never a bare `--force`). */
  force: z.boolean().default(false),
});
export const gitPushOutputSchema = gitMutationResultSchema;
export const gitFetchInputSchema = z.object({
  conversationId: z.string().min(1),
  remote: gitRefNameSchema.optional(),
  /** `git fetch --prune` */
  prune: z.boolean().default(false),
  /** `git fetch --all` (Fetch From All Remotes) */
  all: z.boolean().default(false),
});
export const gitFetchOutputSchema = gitMutationResultSchema;
export const gitBranchCreateInputSchema = z.object({
  conversationId: z.string().min(1),
  name: gitRefNameSchema,
  checkout: z.boolean().default(false),
  startPoint: gitRefNameSchema.nullable().optional(),
});
export const gitBranchCreateOutputSchema = gitMutationResultSchema;
export const gitBranchDeleteInputSchema = z.object({
  conversationId: z.string().min(1),
  name: gitRefNameSchema,
  force: z.boolean().default(false),
});
export const gitBranchDeleteOutputSchema = gitMutationResultSchema;
export const gitBranchRenameInputSchema = z.object({
  conversationId: z.string().min(1),
  oldName: gitRefNameSchema,
  newName: gitRefNameSchema,
});
export const gitBranchRenameOutputSchema = gitMutationResultSchema;
export const gitUndoCommitInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitUndoCommitOutputSchema = gitMutationResultSchema;
export const gitRemoteAddInputSchema = z.object({
  conversationId: z.string().min(1),
  name: gitRemoteNameSchema,
  url: gitRemoteUrlSchema,
});
export const gitRemoteAddOutputSchema = gitMutationResultSchema;
export const gitRemoteSetUrlInputSchema = z.object({
  conversationId: z.string().min(1),
  name: gitRemoteNameSchema,
  url: gitRemoteUrlSchema,
});
export const gitRemoteSetUrlOutputSchema = gitMutationResultSchema;
export const gitRemoteRemoveInputSchema = z.object({
  conversationId: z.string().min(1),
  name: gitRemoteNameSchema,
});
export const gitRemoteRemoveOutputSchema = gitMutationResultSchema;
export const gitStashPushInputSchema = z.object({
  conversationId: z.string().min(1),
  message: gitStashMessageSchema.optional(),
  includeUntracked: z.boolean().default(false),
  /** Only stash staged (index) changes (`git stash push --staged`). */
  staged: z.boolean().default(false),
});
export const gitStashPushOutputSchema = gitStashPushResultSchema;
export const gitStashDropAllInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitStashDropAllOutputSchema = gitMutationResultSchema;
export const gitStashApplyInputSchema = z.object({
  conversationId: z.string().min(1),
  index: z.number().int().min(0).max(999),
  pop: z.boolean().default(false),
});
export const gitStashApplyOutputSchema = gitMutationResultSchema;
export const gitStashDropInputSchema = z.object({
  conversationId: z.string().min(1),
  index: z.number().int().min(0).max(999),
});
export const gitStashDropOutputSchema = gitMutationResultSchema;
export const gitTagCreateInputSchema = z.object({
  conversationId: z.string().min(1),
  name: gitRefNameSchema,
  message: gitStashMessageSchema.optional(),
  target: gitRefNameSchema.nullable().optional(),
});
export const gitTagCreateOutputSchema = gitMutationResultSchema;
export const gitTagDeleteInputSchema = z.object({
  conversationId: z.string().min(1),
  name: gitRefNameSchema,
});
export const gitTagDeleteOutputSchema = gitMutationResultSchema;
export const gitPushTagsInputSchema = z.object({
  conversationId: z.string().min(1),
  remote: gitRefNameSchema.optional(),
});
export const gitPushTagsOutputSchema = gitMutationResultSchema;
export const gitMergeInputSchema = z.object({
  conversationId: z.string().min(1),
  ref: gitRefNameSchema,
});
export const gitMergeOutputSchema = gitMutationResultSchema;
export const gitRebaseInputSchema = z.object({
  conversationId: z.string().min(1),
  ref: gitRefNameSchema,
});
export const gitRebaseOutputSchema = gitMutationResultSchema;
export const gitRebaseAbortInputSchema = z.object({ conversationId: z.string().min(1) });
export const gitRebaseAbortOutputSchema = gitMutationResultSchema;
export const gitBranchDeleteRemoteInputSchema = z.object({
  conversationId: z.string().min(1),
  remote: gitRemoteNameSchema,
  branch: gitRefNameSchema,
});
export const gitBranchDeleteRemoteOutputSchema = gitMutationResultSchema;
export const gitTagDeleteRemoteInputSchema = z.object({
  conversationId: z.string().min(1),
  remote: gitRemoteNameSchema,
  name: gitRefNameSchema,
});
export const gitTagDeleteRemoteOutputSchema = gitMutationResultSchema;
export const gitTagListRemoteInputSchema = z.object({
  conversationId: z.string().min(1),
  remote: gitRemoteNameSchema,
});
export const gitTagListRemoteOutputSchema = gitRemoteTagsResultSchema;
export const gitWorktreeCreateInputSchema = z.object({
  conversationId: z.string().min(1),
  path: z.string().min(1).max(4096),
  /** New branch to create and check out in the worktree; omitted = detached worktree. */
  branch: gitRefNameSchema.optional(),
  /** Commit-ish the worktree starts at (defaults to HEAD). */
  commitish: gitRefNameSchema.optional(),
});
export const gitWorktreeCreateOutputSchema = gitMutationResultSchema;

// --- environment (P06) -------------------------------------------------------

export const environmentListOutputSchema = z.object({
  installs: z.array(envInstallSchema),
  /** Live detection of kind='system' items on this machine (macOS/Linux git). */
  system: z.array(envSystemStatusSchema),
  /** 可选运行时（node / python / uv）的解析状态；旧数据缺字段按空数组。 */
  runtimes: z.array(envRuntimeStatusSchema).default([]),
});
export const environmentInstallIdInputSchema = z.object({ id: z.string().min(1) });
export const environmentReinstallOutputSchema = z.object({ install: envInstallSchema.nullable() });

// --- external agents (D72, docs/design/28-external-agents-acp.md §2.2) ------

/** 生效目录（按发行门禁过滤后的原始条目）。 */
export const agentsCatalogOutputSchema = z.object({ entries: z.array(agentCatalogEntrySchema) });

// --- memory & user profile (P07) ---------------------------------------------

export const memoryListInputSchema = z.object({ botId: z.string().min(1) });
export const memoryListOutputSchema = z.object({ items: z.array(memoryItemSchema) });
export const memoryUpdateInputSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  content: z.string().min(1).max(10_000).optional(),
});
export const memoryRetractInputSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
});

export const profileListOutputSchema = z.object({ items: z.array(profileItemSchema) });
export const profileUpdateInputSchema = z.object({
  id: z.string().min(1),
  content: z.string().min(1).max(10_000).optional(),
  category: profileItemSchema.shape.category.optional(),
});
export const profileRetractInputSchema = z.object({ id: z.string().min(1) });
export const profileCardOutputSchema = z.object({ card: profileCardSchema });

// --- usage (P07) ------------------------------------------------------

export const usageSummaryInputSchema = z.object({
  /** Local-day window ending today; default 7. */
  days: z.number().int().min(1).max(90).optional(),
});

// --- embedding (P07) -----------------------------------------------------------

export const embeddingStatusOutputSchema = embeddingStatusSchema;
/** provider 来源使用「向量模型」section 的配置（capabilityModels.embedding）。 */
export const embeddingConfigureInputSchema = z.object({
  source: z.enum(['local', 'provider']),
});

// --- skills (P08) -------------------------------------------------------------

export const skillsListInputSchema = z.object({ botId: z.string().min(1) });
export const skillsListOutputSchema = z.object({ skills: z.array(skillEntrySchema) });
/**
 * Import request. `status='candidates'` means the repository contains several
 * skills and the caller must re-send with one of the listed subdirectories;
 * `status='submitted'` means the approval card is up (scan results included).
 */
export const skillsImportInputSchema = z.object({
  botId: z.string().min(1),
  /** Conversation receiving the approval card; default = the bot's direct chat. */
  conversationId: z.string().min(1).optional(),
  sourceUrl: z.string().min(1).max(2000),
  ref: z.string().max(200).optional(),
  subdirectory: z.string().max(500).optional(),
});
export const skillsImportOutputSchema = z.union([
  z.object({ status: z.literal('submitted'), approvalId: z.string() }),
  z.object({ status: z.literal('candidates'), candidates: z.array(skillCandidateSchema) }),
]);
export type SkillsImportOutput = z.infer<typeof skillsImportOutputSchema>;
export const skillsSetNameInputSchema = z.object({
  botId: z.string().min(1),
  name: z.string().min(1),
});
// --- 本机技能（~/.agents/skills 等静态扫描；扩展中心「本机技能」页） -----------
export const localSkillsListInputSchema = z.object({
  /** 强制重新扫描三个来源根；缺省按缓存窗口读表。 */
  scan: z.boolean().optional(),
});
export const localSkillsListOutputSchema = localSkillsListSchema;
export const localSkillNameInputSchema = z.object({ name: z.string().min(1).max(200) });
export const localSkillSetEnabledInputSchema = z.object({
  name: z.string().min(1).max(200),
  enabled: z.boolean(),
});
export const localSkillSetBotsInputSchema = z.object({
  name: z.string().min(1).max(200),
  botIds: z.array(z.string().min(1)).max(200),
});

export const skillNameInputSchema = z.object({
  botId: z.string().min(1),
  name: z.string().min(1),
});
export const skillsHistoryOutputSchema = z.object({ history: z.array(skillHistoryEntrySchema) });
export const skillsRollbackInputSchema = z.object({
  botId: z.string().min(1),
  name: z.string().min(1),
  commitOid: z.string().min(1),
});
export const skillsReadOutputSchema = z.object({
  name: z.string(),
  /** SKILL.md content (raw markdown including frontmatter). */
  content: z.string(),
  /** Absolute directory of the skill on this machine. */
  dirPath: z.string(),
});

/** 用户确认「技能目录已被删除」后清理其 DB 记录（见 skills.missing 事件）。 */
export const skillsPurgeMissingInputSchema = z.object({ name: z.string().min(1) });
export const skillsPurgeMissingOutputSchema = z.object({
  /** 清掉的库版本数（0 = 目录其实还在，什么都没删）。 */
  purged: z.number().int().nonnegative(),
});

// --- wiki (P09; owner-generalized in D92 T1b WP9 — breaking, no compat) --------

export const wikiOwnerInputSchema = z.object({ owner: wikiOwnerSchema });
export type WikiOwnerInput = z.infer<typeof wikiOwnerInputSchema>;
export const wikiTreeOutputSchema = z.object({ pages: z.array(wikiPageSchema) });
export type WikiTreeOutput = z.infer<typeof wikiTreeOutputSchema>;
/** Paths are wiki-root relative; `index.md` plus everything under `pages/`. */
export const wikiPageInputSchema = z.object({
  owner: wikiOwnerSchema,
  path: z.string().min(1).max(500),
});
export const wikiPageOutputSchema = z.object({
  path: z.string(),
  title: z.string(),
  content: z.string(),
});
export type WikiPageOutput = z.infer<typeof wikiPageOutputSchema>;
export const wikiSearchInputSchema = z.object({
  owner: wikiOwnerSchema,
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(50).optional(),
});
export const wikiSearchOutputSchema = z.object({ hits: z.array(wikiSearchHitSchema) });
export type WikiSearchOutput = z.infer<typeof wikiSearchOutputSchema>;
export const wikiHistoryOutputSchema = z.object({ history: z.array(wikiHistoryEntrySchema) });
export type WikiHistoryOutput = z.infer<typeof wikiHistoryOutputSchema>;
/** 某一次提交的 Wiki 快照（只读）：页面列表 / 单页全文按 commitOid 从 git 对象读。 */
export const wikiCommitInputSchema = z.object({
  owner: wikiOwnerSchema,
  commitOid: z.string().min(1),
});
export type WikiCommitInput = z.infer<typeof wikiCommitInputSchema>;
export const wikiCommitTreeOutputSchema = z.object({ pages: z.array(wikiPageSchema) });
export type WikiCommitTreeOutput = z.infer<typeof wikiCommitTreeOutputSchema>;
export const wikiCommitPageInputSchema = z.object({
  owner: wikiOwnerSchema,
  commitOid: z.string().min(1),
  path: z.string().min(1).max(500),
});
export type WikiCommitPageInput = z.infer<typeof wikiCommitPageInputSchema>;
export const wikiCommitPageOutputSchema = wikiPageOutputSchema;
export type WikiCommitPageOutput = z.infer<typeof wikiCommitPageOutputSchema>;
export const wikiRollbackInputSchema = z.object({
  owner: wikiOwnerSchema,
  commitOid: z.string().min(1),
});
export const wikiRollbackOutputSchema = z.object({ ok: z.literal(true) });
/** Same input shape as wiki.page: `{ owner, path }`, path strictly under pages/.
 * Standalone schema (not an alias): the two methods' contracts must evolve
 * independently. */
export const wikiDeletePageInputSchema = z.object({
  owner: wikiOwnerSchema,
  path: z.string().min(1).max(500),
});
export const wikiDeletePageOutputSchema = z.object({ ok: z.literal(true) });

// --- wiki sources (D92 T1b WP10; project wikis only — bot wikis have no ledger) ---

/** The submitter of one source: the user, or a bot with its current name. */
export const wikiSourceCreatorViewSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user') }),
  z.object({ kind: z.literal('bot'), id: z.string().min(1), name: z.string().nullable() }),
]);
export type WikiSourceCreatorView = z.infer<typeof wikiSourceCreatorViewSchema>;
/** `name` is the bot's current name; null when deleted (the UI shows the id). */
export const wikiSourceViewSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  bytes: z.number().int().nonnegative(),
  kind: z.enum(['text', 'html']),
  createdBy: wikiSourceCreatorViewSchema,
  sources: z.array(
    z.object({
      type: z.enum(['attachment', 'file', 'url', 'text']),
      ref: z.string(),
      at: z.number(),
    }),
  ),
  createdAt: z.number(),
});
export type WikiSourceView = z.infer<typeof wikiSourceViewSchema>;
export const wikiSourcesOutputSchema = z.object({ sources: z.array(wikiSourceViewSchema) });
export type WikiSourcesOutput = z.infer<typeof wikiSourcesOutputSchema>;
/** `ref` is the URL, or the pasted body (≤ WIKI_TEXT_SOURCE_MAX_CHARS). */
export const wikiAddSourceInputSchema = z.object({
  owner: wikiOwnerSchema,
  sourceType: z.enum(['url', 'text']),
  ref: z.string(),
  note: z.string().max(2000).optional(),
});
export const wikiAddSourceOutputSchema = z.object({ ok: z.literal(true) });
export const wikiDeleteSourceInputSchema = z.object({
  owner: wikiOwnerSchema,
  sourceId: z.string().min(1),
});
export const wikiDeleteSourceOutputSchema = z.object({ ok: z.literal(true) });

// --- schedules (P10) -------------------------------------------------------------

/** Omitted conversationId = every schedule (settings-page overview). */
export const schedulesListInputSchema = z.object({
  conversationId: z.string().min(1).optional(),
});
export const schedulesListOutputSchema = z.object({ schedules: z.array(scheduleEntrySchema) });
export const schedulesCancelInputSchema = z.object({ id: z.string().min(1) });
export const schedulesCancelOutputSchema = z.object({ ok: z.literal(true) });
/** Offer-card actions (D80): the card message id. */
export const schedulesOfferInputSchema = z.object({ messageId: z.string().min(1) });
export const schedulesAcceptOfferOutputSchema = z.object({ schedule: scheduleSchema });
export const schedulesDeclineOfferOutputSchema = z.object({ ok: z.literal(true) });

// --- workbench (D90, docs/design/39-workbench.md §4.6) -------------------------------

/**
 * `when` of todos.create / todos.update: `'now'` = dispatch immediately; an ISO 8601
 * instant = one-off; anything else is parsed as cron (same semantics as `createFromWhen`).
 * `null` = clear the schedule; omitted = unchanged (on create: not scheduled).
 */
const todoWhenSchema = z.string().min(1).nullable();
const todoTitleSchema = z.string().min(1).max(TODO_TITLE_MAX_CHARS);
const todoNotesSchema = z.string().max(TODO_NOTES_MAX_CHARS);

export const todosListInputSchema = z.object({
  statuses: z.array(todoStatusSchema).optional(),
  query: z.string().optional(),
  /** Include done / cancelled todos closed longer ago than TODO_CLOSED_VISIBLE_MS. */
  includeClosed: z.boolean().optional(),
});
export const todosListOutputSchema = z.object({ todos: z.array(todoEntrySchema) });
export const todosIdInputSchema = z.object({ id: z.string().min(1) });
export const todosGetOutputSchema = z.object({
  todo: todoEntrySchema,
  runs: z.array(todoRunSchema),
});
export const todosCreateInputSchema = z.object({
  title: todoTitleSchema,
  notes: todoNotesSchema.optional(),
  assignee: todoAssigneeSchema.nullable().optional(),
  when: todoWhenSchema.optional(),
  /** The memo this todo is converted from. */
  memoId: z.string().min(1).optional(),
});
export const todosUpdateInputSchema = z.object({
  id: z.string().min(1),
  title: todoTitleSchema.optional(),
  notes: todoNotesSchema.optional(),
  /** null = clear the assignee (also clears the schedule; back to draft). */
  assignee: todoAssigneeSchema.nullable().optional(),
  when: todoWhenSchema.optional(),
});
/** `warnings`: pre-dispatch hints rendered in place ("该 Bot 未配置模型" / "项目组已只读"). */
export const todosWriteOutputSchema = z.object({
  todo: todoEntrySchema,
  warnings: z.array(z.string()),
  /**
   * `todos.update`：标题 / 说明变了，且事项有在途的派发，已排队「事项更新」通知
   * （短时间内的连续修改合成一条，稍后发出；暂时没有可通知的对象时会重试）。界面据此提示「将通知执行者」。
   */
  notified: z.boolean().optional(),
});
export const todosTransitionOutputSchema = z.object({ todo: todoEntrySchema });
/**
 * Drag a workbench todo inside its lane or into another lane. `assignee` is
 * only sent (and only accepted) when the drop lands in a different lane; an
 * in-progress / delivered todo rejects a reassign.
 */
export const todosMoveInputSchema = z.object({
  id: z.string().min(1),
  /** Anchor in the target lane (place before it); null = end. */
  beforeId: z.string().min(1).nullable(),
  /** Send only when the drop changes the lane; omit to keep the assignee. */
  assignee: todoAssigneeSchema.nullable().optional(),
});
export const todosMoveOutputSchema = z.object({ todo: todoEntrySchema });

// --- project board (D103, docs/design/50-project-board.md §10) -------------------
// `board.cards.reject` is P1 backlog and is intentionally absent.

const boardIdSchema = z.string().min(1);

export const boardGetInputSchema = z.object({
  projectId: boardIdSchema,
  /** Localized default column titles. Omitted or empty → no seeding. */
  seedTitles: z.array(z.string()).optional(),
});
export const boardGetOutputSchema = z.object({
  columns: z.array(boardColumnSchema),
  cards: z.array(boardCardSchema),
});

export const boardSummaryInputSchema = z.object({ projectId: boardIdSchema });
export const boardSummaryOutputSchema = boardSummarySchema;

export const boardColumnsCreateInputSchema = z.object({
  projectId: boardIdSchema,
  title: z.string(),
  /** Insert before this column. Null or omitted = append. */
  beforeColumnId: boardIdSchema.nullable().optional(),
});
export const boardColumnOutputSchema = z.object({ column: boardColumnSchema });

export const boardColumnsUpdateInputSchema = z.object({
  columnId: boardIdSchema,
  title: z.string(),
});

export const boardColumnsMoveInputSchema = z.object({
  columnId: boardIdSchema,
  /** Null = move to the end. */
  beforeColumnId: boardIdSchema.nullable(),
});
export const boardColumnsOutputSchema = z.object({ columns: z.array(boardColumnSchema) });

export const boardColumnsDeleteInputSchema = z.object({
  columnId: boardIdSchema,
  /** Required when the column still has cards. */
  deleteCards: z.boolean().optional(),
});
export const boardEmptyOutputSchema = z.object({});

export const boardCardsCreateInputSchema = z.object({
  projectId: boardIdSchema,
  columnId: boardIdSchema,
  text: z.string(),
  /**
   * Insert before this card. Omitted = top of the column (the create default).
   * Null = append.
   */
  beforeCardId: boardIdSchema.nullable().optional(),
});
export const boardCardOutputSchema = z.object({ card: boardCardSchema });

export const boardCardIdInputSchema = z.object({ cardId: boardIdSchema });

export const boardCardsUpdateInputSchema = z.object({
  cardId: boardIdSchema,
  text: z.string(),
});

export const boardCardsMoveInputSchema = z.object({
  cardId: boardIdSchema,
  columnId: boardIdSchema,
  /** Null = end of the target column. */
  beforeCardId: boardIdSchema.nullable(),
});
export const boardCardsMoveOutputSchema = z.object({
  card: boardCardSchema,
  renumbered: z.array(boardCardSchema).optional(),
});

export const boardCardsAssignInputSchema = z.object({
  cardId: boardIdSchema,
  /** Null clears the assignee. */
  botId: boardIdSchema.nullable(),
});
export const boardCardWarningsOutputSchema = z.object({
  card: boardCardSchema,
  warnings: z.array(z.string()),
});

export const boardCardsScheduleInputSchema = z.object({
  cardId: boardIdSchema,
  /** 'now' | ISO 8601 | cron | null (clear). */
  when: z.string().min(1).nullable(),
});

export const boardCardsConversationOutputSchema = z.object({
  conversationId: z.string(),
});

export const memosListInputSchema = z.object({
  query: z.string().optional(),
  /** true = 最近删除 (soft-deleted memos); default = live memos. */
  trashed: z.boolean().optional(),
});
export const memosListOutputSchema = z.object({
  memos: z.array(memoSchema),
  /** Live memo groups (creation order). Empty for the trashed listing. */
  groups: z.array(memoGroupSchema),
});
export const memosIdInputSchema = z.object({ id: z.string().min(1) });
export const memosCreateInputSchema = z.object({
  body: z.string().min(1).max(MEMO_BODY_MAX_CHARS),
  /**
   * Target group (工作台备忘当前 tab 的分组); absent = 未分组伪分组（group_id 为 null）。
   * The group must exist, otherwise the create is rejected (NOT_FOUND).
   */
  groupId: z.string().min(1).optional(),
});
export const memosUpdateInputSchema = z.object({
  id: z.string().min(1),
  body: z.string().min(1).max(MEMO_BODY_MAX_CHARS).optional(),
  pinned: z.boolean().optional(),
});
export const memosMemoOutputSchema = z.object({ memo: memoSchema });

// --- 备忘分组与拖拽排序（D90 §5.4） ----------------------------------------------
export const memosGroupsCreateInputSchema = z.object({
  title: z.string().trim().min(1).max(MEMO_GROUP_TITLE_MAX_CHARS),
});
export const memosGroupOutputSchema = z.object({ group: memoGroupSchema });
export const memosGroupsRenameInputSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1).max(MEMO_GROUP_TITLE_MAX_CHARS),
});
export const memosGroupsDeleteInputSchema = memosIdInputSchema;
/** Drag-reorder groups: `beforeId` null = end (未分组伪分组不参与，恒在最前). */
export const memosGroupsMoveInputSchema = z.object({
  id: z.string().min(1),
  beforeId: z.string().min(1).nullable(),
});
export const memosMoveInputSchema = z.object({
  id: z.string().min(1),
  /** Target group; null = 未分组. */
  groupId: z.string().min(1).nullable(),
  /** Anchor in the target group (place before it); null = end. */
  beforeId: z.string().min(1).nullable(),
});
export const memosMoveOutputSchema = z.object({ memo: memoSchema });

// --- 工作台待办清单（工作台左侧「待办」tab；独立于事项 todos） -----------------------
export const checklistListInputSchema = z.object({
  /** all（默认）= 未完成 + 已完成；open = 只看未完成；done = 只看已完成。 */
  status: z.enum(['all', 'open', 'done']).optional(),
  /** 标题 / 说明里的关键词（不区分大小写的 LIKE）；上限与全局消息搜索一致。 */
  query: z.string().max(200).optional(),
});
export const checklistListOutputSchema = z.object({
  items: z.array(checklistItemSchema),
});
export const checklistIdInputSchema = z.object({ id: z.string().min(1) });
export const checklistCreateInputSchema = z.object({
  title: z.string().trim().min(1).max(CHECKLIST_TITLE_MAX_CHARS),
  notes: z.string().max(CHECKLIST_NOTES_MAX_CHARS).optional(),
});
export const checklistUpdateInputSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1).max(CHECKLIST_TITLE_MAX_CHARS).optional(),
  notes: z.string().max(CHECKLIST_NOTES_MAX_CHARS).optional(),
});
export const checklistSetDoneInputSchema = z.object({
  id: z.string().min(1),
  done: z.boolean(),
});
export const checklistItemOutputSchema = z.object({ item: checklistItemSchema });
/** 写反馈：itemId 是待办 id；content 不能为空，上限同备注量级。作者身份由调用方决定（RPC = 用户）。 */
export const checklistAddFeedbackInputSchema = z.object({
  itemId: z.string().min(1),
  content: z.string().trim().min(1).max(CHECKLIST_FEEDBACK_MAX_CHARS),
});
export const checklistAddFeedbackOutputSchema = z.object({
  feedback: checklistFeedbackSchema,
  /** 是否已把反馈投递给待办的 Bot 作者（用户创建的待办 / 作者本人写的反馈 / 投递失败 = false）。 */
  notified: z.boolean(),
});
export const checklistListFeedbackInputSchema = z.object({ itemId: z.string().min(1) });
export const checklistListFeedbackOutputSchema = z.object({
  feedback: z.array(checklistFeedbackSchema),
});

// --- Bot OKR（右栏 Bot 面板「任务」tab，docs/design/75-bot-okr.md） -----------------
export const okrListInputSchema = z.object({
  botId: z.string().min(1),
  /** all（默认）= 全部目标；active = 只看进行中；done = 只看已完成。 */
  scope: z.enum(['all', 'active', 'done']).optional(),
});
export const okrListOutputSchema = z.object({
  goals: z.array(okrGoalSchema),
  /** 已完成目标总数（轻量 COUNT，不随 scope 变化）。 */
  doneCount: z.number(),
});
export const okrKeyResultTitleSchema = z.string().trim().min(1).max(OKR_KEY_RESULT_TITLE_MAX_CHARS);
export const okrCreateInputSchema = z.object({
  botId: z.string().min(1),
  title: z.string().trim().min(1).max(OKR_GOAL_TITLE_MAX_CHARS),
  keyResults: z.array(okrKeyResultTitleSchema).max(OKR_KEY_RESULTS_MAX).optional(),
});
export const okrGoalIdInputSchema = z.object({ goalId: z.string().min(1) });
export const okrUpdateInputSchema = z.object({
  goalId: z.string().min(1),
  title: z.string().trim().min(1).max(OKR_GOAL_TITLE_MAX_CHARS),
});
export const okrAddKeyResultInputSchema = z.object({
  goalId: z.string().min(1),
  title: okrKeyResultTitleSchema,
});
export const okrUpdateKeyResultInputSchema = z.object({
  keyResultId: z.string().min(1),
  title: okrKeyResultTitleSchema.optional(),
  done: z.boolean().optional(),
});
export const okrDeleteKeyResultInputSchema = z.object({ keyResultId: z.string().min(1) });
export const okrGoalOutputSchema = z.object({ goal: okrGoalSchema });

// --- watches (W7) -------------------------------------------------------------------
export const watchesListInputSchema = z.object({
  conversationId: z.string().min(1).optional(),
});
export const watchesListOutputSchema = z.object({ watches: z.array(watchEntrySchema) });
export const watchIdInputSchema = z.object({ id: z.string().min(1) });
export const watchGetOutputSchema = z.object({ watch: watchEntrySchema.nullable() });
export const watchMutateOutputSchema = z.object({ watch: watchEntrySchema });

// --- triggers (D146，Bot 条件触发器) -------------------------------------------------
/** Omitted conversationId = every trigger (settings-page overview). */
export const triggersListInputSchema = z.object({
  conversationId: z.string().min(1).optional(),
});
export const triggersListOutputSchema = z.object({ triggers: z.array(triggerEntrySchema) });
export const triggerIdInputSchema = z.object({ id: z.string().min(1) });
export const triggerGetOutputSchema = z.object({ trigger: triggerEntrySchema.nullable() });
export const triggerMutateOutputSchema = z.object({ trigger: triggerEntrySchema });

// --- stickies（辅助阅读便签，main.db stickies） ------------------------------
export const stickiesListInputSchema = z.object({});
export const stickiesListOutputSchema = z.object({ stickies: z.array(stickieSchema) });
export const stickiesCreateInputSchema = z.object({
  /** 渲染层乐观上屏时已生成的 id（stc_）；缺省时由 core 生成。 */
  id: z.string().min(1).optional(),
  conversationId: z.string().min(1),
  text: z.string().trim().min(1).max(STICKIE_TEXT_MAX_CHARS),
  scope: stickieScopeSchema,
  position: stickiePositionSchema.nullable(),
  z: z.number().int(),
});
export const stickiesCreateOutputSchema = z.object({ stickie: stickieSchema });
export const stickiesUpdateInputSchema = z.object({
  id: z.string().min(1),
  position: stickiePositionSchema.nullable().optional(),
  scope: stickieScopeSchema.optional(),
  z: z.number().int().optional(),
});
export const stickiesUpdateOutputSchema = z.object({ stickie: stickieSchema });
export const stickiesDeleteInputSchema = z.object({ id: z.string().min(1) });
export const stickiesDeleteOutputSchema = okOutputSchema;

// --- sidebar（左栏对话分组，main.db sidebar_sections / conversation_sidebar） --------
/** 左栏分组的完整投影；每次写入后原样返回，渲染层不猜服务端结果。 */
export const sidebarGetInputSchema = z.object({});
export const sidebarLayoutOutputSchema = z.object({ layout: sidebarLayoutSchema });
export const sidebarSectionsCreateInputSchema = z.object({
  /** 渲染层乐观上屏时已生成的 id（ssc_；旧数据导入的 sec_ id 也接受）；缺省由 core 生成。 */
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(SIDEBAR_SECTION_NAME_MAX_CHARS),
  /** 同时把这条会话移进新分组（右键「新建分组」就地归类）。 */
  conversationId: z.string().min(1).optional(),
});
export const sidebarSectionsCreateOutputSchema = z.object({
  layout: sidebarLayoutSchema,
  sectionId: z.string(),
});
export const sidebarSectionsRenameInputSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(SIDEBAR_SECTION_NAME_MAX_CHARS),
});
export const sidebarSectionsDeleteInputSchema = z.object({ id: z.string().min(1) });
/** 拖拽 / 键盘重排：beforeId 为 null = 末尾；内置「未指定」同样可参与排序。 */
export const sidebarSectionsMoveInputSchema = z.object({
  id: z.string().min(1),
  beforeId: z.string().min(1).nullable(),
});
export const sidebarSectionsCollapseInputSchema = z.object({
  id: z.string().min(1),
  collapsed: z.boolean(),
  /**
   * 折叠时被隐藏的条目 id（本地会话 / Connect 会话的 conversationId）；`collapsed`
   * 为 true 时写入隐藏集合（缺省 = 空）；`collapsed` 为 false（展开）时忽略并清空。
   */
  hidden: z.array(z.string().min(1)).max(SIDEBAR_HIDDEN_ENTRIES_MAX).optional(),
});
/** 会话归属：sectionId 为 null = 移回「未指定」（用户操作，会展开目标）。 */
export const sidebarAssignInputSchema = z.object({
  conversationId: z.string().min(1),
  sectionId: z.string().min(1).nullable(),
});
/** 后台清理：移回「未指定」但不展开它（不是用户的移动操作）。 */
export const sidebarUnassignInputSchema = z.object({ conversationId: z.string().min(1) });
export const sidebarPinInputSchema = z.object({
  conversationId: z.string().min(1),
  pinned: z.boolean(),
});
/** 旧版 localStorage 数据的一次性导入（仅当库里还没有任何分组状态时生效）。 */
export const sidebarImportInputSchema = z.object({ layout: sidebarLayoutSchema });
export const sidebarImportOutputSchema = z.object({
  layout: sidebarLayoutSchema,
  imported: z.boolean(),
});
/**
 * 设置 / 取消 Bot 的分组负责人：负责人挂在左栏命名分组上（`sidebar_sections.leader_bot_id`），
 * 一个分组至多一个 active 负责人。`botId` 的单聊会话必须在该命名分组内；同组已有负责人时被替换
 * （`replacedBotId` 返回旧负责人 id）。「未指定」/ 管家 / 访谈中 / 非 active 拒绝。
 */
export const sidebarSetBotLeaderInputSchema = z.object({
  botId: z.string().min(1),
  enabled: z.boolean(),
});
export const sidebarSetBotLeaderOutputSchema = z.object({
  layout: sidebarLayoutSchema,
  replacedBotId: z.string().min(1).optional(),
});
/** 查询某个 Bot 的左栏分组归属与负责人（`sidebar.botGroup`）。 */
export const sidebarBotGroupInputSchema = z.object({ botId: z.string().min(1) });
export const sidebarBotGroupOutputSchema = sidebarBotGroupSchema;
/**
 * Connect 会话侧栏映射的最小元数据同步（`sidebar.connect.sync`）：渲染层从本地聊天库
 * 读出会话列表后上报类型标记与摘要，core 只更新已有行的元数据（保留分组归属与置顶）。
 */
export const sidebarConnectSyncInputSchema = z.object({
  items: z
    .array(
      z.object({
        conversationId: z.string().min(1).max(128),
        itemKind: sidebarConnectItemKindSchema,
        title: z.string().max(500).nullable().optional(),
        lastPreview: z.string().max(500).nullable().optional(),
        unreadCount: z.number().int().min(0).optional(),
        lastActiveAt: z.number().nullable().optional(),
      }),
    )
    .max(2000),
});
/** 用户把 Connect 会话移进分组（`sectionId: null` = 移回「未指定」）。 */
export const sidebarConnectAssignInputSchema = z.object({
  conversationId: z.string().min(1).max(128),
  sectionId: z.string().min(1).nullable(),
});

// --- share（D94，macOS Share Extension 分享接收） ------------------------------
// 平台方法（port B，主进程调 core）：share.targets / share.consume。
// App 方法（port A，渲染层调 core）：share.failed.list / retry / discard。
export const shareTargetsOutputSchema = shareTargetsSchema;
export const shareFailedListInputSchema = z.object({});

// --- browser (P11) ----------------------------------------------------------------
// Served by the MAIN process on port B; the core's browser tools are the
// client (docs/dev/02-architecture.md 端口 B: 核心服务请求平台能力).

/** Loopback (127.0.0.1/localhost) is reachable only with a bound workdir. */
export const browserNetworkContextSchema: z.ZodType<BrowserNetworkContext> = z.object({
  allowLoopback: z.boolean(),
});

/**
 * W8 浏览器资料键：`bot:{botId}`（私有，partition `persist:bot-{botId}`）或
 * `shared:{profileId}`（共享，`persist:shared-{profileId}`）。core 按 Bot 的生效资料
 * 算出，宿主据此派生 partition；字符集限制在可直接作目录名的范围。
 */
export const browserProfileKeySchema = z.string().regex(/^(bot|shared):[A-Za-z0-9_-]{1,64}$/);

export const browserEnsurePageInputSchema = z.object({
  botId: z.string().min(1),
  conversationId: z.string().min(1),
  /** W8: which browser profile (partition) the page lives in. */
  profileKey: browserProfileKeySchema,
  /** Network rules for this page; re-sent on every call (idempotent refresh). */
  networkContext: browserNetworkContextSchema,
  /** Download target (the conversation workspace's downloads/), created lazily. */
  downloadsDir: z.string().min(1),
});
export const browserEnsurePageOutputSchema = z.object({ ok: z.literal(true) });

export const browserPairInputSchema = z.object({
  botId: z.string().min(1),
  conversationId: z.string().min(1),
});

export const browserNavigateInputSchema = browserPairInputSchema.extend({
  url: z.string().min(1).max(8192),
});
export const browserNavigateOutputSchema = z.object({
  ok: z.literal(true),
  title: z.string(),
  url: z.string(),
});

export const browserSnapshotElementSchema = z.object({
  ref: z.string(),
  role: z.string(),
  name: z.string(),
});
export type BrowserSnapshotElement = z.infer<typeof browserSnapshotElementSchema>;

export const browserSnapshotOutputSchema = z.object({
  title: z.string(),
  url: z.string(),
  elements: z.array(browserSnapshotElementSchema),
  /** True when the element list was capped (caller appends a note). */
  elementsTruncated: z.boolean(),
  /** W1: interactive elements beyond the cap (not listed); absent from older hosts. */
  elementsOmitted: z.number().int().nonnegative().optional(),
  /**
   * W1: sha256 of the listed elements' AX value + checked / expanded /
   * selected / pressed state (never the values themselves) — state the
   * snapshot text does not show, folded into the no-progress page hash.
   */
  stateDigest: z.string().max(128).optional(),
  text: z.string(),
  textTruncated: z.boolean(),
});
export type BrowserSnapshotOutput = z.infer<typeof browserSnapshotOutputSchema>;

/**
 * W1 浏览器动作三态结局：not_started（派发前失败，可安全重试）/ completed（CDP
 * 派发成功，不要重放）/ uncertain（派发后出错，先快照核实）。宿主成功返回时恒为
 * completed；另外两种由 core 工具层按错误的 `details.phase` 映射。
 */
export const browserActionOutcomeSchema = z.enum(['not_started', 'completed', 'uncertain']);
export type BrowserActionOutcome = z.infer<typeof browserActionOutcomeSchema>;
/** W1: browser-host tags thrown AppErrors with `details.phase` (before / after dispatch). */
export type BrowserActionPhase = 'pre' | 'post';
/** click / type / press / scroll / back result (W1; older hosts answer `{ ok: true }`). */
export const browserActionOutputSchema = z.object({
  ok: z.literal(true),
  outcome: browserActionOutcomeSchema.optional(),
  /** The page navigated (cross-document or same-document) while the action ran. */
  navigated: z.boolean().optional(),
  /** browser.type only: the target was `<input type=password>` (forced sensitive). */
  passwordField: z.boolean().optional(),
});
export type BrowserActionOutput = z.infer<typeof browserActionOutputSchema>;

export const browserClickInputSchema = browserPairInputSchema.extend({
  ref: z.string().min(1).max(16),
});
export const browserTypeInputSchema = browserPairInputSchema.extend({
  ref: z.string().min(1).max(16),
  text: z.string().max(10_000),
});
export const browserPressInputSchema = browserPairInputSchema.extend({
  key: z.string().min(1).max(32),
});
export const browserScrollInputSchema = browserPairInputSchema.extend({
  direction: z.enum(['up', 'down']),
  amount: z.number().int().min(1).max(10_000),
});
export const browserScreenshotOutputSchema = z.object({
  dataBase64: z.string(),
  mimeType: z.literal('image/png'),
  width: z.number().int(),
  height: z.number().int(),
});
export type BrowserScreenshotOutput = z.infer<typeof browserScreenshotOutputSchema>;

/** `permanent: true` tombstones the pair (deletion cascade, not tool close). */
export const browserCloseInputSchema = browserPairInputSchema.extend({
  permanent: z.boolean().optional(),
});

export const browserSetNetworkContextInputSchema = browserPairInputSchema.extend({
  networkContext: browserNetworkContextSchema,
});

export const browserClearBotDataInputSchema = z.object({ botId: z.string().min(1) });

/**
 * 清空 Bot 自己浏览器资料（私有资料 `bot:{botId}`）里的站点存储与 HTTP 缓存，
 * 不删除资料目录、不 tombstone Bot；共享资料不接受（可能被其他 Bot 共用）。
 */
export const browserClearBotBrowserDataInputSchema = z.object({
  botId: z.string().min(1),
  profileKey: z.string().min(1),
});

/** W8: closes every page of a bot (its browser profile changed; not a tombstone). */
export const browserCloseBotPagesInputSchema = z.object({ botId: z.string().min(1) });
/**
 * W8: wipes a shared profile's storage. `remove: true` (the profile is deleted)
 * also tombstones it and removes `Partitions/shared-{id}`; without it (清除数据)
 * the entry stays usable and only the stored data is cleared.
 */
export const browserClearProfileDataInputSchema = z.object({
  profileId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  remove: z.boolean().optional(),
});

/**
 * W8 自动接管：用户把页面控制权交还给 Bot（工具条按钮 / 关闭查看窗口 / 空闲超时）。
 * 主进程调 core（端口 B），core 向用过浏览器的进行中任务注入「先 browser_snapshot」。
 */
export const browserControlReturnedInputSchema = z.object({
  botId: z.string().min(1),
  conversationId: z.string().min(1),
  reason: z.enum(['button', 'viewer_closed', 'idle']),
});
export const browserControlReturnedOutputSchema = z.object({
  /** Tasks that received the handback notice. */
  injected: z.number().int().nonnegative(),
});

/**
 * W7 确定性监看：后台页取正文（键 `botId|watch:{watchId}`，不显示、用 Bot 的
 * 生效浏览器资料、受网络规则约束、取完即关）。`selector` 给定时 `text` 只取该
 * 元素的文本；`extraSelectors`（数字条件的元素）逐个返回，找不到为 null。
 */
export const browserFetchTextInputSchema = z.object({
  botId: z.string().min(1),
  watchId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  profileKey: browserProfileKeySchema,
  networkContext: browserNetworkContextSchema,
  url: z.string().min(1).max(2048),
  selector: z.string().min(1).max(WATCH_SELECTOR_MAX_CHARS).optional(),
  extraSelectors: z.array(z.string().min(1).max(WATCH_SELECTOR_MAX_CHARS)).max(4).optional(),
});
export const browserFetchTextOutputSchema = z.object({
  ok: z.literal(true),
  title: z.string(),
  /** Final URL after redirects. */
  url: z.string(),
  text: z.string(),
  /** The page text was cut at WATCH_FETCH_TEXT_MAX_CHARS. */
  truncated: z.boolean().optional(),
  extraTexts: z.array(z.string().nullable()).optional(),
});
export type BrowserFetchTextOutput = z.infer<typeof browserFetchTextOutputSchema>;

// --- real browser（可选驱动：Chrome MV3 扩展 + 本地 loopback relay）----------------
// Served by the MAIN process on port B：同一组 browser.* 形态（独立 realBrowser.*
// 方法名，由 core 按设置路由）。扩展连接本地 relay 后用 chrome.debugger 执行 CDP。

/** 真实浏览器 ensurePage：与内置浏览器同形（不再有域名白名单）。 */
export const realBrowserEnsurePageInputSchema = browserEnsurePageInputSchema;

export const realBrowserRelayExtensionSchema = z.object({
  name: z.string().max(120),
  version: z.string().max(40),
  connectedAt: z.number().int().nonnegative(),
});
export type RealBrowserRelayExtension = z.infer<typeof realBrowserRelayExtensionSchema>;

/** 本地 relay 状态（不含 token；配对码只由 createPairing 返回一次）。 */
export const realBrowserRelayStatusOutputSchema = z.object({
  listening: z.boolean(),
  /** 监听端口（仅 127.0.0.1；未启动时为 0）。 */
  port: z.number().int().nonnegative(),
  /** 是否已存在已配对的扩展令牌（只报布尔）。 */
  paired: z.boolean(),
  /** 已配对扩展当前是否在线。 */
  connected: z.boolean(),
  extension: realBrowserRelayExtensionSchema.nullable(),
  pairing: z
    .object({
      expiresAt: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type RealBrowserRelayStatus = z.infer<typeof realBrowserRelayStatusOutputSchema>;

/** 生成一次性配对码（短 TTL，一次性使用；`code` 含端口，复制给扩展弹窗）。 */
export const realBrowserCreatePairingOutputSchema = z.object({
  code: z.string().min(1).max(200),
  port: z.number().int().positive(),
  expiresAt: z.number().int().nonnegative(),
});
export type RealBrowserCreatePairingOutput = z.infer<typeof realBrowserCreatePairingOutputSchema>;

export const realBrowserResetPairingOutputSchema = okOutputSchema;

/** 启动（或确认已启动）本地 relay，返回实际监听端口；已配对时应用启动自动调用。 */
export const realBrowserEnsureStartedOutputSchema = z.object({
  ok: z.literal(true),
  port: z.number().int().positive(),
});
export type RealBrowserEnsureStartedOutput = z.infer<typeof realBrowserEnsureStartedOutputSchema>;

export const realBrowserRelayStatusInputSchema = z.void();
export const realBrowserCreatePairingInputSchema = z.void();
export const realBrowserResetPairingInputSchema = z.void();
export const realBrowserEnsureStartedInputSchema = z.void();

// --- computer (D105, docs/design/52-computer-use.md §3) ------------------------------
// Served by the MAIN process on port B (mirrors browser.*): core's computer_*
// tools are the client. 控制面（capabilities / permissions / stop）与数据面
//（invoke 透传 sidecar 方法）分离，main 保持薄。

/** 数据面：method 白名单 = sidecar 方法面（domain/computer.ts 的 COMPUTER_INVOKE_METHODS）。 */
export const computerInvokeInputSchema = z.object({
  method: z.enum(COMPUTER_INVOKE_METHODS),
  /** sidecar 参数原样透传（各方法参数形态由编排层 / helper 校验）。 */
  params: z.record(z.string(), z.unknown()).optional(),
});
/** invoke 的输出形态按方法各异（快照 / 动作 / 列表），core 工具层按需窄化校验。 */
export const computerInvokeOutputSchema = z.unknown();

export const computerCapabilitiesOutputSchema = computerProviderCapabilitiesSchema.nullable();

/** helper TCC 权限三态（设置页权限引导区块共用；helper 不可用时为 unknown）。 */
export const computerPermissionStateSchema = z.enum(['granted', 'not-granted', 'unknown']);
export type ComputerPermissionState = z.infer<typeof computerPermissionStateSchema>;

export const computerPermissionsStatusOutputSchema = z.object({
  accessibility: computerPermissionStateSchema,
  screenRecording: computerPermissionStateSchema,
  /**
   * macOS 26+ 的 ScreenCaptureKit「直接采集」二段同意：与「屏幕录制」是两把不同的
   * 钥匙，key 在 CuaDriver.app 这个 bundle 上，宿主 TCC 已授权也不代表截屏可用。
   * 'unknown' = 尚未探测（探测需要真跑一次采集，会弹系统同意框）。
   */
  directCapture: computerPermissionStateSchema.default('unknown'),
});
export type ComputerPermissionsStatus = z.infer<typeof computerPermissionsStatusOutputSchema>;

export const computerPermissionsOpenInputSchema = z.object({
  permission: z.enum(['accessibility', 'screen-recording']),
});

export const computerStopInputSchema = z.object({
  /** 便于日志与通知说明停止原因（用户点「停止操控」/ 模型 computer_stop）。 */
  reason: z.string().max(500).optional(),
});
export const computerStopOutputSchema = z.object({ stopped: z.boolean() });

// --- browser profiles (W8) ---------------------------------------------------------

/** A shared browser profile with the bots currently using it. */
export const browserProfileEntrySchema = browserProfileSchema.extend({
  botIds: z.array(z.string()),
});
export type BrowserProfileEntry = z.infer<typeof browserProfileEntrySchema>;
export const browserProfilesListOutputSchema = z.object({
  profiles: z.array(browserProfileEntrySchema),
});
export const browserProfilesCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(BROWSER_PROFILE_NAME_MAX_CHARS),
});
export const browserProfilesCreateOutputSchema = z.object({
  profile: browserProfileEntrySchema,
  profiles: z.array(browserProfileEntrySchema),
});
export const browserProfilesRenameInputSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(BROWSER_PROFILE_NAME_MAX_CHARS),
});
export const browserProfileIdInputSchema = z.object({ id: z.string().min(1) });
export const browserProfilesMutateOutputSchema = z.object({
  profiles: z.array(browserProfileEntrySchema),
  /** delete only: bots moved back to their private profile. */
  movedBotIds: z.array(z.string()).optional(),
  /** Running tasks interrupted by the switch (delete only). */
  interrupted: z.number().int().nonnegative().optional(),
});

// --- 远程遥控（D96，docs/design/46-remote-control.md §5.2）----------------------

/** `remote.status`：总开关、anchor 状态机、在线设备与待确认配对请求。 */
export const remoteStatusOutputSchema = z.object({
  enabled: z.boolean(),
  relayUrl: relayEndpointSchema,
  anchor: remoteAnchorStateSchema,
  /** `error` / `connecting` 时的可读原因（本机 UI 托盘 / 状态页共用）。 */
  anchorReason: z.string().optional(),
  /** 开关开启时 core 生成的会话 id（配对二维码的一部分）。 */
  sessionId: z.string().nullable(),
  onlineDeviceIds: z.array(remoteDeviceIdSchema),
  /** 是否存在未消费的配对码（配对码窗口仍有效）。 */
  hasActiveOffer: z.boolean(),
  /** 等桌面确认的配对请求（确认卡轮询 / `remote.pairingRequested` 事件后拉取）。 */
  pendingPairing: z.array(pendingPairingRequestSchema),
});
export type RemoteStatusOutput = z.infer<typeof remoteStatusOutputSchema>;

/** `remote.createPairing`：生成一次性配对码与二维码内容（产物见 pairingOfferSchema）。 */
export const remoteCreatePairingOutputSchema = pairingOfferSchema;
export type RemoteCreatePairingOutput = PairingOffer;

/** `remote.confirmPairing`：桌面确认卡「允许 / 拒绝」。 */
export const remoteConfirmPairingInputSchema = z.object({
  requestId: z.string().min(1),
  accept: z.boolean(),
});
export const remoteConfirmPairingOutputSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('paired'), device: pairedDeviceSchema }),
  /** 用户点了拒绝（手机侧收到 pairing.reject）。 */
  z.object({ status: z.literal('declined') }),
  /** 请求已不在（过期 / 重复确认 / 手机已断开）。 */
  z.object({ status: z.literal('gone') }),
]);
export type RemoteConfirmPairingOutput = z.infer<typeof remoteConfirmPairingOutputSchema>;

/** `remote.revokeDevice`：撤销即 kick + 删密钥与 token 哈希 + 审计。 */
export const remoteRevokeDeviceInputSchema = z.object({ deviceId: remoteDeviceIdSchema });
export const remoteRevokeDeviceOutputSchema = z.object({ device: pairedDeviceSchema });

export const remoteDevicesOutputSchema = z.object({ devices: z.array(pairedDeviceSchema) });

export const remoteConfigGetOutputSchema = z.object({
  enabled: z.boolean(),
  relayUrl: relayEndpointSchema,
});
export type RemoteConfig = z.infer<typeof remoteConfigGetOutputSchema>;
export const remoteConfigSetInputSchema = z.object({
  enabled: z.boolean().optional(),
  relayUrl: relayEndpointSchema.optional(),
});
export const remoteConfigSetOutputSchema = remoteConfigGetOutputSchema;

/** `remote.registerPushToken`：手机端上报 APNs device token（绑定到当前配对设备）。 */
export const remoteRegisterPushTokenOutputSchema = z.object({
  /** 是否为本机保存了这次登记（落库成功）。 */
  ok: z.literal(true),
});

// --- 存储管理（设置「存储」分区）--------------------------------------------------
// 路径永不出现在 RPC 入参里：所有可清理目标由 core 从 AppPaths 推导；action id 是
// 白名单枚举，params 只允许该 action 自己的数字参数（strict object 拒收 path 等字段）。

export const storageSafetySchema = z.enum(['auto-safe', 'confirm', 'protected']);
export type StorageSafety = z.infer<typeof storageSafetySchema>;

export const storageActionIdSchema = z.enum([
  'clean-orphan-requests',
  'prune-old-requests',
  'compress-old-requests',
  'clean-unreferenced-media',
  'clean-unreferenced-widget-posters',
  'clear-logs',
  'prune-backups',
  'clear-cache',
  'clear-browser-cache',
  'clear-expired-share',
  'purge-old-runs',
  'vacuum-dbs',
  'gc-workdir-checkpoints',
]);
export type StorageActionId = z.infer<typeof storageActionIdSchema>;

export const storageCategoryBreakdownEntrySchema = z.object({
  id: z.string(),
  bytes: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  truncated: z.boolean().optional(),
});
export type StorageCategoryBreakdownEntry = z.infer<typeof storageCategoryBreakdownEntrySchema>;

export const storageCategorySchema = z.object({
  id: z.string(),
  bytes: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  truncated: z.boolean(),
  safety: storageSafetySchema,
  availableActions: z.array(storageActionIdSchema),
  /** 请求存档类：可自动清理的孤儿文件（未引用且超过 24h 宽限期）。 */
  orphanBytes: z.number().int().nonnegative().optional(),
  orphanFiles: z.number().int().nonnegative().optional(),
  /** 请求存档类：仍被 run_steps.request 引用的字节数。 */
  referencedBytes: z.number().int().nonnegative().optional(),
  /** 请求存档类：终态 run 超过保留期、可被 prune-old-requests 删除的字节/文件数。 */
  olderThanRetentionBytes: z.number().int().nonnegative().optional(),
  olderThanRetentionFiles: z.number().int().nonnegative().optional(),
  /** 请求存档类：现存未压缩 .json 文件数/字节（全部 .json）。 */
  legacyJsonFiles: z.number().int().nonnegative().optional(),
  legacyJsonBytes: z.number().int().nonnegative().optional(),
  /** 请求存档类：早于压缩默认阈值、可被 compress-old-requests 压缩的 .json 数/字节。 */
  compressibleJsonFiles: z.number().int().nonnegative().optional(),
  compressibleJsonBytes: z.number().int().nonnegative().optional(),
  /**
   * 该分类按默认清理动作实际可回收的估算字节数（`bytes` 仍是分类总量）。
   * 请求存档只算孤儿 + 超保留期部分；browser 只算缓存白名单；logs 扣掉活跃日志与
   * 决策日志；backups 只算超出默认保留份数的部分；无法静态估算时省略。
   */
  reclaimableBytes: z.number().int().nonnegative().optional(),
  /** 最老文件 mtime（毫秒时间戳）；空目录为 null。 */
  oldestMtime: z.number().int().nonnegative().nullable().optional(),
  /** 数据库类：主文件与 -wal / -shm 大小。 */
  walBytes: z.number().int().nonnegative().optional(),
  shmBytes: z.number().int().nonnegative().optional(),
  mainBytes: z.number().int().nonnegative().optional(),
  /** runs-db：终态且早于默认阈值的可删 runs 行数。 */
  deletableRuns: z.number().int().nonnegative().optional(),
  /** 大目录的逐项拆分（如 bots 按 Bot、conversation-workspaces 按 Bot）。 */
  breakdown: z.array(storageCategoryBreakdownEntrySchema).optional(),
});
export type StorageCategory = z.infer<typeof storageCategorySchema>;

export const storageUsageOutputSchema = z.object({
  generatedAt: z.number().int(),
  totalBytes: z.number().int().nonnegative(),
  /**
   * 可清理总量：safety 非 protected 且有 action 的分类的 `reclaimableBytes` 之和
   * （不是分类的整目录 bytes 之和）；与 protectedBytes 分开给 UI 汇总。
   */
  cleanableBytes: z.number().int().nonnegative(),
  protectedBytes: z.number().int().nonnegative(),
  autoSafeBytes: z.number().int().nonnegative(),
  confirmBytes: z.number().int().nonnegative(),
  categories: z.array(storageCategorySchema),
});
export type StorageUsageOutput = z.infer<typeof storageUsageOutputSchema>;

const storageNoParamsActionSchema = <T extends StorageActionId>(id: T) =>
  z.object({ id: z.literal(id) }).strict();
const storageDaysActionSchema = <T extends StorageActionId>(id: T) =>
  z
    .object({
      id: z.literal(id),
      params: z
        .object({ olderThanDays: z.number().int().min(1).max(3650).optional() })
        .strict()
        .optional(),
    })
    .strict();
const storageKeepActionSchema = <T extends StorageActionId>(id: T) =>
  z
    .object({
      id: z.literal(id),
      params: z
        .object({ keep: z.number().int().min(1).max(1000).optional() })
        .strict()
        .optional(),
    })
    .strict();

export const storageCleanupActionSchema = z.discriminatedUnion('id', [
  storageNoParamsActionSchema('clean-orphan-requests'),
  storageDaysActionSchema('prune-old-requests'),
  storageDaysActionSchema('compress-old-requests'),
  storageNoParamsActionSchema('clean-unreferenced-media'),
  storageNoParamsActionSchema('clean-unreferenced-widget-posters'),
  storageNoParamsActionSchema('clear-logs'),
  storageKeepActionSchema('prune-backups'),
  storageNoParamsActionSchema('clear-cache'),
  storageNoParamsActionSchema('clear-browser-cache'),
  storageNoParamsActionSchema('clear-expired-share'),
  storageDaysActionSchema('purge-old-runs'),
  storageNoParamsActionSchema('vacuum-dbs'),
  storageNoParamsActionSchema('gc-workdir-checkpoints'),
]);
export type StorageCleanupAction = z.infer<typeof storageCleanupActionSchema>;

export const storageCleanupInputSchema = z
  .object({
    actions: z.array(storageCleanupActionSchema).min(1).max(32),
    confirm: z.literal(true),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < value.actions.length; index += 1) {
      const id = value.actions[index]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['actions', index, 'id'],
          message: `duplicate action id: ${id}`,
        });
      }
      seen.add(id);
    }
  });
export type StorageCleanupInput = z.infer<typeof storageCleanupInputSchema>;

export const storageCleanupResultItemSchema = z.object({
  id: storageActionIdSchema,
  /** 删除文件释放的字节数（压缩/合并动作的节省不计入这里）。 */
  freedBytes: z.number().int().nonnegative(),
  deletedFiles: z.number().int().nonnegative(),
  deletedRows: z.number().int().nonnegative(),
  /** 压缩动作：被压成 .json.gz 的文件数；其它动作恒为 0。 */
  compressedFiles: z.number().int().nonnegative(),
  /** 压缩动作：压缩前后体积差（节省字节）；其它动作恒为 0。 */
  compressionSavedBytes: z.number().int().nonnegative(),
  /** 因已有目标 / 状态不适用而跳过的文件数（不算失败）。 */
  skippedFiles: z.number().int().nonnegative(),
  failures: z.array(z.string()),
});
export type StorageCleanupResultItem = z.infer<typeof storageCleanupResultItemSchema>;

export const storageCleanupOutputSchema = z.object({
  results: z.array(storageCleanupResultItemSchema),
  usage: storageUsageOutputSchema,
});
export type StorageCleanupOutput = z.infer<typeof storageCleanupOutputSchema>;

/**
 * Method registry keyed by wire name. Port A (renderer <-> core) and port B
 * (main <-> core) share this registry; each server binds only its subset.
 */
export const rpcMethodSchemas = {
  'system.ping': { input: voidInput, output: systemPingOutputSchema },
  'system.info': { input: voidInput, output: systemInfoOutputSchema },
  'diagnostics.get': { input: voidInput, output: diagnosticsOutputSchema },
  'storage.usage': { input: voidInput, output: storageUsageOutputSchema },
  'storage.cleanup': { input: storageCleanupInputSchema, output: storageCleanupOutputSchema },
  'system.shutdown': { input: voidInput, output: systemShutdownOutputSchema },
  // P13 任务 2: served by core on port B for the main process's update gate.
  'update.activeRuns': { input: voidInput, output: updateActiveRunsOutputSchema },
  'update.cancelActive': {
    input: updateCancelActiveInputSchema,
    output: updateCancelActiveOutputSchema,
  },
  /** Port-B powerMonitor bridge (P10); see PlatformRpcMethods. */
  'power.resume': { input: voidInput, output: okOutput },
  'power.suspend': { input: voidInput, output: okOutput },

  'settings.get': { input: voidInput, output: settingsGetOutputSchema },
  'settings.update': { input: settingsUpdateInputSchema, output: settingsGetOutputSchema },
  'inkcop.health': { input: z.object({}).default({}), output: inkcopHealthOutputSchema },
  'inkcop.listAgents': { input: z.object({}).default({}), output: inkcopListAgentsOutputSchema },
  'settings.items.apply': {
    input: settingsItemsApplyInputSchema,
    output: settingsItemsApplyOutputSchema,
  },
  'settings.cards.dismiss': {
    input: settingsCardInputSchema,
    output: settingsCardsDismissOutputSchema,
  },
  'settings.cards.complete': {
    input: settingsCardsCompleteInputSchema,
    output: settingsCardsCompleteOutputSchema,
  },
  /** 重新打开对话时对 pending 的 link 卡核对一次（P2，design 38 §4.3）：核对通过才标 applied 并唤醒；核对不了保持 pending。 */
  'settings.cards.recheck': {
    input: settingsCardInputSchema,
    output: settingsCardsCompleteOutputSchema,
  },
  'settings.cards.undo': { input: settingsCardInputSchema, output: settingsCardsUndoOutputSchema },

  'providers.list': { input: voidInput, output: providersListOutputSchema },
  'providers.setKey': { input: providersSetKeyInputSchema, output: okOutput },
  'providers.addKey': { input: providersAddKeyInputSchema, output: okOutput },
  'providers.removeKeyAt': { input: providersRemoveKeyAtInputSchema, output: okOutput },
  'providers.setKeyMeta': { input: providersSetKeyMetaInputSchema, output: okOutput },
  'providers.removeKey': { input: providerNameInputSchema, output: okOutput },
  'providers.test': { input: providersTestInputSchema, output: okOutput },
  /** 拉取供应商可用模型列表（设置页「获取模型」，按线协议适配端点与认证头）。 */
  'providers.fetchModels': {
    input: providersFetchModelsInputSchema,
    output: providersFetchModelsOutputSchema,
  },
  /** MCP（D65）：设置页连接测试——连接 server 并列出工具名（不落缓存）。 */
  'mcp.test': { input: mcpTestInputSchema, output: mcpTestOutputSchema },
  'mcp.setSecret': { input: mcpSetSecretInputSchema, output: okOutput },
  'mcp.removeSecret': { input: mcpRemoveSecretInputSchema, output: okOutput },
  /** W5：设置页逐工具策略——列出工具名、风险档与判定来源。 */
  'mcp.toolRisks': { input: mcpToolRisksInputSchema, output: mcpToolRisksOutputSchema },
  /** D73：显式删除自定义 server 并清理密钥 / 令牌 / 连接行。 */
  'mcp.removeServer': { input: mcpRemoveServerInputSchema, output: okOutput },
  /** D73 P2 §6.5 MCPB 本地包：读取包摘要 / 启动命令预览；确认后安装并建 stdio server。 */
  'mcpb.inspect': { input: mcpbInspectInputSchema, output: mcpbInspectOutputSchema },
  'mcpb.install': { input: mcpbInstallInputSchema, output: mcpbInstallOutputSchema },
  /** D73 连接应用：交互授权流程（结果经 apps.connect_flow 事件）。 */
  'apps.connect': { input: appsConnectInputSchema, output: appsConnectOutputSchema },
  'apps.connect.continue': { input: appsConnectContinueInputSchema, output: okOutput },
  'apps.connect.cancel': { input: appsConnectCancelInputSchema, output: okOutput },
  'apps.connect.confirmTools': { input: appsConnectConfirmToolsInputSchema, output: okOutput },
  'apps.catalog.list': { input: voidInput, output: appsCatalogListOutputSchema },
  /**
   * 本机连接（todo/local-connector-authoring.md）：列出 / 确认 Bot 的提案 / 拒绝提案 / 删除条目。
   * 不再受开发者模式门禁；`remove` 任何时候都能用（先断开全部连接再删条目）。
   */
  'apps.localConnectors.list': { input: voidInput, output: appsLocalConnectorsListOutputSchema },
  'apps.localConnectors.confirm': {
    input: appsLocalConnectorsConfirmInputSchema,
    output: appsLocalConnectorsConfirmOutputSchema,
  },
  'apps.localConnectors.reject': { input: appsLocalConnectorsRejectInputSchema, output: okOutput },
  'apps.localConnectors.remove': { input: appsLocalConnectorsRemoveInputSchema, output: okOutput },
  /** D73 P3 §7.6 随附技能：某连接下各被授权 Bot 还缺的技能 / 发起安装（走 skill_import 审批）。 */
  'apps.skills.offers': {
    input: appsSkillsOffersInputSchema,
    output: appsSkillsOffersOutputSchema,
  },
  'apps.skills.install': {
    input: appsSkillsInstallInputSchema,
    output: appsSkillsInstallOutputSchema,
  },
  /** D73 P3 §7.1 签名目录索引：同步状态 / 手动立即同步（关闭时不联网，直接返回状态）。 */
  'apps.connections.update': {
    input: appsConnectionsUpdateInputSchema,
    output: appsConnectionsUpdateOutputSchema,
  },
  'apps.connections.setToolPolicy': {
    input: appsConnectionsSetToolPolicyInputSchema,
    output: okOutput,
  },
  'apps.connections.tools': {
    input: appsConnectionIdInputSchema,
    output: appsConnectionsToolsOutputSchema,
  },
  'apps.connections.reviewTools': {
    input: appsConnectionsReviewToolsInputSchema,
    output: appsConnectionsReviewToolsOutputSchema,
  },
  'apps.connections.grants': {
    input: appsConnectionIdInputSchema,
    output: appsConnectionsGrantsOutputSchema,
  },
  'apps.grants.revoke': { input: appsGrantsRevokeInputSchema, output: okOutput },
  'apps.egressSummary': {
    input: appsEgressSummaryInputSchema,
    output: appsEgressSummaryOutputSchema,
  },
  'apps.egressClear': {
    input: appsEgressClearInputSchema,
    output: appsEgressClearOutputSchema,
  },
  'apps.tools.approveAfterTest': {
    input: appsToolsApproveAfterTestInputSchema,
    output: appsToolsApproveAfterTestOutputSchema,
  },
  'apps.connections.list': {
    input: appsConnectionsListInputSchema,
    output: appsConnectionsListOutputSchema,
  },
  'apps.disconnect': { input: appsDisconnectInputSchema, output: okOutput },
  'apps.setClientCredentials': {
    input: appsSetClientCredentialsInputSchema,
    output: okOutput,
  },
  /** D73 P2：BYO 客户端（按 issuer；secret 只写不读）。 */
  'apps.oauthClients.list': { input: voidInput, output: appsOauthClientsListOutputSchema },
  'apps.oauthClients.set': { input: appsOauthClientsSetInputSchema, output: okOutput },
  'apps.oauthClients.remove': { input: appsOauthClientsRemoveInputSchema, output: okOutput },
  /** D73 P2 开发者模式：授权事件日志 / 原始工具定义 / 手动刷新工具。 */
  'apps.flowLog': { input: appsFlowLogInputSchema, output: appsFlowLogOutputSchema },
  // D73 P3 §7.5 MCP Apps rendering: register a card's UI resource, UI-initiated tool calls,
  // external links. `apps.ui.resource` is served on port B (the main process' protocol handler).
  'apps.ui.open': { input: appsUiOpenInputSchema, output: appsUiOpenOutputSchema },
  'apps.ui.close': { input: appsUiCloseInputSchema, output: okOutput },
  'apps.ui.callTool': { input: appsUiCallToolInputSchema, output: appsUiCallToolOutputSchema },
  'apps.ui.openLink': { input: appsUiOpenLinkInputSchema, output: appsUiOpenLinkOutputSchema },
  'apps.ui.resource': { input: appsUiResourceInputSchema, output: appsUiResourceOutputSchema },
  // D81 Bot Widgets（docs/design/32-bot-widgets.md）：卡片挂载 / 审查 / 能力桥与管理入口。
  // `widgets.ui.resource` 是平台方法（port B，主进程按 host 前缀 `widget-` 分流）。
  'widgets.ui.open': { input: widgetsUiOpenInputSchema, output: widgetsUiOpenOutputSchema },
  'widgets.ui.close': { input: widgetsUiCloseInputSchema, output: okOutput },
  'widgets.ui.source': { input: widgetsUiSourceInputSchema, output: widgetsUiSourceOutputSchema },
  'widgets.ui.poster': { input: widgetsUiPosterInputSchema, output: widgetsUiPosterOutputSchema },
  'widgets.ui.storage': {
    input: widgetsUiStorageInputSchema,
    output: widgetsUiStorageOutputSchema,
  },
  'widgets.ui.openLink': {
    input: widgetsUiOpenLinkInputSchema,
    output: widgetsUiOpenLinkOutputSchema,
  },
  'widgets.ui.reply': { input: widgetsUiReplyInputSchema, output: widgetsUiReplyOutputSchema },
  'widgets.ui.query': { input: widgetsUiQueryInputSchema, output: widgetsUiQueryOutputSchema },
  'widgets.ui.resource': {
    input: widgetsUiResourceInputSchema,
    output: widgetsUiResourceOutputSchema,
  },
  'widgets.list': { input: widgetsListInputSchema, output: widgetsListOutputSchema },
  'widgets.delete': { input: widgetsDeleteInputSchema, output: widgetsDeleteOutputSchema },
  'widgets.publish': { input: widgetsPublishInputSchema, output: widgetsPublishOutputSchema },
  // D117 组件直接运行（Bot 详情「组件」tab 卡片点击，docs/design/56 §3）。
  'widgets.runCard': { input: widgetsRunCardInputSchema, output: widgetsRunCardOutputSchema },
  // D74 Bot 工作流（docs/design/74-bot-workflows.md）：右栏「产物 → 工作流」管理入口。
  'workflows.list': { input: workflowsListInputSchema, output: workflowsListOutputSchema },
  'workflows.get': { input: workflowsGetInputSchema, output: workflowsGetOutputSchema },
  'workflows.run': { input: workflowsRunInputSchema, output: workflowsRunOutputSchema },
  'workflows.delete': { input: workflowsDeleteInputSchema, output: workflowsDeleteOutputSchema },
  // D74 桌面端「另存为新工作流」：复制 workflow.md + scripts/ 为新 id（不打包 .kepworkflow）。
  'workflows.duplicate': {
    input: workflowsDuplicateInputSchema,
    output: workflowsDuplicateOutputSchema,
  },
  // D74 P1 桌面端编辑：保存 workflow.md（与 Bot 工具 workflow_save 同一实现）。
  'workflows.save': { input: workflowsSaveInputSchema, output: workflowsSaveOutputSchema },
  // D74 P1：运行历史 / 版本快照（es-git）。
  'workflows.runs': { input: workflowsRunsInputSchema, output: workflowsRunsOutputSchema },
  'workflows.versions': {
    input: workflowsVersionsInputSchema,
    output: workflowsVersionsOutputSchema,
  },
  'workflows.versionGet': {
    input: workflowsVersionGetInputSchema,
    output: workflowsVersionGetOutputSchema,
  },
  'workflows.restoreVersion': {
    input: workflowsRestoreVersionInputSchema,
    output: workflowsRestoreVersionOutputSchema,
  },
  // D74 P2：导出 / 导入 `.kepworkflow` 包（ZIP：manifest.json + workflow.md + scripts/**）。
  'workflows.export': { input: workflowsExportInputSchema, output: workflowsExportOutputSchema },
  'workflows.import': { input: workflowsImportInputSchema, output: workflowsImportOutputSchema },
  // 右栏「产物 → 报告」（2027-01-01）：按 Bot 列出对话里发出的 report 展示卡（时间倒序）。
  'present.listReports': {
    input: presentListReportsInputSchema,
    output: presentListReportsOutputSchema,
  },
  // D112 微应用（docs/design/55-bot-micro-app-runtime.md）：能力面专属入口（预检 / 诊断 / 管理）。
  'microApps.preflight': {
    input: microAppsPreflightInputSchema,
    output: microAppsPreflightOutputSchema,
  },
  'microApps.ai.chat': { input: microAppsAiChatInputSchema, output: microAppsAiChatOutputSchema },
  'microApps.ai.sessionCreate': {
    input: microAppsAiSessionCreateInputSchema,
    output: microAppsAiSessionCreateOutputSchema,
  },
  'microApps.ai.sessionSend': {
    input: microAppsAiSessionSendInputSchema,
    output: microAppsAiSessionSendOutputSchema,
  },
  'microApps.ai.sessionHistory': {
    input: microAppsAiSessionHistoryInputSchema,
    output: microAppsAiSessionHistoryOutputSchema,
  },
  'microApps.ai.sessionReset': { input: microAppsAiSessionResetInputSchema, output: okOutput },
  'microApps.ai.cancel': { input: microAppsAiCancelInputSchema, output: okOutput },
  'microApps.ai.dispose': { input: microAppsAiDisposeInputSchema, output: okOutput },
  'microApps.media.transcribe': {
    input: microAppsMediaTranscribeInputSchema,
    output: microAppsMediaTranscribeOutputSchema,
  },
  'microApps.media.synthesize': {
    input: microAppsMediaSynthesizeInputSchema,
    output: microAppsMediaSynthesizeOutputSchema,
  },
  'microApps.collections.put': { input: microAppsCollectionsPutInputSchema, output: okOutput },
  'microApps.collections.get': {
    input: microAppsCollectionsGetInputSchema,
    output: microAppsDocOutputSchema,
  },
  'microApps.collections.delete': {
    input: microAppsCollectionsDeleteInputSchema,
    output: okOutput,
  },
  'microApps.collections.list': {
    input: microAppsCollectionsListInputSchema,
    output: microAppsDocsOutputSchema,
  },
  'microApps.collections.query': {
    input: microAppsCollectionsQueryInputSchema,
    output: microAppsDocsOutputSchema,
  },
  'microApps.context.update': { input: microAppsContextUpdateInputSchema, output: okOutput },
  'microApps.context.clear': { input: microAppsContextClearInputSchema, output: okOutput },
  'microApps.diagnostics.record': {
    input: microAppsDiagnosticsRecordInputSchema,
    output: okOutput,
  },
  'microApps.list': { input: microAppsListInputSchema, output: microAppsListOutputSchema },
  'microApps.rollback': {
    input: microAppsRollbackInputSchema,
    output: microAppsRollbackOutputSchema,
  },
  'microApps.clearContext': {
    input: microAppsClearContextInputSchema,
    output: microAppsClearContextOutputSchema,
  },
  'mcp.rawTools': { input: mcpRawToolsInputSchema, output: mcpRawToolsOutputSchema },
  'mcp.refreshTools': { input: mcpRefreshToolsInputSchema, output: mcpRefreshToolsOutputSchema },
  'websearch.test': { input: webSearchTestInputSchema, output: webSearchTestOutputSchema },
  'websearch.keys': { input: voidInput, output: webSearchKeysOutputSchema },
  'websearch.setKey': { input: webSearchSetKeyInputSchema, output: okOutput },
  'websearch.addKey': { input: webSearchAddKeyInputSchema, output: okOutput },
  'websearch.removeKey': { input: webSearchRemoveKeyInputSchema, output: okOutput },
  'websearch.removeKeyAt': { input: webSearchRemoveKeyAtInputSchema, output: okOutput },
  'websearch.setKeyMeta': { input: webSearchSetKeyMetaInputSchema, output: okOutput },

  // 统一媒体调用：方法内按 model 引用的厂商自动路由（media/gateway）。
  'media.synthesizeSpeech': {
    input: mediaSynthesizeSpeechInputSchema,
    output: mediaSynthesizeSpeechOutputSchema,
  },
  'media.transcribeSpeech': {
    input: mediaTranscribeSpeechInputSchema,
    output: mediaTranscribeSpeechOutputSchema,
  },
  'media.rerank': {
    input: mediaRerankInputSchema,
    output: mediaRerankOutputSchema,
  },
  'media.understandImage': {
    input: mediaUnderstandImageInputSchema,
    output: mediaUnderstandImageOutputSchema,
  },

  'bots.list': { input: voidInput, output: botsListOutputSchema },
  'bots.get': { input: botIdInputSchema, output: botGetOutputSchema },
  'bots.create': { input: botsCreateInputSchema, output: botGetOutputSchema },
  'bots.update': { input: botsUpdateInputSchema, output: botGetOutputSchema },
  'bots.avatar.upload': {
    input: botsAvatarUploadInputSchema,
    output: botsAvatarUploadOutputSchema,
  },
  'bots.avatar.data': { input: botsAvatarDataInputSchema, output: botsAvatarDataOutputSchema },
  'bots.avatar.mask': { input: botsAvatarMaskInputSchema, output: botGetOutputSchema },
  'bots.avatar.padding': { input: botsAvatarPaddingInputSchema, output: botGetOutputSchema },
  'bots.accent.color': { input: botsAccentColorInputSchema, output: botGetOutputSchema },
  'user.avatar.upload': {
    input: userAvatarUploadInputSchema,
    output: userAvatarUploadOutputSchema,
  },
  'user.avatar.data': { input: userAvatarDataInputSchema, output: userAvatarDataOutputSchema },
  'bots.delete': { input: botIdInputSchema, output: okOutput },
  'bots.deletionPreview': { input: botIdInputSchema, output: botsDeletionPreviewOutputSchema },
  /** D154：Bot 文件夹摘要（不存在时 exists:false，读取不创建目录）。 */
  'bots.home.info': { input: botsHomeInfoInputSchema, output: botsHomeInfoOutputSchema },
  /** D154：清空 Bot 文件夹（需 confirm:true；有活动 home 任务时 BOT_HOME_BUSY）。 */
  'bots.home.clear': { input: botsHomeClearInputSchema, output: botsHomeClearOutputSchema },
  /** 代答场景的一次性无工具轻量生成（T10；模型链与记账同 light-judgement 先例）。 */
  'bots.composeReply': {
    input: botsComposeReplyInputSchema,
    output: botsComposeReplyOutputSchema,
  },
  /** 模板导出/导入（docs/design/48-bot-template-export.md）：导出前摘要。 */
  'bots.templatePreview': {
    input: botsTemplatePreviewInputSchema,
    output: botsTemplatePreviewOutputSchema,
  },
  'bots.templateExport': {
    input: botsTemplateExportInputSchema,
    output: botsTemplateExportOutputSchema,
  },
  'bots.templateInspect': {
    input: botsTemplateInspectInputSchema,
    output: botsTemplateInspectOutputSchema,
  },
  'bots.templateImport': {
    input: botsTemplateImportInputSchema,
    output: botsTemplateImportOutputSchema,
  },
  /** 管家（D70）：确保唯一管家存在并打开其私聊（幂等）。 */
  'butler.ensure': { input: butlerEnsureInputSchema, output: butlerEnsureOutputSchema },
  'butler.acceptRoute': {
    input: butlerAcceptRouteInputSchema,
    output: butlerAcceptRouteOutputSchema,
  },
  /** 对话式创建第二步：打开直聊、投递 setup 起始事件并触发 Bot 首次提问。 */
  'bots.interview.start': { input: botIdInputSchema, output: interviewStartOutputSchema },
  /** 初始化问询的用户回答（不走草稿，落 setupAnswer 标记消息并触发响应 run）。 */
  'bots.interview.answer': {
    input: interviewAnswerInputSchema,
    output: interviewAnswerOutputSchema,
  },
  /** 访谈目录卡作答（选择工作目录或暂不设置）；作答后缓冲消息才投递（19/D59）。 */
  'bots.interview.answerPath': {
    input: interviewAnswerPathInputSchema,
    output: interviewAnswerPathOutputSchema,
  },

  'conversations.list': { input: voidInput, output: conversationsListOutputSchema },
  /** D157：当前调用者可见的 Bot↔Bot 持久配对会话（按最近活动倒序）。 */
  'conversations.listPairs': { input: voidInput, output: conversationsListPairsOutputSchema },
  /** 通讯录名册：所有会话（含已归档的）。 */
  'conversations.all': { input: voidInput, output: conversationsAllOutputSchema },
  'conversations.get': { input: conversationGetInputSchema, output: conversationGetOutputSchema },
  'conversations.openDirect': {
    input: conversationsOpenDirectInputSchema,
    output: conversationsOpenDirectOutputSchema,
  },
  'conversations.delete': { input: conversationsDeleteInputSchema, output: okOutput },
  /** 从对话列表移除（归档）：数据全留，会话仍在通讯录里，可恢复。 */
  'conversations.archive': {
    input: conversationsArchiveInputSchema,
    output: conversationsArchiveOutputSchema,
  },
  /** 恢复已归档的会话（回到对话列表）。 */
  'conversations.unarchive': {
    input: conversationsArchiveInputSchema,
    output: conversationsArchiveOutputSchema,
  },
  'conversations.markRead': { input: conversationsMarkReadInputSchema, output: okOutput },
  'conversations.setVoiceMode': {
    input: conversationsSetVoiceModeInputSchema,
    output: conversationsSetVoiceModeOutputSchema,
  },
  'conversations.members': {
    input: conversationsMembersInputSchema,
    output: conversationsMembersOutputSchema,
  },

  'projects.create': { input: projectsCreateInputSchema, output: projectsCreateOutputSchema },
  'projects.setLead': {
    input: projectsSetLeadInputSchema,
    output: projectsSetLeadOutputSchema,
  },
  'projects.update': {
    input: projectsUpdateInputSchema,
    output: projectsUpdateOutputSchema,
  },
  'projects.addMembers': {
    input: projectsAddMembersInputSchema,
    output: conversationsMembersOutputSchema,
  },
  'projects.removeMember': { input: projectsRemoveMemberInputSchema, output: okOutput },
  'projects.plugins.set': { input: projectsPluginsSetInputSchema, output: okOutput },
  'projects.plugins.setConnections': {
    input: projectsPluginsSetConnectionsInputSchema,
    output: okOutput,
  },
  'episodes.get': { input: episodesGetInputSchema, output: episodesGetOutputSchema },
  'episodes.resume': { input: episodesResumeInputSchema, output: episodesResumeOutputSchema },
  'episodes.stop': { input: episodesStopInputSchema, output: episodesStopOutputSchema },

  'messages.list': { input: messagesListInputSchema, output: messagesListOutputSchema },
  'messages.search': { input: messagesSearchInputSchema, output: messagesSearchOutputSchema },
  'messages.edit': { input: messagesEditInputSchema, output: messagesListOutputSchema },
  'messages.recall': { input: messagesRecallInputSchema, output: messagesListOutputSchema },

  'messages.send': { input: messagesSendInputSchema, output: messagesSendOutputSchema },
  // AI 内容举报（todo/ai-content-reporting.md §6.5）：reaction 本机存储；submit 入队异步上报。
  'messages.react': { input: messagesReactInputSchema, output: messagesReactOutputSchema },
  'messages.reactions': {
    input: messagesReactionsInputSchema,
    output: messagesReactionsOutputSchema,
  },
  'reports.submit': { input: reportsSubmitInputSchema, output: reportsSubmitOutputSchema },
  'reports.cancel': { input: reportsCancelInputSchema, output: reportsCancelOutputSchema },

  'attachments.upload': {
    input: attachmentsUploadInputSchema,
    output: attachmentsUploadOutputSchema,
  },
  'attachments.get': { input: attachmentsGetInputSchema, output: attachmentsGetOutputSchema },
  'attachments.status': {
    input: attachmentsStatusInputSchema,
    output: attachmentsStatusOutputSchema,
  },
  'attachments.detach': {
    input: attachmentsDetachInputSchema,
    output: attachmentsDetachOutputSchema,
  },

  'files.preview': { input: filesPreviewInputSchema, output: filesPreviewOutputSchema },
  'files.previewSession': {
    input: filePreviewSessionInputSchema,
    output: filePreviewSessionOutputSchema,
  },
  'files.previewResource': {
    input: filePreviewResourceInputSchema,
    output: filePreviewResourceOutputSchema,
  },

  'runs.cancel': { input: runIdInputSchema, output: runsCancelOutputSchema },
  'runs.retry': { input: runsRetryInputSchema, output: runsRetryOutputSchema },
  'runs.setupDismissed': { input: runIdInputSchema, output: runsSetupDismissedOutputSchema },
  'runs.dismissFailure': { input: runIdInputSchema, output: runsDismissFailureOutputSchema },
  'runs.steps': { input: runsStepsInputSchema, output: runsStepsOutputSchema },
  'runs.list': { input: runsListInputSchema, output: runsListOutputSchema },

  'sandbox.status': { input: sandboxStatusInputSchema, output: sandboxStatusOutputSchema },
  'sandbox.wslStatus': { input: voidInput, output: sandboxWslStatusOutputSchema },
  'sandbox.wslPrepare': { input: voidInput, output: sandboxWslStatusOutputSchema },
  'sandbox.wslSkip': { input: voidInput, output: sandboxWslSkipOutputSchema },
  'sandbox.limaStatus': { input: voidInput, output: sandboxLimaStatusOutputSchema },
  'sandbox.limaPrepare': { input: voidInput, output: sandboxLimaStatusOutputSchema },

  'approvals.list': { input: approvalsListInputSchema, output: approvalsListOutputSchema },
  'approvals.decide': { input: approvalsDecideInputSchema, output: approvalsDecideOutputSchema },
  /** 跨 Bot 委派（D71）：A 侧卡片按 id 读委派行 / 用户在发出卡上取消。 */
  'delegations.get': { input: delegationIdInputSchema, output: delegationGetOutputSchema },
  'handovers.get': { input: handoversGetInputSchema, output: handoversGetOutputSchema },
  'delegations.cancel': { input: delegationIdInputSchema, output: delegationGetOutputSchema },
  'tasks.get': { input: taskIdInputSchema, output: taskGetOutputSchema },
  'tasks.usage': { input: taskIdInputSchema, output: tasksUsageOutputSchema },
  'tasks.active': { input: tasksActiveInputSchema, output: tasksActiveOutputSchema },
  'tasks.activeByBot': {
    input: tasksActiveByBotInputSchema,
    output: tasksActiveByBotOutputSchema,
  },
  'tasks.answer': { input: tasksAnswerInputSchema, output: okOutput },
  'questions.answer': { input: questionsAnswerInputSchema, output: okOutput },
  // D115 任务直注（Bot 详情「任务」tab 与任务详情页注入坞，docs/design/56 §1）。
  'tasks.inject': { input: tasksInjectInputSchema, output: tasksInjectOutputSchema },
  'tasks.listByBot': { input: tasksListByBotInputSchema, output: tasksListByBotOutputSchema },
  'tasks.listByProject': {
    input: tasksListByProjectInputSchema,
    output: tasksListByProjectOutputSchema,
  },
  'effects.list': { input: taskIdInputSchema, output: effectsListOutputSchema },
  'grants.list': { input: grantsListInputSchema, output: grantsListOutputSchema },
  'grants.revoke': { input: grantIdInputSchema, output: okOutput },

  'allowlist.list': { input: voidInput, output: allowlistListOutputSchema },
  'allowlist.add': { input: allowlistAddInputSchema, output: allowlistListOutputSchema },
  'allowlist.update': { input: allowlistUpdateInputSchema, output: allowlistListOutputSchema },
  'allowlist.reset': { input: voidInput, output: allowlistListOutputSchema },

  'permissions.mode.get': {
    input: permissionModeGetInputSchema,
    output: permissionModeOutputSchema,
  },
  'permissions.mode.set': {
    input: permissionModeSetInputSchema,
    output: permissionModeOutputSchema,
  },

  'workdirs.list': { input: voidInput, output: workdirsListOutputSchema },
  'workdirs.get': { input: workdirsGetInputSchema, output: workdirsGetOutputSchema },
  'workdirs.bindings': { input: workdirsBindingsInputSchema, output: workdirsBindingsOutputSchema },
  'workdirs.select': { input: workdirsSelectInputSchema, output: workdirsSelectOutputSchema },
  'workdirs.unbind': { input: workdirsUnbindInputSchema, output: okOutput },
  'workdirs.update': { input: workdirsUpdateInputSchema, output: workdirsGetOutputSchema },
  'workdirs.remove': { input: workdirsRemoveInputSchema, output: okOutput },
  'workdirs.diff': { input: workdirsDiffInputSchema, output: workdirsDiffOutputSchema },
  'workdirs.revert': { input: workdirsRevertInputSchema, output: workdirsRevertOutputSchema },
  'workdirs.revokeLease': {
    input: workdirsRevokeLeaseInputSchema,
    output: workdirsRevokeLeaseOutputSchema,
  },

  'git.status': { input: gitStatusInputSchema, output: gitStatusOutputSchema },
  'git.diff': { input: gitDiffInputSchema, output: gitDiffOutputSchema },
  'git.log': { input: gitLogInputSchema, output: gitLogOutputSchema },
  'git.commitFiles': { input: gitCommitFilesInputSchema, output: gitCommitFilesOutputSchema },
  'git.commitDiff': { input: gitCommitDiffInputSchema, output: gitCommitDiffOutputSchema },
  'git.stage': { input: gitStageInputSchema, output: gitStageOutputSchema },
  'git.unstage': { input: gitUnstageInputSchema, output: gitUnstageOutputSchema },
  'git.discard': { input: gitDiscardInputSchema, output: gitDiscardOutputSchema },
  'git.commit': { input: gitCommitInputSchema, output: gitCommitOutputSchema },
  'git.branches': { input: gitBranchesInputSchema, output: gitBranchesOutputSchema },
  'git.tags': { input: gitTagsInputSchema, output: gitTagsOutputSchema },
  'git.remotes': { input: gitRemotesInputSchema, output: gitRemotesOutputSchema },
  'git.stashes': { input: gitStashesInputSchema, output: gitStashesOutputSchema },
  'git.checkout': { input: gitCheckoutInputSchema, output: gitCheckoutOutputSchema },
  'git.pull': { input: gitPullInputSchema, output: gitPullOutputSchema },
  'git.push': { input: gitPushInputSchema, output: gitPushOutputSchema },
  'git.fetch': { input: gitFetchInputSchema, output: gitFetchOutputSchema },
  'git.branchCreate': { input: gitBranchCreateInputSchema, output: gitBranchCreateOutputSchema },
  'git.branchDelete': { input: gitBranchDeleteInputSchema, output: gitBranchDeleteOutputSchema },
  'git.branchRename': { input: gitBranchRenameInputSchema, output: gitBranchRenameOutputSchema },
  'git.undoCommit': { input: gitUndoCommitInputSchema, output: gitUndoCommitOutputSchema },
  'git.remoteAdd': { input: gitRemoteAddInputSchema, output: gitRemoteAddOutputSchema },
  'git.remoteSetUrl': { input: gitRemoteSetUrlInputSchema, output: gitRemoteSetUrlOutputSchema },
  'git.remoteRemove': { input: gitRemoteRemoveInputSchema, output: gitRemoteRemoveOutputSchema },
  'git.stashPush': { input: gitStashPushInputSchema, output: gitStashPushOutputSchema },
  'git.stashApply': { input: gitStashApplyInputSchema, output: gitStashApplyOutputSchema },
  'git.stashDrop': { input: gitStashDropInputSchema, output: gitStashDropOutputSchema },
  'git.stashDropAll': { input: gitStashDropAllInputSchema, output: gitStashDropAllOutputSchema },
  'git.tagCreate': { input: gitTagCreateInputSchema, output: gitTagCreateOutputSchema },
  'git.tagDelete': { input: gitTagDeleteInputSchema, output: gitTagDeleteOutputSchema },
  'git.pushTags': { input: gitPushTagsInputSchema, output: gitPushTagsOutputSchema },
  'git.merge': { input: gitMergeInputSchema, output: gitMergeOutputSchema },
  'git.rebase': { input: gitRebaseInputSchema, output: gitRebaseOutputSchema },
  'git.rebaseAbort': { input: gitRebaseAbortInputSchema, output: gitRebaseAbortOutputSchema },
  'git.branchDeleteRemote': {
    input: gitBranchDeleteRemoteInputSchema,
    output: gitBranchDeleteRemoteOutputSchema,
  },
  'git.tagDeleteRemote': {
    input: gitTagDeleteRemoteInputSchema,
    output: gitTagDeleteRemoteOutputSchema,
  },
  'git.tagListRemote': {
    input: gitTagListRemoteInputSchema,
    output: gitTagListRemoteOutputSchema,
  },
  'git.worktreeCreate': {
    input: gitWorktreeCreateInputSchema,
    output: gitWorktreeCreateOutputSchema,
  },

  'environment.list': { input: voidInput, output: environmentListOutputSchema },
  'environment.remove': { input: environmentInstallIdInputSchema, output: okOutput },
  /** Re-runs the health check and returns the refreshed list. */
  'environment.recheck': { input: voidInput, output: environmentListOutputSchema },
  /** Settings-page reinstall of a failed/removed install (user-initiated). */
  'environment.reinstall': {
    input: environmentInstallIdInputSchema,
    output: environmentReinstallOutputSchema,
  },

  /**
   * 外部智能体（D72）。enable / login 的安装与登录在后台进行，进度与结果经
   * `agent.status` 事件推送（RPC 超时 60 s 内立即返回当前视图）。
   */
  'agents.catalog': { input: voidInput, output: agentsCatalogOutputSchema },
  'agents.list': { input: voidInput, output: agentsListOutputSchema },
  'agents.enable': { input: agentsEnableInputSchema, output: agentOutputSchema },
  'agents.disable': { input: agentsConfirmInputSchema, output: agentsAffectingOutputSchema },
  'agents.uninstall': { input: agentsConfirmInputSchema, output: agentsAffectingOutputSchema },
  'agents.login': { input: agentsLoginInputSchema, output: agentOutputSchema },
  'agents.logout': { input: agentsLogoutInputSchema, output: agentOutputSchema },
  'agents.test': { input: agentIdInputSchema, output: agentsTestOutputSchema },
  'agents.options': { input: agentsOptionsInputSchema, output: agentsOptionsOutputSchema },
  'agents.efforts': { input: agentsEffortsInputSchema, output: agentsEffortsOutputSchema },
  'agents.configure': { input: agentsConfigureInputSchema, output: agentOutputSchema },

  'memory.list': { input: memoryListInputSchema, output: memoryListOutputSchema },
  'memory.update': { input: memoryUpdateInputSchema, output: memoryListOutputSchema },
  'memory.retract': { input: memoryRetractInputSchema, output: memoryListOutputSchema },

  'profile.list': { input: voidInput, output: profileListOutputSchema },
  'profile.update': { input: profileUpdateInputSchema, output: profileListOutputSchema },
  'profile.retract': { input: profileRetractInputSchema, output: profileListOutputSchema },
  'profile.card': { input: voidInput, output: profileCardOutputSchema },

  'usage.summary': { input: usageSummaryInputSchema, output: usageSummaryOutputSchema },
  'usage.stats': { input: usageStatsInputSchema, output: usageStatsOutputSchema },
  'usage.compaction': { input: usageCompactionInputSchema, output: usageCompactionOutputSchema },

  'embedding.status': { input: voidInput, output: embeddingStatusOutputSchema },
  'embedding.configure': {
    input: embeddingConfigureInputSchema,
    output: embeddingStatusOutputSchema,
  },
  /** 设置页「向量来源」的手动下载（用户点击即同意，出参同 reinstall）。 */
  'embedding.download': { input: voidInput, output: environmentReinstallOutputSchema },

  'skills.list': { input: skillsListInputSchema, output: skillsListOutputSchema },
  'skills.import': { input: skillsImportInputSchema, output: skillsImportOutputSchema },
  'skills.enable': { input: skillsSetNameInputSchema, output: skillsListOutputSchema },
  'skills.disable': { input: skillsSetNameInputSchema, output: skillsListOutputSchema },
  'skills.uninstall': { input: skillsSetNameInputSchema, output: skillsListOutputSchema },
  'skills.history': { input: skillsSetNameInputSchema, output: skillsHistoryOutputSchema },
  'skills.rollback': { input: skillsRollbackInputSchema, output: skillsListOutputSchema },
  'skills.read': { input: skillNameInputSchema, output: skillsReadOutputSchema },
  'skills.purgeMissing': {
    input: skillsPurgeMissingInputSchema,
    output: skillsPurgeMissingOutputSchema,
  },
  'skills.local.list': {
    input: localSkillsListInputSchema,
    output: localSkillsListOutputSchema,
  },
  'skills.local.scan': { input: voidInput, output: localSkillsListOutputSchema },
  'skills.local.setEnabled': {
    input: localSkillSetEnabledInputSchema,
    output: localSkillsListOutputSchema,
  },
  'skills.local.setBots': {
    input: localSkillSetBotsInputSchema,
    output: localSkillsListOutputSchema,
  },
  'skills.local.update': { input: localSkillNameInputSchema, output: localSkillsListOutputSchema },
  'skills.local.forget': { input: localSkillNameInputSchema, output: localSkillsListOutputSchema },

  'wiki.tree': { input: wikiOwnerInputSchema, output: wikiTreeOutputSchema },
  'wiki.page': { input: wikiPageInputSchema, output: wikiPageOutputSchema },
  'wiki.search': { input: wikiSearchInputSchema, output: wikiSearchOutputSchema },
  'wiki.history': { input: wikiOwnerInputSchema, output: wikiHistoryOutputSchema },
  'wiki.commitTree': { input: wikiCommitInputSchema, output: wikiCommitTreeOutputSchema },
  'wiki.commitPage': { input: wikiCommitPageInputSchema, output: wikiCommitPageOutputSchema },
  'wiki.rollback': { input: wikiRollbackInputSchema, output: wikiRollbackOutputSchema },
  'wiki.deletePage': { input: wikiDeletePageInputSchema, output: wikiDeletePageOutputSchema },
  'wiki.sources': { input: wikiOwnerInputSchema, output: wikiSourcesOutputSchema },
  'wiki.addSource': { input: wikiAddSourceInputSchema, output: wikiAddSourceOutputSchema },
  'wiki.deleteSource': { input: wikiDeleteSourceInputSchema, output: wikiDeleteSourceOutputSchema },

  'schedules.list': { input: schedulesListInputSchema, output: schedulesListOutputSchema },
  'schedules.cancel': { input: schedulesCancelInputSchema, output: schedulesCancelOutputSchema },
  'schedules.acceptOffer': {
    input: schedulesOfferInputSchema,
    output: schedulesAcceptOfferOutputSchema,
  },
  'schedules.declineOffer': {
    input: schedulesOfferInputSchema,
    output: schedulesDeclineOfferOutputSchema,
  },

  // D90 工作台：事项（派给 Bot / 项目组，到点由宿主代发）与备忘。
  'todos.list': { input: todosListInputSchema, output: todosListOutputSchema },
  'todos.get': { input: todosIdInputSchema, output: todosGetOutputSchema },
  'todos.create': { input: todosCreateInputSchema, output: todosWriteOutputSchema },
  'todos.update': { input: todosUpdateInputSchema, output: todosWriteOutputSchema },
  'todos.start': { input: todosIdInputSchema, output: todosTransitionOutputSchema },
  'todos.complete': { input: todosIdInputSchema, output: todosTransitionOutputSchema },
  'todos.cancel': { input: todosIdInputSchema, output: todosTransitionOutputSchema },
  'todos.reopen': { input: todosIdInputSchema, output: todosTransitionOutputSchema },
  'board.get': { input: boardGetInputSchema, output: boardGetOutputSchema },
  'board.summary': { input: boardSummaryInputSchema, output: boardSummaryOutputSchema },
  'board.columns.create': {
    input: boardColumnsCreateInputSchema,
    output: boardColumnOutputSchema,
  },
  'board.columns.update': {
    input: boardColumnsUpdateInputSchema,
    output: boardColumnOutputSchema,
  },
  'board.columns.move': {
    input: boardColumnsMoveInputSchema,
    output: boardColumnsOutputSchema,
  },
  'board.columns.delete': {
    input: boardColumnsDeleteInputSchema,
    output: boardEmptyOutputSchema,
  },
  'board.cards.create': { input: boardCardsCreateInputSchema, output: boardCardOutputSchema },
  'board.cards.update': { input: boardCardsUpdateInputSchema, output: boardCardOutputSchema },
  'board.cards.move': { input: boardCardsMoveInputSchema, output: boardCardsMoveOutputSchema },
  'board.cards.assign': {
    input: boardCardsAssignInputSchema,
    output: boardCardWarningsOutputSchema,
  },
  'board.cards.schedule': {
    input: boardCardsScheduleInputSchema,
    output: boardCardWarningsOutputSchema,
  },
  'board.cards.start': { input: boardCardIdInputSchema, output: boardCardOutputSchema },
  'board.cards.complete': { input: boardCardIdInputSchema, output: boardCardOutputSchema },
  'board.cards.cancel': { input: boardCardIdInputSchema, output: boardCardOutputSchema },
  'board.cards.reopen': { input: boardCardIdInputSchema, output: boardCardOutputSchema },
  'board.cards.delete': { input: boardCardIdInputSchema, output: boardEmptyOutputSchema },
  'board.cards.conversation': {
    input: boardCardIdInputSchema,
    output: boardCardsConversationOutputSchema,
  },
  'memos.list': { input: memosListInputSchema, output: memosListOutputSchema },
  'memos.create': { input: memosCreateInputSchema, output: memosMemoOutputSchema },
  'memos.update': { input: memosUpdateInputSchema, output: memosMemoOutputSchema },
  'memos.delete': { input: memosIdInputSchema, output: memosMemoOutputSchema },
  'memos.restore': { input: memosIdInputSchema, output: memosMemoOutputSchema },
  'memos.groups.create': { input: memosGroupsCreateInputSchema, output: memosGroupOutputSchema },
  'memos.groups.rename': { input: memosGroupsRenameInputSchema, output: memosGroupOutputSchema },
  'memos.groups.move': { input: memosGroupsMoveInputSchema, output: memosGroupOutputSchema },
  'memos.groups.delete': { input: memosGroupsDeleteInputSchema, output: okOutputSchema },
  'memos.move': { input: memosMoveInputSchema, output: memosMoveOutputSchema },
  'checklist.list': { input: checklistListInputSchema, output: checklistListOutputSchema },
  'checklist.create': { input: checklistCreateInputSchema, output: checklistItemOutputSchema },
  'checklist.update': { input: checklistUpdateInputSchema, output: checklistItemOutputSchema },
  'checklist.setDone': {
    input: checklistSetDoneInputSchema,
    output: checklistItemOutputSchema,
  },
  'checklist.delete': { input: checklistIdInputSchema, output: checklistItemOutputSchema },
  'checklist.addFeedback': {
    input: checklistAddFeedbackInputSchema,
    output: checklistAddFeedbackOutputSchema,
  },
  'checklist.listFeedback': {
    input: checklistListFeedbackInputSchema,
    output: checklistListFeedbackOutputSchema,
  },
  'okr.list': { input: okrListInputSchema, output: okrListOutputSchema },
  'okr.create': { input: okrCreateInputSchema, output: okrGoalOutputSchema },
  'okr.update': { input: okrUpdateInputSchema, output: okrGoalOutputSchema },
  'okr.delete': { input: okrGoalIdInputSchema, output: okrGoalOutputSchema },
  'okr.addKeyResult': { input: okrAddKeyResultInputSchema, output: okrGoalOutputSchema },
  'okr.updateKeyResult': {
    input: okrUpdateKeyResultInputSchema,
    output: okrGoalOutputSchema,
  },
  'okr.deleteKeyResult': {
    input: okrDeleteKeyResultInputSchema,
    output: okrGoalOutputSchema,
  },
  'todos.move': { input: todosMoveInputSchema, output: todosMoveOutputSchema },

  // W7 确定性监看：右侧面板列表与对话内监看卡。
  'watches.list': { input: watchesListInputSchema, output: watchesListOutputSchema },
  'watches.get': { input: watchIdInputSchema, output: watchGetOutputSchema },
  'watches.pause': { input: watchIdInputSchema, output: watchMutateOutputSchema },
  'watches.resume': { input: watchIdInputSchema, output: watchMutateOutputSchema },
  'watches.stop': { input: watchIdInputSchema, output: watchMutateOutputSchema },
  // D146：条件触发器（面板与卡片）。
  'triggers.list': { input: triggersListInputSchema, output: triggersListOutputSchema },
  'triggers.get': { input: triggerIdInputSchema, output: triggerGetOutputSchema },
  'triggers.pause': { input: triggerIdInputSchema, output: triggerMutateOutputSchema },
  'triggers.resume': { input: triggerIdInputSchema, output: triggerMutateOutputSchema },
  'triggers.cancel': { input: triggerIdInputSchema, output: triggerMutateOutputSchema },
  'stickies.list': { input: stickiesListInputSchema, output: stickiesListOutputSchema },
  'stickies.create': { input: stickiesCreateInputSchema, output: stickiesCreateOutputSchema },
  'stickies.update': { input: stickiesUpdateInputSchema, output: stickiesUpdateOutputSchema },
  'stickies.delete': { input: stickiesDeleteInputSchema, output: stickiesDeleteOutputSchema },
  // 左栏对话分组（design/12「对话分组」）：读 + 语义化写入，写入后回全量投影。
  'sidebar.get': { input: sidebarGetInputSchema, output: sidebarLayoutOutputSchema },
  'sidebar.sections.create': {
    input: sidebarSectionsCreateInputSchema,
    output: sidebarSectionsCreateOutputSchema,
  },
  'sidebar.sections.rename': {
    input: sidebarSectionsRenameInputSchema,
    output: sidebarLayoutOutputSchema,
  },
  'sidebar.sections.delete': {
    input: sidebarSectionsDeleteInputSchema,
    output: sidebarLayoutOutputSchema,
  },
  'sidebar.sections.move': {
    input: sidebarSectionsMoveInputSchema,
    output: sidebarLayoutOutputSchema,
  },
  'sidebar.sections.collapse': {
    input: sidebarSectionsCollapseInputSchema,
    output: sidebarLayoutOutputSchema,
  },
  'sidebar.assign': { input: sidebarAssignInputSchema, output: sidebarLayoutOutputSchema },
  'sidebar.unassign': { input: sidebarUnassignInputSchema, output: sidebarLayoutOutputSchema },
  'sidebar.pin': { input: sidebarPinInputSchema, output: sidebarLayoutOutputSchema },
  'sidebar.import': { input: sidebarImportInputSchema, output: sidebarImportOutputSchema },
  'sidebar.setBotLeader': {
    input: sidebarSetBotLeaderInputSchema,
    output: sidebarSetBotLeaderOutputSchema,
  },
  'sidebar.botGroup': {
    input: sidebarBotGroupInputSchema,
    output: sidebarBotGroupOutputSchema,
  },
  'sidebar.connect.sync': {
    input: sidebarConnectSyncInputSchema,
    output: sidebarLayoutOutputSchema,
  },
  'sidebar.connect.assign': {
    input: sidebarConnectAssignInputSchema,
    output: sidebarLayoutOutputSchema,
  },
  // D94: share.targets / share.consume are platform methods (port B, main → core);
  // share.failed.* are app methods (port A, renderer → core).
  'share.targets': { input: voidInput, output: shareTargetsOutputSchema },
  'share.consume': { input: shareConsumeInputSchema, output: shareConsumeOutputSchema },
  'share.failed.list': { input: shareFailedListInputSchema, output: shareFailedListOutputSchema },
  'share.failed.retry': {
    input: shareFailedRetryInputSchema,
    output: shareFailedRetryOutputSchema,
  },
  'share.failed.discard': { input: shareFailedDiscardInputSchema, output: okOutput },

  // T7 桌面融合视图：凭据与多账号管理 + 桥接启停（桌面主进程实现，preload 桥到
  // ipcMain；core / web 端不实现，名称登记在 PLATFORM_RPC_METHODS）。
  'platform.teamServers.list': {
    input: voidInput,
    output: platformTeamServersListOutputSchema,
  },
  'platform.teamServers.add': {
    input: platformTeamServersAddInputSchema,
    output: platformTeamServersAddOutputSchema,
  },
  'platform.teamServers.remove': {
    input: platformTeamServersServerHashInputSchema,
    output: okOutput,
  },
  'platform.teamServers.login': {
    input: platformTeamServersLoginInputSchema,
    output: platformTeamServersLoginOutputSchema,
  },
  'platform.teamServers.logout': {
    input: platformTeamServersServerHashInputSchema,
    output: okOutput,
  },
  'platform.teamServers.switchAccount': {
    input: platformTeamServersSwitchAccountInputSchema,
    output: okOutput,
  },
  'platform.teamServers.rename': {
    input: platformTeamServersRenameInputSchema,
    output: okOutput,
  },
  'platform.teamServers.setEnabled': {
    input: platformTeamServersSetEnabledInputSchema,
    output: okOutput,
  },
  'platform.teamServers.connect': {
    input: platformTeamServersServerHashInputSchema,
    output: okOutput,
  },
  'platform.teamServers.disconnect': {
    input: platformTeamServersServerHashInputSchema,
    output: okOutput,
  },
  'platform.teamServers.probe': {
    input: platformTeamServersProbeInputSchema,
    output: platformTeamServersProbeOutputSchema,
  },

  // T8 客户端本地缓存（62.10 D136）：桌面主进程实现（分区整库加密 + 附件 AEAD
  // + LRU）；web 端不实现（渲染层 IndexedDB 适配器同接口），core 不实现。
  'platform.teamCache.open': {
    input: platformTeamCacheOpenInputSchema,
    output: platformTeamCacheOpenOutputSchema,
  },
  'platform.teamCache.close': {
    input: platformTeamCacheCloseInputSchema,
    output: platformTeamCacheCloseOutputSchema,
  },
  'platform.teamCache.putConversations': {
    input: platformTeamCachePutConversationsInputSchema,
    output: platformTeamCachePutConversationsOutputSchema,
  },
  'platform.teamCache.putMessages': {
    input: platformTeamCachePutMessagesInputSchema,
    output: platformTeamCachePutMessagesOutputSchema,
  },
  'platform.teamCache.getConversations': {
    input: platformTeamCacheGetConversationsInputSchema,
    output: platformTeamCacheGetConversationsOutputSchema,
  },
  'platform.teamCache.getMessages': {
    input: platformTeamCacheGetMessagesInputSchema,
    output: platformTeamCacheGetMessagesOutputSchema,
  },
  'platform.teamCache.putAttachment': {
    input: platformTeamCachePutAttachmentInputSchema,
    output: platformTeamCachePutAttachmentOutputSchema,
  },
  'platform.teamCache.getAttachment': {
    input: platformTeamCacheGetAttachmentInputSchema,
    output: platformTeamCacheGetAttachmentOutputSchema,
  },
  'platform.teamCache.clearPartition': {
    input: platformTeamCacheClearPartitionInputSchema,
    output: platformTeamCacheClearPartitionOutputSchema,
  },
  'platform.teamCache.clearServer': {
    input: platformTeamCacheClearServerInputSchema,
    output: platformTeamCacheClearServerOutputSchema,
  },
  // 设置卡（T8 步骤 5）：占用读数与附件上限（prefs.json，非敏感不入设置目录）。
  'platform.teamCache.usage': {
    input: platformTeamCacheUsageInputSchema,
    output: platformTeamCacheUsageOutputSchema,
  },
  'platform.teamCache.setAttachmentLimit': {
    input: platformTeamCacheSetAttachmentLimitInputSchema,
    output: platformTeamCacheSetAttachmentLimitOutputSchema,
  },

  // D96 远程遥控：全部 app 方法（本机与远程端点功能对等，同一 handlers）。
  'remote.status': { input: voidInput, output: remoteStatusOutputSchema },
  'remote.createPairing': { input: voidInput, output: remoteCreatePairingOutputSchema },
  'remote.confirmPairing': {
    input: remoteConfirmPairingInputSchema,
    output: remoteConfirmPairingOutputSchema,
  },
  'remote.revokeDevice': {
    input: remoteRevokeDeviceInputSchema,
    output: remoteRevokeDeviceOutputSchema,
  },
  'remote.devices': { input: voidInput, output: remoteDevicesOutputSchema },
  'remote.config.get': { input: voidInput, output: remoteConfigGetOutputSchema },
  'remote.config.set': { input: remoteConfigSetInputSchema, output: remoteConfigSetOutputSchema },
  'remote.registerPushToken': {
    input: remotePushTokenRegistrationSchema,
    output: remoteRegisterPushTokenOutputSchema,
  },

  // 多客户端协作（D119）：在线状态只存在 core 内存，不落库。
  'collab.presence.update': {
    input: collabPresenceUpdateInputSchema,
    output: okOutput,
  },
  'collab.presence.leave': {
    input: collabPresenceLeaveInputSchema,
    output: okOutput,
  },
  'collab.presence.list': {
    input: collabPresenceListInputSchema,
    output: collabPresenceListOutputSchema,
  },
  // 多客户端共享草稿（D120）：单写者租约 + 版本化整份快照。
  'collab.draft.get': {
    input: collabDraftGetInputSchema,
    output: collabDraftGetOutputSchema,
  },
  'collab.draft.claim': {
    input: collabDraftClaimInputSchema,
    output: collabDraftClaimOutputSchema,
  },
  'collab.draft.update': {
    input: collabDraftUpdateInputSchema,
    output: collabDraftUpdateOutputSchema,
  },
  'collab.draft.release': {
    input: collabDraftReleaseInputSchema,
    output: okOutput,
  },
  'collab.draft.send': {
    input: collabDraftSendInputSchema,
    output: messagesSendOutputSchema,
  },

  'mail.accounts.list': { input: voidInput, output: mailAccountsListOutputSchema },
  'mail.accounts.get': { input: mailAccountIdInputSchema, output: mailAccountGetOutputSchema },
  'mail.accounts.update': {
    input: mailAccountUpdateInputSchema,
    output: mailAccountGetOutputSchema,
  },
  'mail.accounts.delete': { input: mailAccountIdInputSchema, output: okOutput },
  'mail.accounts.setBots': {
    input: mailAccountSetBotsInputSchema,
    output: mailAccountGetOutputSchema,
  },
  'mail.bots.setAccounts': { input: mailBotSetAccountsInputSchema, output: okOutput },
  'mail.accounts.pause': { input: mailAccountIdInputSchema, output: mailAccountGetOutputSchema },
  'mail.accounts.resume': { input: mailAccountIdInputSchema, output: mailAccountGetOutputSchema },
  'mail.bindings.resume': {
    input: mailBindingResumeInputSchema,
    output: mailAccountGetOutputSchema,
  },

  // D107（54 号文档）：IM 通道。扫码建号两步走（create → poll confirmed 后由
  // core 落账号行 + token 入 secrets）；setBots 是绑定（绑定即入站），
  // bindings.setForward 是「同步消息到此微信」开关（D111）。
  'im.accounts.list': { input: voidInput, output: imAccountsListOutputSchema },
  'im.accounts.create': {
    input: z.object({ pluginId: z.string().min(1), sessionKey: z.string().min(1) }),
    output: imAccountGetOutputSchema,
  },
  'im.accounts.reauthorize': {
    input: z.object({ id: z.string().min(1), sessionKey: z.string().min(1) }),
    output: okOutput,
  },
  'im.accounts.delete': { input: imAccountIdInputSchema, output: okOutput },
  'im.accounts.setBots': { input: imAccountSetBotsInputSchema, output: okOutput },
  'im.bindings.setForward': { input: imBindingSetForwardInputSchema, output: okOutput },
  'im.login.qrcode.create': {
    input: imQrcodeCreateInputSchema,
    output: imQrcodeCreateOutputSchema,
  },
  'im.login.qrcode.poll': { input: imQrcodePollInputSchema, output: imQrcodePollOutputSchema },

  // P11: served by the main process (browser-host) on port B — see the
  // PlatformRpcMethods / BrowserRpcMethods types below.
  'browser.ensurePage': {
    input: browserEnsurePageInputSchema,
    output: browserEnsurePageOutputSchema,
  },
  'browser.navigate': { input: browserNavigateInputSchema, output: browserNavigateOutputSchema },
  'browser.snapshot': { input: browserPairInputSchema, output: browserSnapshotOutputSchema },
  'browser.click': { input: browserClickInputSchema, output: browserActionOutputSchema },
  'browser.type': { input: browserTypeInputSchema, output: browserActionOutputSchema },
  'browser.press': { input: browserPressInputSchema, output: browserActionOutputSchema },
  'browser.scroll': { input: browserScrollInputSchema, output: browserActionOutputSchema },
  'browser.screenshot': { input: browserPairInputSchema, output: browserScreenshotOutputSchema },
  'browser.back': { input: browserPairInputSchema, output: browserActionOutputSchema },
  'browser.close': { input: browserCloseInputSchema, output: okOutput },
  'browser.setNetworkContext': {
    input: browserSetNetworkContextInputSchema,
    output: okOutput,
  },
  'browser.clearBotData': { input: browserClearBotDataInputSchema, output: okOutput },
  'browser.closeBotPages': { input: browserCloseBotPagesInputSchema, output: okOutput },
  'browser.clearProfileData': { input: browserClearProfileDataInputSchema, output: okOutput },
  'browser.clearBotBrowserData': {
    input: browserClearBotBrowserDataInputSchema,
    output: okOutput,
  },
  // W7: the watch checker's background page (fetch the text, close the page).
  'browser.fetchText': { input: browserFetchTextInputSchema, output: browserFetchTextOutputSchema },
  // 真实浏览器可选驱动（main 进程在端口 B 实现；core 按设置路由到 realBrowser.*）。
  'realBrowser.ensurePage': {
    input: realBrowserEnsurePageInputSchema,
    output: browserEnsurePageOutputSchema,
  },
  'realBrowser.navigate': {
    input: browserNavigateInputSchema,
    output: browserNavigateOutputSchema,
  },
  'realBrowser.snapshot': {
    input: browserPairInputSchema,
    output: browserSnapshotOutputSchema,
  },
  'realBrowser.click': {
    input: browserClickInputSchema,
    output: browserActionOutputSchema,
  },
  'realBrowser.type': {
    input: browserTypeInputSchema,
    output: browserActionOutputSchema,
  },
  'realBrowser.press': {
    input: browserPressInputSchema,
    output: browserActionOutputSchema,
  },
  'realBrowser.scroll': {
    input: browserScrollInputSchema,
    output: browserActionOutputSchema,
  },
  'realBrowser.screenshot': {
    input: browserPairInputSchema,
    output: browserScreenshotOutputSchema,
  },
  'realBrowser.back': {
    input: browserPairInputSchema,
    output: browserActionOutputSchema,
  },
  'realBrowser.close': { input: browserCloseInputSchema, output: okOutput },
  'realBrowser.setNetworkContext': {
    input: browserSetNetworkContextInputSchema,
    output: okOutput,
  },
  'realBrowser.clearBotData': { input: browserClearBotDataInputSchema, output: okOutput },
  'realBrowser.closeBotPages': { input: browserCloseBotPagesInputSchema, output: okOutput },
  'realBrowser.clearProfileData': {
    input: browserClearProfileDataInputSchema,
    output: okOutput,
  },
  'realBrowser.clearBotBrowserData': {
    input: browserClearBotBrowserDataInputSchema,
    output: okOutput,
  },
  'realBrowser.relayStatus': {
    input: realBrowserRelayStatusInputSchema,
    output: realBrowserRelayStatusOutputSchema,
  },
  'realBrowser.createPairing': {
    input: realBrowserCreatePairingInputSchema,
    output: realBrowserCreatePairingOutputSchema,
  },
  'realBrowser.resetPairing': {
    input: realBrowserResetPairingInputSchema,
    output: realBrowserResetPairingOutputSchema,
  },
  'realBrowser.ensureStarted': {
    input: realBrowserEnsureStartedInputSchema,
    output: realBrowserEnsureStartedOutputSchema,
  },
  // 真实浏览器设置卡（renderer → core）：转调端口 B 的 realBrowser.* 控制面。
  'browserReal.status': { input: voidInput, output: realBrowserRelayStatusOutputSchema },
  'browserReal.createPairing': {
    input: voidInput,
    output: realBrowserCreatePairingOutputSchema,
  },
  'browserReal.resetPairing': { input: voidInput, output: realBrowserResetPairingOutputSchema },
  // W8: served by the core on port B (the main process reports a handback).
  'browser.controlReturned': {
    input: browserControlReturnedInputSchema,
    output: browserControlReturnedOutputSchema,
  },

  // D105: served by the main process on port B (like browser.*) — see the
  // ComputerRpcMethods type below. Not in APP_METHODS.
  'computer.invoke': { input: computerInvokeInputSchema, output: computerInvokeOutputSchema },
  'computer.capabilities': {
    input: voidInput,
    output: computerCapabilitiesOutputSchema,
  },
  'computer.permissionsStatus': {
    input: voidInput,
    output: computerPermissionsStatusOutputSchema,
  },
  'computer.permissionsOpen': {
    input: computerPermissionsOpenInputSchema,
    output: okOutput,
  },
  'computer.stop': { input: computerStopInputSchema, output: computerStopOutputSchema },
  // 电源控制（docs/design/70-macos-power-helper.md）：core 经端口 B 调主进程执行
  // 白名单电源动作（macOS helper / Windows shutdown.exe / Linux systemd-logind）；
  // 状态 / 安装 / 卸载仅走主进程 IPC。
  'powerControl.invoke': { input: powerInvokeInputSchema, output: powerInvokeOutputSchema },
  // 跨实例 Bot 发现（团队目录）：core 经端口 B 向主进程要「已连接团队服务器当前成员
  // 可见」的 Bot 名片（list_bots 的额外来源）；纯 web 端点无此方法（未绑定既空）。
  'teamDirectory.listBots': { input: voidInput, output: teamDirectoryListBotsOutputSchema },
  // 跨实例委派（本地 Bot ↔ 团队服务器 Bot）：正向端口 B 方法（core 经主进程找团队
  // 连接调成员 RPC），反向 / 状态由 core 侧平台方法 teamDelegation.* 承担。
  'teamDirectory.delegate': {
    input: teamDirectoryDelegateInputSchema,
    output: teamDirectoryDelegateOutputSchema,
  },
  'teamDirectory.cancelDelegation': {
    input: teamDirectoryCancelInputSchema,
    output: okOutput,
  },
  'teamDirectory.delegationStatus': {
    input: teamDirectoryStatusInputSchema,
    output: teamDirectoryStatusOutputSchema,
  },
  // 跨实例自由对话（双向 message_bot）：正向端口 B 方法（core 经主进程调成员 RPC）。
  'teamDirectory.messageBot': {
    input: teamDirectoryMessageBotInputSchema,
    output: teamDirectoryMessageBotOutputSchema,
  },
  // 跨实例委派平台方法（端口 B，主进程 → core）：团队事件结果回写 / 重连对账 /
  // 反向请求执行与取消 / 本机 Bot 名册快照。
  'teamDelegation.update': {
    input: teamDelegationUpdateInputSchema,
    output: okOutput,
  },
  'teamDelegation.pending': {
    input: teamDelegationPendingInputSchema,
    output: teamDelegationPendingOutputSchema,
  },
  'teamDelegation.inbound': {
    input: teamDelegationInboundInputSchema,
    output: teamDelegationInboundOutputSchema,
  },
  'teamDelegation.inboundCancel': {
    input: teamDelegationInboundCancelInputSchema,
    output: okOutput,
  },
  'teamDelegation.localBots': { input: voidInput, output: teamDelegationLocalBotsOutputSchema },
  // 跨实例自由对话（端口 B，主进程 → core）：团队事件 team.localMessage 入站。
  'teamMessage.inbound': {
    input: teamMessageInboundInputSchema,
    output: teamMessageInboundOutputSchema,
  },

  // W8 共享浏览器资料（renderer → core）。
  'browserProfiles.list': { input: voidInput, output: browserProfilesListOutputSchema },
  'browserProfiles.create': {
    input: browserProfilesCreateInputSchema,
    output: browserProfilesCreateOutputSchema,
  },
  'browserProfiles.rename': {
    input: browserProfilesRenameInputSchema,
    output: browserProfilesMutateOutputSchema,
  },
  'browserProfiles.delete': {
    input: browserProfileIdInputSchema,
    output: browserProfilesMutateOutputSchema,
  },
  'browserProfiles.clear': {
    input: browserProfileIdInputSchema,
    output: browserProfilesMutateOutputSchema,
  },
  // D73: served by the main process on port B (like browser.*); core calls it to
  // open the system browser for OAuth consent. Not in APP_METHODS.
  'shell.openExternal': {
    input: shellOpenExternalInputSchema,
    output: shellOpenExternalOutputSchema,
  },
  // D87 P3b: served by the main process on port B; core's widget authoring loop runs a
  // widget in the hidden preview window (S2). Not in APP_METHODS.
  'widgetPreview.run': {
    input: widgetPreviewRunInputSchema,
    output: widgetPreviewRunOutputSchema,
  },

  // --- plugins (D104, docs/design/51-plugin-system.md §8) ------------------------
  'plugins.list': { input: voidInput, output: pluginsListOutputSchema },
  'plugins.inspect': { input: pluginsInspectInputSchema, output: pluginInspectOutputSchema },
  'plugins.install': { input: pluginsInstallInputSchema, output: pluginsInstallOutputSchema },
  'plugins.setEnabled': {
    input: pluginsSetEnabledInputSchema,
    output: pluginsSetEnabledOutputSchema,
  },
  'plugins.uninstall': { input: pluginsUninstallInputSchema, output: okOutput },
  'plugins.update': { input: pluginsUpdateInputSchema, output: pluginsUpdateOutputSchema },
  'plugins.marketplace.list': {
    input: voidInput,
    output: pluginsMarketplaceListOutputSchema,
  },
  'plugins.marketplace.refresh': {
    input: voidInput,
    output: pluginsMarketplaceRefreshOutputSchema,
  },
  'plugins.marketplace.detail': {
    input: pluginsMarketplaceDetailInputSchema,
    output: pluginsMarketplaceDetailOutputSchema,
  },
  'plugins.marketplace.search': {
    input: pluginsMarketplaceSearchInputSchema,
    output: pluginsMarketplaceSearchOutputSchema,
  },
  'plugins.submission.precheck': {
    input: pluginsSubmissionPrecheckInputSchema,
    output: pluginsSubmissionPrecheckOutputSchema,
  },
  // 本地待投稿条目（设置 → KepCup Connect → 我的插件 → 待投稿）：列表 / 新建或重新选择文件并后台预审 / 删除。
  'plugins.submission.drafts.list': {
    input: voidInput,
    output: pluginsSubmissionDraftsListOutputSchema,
  },
  'plugins.submission.drafts.start': {
    input: pluginsSubmissionDraftStartInputSchema,
    output: pluginsSubmissionDraftStartOutputSchema,
  },
  'plugins.submission.drafts.remove': {
    input: pluginsSubmissionDraftRemoveInputSchema,
    output: okOutput,
  },
  // D105 P1（todo/plugin-platform README §4.1）：插件配置与实例（通用 CRUD + materializer）。
  'plugins.config.get': {
    input: pluginsConfigGetInputSchema,
    output: pluginsConfigGetOutputSchema,
  },
  'plugins.config.set': { input: pluginsConfigSetInputSchema, output: okOutput },
  'plugins.instances.list': {
    input: pluginsInstancesListInputSchema,
    output: pluginsInstancesListOutputSchema,
  },
  'plugins.instances.create': {
    input: pluginsInstancesCreateInputSchema,
    output: pluginsInstancesCreateOutputSchema,
  },
  'plugins.instances.update': {
    input: pluginsInstancesUpdateInputSchema,
    output: pluginsInstancesUpdateOutputSchema,
  },
  // MCPB 实例登录动作：发码 / 登录两步都走这条（宿主临时拉起该 MCPB 调插件工具）。
  'plugins.instances.login': { input: pluginsInstancesLoginInputSchema, output: okOutput },
  'plugins.instances.delete': { input: pluginsInstancesDeleteInputSchema, output: okOutput },
  'plugins.setBotPlugins': { input: pluginsSetBotPluginsInputSchema, output: okOutput },
  'plugins.enableForBots': { input: pluginsEnableForBotsInputSchema, output: okOutput },
  // D124：能力模型条目（60 号 §3/§5）——已装插件条目全集、Bot 启用条目整集替换、条目级测试。
  'plugins.listCapabilityEntries': {
    input: voidInput,
    output: pluginsListCapabilityEntriesOutputSchema,
  },
  'plugins.setBotCapabilityEntries': {
    input: pluginsSetBotCapabilityEntriesInputSchema,
    output: okOutput,
  },
  'plugins.testCapabilityEntry': {
    input: pluginsTestCapabilityEntryInputSchema,
    output: okOutput,
  },
  // D125 P2：执行型插件运行时状态（状态机 + 最近调用历史）与进程重启。
  'plugins.runtime.list': { input: voidInput, output: pluginsRuntimeListOutputSchema },
  'plugins.runtime.restart': { input: pluginsRuntimeRestartInputSchema, output: okOutput },

  // --- SSH 运维（D152，docs/design/65-ssh-ops.md §5.2 / §6.3 / §9）-------------
  // 主机库存 / 测试连接 / host key 信任（只在设置页发生）/ 跳板链 / Bot 绑定 / 授权。
  // 所有输入都不携带密钥或 publicKey——凭据只在 SecretsService，host key 由 core 重新
  // 探测后自己落库（`sshHostTrustKeyInputSchema` 注释）。
  'ssh.hosts.list': { input: voidInput, output: sshHostsListOutputSchema },
  'ssh.hosts.test': { input: sshHostTestInputSchema, output: sshHostTestOutputSchema },
  'ssh.hosts.trustKey': { input: sshHostTrustKeyInputSchema, output: okOutput },
  'ssh.hosts.replaceKey': { input: sshHostReplaceKeyInputSchema, output: okOutput },
  'ssh.hosts.listKeys': {
    input: sshHostListKeysInputSchema,
    output: sshHostListKeysOutputSchema,
  },
  'ssh.hosts.setJumps': { input: sshHostSetJumpsInputSchema, output: okOutput },
  'ssh.hosts.listJumps': {
    input: sshHostListJumpsInputSchema,
    output: sshHostListJumpsOutputSchema,
  },
  // Phase 5C：只读解析用户显式选择的 ssh_config（host / port / user / IdentityFile
  // 提示；不导入 key / ProxyCommand / StrictHostKeyChecking no / UserKnownHostsFile）。
  'ssh.hosts.parseConfig': {
    input: sshHostParseConfigInputSchema,
    output: sshHostParseConfigOutputSchema,
  },
  'ssh.botHosts.list': { input: sshBotHostsListInputSchema, output: sshBotHostsListOutputSchema },
  'ssh.botHosts.set': { input: sshBotHostsSetInputSchema, output: okOutput },
  'ssh.grants.list': { input: sshGrantsListInputSchema, output: sshGrantsListOutputSchema },
  'ssh.grants.revoke': { input: sshGrantRevokeInputSchema, output: okOutput },
} as const;

export type RpcMethodName = keyof typeof rpcMethodSchemas;

/** Methods served by the core service on port A (renderer). */
export type AppRpcMethods = {
  [K in RpcMethodName]: (input: unknown) => Promise<unknown>;
};

/** Methods served by the core service on port B (main process). */
export type PlatformRpcMethods = {
  'system.shutdown': () => Promise<SystemShutdownOutput>;
  /** powerMonitor bridge (P10): the main process forwards sleep/wake events. */
  'power.resume': () => Promise<{ ok: true }>;
  'power.suspend': () => Promise<{ ok: true }>;
  /** P13 任务 2: in-flight executions for the update gate (never empty = wait). */
  'update.activeRuns': () => Promise<UpdateActiveRunsOutput>;
  /** P13 任务 2: user-confirmed interrupt of all active runs before updating. */
  'update.cancelActive': (input: { reason: string }) => Promise<UpdateCancelActiveOutput>;
  /** W8: the user handed a bot page back (viewer toolbar / close / idle). */
  'browser.controlReturned': (input: {
    botId: string;
    conversationId: string;
    reason: 'button' | 'viewer_closed' | 'idle';
  }) => Promise<{ injected: number }>;
  /** D73 P3 §7.5: the protocol handler fetches a registered MCP App page (HTML + CSP header). */
  'apps.ui.resource': (input: { resourceId: string; host: string }) => Promise<{
    html: string;
    csp: string;
  }>;
  /** D81: the same protocol handler fetches a bot-widget page (host prefix `widget-`). */
  'widgets.ui.resource': (input: { resourceId: string; host: string }) => Promise<{
    html: string;
    csp: string;
  }>;
  /** kepcup-file 协议处理器按会话 token 取目录内文件（完整 WebApp 档，docs/design/47）。 */
  'files.previewResource': (input: { token: string; rel: string }) => Promise<{
    mime: string;
    dataBase64: string;
  }>;
  /**
   * D94 §5.5: 分享目标快照（Bot / 项目组），主进程写进 App Group 供
   * Share Extension 读取。
   */
  'share.targets': () => Promise<ShareTargets>;
  /**
   * D94 §5.5: 消费一个分享批次（主进程把 App Group inbox 移进 core inbox
   * 后调用；只接受 core inbox 前缀下的路径）。
   */
  'share.consume': (input: ShareConsumeInput) => Promise<ShareConsumeOutput>;
};

/** The browser methods the MAIN process serves on port B (P11; W8 adds two). */
export const BROWSER_RPC_METHODS = [
  'browser.ensurePage',
  'browser.navigate',
  'browser.snapshot',
  'browser.click',
  'browser.type',
  'browser.press',
  'browser.scroll',
  'browser.screenshot',
  'browser.back',
  'browser.close',
  'browser.setNetworkContext',
  'browser.clearBotData',
  'browser.closeBotPages',
  'browser.clearProfileData',
  'browser.clearBotBrowserData',
  'browser.fetchText',
] as const satisfies readonly RpcMethodName[];

/** 真实浏览器驱动端口 B 方法（main 进程实现；core 按设置路由到 realBrowser.*）。 */
export const REAL_BROWSER_RPC_METHODS = [
  'realBrowser.ensurePage',
  'realBrowser.navigate',
  'realBrowser.snapshot',
  'realBrowser.click',
  'realBrowser.type',
  'realBrowser.press',
  'realBrowser.scroll',
  'realBrowser.screenshot',
  'realBrowser.back',
  'realBrowser.close',
  'realBrowser.setNetworkContext',
  'realBrowser.clearBotData',
  'realBrowser.closeBotPages',
  'realBrowser.clearProfileData',
  'realBrowser.clearBotBrowserData',
  'realBrowser.relayStatus',
  'realBrowser.createPairing',
  'realBrowser.resetPairing',
  'realBrowser.ensureStarted',
] as const satisfies readonly RpcMethodName[];

/** Methods the MAIN process serves on port B for core's use (D73): system-shell integration. */
export const SHELL_RPC_METHODS = ['shell.openExternal'] as const satisfies readonly RpcMethodName[];

/**
 * The computer-use methods the MAIN process serves on port B (D105,
 * docs/design/52-computer-use.md §3): data plane is a single whitelisted
 * `computer.invoke` passthrough over the sidecar method surface.
 */
export const COMPUTER_RPC_METHODS = [
  'computer.invoke',
  'computer.capabilities',
  'computer.permissionsStatus',
  'computer.permissionsOpen',
  'computer.stop',
] as const satisfies readonly RpcMethodName[];

/**
 * 电源控制（docs/design/70-macos-power-helper.md）：主进程在端口 B 提供的唯一方法
 * （状态 / 安装 / 卸载由设置页直连主进程 IPC，不经 core）。
 */
export const POWER_CONTROL_RPC_METHODS = [
  'powerControl.invoke',
] as const satisfies readonly RpcMethodName[];

/**
 * 团队目录（跨实例 Bot 发现）：主进程在端口 B 提供的唯一方法——遍历已启用的团队
 * 连接，按当前成员调服务端 `bots.list`（服务端已按可见性过滤）后汇总变化名片。
 */
export const TEAM_DIRECTORY_RPC_METHODS = [
  'teamDirectory.listBots',
  'teamDirectory.delegate',
  'teamDirectory.cancelDelegation',
  'teamDirectory.delegationStatus',
  'teamDirectory.messageBot',
] as const satisfies readonly RpcMethodName[];

/** Methods the MAIN process serves on port B for core's use (D87): widget preview (S2). */
export const WIDGET_PREVIEW_RPC_METHODS = [
  'widgetPreview.run',
] as const satisfies readonly RpcMethodName[];

/**
 * Every app RPC method name core serves on port A (the renderer surface). Kept
 * as a literal tuple so `AppMethodName` below is a literal union; the team
 * server's method-policy table classifies this whole list exhaustively at
 * compile time (62-team-server T4, "未归类即拒绝").
 */
export const APP_METHODS = [
  'system.ping',
  'system.info',
  'diagnostics.get',
  'storage.usage',
  'storage.cleanup',
  'settings.get',
  'settings.update',
  'inkcop.health',
  'inkcop.listAgents',
  'settings.items.apply',
  'settings.cards.dismiss',
  'settings.cards.complete',
  'settings.cards.recheck',
  'settings.cards.undo',
  'providers.list',
  'providers.setKey',
  'providers.addKey',
  'providers.removeKeyAt',
  'providers.setKeyMeta',
  'providers.removeKey',
  'providers.test',
  'media.synthesizeSpeech',
  'media.transcribeSpeech',
  'media.rerank',
  'media.understandImage',
  'mcp.test',
  'mcp.setSecret',
  'mcp.removeSecret',
  'mcp.toolRisks',
  'mcp.removeServer',
  'mcpb.inspect',
  'mcpb.install',
  'apps.connect',
  'apps.connect.continue',
  'apps.connect.cancel',
  'apps.connect.confirmTools',
  'apps.catalog.list',
  'apps.localConnectors.list',
  'apps.localConnectors.confirm',
  'apps.localConnectors.reject',
  'apps.localConnectors.remove',
  'apps.skills.offers',
  'apps.skills.install',
  'apps.connections.update',
  'apps.connections.setToolPolicy',
  'apps.connections.tools',
  'apps.connections.reviewTools',
  'apps.connections.grants',
  'apps.grants.revoke',
  'apps.egressSummary',
  'apps.egressClear',
  'apps.tools.approveAfterTest',
  'apps.connections.list',
  'apps.disconnect',
  'apps.setClientCredentials',
  'apps.oauthClients.list',
  'apps.oauthClients.set',
  'apps.oauthClients.remove',
  'apps.flowLog',
  'apps.ui.open',
  'apps.ui.close',
  'apps.ui.callTool',
  'apps.ui.openLink',
  // D81 Bot Widgets：卡片挂载 / 审查 / 能力桥与管理入口（widgets.ui.resource 在 port B）。
  'widgets.ui.open',
  'widgets.ui.close',
  'widgets.ui.source',
  'widgets.ui.poster',
  'widgets.ui.storage',
  'widgets.ui.openLink',
  'widgets.ui.reply',
  'widgets.ui.query',
  'widgets.list',
  'widgets.delete',
  'widgets.publish',
  'widgets.runCard',
  'workflows.list',
  'workflows.get',
  'workflows.run',
  'workflows.delete',
  'workflows.save',
  'workflows.duplicate',
  'workflows.runs',
  'workflows.versions',
  'workflows.versionGet',
  'workflows.restoreVersion',
  'workflows.export',
  'workflows.import',
  'present.listReports',
  'microApps.preflight',
  'microApps.ai.chat',
  'microApps.ai.sessionCreate',
  'microApps.ai.sessionSend',
  'microApps.ai.sessionHistory',
  'microApps.ai.sessionReset',
  'microApps.ai.cancel',
  'microApps.ai.dispose',
  'microApps.media.transcribe',
  'microApps.media.synthesize',
  'microApps.collections.put',
  'microApps.collections.get',
  'microApps.collections.delete',
  'microApps.collections.list',
  'microApps.collections.query',
  'microApps.context.update',
  'microApps.context.clear',
  'microApps.diagnostics.record',
  'microApps.list',
  'microApps.rollback',
  'microApps.clearContext',
  'mcp.rawTools',
  'mcp.refreshTools',
  'websearch.test',
  'websearch.keys',
  'websearch.setKey',
  'websearch.addKey',
  'websearch.removeKey',
  'websearch.removeKeyAt',
  'websearch.setKeyMeta',
  'bots.list',
  'bots.get',
  'bots.create',
  'bots.update',
  'bots.avatar.upload',
  'bots.avatar.data',
  'bots.avatar.mask',
  'bots.avatar.padding',
  'bots.accent.color',
  'bots.delete',
  'bots.deletionPreview',
  'bots.home.info',
  'bots.home.clear',
  'bots.composeReply',
  'bots.templatePreview',
  'bots.templateExport',
  'bots.templateInspect',
  'bots.templateImport',
  'butler.ensure',
  'butler.acceptRoute',
  'bots.interview.start',
  'bots.interview.answer',
  'bots.interview.answerPath',
  'conversations.list',
  'conversations.all',
  'conversations.get',
  'conversations.openDirect',
  'conversations.delete',
  'conversations.archive',
  'conversations.unarchive',
  'conversations.markRead',
  'conversations.setVoiceMode',
  'conversations.members',
  'conversations.listPairs',
  'projects.create',
  'projects.setLead',
  'projects.update',
  'projects.addMembers',
  'projects.removeMember',
  'projects.plugins.set',
  'projects.plugins.setConnections',
  'messages.list',
  'messages.search',
  'messages.edit',
  'messages.recall',
  'messages.send',
  // AI 内容举报（todo/ai-content-reporting.md §6.5）。
  'messages.react',
  'messages.reactions',
  'reports.submit',
  'reports.cancel',
  'attachments.upload',
  'attachments.get',
  'attachments.status',
  'attachments.detach',
  'files.preview',
  'files.previewSession',
  'runs.cancel',
  'runs.retry',
  'runs.setupDismissed',
  'runs.dismissFailure',
  'runs.steps',
  'runs.list',
  'sandbox.status',
  'sandbox.wslStatus',
  'sandbox.wslPrepare',
  'sandbox.wslSkip',
  'sandbox.limaStatus',
  'sandbox.limaPrepare',
  'approvals.list',
  'approvals.decide',
  'delegations.get',
  'handovers.get',
  'delegations.cancel',
  'tasks.get',
  'tasks.active',
  'tasks.activeByBot',
  'tasks.answer',
  'questions.answer',
  'tasks.inject',
  'tasks.listByBot',
  'tasks.listByProject',
  'effects.list',
  'grants.list',
  'grants.revoke',
  'allowlist.list',
  'allowlist.add',
  'allowlist.update',
  'allowlist.reset',
  'permissions.mode.get',
  'permissions.mode.set',
  'workdirs.list',
  'workdirs.get',
  'workdirs.bindings',
  'workdirs.select',
  'workdirs.unbind',
  'workdirs.update',
  'workdirs.remove',
  'workdirs.diff',
  'workdirs.revert',
  'workdirs.revokeLease',
  'git.status',
  'git.diff',
  'git.log',
  'git.commitFiles',
  'git.commitDiff',
  'git.stage',
  'git.unstage',
  'git.discard',
  'git.commit',
  'git.branches',
  'git.tags',
  'git.remotes',
  'git.stashes',
  'git.checkout',
  'git.pull',
  'git.push',
  'git.fetch',
  'git.branchCreate',
  'git.branchDelete',
  'git.branchRename',
  'git.undoCommit',
  'git.remoteAdd',
  'git.remoteSetUrl',
  'git.remoteRemove',
  'git.stashPush',
  'git.stashApply',
  'git.stashDrop',
  'git.stashDropAll',
  'git.tagCreate',
  'git.tagDelete',
  'git.pushTags',
  'git.merge',
  'git.rebase',
  'git.rebaseAbort',
  'git.branchDeleteRemote',
  'git.tagDeleteRemote',
  'git.tagListRemote',
  'git.worktreeCreate',
  'environment.list',
  'environment.remove',
  'environment.recheck',
  'environment.reinstall',
  'agents.catalog',
  'agents.list',
  'agents.enable',
  'agents.disable',
  'agents.uninstall',
  'agents.login',
  'agents.logout',
  'agents.test',
  'agents.options',
  'agents.efforts',
  'agents.configure',
  'memory.list',
  'memory.update',
  'memory.retract',
  'profile.list',
  'profile.update',
  'profile.retract',
  'profile.card',
  'usage.summary',
  'usage.stats',
  'usage.compaction',
  'embedding.status',
  'embedding.configure',
  'embedding.download',
  'skills.list',
  'skills.import',
  'skills.enable',
  'skills.disable',
  'skills.uninstall',
  'skills.history',
  'skills.rollback',
  'skills.read',
  'wiki.tree',
  'wiki.page',
  'wiki.search',
  'wiki.history',
  'wiki.commitTree',
  'wiki.commitPage',
  'wiki.rollback',
  'wiki.deletePage',
  'wiki.sources',
  'wiki.addSource',
  'wiki.deleteSource',
  'schedules.list',
  'schedules.cancel',
  'todos.list',
  'todos.get',
  'todos.create',
  'todos.update',
  'todos.start',
  'todos.complete',
  'todos.cancel',
  'todos.reopen',
  'board.get',
  'board.summary',
  'board.columns.create',
  'board.columns.update',
  'board.columns.move',
  'board.columns.delete',
  'board.cards.create',
  'board.cards.update',
  'board.cards.move',
  'board.cards.assign',
  'board.cards.schedule',
  'board.cards.start',
  'board.cards.complete',
  'board.cards.cancel',
  'board.cards.reopen',
  'board.cards.delete',
  'board.cards.conversation',
  'memos.list',
  'memos.create',
  'memos.update',
  'memos.delete',
  'memos.restore',
  'memos.groups.create',
  'memos.groups.rename',
  'memos.groups.move',
  'memos.groups.delete',
  'memos.move',
  'checklist.list',
  'checklist.create',
  'checklist.update',
  'checklist.setDone',
  'checklist.delete',
  'checklist.addFeedback',
  'checklist.listFeedback',
  'okr.list',
  'okr.create',
  'okr.update',
  'okr.delete',
  'okr.addKeyResult',
  'okr.updateKeyResult',
  'okr.deleteKeyResult',
  'todos.move',
  'watches.list',
  'watches.get',
  'watches.pause',
  'watches.resume',
  'watches.stop',
  'triggers.list',
  'triggers.get',
  'triggers.pause',
  'triggers.resume',
  'triggers.cancel',
  'stickies.list',
  'stickies.create',
  'stickies.update',
  'stickies.delete',
  'mail.accounts.list',
  'mail.accounts.get',
  'mail.accounts.update',
  'mail.accounts.delete',
  'mail.accounts.setBots',
  'mail.bots.setAccounts',
  'mail.accounts.pause',
  'mail.accounts.resume',
  'mail.bindings.resume',
  'im.accounts.list',
  'im.accounts.create',
  'im.accounts.reauthorize',
  'im.accounts.delete',
  'im.accounts.setBots',
  'im.bindings.setForward',
  'im.login.qrcode.create',
  'im.login.qrcode.poll',
  'browserProfiles.list',
  'browserProfiles.create',
  'browserProfiles.rename',
  'browserProfiles.delete',
  'browserProfiles.clear',
  'browserReal.status',
  'browserReal.createPairing',
  'browserReal.resetPairing',
  'schedules.acceptOffer',
  'schedules.declineOffer',
  'share.failed.list',
  'share.failed.retry',
  'share.failed.discard',
  'remote.status',
  'remote.createPairing',
  'remote.confirmPairing',
  'remote.revokeDevice',
  'remote.devices',
  'remote.config.get',
  'remote.config.set',
  'remote.registerPushToken',
  'collab.presence.update',
  'collab.presence.leave',
  'collab.presence.list',
  'collab.draft.get',
  'collab.draft.claim',
  'collab.draft.update',
  'collab.draft.release',
  'collab.draft.send',
  'plugins.list',
  'plugins.inspect',
  'plugins.install',
  'plugins.setEnabled',
  'plugins.uninstall',
  'plugins.update',
  'plugins.marketplace.list',
  'plugins.marketplace.refresh',
  'plugins.marketplace.detail',
  'plugins.marketplace.search',
  'plugins.submission.precheck',
  'plugins.submission.drafts.list',
  'plugins.submission.drafts.start',
  'plugins.submission.drafts.remove',
  'plugins.config.get',
  'plugins.config.set',
  'plugins.instances.list',
  'plugins.instances.create',
  'plugins.instances.update',
  'plugins.instances.login',
  'plugins.instances.delete',
  'plugins.setBotPlugins',
  // D152：SSH 运维（主机 / host key / 跳板 / Bot 绑定 / 命令级授权）。
  'ssh.hosts.list',
  'ssh.hosts.test',
  'ssh.hosts.trustKey',
  'ssh.hosts.replaceKey',
  'ssh.hosts.listKeys',
  'ssh.hosts.setJumps',
  'ssh.hosts.listJumps',
  'ssh.hosts.parseConfig',
  'ssh.botHosts.list',
  'ssh.botHosts.set',
  'ssh.grants.list',
  'ssh.grants.revoke',
] as const satisfies readonly RpcMethodName[];

export const APP_RPC_METHODS: readonly RpcMethodName[] = APP_METHODS;

/** Literal union of every app RPC method name (compile-time classification surface for the team layer). */
export type AppMethodName = (typeof APP_METHODS)[number];

export const PLATFORM_RPC_METHODS: readonly RpcMethodName[] = [
  'system.shutdown',
  'power.resume',
  'power.suspend',
  'update.activeRuns',
  'update.cancelActive',
  'browser.controlReturned',
  'apps.ui.resource',
  'widgets.ui.resource',
  'files.previewResource',
  'share.targets',
  'share.consume',
  // T7 桌面融合视图：凭据 / 多账号 / 桥接启停（桌面主进程实现，同上）。
  'platform.teamServers.list',
  'platform.teamServers.add',
  'platform.teamServers.remove',
  'platform.teamServers.login',
  'platform.teamServers.logout',
  'platform.teamServers.switchAccount',
  'platform.teamServers.rename',
  'platform.teamServers.setEnabled',
  'platform.teamServers.connect',
  'platform.teamServers.disconnect',
  'platform.teamServers.probe',
  // T8 客户端本地缓存（62.10 D136）：桌面主进程实现，web / core 不实现。
  'platform.teamCache.open',
  'platform.teamCache.close',
  'platform.teamCache.putConversations',
  'platform.teamCache.putMessages',
  'platform.teamCache.getConversations',
  'platform.teamCache.getMessages',
  'platform.teamCache.putAttachment',
  'platform.teamCache.getAttachment',
  'platform.teamCache.clearPartition',
  'platform.teamCache.clearServer',
  'platform.teamCache.usage',
  'platform.teamCache.setAttachmentLimit',
  // D96 远程遥控：托盘读状态 / 切开关 / 发起配对（主进程 → core，端口 B）。
  'remote.status',
  'remote.createPairing',
  'remote.config.set',
  // 跨实例委派平台方法（core 在端口 B 实现，主进程调用）。
  'teamDelegation.update',
  'teamDelegation.pending',
  'teamDelegation.inbound',
  'teamDelegation.inboundCancel',
  'teamDelegation.localBots',
  // 跨实例自由对话平台方法（主进程 → core，收到 team.localMessage 后入站）。
  'teamMessage.inbound',
];
