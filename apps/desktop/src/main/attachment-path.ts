import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Data directory root, honoring the KEPCUP_HOME override like the core paths
 * (`env.KEPCUP_HOME` empty / whitespace-only falls back to the default, same
 * rule as `start.ts`).
 */
export function kepcupHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['KEPCUP_HOME']?.trim();
  return override !== undefined && override.length > 0 ? override : path.join(homedir(), '.kepcup');
}

/**
 * Resolve the absolute path of a stored conversation attachment for the
 * renderer's reveal / open-with actions (`shell.showItemInFolder` /
 * `shell.openPath` need an absolute path; the renderer never joins
 * data-directory paths itself — same rule as the logs directory).
 *
 * `conversationId` and `relPath` are app-generated single path segments
 * (attachments live at `{home}/conversations/{conversationId}/attachments/{relPath}`).
 * Invalid input, traversal attempts, symlinked directories / files and missing
 * files return null.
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
    // Every directory between the data home and the file must be a real
    // directory: a symlinked `conversations/`, `conversations/<id>/` or
    // `attachments/` would let an ordinary segment id escape the store.
    // realpath resolves the whole parent chain, so a mismatch means a link.
    const realHome = realpathSync(home);
    const realDir = realpathSync(dir);
    if (realDir !== path.join(realHome, 'conversations', conversationId, 'attachments')) {
      return null;
    }
    const realTarget = realpathSync(target);
    if (path.dirname(realTarget) !== realDir) return null;
  } catch {
    return null;
  }
  return target;
}

/**
 * App-generated single segment (`conv_*` id / `att_*_<name>` relPath). The
 * upload path keeps Unicode letters / numbers (`\p{L}\p{N}`) in the display
 * part of the file name, so the whitelist is Unicode-aware — but it still
 * excludes separators (`/`, `\`), `:` (drive / Windows alternate stream),
 * control characters and anything else that changes the meaning of a path
 * segment.
 */
const SAFE_SEGMENT = /^[\p{L}\p{N}._-]+$/u;

/** Windows device names (`CON`, `NUL`, `COM1`, `LPT1` …) resolve to devices even with an extension. */
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isSafeSegment(value: string): boolean {
  if (value.length === 0 || value === '.' || value === '..') return false;
  if (!SAFE_SEGMENT.test(value)) return false;
  if (WINDOWS_RESERVED_NAME.test(value)) return false;
  // Win32 strips a trailing dot / space, so `att_1.` would open `att_1`.
  return !value.endsWith('.') && !value.endsWith(' ');
}
