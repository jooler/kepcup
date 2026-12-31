import { z } from 'zod';
import { DELEGATION_TASK_MAX_CHARS } from '../constants.js';
import { SIDEBAR_SECTION_NAME_MAX_CHARS } from './sidebar.js';
import {
  delegationIntentSchema,
  delegationStatusSchema,
  remoteDelegationStatusSchema,
} from './types.js';

/**
 * 团队目录（跨实例 Bot 发现）：桌面主进程经端口 B `teamDirectory.listBots`
 * 把已连接团队服务器「当前成员可见」的 Bot 名片递给 core，供 `list_bots` 合并。
 *
 * 卡片形状与 `list_bots` 的内部名片（core `BotCardLine`）一致，外加 `source`
 * （来源服务器显示名：用户起的名称，未命名时回退服务器地址）与 `server`
 * （寻址键：团队服务器为 serverHash，本机名册为 `'local'`）——团队 Bot 的 id
 * 可能与本机 / 其他服务器撞，server + id 才是去重键。
 */
export const teamDirectoryBotCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  bio: z.string(),
  expertise: z.string(),
  responsibilities: z.string(),
  butler: z.boolean(),
  /** 左栏分组名；缺省 / null = 未指定 / 旧宿主未发送；trim 后 1~40 字符。 */
  group: z.string().trim().min(1).max(SIDEBAR_SECTION_NAME_MAX_CHARS).nullable().optional(),
  /** 来源服务器显示名（已连接的团队服务器）。 */
  source: z.string(),
  /** 寻址键：团队服务器 hash；本机上报的名册统一为 `'local'`。 */
  server: z.string(),
});
export type TeamDirectoryBotCard = z.infer<typeof teamDirectoryBotCardSchema>;

/** 主进程 `teamDirectory.listBots` 出参（core → 端口 B）。 */
export const teamDirectoryListBotsOutputSchema = z.object({
  bots: z.array(teamDirectoryBotCardSchema),
});
export type TeamDirectoryListBotsOutput = z.infer<typeof teamDirectoryListBotsOutputSchema>;

// ---------------------------------------------------------------------------
// 本机 Bot 名册上报（反向委派：桌面 → 团队端内存名册）
// ---------------------------------------------------------------------------

/** 单次 `team.bots.localBots.report` 最多携带的本机 Bot 数。 */
export const LOCAL_BOTS_REPORT_MAX_BOTS = 200;
/** 名册单字段长度上限（超出由客户端截断）。 */
export const LOCAL_BOTS_FIELD_MAX_CHARS = 1000;
/**
 * 跨实例消息 / 委派的来源 Bot 标识上限（`from.botId` / `fromBotId`）。
 * 远端载荷里的来源字段会进隐藏配对会话与触发段：限定长度，避免被当作
 * 任意长的「身份文本」注入（Bot id 实际约 30 字符）。
 */
export const REMOTE_BOT_ID_MAX_CHARS = 200;
/** 跨实例消息 / 委派的来源 Bot 名称上限（Bot 名本身 ≤ 50，留余量）。 */
export const REMOTE_BOT_NAME_MAX_CHARS = 100;
/**
 * 跨实例委派的错误说明上限（`errorText`）。
 *
 * 2026-12-30：从 500 字放宽到 16000 字——委托任务的失败说明不能被截断（用户
 * 要求 Bot 间协作不设人为内容障碍）；仍保留合理上限与跨实例帧上限
 * `MEMBER_RPC_MAX_FRAME_BYTES`（6MB）兜底，不无限放大单条载荷。
 */
export const TEAM_REMOTE_ERROR_MAX_CHARS = 16_000;
/**
 * 跨实例自由对话载荷的字符上限（`message`）。
 *
 * 工具入参 `message_bot` 仍是 4000 字（`DELEGATION_TASK_MAX_CHARS`，显式报错
 * 而非截断）；这里放宽传输上限是为了让跨实例回传的「普通最终回复」不必被
 * 截断（最终回复长度由模型输出 / 运行上下文决定）。帧上限仍是
 * `MEMBER_RPC_MAX_FRAME_BYTES`。
 */
export const REMOTE_MESSAGE_MAX_CHARS = 100_000;
/** `team.bots.localBots.report` 请求帧上限（字节）。 */
export const LOCAL_BOTS_REPORT_MAX_FRAME_BYTES = 256 * 1024;

/** 本机 active Bot 的公开名片（上报 / 团队端 list_bots 展示；不含 memberId）。 */
export const teamLocalBotCardSchema = z.strictObject({
  id: z.string().min(1).max(LOCAL_BOTS_FIELD_MAX_CHARS),
  name: z.string().min(1).max(LOCAL_BOTS_FIELD_MAX_CHARS),
  bio: z.string().max(LOCAL_BOTS_FIELD_MAX_CHARS),
  expertise: z.string().max(LOCAL_BOTS_FIELD_MAX_CHARS),
  responsibilities: z.string().max(LOCAL_BOTS_FIELD_MAX_CHARS),
  butler: z.boolean(),
  /** 左栏分组名；缺省 = 未指定 / 旧客户端未发送（strictObject 可选兼容）；trim 后 1~40 字符。 */
  group: z.string().trim().min(1).max(SIDEBAR_SECTION_NAME_MAX_CHARS).optional(),
});
export type TeamLocalBotCard = z.infer<typeof teamLocalBotCardSchema>;

/** UTF-8 字节长度（不依赖 TextEncoder / Buffer，shared 同时运行于浏览器与 Node）。 */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // 代理对：两个 UTF-16 码元编码为 4 字节，跳过低位代理。
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// 端口 B：正向委派（本地 Bot → 团队服务器 Bot）
// ---------------------------------------------------------------------------

/**
 * 主进程 `teamDirectory.delegate` 入参：core 的 DelegationHost 发起正向跨实例
 * 委派时交给主进程，主进程按 `server` 找团队连接并调成员 RPC
 * `team.bots.remoteDelegate`（token 只留在主进程）。
 */
export const teamDirectoryDelegateInputSchema = z.strictObject({
  /** 目标团队服务器的 serverHash（主进程寻址用）。 */
  server: z.string().min(1),
  botId: z.string().min(1),
  task: z.string().min(1).max(DELEGATION_TASK_MAX_CHARS),
  intent: delegationIntentSchema,
  from: z.strictObject({
    botId: z.string().min(1).max(REMOTE_BOT_ID_MAX_CHARS),
    name: z.string().min(1).max(REMOTE_BOT_NAME_MAX_CHARS),
    conversationId: z.string().min(1),
  }),
  /** 幂等键 = 本地 delegation id。 */
  requestId: z.string().min(1),
});
export type TeamDirectoryDelegateInput = z.infer<typeof teamDirectoryDelegateInputSchema>;

/** 主进程 `teamDirectory.delegate` 出参（透传团队端 `remoteDelegate` 结果）。 */
export const teamDirectoryDelegateOutputSchema = z.strictObject({
  delegationId: z.string().min(1),
  status: remoteDelegationStatusSchema,
  botName: z.string(),
});
export type TeamDirectoryDelegateOutput = z.infer<typeof teamDirectoryDelegateOutputSchema>;

/** 主进程 `teamDirectory.cancelDelegation` 入参（出参复用 `{ ok: true }`）。 */
export const teamDirectoryCancelInputSchema = z.strictObject({
  server: z.string().min(1),
  delegationId: z.string().min(1),
});
export type TeamDirectoryCancelInput = z.infer<typeof teamDirectoryCancelInputSchema>;

/** 主进程 `teamDirectory.delegationStatus` 入参（≤50 个远程 id，幂等对账用）。 */
export const teamDirectoryStatusInputSchema = z.strictObject({
  server: z.string().min(1),
  delegationIds: z.array(z.string().min(1)).max(50),
});
export type TeamDirectoryStatusInput = z.infer<typeof teamDirectoryStatusInputSchema>;

/** 单个远程委派的状态回执（只回调用成员本人的行；他人 id 静默省略）。 */
export const teamRemoteDelegationStatusItemSchema = z.strictObject({
  delegationId: z.string().min(1),
  status: remoteDelegationStatusSchema,
  botName: z.string().optional(),
  /** 完整结果原文（不截断；跨实例帧上限 MEMBER_RPC_MAX_FRAME_BYTES 兜底）。 */
  resultExcerpt: z.string().optional(),
  /** 失败说明（上限 TEAM_REMOTE_ERROR_MAX_CHARS；不再压到 500 字）。 */
  errorText: z.string().max(TEAM_REMOTE_ERROR_MAX_CHARS).optional(),
});
export type TeamRemoteDelegationStatusItem = z.infer<typeof teamRemoteDelegationStatusItemSchema>;

/** 主进程 `teamDirectory.delegationStatus` 出参。 */
export const teamDirectoryStatusOutputSchema = z.strictObject({
  delegations: z.array(teamRemoteDelegationStatusItemSchema),
});
export type TeamDirectoryStatusOutput = z.infer<typeof teamDirectoryStatusOutputSchema>;

// ---------------------------------------------------------------------------
// 端口 B：反向委派 / 平台状态（主进程 ↔ core）
// ---------------------------------------------------------------------------

/**
 * 主进程 `teamDelegation.update` 入参：收到团队事件 `team.remoteDelegation`
 * 后，把正向委派的最新状态 / 终态交 core 落回本地 delegations 行。
 */
export const teamDelegationUpdateInputSchema = z.strictObject({
  serverHash: z.string().min(1),
  /** 团队端账本 id（= 本地发起时传的 requestId）。 */
  requestId: z.string().min(1),
  status: remoteDelegationStatusSchema,
  remoteRecordId: z.string().min(1).optional(),
  /** 完整结果原文（不截断；跨实例帧上限 MEMBER_RPC_MAX_FRAME_BYTES 兜底）。 */
  resultExcerpt: z.string().optional(),
  errorText: z.string().max(TEAM_REMOTE_ERROR_MAX_CHARS).optional(),
});
export type TeamDelegationUpdateInput = z.infer<typeof teamDelegationUpdateInputSchema>;

/** 主进程 `teamDelegation.pending` 入参：重连后对账某一服务器上仍活跃的正向委派。 */
export const teamDelegationPendingInputSchema = z.strictObject({
  serverHash: z.string().min(1).optional(),
});
export type TeamDelegationPendingInput = z.infer<typeof teamDelegationPendingInputSchema>;

export const teamDelegationPendingItemSchema = z.strictObject({
  /** 本地 delegation id。 */
  id: z.string().min(1),
  /** 远程对端 id（团队端账本 id / requestId）。 */
  remoteDelegationId: z.string().min(1),
  serverHash: z.string().min(1),
  status: delegationStatusSchema,
});
export type TeamDelegationPendingItem = z.infer<typeof teamDelegationPendingItemSchema>;

export const teamDelegationPendingOutputSchema = z.strictObject({
  delegations: z.array(teamDelegationPendingItemSchema),
});
export type TeamDelegationPendingOutput = z.infer<typeof teamDelegationPendingOutputSchema>;

/**
 * 主进程 `teamDelegation.inbound` 入参：收到团队事件 `team.localDelegation`
 *（kind=request）后，交 core 在本机执行目标 Bot。同一 requestId 幂等。
 */
export const teamDelegationInboundInputSchema = z.strictObject({
  serverHash: z.string().min(1),
  requestId: z.string().min(1),
  targetBotId: z.string().min(1),
  fromBotId: z.string().min(1),
  fromBotName: z.string().min(1),
  fromConversationId: z.string().optional(),
  /**
   * 执行归属主体（成员 id；团队端入站委派传 caller）：落库 `remote_principal_id`，
   * 用于该子运行的记忆 / 可见性 / home 会话归属。单用户缺省（不传）沿用现状。
   */
  principalId: z.string().min(1).optional(),
  task: z.string().min(1).max(DELEGATION_TASK_MAX_CHARS),
  intent: delegationIntentSchema,
});
export type TeamDelegationInboundInput = z.infer<typeof teamDelegationInboundInputSchema>;

export const teamDelegationInboundOutputSchema = z.strictObject({
  ok: z.literal(true),
  delegationId: z.string().min(1),
  /** 当前本地委派状态（幂等命中已有行时返回最新状态；新建时返回投递后的状态）。 */
  status: delegationStatusSchema.optional(),
  /** 终态结果摘要（completed 时）。 */
  resultExcerpt: z.string().optional(),
  /** 终态失败说明（failed / cancelled 时）。 */
  errorText: z.string().optional(),
});
export type TeamDelegationInboundOutput = z.infer<typeof teamDelegationInboundOutputSchema>;

/** 主进程 `teamDelegation.inboundCancel` 入参（团队端取消定向执行中的本机 Bot）。 */
export const teamDelegationInboundCancelInputSchema = z.strictObject({
  serverHash: z.string().min(1),
  requestId: z.string().min(1),
  reason: z.string().optional(),
});
export type TeamDelegationInboundCancelInput = z.infer<
  typeof teamDelegationInboundCancelInputSchema
>;

/** 主进程 `teamDelegation.localBots` 出参：本机 active Bot 快照（上报名册用）。 */
export const teamDelegationLocalBotsOutputSchema = z.strictObject({
  bots: z.array(teamLocalBotCardSchema),
});
export type TeamDelegationLocalBotsOutput = z.infer<typeof teamDelegationLocalBotsOutputSchema>;

// ---------------------------------------------------------------------------
// 成员 RPC 的公共片段（team/methods.ts 复用）
// ---------------------------------------------------------------------------

/** `team.bots.localBots.report` 入参（strictObject，不含 memberId——身份只取连接 token）。 */
export const teamLocalBotsReportInputSchema = z
  .strictObject({
    /** 客户端本地名册版本（单调递增；用于保留最近上报的排序）。 */
    revision: z.number().int().nonnegative(),
    deviceName: z.string().max(LOCAL_BOTS_FIELD_MAX_CHARS).optional(),
    bots: z.array(teamLocalBotCardSchema).max(LOCAL_BOTS_REPORT_MAX_BOTS),
  })
  .refine((value) => utf8ByteLength(JSON.stringify(value)) <= LOCAL_BOTS_REPORT_MAX_FRAME_BYTES, {
    message: `local bots report exceeds ${LOCAL_BOTS_REPORT_MAX_FRAME_BYTES} bytes`,
  });
export type TeamLocalBotsReportInput = z.infer<typeof teamLocalBotsReportInputSchema>;

/** `team.bots.localDelegations.pending` 的 active 项（待本机执行 / 执行中的反向委派）。 */
export const teamLocalDelegationEntrySchema = z.strictObject({
  requestId: z.string().min(1),
  targetBotId: z.string().min(1),
  fromBotId: z.string().min(1).max(REMOTE_BOT_ID_MAX_CHARS),
  fromBotName: z.string().min(1).max(REMOTE_BOT_NAME_MAX_CHARS),
  fromConversationId: z.string().optional(),
  task: z.string().min(1).max(DELEGATION_TASK_MAX_CHARS),
  intent: delegationIntentSchema,
  status: remoteDelegationStatusSchema,
  createdAt: z.number().optional(),
  updatedAt: z.number().optional(),
});
export type TeamLocalDelegationEntry = z.infer<typeof teamLocalDelegationEntrySchema>;

/** `team.bots.localDelegations.pending` 的 cancelled 项（离线期间被取消的反向委派）。 */
export const teamLocalDelegationCancelledSchema = z.strictObject({
  requestId: z.string().min(1),
  reason: z.string().optional(),
});
export type TeamLocalDelegationCancelled = z.infer<typeof teamLocalDelegationCancelledSchema>;

/** `team.bots.localDelegations.pending` 出参（重连后幂等对账）。 */
export const teamLocalDelegationsPendingOutputSchema = z.strictObject({
  active: z.array(teamLocalDelegationEntrySchema),
  cancelled: z.array(teamLocalDelegationCancelledSchema),
});
export type TeamLocalDelegationsPendingOutput = z.infer<
  typeof teamLocalDelegationsPendingOutputSchema
>;

/** `team.bots.localDelegations.report` 入参（桌面回传本地执行状态 / 终态）。 */
export const teamLocalDelegationReportInputSchema = z.strictObject({
  requestId: z.string().min(1),
  status: remoteDelegationStatusSchema,
  /** 完整结果原文（不截断；跨实例帧上限 MEMBER_RPC_MAX_FRAME_BYTES 兜底）。 */
  resultExcerpt: z.string().optional(),
  errorText: z.string().max(TEAM_REMOTE_ERROR_MAX_CHARS).optional(),
  localDelegationId: z.string().min(1).optional(),
});
export type TeamLocalDelegationReportInput = z.infer<typeof teamLocalDelegationReportInputSchema>;

/** `team.bots.remoteDelegate` 入参（成员 RPC 不接收 memberId，身份只取连接 token）。 */
export const teamRemoteDelegateInputSchema = z.strictObject({
  botId: z.string().min(1),
  task: z.string().min(1).max(DELEGATION_TASK_MAX_CHARS),
  intent: delegationIntentSchema,
  from: z.strictObject({
    botId: z.string().min(1).max(REMOTE_BOT_ID_MAX_CHARS),
    name: z.string().min(1).max(REMOTE_BOT_NAME_MAX_CHARS),
    conversationId: z.string().min(1),
  }),
  /** 幂等键（= 发起侧本地 delegation id）：与 core 入站校验同口径。 */
  requestId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, '仅允许 1~64 位的字母、数字、下划线或连字符'),
});
export type TeamRemoteDelegateInput = z.infer<typeof teamRemoteDelegateInputSchema>;

export const teamRemoteDelegateOutputSchema = z.strictObject({
  delegationId: z.string().min(1),
  status: remoteDelegationStatusSchema,
  botName: z.string(),
});
export type TeamRemoteDelegateOutput = z.infer<typeof teamRemoteDelegateOutputSchema>;

export const teamRemoteDelegateStatusInputSchema = z.strictObject({
  delegationIds: z.array(z.string().min(1)).max(50),
});
export type TeamRemoteDelegateStatusInput = z.infer<typeof teamRemoteDelegateStatusInputSchema>;

// ---------------------------------------------------------------------------
// 跨实例自由对话（message_bot：本地 Bot ↔ 团队 Bot，双向）
// ---------------------------------------------------------------------------

/** 主进程 `teamDirectory.messageBot` 入参（桌面 core → 主进程 → 团队成员 RPC）。 */
export const teamDirectoryMessageBotInputSchema = z.strictObject({
  /** 目标团队服务器的 serverHash。 */
  server: z.string().min(1),
  botId: z.string().min(1),
  message: z.string().min(1).max(REMOTE_MESSAGE_MAX_CHARS),
  from: z.strictObject({
    botId: z.string().min(1).max(REMOTE_BOT_ID_MAX_CHARS),
    name: z.string().min(1).max(REMOTE_BOT_NAME_MAX_CHARS),
  }),
});
export type TeamDirectoryMessageBotInput = z.infer<typeof teamDirectoryMessageBotInputSchema>;

/** 主进程 `teamDirectory.messageBot` 出参（透传团队端 `remoteMessage` 结果）。 */
export const teamDirectoryMessageBotOutputSchema = z.strictObject({
  botName: z.string(),
});
export type TeamDirectoryMessageBotOutput = z.infer<typeof teamDirectoryMessageBotOutputSchema>;

/** `team.bots.remoteMessage` 入参（成员 RPC 不接收 memberId，身份只取连接 token）。 */
export const teamRemoteMessageInputSchema = z.strictObject({
  botId: z.string().min(1),
  message: z.string().min(1).max(REMOTE_MESSAGE_MAX_CHARS),
  from: z.strictObject({
    botId: z.string().min(1).max(REMOTE_BOT_ID_MAX_CHARS),
    name: z.string().min(1).max(REMOTE_BOT_NAME_MAX_CHARS),
  }),
});
export type TeamRemoteMessageInput = z.infer<typeof teamRemoteMessageInputSchema>;

export const teamRemoteMessageOutputSchema = z.strictObject({
  ok: z.literal(true),
  botName: z.string(),
});
export type TeamRemoteMessageOutput = z.infer<typeof teamRemoteMessageOutputSchema>;

/**
 * 主进程 `teamMessage.inbound` 入参（端口 B，主进程 → core）：收到团队事件
 * `team.localMessage` 后交 core 把消息写入本机隐藏配对会话并唤醒目标 Bot。
 */
export const teamMessageInboundInputSchema = z.strictObject({
  /** 来源团队服务器的 serverHash。 */
  serverHash: z.string().min(1),
  targetBotId: z.string().min(1),
  fromBotId: z.string().min(1).max(REMOTE_BOT_ID_MAX_CHARS),
  fromBotName: z.string().min(1).max(REMOTE_BOT_NAME_MAX_CHARS),
  message: z.string().min(1).max(REMOTE_MESSAGE_MAX_CHARS),
});
export type TeamMessageInboundInput = z.infer<typeof teamMessageInboundInputSchema>;

export const teamMessageInboundOutputSchema = z.strictObject({
  ok: z.literal(true),
});
export type TeamMessageInboundOutput = z.infer<typeof teamMessageInboundOutputSchema>;
