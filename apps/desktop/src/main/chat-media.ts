import { net, type Session } from 'electron';
import { CHAT_MEDIA_SCHEME } from '@kepcup/chat-store';
import {
  handleChatMediaRequest,
  type ChatMediaResolveInput,
  type ChatMediaResolved,
} from './chat-media-policy';

export interface ChatMediaHost {
  /**
   * 经 ChatIpcHost 校验账号并经本地仓储换取上游预签名地址与元数据（主进程内部调用，
   * 不暴露到 IPC / preload）。错误码由 handleChatMediaRequest 转成 HTTP 状态。
   */
  resolve(input: ChatMediaResolveInput): Promise<ChatMediaResolved>;
}

/**
 * 注册 `kepcup-chat:` 协议处理器（宿主窗口所在的默认 session）。必须在
 * `registerAppsUiScheme()` 里已把该 scheme 注册为特权协议（standard / secure / stream）。
 * 处理器不落盘、不写日志、不保存 URL；媒体流经 `net.fetch` 原样转发。
 */
export function installChatMediaProtocol(targetSession: Session, host: ChatMediaHost): void {
  targetSession.protocol.handle(CHAT_MEDIA_SCHEME, (request) =>
    handleChatMediaRequest(request, {
      resolve: (input) => host.resolve(input),
      fetchUpstream: (url, init) => net.fetch(url, init),
    }),
  );
}
