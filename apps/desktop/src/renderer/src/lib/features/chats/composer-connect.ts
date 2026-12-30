/**
 * Connect IM 输入坞适配器（ConnectChatWindow → 对话 Composer 的 connect 模式）。
 *
 * Connect 真人 IM 的输入区直接复用数字员工对话的 Composer（同一套药丸外壳 /
 * TipTap 输入 / 标准两态布局与右语音输入·发送），仅把「发到哪里」抽成这组回调：
 * 文本走 sendText，附件（+ 键 / 粘贴 / 拖入）走 sendAttachment，ASR 未配置时
 * 按各自入口提示（对话里置设置卡，Connect 里 toast）。
 *
 * 并发的纯逻辑（发送目标校验 / 失败回填判定 / 附件批次 / 两路录音互斥）也收在
 * 这里，Composer 只接线、单测不挂组件。
 */
export interface ConnectComposerAdapter {
  /** 当前正在看的 Connect 会话 id（切会话即换适配器）。 */
  conversationId: string;
  /** 发起时的会话是否仍是当前选中会话（切会话后为 false）。 */
  isCurrent(): boolean;
  /** 发送纯文本消息；失败抛错（输入坞回填内容并 toast 错误信息）。 */
  sendText(text: string): Promise<void>;
  /** 发送附件（图片 / 视频 / 文件），caption 为当前输入框文本（可为空串）。 */
  sendAttachment(file: File, caption: string): Promise<void>;
  /** 语音识别能力未配置 / 未授权时的提示（Connect 用 toast）。 */
  onAsrUnavailable(): void;
}

/** 发送目标：发起发送时的会话 id + 是否仍是当前会话。 */
export interface ConnectSendTarget {
  conversationId: string;
  isCurrent(): boolean;
}

/** Connect 发送闸：文本发送与附件发送共用一个在途闸，任一在途时另一路不得再发。 */
export function isConnectSendBusy(state: { sending: boolean; attaching: boolean }): boolean {
  return state.sending || state.attaching;
}

/** 发起时的目标会话是否仍是当前会话（切走后丢弃本次发送 / 剩余文件）。 */
export function isConnectTargetCurrent(target: Pick<ConnectSendTarget, 'isCurrent'>): boolean {
  return target.isCurrent();
}

/**
 * 失败回填判定：只有仍停留在发起发送时的会话，才把清掉的正文放回输入框；
 * 已切到别的会话时丢弃回填，避免旧文本落进新会话的输入框。
 */
export function shouldRestoreConnectDraft(
  sendConversationId: string,
  currentConversationId: string | null | undefined,
): boolean {
  return currentConversationId === sendConversationId;
}

export interface ConnectAttachmentBatchResult {
  /** 已发出的文件数。 */
  sent: number;
  /** 因切会话中止（后续文件未发送）。 */
  aborted: boolean;
}

/**
 * 多文件附件逐条发送：caption 只随第一条发出；每个文件发出前都确认目标会话仍是
 * 当前会话，切走后立刻中止剩余文件（已发出的不回滚）。
 */
export async function sendConnectAttachmentBatch(
  files: readonly File[],
  options: {
    target: Pick<ConnectSendTarget, 'isCurrent'>;
    caption: string;
    send: (file: File, caption: string) => Promise<void>;
  },
): Promise<ConnectAttachmentBatchResult> {
  let sent = 0;
  for (const [index, file] of files.entries()) {
    if (!isConnectTargetCurrent(options.target)) return { sent, aborted: true };
    await options.send(file, index === 0 ? options.caption : '');
    sent += 1;
  }
  return { sent, aborted: false };
}

/**
 * 语音输入键（AudioLines）禁用态：只读 / 转写中 / 录音启动中（等权限 / 开流）/ 宿主发语音占用
 *（两路录音互斥，含异步启动窗口）。
 */
export function connectVoiceInputDisabled(state: {
  readOnly: boolean;
  voiceBusy: boolean;
  hostVoiceBusy: boolean;
  starting?: boolean;
}): boolean {
  return state.readOnly || state.voiceBusy || state.hostVoiceBusy || state.starting === true;
}

/**
 * 语音输入是否可开始：只读 / 正在录 / 启动中 / 转写中 / 宿主发语音占用都拒绝
 *（两路录音互斥，含异步启动窗口）。
 */
export function canStartVoiceInput(state: {
  readOnly: boolean;
  recording: boolean;
  voiceBusy: boolean;
  hostVoiceBusy: boolean;
  starting?: boolean;
}): boolean {
  return (
    !state.readOnly &&
    !state.recording &&
    !state.voiceBusy &&
    !state.hostVoiceBusy &&
    state.starting !== true
  );
}

/** 发语音（语音消息）是否可开始：正在录 / 启动中 / 录音收尾 / 语音输入占用都拒绝。 */
export function canStartVoiceMessage(state: {
  recording: boolean;
  recordingBusy: boolean;
  voiceInputBusy: boolean;
  starting?: boolean;
}): boolean {
  return (
    !state.recording && !state.recordingBusy && !state.voiceInputBusy && state.starting !== true
  );
}

/** 发语音按钮禁用态：启动中 / 收尾中 / 发送中 / 语音输入占用（录音中按钮保持可点用于停止）。 */
export function connectVoiceMessageButtonDisabled(state: {
  recordingBusy: boolean;
  sendingVoice: boolean;
  voiceInputBusy: boolean;
  starting?: boolean;
}): boolean {
  return (
    state.recordingBusy || state.sendingVoice || state.voiceInputBusy || state.starting === true
  );
}
