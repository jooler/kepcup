import { Buffer } from 'node:buffer';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  AppError,
  messagePreviewText,
  agentSettingSchema,
  settingsGetOutputSchema,
  browserProfilesListOutputSchema,
  browserProfilesCreateInputSchema,
  browserProfilesCreateOutputSchema,
  browserProfilesRenameInputSchema,
  browserProfileIdInputSchema,
  browserProfilesMutateOutputSchema,
  realBrowserRelayStatusOutputSchema,
  realBrowserCreatePairingOutputSchema,
  realBrowserResetPairingOutputSchema,
  settingsUpdateInputSchema,
  inkcopHealthOutputSchema,
  inkcopListAgentsOutputSchema,
  providersAddKeyInputSchema,
  providersRemoveKeyAtInputSchema,
  providersSetKeyInputSchema,
  providersSetKeyMetaInputSchema,
  providerNameInputSchema,
  providersTestInputSchema,
  providersFetchModelsInputSchema,
  providersFetchModelsOutputSchema,
  providersListOutputSchema,
  okOutputSchema,
  storageUsageOutputSchema,
  storageCleanupInputSchema,
  storageCleanupOutputSchema,
  shareFailedListInputSchema,
  shareFailedListOutputSchema,
  shareFailedRetryInputSchema,
  shareFailedRetryOutputSchema,
  shareFailedDiscardInputSchema,
  remoteStatusOutputSchema,
  remoteCreatePairingOutputSchema,
  remoteConfirmPairingInputSchema,
  remoteConfirmPairingOutputSchema,
  remoteRevokeDeviceInputSchema,
  remoteRevokeDeviceOutputSchema,
  remoteDevicesOutputSchema,
  remoteConfigGetOutputSchema,
  remoteConfigSetInputSchema,
  remoteConfigSetOutputSchema,
  remotePushTokenRegistrationSchema,
  remoteRegisterPushTokenOutputSchema,
  collabPresenceUpdateInputSchema,
  collabPresenceLeaveInputSchema,
  collabPresenceListInputSchema,
  collabPresenceListOutputSchema,
  collabDraftClaimInputSchema,
  collabDraftClaimOutputSchema,
  collabDraftGetInputSchema,
  collabDraftGetOutputSchema,
  collabDraftReleaseInputSchema,
  collabDraftSendInputSchema,
  collabDraftUpdateInputSchema,
  collabDraftUpdateOutputSchema,
  botsListOutputSchema,
  botGetOutputSchema,
  botsCreateInputSchema,
  botsUpdateInputSchema,
  botsAvatarUploadInputSchema,
  botsAvatarUploadOutputSchema,
  botsAvatarDataInputSchema,
  botsAvatarDataOutputSchema,
  botsAvatarMaskInputSchema,
  botsAvatarPaddingInputSchema,
  botsAccentColorInputSchema,
  userAvatarUploadInputSchema,
  userAvatarUploadOutputSchema,
  userAvatarDataInputSchema,
  userAvatarDataOutputSchema,
  botIdInputSchema,
  botsDeletionPreviewOutputSchema,
  botsHomeInfoInputSchema,
  botsHomeInfoOutputSchema,
  botsHomeClearInputSchema,
  botsHomeClearOutputSchema,
  botsComposeReplyInputSchema,
  botsComposeReplyOutputSchema,
  botsTemplatePreviewInputSchema,
  botsTemplatePreviewOutputSchema,
  botsTemplateExportInputSchema,
  botsTemplateExportOutputSchema,
  botsTemplateInspectInputSchema,
  botsTemplateInspectOutputSchema,
  botsTemplateImportInputSchema,
  botsTemplateImportOutputSchema,
  interviewStartOutputSchema,
  butlerEnsureInputSchema,
  butlerEnsureOutputSchema,
  butlerAcceptRouteInputSchema,
  butlerAcceptRouteOutputSchema,
  delegationIdInputSchema,
  handoversGetInputSchema,
  handoversGetOutputSchema,
  delegationGetOutputSchema,
  taskGetOutputSchema,
  effectsListOutputSchema,
  taskIdInputSchema,
  tasksActiveInputSchema,
  tasksActiveOutputSchema,
  tasksAnswerInputSchema,
  questionsAnswerInputSchema,
  tasksInjectInputSchema,
  tasksInjectOutputSchema,
  tasksActiveByBotInputSchema,
  tasksActiveByBotOutputSchema,
  tasksListByBotInputSchema,
  tasksListByBotOutputSchema,
  tasksListByProjectInputSchema,
  tasksListByProjectOutputSchema,
  tasksUsageOutputSchema,
  interviewAnswerInputSchema,
  interviewAnswerOutputSchema,
  interviewAnswerPathInputSchema,
  interviewAnswerPathOutputSchema,
  conversationsListOutputSchema,
  conversationsListPairsOutputSchema,
  conversationsAllOutputSchema,
  conversationGetInputSchema,
  conversationGetOutputSchema,
  conversationsOpenDirectInputSchema,
  conversationsOpenDirectOutputSchema,
  conversationsDeleteInputSchema,
  conversationsDeleteOutputSchema,
  conversationsArchiveInputSchema,
  conversationsArchiveOutputSchema,
  conversationsMarkReadInputSchema,
  conversationsMarkReadOutputSchema,
  conversationsSetVoiceModeInputSchema,
  conversationsSetVoiceModeOutputSchema,
  conversationIdInputSchema,
  conversationsMembersOutputSchema,
  projectsCreateInputSchema,
  projectsCreateOutputSchema,
  projectsSetLeadInputSchema,
  projectsSetLeadOutputSchema,
  projectsUpdateInputSchema,
  projectsUpdateOutputSchema,
  projectsAddMembersInputSchema,
  projectsRemoveMemberInputSchema,
  projectsPluginsSetInputSchema,
  projectsPluginsSetConnectionsInputSchema,
  episodesGetInputSchema,
  episodesGetOutputSchema,
  episodesResumeInputSchema,
  episodesResumeOutputSchema,
  episodesStopInputSchema,
  episodesStopOutputSchema,
  messagesListInputSchema,
  messagesListOutputSchema,
  messagesSearchInputSchema,
  messagesSearchOutputSchema,
  messagesEditInputSchema,
  messagesRecallInputSchema,
  messagesSendInputSchema,
  messagesSendOutputSchema,
  messagesReactInputSchema,
  messagesReactOutputSchema,
  messagesReactionsInputSchema,
  messagesReactionsOutputSchema,
  reportsCancelInputSchema,
  reportsCancelOutputSchema,
  reportsSubmitInputSchema,
  reportsSubmitOutputSchema,
  attachmentsUploadInputSchema,
  attachmentsUploadOutputSchema,
  attachmentsGetInputSchema,
  attachmentsGetOutputSchema,
  attachmentsStatusInputSchema,
  attachmentsStatusOutputSchema,
  attachmentsDetachInputSchema,
  attachmentsDetachOutputSchema,
  filesPreviewInputSchema,
  filesPreviewOutputSchema,
  mcpRemoveSecretInputSchema,
  mcpSetSecretInputSchema,
  mcpTestInputSchema,
  mcpTestOutputSchema,
  mcpToolRisksInputSchema,
  mcpToolRisksOutputSchema,
  webSearchTestInputSchema,
  webSearchTestOutputSchema,
  webSearchKeysOutputSchema,
  webSearchSetKeyInputSchema,
  webSearchAddKeyInputSchema,
  webSearchRemoveKeyInputSchema,
  webSearchRemoveKeyAtInputSchema,
  webSearchSetKeyMetaInputSchema,
  runIdInputSchema,
  runsCancelOutputSchema,
  runsRetryInputSchema,
  runsRetryOutputSchema,
  runsSetupDismissedOutputSchema,
  runsDismissFailureOutputSchema,
  runsStepsInputSchema,
  runsStepsOutputSchema,
  runsListInputSchema,
  runsListOutputSchema,
  sandboxStatusInputSchema,
  sandboxStatusOutputSchema,
  sandboxWslStatusOutputSchema,
  sandboxWslSkipOutputSchema,
  sandboxLimaStatusOutputSchema,
  approvalsListInputSchema,
  approvalsListOutputSchema,
  approvalsDecideInputSchema,
  approvalsDecideOutputSchema,
  grantsListInputSchema,
  grantsListOutputSchema,
  grantIdInputSchema,
  allowlistListOutputSchema,
  allowlistAddInputSchema,
  allowlistUpdateInputSchema,
  permissionModeGetInputSchema,
  permissionModeSetInputSchema,
  permissionModeOutputSchema,
  workdirsListOutputSchema,
  workdirsGetInputSchema,
  workdirsGetOutputSchema,
  workdirsBindingsInputSchema,
  workdirsBindingsOutputSchema,
  workdirsSelectInputSchema,
  workdirsSelectOutputSchema,
  workdirsUnbindInputSchema,
  workdirsUpdateInputSchema,
  workdirsRemoveInputSchema,
  workdirsDiffInputSchema,
  workdirsDiffOutputSchema,
  workdirsRevertInputSchema,
  workdirsRevertOutputSchema,
  workdirsRevokeLeaseInputSchema,
  workdirsRevokeLeaseOutputSchema,
  gitStatusInputSchema,
  gitStatusOutputSchema,
  gitDiffInputSchema,
  gitDiffOutputSchema,
  gitLogInputSchema,
  gitLogOutputSchema,
  gitCommitFilesInputSchema,
  gitCommitFilesOutputSchema,
  gitCommitDiffInputSchema,
  gitCommitDiffOutputSchema,
  gitStageInputSchema,
  gitStageOutputSchema,
  gitUnstageInputSchema,
  gitUnstageOutputSchema,
  gitDiscardInputSchema,
  gitDiscardOutputSchema,
  gitCommitInputSchema,
  gitCommitOutputSchema,
  gitBranchesInputSchema,
  gitBranchesOutputSchema,
  gitTagsInputSchema,
  gitTagsOutputSchema,
  gitRemotesInputSchema,
  gitRemotesOutputSchema,
  gitStashesInputSchema,
  gitStashesOutputSchema,
  gitCheckoutInputSchema,
  gitCheckoutOutputSchema,
  gitPullInputSchema,
  gitPullOutputSchema,
  gitPushInputSchema,
  gitPushOutputSchema,
  gitFetchInputSchema,
  gitFetchOutputSchema,
  gitBranchCreateInputSchema,
  gitBranchCreateOutputSchema,
  gitBranchDeleteInputSchema,
  gitBranchDeleteOutputSchema,
  gitBranchRenameInputSchema,
  gitBranchRenameOutputSchema,
  gitUndoCommitInputSchema,
  gitUndoCommitOutputSchema,
  gitRemoteAddInputSchema,
  gitRemoteAddOutputSchema,
  gitRemoteSetUrlInputSchema,
  gitRemoteSetUrlOutputSchema,
  gitRemoteRemoveInputSchema,
  gitRemoteRemoveOutputSchema,
  gitStashPushInputSchema,
  gitStashPushOutputSchema,
  gitStashApplyInputSchema,
  gitStashApplyOutputSchema,
  gitStashDropInputSchema,
  gitStashDropOutputSchema,
  gitStashDropAllInputSchema,
  gitStashDropAllOutputSchema,
  gitTagCreateInputSchema,
  gitTagCreateOutputSchema,
  gitTagDeleteInputSchema,
  gitTagDeleteOutputSchema,
  gitPushTagsInputSchema,
  gitPushTagsOutputSchema,
  gitMergeInputSchema,
  gitMergeOutputSchema,
  gitRebaseInputSchema,
  gitRebaseOutputSchema,
  gitRebaseAbortInputSchema,
  gitRebaseAbortOutputSchema,
  gitBranchDeleteRemoteInputSchema,
  gitBranchDeleteRemoteOutputSchema,
  gitTagDeleteRemoteInputSchema,
  gitTagDeleteRemoteOutputSchema,
  gitTagListRemoteInputSchema,
  gitTagListRemoteOutputSchema,
  gitWorktreeCreateInputSchema,
  gitWorktreeCreateOutputSchema,
  environmentListOutputSchema,
  environmentInstallIdInputSchema,
  environmentReinstallOutputSchema,
  memoryListInputSchema,
  memoryListOutputSchema,
  memoryUpdateInputSchema,
  memoryRetractInputSchema,
  profileListOutputSchema,
  profileUpdateInputSchema,
  profileRetractInputSchema,
  profileCardOutputSchema,
  usageStatsInputSchema,
  usageStatsOutputSchema,
  usageSummaryInputSchema,
  usageSummaryOutputSchema,
  usageCompactionInputSchema,
  usageCompactionOutputSchema,
  embeddingStatusOutputSchema,
  embeddingConfigureInputSchema,
  skillsListInputSchema,
  skillsListOutputSchema,
  skillsImportInputSchema,
  skillsImportOutputSchema,
  skillsSetNameInputSchema,
  skillNameInputSchema,
  skillsHistoryOutputSchema,
  skillsRollbackInputSchema,
  skillsReadOutputSchema,
  skillsPurgeMissingInputSchema,
  skillsPurgeMissingOutputSchema,
  localSkillsListInputSchema,
  localSkillsListOutputSchema,
  localSkillNameInputSchema,
  localSkillSetEnabledInputSchema,
  localSkillSetBotsInputSchema,
  wikiTreeOutputSchema,
  wikiPageInputSchema,
  wikiPageOutputSchema,
  wikiSearchInputSchema,
  wikiSearchOutputSchema,
  wikiHistoryOutputSchema,
  wikiCommitInputSchema,
  wikiCommitTreeOutputSchema,
  wikiCommitPageInputSchema,
  wikiCommitPageOutputSchema,
  wikiRollbackInputSchema,
  wikiRollbackOutputSchema,
  wikiDeletePageInputSchema,
  wikiDeletePageOutputSchema,
  wikiOwnerInputSchema,
  wikiSourcesOutputSchema,
  wikiAddSourceInputSchema,
  wikiAddSourceOutputSchema,
  wikiDeleteSourceInputSchema,
  wikiDeleteSourceOutputSchema,
  todosListInputSchema,
  todosListOutputSchema,
  todosIdInputSchema,
  todosGetOutputSchema,
  todosCreateInputSchema,
  todosUpdateInputSchema,
  todosWriteOutputSchema,
  todosTransitionOutputSchema,
  boardGetInputSchema,
  boardGetOutputSchema,
  boardColumnsCreateInputSchema,
  boardColumnOutputSchema,
  boardColumnsUpdateInputSchema,
  boardColumnsMoveInputSchema,
  boardColumnsOutputSchema,
  boardColumnsDeleteInputSchema,
  boardEmptyOutputSchema,
  boardCardsCreateInputSchema,
  boardCardOutputSchema,
  boardCardsUpdateInputSchema,
  boardCardsMoveInputSchema,
  boardCardsMoveOutputSchema,
  boardCardIdInputSchema,
  boardSummaryInputSchema,
  boardSummaryOutputSchema,
  boardCardsAssignInputSchema,
  boardCardsScheduleInputSchema,
  boardCardWarningsOutputSchema,
  boardCardsConversationOutputSchema,
  memosListInputSchema,
  memosListOutputSchema,
  memosIdInputSchema,
  memosCreateInputSchema,
  memosUpdateInputSchema,
  memosMemoOutputSchema,
  memosGroupsCreateInputSchema,
  memosGroupOutputSchema,
  memosGroupsRenameInputSchema,
  memosGroupsMoveInputSchema,
  memosGroupsDeleteInputSchema,
  memosMoveInputSchema,
  checklistListInputSchema,
  checklistListOutputSchema,
  checklistIdInputSchema,
  checklistCreateInputSchema,
  checklistUpdateInputSchema,
  checklistSetDoneInputSchema,
  checklistItemOutputSchema,
  checklistAddFeedbackInputSchema,
  checklistAddFeedbackOutputSchema,
  checklistListFeedbackInputSchema,
  checklistListFeedbackOutputSchema,
  okrListInputSchema,
  okrListOutputSchema,
  okrCreateInputSchema,
  okrUpdateInputSchema,
  okrGoalIdInputSchema,
  okrAddKeyResultInputSchema,
  okrUpdateKeyResultInputSchema,
  okrDeleteKeyResultInputSchema,
  okrGoalOutputSchema,
  memosMoveOutputSchema,
  todosMoveInputSchema,
  todosMoveOutputSchema,
  schedulesListInputSchema,
  schedulesListOutputSchema,
  schedulesCancelInputSchema,
  schedulesOfferInputSchema,
  schedulesAcceptOfferOutputSchema,
  schedulesDeclineOfferOutputSchema,
  schedulesCancelOutputSchema,
  watchesListInputSchema,
  triggersListInputSchema,
  triggersListOutputSchema,
  triggerIdInputSchema,
  triggerGetOutputSchema,
  triggerMutateOutputSchema,
  watchesListOutputSchema,
  watchIdInputSchema,
  watchGetOutputSchema,
  watchMutateOutputSchema,
  stickiesListInputSchema,
  stickiesListOutputSchema,
  stickiesCreateInputSchema,
  stickiesCreateOutputSchema,
  stickiesUpdateInputSchema,
  stickiesUpdateOutputSchema,
  stickiesDeleteInputSchema,
  stickiesDeleteOutputSchema,
  sidebarGetInputSchema,
  sidebarLayoutOutputSchema,
  sidebarSectionsCreateInputSchema,
  sidebarSectionsCreateOutputSchema,
  sidebarSectionsRenameInputSchema,
  sidebarSectionsDeleteInputSchema,
  sidebarSectionsMoveInputSchema,
  sidebarSectionsCollapseInputSchema,
  sidebarAssignInputSchema,
  sidebarUnassignInputSchema,
  sidebarPinInputSchema,
  sidebarImportInputSchema,
  sidebarImportOutputSchema,
  sidebarSetBotLeaderInputSchema,
  sidebarSetBotLeaderOutputSchema,
  sidebarBotGroupInputSchema,
  sidebarBotGroupOutputSchema,
  sidebarConnectAssignInputSchema,
  sidebarConnectSyncInputSchema,
  mediaSynthesizeSpeechInputSchema,
  mediaSynthesizeSpeechOutputSchema,
  mediaTranscribeSpeechInputSchema,
  mediaTranscribeSpeechOutputSchema,
  mediaRerankInputSchema,
  mediaRerankOutputSchema,
  mediaUnderstandImageInputSchema,
  mediaUnderstandImageOutputSchema,
  mergePatchOnto,
  workflowActionNoteText,
  isArchivedConversation,
  type Conversation,
  type MemoryItem,
  type Settings,
} from '@kepcup/shared';
import { prefetchProjectScopes, visibleToCaller } from '../memory/retrieve.js';
import type { CoreServices } from '../start.js';
import type { RemoteHub } from '../remote/hub.js';
import type { DraftService } from '../collab/drafts.js';
import { assertPluginServersIntact } from '../plugins/guards.js';
import type { WatchService } from '../watch/service.js';
import type { TriggerService } from '../trigger/service.js';
import type { MemoService } from '../workbench/memo-service.js';
import type { ChecklistService } from '../workbench/checklist-service.js';
import type { OkrService } from '../okr/okr-service.js';
import type { TodoService } from '../workbench/todo-service.js';
import type { BoardService } from '../board/board-service.js';
import { currentCaller } from './caller.js';
import { currentRpcConnection } from './connection-scope.js';
import { composeBotReply } from '../agent/compose-reply.js';
import type { RpcMethodSpec } from './server.js';
import type { WslStatusReport } from '../sandbox/wsl/setup.js';
import type { LimaStatusReport } from '../sandbox/lima/setup.js';
import { localDateKey, localDateStart } from '../memory/local-date.js';
import { addLocalDays, buildUsageStats } from '../domain/usage-stats.js';
import { buildMessageSearchSnippet } from '../domain/message-search-snippet.js';
import { assertAgentSelectable } from '../agent/external/catalog.js';
import { bindAgentMethods } from './agents-bindings.js';
import { oauthBindingChanged } from '../apps/disconnect.js';
import { isCatalogConnectionId } from '../apps/connection-store.js';
import { bindAppsMethods } from './apps-bindings.js';
import { bindMailMethods } from './mail-bindings.js';
import { bindImMethods } from './im-bindings.js';
import { bindSshMethods } from './ssh-bindings.js';
import { SSH_OPS_PLUGIN_ID } from '../ssh/fence.js';
import { bindAppsRuntimeMethods } from './apps-runtime-bindings.js';
import { bindMcpbMethods } from './mcpb-bindings.js';
import { bindPluginsMethods } from './plugins-bindings.js';
import { bindAppsUiMethods } from './apps-ui-bindings.js';
import { bindWidgetsUiMethods } from './widgets-ui-bindings.js';
import { bindWorkflowsMethods } from './workflows-bindings.js';
import { bindPresentMethods } from './present-bindings.js';
import { bindMicroAppsMethods } from './micro-apps-bindings.js';
import { bindFilesPreviewMethods } from './files-preview-bindings.js';
import { bindAppsConnectionMethods } from './apps-connections-bindings.js';
import type { ShareIntakeService } from '../share/service.js';
import { bindAppsSkillsMethods } from './apps-skills-bindings.js';
import {
  bindSettingsCatalogMethods,
  changedSettingsPaths,
  itemIdsForSettingsPaths,
  withSettingsChangedEvents,
} from './settings-bindings.js';
import { applyBotProfileUpdate, createPermissionEffects } from '../settings/bot-profile-update.js';
import { previewMaxBytesOf, previewMimeOf } from './file-preview.js';
import { canonicalPath } from '../infra/paths.js';
import type { LoopType, WikiOwner } from '@kepcup/shared';
import {
  InkcopAuthError,
  InkcopHttpError,
  inkcopAuthTip,
  inkcopBaseUrl,
  inkcopClientFromSettings,
  InkcopOfflineError,
  inkcopOfflineTip,
  readInkcopEndpoint,
} from '../inkcop/index.js';

const voidInput = z.void();

/** P12-B wizard output for hosts with nothing to prepare (non-Windows, no
 * e2e fixture): the wizard renders the platform's enhanced entry instead. */
const WSL_NOT_APPLICABLE = {
  applicable: false,
  phase: 'idle',
  skipped: false,
  install: 'not_installed',
  distro: 'absent',
} as const;

/** macOS 增强沙箱向导在非 darwin 上的输出（向导显示只读增强级状态）。 */
const LIMA_NOT_APPLICABLE = {
  applicable: false,
  phase: 'idle',
  instance: 'missing',
  action: 'none',
} as const;

function limaStatusOutput(report: LimaStatusReport): z.infer<typeof sandboxLimaStatusOutputSchema> {
  return {
    applicable: true,
    phase: report.phase,
    instance: report.instance,
    action: report.action,
    ...(report.reason !== undefined ? { reason: report.reason } : {}),
    ...(report.fixHint !== undefined ? { fixHint: report.fixHint } : {}),
    ...(report.progress !== undefined ? { progress: report.progress } : {}),
  };
}

/** Maps the state-machine report to the wizard RPC output shape. */
function wslStatusOutput(
  report: WslStatusReport,
  skipped: boolean,
): z.infer<typeof sandboxWslStatusOutputSchema> {
  return {
    applicable: true,
    phase: report.phase,
    skipped,
    install: report.state.install.kind,
    distro: report.state.distro.kind,
    ...(report.reason !== undefined ? { reason: report.reason } : {}),
    ...(report.fixHint !== undefined ? { fixHint: report.fixHint } : {}),
  };
}
/** Typed wrapper keeping handler input/output aligned with the schemas. */
function method<I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
  handle: (value: z.infer<I>) => Promise<z.infer<O>>,
): RpcMethodSpec {
  return {
    input,
    output,
    handle: handle as (value: unknown) => Promise<unknown>,
  };
}

/**
 * Caller-context read (62.11 C1): who invoked the RPC. Read discipline
 * (todo/team-server/README.md "固定契约"): `currentCaller()` may only be read
 * at the RPC binding layer — every principalized binding below starts from
 * this helper and passes the principal id down as an explicit parameter. The
 * ALS context propagates into background runs and jobs triggered by an RPC, so
 * domain / dispatch / memory code must never read it (it would wrongly
 * attribute host-driven work to a caller).
 *
 * Dormant by default: null without a `withCaller` wrapper — every branch
 * guarding on this keeps the pre-existing single-user behaviour.
 */
function callerPrincipal(): string | null {
  return currentCaller()?.principalId ?? null;
}

/**
 * C12 Bot-detail memory list judgment (62.05 §3 — 检索与展示同一判定): the
 * caller's enrolled projects (conversation_principals rosters) + the
 * {@link visibleToCaller} predicate over one bot's items.
 */
async function memoryItemsVisibleToCaller(
  services: CoreServices,
  botId: string,
  callerPrincipalId: string,
): Promise<MemoryItem[]> {
  const domain = services.domain!;
  const callerProjectIds = new Set(
    (await domain.conversations.listForPrincipal(callerPrincipalId))
      .filter((conversation) => conversation.type === 'project')
      .map((conversation) => conversation.id),
  );
  const resolveScope = async (conversationId: string): Promise<string | null> => {
    const conversation = await domain.conversations.get(conversationId);
    if (conversation === null) return null;
    if (conversation.type === 'project') return conversation.id;
    return conversation.type === 'card' ? conversation.parentProjectId : null;
  };
  const items = await services.memory!.listMemory(botId);
  // 受众谓词是同步的：先把条目来源会话的项目归属一次性解析成查表。
  const scopes = await prefetchProjectScopes(
    items.flatMap((item) =>
      item.originConversationId !== null ? [item.originConversationId] : [],
    ),
    resolveScope,
  );
  return items.filter((item) => visibleToCaller(item, callerPrincipalId, callerProjectIds, scopes));
}

/** The unfiltered list when there is no caller, the visible slice otherwise. */
async function memoryItemsForList(
  services: CoreServices,
  botId: string,
  callerPrincipalId: string | null,
): Promise<MemoryItem[]> {
  return callerPrincipalId === null
    ? await services.memory!.listMemory(botId)
    : await memoryItemsVisibleToCaller(services, botId, callerPrincipalId);
}

/** memory.update / memory.retract: an invisible entry reports NOT_FOUND (no leak). */
async function assertMemoryVisibleToCaller(
  services: CoreServices,
  botId: string,
  itemId: string,
  callerPrincipalId: string,
): Promise<void> {
  const item = await services.memory!.getItemFor(botId, itemId);
  if (item === null) return; // the service throws its own NOT_FOUND below
  const visible = (await memoryItemsVisibleToCaller(services, botId, callerPrincipalId)).some(
    (entry) => entry.id === itemId,
  );
  if (!visible) throw new AppError('NOT_FOUND', `记忆条目 ${itemId} 不存在`);
}

/**
 * Binds the P01 RPC methods to the domain services and the orchestrator.
 * Handlers stay thin: validation happens in the server layer, business rules
 * live in the services.
 */
export function bindAppMethods(services: CoreServices): Record<string, RpcMethodSpec> {
  const domain = services.domain!;
  const orchestrator = services.orchestrator!;
  const publish = services.events.emit.bind(services.events);
  /**
   * D92 T1b WP9: a project wiki owner must be a live project conversation —
   * anything else is NOT_FOUND (bot owners need no lookup).
   */
  const wikiOwnerOf = async (owner: WikiOwner): Promise<WikiOwner> => {
    if (owner.kind === 'project') {
      const conversation = await domain.conversations.get(owner.id);
      if (conversation === null || conversation.type !== 'project') {
        throw new AppError('NOT_FOUND', '项目组不存在');
      }
    }
    return owner;
  };
  /**
   * W3 / W8：收回授权 → 中断受影响的任务并推「已中断 N 个进行中的任务」。与设置目录的条目适配器
   * 共用同一份实现（settings/bot-profile-update.ts）。
   */
  const permissionEffects = createPermissionEffects({
    revocations: domain.revocations,
    publish,
    listBots: async () => domain.bots.listActive(),
    mcpRiskOf: (serverId, toolName) =>
      services.mcp?.riskOf(serverId, toolName).risk ?? 'destructive',
    mcpKnownTools: (serverId) => services.mcp?.knownToolNames(serverId) ?? null,
    // D152 4B 审查 P1：ssh-ops 从 Bot 启用集移除 → 撤销 SSH 能力（晚绑定：SSH 服务
    // 在 start 后段构造；未装配 = 0）。
    revokeSsh: async (botId) => (await services.sshHosts?.revokeForBotCapability(botId)) ?? 0,
  });
  const publishInterrupted = permissionEffects.publishInterrupted;
  const revokeMcp = permissionEffects.revokeMcp;
  /** `bots.update` 与设置目录 Bot 条目共用的写入路径（校验 → 写 → 锁外中断 / 收回授权）。 */
  const botProfileDeps = {
    bots: domain.bots,
    settings: domain.settings,
    agentCatalog: () => services.agents?.catalog() ?? [],
    browserProfiles: domain.browserProfiles,
    effects: permissionEffects,
    publish,
  };
  // P12-B: one in-flight preparation at a time (per services instance) — the
  // wizard reopening mid-import shares the running state-machine pass.
  let wslPrepareInflight: Promise<WslStatusReport> | null = null;

  /**
   * Conversation view for RPC output. `principalId` (62.11 C3 / C5): when the
   * caller has a principal, the unread count reads that principal's
   * `conversation_reads` row (missing row = 0) instead of the conversation-wide
   * `last_read_seq`; dm conversations carry their principal roster
   * (`peerPrincipalIds`, for the renderer's member cards).
   */
  const conversationView = async (
    conversation: Conversation,
    options?: { principalId?: string | null },
  ): Promise<Conversation> => {
    const principalId = options?.principalId ?? null;
    const lastReadSeq =
      principalId !== null
        ? await domain.conversations.lastReadSeqOf(conversation.id, principalId)
        : conversation.lastReadSeq;
    return {
      ...conversation,
      // D75 §2.4.3: only user-visible rows count (private task entries and
      // internal events advance last_seq but are never shown).
      unreadCount:
        conversation.lastSeq > lastReadSeq
          ? await domain.messages.countVisibleAfter(conversation.id, lastReadSeq)
          : 0,
      runningBotIds: orchestrator.runningBotIds(conversation.id),
      bot:
        conversation.directBotId !== null
          ? ((await domain.bots.get(conversation.directBotId)) ?? null)
          : null,
      ...(conversation.type === 'project'
        ? {
            memberPreviews: await domain.projects.memberPreviews(conversation.id),
            // P2 注入模型：项目详情输出叠加授权的插件（project_plugins 表）。
            plugins: await domain.projects.pluginsOf(conversation.id),
            // P2 扩展：项目级精确连接授权（project_plugin_connections 表）。
            pluginConnections: await domain.projects.pluginConnectionsOf(conversation.id),
          }
        : {}),
      ...(conversation.type === 'dm'
        ? {
            peerPrincipalIds: (await domain.conversations.principals(conversation.id)).map(
              (p) => p.principalId,
            ),
          }
        : {}),
    };
  };

  /**
   * Caller eligibility (62.04 §2 会话资格): a caller without access gets
   * NOT_FOUND so the existence of other principals' conversations is not
   * leaked. Only consulted when a caller context is present — the dormant
   * path never reaches this.
   */
  const assertConversationAccessible = async (
    conversationId: string,
    principalId: string,
  ): Promise<void> => {
    if (!(await domain.conversations.accessibleBy(conversationId, principalId))) {
      throw new AppError('NOT_FOUND', '会话不存在');
    }
  };

  /**
   * 对话内应用设置：设置页的整对象保存与目录适配器的条目级写入共用一把写锁（settings/write-lock.ts），
   * 成功后按前后差异补发 `settings.changed{itemIds}`。
   */
  const settingsCatalog = services.settingsCatalog;
  const publishSettingsChanged = (itemIds: readonly string[]): void => {
    if (settingsCatalog !== null) settingsCatalog.publishChanged(itemIds);
    else if (itemIds.length > 0) publish('settings.changed', { itemIds: [...new Set(itemIds)] });
  };
  const settingsLocked = <T>(task: () => T | Promise<T>): Promise<T> =>
    settingsCatalog !== null ? settingsCatalog.runLocked(task) : Promise.resolve().then(task);

  const methods: Record<string, RpcMethodSpec> = {
    'settings.get': method(voidInput, settingsGetOutputSchema, async () => domain.settings.get()),
    // 写锁只罩住「读最新 → 合并 → 写回」的同步关键区；MCP 断连 / 清理 / 撤销授权等网络副作用在锁外。
    // 设置页按整对象保存（capabilityModels / webSearch / mcpServers 由表单快照整体提交）：渲染层带上
    // 补丁出发时的快照 `base`，锁内与最新设置三方合并（mergePatchOnto）——表单没改的字段保留最新值，
    // 过期表单不再覆盖 Bot 直改、设置卡或别处刚做的修改。不带 `base` 的老调用方仍是整体覆盖。
    'settings.update': method(
      settingsUpdateInputSchema,
      settingsGetOutputSchema,
      async (rawInput) => {
        const previous = await domain.settings.get();
        const { base, ...patch } = rawInput;
        /** 补丁按最新设置三方合并后的样子（`base` 缺省时就是补丁本身）。 */
        const resolve = (latest: Settings): typeof patch =>
          mergePatchOnto(patch, base, latest as unknown as Record<string, unknown>);
        const input = resolve(previous);
        if (
          input.defaultTaskAgentId !== undefined &&
          input.defaultTaskAgentId.length > 0 &&
          !(services.agents?.catalog() ?? []).some((entry) => entry.id === input.defaultTaskAgentId)
        ) {
          throw new AppError('INVALID_INPUT', `智能体「${input.defaultTaskAgentId}」不在目录中`);
        }
        if (input.mcpServers !== undefined) {
          // D73 P1: the `conn_` id prefix is reserved for catalog connections (McpService uses the
          // connection id as the synthesized server's id), so a custom server may not take it.
          const reserved = input.mcpServers.find((server) => isCatalogConnectionId(server.id));
          if (reserved !== undefined) {
            throw new AppError(
              'INVALID_INPUT',
              `MCP 服务器 ID 不能以「conn_」开头（保留给连接应用）：${reserved.id}`,
            );
          }
          // D73: an OAuth server switched to none/headers, or pointed at another URL, must
          // lose its connection first (revoke + clear the vault) — the tokens are bound to
          // the old URL. Done before the replacement so no run can pair old tokens with the
          // new URL; an in-flight interactive flow for it is cancelled too.
          for (const server of previous.mcpServers) {
            const after = input.mcpServers.find((entry) => entry.id === server.id);
            if (after !== undefined && oauthBindingChanged(server, after)) {
              services.apps?.flows.cancelForServer(server.id);
            }
          }
          await services.appRuntime?.disconnector.reconcileServers(
            previous.mcpServers,
            input.mcpServers,
          );
        }
        // 合并一律基于锁内读到的**最新**设置（上面有 await：期间 core 自有字段，如
        // `apps.localConnectors`、agents 的安装状态，可能被别的路径改过，拿旧快照回写会丢改动）。
        const { current, next } = await settingsLocked(async () => {
          const current = await domain.settings.get();
          const {
            onboarding: onboardingPatch,
            apps: appsPatch,
            agents: agentsPatch,
            inkcopLocalCollab: inkcopLocalCollabPatch,
            taskLoop: taskLoopPatch,
            taskConcurrency: taskConcurrencyPatch,
            ...rest
          } = resolve(current);
          // D104：插件登记的 MCP server 只能经插件管线增删改结构。必须在锁内、用最新设置
          // 比对（表单提交的是整份快照，不能拿它自带的 `base` 比）。
          if (rest.mcpServers !== undefined) {
            assertPluginServersIntact(current.mcpServers, rest.mcpServers);
          }
          const latestApps = current.apps;
          // P13 任务 4: the onboarding patch is partial; store the merged state so
          // a step writing one flag never erases the others.
          const next = await domain.settings.update({
            ...rest,
            ...(onboardingPatch !== undefined
              ? { onboarding: { ...current.onboarding, ...onboardingPatch } }
              : {}),
            // agents: merged per id onto the stored value (never a whole-map
            // overwrite: a stale renderer snapshot must not undo a finished
            // install). installedVersion / source are core-owned (agents.*).
            ...(agentsPatch !== undefined
              ? {
                  agents: {
                    ...current.agents,
                    ...Object.fromEntries(
                      Object.entries(agentsPatch).map(([id, value]) => [
                        id,
                        agentSettingSchema.parse({ ...(current.agents[id] ?? {}), ...value }),
                      ]),
                    ),
                  },
                }
              : {}),
            // D73 P2: only `developerMode` is renderer-writable; the other apps fields are core-owned.
            ...(appsPatch !== undefined
              ? {
                  apps: {
                    ...latestApps,
                    developerMode: appsPatch.developerMode ?? latestApps.developerMode,
                    taintGuard: appsPatch.taintGuard ?? latestApps.taintGuard,
                  },
                }
              : {}),
            // D93 任务 Loop：部分 patch，与已存值合并。
            ...(taskLoopPatch !== undefined
              ? { taskLoop: { ...current.taskLoop, ...taskLoopPatch } }
              : {}),
            // 任务并发上限：部分 patch，与已存值合并（只改全局时不丢本对话上限）。
            ...(taskConcurrencyPatch !== undefined
              ? { taskConcurrency: { ...current.taskConcurrency, ...taskConcurrencyPatch } }
              : {}),
            // InkCop 同机协作 v0.2：部分 patch。
            ...(inkcopLocalCollabPatch !== undefined
              ? {
                  inkcopLocalCollab: {
                    ...current.inkcopLocalCollab,
                    ...inkcopLocalCollabPatch,
                  },
                }
              : {}),
          });
          return { current, next };
        });
        services.scheduler?.setConcurrency(next.providerConcurrency);
        if (input.mcpServers !== undefined) {
          // D73 P1: a server dropped by this replacement (not via `mcp.removeServer`) takes its
          // tool-lock rows, connection row and tokens with it — no orphans left behind. Only a
          // server that is really gone from the saved settings is cleaned.
          for (const server of previous.mcpServers) {
            if (next.mcpServers.some((entry) => entry.id === server.id)) continue;
            await services.appRuntime?.disconnector.removeCustomServer(server.id);
            await services.mcpb?.afterServerRemoved(previous.mcpServers, server.id);
          }
        }
        if (input.mcpServers !== undefined) {
          // W3（D78）: server switched off / removed, autoApprove on → off, a tool
          // policy auto → ask or disabled — the bots using it lose their running tasks.
          await permissionEffects.revokeMcpServerChanges(previous.mcpServers, next.mcpServers);
        }
        if (input.launchAtLogin !== undefined && input.launchAtLogin !== previous.launchAtLogin) {
          // P13 任务 3: the main process applies the OS login item on this event
          // (platform port B → setLoginItemSettings / XDG autostart).
          publish('platform.autostart', { enabled: next.launchAtLogin });
        }
        publishSettingsChanged(
          itemIdsForSettingsPaths(
            changedSettingsPaths(
              current as unknown as Record<string, unknown>,
              next as unknown as Record<string, unknown>,
              Object.keys(patch),
            ),
          ),
        );
        return next;
      },
    ),

    'providers.list': method(voidInput, providersListOutputSchema, async () => ({
      providers: await domain.providers.list(),
    })),
    'providers.setKey': method(providersSetKeyInputSchema, okOutputSchema, async (input) => {
      await domain.providers.setKey(input.provider, input.key);
      return { ok: true as const };
    }),
    'providers.addKey': method(providersAddKeyInputSchema, okOutputSchema, async (input) => {
      await domain.providers.addKey(input.provider, input.key);
      return { ok: true as const };
    }),
    'providers.removeKeyAt': method(
      providersRemoveKeyAtInputSchema,
      okOutputSchema,
      async (input) => {
        await domain.providers.removeKeyAt(input.provider, input.index);
        return { ok: true as const };
      },
    ),
    'providers.setKeyMeta': method(
      providersSetKeyMetaInputSchema,
      okOutputSchema,
      async (input) => {
        await domain.providers.setKeyMeta(input.provider, input.index, {
          ...(input.alias !== undefined ? { alias: input.alias } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        });
        return { ok: true as const };
      },
    ),
    'providers.removeKey': method(providerNameInputSchema, okOutputSchema, async (input) => {
      await domain.providers.removeKey(input.provider);
      return { ok: true as const };
    }),
    'providers.test': method(providersTestInputSchema, okOutputSchema, async (input) => {
      await domain.providers.test(
        input.provider,
        input.model,
        input.capability,
        input.keyOverride,
        input.keyIndex,
      );
      return { ok: true as const };
    }),
    'providers.fetchModels': method(
      providersFetchModelsInputSchema,
      providersFetchModelsOutputSchema,
      async (input) => ({ models: await domain.providers.fetchModels(input) }),
    ),

    // --- 统一媒体调用：网关按模型引用的厂商自动路由 -------------------------
    // DEV-133：media.generateImage / media.generateVideo / media.videoStatus
    // 已删除——图像 / 视频生成统一由能力模型插件条目提供（Bot 工具域），
    // 不再有全局槽位 RPC。
    'media.synthesizeSpeech': method(
      mediaSynthesizeSpeechInputSchema,
      mediaSynthesizeSpeechOutputSchema,
      async (input) =>
        // 语音对话模式播报（53）：渲染层前台行为，不属于任何 Bot / 对话
        // （Bot 的 generate_speech 走工具层自己的 usage 上下文）。
        services.media!.synthesizeSpeech(input, { loopType: 'voice_reply' }),
    ),
    'media.transcribeSpeech': method(
      mediaTranscribeSpeechInputSchema,
      mediaTranscribeSpeechOutputSchema,
      async (input) =>
        // 语音输入（26）：用户前台行为，不属于任何 Bot / 对话。
        services.media!.transcribeSpeech(input, { loopType: 'voice_input' }),
    ),
    'media.rerank': method(mediaRerankInputSchema, mediaRerankOutputSchema, async (input) =>
      // M4.5 P2 worker op `memory.rerank` 的 RPC 半边：无对话 / run 归属，用量记在
      // memory 循环类型下（与记忆检索重排同一记账口径；token 按厂商 usage 入账）。
      // 截断 / top_n 上限 / 缓存 / 并发合流都在 MediaService.rerank 内统一生效。
      services.media!.rerank(input, { loopType: 'memory' }),
    ),
    'media.understandImage': method(
      mediaUnderstandImageInputSchema,
      mediaUnderstandImageOutputSchema,
      async (input) => services.media!.understandImage(input),
    ),

    // --- MCP（docs/design/23-mcp-and-subagent.md D65） ------------------------
    'mcp.test': method(mcpTestInputSchema, mcpTestOutputSchema, async (input) => {
      if (!services.mcp) throw new AppError('NOT_IMPLEMENTED', 'MCP 模块未就绪');
      return services.mcp.testServer(input.server, input.secretValues);
    }),
    'mcp.setSecret': method(mcpSetSecretInputSchema, okOutputSchema, async (input) => {
      if (!services.mcp) throw new AppError('NOT_IMPLEMENTED', 'MCP 模块未就绪');
      // P4-M2：实例 server 的凭据只能走实例表单（plugins.instances.update）——直写
      // secrets 会绕过厂商模版的锁定值与占位符契约。固定投影（plugin 来源）同样拒绝，
      // 与 settings.update 的 PLUGIN_MANAGED 口径一致。
      const managed = (await services.domain!.settings.get()).mcpServers.find(
        (server) => server.id === input.serverId,
      );
      if (managed?.source?.kind === 'instance') {
        throw new AppError(
          'PLUGIN_MANAGED',
          `「${managed.name}」由插件实例管理，请在插件卡里更新该服务`,
        );
      }
      if (managed?.source?.kind === 'plugin') {
        throw new AppError(
          'PLUGIN_MANAGED',
          `「${managed.name}」由插件 ${managed.source.pluginId} 管理，请在扩展中心「已安装」里卸载该插件`,
        );
      }
      await services.domain!.secrets.setValue(
        `mcp:${input.serverId}:${input.kind}:${input.name}`,
        input.value,
      );
      return { ok: true as const };
    }),
    'mcp.removeSecret': method(mcpRemoveSecretInputSchema, okOutputSchema, async (input) => {
      if (!services.mcp) throw new AppError('NOT_IMPLEMENTED', 'MCP 模块未就绪');
      const managed = (await services.domain!.settings.get()).mcpServers.find(
        (server) => server.id === input.serverId,
      );
      if (managed?.source?.kind === 'instance') {
        throw new AppError(
          'PLUGIN_MANAGED',
          `「${managed.name}」由插件实例管理，请在插件卡里更新该服务`,
        );
      }
      if (managed?.source?.kind === 'plugin') {
        throw new AppError(
          'PLUGIN_MANAGED',
          `「${managed.name}」由插件 ${managed.source.pluginId} 管理，请在扩展中心「已安装」里卸载该插件`,
        );
      }
      await services.domain!.secrets.removeValue(
        `mcp:${input.serverId}:${input.kind}:${input.name}`,
      );
      return { ok: true as const };
    }),
    // W5：设置页逐工具策略——工具名、风险档与判定来源。
    'mcp.toolRisks': method(mcpToolRisksInputSchema, mcpToolRisksOutputSchema, async (input) => {
      if (!services.mcp) throw new AppError('NOT_IMPLEMENTED', 'MCP 模块未就绪');
      return services.mcp.toolRisks(input.serverId);
    }),

    // --- 联网检索（docs/design/21-web-search.md） ---------------------------
    'websearch.test': method(webSearchTestInputSchema, webSearchTestOutputSchema, async (input) => {
      if (!services.search) throw new AppError('NOT_IMPLEMENTED', '检索模块未就绪');
      return services.search.test(input.provider, input.key, input.keyIndex);
    }),
    'websearch.keys': method(voidInput, webSearchKeysOutputSchema, async () => {
      if (!services.search) throw new AppError('NOT_IMPLEMENTED', '检索模块未就绪');
      return { providers: await services.search.keys() };
    }),
    'websearch.setKey': method(webSearchSetKeyInputSchema, okOutputSchema, async (input) => {
      if (!services.search) throw new AppError('NOT_IMPLEMENTED', '检索模块未就绪');
      await services.search.setKey(input.provider, input.key);
      return { ok: true as const };
    }),
    'websearch.addKey': method(webSearchAddKeyInputSchema, okOutputSchema, async (input) => {
      if (!services.search) throw new AppError('NOT_IMPLEMENTED', '检索模块未就绪');
      await services.search.addKey(input.provider, input.key);
      return { ok: true as const };
    }),
    'websearch.removeKey': method(webSearchRemoveKeyInputSchema, okOutputSchema, async (input) => {
      if (!services.search) throw new AppError('NOT_IMPLEMENTED', '检索模块未就绪');
      await services.search.removeKey(input.provider);
      return { ok: true as const };
    }),
    'websearch.removeKeyAt': method(
      webSearchRemoveKeyAtInputSchema,
      okOutputSchema,
      async (input) => {
        if (!services.search) throw new AppError('NOT_IMPLEMENTED', '检索模块未就绪');
        await services.search.removeKeyAt(input.provider, input.index);
        return { ok: true as const };
      },
    ),
    'websearch.setKeyMeta': method(
      webSearchSetKeyMetaInputSchema,
      okOutputSchema,
      async (input) => {
        if (!services.search) throw new AppError('NOT_IMPLEMENTED', '检索模块未就绪');
        await services.search.setKeyMeta(input.provider, input.index, {
          ...(input.alias !== undefined ? { alias: input.alias } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        });
        return { ok: true as const };
      },
    ),

    'inkcop.health': method(z.object({}).default({}), inkcopHealthOutputSchema, async () => {
      const settings = await domain.settings.get();
      const discovered = readInkcopEndpoint();
      const discoveredApiKey = discovered.ok ? discovered.endpoint.token : undefined;
      const discoveredBaseUrl = discovered.ok ? inkcopBaseUrl(discovered.endpoint) : undefined;
      const discoverFields = {
        ...(discoveredApiKey !== undefined ? { discoveredApiKey } : {}),
        ...(discoveredBaseUrl !== undefined ? { discoveredBaseUrl } : {}),
      };
      const client = inkcopClientFromSettings(settings);
      try {
        const health = await client.health();
        return {
          online: true as const,
          version: health.version,
          app: health.app,
          ...discoverFields,
        };
      } catch (error) {
        if (error instanceof InkcopAuthError) {
          return {
            online: false as const,
            authError: true as const,
            tip: inkcopAuthTip(null),
            ...discoverFields,
          };
        }
        if (error instanceof InkcopOfflineError || error instanceof InkcopHttpError) {
          return {
            online: false as const,
            tip: inkcopOfflineTip(null),
            ...discoverFields,
          };
        }
        throw error;
      }
    }),
    'inkcop.listAgents': method(
      z.object({}).default({}),
      inkcopListAgentsOutputSchema,
      async () => {
        const client = inkcopClientFromSettings(await domain.settings.get());
        try {
          await client.health();
        } catch (error) {
          if (error instanceof InkcopAuthError) {
            return {
              online: false as const,
              agents: [],
              authError: true as const,
              tip: inkcopAuthTip(null),
            };
          }
          if (error instanceof InkcopOfflineError || error instanceof InkcopHttpError) {
            return { online: false as const, agents: [], tip: inkcopOfflineTip(null) };
          }
          throw error;
        }
        try {
          const listed = await client.listAgents();
          return { online: true as const, agents: listed.agents };
        } catch (error) {
          // Server not yet on v0.2: fall back to main_agent stub so UI can still bind.
          if (error instanceof InkcopHttpError && (error.status === 404 || error.status === 501)) {
            return {
              online: true as const,
              agents: [{ key: 'main_agent', name: '主智能体', kind: 'main' as const }],
              tip: 'InkCop 尚未提供 /v1/agents，暂仅列出主智能体',
            };
          }
          if (error instanceof InkcopAuthError) {
            return {
              online: false as const,
              agents: [],
              authError: true as const,
              tip: inkcopAuthTip(null),
            };
          }
          if (error instanceof InkcopOfflineError) {
            return { online: false as const, agents: [], tip: inkcopOfflineTip(null) };
          }
          throw error;
        }
      },
    ),
    'bots.list': method(voidInput, botsListOutputSchema, async () => ({
      bots: await domain.bots.listActive(),
    })),
    'bots.get': method(botIdInputSchema, botGetOutputSchema, async (input) => ({
      bot: await domain.bots.get(input.id),
    })),
    'bots.create': method(botsCreateInputSchema, botGetOutputSchema, async (input) => {
      assertAgentSelectable(services.agents?.catalog() ?? [], input.profile.runtime.agent.id);
      // The setup interview drives save_profile / finish_setup host tools that
      // an external agent never receives (P1/P2) — it would stay interviewing.
      // ''（跟随应用默认）与 'builtin' 都不是外部智能体，不受此限。
      const createdAgentId = input.profile.runtime.agent.id;
      if (input.interview && createdAgentId.length > 0 && createdAgentId !== 'builtin') {
        throw new AppError(
          'INVALID_INPUT',
          '对话式新建暂不支持外部智能体：请先用内置模型创建，再切换',
        );
      }
      // W8: only an existing shared browser profile ('' = private).
      await domain.browserProfiles.assertSelectable(input.profile.runtime.browser_profile);
      const bot = await domain.bots.create(input.profile, { interview: input.interview });
      publish('bot.updated', { bot });
      return { bot };
    }),
    /**
     * 对话式创建第二步（UI 改版）：打开直聊并确定性下发问候 + 固定首问卡片
     *（含预置候选答案），不触发 LLM run——零延迟出题；用户作答后才由
     * orchestrator 起第一个响应 run。
     */
    /**
     * 管家（D70）：确保唯一管家存在并打开其私聊。新用户引导完成时以
     * interview=true 调用（管家进入组队访谈）；幂等，已存在则原样返回。
     */
    'butler.ensure': method(butlerEnsureInputSchema, butlerEnsureOutputSchema, async (input) =>
      orchestrator.ensureButler(input.interview === true ? { interview: true } : {}),
    ),
    'butler.acceptRoute': method(
      butlerAcceptRouteInputSchema,
      butlerAcceptRouteOutputSchema,
      async (input) => ({ message: await orchestrator.acceptRoute(input.messageId) }),
    ),
    'bots.interview.start': method(botIdInputSchema, interviewStartOutputSchema, async (input) => {
      const bot = await domain.bots.getOrThrow(input.id);
      if (bot.status !== 'active') {
        throw new AppError('CONVERSATION_READ_ONLY', `员工 ${input.id} 已删除`);
      }
      if (bot.setupState !== 'interviewing') {
        throw new AppError('INVALID_INPUT', `员工 ${input.id} 不在初始化访谈中`);
      }
      const { conversation, created } = await domain.conversations.openDirect(bot.id);
      if (created) publish('conversation.updated', { conversation });
      await orchestrator.beginSetupInterview(bot.id, conversation.id);
      return { conversationId: conversation.id };
    }),
    /**
     * 初始化问询的用户回答（UI 改版）：不走草稿/普通气泡——落一条带
     * setupAnswer 标记的用户消息并触发响应 run，渲染层由问题卡片展示回答。
     */
    'bots.interview.answer': method(
      interviewAnswerInputSchema,
      interviewAnswerOutputSchema,
      async (input) => {
        const principalId = callerPrincipal();
        const message = await orchestrator.answerSetupQuestion(
          input.conversationId,
          input.text,
          principalId !== null ? { id: principalId, name: null } : undefined,
        );
        return { message };
      },
    ),
    /**
     * 访谈目录卡作答（19/D59）：选择目录则先绑定 workdir，然后把首答与目录
     * 决定一起投递给 Bot（首个响应 run 开始）。
     */
    'bots.interview.answerPath': method(
      interviewAnswerPathInputSchema,
      interviewAnswerPathOutputSchema,
      async (input) => {
        const principalId = callerPrincipal();
        const message = await orchestrator.answerSetupPath(
          input.conversationId,
          input.path,
          principalId !== null ? { principal: { id: principalId, name: null } } : undefined,
        );
        return { message };
      },
    ),
    // 与设置目录的 Bot 条目适配器同一条写入路径（settings/bot-profile-update.ts）：校验 → 写 →
    // bot.updated；锁外再中断任务 / 关页面 / 收回 MCP 与连接授权。带 `base` 时与最新 Profile
    // 三方合并，右栏过期的整表单不再覆盖 Bot 刚直改的字段。
    'bots.update': method(botsUpdateInputSchema, botGetOutputSchema, async (input) => {
      const update = await settingsLocked(async () =>
        applyBotProfileUpdate(botProfileDeps, input.id, input.profile, input.base),
      );
      publishSettingsChanged(update.changedItemIds);
      const warnings = await update.settle();
      if (warnings.length > 0) {
        services.logger.warn({ botId: input.id, warnings }, 'bots.update side effects failed');
      }
      return { bot: update.bot };
    }),
    'bots.avatar.upload': method(
      botsAvatarUploadInputSchema,
      botsAvatarUploadOutputSchema,
      async (input) => {
        const bot = await domain.avatars.upload(
          input.id,
          input.mime,
          Buffer.from(input.bytesBase64, 'base64'),
        );
        publish('bot.updated', { bot });
        return { bot };
      },
    ),
    'bots.avatar.data': method(
      botsAvatarDataInputSchema,
      botsAvatarDataOutputSchema,
      async (input) => {
        const data = await domain.avatars.read(input.id, input.file);
        return { mime: data.mime, base64: data.base64 };
      },
    ),
    // 遮罩形状只写 `bots.avatar_mask`（不是 Profile 字段），与头像上传分开。
    'bots.avatar.mask': method(botsAvatarMaskInputSchema, botGetOutputSchema, async (input) => {
      const bot = await domain.bots.setAvatarMask(input.id, input.mask);
      publish('bot.updated', { bot });
      return { bot };
    }),
    // 内边距同遮罩：只写 `bots.avatar_padding`（不是 Profile 字段），单独发布 bot.updated。
    'bots.avatar.padding': method(
      botsAvatarPaddingInputSchema,
      botGetOutputSchema,
      async (input) => {
        const bot = await domain.bots.setAvatarPadding(input.id, input.padding);
        publish('bot.updated', { bot });
        return { bot };
      },
    ),
    // 强调色同遮罩：只写 `bots.accent_color`（不是 Profile 字段），单独发布
    // bot.updated。与上传头像解耦——上传 / 裁切 / 遮罩 / 内边距都不改它。
    'bots.accent.color': method(botsAccentColorInputSchema, botGetOutputSchema, async (input) => {
      const bot = await domain.bots.setAccentColor(input.id, input.color);
      publish('bot.updated', { bot });
      return { bot };
    }),
    // 用户头像：落盘 + 写 settings.userProfileAvatar 在同一把设置写锁里；发布
    // settings.changed 让设置页 / 侧栏头像即时刷新。
    'user.avatar.upload': method(
      userAvatarUploadInputSchema,
      userAvatarUploadOutputSchema,
      async (input) => {
        const avatar = await settingsLocked(async () =>
          domain.userProfileAvatars.upload(input.mime, Buffer.from(input.bytesBase64, 'base64')),
        );
        publishSettingsChanged(itemIdsForSettingsPaths(['userProfileAvatar']));
        return { avatar };
      },
    ),
    'user.avatar.data': method(
      userAvatarDataInputSchema,
      userAvatarDataOutputSchema,
      async (input) => {
        const data = await domain.userProfileAvatars.read(input.file);
        return { mime: data.mime, base64: data.base64 };
      },
    ),
    'bots.delete': method(botIdInputSchema, okOutputSchema, async (input) => {
      // Captured BEFORE deleteBot: the cascade drops the member rows, so the
      // affected projects are unenumerable afterwards — their open member lists
      // still need the push (deleted bot leaves the cards / @ popup and its
      // history messages render under its id, docs/design/01-conversation.md).
      const projectIds = await domain.lifecycle.projectConversationIdsOf(input.id);
      await domain.lifecycle.deleteBot(input.id);
      publish('bot.deleted', { id: input.id });
      // Direct conversations just turned read-only; push their new state.
      for (const conversation of await domain.conversations.listDirectByBot(input.id)) {
        publish('conversation.updated', { conversation });
      }
      for (const conversationId of projectIds) {
        const conversation = await domain.conversations.get(conversationId);
        if (conversation) publish('conversation.updated', { conversation });
      }
      // 删除 Bot 会清掉它的分组负责人标记（layout.leaders 变化）。
      publish('sidebar.changed', { layout: await domain.sidebar.layout() });
      return { ok: true as const };
    }),
    'bots.deletionPreview': method(
      botIdInputSchema,
      botsDeletionPreviewOutputSchema,
      async (input) => domain.lifecycle.deletionPreview(input.id),
    ),
    // D154 Bot Home (docs/design/67-bot-home.md §5.2): the user-facing folder
    // summary. Reading never creates the folder; `info` itself refuses an
    // unsafe path (BOT_HOME_INVALID). An unknown bot is NOT_FOUND.
    'bots.home.info': method(botsHomeInfoInputSchema, botsHomeInfoOutputSchema, async (input) => {
      if ((await domain.bots.get(input.id)) === null) {
        throw new AppError('NOT_FOUND', `员工 ${input.id} 不存在`);
      }
      if (services.botHome === null) {
        throw new AppError('INTERNAL', '员工文件夹服务不可用');
      }
      return services.botHome.info(input.id);
    }),
    // Destructive (design 67 §5.2): `botsHomeClearInputSchema` already pins
    // `confirm: true`, so the handler never re-asks. A running home task is
    // BOT_HOME_BUSY and propagates unchanged (the RPC layer serializes code).
    'bots.home.clear': method(
      botsHomeClearInputSchema,
      botsHomeClearOutputSchema,
      async (input) => {
        if ((await domain.bots.get(input.id)) === null) {
          throw new AppError('NOT_FOUND', `员工 ${input.id} 不存在`);
        }
        if (services.botHome === null) {
          throw new AppError('INTERNAL', '员工文件夹服务不可用');
        }
        return services.botHome.clear(input.id);
      },
    ),
    // T10 bots.composeReply（代答场景的一次性无工具轻量生成）：run + 记账同
    // light-judgement 先例（usage_ledger.run_id 非空、conversation_id NULL）；
    // 只注入该 Bot 的人设与调用方 instructions——不注入本机记忆与画像原文。
    'bots.composeReply': method(
      botsComposeReplyInputSchema,
      botsComposeReplyOutputSchema,
      async (input) => {
        const bot = await domain.bots.get(input.botId);
        if (bot === null) throw new AppError('NOT_FOUND', `员工 ${input.botId} 不存在`);
        const route = (await services.llmRouter?.resolveForBot(input.botId, 'triage')) ?? null;
        return composeBotReply(
          {
            route,
            runs: domain.runs,
            usage: domain.usage,
            logger: services.logger,
          },
          { bot, transcript: input.transcript, instructions: input.instructions },
        );
      },
    ),
    // D48 Bot 模板（docs/design/48-bot-template-export.md）：导出预览 / 写文件 /
    // 导入预览（sha256 防确认后替换，同 mcpb 模式）/ 从模板新建 Bot。
    'bots.templatePreview': method(
      botsTemplatePreviewInputSchema,
      botsTemplatePreviewOutputSchema,
      async (input) => domain.botTemplates.preview(input.botId),
    ),
    'bots.templateExport': method(
      botsTemplateExportInputSchema,
      botsTemplateExportOutputSchema,
      async (input) => domain.botTemplates.exportTo(input.botId, input.path),
    ),
    'bots.templateInspect': method(
      botsTemplateInspectInputSchema,
      botsTemplateInspectOutputSchema,
      async (input) => domain.botTemplates.inspect(input.path),
    ),
    'bots.templateImport': method(
      botsTemplateImportInputSchema,
      botsTemplateImportOutputSchema,
      async (input) => {
        const result = await domain.botTemplates.importFrom(input.path, input.sha256);
        const bot = await domain.bots.get(result.botId);
        if (bot) publish('bot.updated', { bot });
        return result;
      },
    ),

    'conversations.list': method(voidInput, conversationsListOutputSchema, async () => {
      // 62.11 C3：有调用者时只返回其 owner / 参与的会话；无调用者 = 现状。
      const principalId = callerPrincipal();
      const visible = await (principalId !== null
        ? await domain.conversations.listForPrincipal(principalId, { visibleOnly: true })
        : await domain.conversations.listVisible());
      // 左栏预览（每个会话最后一条可预览消息：文本或卡片摘要）随列表一并
      // 下发：启动时不逐个打开会话也能看到「最后一条消息」。
      const previews = await domain.messages.latestPreviewByConversation();
      return {
        // 已归档（已从对话列表移除）的会话不进列表，但仍留在通讯录里可恢复。
        conversations: await Promise.all(
          visible.map(async (conversation) => {
            const view = await conversationView(conversation, { principalId });
            const preview = previews[conversation.id];
            return preview === undefined
              ? view
              : { ...view, lastMessageText: preview.text, lastPreviewSeq: preview.seq };
          }),
        ),
      };
    }),
    /**
     * D157：Bot↔Bot 持久配对会话列表（左栏「Bot 对话」分组的数据源）。
     * 权限与 conversations.list 同口径：有调用者时只返回其 owner 的配对会话；
     * 无调用者（桌面单用户）只返回 owner 为空的单用户配对会话（fail-closed，
     * 不会把带 owner 的团队行暴露给无主上下文）。
     */
    'conversations.listPairs': method(voidInput, conversationsListPairsOutputSchema, async () => {
      const principalId = callerPrincipal();
      const pairs = await domain.conversations.listPairs(principalId);
      const previews = await domain.messages.latestPreviewByConversation();
      const activeCounts = new Map<string, number>();
      for (const delegation of await domain.delegations.listActive()) {
        const exchangeId = delegation.exchangeConversationId;
        if (exchangeId === null) continue;
        activeCounts.set(exchangeId, (activeCounts.get(exchangeId) ?? 0) + 1);
      }
      return {
        conversations: await Promise.all(
          pairs.map(async (conversation) => {
            const view = await conversationView(conversation, { principalId });
            const preview = previews[conversation.id];
            return {
              conversation:
                preview === undefined
                  ? view
                  : { ...view, lastMessageText: preview.text, lastPreviewSeq: preview.seq },
              activeDelegationCount: activeCounts.get(conversation.id) ?? 0,
            };
          }),
        ),
      };
    }),
    /** 通讯录名册：所有会话（含已从对话列表移除的归档会话）。 */
    'conversations.all': method(voidInput, conversationsAllOutputSchema, async () => {
      // 62.11 C3：有调用者时只返回其 owner / 参与的会话（归档含在内，语义对齐
      // 无调用者的 list()）；无调用者 = 现状。
      const principalId = callerPrincipal();
      const conversations = await (principalId !== null
        ? await domain.conversations.listForPrincipal(principalId, { visibleOnly: false })
        : await domain.conversations.list());
      return {
        conversations: await Promise.all(
          conversations.map(async (conversation) =>
            conversationView(conversation, { principalId }),
          ),
        ),
      };
    }),
    'conversations.get': method(
      conversationGetInputSchema,
      conversationGetOutputSchema,
      async (input) => {
        // 62.11 C3：有调用者时先资格校验，无资格 NOT_FOUND（不泄露存在性）。
        const principalId = callerPrincipal();
        if (principalId !== null) await assertConversationAccessible(input.id, principalId);
        const conversation = await domain.conversations.get(input.id);
        return {
          conversation: conversation ? await conversationView(conversation, { principalId }) : null,
        };
      },
    ),
    'conversations.openDirect': method(
      conversationsOpenDirectInputSchema,
      conversationsOpenDirectOutputSchema,
      async (input) => {
        await domain.bots.getOrThrow(input.botId);
        // 62.11 C3：有调用者时按 (Bot, 调用者) 取开直聊；Bot 可见性是团队层
        // (T4) 的职责，core 不在这里拒绝。
        const principalId = callerPrincipal();
        const { conversation, created } = await domain.conversations.openDirect(
          input.botId,
          principalId !== null ? { ownerPrincipalId: principalId } : undefined,
        );
        // 用户从界面打开某个 Bot 的对话 = 恢复它（此前被从对话列表移除）：
        // 一个 Bot 仍只有一个对话，历史延续。
        const restored = isArchivedConversation(conversation)
          ? await domain.conversations.setArchived(conversation.id, false)
          : conversation;
        if (created || restored !== conversation) {
          publish('conversation.updated', { conversation: restored });
        }
        return { conversation: await conversationView(restored, { principalId }), created };
      },
    ),
    'conversations.delete': method(
      conversationsDeleteInputSchema,
      conversationsDeleteOutputSchema,
      async (input) => {
        const principalId = callerPrincipal();
        if (principalId !== null) await assertConversationAccessible(input.id, principalId);
        await domain.lifecycle.deleteConversation(input.id);
        // 会话不存在了，语音模式即时态一并忘掉（渲染层可能来不及发关闭）。
        orchestrator.setVoiceMode(input.id, false);
        publish('conversation.deleted', { id: input.id });
        return { ok: true as const };
      },
    ),
    /** 从对话列表移除（归档）：数据全留，会话仍在通讯录里，可恢复。 */
    'conversations.archive': method(
      conversationsArchiveInputSchema,
      conversationsArchiveOutputSchema,
      async (input) => {
        const principalId = callerPrincipal();
        if (principalId !== null) await assertConversationAccessible(input.id, principalId);
        const conversation = await domain.conversations.setArchived(input.id, true);
        publish('conversation.updated', { conversation });
        return { conversation: await conversationView(conversation, { principalId }) };
      },
    ),
    /** 恢复已归档的会话：回到对话列表。 */
    'conversations.unarchive': method(
      conversationsArchiveInputSchema,
      conversationsArchiveOutputSchema,
      async (input) => {
        const principalId = callerPrincipal();
        if (principalId !== null) await assertConversationAccessible(input.id, principalId);
        const conversation = await domain.conversations.setArchived(input.id, false);
        publish('conversation.updated', { conversation });
        return { conversation: await conversationView(conversation, { principalId }) };
      },
    ),
    'conversations.markRead': method(
      conversationsMarkReadInputSchema,
      conversationsMarkReadOutputSchema,
      async (input) => {
        // 62.11 C5：有调用者时读状态写 conversation_reads（按主体），否则旧列。
        const principalId = callerPrincipal();
        if (principalId !== null) {
          await assertConversationAccessible(input.conversationId, principalId);
          await domain.conversations.markRead(input.conversationId, input.seq, principalId);
        } else {
          await domain.conversations.markRead(input.conversationId, input.seq);
        }
        const conversation = await domain.conversations.get(input.conversationId);
        if (conversation) {
          publish('conversation.updated', { conversation });
        }
        return { ok: true as const };
      },
    ),
    /**
     * 语音对话模式开关（53 号修订 v3）：只在 core 内存里记「该会话正处于语音
     * 模式」，供对话轮提示词与 Bot 回复标记使用；不落库、不推 conversation.updated
     *（对话本身没有变化，列表 / 视图无需重绘）。
     */
    'conversations.setVoiceMode': method(
      conversationsSetVoiceModeInputSchema,
      conversationsSetVoiceModeOutputSchema,
      async (input) => {
        const principalId = callerPrincipal();
        if (principalId !== null) {
          await assertConversationAccessible(input.conversationId, principalId);
        }
        const conversation = await domain.conversations.getOrThrow(input.conversationId);
        // 语音对话模式只存在于私聊 / 卡片对话（入口本身也只在非项目组会话显示）：
        // 项目组会让每个成员都拿到语音规则并回语音气泡，直接拒绝。dm（成员 ↔
        // 成员，无 Bot 参与回合）同样没有可朗读的 Bot 回复，一并排除。
        if (conversation.type === 'project' || conversation.type === 'dm') {
          throw new AppError('INVALID_INPUT', '语音对话模式仅用于私聊或卡片对话');
        }
        orchestrator.setVoiceMode(input.conversationId, input.active, currentRpcConnection());
        return { ok: true as const };
      },
    ),
    'conversations.members': method(
      conversationIdInputSchema,
      conversationsMembersOutputSchema,
      async (input) => {
        // 62.11 C3：有调用者时先资格校验（成员名单不外泄给无关主体）。
        const principalId = callerPrincipal();
        if (principalId !== null) {
          await assertConversationAccessible(input.conversationId, principalId);
        }
        return { members: await domain.projects.members(input.conversationId) };
      },
    ),

    'projects.create': method(
      projectsCreateInputSchema,
      projectsCreateOutputSchema,
      async (input) => {
        // 62.11 C3：有调用者时调用者以 role='lead' 入册（项目负责人）；客户端
        // 传入的其它 principalIds 原样透传（团队层 T4 起会忽略它们，加人只走
        // team.projects.addMembers）。
        const principalId = callerPrincipal();
        const conversation = await domain.projects.create(
          input,
          principalId !== null ? { leadPrincipalId: principalId } : undefined,
        );
        return { conversation };
      },
    ),
    'projects.setLead': method(
      projectsSetLeadInputSchema,
      projectsSetLeadOutputSchema,
      async (input) => ({
        conversation: await domain.projects.setLead(input.conversationId, input.botId),
      }),
    ),
    'projects.update': method(
      projectsUpdateInputSchema,
      projectsUpdateOutputSchema,
      async (input) => ({
        conversation: await domain.projects.update(input.conversationId, {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.goal !== undefined ? { goal: input.goal } : {}),
        }),
      }),
    ),
    'projects.addMembers': method(
      projectsAddMembersInputSchema,
      conversationsMembersOutputSchema,
      async (input) => ({
        members: await domain.projects.addMembers(input.conversationId, input.botIds),
      }),
    ),
    'projects.removeMember': method(
      projectsRemoveMemberInputSchema,
      okOutputSchema,
      async (input) => {
        await domain.projects.removeMember(input.conversationId, input.botId);
        return { ok: true as const };
      },
    ),
    /** P2 注入模型：整体替换项目组的叠加授权插件集（事件由领域层广播：conversation.updated + plugins.changed）。 */
    'projects.plugins.set': method(projectsPluginsSetInputSchema, okOutputSchema, async (input) => {
      const before = await domain.projects.pluginsOf(input.conversationId);
      await domain.projects.setPlugins(input.conversationId, input.pluginIds);
      // D152 4B 审查：项目叠加集移除 ssh-ops 也是撤销入口。只有「个人启用集里也没有
      // ssh-ops」的成员真正失去这项能力：撤销它们在该会话的 grants、取消该会话里它们的
      // 待决 ssh 卡、中断它们在该会话用过 SSH 的任务。仍在自己 profile 里启用 ssh-ops
      // 的成员不受影响。会话本身不按对话断开（broker 会话键是 bot+host，可能还被该 Bot
      // 的其它对话使用）；执行门禁（sshPluginActive 每次执行与决策后复检读同一有效集）
      // 已经立即关闭。
      if (before.includes(SSH_OPS_PLUGIN_ID) && !input.pluginIds.includes(SSH_OPS_PLUGIN_ID)) {
        const members = await domain.projects.members(input.conversationId);
        const losing = members
          .map((member) => member.bot)
          .filter(
            (bot) =>
              bot.status === 'active' &&
              !(bot.profile.runtime.plugin_ids ?? []).includes(SSH_OPS_PLUGIN_ID),
          );
        for (const bot of losing) {
          await services.sshHostGrants?.revokeForBotAndConversation(bot.id, input.conversationId);
          await domain.approvals.cancelPendingForSshConversation(input.conversationId, bot.id);
        }
        if (losing.length > 0) {
          const count = await domain.revocations.emit({
            scope: 'ssh',
            reason: 'plugin_disabled',
            botIds: losing.map((bot) => bot.id),
            conversationId: input.conversationId,
          });
          if (count > 0) {
            publish('tasks.interrupted', { count, reason: 'ssh_revoked', scope: 'ssh' });
          }
        }
      }
      return { ok: true as const };
    }),
    /** P2 扩展：整体替换项目组对某插件某 kind 的授权连接集（事件由领域层广播）。 */
    'projects.plugins.setConnections': method(
      projectsPluginsSetConnectionsInputSchema,
      okOutputSchema,
      async (input) => {
        await domain.projects.setPluginConnections(
          input.conversationId,
          input.pluginId,
          input.kind,
          input.refIds,
        );
        return { ok: true as const };
      },
    ),
    'episodes.get': method(episodesGetInputSchema, episodesGetOutputSchema, async (input) => {
      const episode = await orchestrator.episodes.get(input.id);
      if (episode === null) throw new AppError('NOT_FOUND', `协作回合 ${input.id} 不存在`);
      return { episode };
    }),
    'episodes.resume': method(
      episodesResumeInputSchema,
      episodesResumeOutputSchema,
      async (input) => ({
        episode: await orchestrator.episodes.resume(input.id),
      }),
    ),
    'episodes.stop': method(episodesStopInputSchema, episodesStopOutputSchema, async (input) => ({
      episode: await orchestrator.episodes.stop(input.id),
    })),

    'messages.list': method(messagesListInputSchema, messagesListOutputSchema, async (input) => {
      // 62.11 C4 / C6：有调用者时先做会话资格校验（无资格 NOT_FOUND）。
      const principalId = callerPrincipal();
      if (principalId !== null) {
        await assertConversationAccessible(input.conversationId, principalId);
      }
      // 62.11 C6 增量补拉：afterSeq / changedSince 走 listIncremental（升序 /
      // 变更时间序，含编辑与撤回的行），出参带可选 cursor；无调用者且无增量
      // 参数 = 现状分页。
      if (input.afterSeq !== undefined || input.changedSince !== undefined) {
        const incremental = await domain.messages.listIncremental(
          input.conversationId,
          {
            ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
            ...(input.changedSince !== undefined ? { changedSince: input.changedSince } : {}),
          },
          input.limit,
        );
        return {
          messages: incremental.messages,
          ...(incremental.cursor !== undefined ? { cursor: incremental.cursor } : {}),
        };
      }
      return {
        // 内部事务事件在 SQL 层（listVisible，isVisibleToUser 的存储层镜像）
        // 就被排除：分页计数只含可见消息，短页不会截断历史
        // （docs/design/01-conversation.md 消息原则）。
        messages: await domain.messages.listVisible(input.conversationId, {
          beforeSeq: input.beforeSeq,
          limit: input.limit,
        }),
      };
    }),
    'messages.search': method(
      messagesSearchInputSchema,
      messagesSearchOutputSchema,
      async (input) => {
        const principalId = callerPrincipal();
        // 可见性口径与左栏一致：可见会话（已归档不进侧栏）+ 当前用户的 Bot 配对会话；
        // 团队部署按调用主体过滤（本人直聊 / 参与的项目组与 dm / 本人配对会话）。
        const visible =
          principalId !== null
            ? await domain.conversations.listForPrincipal(principalId, { visibleOnly: true })
            : await domain.conversations.listVisible();
        const pairs = await domain.conversations.listPairs(principalId);
        const conversations = new Map<string, (typeof visible)[number]>();
        for (const conversation of [...visible, ...pairs]) {
          if (conversation.lastSeq > 0) conversations.set(conversation.id, conversation);
        }
        const messages = await domain.messages.searchAcrossConversations(input.query, {
          conversationIds: [...conversations.keys()],
          limit: input.limit,
        });
        if (messages.length === 0) return { hits: [] };
        // 仅解析命中会话与发件 Bot 的名字（项目组 / 配对会话标题与发送者文案）。
        const botIds = new Set<string>();
        for (const message of messages) {
          if (message.senderType === 'bot' && message.senderBotId !== null) {
            botIds.add(message.senderBotId);
          }
          const conversation = conversations.get(message.conversationId);
          if (conversation === undefined) continue;
          if (conversation.directBotId !== null) botIds.add(conversation.directBotId);
          if (conversation.fromBotId !== null) botIds.add(conversation.fromBotId);
          if (conversation.toBotId !== null) botIds.add(conversation.toBotId);
        }
        const botNames = new Map<string, string>();
        await Promise.all(
          [...botIds].map(async (id) => {
            const bot = await domain.bots.get(id);
            if (bot !== null) botNames.set(id, bot.name);
          }),
        );
        const titleOf = (conversation: (typeof visible)[number]): string | null => {
          switch (conversation.type) {
            case 'project':
              return conversation.title ?? null;
            case 'direct':
              return conversation.directBotId === null
                ? null
                : (botNames.get(conversation.directBotId) ?? null);
            case 'bot_direct': {
              const from =
                conversation.fromBotId === null
                  ? null
                  : (botNames.get(conversation.fromBotId) ?? null);
              const to =
                conversation.toBotId === null ? null : (botNames.get(conversation.toBotId) ?? null);
              return from !== null && to !== null ? `${from} ⇄ ${to}` : null;
            }
            default:
              return null;
          }
        };
        return {
          hits: messages.flatMap((message) => {
            const conversation = conversations.get(message.conversationId);
            if (conversation === undefined) return [];
            const senderName =
              message.senderType === 'bot' && message.senderBotId !== null
                ? (botNames.get(message.senderBotId) ?? null)
                : message.senderType === 'user'
                  ? (message.senderName ?? null)
                  : null;
            return [
              {
                messageId: message.id,
                conversationId: message.conversationId,
                conversationType: conversation.type,
                conversationTitle: titleOf(conversation),
                seq: message.seq,
                senderType: message.senderType,
                senderBotId: message.senderBotId,
                senderName,
                createdAt: message.createdAt,
                snippet: buildMessageSearchSnippet(messagePreviewText(message) ?? '', input.query),
              },
            ];
          }),
        };
      },
    ),
    'messages.edit': method(messagesEditInputSchema, messagesListOutputSchema, async (input) => {
      // 62.11 C4：有调用者时透传 principalId（领域层校验「本人才能改」）。
      const principalId = callerPrincipal();
      return {
        messages: [
          principalId !== null
            ? await orchestrator.editMessage(input.id, input.text, principalId)
            : await orchestrator.editMessage(input.id, input.text),
        ],
      };
    }),
    'messages.recall': method(
      messagesRecallInputSchema,
      messagesListOutputSchema,
      async (input) => {
        // 62.11 C4：有调用者时透传 principalId（领域层校验「本人才能撤回」）。
        const principalId = callerPrincipal();
        return {
          messages: [
            principalId !== null
              ? await orchestrator.recallMessage(input.id, principalId)
              : await orchestrator.recallMessage(input.id),
          ],
        };
      },
    ),

    'messages.send': method(messagesSendInputSchema, messagesSendOutputSchema, async (input) => {
      // 62.11 C4：有调用者时先校验资格（无资格 NOT_FOUND，不泄露存在性），
      // 发送主体 = 调用者（name 快照由 orchestrator 的清洗点经 C2 目录补齐——
      // 无目录 / describe 不到 = null = 现状）。
      const principalId = callerPrincipal();
      if (principalId !== null) {
        await assertConversationAccessible(input.conversationId, principalId);
      }
      const payload = {
        text: input.text,
        ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
        ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
        ...(input.attachmentIds !== undefined ? { attachmentIds: input.attachmentIds } : {}),
        ...(input.voiceMode !== undefined ? { voiceMode: input.voiceMode } : {}),
        // 62.06 / 62.04 §3：分身代回（schema 与透传，62.11 步骤 4.6；T10 强制单一
        // 运行端）。不传 = 现状。
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
        ...(input.client !== undefined ? { client: input.client } : {}),
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        ...(input.precedingMessages !== undefined
          ? { precedingMessages: input.precedingMessages }
          : {}),
        ...(principalId !== null ? { principal: { id: principalId, name: null } } : {}),
      };
      return orchestrator.sendMessage(input.conversationId, payload);
    }),

    // --- 消息 reaction（AI 内容举报 §5.6 / §6.6）：只存本机 main.db，不进消息
    // 内容、不参与团队同步；emoji 白名单由 ReactionsService 二次校验，null =
    // 取消。不校验消息存在（团队消息可能不在本机库）。 ---
    'messages.react': method(messagesReactInputSchema, messagesReactOutputSchema, async (input) => {
      await domain.reactions.set(
        input.scope,
        input.conversationId,
        input.messageId,
        input.clientId,
        input.emoji,
      );
      return {
        reactions: await domain.reactions.list(input.scope, input.conversationId, input.clientId),
      };
    }),
    'messages.reactions': method(
      messagesReactionsInputSchema,
      messagesReactionsOutputSchema,
      async (input) => ({
        reactions: await domain.reactions.list(input.scope, input.conversationId, input.clientId),
      }),
    ),

    // --- AI 内容举报（§6.5）：只入队不等网络；rejected = 不是可举报的 Bot 消息，
    // UI 静默。团队来源必须带渲染层快照（团队消息不在本地 DB）。 ---
    'reports.submit': method(reportsSubmitInputSchema, reportsSubmitOutputSchema, async (input) =>
      domain.reports.submit(input),
    ),
    'reports.cancel': method(reportsCancelInputSchema, reportsCancelOutputSchema, async (input) =>
      domain.reports.cancel(input.clientId, input.messageId),
    ),

    'attachments.upload': method(
      attachmentsUploadInputSchema,
      attachmentsUploadOutputSchema,
      async (input) => {
        const bytes = Buffer.from(input.bytesBase64, 'base64');
        const attachment = await domain.attachments.upload({
          conversationId: input.conversationId,
          fileName: input.fileName,
          mime: input.mime,
          bytes,
        });
        return { attachment };
      },
    ),
    'attachments.get': method(
      attachmentsGetInputSchema,
      attachmentsGetOutputSchema,
      async (input) => {
        const attachment = await domain.attachments.getOrThrow(input.id);
        return {
          attachment,
          dataBase64: domain.attachments.readBytes(attachment).toString('base64'),
        };
      },
    ),
    'attachments.status': method(
      attachmentsStatusInputSchema,
      attachmentsStatusOutputSchema,
      async (input) => ({
        statuses: await domain.attachments.statusOf(input.ids, input.conversationId),
      }),
    ),
    'attachments.detach': method(
      attachmentsDetachInputSchema,
      attachmentsDetachOutputSchema,
      async (input) => {
        await domain.attachments.detach(input.id);
        return { ok: true } as const;
      },
    ),
    'files.preview': method(filesPreviewInputSchema, filesPreviewOutputSchema, async (input) => {
      const resolved = canonicalPath(input.path);
      // Only files this conversation surfaced in a file card. This is also the
      // symlink guard: the resolved target must equal the stored path.
      if (!(await domain.messages.hasArtifactPath(input.conversationId, resolved))) {
        throw new AppError('PATH_OUT_OF_SCOPE', '该文件不在本对话的文件卡内');
      }
      let stats;
      try {
        // lstat: a dangling symlink's canonicalPath often stays the link path
        // (realpath cannot follow a missing target), so the check above can
        // pass on Windows. Never preview through a symlink.
        stats = await lstat(resolved);
      } catch {
        throw new AppError('NOT_FOUND', '文件不存在或已被移动');
      }
      if (stats.isSymbolicLink()) {
        throw new AppError('PATH_OUT_OF_SCOPE', '该文件不在本对话的文件卡内');
      }
      if (!stats.isFile()) throw new AppError('NOT_FOUND', '文件不存在或不是普通文件');
      const limit = previewMaxBytesOf(resolved);
      if (stats.size > limit) {
        throw new AppError(
          'INVALID_INPUT',
          `文件过大（${stats.size} 字节），超过该类型预览上限 ${limit} 字节`,
        );
      }
      return {
        path: resolved,
        name: path.basename(resolved),
        mime: previewMimeOf(resolved),
        size: stats.size,
        dataBase64: (await readFile(resolved)).toString('base64'),
      };
    }),

    'runs.cancel': method(runIdInputSchema, runsCancelOutputSchema, async (input) => ({
      run: await orchestrator.cancelRun(input.runId, { userInitiated: true }),
    })),
    // W3（D78）: `reviewed` comes only from the task card's review panel (the
    // user ticked 我已核实); no model tool reaches retryRun.
    'runs.retry': method(runsRetryInputSchema, runsRetryOutputSchema, async (input) => ({
      run: await orchestrator.retryRun(
        input.runId,
        input.reviewed !== undefined ? { reviewed: input.reviewed } : {},
      ),
    })),
    // 缺设置卡片被用户关闭（未完成配置）：一次性通知 Bot 现状，由它给新的
    // 反馈（internal event → 对话轮）；无可通知时 notified=false。
    'runs.setupDismissed': method(
      runIdInputSchema,
      runsSetupDismissedOutputSchema,
      async (input) => ({
        notified: await orchestrator.notifySetupDismissed(input.runId),
      }),
    ),
    'runs.dismissFailure': method(
      runIdInputSchema,
      runsDismissFailureOutputSchema,
      async (input) => ({
        run: await orchestrator.dismissFailure(input.runId),
      }),
    ),
    'runs.steps': method(runsStepsInputSchema, runsStepsOutputSchema, async (input) => ({
      steps: await orchestrator.stepsFor(
        input.runId,
        input.includeRequest === undefined ? undefined : { includeRequest: input.includeRequest },
      ),
    })),
    'runs.list': method(runsListInputSchema, runsListOutputSchema, async (input) => ({
      runs:
        input.active === true
          ? await orchestrator.listActiveByConversation(input.conversationId)
          : await orchestrator.listByConversation(input.conversationId, input.limit),
    })),

    'sandbox.status': method(sandboxStatusInputSchema, sandboxStatusOutputSchema, async (input) => {
      const availability = await services.sandbox.probe(input.probe === true);
      // P12: refresh the skills-verdict cache alongside any explicit probe.
      services.refreshEnhancedAvailability();
      // P12: enhanced-level status (null backend on Windows — the WSL distro
      // serves both levels there).
      const enhanced =
        services.sandboxEnhanced !== null
          ? await services.sandboxEnhanced.probe(input.probe === true)
          : null;
      const enhancedReport =
        enhanced !== null &&
        (enhanced.backend === 'lima' || enhanced.backend === 'podman' || enhanced.backend === 'wsl')
          ? {
              backend: enhanced.backend,
              available: enhanced.available,
              ...(enhanced.reason !== undefined ? { reason: enhanced.reason } : {}),
              ...(enhanced.fixHint !== undefined ? { fixHint: enhanced.fixHint } : {}),
              ...(enhanced.state !== undefined ? { state: enhanced.state } : {}),
            }
          : null;
      return {
        platform: process.platform,
        backend: availability.backend,
        available: availability.available,
        ...(availability.reason !== undefined ? { reason: availability.reason } : {}),
        ...(availability.fixHint !== undefined ? { fixHint: availability.fixHint } : {}),
        ...(enhancedReport !== null ? { enhanced: enhancedReport } : {}),
      };
    }),

    // P13 任务 6 诊断页: the aggregate lives in start.ts's system methods so
    // it stays reachable on locked/errored cores — exactly when diagnostics
    // matters. See createSystemMethods().

    // --- 存储管理（设置「存储」分区）：本机能力，只读扫描 + 白名单清理 ---
    'storage.usage': method(voidInput, storageUsageOutputSchema, async () => {
      const storage = services.storage;
      if (storage === null)
        throw new AppError('NOT_IMPLEMENTED', 'storage maintenance unavailable');
      return storage.scanUsage();
    }),
    'storage.cleanup': method(
      storageCleanupInputSchema,
      storageCleanupOutputSchema,
      async (input) => {
        const storage = services.storage;
        if (storage === null)
          throw new AppError('NOT_IMPLEMENTED', 'storage maintenance unavailable');
        return storage.cleanup(input);
      },
    ),

    // --- P12-B Windows 沙箱准备向导 (docs/dev/phases/P12 任务 7) -------------------
    // All three are void-input (callers must not pass `{}`). Non-applicable
    // hosts get applicable:false — the wizard then renders the platform's
    // enhanced-sandbox entry instead of the Windows flow.

    'sandbox.wslStatus': method(voidInput, sandboxWslStatusOutputSchema, async () => {
      const setup = services.wslSetup;
      if (setup === null) return WSL_NOT_APPLICABLE;
      return wslStatusOutput(await setup.status(), setup.skipped);
    }),

    'sandbox.wslPrepare': method(voidInput, sandboxWslStatusOutputSchema, async () => {
      const setup = services.wslSetup;
      if (setup === null) return WSL_NOT_APPLICABLE;
      // 企业策略禁用是本会话的终态：无动作可做，直接返回结构化原因（保持逐条确认）。
      const current = await setup.status();
      if (current.state.install.kind === 'policy_disabled') {
        return wslStatusOutput(current, setup.skipped);
      }
      // Single-flight: concurrent prepare calls (wizard reopened during an
      // in-flight import) share one state-machine run instead of racing.
      if (wslPrepareInflight !== null)
        return wslStatusOutput(await wslPrepareInflight, setup.skipped);
      const action =
        current.state.install.kind === 'ok' ? setup.ensureDistro() : setup.requestEnable();
      wslPrepareInflight = action;
      try {
        return wslStatusOutput(await action, setup.skipped);
      } finally {
        wslPrepareInflight = null;
      }
    }),

    'sandbox.wslSkip': method(voidInput, sandboxWslSkipOutputSchema, async () => {
      const setup = services.wslSetup;
      if (setup === null) return { skipped: false };
      setup.markSkipped();
      return { skipped: true };
    }),

    // --- macOS 增强沙箱准备（Lima：创建 → 启动 → 初始化） ---------------------
    // 与 wsl* 一样是 void-input；prepare 立即返回、向导轮询进度。
    'sandbox.limaStatus': method(voidInput, sandboxLimaStatusOutputSchema, async () => {
      const setup = services.limaSetup;
      if (setup === null) return LIMA_NOT_APPLICABLE;
      return limaStatusOutput(await setup.status());
    }),

    'sandbox.limaPrepare': method(voidInput, sandboxLimaStatusOutputSchema, async () => {
      const setup = services.limaSetup;
      if (setup === null) return LIMA_NOT_APPLICABLE;
      return limaStatusOutput(await setup.prepare());
    }),

    'approvals.list': method(
      approvalsListInputSchema,
      approvalsListOutputSchema,
      async (input) => ({
        // 界面按会话取卡：委派执行的一条审批同时出现在发起方 / 执行方 / 交换
        // 会话（listVisibleIn），同一条行、同一次决定。
        approvals:
          input.conversationId !== undefined
            ? await domain.approvals.listVisibleIn(input.conversationId)
            : await domain.approvals.list(),
      }),
    ),
    'approvals.decide': method(
      approvalsDecideInputSchema,
      approvalsDecideOutputSchema,
      async (input) => ({
        approval: await domain.approvals.decide(
          input.id,
          input.approve,
          input.duration,
          input.selection,
          input.payloadHash,
          input.routineSelection,
          input.handoverSelection,
          input.leadBotId,
          input.client,
        ),
      }),
    ),

    'delegations.get': method(
      delegationIdInputSchema,
      delegationGetOutputSchema,
      async (input) => ({
        delegation: await orchestrator.getDelegation(input.id),
      }),
    ),
    'delegations.cancel': method(
      delegationIdInputSchema,
      delegationGetOutputSchema,
      async (input) => ({ delegation: await orchestrator.cancelDelegation(input.id) }),
    ),

    // D88: execution progress of a handover card (renders after a reload; live updates
    // arrive as handover.updated).
    'handovers.get': method(handoversGetInputSchema, handoversGetOutputSchema, async (input) => ({
      handover: (await services.handover?.view(input.approvalId)) ?? null,
    })),

    // D75 W3 (design 30 §4.3 / §2.4.6): task cards, the status line, question cards.
    'tasks.get': method(taskIdInputSchema, taskGetOutputSchema, async (input) => ({
      task: await orchestrator.tasks.view(input.taskId),
    })),
    'tasks.active': method(tasksActiveInputSchema, tasksActiveOutputSchema, async (input) => ({
      tasks: await orchestrator.tasks.activeViews(input.conversationId),
    })),
    // 左栏 Bot 条目的「进行中任务数」徽标：跨对话的进行中任务归属（只给
    // taskId + botId，渲染层用 task.updated 增量维护计数）。
    'tasks.activeByBot': method(
      tasksActiveByBotInputSchema,
      tasksActiveByBotOutputSchema,
      async () => ({ tasks: await orchestrator.tasks.activeByBot() }),
    ),
    'tasks.answer': method(tasksAnswerInputSchema, okOutputSchema, async (input) => {
      await orchestrator.tasks.answerQuestion(input.messageId, input.answer, input.values);
      return { ok: true as const };
    }),
    // 对话提问卡（`ask_user` 的对话轮形态）：作答后唤醒发问的 Bot。
    'questions.answer': method(questionsAnswerInputSchema, okOutputSchema, async (input) => {
      const principalId = callerPrincipal();
      if (principalId !== null) {
        const card = await domain.messages.getById(input.messageId);
        if (card !== null) await assertConversationAccessible(card.conversationId, principalId);
      }
      await orchestrator.answerUserQuestion(
        input.messageId,
        input.answer,
        input.values,
        principalId !== null ? { id: principalId, name: null } : undefined,
      );
      return { ok: true as const };
    }),
    // D115 任务直注（任务详情页注入坞，docs/design/56 §1）：自由文本 + 直带
    // 附件直达 TaskHost.injectById，复用 inject_task 全部语义。
    'tasks.inject': method(tasksInjectInputSchema, tasksInjectOutputSchema, async (input) =>
      orchestrator.tasks.injectById(input.taskId, input.text, input.attachmentIds),
    ),
    // D116 Bot 详情「任务」tab：该 Bot 拉起的任务全集（跨对话），最新在前，
    // keyset 分页（游标 = 上一页最后一行；scroll 自动加载）。
    'tasks.listByBot': method(
      tasksListByBotInputSchema,
      tasksListByBotOutputSchema,
      async (input) =>
        orchestrator.tasks.listByBotPageViews(input.botId, input.limit, input.cursor, input.scope),
    ),
    // 项目组「任务」页：项目会话 + 其看板卡片子会话里的全部任务（含终态），
    // created_at 倒序；成员分组在渲染层按 TaskView.botId 做。
    'tasks.listByProject': method(
      tasksListByProjectInputSchema,
      tasksListByProjectOutputSchema,
      async (input) => ({
        tasks: await orchestrator.tasks.listByProjectViews(input.projectId, input.limit),
      }),
    ),
    // 任务详情页的上下文用量：账本按 run_id（= task.id）聚合。上下文窗口按最近
    // 一次主循环的 provider/model 从模型目录查（内置目录 + 供应商实例都覆盖）；
    // 查不到留空——前端只显示 token 数，不套默认窗口。
    'tasks.usage': method(taskIdInputSchema, tasksUsageOutputSchema, async (input) => {
      // usageForRun 的解析器是同步的（domain/usage.ts 本切片冻结）：先取模型
      // 目录快照，再在回调里查表；目录读失败与原来的 catch 一样返回 null。
      const catalog = await services.domain!.providers.list().catch(() => []);
      return {
        usage: await services.domain!.usage.usageForRun(input.taskId, (provider, model) => {
          const info = catalog.find((entry) => entry.id === provider);
          const found = info?.models.find((entry) => entry.id === model);
          return found !== undefined ? found.contextWindow : null;
        }),
      };
    }),
    // W2 外部副作用台账（W3 检查后重试面板）：任务沿续接链的 tool_effects 行。
    'effects.list': method(taskIdInputSchema, effectsListOutputSchema, async (input) => ({
      effects: await domain.effects.listForTask(input.taskId),
    })),

    'grants.list': method(grantsListInputSchema, grantsListOutputSchema, async (input) => ({
      grants: await domain.grants.listActive(input.conversationId),
    })),
    'grants.revoke': method(grantIdInputSchema, okOutputSchema, async (input) => {
      // W3（D78）: the user's revocation interrupts the grant's bot's running
      // tasks in that conversation (permission.revoked → TaskHost).
      const { grant, interruptedTasks } = await domain.grants.revokeByUser(input.id);
      if (grant) {
        publish('grant.changed', {
          conversationId: grant.conversationId,
          grants: await domain.grants.listActive(grant.conversationId),
        });
      }
      publishInterrupted(interruptedTasks, 'path');
      return { ok: true as const };
    }),

    'allowlist.list': method(voidInput, allowlistListOutputSchema, async () => ({
      entries: await domain.allowlist.list(),
    })),
    'allowlist.add': method(allowlistAddInputSchema, allowlistListOutputSchema, async (input) => ({
      entries: await domain.allowlist.add(input.pattern),
    })),
    'allowlist.update': method(
      allowlistUpdateInputSchema,
      allowlistListOutputSchema,
      async (input) => ({
        entries: await domain.allowlist.update(input.id, input.enabled),
      }),
    ),
    'allowlist.reset': method(voidInput, allowlistListOutputSchema, async () => ({
      entries: await domain.allowlist.reset(),
    })),

    'permissions.mode.get': method(
      permissionModeGetInputSchema,
      permissionModeOutputSchema,
      async (input) => domain.permissionMode.get(input.conversationId),
    ),
    'permissions.mode.set': method(
      permissionModeSetInputSchema,
      permissionModeOutputSchema,
      async (input) =>
        domain.permissionMode.set({
          conversationId: input.conversationId,
          mode: input.mode,
          hours: input.hours ?? null,
          ...(input.acknowledgeRisk === true ? { acknowledgeRisk: true } : {}),
        }),
    ),

    'workdirs.list': method(voidInput, workdirsListOutputSchema, async () => ({
      workdirs: await domain.workdirs.listRecent(),
    })),
    'workdirs.get': method(workdirsGetInputSchema, workdirsGetOutputSchema, async (input) => {
      const workdir = await domain.workdirs.get(input.id);
      return { workdir: workdir !== null ? await domain.workdirs.refreshStatus(workdir.id) : null };
    }),
    'workdirs.bindings': method(
      workdirsBindingsInputSchema,
      workdirsBindingsOutputSchema,
      async (input) => ({
        bindings: await services.workdirRuntime!.boundBindings(input.conversationId),
      }),
    ),
    'workdirs.select': method(
      workdirsSelectInputSchema,
      workdirsSelectOutputSchema,
      async (input) => {
        // 绑定事件的广播在 WorkdirRuntime.select 里（访谈目录卡也走同一条路）。
        const workdir = await services.workdirRuntime!.select(input.conversationId, input.path, {
          ...(input.asPrimary !== undefined ? { asPrimary: input.asPrimary } : {}),
        });
        return {
          workdir,
          bindings: await services.workdirRuntime!.boundBindings(input.conversationId),
        };
      },
    ),
    'workdirs.unbind': method(workdirsUnbindInputSchema, okOutputSchema, async (input) => {
      await services.workdirRuntime!.unbind(input.conversationId, input.workdirId);
      return { ok: true as const };
    }),
    'workdirs.update': method(
      workdirsUpdateInputSchema,
      workdirsGetOutputSchema,
      async (input) => ({
        workdir: await services.workdirRuntime!.update(input.id, {
          ...(input.protectRules !== undefined ? { protectRules: input.protectRules } : {}),
          ...(input.allowedPorts !== undefined ? { allowedPorts: input.allowedPorts } : {}),
        }),
      }),
    ),
    'workdirs.remove': method(workdirsRemoveInputSchema, okOutputSchema, async (input) => {
      await services.workdirRuntime!.remove(input.id);
      return { ok: true as const };
    }),
    'workdirs.diff': method(workdirsDiffInputSchema, workdirsDiffOutputSchema, async (input) =>
      services.workdirRuntime!.diff(input.runId),
    ),
    'workdirs.revert': method(
      workdirsRevertInputSchema,
      workdirsRevertOutputSchema,
      async (input) => services.workdirRuntime!.revert(input.runId, input.force === true),
    ),
    'workdirs.revokeLease': method(
      workdirsRevokeLeaseInputSchema,
      workdirsRevokeLeaseOutputSchema,
      async (input) => ({
        revoked: await services.workdirRuntime!.revokeLease(input.conversationId),
      }),
    ),
    'git.status': method(gitStatusInputSchema, gitStatusOutputSchema, async (input) =>
      services.workdirRuntime!.gitStatus(input.conversationId),
    ),
    'git.diff': method(gitDiffInputSchema, gitDiffOutputSchema, async (input) =>
      services.workdirRuntime!.gitDiff(input.conversationId, {
        path: input.path,
        staged: input.staged,
        ...(input.originalPath !== undefined ? { originalPath: input.originalPath } : {}),
      }),
    ),
    'git.log': method(gitLogInputSchema, gitLogOutputSchema, async (input) =>
      services.workdirRuntime!.gitLog(input.conversationId, {
        limit: input.limit,
        skip: input.skip,
        filter: input.filter,
      }),
    ),
    'git.commitFiles': method(
      gitCommitFilesInputSchema,
      gitCommitFilesOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitCommitFiles(input.conversationId, {
          commit: input.commit,
          ...(input.parent !== undefined ? { parent: input.parent } : {}),
        }),
    ),
    'git.commitDiff': method(gitCommitDiffInputSchema, gitCommitDiffOutputSchema, async (input) =>
      services.workdirRuntime!.gitCommitDiff(input.conversationId, {
        commit: input.commit,
        ...(input.parent !== undefined ? { parent: input.parent } : {}),
        path: input.path,
        ...(input.originalPath !== undefined ? { originalPath: input.originalPath } : {}),
      }),
    ),
    'git.stage': method(gitStageInputSchema, gitStageOutputSchema, async (input) =>
      services.workdirRuntime!.gitStage(input.conversationId, input.paths),
    ),
    'git.unstage': method(gitUnstageInputSchema, gitUnstageOutputSchema, async (input) =>
      services.workdirRuntime!.gitUnstage(input.conversationId, input.files),
    ),
    'git.discard': method(gitDiscardInputSchema, gitDiscardOutputSchema, async (input) =>
      services.workdirRuntime!.gitDiscard(input.conversationId, input.paths),
    ),
    'git.commit': method(gitCommitInputSchema, gitCommitOutputSchema, async (input) =>
      services.workdirRuntime!.gitCommit(input.conversationId, {
        message: input.message,
        stageAll: input.stageAll,
        amend: input.amend,
        signoff: input.signoff,
      }),
    ),
    'git.branches': method(gitBranchesInputSchema, gitBranchesOutputSchema, async (input) =>
      services.workdirRuntime!.gitBranches(input.conversationId),
    ),
    'git.tags': method(gitTagsInputSchema, gitTagsOutputSchema, async (input) =>
      services.workdirRuntime!.gitTags(input.conversationId),
    ),
    'git.remotes': method(gitRemotesInputSchema, gitRemotesOutputSchema, async (input) =>
      services.workdirRuntime!.gitRemotes(input.conversationId),
    ),
    'git.stashes': method(gitStashesInputSchema, gitStashesOutputSchema, async (input) =>
      services.workdirRuntime!.gitStashes(input.conversationId),
    ),
    'git.checkout': method(gitCheckoutInputSchema, gitCheckoutOutputSchema, async (input) =>
      services.workdirRuntime!.gitCheckout(input.conversationId, {
        ref: input.ref,
        create: input.create,
        ...(input.startPoint !== undefined ? { startPoint: input.startPoint } : {}),
      }),
    ),
    'git.pull': method(gitPullInputSchema, gitPullOutputSchema, async (input) =>
      services.workdirRuntime!.gitPull(input.conversationId, {
        rebase: input.rebase,
        ...(input.remote !== undefined ? { remote: input.remote } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
      }),
    ),
    'git.push': method(gitPushInputSchema, gitPushOutputSchema, async (input) =>
      services.workdirRuntime!.gitPush(input.conversationId, {
        ...(input.remote !== undefined ? { remote: input.remote } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        setUpstream: input.setUpstream,
        force: input.force,
      }),
    ),
    'git.fetch': method(gitFetchInputSchema, gitFetchOutputSchema, async (input) =>
      services.workdirRuntime!.gitFetch(input.conversationId, {
        ...(input.remote !== undefined ? { remote: input.remote } : {}),
        prune: input.prune,
        all: input.all,
      }),
    ),
    'git.branchCreate': method(
      gitBranchCreateInputSchema,
      gitBranchCreateOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitBranchCreate(input.conversationId, {
          name: input.name,
          checkout: input.checkout,
          ...(input.startPoint !== undefined ? { startPoint: input.startPoint } : {}),
        }),
    ),
    'git.branchDelete': method(
      gitBranchDeleteInputSchema,
      gitBranchDeleteOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitBranchDelete(input.conversationId, {
          name: input.name,
          force: input.force,
        }),
    ),
    'git.branchRename': method(
      gitBranchRenameInputSchema,
      gitBranchRenameOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitBranchRename(input.conversationId, {
          oldName: input.oldName,
          newName: input.newName,
        }),
    ),
    'git.undoCommit': method(gitUndoCommitInputSchema, gitUndoCommitOutputSchema, async (input) =>
      services.workdirRuntime!.gitUndoCommit(input.conversationId),
    ),
    'git.remoteAdd': method(gitRemoteAddInputSchema, gitRemoteAddOutputSchema, async (input) =>
      services.workdirRuntime!.gitRemoteAdd(input.conversationId, {
        name: input.name,
        url: input.url,
      }),
    ),
    'git.remoteSetUrl': method(
      gitRemoteSetUrlInputSchema,
      gitRemoteSetUrlOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitRemoteSetUrl(input.conversationId, {
          name: input.name,
          url: input.url,
        }),
    ),
    'git.remoteRemove': method(
      gitRemoteRemoveInputSchema,
      gitRemoteRemoveOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitRemoteRemove(input.conversationId, { name: input.name }),
    ),
    'git.stashPush': method(gitStashPushInputSchema, gitStashPushOutputSchema, async (input) =>
      services.workdirRuntime!.gitStashPush(input.conversationId, {
        ...(input.message !== undefined ? { message: input.message } : {}),
        includeUntracked: input.includeUntracked,
        staged: input.staged,
      }),
    ),
    'git.stashApply': method(gitStashApplyInputSchema, gitStashApplyOutputSchema, async (input) =>
      services.workdirRuntime!.gitStashApply(input.conversationId, {
        index: input.index,
        pop: input.pop,
      }),
    ),
    'git.stashDrop': method(gitStashDropInputSchema, gitStashDropOutputSchema, async (input) =>
      services.workdirRuntime!.gitStashDrop(input.conversationId, { index: input.index }),
    ),
    'git.stashDropAll': method(
      gitStashDropAllInputSchema,
      gitStashDropAllOutputSchema,
      async (input) => services.workdirRuntime!.gitStashDropAll(input.conversationId),
    ),
    'git.tagCreate': method(gitTagCreateInputSchema, gitTagCreateOutputSchema, async (input) =>
      services.workdirRuntime!.gitTagCreate(input.conversationId, {
        name: input.name,
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.target !== undefined ? { target: input.target } : {}),
      }),
    ),
    'git.tagDelete': method(gitTagDeleteInputSchema, gitTagDeleteOutputSchema, async (input) =>
      services.workdirRuntime!.gitTagDelete(input.conversationId, { name: input.name }),
    ),
    'git.pushTags': method(gitPushTagsInputSchema, gitPushTagsOutputSchema, async (input) =>
      services.workdirRuntime!.gitPushTags(input.conversationId, {
        ...(input.remote !== undefined ? { remote: input.remote } : {}),
      }),
    ),
    'git.merge': method(gitMergeInputSchema, gitMergeOutputSchema, async (input) =>
      services.workdirRuntime!.gitMerge(input.conversationId, { ref: input.ref }),
    ),
    'git.rebase': method(gitRebaseInputSchema, gitRebaseOutputSchema, async (input) =>
      services.workdirRuntime!.gitRebase(input.conversationId, { ref: input.ref }),
    ),
    'git.rebaseAbort': method(
      gitRebaseAbortInputSchema,
      gitRebaseAbortOutputSchema,
      async (input) => services.workdirRuntime!.gitRebaseAbort(input.conversationId),
    ),
    'git.branchDeleteRemote': method(
      gitBranchDeleteRemoteInputSchema,
      gitBranchDeleteRemoteOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitBranchDeleteRemote(input.conversationId, {
          remote: input.remote,
          branch: input.branch,
        }),
    ),
    'git.tagDeleteRemote': method(
      gitTagDeleteRemoteInputSchema,
      gitTagDeleteRemoteOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitTagDeleteRemote(input.conversationId, {
          remote: input.remote,
          name: input.name,
        }),
    ),
    'git.tagListRemote': method(
      gitTagListRemoteInputSchema,
      gitTagListRemoteOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitTagListRemote(input.conversationId, {
          remote: input.remote,
        }),
    ),
    'git.worktreeCreate': method(
      gitWorktreeCreateInputSchema,
      gitWorktreeCreateOutputSchema,
      async (input) =>
        services.workdirRuntime!.gitWorktreeCreate(input.conversationId, {
          path: input.path,
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.commitish !== undefined ? { commitish: input.commitish } : {}),
        }),
    ),

    'environment.list': method(voidInput, environmentListOutputSchema, async () => ({
      installs: await services.environment!.listInstalls(),
      system: services.environment!.systemStatuses(),
      runtimes: await services.environment!.runtimeStatuses(),
    })),
    'environment.recheck': method(voidInput, environmentListOutputSchema, async () => {
      const installs = await services.environment!.recheck();
      return {
        installs,
        system: services.environment!.systemStatuses(),
        runtimes: await services.environment!.runtimeStatuses(),
      };
    }),
    'environment.remove': method(environmentInstallIdInputSchema, okOutputSchema, async (input) => {
      await services.environment!.remove(input.id);
      return { ok: true as const };
    }),
    'environment.reinstall': method(
      environmentInstallIdInputSchema,
      environmentReinstallOutputSchema,
      async (input) => ({ install: await services.environment!.reinstall(input.id) }),
    ),

    // --- external agents (D72 P4) ---------------------------------------------
    ...bindAgentMethods(services),
    // D73: interactive OAuth flows (apps.connect*, apps.connections.list).
    ...bindAppsMethods(services),
    ...bindMailMethods(services),
    // D107（54 号文档）：IM 账号管理与扫码登录。
    ...bindImMethods(services),
    // D152：SSH 主机库存（Phase 1 只有只读列表；探测 / 信任 / 跳板在 Phase 2/3）。
    ...bindSshMethods(services),
    // D73: apps.disconnect (revocation) and mcp.removeServer (settings + secrets + tokens).
    ...bindAppsRuntimeMethods(services, { revokeMcp }),
    // D73 P2 §6.5: mcpb.inspect / mcpb.install.
    ...bindMcpbMethods(services),
    // D104 P0a-2: plugins.list / inspect / install / setEnabled / uninstall.
    ...bindPluginsMethods(services),
    // D73 P3 §7.5: apps.ui.open / close / callTool / openLink (MCP Apps rendering).
    ...bindAppsUiMethods(services).app,
    ...bindWidgetsUiMethods(services).app,
    // D74 Bot 工作流（docs/design/74-bot-workflows.md）：右栏「产物 → 工作流」。
    ...bindWorkflowsMethods(services).app,
    // 右栏「产物 → 报告」（2027-01-01）：按 Bot 列出对话里发出的 report 展示卡。
    ...bindPresentMethods(services).app,
    // D112 微应用：microApps.preflight（能力可用性预检）。
    ...bindMicroAppsMethods(services).app,
    // kepcup-file 目录预览（docs/design/47）：为 HTML 文件卡开 files.previewSession。
    ...bindFilesPreviewMethods(services).app,
    // D73 P1: catalog list, connection update / tools / review / policy, grants, approveAfterTest.
    ...bindAppsConnectionMethods(services, { revokeMcp }),
    ...bindAppsSkillsMethods(services),

    // --- memory & profile (P07) ------------------------------------------
    // C12 (62.05 §3): with a caller principal the Bot-detail memory list shows
    // the caller's visible slice (shared ∨ own-sourced ∨ enrolled projects);
    // updates / retractions of invisible entries report NOT_FOUND. Without a
    // caller the full list is returned (single-user status quo).
    'memory.list': method(memoryListInputSchema, memoryListOutputSchema, async (input) => {
      const caller = callerPrincipal();
      if (caller === null) return { items: await services.memory!.listMemory(input.botId) };
      return {
        items: await memoryItemsVisibleToCaller(services, input.botId, caller),
      };
    }),
    'memory.update': method(memoryUpdateInputSchema, memoryListOutputSchema, async (input) => {
      if (input.content === undefined) {
        throw new AppError('INVALID_INPUT', 'memory.update 需要提供 content');
      }
      const caller = callerPrincipal();
      if (caller !== null)
        await assertMemoryVisibleToCaller(services, input.botId, input.id, caller);
      await services.memory!.updateMemory(input.botId, input.id, { content: input.content });
      return { items: await memoryItemsForList(services, input.botId, caller) };
    }),
    'memory.retract': method(memoryRetractInputSchema, memoryListOutputSchema, async (input) => {
      const caller = callerPrincipal();
      if (caller !== null)
        await assertMemoryVisibleToCaller(services, input.botId, input.id, caller);
      await services.memory!.retractMemory(input.botId, input.id);
      return { items: await memoryItemsForList(services, input.botId, caller) };
    }),

    // C11 (62.05 §2): with a caller principal these act on the caller's own
    // profile domain; without one, the single-user bucket (status quo).
    'profile.list': method(voidInput, profileListOutputSchema, async () => ({
      items: await services.memory!.listProfile(callerPrincipal() ?? ''),
    })),
    'profile.update': method(profileUpdateInputSchema, profileListOutputSchema, async (input) => {
      await services.memory!.updateProfile(
        input.id,
        {
          ...(input.content !== undefined ? { content: input.content } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
        },
        callerPrincipal() ?? '',
      );
      return { items: await services.memory!.listProfile(callerPrincipal() ?? '') };
    }),
    'profile.retract': method(profileRetractInputSchema, profileListOutputSchema, async (input) => {
      await services.memory!.retractProfile(input.id, callerPrincipal() ?? '');
      return { items: await services.memory!.listProfile(callerPrincipal() ?? '') };
    }),
    'profile.card': method(voidInput, profileCardOutputSchema, async () => ({
      card: await services.memory!.profileCard(callerPrincipal() ?? ''),
    })),

    'usage.summary': method(usageSummaryInputSchema, usageSummaryOutputSchema, async (input) => {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const days = input.days ?? 7;
      const now = services.clock.now();
      // 与 usage.stats 的窗口对齐：按本地日取整（含最早一整天）。旧口径以 now 为
      // 锚点会横跨 N+1 个日历日（多出前一天的一段），与 usage.stats 的 N 个本地
      // 自然日不一致。
      const since = localDateStart(
        addLocalDays(localDateKey(new Date(now), timeZone), -(days - 1)),
        timeZone,
      );
      const buckets = new Map<
        string,
        {
          botId: string | null;
          loopType: LoopType;
          date: string;
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens: number;
          cacheWriteTokens: number;
          costUsd: number | null;
          agentId?: string;
          turns?: number;
          calls: number;
        }
      >();
      for (const entry of await services.domain!.usage.entriesSince(since)) {
        const date = localDateKey(new Date(entry.createdAt), timeZone);
        // D72 P5: external agents (subscription usage) get their own rows.
        const agentId = entry.provider.startsWith('agent:')
          ? entry.provider.slice('agent:'.length)
          : null;
        const key = `${entry.botId ?? ''}|${entry.loopType}|${date}|${agentId ?? ''}`;
        const bucket = buckets.get(key) ?? {
          botId: entry.botId,
          loopType: entry.loopType,
          date,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: null,
          calls: 0,
          ...(agentId !== null ? { agentId, turns: 0 } : {}),
        };
        bucket.inputTokens += entry.inputTokens;
        bucket.outputTokens += entry.outputTokens;
        bucket.cacheReadTokens += entry.cacheReadTokens;
        bucket.cacheWriteTokens += entry.cacheWriteTokens;
        bucket.calls += 1;
        if (bucket.turns !== undefined) bucket.turns += 1;
        if (entry.costUsd !== null) bucket.costUsd = (bucket.costUsd ?? 0) + entry.costUsd;
        buckets.set(key, bucket);
      }
      return { entries: [...buckets.values()] };
    }),

    'usage.stats': method(usageStatsInputSchema, usageStatsOutputSchema, async (input) =>
      buildUsageStats({
        usage: services.domain!.usage,
        now: services.clock.now(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        days: input.days ?? 7,
        heatmapDays: input.heatmapDays ?? 365,
      }),
    ),

    /**
     * D151 P4 对话压缩遥测：最近压缩记录 + 窗口内对话主循环逐日命中率。
     * 只读聚合；窗口按本地日（`days` 天含今天），压缩记录不受窗口限制。
     */
    'usage.compaction': method(
      usageCompactionInputSchema,
      usageCompactionOutputSchema,
      async (input) => {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        const days = input.days ?? 7;
        const now = services.clock.now();
        const today = localDateKey(new Date(now), timeZone);
        const startDate = addLocalDays(today, -(days - 1));
        const since = localDateStart(startDate, timeZone);
        const telemetry = await services.domain!.usage.compactionTelemetry(since, 20, timeZone);
        return {
          days,
          startDate: telemetry.daily[0]?.date ?? startDate,
          endDate: telemetry.daily[telemetry.daily.length - 1]?.date ?? today,
          recent: telemetry.recent,
          daily: telemetry.daily,
        };
      },
    ),

    'embedding.status': method(voidInput, embeddingStatusOutputSchema, async () =>
      services.memory!.embeddingStatus(),
    ),
    'embedding.configure': method(
      embeddingConfigureInputSchema,
      embeddingStatusOutputSchema,
      async (input) => services.memory!.configureEmbedding(input),
    ),
    'embedding.download': method(voidInput, environmentReinstallOutputSchema, async () => ({
      install: await services.memory!.downloadEmbeddingModel(),
    })),

    // --- skills (P08) ------------------------------------------------------
    'skills.list': method(skillsListInputSchema, skillsListOutputSchema, async (input) => ({
      skills: await services.skills!.listForBot(input.botId),
    })),
    'skills.import': method(skillsImportInputSchema, skillsImportOutputSchema, async (input) => {
      const bot = await domain.bots.getOrThrow(input.botId);
      let conversationId = input.conversationId;
      if (conversationId === undefined) {
        conversationId = (await domain.conversations.openDirect(bot.id)).conversation.id;
      } else {
        await domain.conversations.getOrThrow(conversationId);
      }
      return services.skillImporter!.import({
        botId: input.botId,
        conversationId,
        sourceUrl: input.sourceUrl,
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.subdirectory !== undefined ? { subdirectory: input.subdirectory } : {}),
      });
    }),
    'skills.enable': method(skillsSetNameInputSchema, skillsListOutputSchema, async (input) => {
      await services.skills!.enable(input.botId, input.name);
      return { skills: await services.skills!.listForBot(input.botId) };
    }),
    'skills.disable': method(skillsSetNameInputSchema, skillsListOutputSchema, async (input) => {
      await services.skills!.disable(input.botId, input.name);
      return { skills: await services.skills!.listForBot(input.botId) };
    }),
    'skills.uninstall': method(skillsSetNameInputSchema, skillsListOutputSchema, async (input) => ({
      skills: await services.skills!.uninstall(input.botId, input.name),
    })),
    'skills.history': method(
      skillsSetNameInputSchema,
      skillsHistoryOutputSchema,
      async (input) => ({
        history: await services.skills!.history(input.botId, input.name),
      }),
    ),
    'skills.rollback': method(skillsRollbackInputSchema, skillsListOutputSchema, async (input) => ({
      skills: [await services.skills!.rollback(input.botId, input.name, input.commitOid)],
    })),
    'skills.read': method(skillNameInputSchema, skillsReadOutputSchema, async (input) =>
      services.skills!.readSkill(input.botId, input.name),
    ),
    // 技能目录在应用外被删除：用户在弹框点「知道了」后清理 DB 记录。
    'skills.purgeMissing': method(
      skillsPurgeMissingInputSchema,
      skillsPurgeMissingOutputSchema,
      async (input) => ({ purged: await services.skills!.purgeMissing(input.name) }),
    ),

    // --- 本机技能（~/.agents/skills 等；扩展中心「本机技能」页） ------------------
    'skills.local.list': method(
      localSkillsListInputSchema,
      localSkillsListOutputSchema,
      async (input) => services.localSkills!.list(input),
    ),
    'skills.local.scan': method(localSkillsListInputSchema, localSkillsListOutputSchema, async () =>
      services.localSkills!.list({ scan: true }),
    ),
    'skills.local.setEnabled': method(
      localSkillSetEnabledInputSchema,
      localSkillsListOutputSchema,
      async (input) => services.localSkills!.setEnabled(input),
    ),
    'skills.local.setBots': method(
      localSkillSetBotsInputSchema,
      localSkillsListOutputSchema,
      async (input) => services.localSkills!.setBots(input),
    ),
    'skills.local.update': method(
      localSkillNameInputSchema,
      localSkillsListOutputSchema,
      async (input) => services.localSkills!.update(input),
    ),
    'skills.local.forget': method(
      localSkillNameInputSchema,
      localSkillsListOutputSchema,
      async (input) => services.localSkills!.forget(input),
    ),

    // --- wiki (P09; owner-generalized D92 T1b WP9 — a project owner must be a
    // live project conversation; from RPC the actor is the user, so the
    // entry-level ACL does not apply to deletePage / rollback) ----------------
    'wiki.tree': method(wikiOwnerInputSchema, wikiTreeOutputSchema, async (input) => ({
      pages: services.wiki!.tree(await wikiOwnerOf(input.owner)),
    })),
    'wiki.page': method(wikiPageInputSchema, wikiPageOutputSchema, async (input) =>
      services.wiki!.readPage(await wikiOwnerOf(input.owner), input.path),
    ),
    'wiki.search': method(wikiSearchInputSchema, wikiSearchOutputSchema, async (input) => ({
      hits: await services.wiki!.search(
        await wikiOwnerOf(input.owner),
        input.query,
        input.limit ?? 20,
      ),
    })),
    'wiki.history': method(wikiOwnerInputSchema, wikiHistoryOutputSchema, async (input) => ({
      history: await services.wiki!.history(await wikiOwnerOf(input.owner)),
    })),
    // 历史快照（只读，从 git 对象读）：历史条目点开后浏览当时的页面与内容，
    // 用户据此判断要不要回滚。
    'wiki.commitTree': method(wikiCommitInputSchema, wikiCommitTreeOutputSchema, async (input) => ({
      pages: await services.wiki!.commitTree(await wikiOwnerOf(input.owner), input.commitOid),
    })),
    'wiki.commitPage': method(
      wikiCommitPageInputSchema,
      wikiCommitPageOutputSchema,
      async (input) =>
        services.wiki!.readCommitPage(await wikiOwnerOf(input.owner), input.commitOid, input.path),
    ),
    'wiki.rollback': method(wikiRollbackInputSchema, wikiRollbackOutputSchema, async (input) => {
      await services.wiki!.rollback(await wikiOwnerOf(input.owner), input.commitOid);
      return { ok: true as const };
    }),
    // 用户在右栏删除一页：同样是追加式新提交（可回滚恢复），与维护互斥。
    'wiki.deletePage': method(
      wikiDeletePageInputSchema,
      wikiDeletePageOutputSchema,
      async (input) => {
        await services.wiki!.deletePage(await wikiOwnerOf(input.owner), input.path);
        return { ok: true as const };
      },
    ),

    // --- wiki sources (D92 T1b WP10): the project wiki's source ledger. The RPC
    // caller is the USER (no bot-identity checks); bot owners have no ledger.
    'wiki.sources': method(wikiOwnerInputSchema, wikiSourcesOutputSchema, async (input) => {
      const owner = await wikiOwnerOf(input.owner);
      if (owner.kind !== 'project') {
        throw new AppError('NOT_SUPPORTED', '员工 Wiki 没有来源台账');
      }
      const entries = services.wiki!.listSources(owner);
      // Bot 名是异步读：先按 id 去重预取，再在同步 map 里查表。
      const botNames = new Map<string, string | null>();
      for (const entry of entries) {
        if (entry.createdBy.kind !== 'bot') continue;
        const botId = entry.createdBy.id;
        if (!botNames.has(botId)) botNames.set(botId, (await domain.bots.get(botId))?.name ?? null);
      }
      const sources = entries.map((entry) => ({
        id: entry.id,
        fileName: entry.fileName,
        bytes: entry.bytes,
        kind: entry.kind,
        createdBy:
          entry.createdBy.kind === 'user'
            ? { kind: 'user' as const }
            : {
                kind: 'bot' as const,
                id: entry.createdBy.id,
                name: botNames.get(entry.createdBy.id) ?? null,
              },
        sources: entry.sources.map((source) => ({
          type: source.type,
          ref: source.ref,
          at: source.at,
        })),
        createdAt: entry.createdAt,
      }));
      return { sources };
    }),
    'wiki.addSource': method(wikiAddSourceInputSchema, wikiAddSourceOutputSchema, async (input) => {
      const owner = await wikiOwnerOf(input.owner);
      if (owner.kind !== 'project') {
        throw new AppError('NOT_SUPPORTED', '员工 Wiki 没有来源台账');
      }
      // 用户来源的执行者是项目负责人（执行者付费，D92 T1b WP9 同一口径）。
      const leadBotId = (await domain.conversations.get(owner.id))?.leadBotId ?? null;
      if (leadBotId === null) {
        throw new AppError('INVALID_INPUT', '项目组没有负责人');
      }
      const outcome = await services.wiki!.enqueueIngest({
        owner,
        botId: leadBotId,
        conversationId: owner.id,
        source: { sourceType: input.sourceType, ref: input.ref, note: input.note ?? '' },
        createdBy: { kind: 'user' },
      });
      if (!outcome.ok) {
        throw new AppError('INVALID_INPUT', outcome.message);
      }
      return { ok: true as const };
    }),
    'wiki.deleteSource': method(
      wikiDeleteSourceInputSchema,
      wikiDeleteSourceOutputSchema,
      async (input) => {
        const owner = await wikiOwnerOf(input.owner);
        if (owner.kind !== 'project') {
          throw new AppError('NOT_SUPPORTED', '员工 Wiki 没有来源台账');
        }
        const leadBotId = (await domain.conversations.get(owner.id))?.leadBotId ?? null;
        if (leadBotId === null) {
          throw new AppError('INVALID_INPUT', '项目组没有负责人');
        }
        // 异步托管：立即返回，删除由 wiki_remove_source job 在互斥锁内完成。
        await services.wiki!.enqueueRemoveSource({
          owner,
          sourceId: input.sourceId,
          actor: { role: 'user' },
          leadBotId,
          conversationId: owner.id,
        });
        return { ok: true as const };
      },
    ),

    // --- project board (D103). P1 registers the skeleton methods only.
    // assign / schedule / start / complete / cancel / reopen / conversation /
    // summary stay in the shared contract for P2 and are not bound here.
    'board.get': method(boardGetInputSchema, boardGetOutputSchema, async (input) =>
      requireBoard(services).get(input.projectId, input.seedTitles, 'user'),
    ),
    'board.columns.create': method(
      boardColumnsCreateInputSchema,
      boardColumnOutputSchema,
      async (input) => ({
        column: await requireBoard(services).createColumn(
          input.projectId,
          input.title,
          input.beforeColumnId,
          'user',
        ),
      }),
    ),
    'board.columns.update': method(
      boardColumnsUpdateInputSchema,
      boardColumnOutputSchema,
      async (input) => ({
        column: await requireBoard(services).updateColumn(input.columnId, input.title, 'user'),
      }),
    ),
    'board.columns.move': method(
      boardColumnsMoveInputSchema,
      boardColumnsOutputSchema,
      async (input) => ({
        columns: await requireBoard(services).moveColumn(
          input.columnId,
          input.beforeColumnId,
          'user',
        ),
      }),
    ),
    'board.columns.delete': method(
      boardColumnsDeleteInputSchema,
      boardEmptyOutputSchema,
      async (input) => {
        await requireBoard(services).deleteColumn(input.columnId, input.deleteCards, 'user');
        return {};
      },
    ),
    'board.cards.create': method(
      boardCardsCreateInputSchema,
      boardCardOutputSchema,
      async (input) => ({
        card: await requireBoard(services).createCard(
          input.projectId,
          input.columnId,
          input.text,
          input.beforeCardId,
          'user',
        ),
      }),
    ),
    'board.cards.update': method(
      boardCardsUpdateInputSchema,
      boardCardOutputSchema,
      async (input) => ({
        card: await requireBoard(services).updateCard(input.cardId, input.text, 'user'),
      }),
    ),
    'board.cards.move': method(
      boardCardsMoveInputSchema,
      boardCardsMoveOutputSchema,
      async (input) =>
        requireBoard(services).moveCard(input.cardId, input.columnId, input.beforeCardId, 'user'),
    ),
    'board.summary': method(boardSummaryInputSchema, boardSummaryOutputSchema, async (input) =>
      requireBoard(services).summary(input.projectId),
    ),
    'board.cards.assign': method(
      boardCardsAssignInputSchema,
      boardCardWarningsOutputSchema,
      async (input) => requireBoard(services).assign(input.cardId, input.botId, 'user'),
    ),
    'board.cards.schedule': method(
      boardCardsScheduleInputSchema,
      boardCardWarningsOutputSchema,
      async (input) => requireBoard(services).schedule(input.cardId, input.when, 'user'),
    ),
    'board.cards.start': method(boardCardIdInputSchema, boardCardOutputSchema, async (input) => ({
      card: await requireBoard(services).start(input.cardId, 'user'),
    })),
    'board.cards.complete': method(
      boardCardIdInputSchema,
      boardCardOutputSchema,
      async (input) => ({
        card: await requireBoard(services).complete(input.cardId, 'user'),
      }),
    ),
    'board.cards.cancel': method(boardCardIdInputSchema, boardCardOutputSchema, async (input) => ({
      card: await requireBoard(services).cancel(input.cardId, 'user'),
    })),
    'board.cards.reopen': method(boardCardIdInputSchema, boardCardOutputSchema, async (input) => ({
      card: await requireBoard(services).reopen(input.cardId, 'user'),
    })),
    'board.cards.conversation': method(
      boardCardIdInputSchema,
      boardCardsConversationOutputSchema,
      async (input) => ({
        conversationId: await requireBoard(services).conversation(input.cardId, 'user'),
      }),
    ),
    'board.cards.delete': method(boardCardIdInputSchema, boardEmptyOutputSchema, async (input) => {
      await requireBoard(services).deleteCard(input.cardId, 'user');
      return {};
    }),

    // --- schedules (P10) -----------------------------------------------------
    'schedules.list': method(schedulesListInputSchema, schedulesListOutputSchema, async (input) => {
      // 62.11 C13：有调用者时列表按调用者过滤；无调用者 = 现状。
      const principalId = callerPrincipal();
      const schedules =
        (await services.schedules?.listEntries(
          input.conversationId,
          principalId !== null ? principalId : undefined,
        )) ?? [];
      // D74 P1：下发给 UI 的 note 剥离工作流动作标记（含 inputs），存储里的原文供执行用。
      return { schedules: schedules.map((entry) => stripWorkflowNote(entry)) };
    }),
    'schedules.cancel': method(
      schedulesCancelInputSchema,
      schedulesCancelOutputSchema,
      async (input) => {
        // 62.11 C13：有调用者时按归属校验（不符 NOT_FOUND）；无调用者 = 现状。
        await services.schedules?.cancel(input.id, {}, callerPrincipal());
        return { ok: true as const };
      },
    ),

    // --- workbench (D90): todos + memos ---------------------------------------------
    // 62.11 C13：工作台事项按调用者归属——创建落调用者、列表按调用者过滤、
    // 按 id 写操作做归属校验（不符 NOT_FOUND）。无调用者 = 单用户现状。
    'todos.list': method(todosListInputSchema, todosListOutputSchema, async (input) => {
      const principalId = callerPrincipal();
      return {
        todos: await requireTodos(services).list({
          ...(input.statuses !== undefined ? { statuses: input.statuses } : {}),
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.includeClosed !== undefined ? { includeClosed: input.includeClosed } : {}),
          ...(principalId !== null ? { ownerPrincipalId: principalId } : {}),
        }),
      };
    }),
    'todos.get': method(todosIdInputSchema, todosGetOutputSchema, async (input) =>
      requireTodos(services).get(input.id),
    ),
    'todos.create': method(todosCreateInputSchema, todosWriteOutputSchema, async (input) =>
      requireTodos(services).create({
        title: input.title,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
        ...(input.when !== undefined ? { when: input.when } : {}),
        ...(input.memoId !== undefined ? { memoId: input.memoId } : {}),
        source: 'user',
        actor: 'user',
        ownerPrincipalId: callerPrincipal(),
      }),
    ),
    'todos.update': method(todosUpdateInputSchema, todosWriteOutputSchema, async (input) =>
      requireTodos(services).update(
        input.id,
        {
          actor: 'user',
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
          ...(input.when !== undefined ? { when: input.when } : {}),
        },
        callerPrincipal(),
      ),
    ),
    'todos.start': method(todosIdInputSchema, todosTransitionOutputSchema, async (input) => ({
      todo: await requireTodos(services).start(input.id, 'user', callerPrincipal()),
    })),
    'todos.complete': method(todosIdInputSchema, todosTransitionOutputSchema, async (input) => ({
      todo: await requireTodos(services).complete(input.id, 'user', callerPrincipal()),
    })),
    'todos.cancel': method(todosIdInputSchema, todosTransitionOutputSchema, async (input) => ({
      todo: await requireTodos(services).cancel(input.id, 'user', callerPrincipal()),
    })),
    'todos.reopen': method(todosIdInputSchema, todosTransitionOutputSchema, async (input) => ({
      todo: await requireTodos(services).reopen(input.id, 'user', callerPrincipal()),
    })),
    'todos.move': method(todosMoveInputSchema, todosMoveOutputSchema, async (input) => ({
      todo: await requireTodos(services).move(
        input.id,
        {
          beforeId: input.beforeId,
          ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
        },
        callerPrincipal(),
      ),
    })),
    // 62.11 C13：备忘 / 分组按调用者归属（同 todos 注释口径）。
    'memos.list': method(memosListInputSchema, memosListOutputSchema, async (input) => {
      const principalId = callerPrincipal();
      return {
        memos: await requireMemos(services).list({
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.trashed !== undefined ? { trashed: input.trashed } : {}),
          ...(principalId !== null ? { ownerPrincipalId: principalId } : {}),
        }),
        // 回收站视图照旧不出分组；正常视图按调用者过滤分组（无调用者 = 全部）。
        groups:
          input.trashed === true
            ? []
            : await requireMemos(services).listGroups(principalId ?? undefined),
      };
    }),
    'memos.create': method(memosCreateInputSchema, memosMemoOutputSchema, async (input) => ({
      memo: await requireMemos(services).create({
        body: input.body,
        source: 'user',
        ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
        ownerPrincipalId: callerPrincipal(),
      }),
    })),
    'memos.update': method(memosUpdateInputSchema, memosMemoOutputSchema, async (input) => ({
      memo: await requireMemos(services).update(
        input.id,
        {
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        },
        callerPrincipal(),
      ),
    })),
    'memos.delete': method(memosIdInputSchema, memosMemoOutputSchema, async (input) => ({
      memo: await requireMemos(services).delete(input.id, callerPrincipal()),
    })),
    'memos.restore': method(memosIdInputSchema, memosMemoOutputSchema, async (input) => ({
      memo: await requireMemos(services).restore(input.id, callerPrincipal()),
    })),
    'memos.groups.create': method(
      memosGroupsCreateInputSchema,
      memosGroupOutputSchema,
      async (input) => ({
        group: await requireMemos(services).createGroup(input.title, callerPrincipal()),
      }),
    ),
    'memos.groups.rename': method(
      memosGroupsRenameInputSchema,
      memosGroupOutputSchema,
      async (input) => ({
        group: await requireMemos(services).renameGroup(input.id, input.title, callerPrincipal()),
      }),
    ),
    'memos.groups.move': method(
      memosGroupsMoveInputSchema,
      memosGroupOutputSchema,
      async (input) => ({
        group: await requireMemos(services).moveGroup(input.id, input.beforeId, callerPrincipal()),
      }),
    ),
    'memos.groups.delete': method(memosGroupsDeleteInputSchema, okOutputSchema, async (input) => {
      await requireMemos(services).deleteGroup(input.id, callerPrincipal());
      return { ok: true as const };
    }),
    'memos.move': method(memosMoveInputSchema, memosMoveOutputSchema, async (input) => ({
      memo: await requireMemos(services).move(
        input.id,
        input.groupId,
        input.beforeId,
        callerPrincipal(),
      ),
    })),
    // 工作台待办清单（「待办」tab）：62.11 C13 归属口径同备忘——按调用者归属，
    // 无调用者 = 单用户现状（不过滤、不校验）。
    'checklist.list': method(checklistListInputSchema, checklistListOutputSchema, async (input) => {
      const principalId = callerPrincipal();
      return {
        items: await requireChecklists(services).list({
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(principalId !== null ? { ownerPrincipalId: principalId } : {}),
        }),
      };
    }),
    'checklist.create': method(
      checklistCreateInputSchema,
      checklistItemOutputSchema,
      async (input) => ({
        item: await requireChecklists(services).create({
          title: input.title,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          source: 'user',
          ownerPrincipalId: callerPrincipal(),
        }),
      }),
    ),
    'checklist.update': method(
      checklistUpdateInputSchema,
      checklistItemOutputSchema,
      async (input) => ({
        item: await requireChecklists(services).update(
          input.id,
          {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.notes !== undefined ? { notes: input.notes } : {}),
          },
          { source: 'user', ownerPrincipalId: callerPrincipal() },
        ),
      }),
    ),
    'checklist.setDone': method(
      checklistSetDoneInputSchema,
      checklistItemOutputSchema,
      async (input) => ({
        item: await requireChecklists(services).setDone(input.id, input.done, {
          source: 'user',
          ownerPrincipalId: callerPrincipal(),
        }),
      }),
    ),
    'checklist.delete': method(
      checklistIdInputSchema,
      checklistItemOutputSchema,
      async (input) => ({
        item: await requireChecklists(services).delete(input.id, {
          source: 'user',
          ownerPrincipalId: callerPrincipal(),
        }),
      }),
    ),
    // 反馈：用户与 Bot 都可对任意（有权看到的）条目写反馈；作者由调用方身份决定（RPC = 用户）。
    'checklist.addFeedback': method(
      checklistAddFeedbackInputSchema,
      checklistAddFeedbackOutputSchema,
      async (input) =>
        await requireChecklists(services).addFeedback(input.itemId, input.content, {
          source: 'user',
          ownerPrincipalId: callerPrincipal(),
        }),
    ),
    'checklist.listFeedback': method(
      checklistListFeedbackInputSchema,
      checklistListFeedbackOutputSchema,
      async (input) => ({
        feedback: await requireChecklists(services).listFeedback(input.itemId, callerPrincipal()),
      }),
    ),

    // Bot OKR（右栏任务 tab 顶部，docs/design/75-bot-okr.md）：62.11 C13 归属口径同备忘 / 待办
    // ——按调用者归属，无调用者 = 单用户现状（不过滤、不校验）。
    'okr.list': method(okrListInputSchema, okrListOutputSchema, async (input) => {
      const principalId = callerPrincipal();
      return await requireOkrs(services).list({
        botId: input.botId,
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(principalId !== null ? { ownerPrincipalId: principalId } : {}),
      });
    }),
    'okr.create': method(okrCreateInputSchema, okrGoalOutputSchema, async (input) => ({
      goal: await requireOkrs(services).create({
        botId: input.botId,
        title: input.title,
        ...(input.keyResults !== undefined ? { keyResults: input.keyResults } : {}),
        ownerPrincipalId: callerPrincipal(),
      }),
    })),
    'okr.update': method(okrUpdateInputSchema, okrGoalOutputSchema, async (input) => ({
      goal: await requireOkrs(services).update(
        input.goalId,
        { title: input.title },
        callerPrincipal(),
      ),
    })),
    'okr.delete': method(okrGoalIdInputSchema, okrGoalOutputSchema, async (input) => ({
      goal: await requireOkrs(services).delete(input.goalId, callerPrincipal()),
    })),
    'okr.addKeyResult': method(okrAddKeyResultInputSchema, okrGoalOutputSchema, async (input) => ({
      goal: await requireOkrs(services).addKeyResult(input.goalId, input.title, callerPrincipal()),
    })),
    'okr.updateKeyResult': method(
      okrUpdateKeyResultInputSchema,
      okrGoalOutputSchema,
      async (input) => ({
        goal: await requireOkrs(services).updateKeyResult(
          input.keyResultId,
          {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.done !== undefined ? { done: input.done } : {}),
          },
          callerPrincipal(),
        ),
      }),
    ),
    'okr.deleteKeyResult': method(
      okrDeleteKeyResultInputSchema,
      okrGoalOutputSchema,
      async (input) => ({
        goal: await requireOkrs(services).deleteKeyResult(input.keyResultId, callerPrincipal()),
      }),
    ),

    // --- 辅助阅读便签（main.db stickies；删除对话随 conversations FK 级联）。
    // 62.11 C13：归属只作用于 scope='global' 行（创建落调用者、列表按调用者
    // 过滤、按 id 写操作校验）；会话作用域便签照旧。无调用者 = 现状。 ---
    'stickies.list': method(stickiesListInputSchema, stickiesListOutputSchema, async () => {
      const principalId = callerPrincipal();
      return {
        stickies: await domain.stickies.list(principalId !== null ? principalId : undefined),
      };
    }),
    'stickies.create': method(
      stickiesCreateInputSchema,
      stickiesCreateOutputSchema,
      async (input) => {
        await domain.conversations.getOrThrow(input.conversationId);
        return {
          stickie: await domain.stickies.create({ ...input, ownerPrincipalId: callerPrincipal() }),
        };
      },
    ),
    'stickies.update': method(
      stickiesUpdateInputSchema,
      stickiesUpdateOutputSchema,
      async (input) => {
        const { id, ...patch } = input;
        return { stickie: await domain.stickies.update(id, patch, callerPrincipal()) };
      },
    ),
    'stickies.delete': method(
      stickiesDeleteInputSchema,
      stickiesDeleteOutputSchema,
      async (input) => {
        await domain.stickies.remove(input.id, callerPrincipal());
        return { ok: true as const };
      },
    ),

    // --- 左栏对话分组（main.db sidebar_sections / conversation_sidebar） ---
    // 每次写入后广播 sidebar.changed（完整投影）：负责人徽标 / 侧栏分组可能在内部
    // 清理中被改变（移出分组、删 Bot / 会话），渲染层按事件整体替换最稳。
    'sidebar.get': method(sidebarGetInputSchema, sidebarLayoutOutputSchema, async () => ({
      layout: await domain.sidebar.layout(),
    })),
    'sidebar.sections.create': method(
      sidebarSectionsCreateInputSchema,
      sidebarSectionsCreateOutputSchema,
      async (input) => {
        const result = await domain.sidebar.create(input);
        publish('sidebar.changed', { layout: result.layout });
        return result;
      },
    ),
    'sidebar.sections.rename': method(
      sidebarSectionsRenameInputSchema,
      sidebarLayoutOutputSchema,
      async (input) => {
        const layout = await domain.sidebar.rename(input.id, input.name);
        publish('sidebar.changed', { layout });
        return { layout };
      },
    ),
    'sidebar.sections.delete': method(
      sidebarSectionsDeleteInputSchema,
      sidebarLayoutOutputSchema,
      async (input) => {
        const layout = await domain.sidebar.remove(input.id);
        publish('sidebar.changed', { layout });
        return { layout };
      },
    ),
    'sidebar.sections.move': method(
      sidebarSectionsMoveInputSchema,
      sidebarLayoutOutputSchema,
      async (input) => {
        const layout = await domain.sidebar.move(input.id, input.beforeId);
        publish('sidebar.changed', { layout });
        return { layout };
      },
    ),
    'sidebar.sections.collapse': method(
      sidebarSectionsCollapseInputSchema,
      sidebarLayoutOutputSchema,
      async (input) => {
        const layout = await domain.sidebar.setCollapsed(input.id, input.collapsed, input.hidden);
        publish('sidebar.changed', { layout });
        return { layout };
      },
    ),
    'sidebar.assign': method(sidebarAssignInputSchema, sidebarLayoutOutputSchema, async (input) => {
      const layout = await domain.sidebar.assign(input.conversationId, input.sectionId);
      publish('sidebar.changed', { layout });
      return { layout };
    }),
    'sidebar.unassign': method(
      sidebarUnassignInputSchema,
      sidebarLayoutOutputSchema,
      async (input) => {
        const layout = await domain.sidebar.unassign(input.conversationId);
        publish('sidebar.changed', { layout });
        return { layout };
      },
    ),
    'sidebar.pin': method(sidebarPinInputSchema, sidebarLayoutOutputSchema, async (input) => {
      const layout = await domain.sidebar.setPinned(input.conversationId, input.pinned);
      publish('sidebar.changed', { layout });
      return { layout };
    }),
    'sidebar.import': method(sidebarImportInputSchema, sidebarImportOutputSchema, async (input) => {
      const result = await domain.sidebar.importLayout(input.layout);
      publish('sidebar.changed', { layout: result.layout });
      return result;
    }),
    // 分组负责人挂在左栏命名分组上：设置 / 取消（替换同组旧负责人返回 replacedBotId）。
    'sidebar.setBotLeader': method(
      sidebarSetBotLeaderInputSchema,
      sidebarSetBotLeaderOutputSchema,
      async (input) => {
        const result = await domain.sidebar.setBotLeader(input.botId, input.enabled);
        publish('sidebar.changed', { layout: result.layout });
        return result;
      },
    ),
    'sidebar.botGroup': method(
      sidebarBotGroupInputSchema,
      sidebarBotGroupOutputSchema,
      async (input) => {
        await domain.bots.getOrThrow(input.botId);
        return await domain.sidebar.botGroup(input.botId);
      },
    ),
    // Connect 会话左栏映射：同步最小元数据 / 移动到分组（混排在本地对话同一套分组里）。
    'sidebar.connect.sync': method(
      sidebarConnectSyncInputSchema,
      sidebarLayoutOutputSchema,
      async (input) => {
        const layout = await domain.sidebar.syncConnectItems(input.items);
        publish('sidebar.changed', { layout });
        return { layout };
      },
    ),
    'sidebar.connect.assign': method(
      sidebarConnectAssignInputSchema,
      sidebarLayoutOutputSchema,
      async (input) => {
        const layout = await domain.sidebar.assignConnect(input.conversationId, input.sectionId);
        publish('sidebar.changed', { layout });
        return { layout };
      },
    ),

    // --- watches (W7)。62.11 C13：监看按调用者归属（同 todos 注释口径）。 ---
    'watches.list': method(watchesListInputSchema, watchesListOutputSchema, async (input) => {
      const principalId = callerPrincipal();
      return {
        watches:
          (await services.watches?.listEntries(
            input.conversationId,
            principalId !== null ? principalId : undefined,
          )) ?? [],
      };
    }),
    'watches.get': method(watchIdInputSchema, watchGetOutputSchema, async (input) => ({
      watch: (await services.watches?.get(input.id)) ?? null,
    })),
    'watches.pause': method(watchIdInputSchema, watchMutateOutputSchema, async (input) => {
      const watches = requireWatches(services);
      await watches.pauseWatch(input.id, callerPrincipal());
      return { watch: await watchAfterMutation(watches, input.id) };
    }),
    'watches.resume': method(watchIdInputSchema, watchMutateOutputSchema, async (input) => {
      const watches = requireWatches(services);
      await watches.resumeWatch(input.id, callerPrincipal());
      return { watch: await watchAfterMutation(watches, input.id) };
    }),
    'watches.stop': method(watchIdInputSchema, watchMutateOutputSchema, async (input) => {
      const watches = requireWatches(services);
      await watches.stopWatch(input.id, callerPrincipal());
      return { watch: await watchAfterMutation(watches, input.id) };
    }),

    // --- triggers (D146)。62.11 C13：按调用者归属（同 watches 口径）。 ---
    'triggers.list': method(triggersListInputSchema, triggersListOutputSchema, async (input) => {
      const principalId = callerPrincipal();
      const triggers =
        (await services.triggers?.listEntries(
          input.conversationId,
          principalId !== null ? principalId : undefined,
        )) ?? [];
      // D74 P1：同 schedules.list，RPC 出口剥离工作流动作标记。
      return { triggers: triggers.map((entry) => stripWorkflowNote(entry)) };
    }),
    'triggers.get': method(triggerIdInputSchema, triggerGetOutputSchema, async (input) => {
      const trigger = (await services.triggers?.get(input.id)) ?? null;
      return { trigger: trigger === null ? null : stripWorkflowNote(trigger) };
    }),
    'triggers.pause': method(triggerIdInputSchema, triggerMutateOutputSchema, async (input) => {
      const triggers = requireTriggers(services);
      return {
        trigger: stripWorkflowNote(await triggers.pause(input.id, callerPrincipal())),
      };
    }),
    'triggers.resume': method(triggerIdInputSchema, triggerMutateOutputSchema, async (input) => {
      const triggers = requireTriggers(services);
      return {
        trigger: stripWorkflowNote(await triggers.resume(input.id, callerPrincipal())),
      };
    }),
    'triggers.cancel': method(triggerIdInputSchema, triggerMutateOutputSchema, async (input) => {
      const triggers = requireTriggers(services);
      return {
        trigger: stripWorkflowNote(await triggers.cancel(input.id, callerPrincipal())),
      };
    }),

    // --- W8 共享浏览器资料 ---------------------------------------------------
    'browserProfiles.list': method(voidInput, browserProfilesListOutputSchema, async () => ({
      profiles: await domain.browserProfiles.list(),
    })),
    'browserProfiles.create': method(
      browserProfilesCreateInputSchema,
      browserProfilesCreateOutputSchema,
      async (input) => {
        const profile = await domain.browserProfiles.create(input.name);
        return { profile, profiles: await domain.browserProfiles.list() };
      },
    ),
    'browserProfiles.rename': method(
      browserProfilesRenameInputSchema,
      browserProfilesMutateOutputSchema,
      async (input) => {
        const profiles = await domain.browserProfiles.rename(input.id, input.name);
        return { profiles };
      },
    ),
    'browserProfiles.delete': method(
      browserProfileIdInputSchema,
      browserProfilesMutateOutputSchema,
      async (input) => {
        const { movedBotIds, interrupted } = await domain.browserProfiles.delete(input.id);
        publishInterrupted(interrupted, 'browser_profile');
        return { profiles: await domain.browserProfiles.list(), movedBotIds, interrupted };
      },
    ),
    'browserProfiles.clear': method(
      browserProfileIdInputSchema,
      browserProfilesMutateOutputSchema,
      async (input) => {
        await domain.browserProfiles.clear(input.id);
        return { profiles: await domain.browserProfiles.list() };
      },
    ),
    // 真实浏览器可选驱动控制面（设置卡）：转调端口 B 的 realBrowser.*（本地 relay）。
    'browserReal.status': method(voidInput, realBrowserRelayStatusOutputSchema, async () =>
      services.browserRpc.browserRealRelayStatus(),
    ),
    'browserReal.createPairing': method(voidInput, realBrowserCreatePairingOutputSchema, async () =>
      services.browserRpc.browserRealCreatePairing(),
    ),
    'browserReal.resetPairing': method(voidInput, realBrowserResetPairingOutputSchema, async () =>
      services.browserRpc.browserRealResetPairing(),
    ),
    // D80 offer cards: deterministic creation / decline, no bot wake-up.
    'schedules.acceptOffer': method(
      schedulesOfferInputSchema,
      schedulesAcceptOfferOutputSchema,
      async (input) => {
        if (!services.schedules) throw new AppError('NOT_IMPLEMENTED', '定时服务未就绪');
        // 62.11 C13：有调用者时新建排期落调用者（并做会话资格校验）。
        return {
          schedule: await services.schedules.acceptOffer(input.messageId, callerPrincipal()),
        };
      },
    ),
    'schedules.declineOffer': method(
      schedulesOfferInputSchema,
      schedulesDeclineOfferOutputSchema,
      async (input) => {
        if (!services.schedules) throw new AppError('NOT_IMPLEMENTED', '定时服务未就绪');
        await services.schedules.declineOffer(input.messageId);
        return { ok: true as const };
      },
    ),
    // D94 §5.5: 分享失败恢复（渲染层调 core）。share.targets / share.consume
    // 是平台方法（主进程调 core），不在这里。
    'share.failed.list': method(
      shareFailedListInputSchema,
      shareFailedListOutputSchema,
      async () => ({ items: await requireShare(services).listFailed() }),
    ),
    'share.failed.retry': method(
      shareFailedRetryInputSchema,
      shareFailedRetryOutputSchema,
      async (input) => requireShare(services).retry(input),
    ),
    'share.failed.discard': method(shareFailedDiscardInputSchema, okOutputSchema, async (input) => {
      await requireShare(services).discard(input);
      return { ok: true as const };
    }),
    // D96 远程遥控：全部委托给收发中枢（remote/hub.ts）；handlers 对本机与
    // 远程端点对等（同一份 methods 表），不做只读门。
    'remote.status': method(voidInput, remoteStatusOutputSchema, async () =>
      requireRemote(services).status(),
    ),
    'remote.createPairing': method(voidInput, remoteCreatePairingOutputSchema, async () =>
      requireRemote(services).createPairing(),
    ),
    'remote.confirmPairing': method(
      remoteConfirmPairingInputSchema,
      remoteConfirmPairingOutputSchema,
      async (input) => requireRemote(services).confirmPairing(input.requestId, input.accept),
    ),
    'remote.revokeDevice': method(
      remoteRevokeDeviceInputSchema,
      remoteRevokeDeviceOutputSchema,
      async (input) => ({ device: await requireRemote(services).revokeDevice(input.deviceId) }),
    ),
    'remote.devices': method(voidInput, remoteDevicesOutputSchema, async () =>
      requireRemote(services).devices(),
    ),
    'remote.config.get': method(voidInput, remoteConfigGetOutputSchema, async () =>
      requireRemote(services).configGet(),
    ),
    'remote.config.set': method(
      remoteConfigSetInputSchema,
      remoteConfigSetOutputSchema,
      async (input) => requireRemote(services).configSet(input),
    ),
    // 远程推送（APNs）：手机端经配对密文 RPC 上报 device token，绑定到当前端点设备。
    'remote.registerPushToken': method(
      remotePushTokenRegistrationSchema,
      remoteRegisterPushTokenOutputSchema,
      async (input) => requireRemote(services).registerPushToken(input),
    ),
    // D119 多客户端在线状态：纯内存，本机与远程端点同一份 handlers。
    'collab.presence.update': method(
      collabPresenceUpdateInputSchema,
      okOutputSchema,
      async (input) => {
        services.collabPresence.update(input);
        return { ok: true as const };
      },
    ),
    'collab.presence.leave': method(
      collabPresenceLeaveInputSchema,
      okOutputSchema,
      async (input) => {
        services.collabPresence.leave(input);
        return { ok: true as const };
      },
    ),
    'collab.presence.list': method(
      collabPresenceListInputSchema,
      collabPresenceListOutputSchema,
      async (input) => ({ entries: services.collabPresence.list(input.conversationId) }),
    ),
    // D120 共享草稿：单写者租约 + 版本化快照；发送原子清草稿。
    // 62.11 C5：草稿按 (conversation, principal) 分桶——有调用者时 key = 调用者
    // 主体 id，无调用者 = ''（单用户，行为不变）。
    'collab.draft.get': method(
      collabDraftGetInputSchema,
      collabDraftGetOutputSchema,
      async (input) => {
        const principalKey = callerPrincipal();
        return requireCollabDrafts(services).get(
          input.conversationId,
          principalKey !== null ? principalKey : undefined,
        );
      },
    ),
    'collab.draft.claim': method(
      collabDraftClaimInputSchema,
      collabDraftClaimOutputSchema,
      async (input) => {
        const principalKey = callerPrincipal();
        return requireCollabDrafts(services).claim(
          principalKey !== null ? { ...input, principalKey } : input,
        );
      },
    ),
    'collab.draft.update': method(
      collabDraftUpdateInputSchema,
      collabDraftUpdateOutputSchema,
      async (input) => {
        const principalKey = callerPrincipal();
        return requireCollabDrafts(services).update(
          principalKey !== null ? { ...input, principalKey } : input,
        );
      },
    ),
    'collab.draft.release': method(collabDraftReleaseInputSchema, okOutputSchema, async (input) => {
      const principalKey = callerPrincipal();
      requireCollabDrafts(services).release(
        principalKey !== null ? { ...input, principalKey } : input,
      );
      return { ok: true as const };
    }),
    'collab.draft.send': method(
      collabDraftSendInputSchema,
      messagesSendOutputSchema,
      async (input) => {
        const principalKey = callerPrincipal();
        return requireCollabDrafts(services).send(
          principalKey !== null ? { ...input, principalKey } : input,
        );
      },
    ),
    // 对话内应用设置：settings.items.apply 与设置卡动作。
    ...bindSettingsCatalogMethods(services),
  };
  // 设置页原有的专用保存路径（providers.setKey 等）成功后补发
  // settings.changed（settings.update / bots.update 已在上面按差异补发）。
  return withSettingsChangedEvents(methods, publishSettingsChanged);
}

function requireTodos(services: CoreServices): TodoService {
  if (!services.todos) throw new AppError('NOT_IMPLEMENTED', '工作台服务未就绪');
  return services.todos;
}

function requireBoard(services: CoreServices): BoardService {
  if (!services.board) throw new AppError('NOT_IMPLEMENTED', '看板服务未就绪');
  return services.board;
}

function requireRemote(services: CoreServices): RemoteHub {
  if (!services.remote) throw new AppError('NOT_IMPLEMENTED', '远程遥控服务未就绪');
  return services.remote;
}

function requireCollabDrafts(services: CoreServices): DraftService {
  if (services.collabDrafts === null) throw new AppError('NOT_IMPLEMENTED', '共享草稿服务未就绪');
  return services.collabDrafts;
}

function requireMemos(services: CoreServices): MemoService {
  if (!services.memos) throw new AppError('NOT_IMPLEMENTED', '工作台服务未就绪');
  return services.memos;
}

function requireChecklists(services: CoreServices): ChecklistService {
  if (!services.checklists) throw new AppError('NOT_IMPLEMENTED', '工作台待办服务未就绪');
  return services.checklists;
}

function requireOkrs(services: CoreServices): OkrService {
  if (!services.okrs) throw new AppError('NOT_IMPLEMENTED', 'Bot OKR 服务未就绪');
  return services.okrs;
}

function requireWatches(services: CoreServices): WatchService {
  if (!services.watches) throw new AppError('NOT_IMPLEMENTED', '监看服务未就绪');
  return services.watches;
}

/**
 * 变更类 watches 方法回读监看：调用刚返回，行应存在；不存在说明并发删除，
 * 按契约（mutate 输出要求非 null）报 NOT_FOUND，而不是把 null 塞给前端。
 */
async function watchAfterMutation(
  watches: WatchService,
  id: string,
): Promise<NonNullable<Awaited<ReturnType<WatchService['get']>>>> {
  const watch = await watches.get(id);
  if (watch === null) throw new AppError('NOT_FOUND', '监看不存在');
  return watch;
}

/** D146: 条件触发器服务。 */
function requireTriggers(services: CoreServices): TriggerService {
  if (!services.triggers) throw new AppError('NOT_IMPLEMENTED', '触发器服务未就绪');
  return services.triggers;
}

/**
 * D74 P1：RPC 出口的展示对象剔除 note 开头的工作流动作标记（`<!--kepcup-run-workflow:{…}-->`，
 * 含 inputs）；存储里的原始 note 不动（执行时靠它解析动作）。schedules / triggers 共用。
 */
function stripWorkflowNote<T extends { note: string }>(entry: T): T {
  const stripped = workflowActionNoteText(entry.note);
  return stripped === entry.note ? entry : { ...entry, note: stripped };
}

/** D94: 分享接收服务（Share Extension 投递与失败恢复）。 */
function requireShare(services: CoreServices): ShareIntakeService {
  if (!services.share) throw new AppError('NOT_IMPLEMENTED', '分享服务未就绪');
  return services.share;
}
