import type { Conversation, TeamBotMode } from '@kepcup/shared';

/**
 * 团队域 Bot 直聊的协作语义（2026-11）：直聊是每 (Bot, 成员) 一条（62.04），
 * 公共 Bot（成员面 mode public / restricted，管理员可改）意味着团队成员都能
 * 与它对话——消息带发送者头像、输入区保留「N 人在此对话」presence 行；私有
 * Bot（mode private，仅 owner 可见可发）严格一对一——两者都是噪音，一律不要。
 *
 * 判定与档位解耦成两个纯函数：会话侧只认数据缝（`ownerPrincipalId` 只在主体
 * 域非空，单用户本机直聊恒 null，休眠不变），档位来自 `team.bots.list` 的
 * `TeamBotView.mode`（core Bot 对象不带任何可见性字段）。桌面与团队服务器
 * web 构建共用本模块（webDir 托管的就是这份渲染层）。
 */

/** 团队域 Bot 直聊的最小判定结果。 */
export interface TeamDirectChat {
  /** 直聊对端 Bot id（conversation.directBotId），查成员面档位用。 */
  botId: string;
}

/**
 * 团队域 Bot 直聊判定：type 'direct' + directBotId + ownerPrincipalId 非空
 * （C3 owner 缝——单用户本机行恒 null，团队层调用者必填）。其余类型 / 本机
 * 直聊返回 null，调用方保持既有行为。
 */
export function teamDirectChatOf(
  conversation:
    | Pick<Conversation, 'type' | 'directBotId' | 'ownerPrincipalId'>
    | null
    | undefined,
): TeamDirectChat | null {
  if (conversation?.type !== 'direct') return null;
  if (conversation.directBotId === null || conversation.directBotId === undefined) return null;
  if (conversation.ownerPrincipalId === null || conversation.ownerPrincipalId === undefined) {
    return null;
  }
  return { botId: conversation.directBotId };
}

export interface TeamDirectCollabSemantics {
  /** 输入区上方的 presence 行（「N 人在此对话」/ 正在输入）是否渲染。 */
  showPresence: boolean;
  /** 用户消息右侧是否带发送者头像（多成员可发的来源标记）。 */
  showSenderAvatar: boolean;
}

/**
 * Bot 档位 → 直聊协作语义：私有 Bot 两者全关；public / restricted 两者全开；
 * null = 成员面清单尚未加载（降级保现状——presence 行维持显示、头像维持不
 * 渲染，与「未连接 / 数据未达时客户端表现与现状一致」的验收不变量同口径）。
 */
export function teamDirectCollabSemanticsOf(mode: TeamBotMode | null): TeamDirectCollabSemantics {
  const shared = mode !== null && mode !== 'private';
  return { showPresence: mode !== 'private', showSenderAvatar: shared };
}
