import type { MessageArtifact } from '@kepcup/shared';
import type { MessageKey } from '$lib/i18n';
import type { SourceId } from '$lib/rpc/connections.svelte';
import {
  artifactKindLabelKey,
  artifactKindOf,
  extensionOf,
  isPreviewableArtifact,
  type ArtifactKind,
} from './artifact-kind';

/**
 * Everything the in-app file overlay can show:
 * - `artifact`: a local file a Bot created / modified / deleted (message file card);
 * - `attachment`: a file attached to a message (user upload, Bot media, quoted
 *   attachment). Bytes come from `attachments.get` (local core or team connection);
 * - `path`: a bare path shown outside a message bubble (approval card paths,
 *   work directory answers, task worktree / changed-file rows). Path targets are
 *   never read into the renderer — the overlay only explains why it cannot
 *   preview them and offers reveal / open-with / copy-path actions.
 */
export type FileViewerPathKind = 'file' | 'directory' | 'remote';

/** The attachment fields the overlay needs (works for quoted snapshots too). */
export interface FileViewerAttachment {
  id: string;
  fileName: string;
  mime: string;
  size: number;
  source: SourceId;
  /**
   * 本机落盘元数据（仅本机会话有）：已知时不必先读字节就能向主进程解析绝对
   * 路径；引用快照 / 注入汇总只有 id + 元数据时省略，由预览层补读一次元数据。
   */
  conversationId?: string;
  relPath?: string;
}

export type FileViewerTarget =
  | { kind: 'artifact'; artifact: MessageArtifact }
  | { kind: 'attachment'; attachment: FileViewerAttachment }
  | { kind: 'path'; path: string; pathKind: FileViewerPathKind };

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
 * Global state of the file overlay (Bot file cards / message attachments /
 * path explanations). One item at a time; `conversationId` scopes the
 * auto-close guard (and the `files.preview` read for artifact targets).
 */
export interface OpenFileArtifact {
  /** Artifact target only (kept at top level for existing callers / tests). */
  artifact: MessageArtifact | null;
  conversationId: string | null;
  session: FileViewerSession;
  target: FileViewerTarget;
}

export function basenameOf(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return slash >= 0 ? filePath.slice(slash + 1) || filePath : filePath;
}

/** True for paths that look absolute on POSIX or Windows (used to gate clickability). */
export function isAbsolutePathLike(candidate: string): boolean {
  if (candidate.startsWith('/')) return true;
  if (/^[A-Za-z]:[\\/]/.test(candidate)) return true;
  return candidate.startsWith('\\\\');
}

/** Join a directory path and a relative child path for display / actions. */
export function joinDisplayPath(base: string, child: string): string {
  if (child.length === 0) return base;
  if (isAbsolutePathLike(child)) return child;
  const trimmed = base.replace(/[\\/]+$/, '');
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${sep}${child.replace(/^[\\/]+/, '')}`;
}

/** Display name (header title, aria-label, download name). */
export function targetName(target: FileViewerTarget): string {
  if (target.kind === 'artifact') return target.artifact.name;
  if (target.kind === 'attachment') return target.attachment.fileName;
  return basenameOf(target.path) || target.path;
}

/** Path-like string used for extension based kind / language detection. */
export function targetLookupPath(target: FileViewerTarget): string {
  if (target.kind === 'artifact') return target.artifact.path;
  if (target.kind === 'attachment') return target.attachment.fileName;
  return target.path;
}

function kindFromMime(mime: string): ArtifactKind | null {
  const m = mime.toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m === 'application/pdf') return 'pdf';
  if (m.startsWith('text/')) return 'text';
  if (m.includes('wordprocessingml')) return 'document';
  if (m.includes('spreadsheetml') || m === 'text/csv') return 'spreadsheet';
  if (m.includes('presentationml')) return 'presentation';
  return null;
}

/** Renderer kind of the target (extension first, then attachment mime fallback). */
export function targetKind(target: FileViewerTarget): ArtifactKind {
  if (target.kind === 'path') return 'other';
  const byExtension = artifactKindOf(targetLookupPath(target));
  if (byExtension !== 'other' || target.kind !== 'attachment') return byExtension;
  return kindFromMime(target.attachment.mime) ?? 'other';
}

export function targetExtension(target: FileViewerTarget): string {
  return extensionOf(targetLookupPath(target));
}

export function targetKindLabelKey(target: FileViewerTarget): MessageKey {
  if (target.kind === 'path') {
    return target.pathKind === 'directory'
      ? ('files.kind.folder' as MessageKey)
      : ('files.kind.other' as MessageKey);
  }
  return artifactKindLabelKey(targetKind(target));
}

function isPreviewableKind(kind: ArtifactKind, extension: string): boolean {
  if (extension === '.heic' || extension === '.heif') return false;
  if (kind === 'video' && extension === '.mkv') return false;
  if (
    kind === 'image' ||
    kind === 'video' ||
    kind === 'markdown' ||
    kind === 'pdf' ||
    kind === 'text' ||
    kind === 'code'
  ) {
    return true;
  }
  if (kind === 'document') return extension === '.docx';
  if (kind === 'presentation') return extension === '.pptx';
  return kind === 'spreadsheet';
}

/**
 * Whether the overlay has an in-app renderer for this target.
 * - artifact: the existing `isPreviewableArtifact` gate (deleted rows never load);
 * - attachment: same renderers except HTML — attachments have no directory
 *   preview session, so an uploaded .html is opened from the actions panel;
 * - path: never read into the renderer (not scoped by `files.preview`).
 */
export function targetPreviewable(target: FileViewerTarget): boolean {
  if (target.kind === 'path') return false;
  if (target.kind === 'artifact') {
    return target.artifact.change !== 'deleted' && isPreviewableArtifact(target.artifact.path);
  }
  const kind = targetKind(target);
  if (kind === 'html') return false;
  return isPreviewableKind(kind, targetExtension(target));
}

/** Panel message shown when the target cannot be previewed in-app. */
export function targetUnsupportedMessageKey(target: FileViewerTarget): MessageKey {
  if (target.kind === 'artifact' && target.artifact.change === 'deleted') {
    return 'files.deleted' as MessageKey;
  }
  if (target.kind === 'path') {
    if (target.pathKind === 'directory') return 'files.directoryUnsupported' as MessageKey;
    if (target.pathKind === 'remote') return 'files.remotePathUnsupported' as MessageKey;
    return 'files.pathUnsupported' as MessageKey;
  }
  return 'files.unsupported' as MessageKey;
}
