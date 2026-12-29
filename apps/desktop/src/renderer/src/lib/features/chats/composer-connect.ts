/**
 * Connect IM 输入坞适配器（ConnectChatWindow → 对话 Composer 的 connect 模式）。
 *
 * Connect 真人 IM 的输入区直接复用数字员工对话的 Composer（同一套药丸外壳 /
 * TipTap 输入 / 两行布局与右语音输入·发送），仅把「发到哪里」抽成这组回调：
 * 文本走 sendText，附件（+ 键 / 粘贴 / 拖入）走 sendAttachment，ASR 未配置时
 * 按各自入口提示（对话里置设置卡，Connect 里 toast）。
 */
export interface ConnectComposerAdapter {
  /** 当前正在看的 Connect 会话 id（切会话即换适配器）。 */
  conversationId: string;
  /** 发送纯文本消息；失败抛错（输入坞回填内容并 toast 错误信息）。 */
  sendText(text: string): Promise<void>;
  /** 发送附件（图片 / 视频 / 文件），caption 为当前输入框文本（可为空串）。 */
  sendAttachment(file: File, caption: string): Promise<void>;
  /** 语音识别能力未配置 / 未授权时的提示（Connect 用 toast）。 */
  onAsrUnavailable(): void;
}
