import type { MessageArtifact } from '@kepcup/shared';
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

  get open(): boolean {
    return this.current !== null;
  }

  /** Open a Bot file card (local artifact scoped by `files.preview`). */
  show(artifact: MessageArtifact, conversationId: string, session: FileViewerSession): void {
    this.current = {
      artifact,
      conversationId,
      session,
      target: { kind: 'artifact', artifact },
    };
  }

  /** Open a message attachment (user upload / Bot media / quoted attachment). */
  showAttachment(attachment: FileViewerAttachment, session: FileViewerSession): void {
    this.current = {
      artifact: null,
      conversationId: session.conversationId,
      session,
      target: { kind: 'attachment', attachment },
    };
  }

  /** Open the explanation panel for a bare path (approval card, workdir, remote). */
  showPath(path: string, session: FileViewerSession, pathKind: FileViewerPathKind = 'file'): void {
    this.current = {
      artifact: null,
      conversationId: session.conversationId,
      session,
      target: { kind: 'path', path, pathKind },
    };
  }

  close(): void {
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
