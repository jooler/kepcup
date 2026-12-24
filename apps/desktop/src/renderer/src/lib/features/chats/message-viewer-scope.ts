import { getContext, setContext } from 'svelte';

/**
 * 哪个宿主渲染全屏消息浮层：主会话区域（ChatsArea，覆盖对话 pane，右栏
 * 保持可见）还是看板卡片对话（CardChat，覆盖卡片对话列）。MessageViewer 的
 * 状态是全局单例，各宿主按该 scope 只渲染属于自己的一条，避免看板弹框里
 * 打开的消息全屏浮层落到弹框背后的对话区。
 */
export type MessageViewerHost = 'chats' | 'card';

const MESSAGE_VIEWER_HOST_KEY = Symbol('kepcup-message-viewer-host');

/** 只在组件初始化时调用（ChatsArea / CardChat 顶层）。 */
export function setMessageViewerHost(host: MessageViewerHost): void {
  setContext(MESSAGE_VIEWER_HOST_KEY, host);
}

/** 取当前消息行所在宿主的 scope；未声明时按主会话区域处理。 */
export function getMessageViewerHost(): MessageViewerHost {
  return getContext<MessageViewerHost | undefined>(MESSAGE_VIEWER_HOST_KEY) ?? 'chats';
}
