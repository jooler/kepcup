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
