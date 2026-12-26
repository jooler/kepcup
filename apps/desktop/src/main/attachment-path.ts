import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Data directory root, honoring the KEPCUP_HOME override like the core paths. */
export function kepcupHome(env: NodeJS.ProcessEnv = process.env): string {
  return env['KEPCUP_HOME'] ?? path.join(homedir(), '.kepcup');
}

/**
 * Resolve the absolute path of a stored conversation attachment for the
 * renderer's reveal / open-with actions (`shell.showItemInFolder` /
 * `shell.openPath` need an absolute path; the renderer never joins
 * data-directory paths itself — same rule as the logs directory).
 *
 * `conversationId` and `relPath` are app-generated single path segments
 * (attachments live at `{home}/conversations/{conversationId}/attachments/{relPath}`).
 * Invalid input, traversal attempts and missing files return null.
 */
export function resolveAttachmentPath(
  home: string,
  conversationId: string,
  relPath: string,
): string | null {
  if (!isSafeSegment(conversationId) || !isSafeSegment(relPath)) return null;
  const dir = path.join(home, 'conversations', conversationId, 'attachments');
  const target = path.join(dir, relPath);
  const rel = path.relative(dir, target);
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    // lstat: never hand out a symlink path (matches the files.preview symlink guard).
    if (!lstatSync(target).isFile()) return null;
  } catch {
    return null;
  }
  return target;
}

function isSafeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  );
}
