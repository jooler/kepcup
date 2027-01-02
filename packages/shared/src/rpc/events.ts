import { z } from 'zod';
import {
  approvalSchema,
  botSchema,
  conversationSchema,
  delegationSchema,
  remoteDelegationStatusSchema,
  envInstallSchema,
  episodeSchema,
  environmentProgressPayloadSchema,
  grantSchema,
  messageSchema,
  workdirSchema,
  runSchema,
  taskViewSchema,
  permissionModeStateSchema,
  appConnectionStatusSchema,
} from '../domain/types.js';
import { agentStatusPayloadSchema } from '../domain/agent-status.js';
import { microAppStreamEventSchema } from '../domain/micro-app.js';
import { appConnectReviewToolSchema } from '../domain/app-connections.js';
import { appSkillsOfferEventSchema } from '../domain/app-skills.js';
import { connectorTierSchema } from '../domain/connector-catalog.js';
import { appCatalogChangedPayloadSchema } from '../domain/local-connectors.js';
import { watchEntrySchema } from '../domain/watches.js';
import { PLUGIN_RUNTIME_STATUS_VALUES } from '../plugin-runtime/protocol.js';
import { mailAccountSchema } from '../domain/mail.js';
import { handoverViewSchema } from '../domain/handover.js';
import { wikiOwnerSchema } from '../domain/wiki.js';
import {
  pairedDeviceSchema,
  pendingPairingRequestSchema,
  remoteAnchorStateSchema,
} from '../domain/remote.js';
import { collabPresenceChangedPayloadSchema } from '../domain/collab.js';
import {
  collabClientRefSchema,
  collabDraftChangedPayloadSchema,
  collabDraftClearedPayloadSchema,
  collabDraftOwnerChangedPayloadSchema,
} from '../domain/collab.js';
import {
  shareFailedChangedPayloadSchema,
  shareTargetsChangedPayloadSchema,
} from '../domain/share.js';
import {
  pluginsChangedPayloadSchema,
  pluginsMarketplaceUpdatedPayloadSchema,
  pluginsPackageProgressPayloadSchema,
  pluginsSubmissionDraftEventPayloadSchema,
} from '../domain/plugins.js';
import { sshHostStatusSchema } from '../domain/ssh.js';
import { sidebarLayoutSchema } from '../domain/sidebar.js';

export const coreStatusSchema = z.enum(['starting', 'ready', 'locked', 'error']);
export type CoreStatus = z.infer<typeof coreStatusSchema>;

export const coreStatusPayloadSchema = z.object({
  status: coreStatusSchema,
  /** Human-readable reason for `locked` / `error`, already localized for display. */
  reason: z.string().optional(),
  /**
   * Machine-readable AppError code for terminal `error` (e.g.
   * DB_FROM_NEWER_VERSION → the renderer's dedicated「版本过低」page with a
   * check-for-updates entry). Absent for `starting` / `ready` and generic
   * failures.
   */
  code: z.string().optional(),
});
export type CoreStatusPayload = z.infer<typeof coreStatusPayloadSchema>;

// --- P01 events (docs/dev/phases/P01-direct-chat.md "事件") ----------------

export const messageCreatedPayloadSchema = z.object({
  conversationId: z.string(),
  message: messageSchema,
});
export const messageUpdatedPayloadSchema = messageCreatedPayloadSchema;

export const conversationUpdatedPayloadSchema = z.object({
  conversation: conversationSchema,
});
export const conversationDeletedPayloadSchema = z.object({ id: z.string() });

export const runStatusPayloadSchema = z.object({ run: runSchema });

/**
 * 协作回合状态变化（D92 T1a）：回合新建 / 计数推进 / 熔断暂停 / 继续 / 停止
 * 时推送；协作暂停卡据此显示 hops 与 pending，并随 episodes.resume / stop 刷新。
 */
export const episodeUpdatedPayloadSchema = z.object({ episode: episodeSchema });

export const runProgressPayloadSchema = z.object({
  runId: z.string(),
  conversationId: z.string().nullable(),
  /** Step description for the status line, e.g. "正在读取 3 个文件". */
  text: z.string().optional(),
  /** Tool the loop is calling right now; drives the 「正在调用工具 X」 status. */
  toolName: z.string().optional(),
  /**
   * D148: the turn's single status sentence. Not a chat message. An empty
   * string is ignored by the client so a later tool message without prose
   * keeps the previous line. Task loops keep using `text`.
   */
  narration: z.string().optional(),
});

/**
 * `run.progress` 在远程中枢 / web 会话中枢里按 `${event}:${runId}` 合流（≤10Hz、
 * 保留最新）。状态句在 `toolcall_start` 发出，几毫秒内紧跟一帧 `toolName`：整条
 * 替换会把状态句顶掉，远程 / web 端永远看不到。后帧没带 `narration` 时沿用前帧
 * 的；后帧自带则以后帧为准（更新的状态句取代旧的）。其余字段仍保留最新语义。
 */
export function mergeCoalescedRunProgress(previous: unknown, next: unknown): unknown {
  if (typeof previous !== 'object' || previous === null) return next;
  if (typeof next !== 'object' || next === null) return next;
  const before = (previous as { narration?: unknown }).narration;
  if (typeof before !== 'string' || before.length === 0) return next;
  const after = (next as { narration?: unknown }).narration;
  if (typeof after === 'string' && after.length > 0) return next;
  return { ...(next as Record<string, unknown>), narration: before };
}

export const botUpdatedPayloadSchema = z.object({ bot: botSchema });
export const botDeletedPayloadSchema = z.object({ id: z.string() });

// --- P03 events (docs/dev/phases/P03-permissions.md "事件") ------------------

export const approvalCreatedPayloadSchema = z.object({
  conversationId: z.string().nullable(),
  approval: approvalSchema,
});
export const approvalResolvedPayloadSchema = approvalCreatedPayloadSchema.extend({
  /** D121：谁做的决定（用户亲手决定时才有）。 */
  decidedBy: collabClientRefSchema.optional(),
});

export const grantChangedPayloadSchema = z.object({
  conversationId: z.string(),
  /** Active grants of the conversation after the change. */
  grants: z.array(grantSchema),
});

/** 对话级权限级别切换（manual / auto / bypass）。 */
export const permissionModeChangedPayloadSchema = z.object({
  state: permissionModeStateSchema,
});

// --- P04 events (docs/dev/phases/P04-project.md) -----------------------------

export const workdirUpdatedPayloadSchema = z.object({ workdir: workdirSchema });
export const workdirRemovedPayloadSchema = z.object({ id: z.string() });

/**
 * A run started waiting for the write lease. `holder` names the bot+run that
 * currently holds it, so the interface can show "等待 X 完成对工作目录的修改"
 * with a force-revoke button.
 */
export const leaseWaitingPayloadSchema = z.object({
  runId: z.string(),
  conversationId: z.string().nullable(),
  botId: z.string().nullable(),
  path: z.string(),
  holder: z.object({
    runId: z.string(),
    botId: z.string().nullable(),
    conversationId: z.string().nullable(),
    /** 持有者正在做什么（任务标题 / 外部智能体），供排队方展示具体原因。 */
    reason: z.string().nullable().optional(),
  }),
});

// --- P05 events (docs/dev/phases/P05-group-chat.md "事件") --------------------

/**
 * Project-conversation turn state: routing (who should answer?), running (the
 * ordered responses), or idle (nothing in flight for the project right now).
 */
export const projectTurnPayloadSchema = z.object({
  conversationId: z.string(),
  /** The user batch driving the current turn; null while routing. */
  batchId: z.string().nullable(),
  phase: z.enum(['routing', 'running', 'idle']),
  currentBotId: z.string().nullable(),
  /** Bot ids still queued behind the current one. */
  queue: z.array(z.string()),
  /** User batches waiting to be (re-)dispatched after the current turn. */
  pendingBatches: z.number().int(),
});

/**
 * Events pushed by the core service to port A subscribers (renderer).
 * Handlers are exposed by the renderer as a nested object so that birpc
 * addresses them by their dotted event name (`core.status`).
 */
// --- P06 events (docs/dev/phases/P06-environment.md) --------------------------

export const environmentProgressPayload = environmentProgressPayloadSchema;

/** Snapshot of the env_installs list after any change (install/remove/recheck). */
export const environmentChangedPayloadSchema = z.object({
  installs: z.array(envInstallSchema),
});

// --- P08 events (docs/dev/phases/P08-skills.md) --------------------------------

/**
 * A bot's skill list changed (import approved, enable/disable, authoring…).
 * `botId: ''` = a PUBLIC skill changed (marketplace install / global toggle):
 * every loaded skills panel refreshes, not just one bot's.
 */
export const skillsChangedPayloadSchema = z.object({ botId: z.string() });

/**
 * 已安装技能的目录在应用外被删除（DB 行仍在）：core 在列表 / 加载 / 读取时
 * 发现即发一次（按 scope+bot+name 去重），UI 弹框告知，用户点「知道了」后
 * 调 `skills.purgeMissing` 清理记录。
 */
export const skillsMissingPayloadSchema = z.object({
  name: z.string(),
  scope: z.enum(['public', 'private']),
  /** 私有技能所属 Bot；公共技能为 null。 */
  botId: z.string().nullable(),
  libraryId: z.string(),
  dirPath: z.string(),
});
export type SkillsMissingPayload = z.infer<typeof skillsMissingPayloadSchema>;

/**
 * A schedule of the conversation was created / cancelled / finished (D80):
 * the schedule lists refetch (there was no live refresh before).
 */
export const triggersChangedPayloadSchema = z.object({
  conversationId: z.string(),
  triggerId: z.string(),
  ownerPrincipalId: z.string().optional(),
});

export const schedulesChangedPayloadSchema = z.object({
  conversationId: z.string(),
  scheduleId: z.string(),
  /**
   * 62.11 C13：该排期的归属主体（团队层据此只下发给归属成员的连接）。
   * 无归属（单用户现状）= 字段不出现。
   */
  ownerPrincipalId: z.string().optional(),
});

/**
 * A workbench todo was created / changed / dispatched / settled (D90) — also when the
 * butler changed it in the background: the workbench refetches.
 */
export const todosChangedPayloadSchema = z.object({
  todoId: z.string(),
  /**
   * 62.11 C13：该事项的归属主体（团队层据此只下发给归属成员的连接）。
   * 无归属（单用户现状）= 字段不出现。
   */
  ownerPrincipalId: z.string().optional(),
});

/** A board column or card changed. `cardId` / `columnId` are set when one row is the subject. */
export const boardChangedPayloadSchema = z.object({
  projectId: z.string(),
  cardId: z.string().optional(),
  columnId: z.string().optional(),
});
export type BoardChangedPayload = z.infer<typeof boardChangedPayloadSchema>;

/**
 * A workbench memo was created / changed / deleted / restored, or a memo group
 * was created / renamed / deleted (D90). `memoId` is absent for group-only
 * changes; the renderer just re-pulls the whole list either way.
 */
export const memosChangedPayloadSchema = z.object({
  memoId: z.string().optional(),
  /**
   * 62.11 C13：该备忘（或分组变化涉及的分组）的归属主体（团队层据此只下发给
   * 归属成员的连接）。无归属（单用户现状）= 字段不出现。
   */
  ownerPrincipalId: z.string().optional(),
});

/**
 * A checklist item (工作台「待办」tab) was created / updated / ticked / deleted,
 * or one of its feedback entries was added. `itemId` is the row that changed
 * (`feedbackId` is present when the change was a feedback entry); the renderer
 * re-pulls the list / feedback either way.
 */
export const checklistChangedPayloadSchema = z.object({
  itemId: z.string().optional(),
  /** The feedback entry that was added (only for feedback changes). */
  feedbackId: z.string().optional(),
  /**
   * 62.11 C13：该条目的归属主体（团队层据此只下发给归属成员的连接）。
   * 无归属（单用户现状）= 字段不出现。
   */
  ownerPrincipalId: z.string().optional(),
});

/**
 * A bot OKR goal or one of its key results was created / updated / ticked /
 * deleted (右栏 Bot 面板「任务」tab 顶部，docs/design/75-bot-okr.md). The
 * renderer re-pulls `okr.list` for the bot either way.
 */
export const okrChangedPayloadSchema = z.object({
  /** The goal affected (absent when the change is not tied to one goal). */
  goalId: z.string().optional(),
  /** The bot whose OKR changed. */
  botId: z.string().optional(),
  /**
   * 62.11 C13：该目标的归属主体（团队层据此只下发给归属成员的连接）。
   * 无归属（单用户现状）= 字段不出现。
   */
  ownerPrincipalId: z.string().optional(),
});

// --- P09 events (docs/dev/phases/P09-wiki.md) ----------------------------------

/**
 * A wiki ingest finished for one bot. Also the mailbox event name
 * (`wiki_ingested`) delivered to the requesting conversation, where the bot
 * tells the user the material has been read (docs 任务 3).
 */
export const wikiIngestedPayloadSchema = z.object({
  /** The wiki that received the material (D92 T1b WP9). */
  owner: wikiOwnerSchema,
  /** The executor that ran the ingest (the submitting member for a project wiki). */
  botId: z.string(),
  /** Conversation that requested the ingest; null when it had none. */
  conversationId: z.string().nullable(),
  /** Wiki-root-relative raw file that stored the source material. */
  rawPath: z.string().nullable(),
  /** True when the source was already ingested (same content hash) and skipped. */
  skipped: z.boolean(),
});

/**
 * One wiki's content changed in any way (BR-P09-012): ingest completion,
 * dedupe skip, lint commit or source removal. The renderer refreshes the open
 * Wiki tab on it (filtered to the owner it is showing).
 */
export const wikiChangedPayloadSchema = z.object({ owner: wikiOwnerSchema });

/** MCP server 连接状态（D65）：设置页状态展示与失败告警。 */
export const mcpServerStatusPayloadSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  /** `needs_auth`（D73）：OAuth server 未连接 / 令牌失效 / 需追加权限，不计入失败次数。 */
  status: z.enum(['connecting', 'connected', 'failed', 'closed', 'needs_auth']),
  /** 失败/关闭的补充说明（如进程退出原因）。 */
  detail: z.string().optional(),
});

/**
 * 交互授权流程进度（D73，design 29 §5.6）。`authorizationUrl` 仅在 `awaiting_consent`
 * 下发供用户核对（不含任何令牌）；`OAUTH_CLIENT_REQUIRED` 失败时带 `issuer` 与需用户在其
 * 平台登记的 `redirectUris`。
 */
export const appConnectFlowPayloadSchema = z.object({
  flowId: z.string(),
  phase: z.enum([
    'discovering',
    'awaiting_consent',
    'awaiting_browser',
    'exchanging',
    'reviewing_tools',
    'done',
    'failed',
    'cancelled',
  ]),
  authorizationHost: z.string().optional(),
  authorizationUrl: z.string().optional(),
  /**
   * 连接 id。目录连接在 `reviewing_tools` 前可能由临时行换成既有行（同一账号重复连接时复用旧行），
   * 所以 `reviewing_tools` / `done` 里的值才是最终的连接 id。
   */
  connectionId: z.string().optional(),
  /** `reviewing_tools`：识别出的账号显示名（可能为空）。 */
  accountLabel: z.string().optional(),
  /** `reviewing_tools`：目录条目的信任分级（D73 P3 §7.2；`community` 时界面要求勾选确认）。 */
  tier: connectorTierSchema.optional(),
  /** `reviewing_tools`：待用户确认的工具清单（名称、标题、描述、风险档）；确认走 `apps.connect.confirmTools`。 */
  tools: z.array(appConnectReviewToolSchema).optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      issuer: z.string().optional(),
      redirectUris: z.array(z.string()).optional(),
    })
    .optional(),
});
export type AppConnectFlowPayload = z.infer<typeof appConnectFlowPayloadSchema>;

export const appConnectionStatusPayloadSchema = z.object({
  connectionId: z.string(),
  status: appConnectionStatusSchema,
  /**
   * 连接行被**删除**了（目录连接断开、首次连接取消 / 失败后清掉的临时行、重复账号并入旧行、
   * 删除自定义 server）：渲染端据此把行从列表里移除，而不是当成「状态变成 not_connected」留一个
   * 幽灵账号。缺省 = 行仍在（向后兼容）。
   */
  removed: z.boolean().optional(),
  /**
   * `tools_changed`（design 29 §8.2）的详情：待复核的工具数——新增（`added`）、定义被改
   * （`changed`）——与本次刷新中下线（被删除）的工具数（`removed`）。
   */
  tools: z
    .object({
      added: z.number().int().min(0),
      changed: z.number().int().min(0),
      removed: z.number().int().min(0),
    })
    .optional(),
});
export type AppConnectionStatusPayload = z.infer<typeof appConnectionStatusPayloadSchema>;

/** 跨 Bot 委派（D71）状态变化：A 侧发出卡 / 结果卡随之重绘。 */
export const delegationUpdatedPayloadSchema = z.object({ delegation: delegationSchema });

/**
 * D75 任务（design 30 §4.3）：任务的任何可见变化——派出、排队原因、开始执行、
 * 注入（含之后降级为未送达）、提问、结算——都推一次完整视图；任务卡与
 * 状态行据此重绘。
 */
export const taskUpdatedPayloadSchema = z.object({ task: taskViewSchema });

/**
 * W3（D78）：用户撤销授权（路径授权 / MCP 停用、移出、改为每次确认）后，受影响
 * 的进行中任务被立即中断；只在 count > 0 时推送，渲染端据此提示「已中断 N 个进行中的任务」。
 */
export const tasksInterruptedPayloadSchema = z.object({
  count: z.number().int().positive(),
  /**
   * W8: `browser_profile_changed` — a bot's browser profile was switched.
   * D152: `ssh_revoked` — an SSH capability was revoked (binding, grant, host,
   * plugin or handover).
   */
  reason: z.enum(['permission_revoked', 'browser_profile_changed', 'ssh_revoked']),
  /** D152 adds `ssh` (SSH capability revoked). */
  scope: z.enum(['path', 'mcp', 'browser_profile', 'ssh']),
});

/** W7 确定性监看：监看行任何可见变化（创建、检查结果、提醒、暂停 / 恢复 / 停止、删除）。 */
export const watchUpdatedPayloadSchema = z.object({
  watch: watchEntrySchema,
  /** The watch row is gone (its bot or conversation was deleted). */
  removed: z.boolean().optional(),
  /**
   * 62.11 C13：该监看的归属主体（团队层据此只下发给归属成员的连接）。
   * 无归属（单用户现状）= 字段不出现。
   */
  ownerPrincipalId: z.string().optional(),
});

export const mailAccountUpdatedPayloadSchema = z.object({
  accountId: z.string(),
  /** null when the account was deleted. */
  account: mailAccountSchema.nullable(),
});

/** D107：IM 账号状态变化（连接状态 / 绑定 / 删除）；渲染层刷新账号列表。 */
export const imAccountUpdatedPayloadSchema = z.object({
  accountId: z.string(),
});

/**
 * 应用状态提示（不落库、不进对话上下文）：邮件连接丢失、监看被暂停之类
 * 「当前状态有变化，请留意」的信息。渲染层弹一条轻量提示；提示消失后用户下次
 * 用到相关功能时仍会自然发现问题，所以它不是对话内容。
 * `key` 同一件事共用：重复推送会替换同 key 的提示，`dismiss` 撤掉它（如故障恢复）。
 */
export const appNoticePayloadSchema = z.object({
  key: z.string().min(1),
  level: z.enum(['info', 'warning', 'error']),
  text: z.string(),
  /** 提示上的跳转按钮；缺省则只有文字。 */
  action: z.enum(['open_mail_settings', 'open_schedules']).optional(),
  /** true = 撤掉同 key 的提示（text 忽略）。 */
  dismiss: z.boolean().optional(),
});
export type AppNoticePayload = z.infer<typeof appNoticePayloadSchema>;

/**
 * D88 资产移交：执行进度 / 结果（卡片逐项打勾）。决定前不推送；执行中每完成一项推一次。
 */
export const handoverUpdatedPayloadSchema = z.object({
  conversationId: z.string(),
  handover: handoverViewSchema,
});

/**
 * 设置变化（todo/conversational-app-setup.md §4.1「广播」）：目录条目被写入后发出——
 * `settings.items.apply`、Bot 的 direct 修改、撤销，以及设置页原有的保存路径（core 按
 * `itemIdsForSettingsPaths` 等映射补发）。渲染层的 `settingsStore`、打开着的设置弹框与 link 卡
 * 据此刷新 / 把自己标成 applied。`itemIds` 是设置目录条目 id，非空。
 */
export const settingsChangedPayloadSchema = z.object({
  itemIds: z.array(z.string()).min(1),
});
export type SettingsChangedPayload = z.infer<typeof settingsChangedPayloadSchema>;

// --- D96 远程遥控（design 46 §5.2）----------------------------------------------

/**
 * 中转连接状态变化（本机 UI 托盘 / 状态页共用）。`onlineDevices` 为此刻在线的
 * 遥控端数（托盘「手机已连接 (n)」）。
 */
export const remoteAnchorStatePayloadSchema = z.object({
  state: remoteAnchorStateSchema,
  reason: z.string().optional(),
  onlineDevices: z.number().int().nonnegative(),
  /** 是否存在未消费的配对码（连接手机开窗 / 正在配对）：激活睡眠抑制用。 */
  hasActiveOffer: z.boolean(),
});
export type RemoteAnchorStatePayload = z.infer<typeof remoteAnchorStatePayloadSchema>;

/** 设备上线 / 下线 / 新配对 / 撤销（设备管理列表与托盘计数刷新）。 */
export const remoteDeviceChangedPayloadSchema = z.object({
  change: z.enum(['paired', 'online', 'offline', 'revoked']),
  device: pairedDeviceSchema,
});
export type RemoteDeviceChangedPayload = z.infer<typeof remoteDeviceChangedPayloadSchema>;

/**
 * 手机发来配对请求、等桌面确认（§5.2 清单之外补的一条）：二维码小窗 / 设置页
 * 据此弹确认卡（拉 `remote.status` 取 pending 全量）。请求过期不再补发事件，
 * 窗口按 `requestedAt + PAIRING_TTL_MS` 自行倒计时。
 */
export const remotePairingRequestedPayloadSchema = pendingPairingRequestSchema;
export type RemotePairingRequestedPayload = z.infer<typeof remotePairingRequestedPayloadSchema>;

/**
 * 插件运行时状态迁移（D125，61 §6）：状态机五值之一 + 可选说明（错误原因 / 显示文本）。
 * 每次迁移广播一次；渲染端据此刷新插件卡状态徽标与活动抽屉（P3）。
 */
export const pluginRuntimeStatePayloadSchema = z.object({
  pluginId: z.string().min(1),
  status: z.enum(PLUGIN_RUNTIME_STATUS_VALUES),
  detail: z.string().optional(),
});
export type PluginRuntimeStatePayload = z.infer<typeof pluginRuntimeStatePayloadSchema>;

/**
 * SSH 主机连接状态变化（D152，docs/design/65-ssh-ops.md §7.4，对标 `mcp.server_status`）。
 * `botId: null` = 设置页的测试连接（不绑定 Bot）；`detail` 只放脱敏文案，**不含密钥或
 * 命令原文**。`ssh.hosts.list` 的初始快照带同一 `status`，事件只负责变化。
 */
export const sshHostStatusPayloadSchema = z.object({
  botId: z.string().nullable(),
  hostId: z.string().min(1),
  status: sshHostStatusSchema,
  detail: z.string().max(500).optional(),
  at: z.number(),
});
export type SshHostStatusPayload = z.infer<typeof sshHostStatusPayloadSchema>;

/** 左栏分组布局变化（归属 / 负责人 / 折叠等，含内部清理）：完整投影供渲染层替换。 */
export const sidebarChangedPayloadSchema = z.object({ layout: sidebarLayoutSchema });
export type SidebarChangedPayload = z.infer<typeof sidebarChangedPayloadSchema>;

export const rpcEventSchemas = {
  'core.status': coreStatusPayloadSchema,
  'message.created': messageCreatedPayloadSchema,
  'message.updated': messageUpdatedPayloadSchema,
  'conversation.updated': conversationUpdatedPayloadSchema,
  'conversation.deleted': conversationDeletedPayloadSchema,
  'sidebar.changed': sidebarChangedPayloadSchema,
  'run.status': runStatusPayloadSchema,
  'episode.updated': episodeUpdatedPayloadSchema,
  'run.progress': runProgressPayloadSchema,
  // D112 微应用：模型流式增量（core → 渲染端桥宿主 → iframe 的桥 v2 event 帧）。
  'micro-app.stream': microAppStreamEventSchema,
  'bot.updated': botUpdatedPayloadSchema,
  'bot.deleted': botDeletedPayloadSchema,
  'approval.created': approvalCreatedPayloadSchema,
  'approval.resolved': approvalResolvedPayloadSchema,
  'grant.changed': grantChangedPayloadSchema,
  'permissions.mode.changed': permissionModeChangedPayloadSchema,
  'workdir.updated': workdirUpdatedPayloadSchema,
  'workdir.removed': workdirRemovedPayloadSchema,
  'lease.waiting': leaseWaitingPayloadSchema,
  'project.turn': projectTurnPayloadSchema,
  'environment.progress': environmentProgressPayload,
  'environment.changed': environmentChangedPayloadSchema,
  'skills.changed': skillsChangedPayloadSchema,
  'skills.missing': skillsMissingPayloadSchema,
  'triggers.changed': triggersChangedPayloadSchema,
  'schedules.changed': schedulesChangedPayloadSchema,
  'todos.changed': todosChangedPayloadSchema,
  'board.changed': boardChangedPayloadSchema,
  'memos.changed': memosChangedPayloadSchema,
  'checklist.changed': checklistChangedPayloadSchema,
  'okr.changed': okrChangedPayloadSchema,
  wiki_ingested: wikiIngestedPayloadSchema,
  wiki_changed: wikiChangedPayloadSchema,
  'mcp.server_status': mcpServerStatusPayloadSchema,
  'apps.connect_flow': appConnectFlowPayloadSchema,
  'apps.connection_status': appConnectionStatusPayloadSchema,
  /** D73 P3 §7.6 随附技能提示：连接完成后有被授权的 Bot 缺目录声明的技能。 */
  'apps.skills_offer': appSkillsOfferEventSchema,
  /** 本机连接（todo/local-connector-authoring.md）：本机条目被添加 / 删除，界面重拉目录。 */
  'apps.catalog_changed': appCatalogChangedPayloadSchema,
  'delegation.updated': delegationUpdatedPayloadSchema,
  'task.updated': taskUpdatedPayloadSchema,
  'tasks.interrupted': tasksInterruptedPayloadSchema,
  'watch.updated': watchUpdatedPayloadSchema,
  'mail.account_updated': mailAccountUpdatedPayloadSchema,
  'im.account_updated': imAccountUpdatedPayloadSchema,
  'handover.updated': handoverUpdatedPayloadSchema,
  /** 设置目录条目被写入（§4.1）。 */
  'settings.changed': settingsChangedPayloadSchema,
  'app.notice': appNoticePayloadSchema,
  /** 外部智能体（D72）本机状态变化：安装进度、登录输出、启停。 */
  'agent.status': agentStatusPayloadSchema,
  /** D94: 分享批次状态变化（失败恢复面板刷新）。 */
  'share.failed.changed': shareFailedChangedPayloadSchema,
  /** D96: 桌面 ↔ 中转 anchor 连接状态变化。 */
  'remote.anchorState': remoteAnchorStatePayloadSchema,
  /** D96: 遥控设备上线 / 下线 / 新配对 / 撤销。 */
  'remote.deviceChanged': remoteDeviceChangedPayloadSchema,
  /** D119: 多客户端在线状态（按会话广播全量条目）。 */
  'collab.presenceChanged': collabPresenceChangedPayloadSchema,
  /** D120: 共享草稿快照 / 编辑权变化 / 发送后清空。 */
  'collab.draftChanged': collabDraftChangedPayloadSchema,
  'collab.draftOwnerChanged': collabDraftOwnerChangedPayloadSchema,
  'collab.draftCleared': collabDraftClearedPayloadSchema,
  /** D96: 配对请求到达、等桌面确认（确认卡）。 */
  'remote.pairingRequested': remotePairingRequestedPayloadSchema,
  /** 插件（D104）：安装 / 卸载 / 启停 / 更新后，渲染端重拉全部投影视图。 */
  'plugins.changed': pluginsChangedPayloadSchema,
  /** 插件市场（D104 P1-1）：索引采纳或端点切换后刷新市场视图（generatedAt null = 清空）。 */
  'plugins.marketplace.updated': pluginsMarketplaceUpdatedPayloadSchema,
  /** 插件市场包下载进度（D104 P1-1）：检视 / 安装拉取包时节流推送（received / total 字节）。 */
  'plugins.package.progress': pluginsPackageProgressPayloadSchema,
  /** 本地待投稿条目（设置 → KepCup Connect → 我的插件 → 待投稿）：新增 / 预审状态变化 / 删除（draft=null）。 */
  'plugins.submission.draft': pluginsSubmissionDraftEventPayloadSchema,
  /** 插件运行时（D125 P2）：执行型插件进程状态迁移（stopped/starting/ready/busy/error）。 */
  'plugin.runtime': pluginRuntimeStatePayloadSchema,
  /** SSH 运维（D152）：主机连接状态迁移；`ssh.hosts.list` 给初始快照。 */
  'ssh.host_status': sshHostStatusPayloadSchema,
} as const;

export type RpcEventName = keyof typeof rpcEventSchemas;

/** All event names for generic subscription wiring. */
export const RPC_EVENT_NAMES = Object.keys(rpcEventSchemas) as RpcEventName[];
export type RpcEventPayload<E extends RpcEventName> = z.infer<(typeof rpcEventSchemas)[E]>;

/** Nested handler map the renderer registers on its birpc client. */
export type CoreEventHandler = (payload: unknown) => void;
export type RpcEventSchemas = typeof rpcEventSchemas;

// --- Platform events (port B, core -> main process) ---------------------------

/** Request a system notification; the main process skips it while focused. */
export const platformNotifyPayloadSchema = z.object({
  conversationId: z.string().nullable(),
  /** Notification title, e.g. the bot name. */
  title: z.string(),
  body: z.string(),
});
/**
 * Launch-at-login setting changed (P13 任务 3). Emitted when the setting is
 * updated and pushed once when the platform port binds, so the main process
 * can reconcile the OS login item with core's stored setting.
 */
export const platformAutostartPayloadSchema = z.object({ enabled: z.boolean() });

/**
 * D94 §5.5: 分享目标快照变了（Bot / 项目增删改或归档变化）。主进程防抖后
 * 重新拉 `share.targets` 并原子写 App Group 里的 `targets.v1.json`。
 */
export const platformShareTargetsChangedPayloadSchema = shareTargetsChangedPayloadSchema;

/**
 * D96 远程遥控状态变化（托盘）：与 `remote.anchorState`（本机渲染层）同一时刻
 * 发出，多带 `enabled`（托盘勾选态）。端口 B 的主进程据此更新托盘菜单。
 */
export const platformRemoteStatePayloadSchema = remoteAnchorStatePayloadSchema.extend({
  enabled: z.boolean(),
});
export type PlatformRemoteStatePayload = z.infer<typeof platformRemoteStatePayloadSchema>;

/**
 * 跨实例委派平台事件（core → 主进程）：反向委派在本机执行的状态 / 终态，经此事件
 * 交主进程回传成员 RPC `team.bots.localDelegations.report`。
 */
export const platformTeamDelegationPayloadSchema = z.strictObject({
  serverHash: z.string().min(1),
  requestId: z.string().min(1),
  status: remoteDelegationStatusSchema,
  localDelegationId: z.string().min(1).optional(),
  resultExcerpt: z.string().optional(),
  errorText: z.string().optional(),
});
export type PlatformTeamDelegationPayload = z.infer<typeof platformTeamDelegationPayloadSchema>;

/** 本地 Bot 名册有变动（主进程防抖 500ms 后重报 `localBots.report`）。 */
export const platformLocalBotsChangedPayloadSchema = z.strictObject({});
export type PlatformLocalBotsChangedPayload = z.infer<typeof platformLocalBotsChangedPayloadSchema>;

export const platformEventSchemas = {
  'platform.notify': platformNotifyPayloadSchema,
  'platform.autostart': platformAutostartPayloadSchema,
  'share.targets.changed': platformShareTargetsChangedPayloadSchema,
  'platform.remoteState': platformRemoteStatePayloadSchema,
  'platform.teamDelegation': platformTeamDelegationPayloadSchema,
  'platform.localBotsChanged': platformLocalBotsChangedPayloadSchema,
} as const;
export type PlatformEventName = keyof typeof platformEventSchemas;
export const PLATFORM_EVENT_NAMES = Object.keys(platformEventSchemas) as PlatformEventName[];
export type PlatformEventPayload<E extends PlatformEventName> = z.infer<
  (typeof platformEventSchemas)[E]
>;
export type PlatformEventsMap = {
  [K in PlatformEventName]: PlatformEventPayload<K>;
};
