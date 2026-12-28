/**
 * 共享草稿快照是否应写回编辑器（D120，
 * docs/design/57-multi-client-collaboration.md §4.5）。
 *
 * Composer 的「应用共享草稿」effect 有两个重跑来源：store 应用了新快照
 * （revision 推进），以及 IME 组合结束（compositionEpoch 推进）。后者只是为了
 * 补上「组合期间被挡下的快照」，但组合结束时 store 里的 doc 往往没有新版本——
 * 它还是上一次应用 / 发送清空后的旧快照。若此时拿它和编辑器里刚上屏的拼音
 * 文本比较，必然不同，`setContent` 会把用户刚输入的内容整段清掉（中文输入法
 * 选词按空格确认即触发；英文没有组合事件、粘贴不产生组合，所以都不复现）。
 *
 * 因此每个 revision 只处理一次：没有新快照就绝不碰编辑器。组合期间到达的新
 * 快照仍在组合结束后应用；本机有未确认编辑时以本地为准（等推送覆盖服务端）。
 */

export interface SharedSnapshotInput {
  /** 共享草稿 store 的 revision：每次应用服务端快照 +1。 */
  revision: number;
  /** 上一次已处理到的 revision（组件内存，非响应式）。 */
  seenRevision: number;
  /** IME 组合中：不打断输入法，等组合结束再判断。 */
  composing: boolean;
  /** 任务直注模式不接共享草稿。 */
  injectMode: boolean;
  /** 编辑器已挂载（语音模式切换的重建窗口里可能为 false）。 */
  hasEditor: boolean;
  /** store 已载入当前会话的权威快照（空草稿也算已载入）。 */
  loaded: boolean;
  /** store 快照所属会话。 */
  docConversationId: string | null;
  /** 当前会话 id（view 未落定时为 null）。 */
  conversationId: string | null;
  /** 本机有未确认的共享草稿修改（含组合中累积的 pending）。 */
  dirty: boolean;
}

export interface SharedSnapshotDecision {
  /** 是否把快照写回编辑器。 */
  apply: boolean;
  /** 处理完本轮后应记下的 revision；未到可处理时机时保持不变。 */
  seenRevision: number;
}

export function decideSharedSnapshot(input: SharedSnapshotInput): SharedSnapshotDecision {
  const skip: SharedSnapshotDecision = { apply: false, seenRevision: input.seenRevision };
  if (input.injectMode || !input.hasEditor || input.revision === 0) return skip;
  // 组合中先不动编辑器（重建状态会打断候选词）；此时不标记，组合结束后再判断。
  if (input.composing) return skip;
  // 这份快照已经处理过：组合结束的重跑不得再拿旧快照覆盖刚上屏的内容。
  if (input.revision === input.seenRevision) return skip;
  // 会话没落定 / 快照不属于当前会话：不应用也不标记，等对应会话加载后再处理。
  if (input.conversationId === null) return skip;
  if (!input.loaded || input.docConversationId !== input.conversationId) return skip;
  // 每个 revision 只处理一次：即使因本地未同步编辑而跳过，也算处理过——推送
  // 成功后以本地内容为准，不能让同一份旧快照在下次组合结束时又灌回编辑器。
  return { apply: !input.dirty, seenRevision: input.revision };
}

/**
 * 空服务端快照是否应让位给编辑器里的现有内容（本地已恢复的正文 / 刚键入
 * 尚未推送的草稿）。发送或远端发送的清空（authoritativeClear）是权威空：
 * 必须清掉编辑器——否则迟到的旧快照把已发送正文灌回编辑器后，清空会被
 * 这条保护挡下，输入框残留刚发送的内容。
 */
export function shouldProtectEditorFromEmptySnapshot(input: {
  docEmpty: boolean;
  editorEmpty: boolean;
  authoritativeClear: boolean;
}): boolean {
  return input.docEmpty && !input.editorEmpty && !input.authoritativeClear;
}
