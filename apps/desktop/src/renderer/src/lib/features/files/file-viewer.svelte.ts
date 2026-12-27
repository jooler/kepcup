import type { MessageArtifact } from '@kepcup/shared';
import { ConversationViewStash } from '$lib/stores/conversation-view-stash';
import type {
  FileViewerAttachment,
  FileViewerPathKind,
  FileViewerSession,
  OpenFileArtifact,
} from './file-viewer-target';

export type {
  FileViewerAttachment,
  FileViewerPathKind,
  FileViewerSession,
  FileViewerTarget,
  OpenFileArtifact,
} from './file-viewer-target';

class FileViewerState {
  current: OpenFileArtifact | null = $state(null);
  /** 离开会话时正打开的文件预览（按会话缓存，只收主对话 pane 打开的文档）。 */
  readonly #parked = new ConversationViewStash<OpenFileArtifact>();

  get open(): boolean {
    return this.current !== null;
  }

  /** Open a Bot file card (local artifact scoped by `files.preview`). */
  show(artifact: MessageArtifact, conversationId: string, session: FileViewerSession): void {
    this.#parked.forget(conversationId);
    this.current = {
      artifact,
      conversationId,
      session,
      target: { kind: 'artifact', artifact },
    };
  }

  /** Open a message attachment (user upload / Bot media / quoted attachment). */
  showAttachment(attachment: FileViewerAttachment, session: FileViewerSession): void {
    this.#parked.forget(session.conversationId);
    this.current = {
      artifact: null,
      conversationId: session.conversationId,
      session,
      target: { kind: 'attachment', attachment },
    };
  }

  /** Open the explanation panel for a bare path (approval card, workdir, remote). */
  showPath(path: string, session: FileViewerSession, pathKind: FileViewerPathKind = 'file'): void {
    this.#parked.forget(session.conversationId);
    this.current = {
      artifact: null,
      conversationId: session.conversationId,
      session,
      target: { kind: 'path', path, pathKind },
    };
  }

  /** 显式关闭（关闭按钮 / Esc）：该会话不再记忆这份预览。 */
  close(): void {
    if (this.current?.conversationId != null) this.#parked.forget(this.current.conversationId);
    this.current = null;
  }

  /**
   * 离开会话（切换会话 / 主区卸载）：主对话 pane 里正打开的预览收进缓存，切回该会话时恢复；
   * 临时会话（委派交换会话 / 看板卡片对话）的浮层随外层一起关闭（
   * docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）。
   */
  park(conversationId: string): void {
    const doc = this.current;
    if (doc === null) return;
    if (doc.conversationId !== conversationId) {
      this.current = null;
      return;
    }
    this.#parked.put(conversationId, doc);
    this.current = null;
  }

  /** 回到某个会话：恢复它离开时打开的文件预览（若有）。 */
  restore(conversationId: string | null): void {
    if (conversationId === null || this.current !== null) return;
    const doc = this.#parked.take(conversationId);
    if (doc === null) return;
    this.current = doc;
  }

  /** 会话消失（删除 / 归档 / 关闭）：丢弃它的缓存；当前正显示的是它则一并关闭。 */
  forgetConversation(conversationId: string): void {
    this.#parked.forget(conversationId);
    if (this.current?.conversationId === conversationId) this.current = null;
  }

  /** 身份切换 / 登出：清空缓存并关掉当前浮层。 */
  clear(): void {
    this.#parked.clear();
    this.current = null;
  }
}

/**
 * True when the session that opened the file no longer displays the file's
 * conversation (the user switched away, or the temporary session was disposed
 * and cleared). A viewer opened from a `bot_direct` exchange must stay open
 * while `chat.main` points at a different conversation.
 */
export function fileViewerRequestStale(request: OpenFileArtifact | null): boolean {
  return request !== null && request.session.conversationId !== request.conversationId;
}

export const fileViewer = new FileViewerState();
