import type { MessageArtifact } from '@kepcup/shared';

/**
 * The chat session that surfaced a file card. The overlay itself is mounted at
 * the app root (outside temporary session contexts such as the delegation
 * exchange detail or a board card dialog), so the "switched conversation"
 * guard must watch the session that opened the file instead of `chat.main`.
 */
export interface FileViewerSession {
  readonly conversationId: string | null;
}

/**
 * Global state of the file artifact overlay (Bot file cards). One file at a
 * time; the conversation id scopes the `files.preview` read and the owning
 * session scopes the auto-close guard.
 */
export interface OpenFileArtifact {
  artifact: MessageArtifact;
  conversationId: string;
  session: FileViewerSession;
}

class FileViewerState {
  current: OpenFileArtifact | null = $state(null);

  get open(): boolean {
    return this.current !== null;
  }

  show(artifact: MessageArtifact, conversationId: string, session: FileViewerSession): void {
    this.current = { artifact, conversationId, session };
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
