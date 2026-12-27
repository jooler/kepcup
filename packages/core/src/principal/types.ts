import type { DelegationIntent, RemoteDelegationStatus } from '@kepcup/shared';
import type { ToolDefinition } from '../agent/types.js';
import type { BotCardLine } from '../tools/butler-tools.js';

/**
 * Host-injected principal seams (62.11 C2 / C8 / C10, D138). A "principal" is
 * core's opaque term for a human participant: core never learns what the id
 * stands for — naming, access and policy semantics stay in the host (see
 * docs/design/62-team-server/11-core-seams.md). Every option is optional in
 * `CoreServicesOptions`; when absent the single-user runtime behaviour is
 * unchanged.
 */

/** Display entry for a principal, resolved by the host's directory. */
export interface PrincipalDescription {
  name: string;
  note?: string;
}

/**
 * C2 principal directory: the host resolves opaque principal ids into display
 * entries for sender labels, mention tokens and prompt sections.
 */
export interface PrincipalDirectory {
  describe(principalId: string): PrincipalDescription | null;
  /**
   * 62.07 §3 通道入站通知对象（T6，62.11 通用缝）：通道账号是宿主资产，宿主
   * 用它指明「这个邮箱 / IM 账号的入站提醒该开谁与 Bot 的直聊」。返回 null /
   * 未实现 = 无指定对象（提醒落无主直聊 = 单用户现状）。
   */
  ownerForChannel?(kind: 'mail' | 'im', accountId: string): string | null;
}

/**
 * Bot visibility seam（团队服务端发现 / 委派目标校验）：宿主按当前运行主体判定某个
 * Bot 是否可见。缺省（不传）= 不做可见性过滤（单用户现状）。团队服务端注入
 * `canSeeBotInRoster`；`principalId` 为空时由宿主 fail-closed。
 */
export type BotVisibilityHook = (ctx: {
  botId: string;
  principalId: string | null;
}) => Promise<boolean> | boolean;

/**
 * 额外 Bot 来源（`CoreServicesOptions.extraBots`）：宿主在本地通讯录之外补充
 * `list_bots` 可见的 Bot 名片（如桌面端主进程转递的团队服务器可见 Bot）。返回的
 * 卡片可带 `source`（来源服务器名）；缺省 / 抛错由 core 降级为只返回本地名片。
 */
export type ExtraBotsProvider = (ctx: {
  selfBotId: string;
  principalId: string | null;
}) => Promise<BotCardLine[]> | BotCardLine[];

/** Context a tool decision is made in; `null` ids = no principal in scope. */
export type ToolPolicyContext = {
  botId: string;
  conversationId: string | null;
  principalId: string | null;
};

/**
 * C8 host tool policy: evaluated per tool at capability-mount time; `deny`
 * removes the tool from the mount, the prompt and lazy resolution.
 */
export type ToolPolicy = (ctx: ToolPolicyContext, toolName: string) => 'allow' | 'deny';

export type HostToolsContext = ToolPolicyContext & { loopType: string };

/** C10 host-contributed tools appended per (bot, conversation, loop type). */
export type HostToolsProvider = (ctx: HostToolsContext) => ToolDefinition[];

/**
 * T9（62.11 C10 提示词侧，62 号设计 09 决议卡 §4 软门控）：宿主按
 * (Bot, 会话, 主体, loop) 返回一段以 `<host_rules>` 注入的规则文本（出卡时机
 * 等宿主语义）。ctx 与 C10 宿主工具同一形状；返回 null / 未提供 = 段不出现，
 * 两条提示词路径逐字节现状。
 */
export type HostPromptSectionProvider = (ctx: HostToolsContext) => string | null;

// ---------------------------------------------------------------------------
// 跨实例委派缝（本地 Bot ↔ 团队服务端 Bot）
// ---------------------------------------------------------------------------

/** 远端（跨实例）委派目标：对端 Bot 与寻址键。 */
export interface RemoteDelegationPeer {
  /** 寻址键：桌面端 = 团队服务器 serverHash；团队端 = `'local'`（成员本机名册）。 */
  server: string;
  /** 团队服务器显示名（团队端名册为本机设备名 / `本机`）。 */
  serverName: string;
  botId: string;
  name: string;
}

/** `resolveTarget` 的判定结果（本地命中 / 远端目标 / 多来源歧义 / 不存在 / 报错）。 */
export type RemoteTargetResolution =
  | { kind: 'local' }
  | { kind: 'remote'; peer: RemoteDelegationPeer }
  | { kind: 'ambiguous'; peers: RemoteDelegationPeer[] }
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

export interface RemoteTargetQuery {
  botId: string;
  /** 可选寻址键（`delegate_to_bot` 的 `server` 参数；桌面端 `'local'` = 只看本机）。 */
  server?: string | undefined;
  selfBotId: string;
  principalId: string | null;
  /**
   * core 侧是否已命中本机 active、可见、非 interviewing 的 Bot。桌面 / 团队端
   * 省略 server 时的规则都先看它（本地优先），再按各自名册解析远端。
   */
  localAvailable: boolean;
}

export interface RemoteDelegationSubmitInput {
  peer: RemoteDelegationPeer;
  /** 幂等键 = 本地 delegation id（= 远端账本 id）。 */
  requestId: string;
  from: { botId: string; name: string; conversationId: string };
  task: string;
  intent: DelegationIntent;
}

export interface RemoteDelegationSubmitResult {
  /** 远端账本 id（团队端 = requestId）。 */
  delegationId: string;
  status: RemoteDelegationStatus;
  botName?: string;
}

export interface RemoteDelegationCancelInput {
  server: string;
  requestId: string;
  /** 远端账本 id；省略 = requestId。 */
  remoteDelegationId?: string;
}

/** 跨实例自由对话（`message_bot`）发送入参：无账本、无回执，只负责送达。 */
export interface RemoteMessageInput {
  peer: RemoteDelegationPeer;
  from: { botId: string; name: string };
  message: string;
  /** 归属主体（团队端 = 发起成员；桌面端单用户为 null）。 */
  principalId: string | null;
}

export interface RemoteMessageResult {
  botName?: string;
}

export interface RemoteDelegationOutcomeInput {
  /** 远端寻址键（桌面端 = 团队服务器 serverHash；团队端 = `'local'`）。 */
  server: string;
  /** 远端请求 id（团队端账本 id）。 */
  requestId: string;
  status: RemoteDelegationStatus;
  /** 本地 inbound 委派行 id。 */
  localDelegationId?: string;
  resultExcerpt?: string;
  errorText?: string;
}

/**
 * 跨实例委派宿主缝：core 的 DelegationHost 只负责本地行 / 药丸 / 结算语义，
 * 远端寻址、投递、取消与 inbound 结果回传由宿主注入的实现承担。
 *
 * - 桌面默认实现：`createDesktopRemoteDelegationSeam`（经端口 B `teamDirectory.*`
 *   与 `platform.teamDelegation` 事件）。
 * - 团队端实现：`createTeamRemoteDelegationSeam`（`extraBots` 名册 + 团队注入的
 *   submit / cancel / reportOutcome 钩子）。
 * - 未注入时远程能力不可用（仅本地委派行为不变）。
 */
export interface RemoteDelegationSeam {
  resolveTarget(query: RemoteTargetQuery): Promise<RemoteTargetResolution>;
  submit(input: RemoteDelegationSubmitInput): Promise<RemoteDelegationSubmitResult>;
  cancel(input: RemoteDelegationCancelInput): Promise<void>;
  reportOutcome(input: RemoteDelegationOutcomeInput): Promise<void>;
  /** 跨实例自由对话（`message_bot`）；缺省 = 宿主不支持（仅本地可用）。 */
  message?(input: RemoteMessageInput): Promise<RemoteMessageResult>;
}
