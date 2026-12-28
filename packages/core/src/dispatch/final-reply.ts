/**
 * 回合结算时是否需要落一条可见的最终回复（D95 / 2026-12 审查）：
 * - 正常回复有正文 → 需要；
 * - 有文件卡 → 需要（没有正文时落纯文件卡消息）；
 * - `skip_reply` 且所有文件都已经在 `send_message` 附件气泡里露过面 →
 *   不需要，避免多一条空的消息。
 *
 * 单独成模块便于单测：附件文件名可能被上传清洗（空格 → `_`），与文件卡
 * 的 name 比较前统一归一化。
 */

export function artifactNameKey(name: string): string {
  return name.replace(/[^\p{L}\p{N}._-]+/gu, '_');
}

export interface FinalReplyDecision {
  skipReply: boolean;
  text: string;
  pendingArtifacts: readonly { name: string }[];
  /** 本轮已发出的可见消息里，附件文件名（归一化后）的集合。 */
  outputAttachmentNames: ReadonlySet<string>;
}

export function needsFinalReply(input: FinalReplyDecision): boolean {
  if (!input.skipReply && input.text.trim().length > 0) return true;
  if (input.pendingArtifacts.length === 0) return false;
  if (!input.skipReply) return true;
  return input.pendingArtifacts.some(
    (artifact) => !input.outputAttachmentNames.has(artifactNameKey(artifact.name)),
  );
}

/**
 * Bot 间配对会话（`bot_direct`）的对话轮：本轮已经向该会话发出过可见文本
 * （`message_bot` 写入配对会话，或 `send_message` 等发消息工具），例如「收到，
 * 两点都同意…」；此时结算时的最终回复通常是模型写给用户的汇报（「我已回复
 * <对方>：…」）。配对会话里没有用户，它不应该再落进对话被对方看到——本轮
 * 已发出的那条就是回复，结算按静默处理（只保留尚未露面的文件卡）。
 *
 * 其它会话（用户私聊 / 项目组 / 卡片）不受影响：send_message 之后仍可追加
 * 最终回复（分条发送、附件说明等）。
 */
export function suppressPairFinalReply(input: {
  conversationType: string;
  replySentThisTurn: boolean;
}): boolean {
  return input.conversationType === 'bot_direct' && input.replySentThisTurn;
}

/**
 * 任务 completed 但最终回复正文为空（如模型调用工具后以空文本正常停止、只留下
 * 文件产物）时的兜底结果文本（2026-12 空消息修复）。
 *
 * 原先这种任务的终态条目 `text` 为空：宿主唤醒后只看到「（任务结束，没有结果
 * 内容）」，消费轮常常落一条只有文件卡、正文为空的消息（界面上像一条空白行）。
 * 兜底给出一句确定性的说明，让任务结果与转述都有可读内容；只统计产物数量与
 * 变更类型，不编造任务内容。
 */
export function fallbackTaskResultText(artifacts: readonly { change?: string }[]): string {
  if (artifacts.length === 0) return '任务已完成，但模型没有输出文字总结。';
  let created = 0;
  let modified = 0;
  let deleted = 0;
  for (const artifact of artifacts) {
    if (artifact.change === 'created') created += 1;
    else if (artifact.change === 'deleted') deleted += 1;
    else modified += 1;
  }
  const parts: string[] = [];
  if (created > 0) parts.push(`新增 ${created} 个`);
  if (modified > 0) parts.push(`修改 ${modified} 个`);
  if (deleted > 0) parts.push(`删除 ${deleted} 个`);
  return `任务已完成，但模型没有输出文字总结；共产出 ${artifacts.length} 个文件（${parts.join('、')}），详见下方文件卡。`;
}
