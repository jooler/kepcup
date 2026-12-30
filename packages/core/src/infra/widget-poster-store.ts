import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { STORAGE_WIDGET_POSTER_GRACE_MS } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { isInsidePath, widgetPosterDir, type AppPaths } from './paths.js';

/** Relative DB value prefix for poster files under `{home}/media/widget-posters/`. */
export const WIDGET_POSTER_LOCAL_PREFIX = 'media/widget-posters/';

/** Decode, validate-by-caller PNG base64 and store content-addressed; return DB path. */
export function storeWidgetPosterFile(paths: AppPaths, base64Png: string): string | null {
  try {
    const bytes = Buffer.from(base64Png, 'base64');
    if (bytes.length === 0) return null;
    const digest = createHash('sha256').update(bytes).digest('hex');
    const fileName = `${digest}.png`;
    const dir = path.resolve(widgetPosterDir(paths));
    const absolute = path.join(dir, fileName);
    if (!existsSync(absolute)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${absolute}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      try {
        writeFileSync(temp, bytes, { mode: 0o600 });
        renameSync(temp, absolute);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    }
    return `${WIDGET_POSTER_LOCAL_PREFIX}${fileName}`;
  } catch {
    return null;
  }
}

export interface WidgetPosterCleanupOptions {
  /** Reference time in epoch ms (defaults to Date.now()). */
  now?: number;
  /** Only delete unreferenced posters older than this grace period. */
  graceMs?: number;
}

/**
 * Resolve the poster directory and verify every path segment from the app home
 * down to it is a real directory (never a symlink). Returns null when the
 * directory is missing; otherwise carries an `error` when unsafe.
 */
function resolvePosterDir(paths: AppPaths): { dir: string; error?: string } | null {
  const home = path.resolve(paths.home);
  const dir = path.resolve(widgetPosterDir(paths));
  if (dir !== home && !isInsidePath(dir, home)) {
    return { dir, error: 'poster dir escaped home' };
  }
  const rel = path.relative(home, dir);
  let current = home;
  const segments = rel === '' ? [] : rel.split(path.sep);
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return { dir, error: `${path.relative(home, current)} is a symlink` };
    if (!stat.isDirectory()) {
      return { dir, error: `${path.relative(home, current)} is not a directory` };
    }
  }
  if (segments.length === 0) {
    let stat;
    try {
      stat = lstatSync(home);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return { dir, error: 'home is a symlink' };
    if (!stat.isDirectory()) return { dir, error: 'home is not a directory' };
  }
  return { dir };
}

async function referencedPosterNames(db: Database): Promise<Set<string>> {
  const rows = (await db
    .prepare('select poster_png from widget_versions where poster_png like ?')
    .all(`${WIDGET_POSTER_LOCAL_PREFIX}%`)) as Array<{ poster_png: string }>;
  return new Set(rows.map((row) => row.poster_png.slice(WIDGET_POSTER_LOCAL_PREFIX.length)));
}

interface PosterFileEntry {
  name: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

function listPosterFiles(dir: string): PosterFileEntry[] {
  const files: PosterFileEntry[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const abs = path.join(dir, entry.name);
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    if (!isInsidePath(path.resolve(abs), dir)) continue;
    files.push({ name: entry.name, abs, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  return files;
}

/** Estimate bytes/files of unreferenced posters already past the grace period. */
export async function scanReclaimableWidgetPosters(
  db: Database,
  paths: AppPaths,
  options: WidgetPosterCleanupOptions = {},
): Promise<{ bytes: number; files: number }> {
  const resolved = resolvePosterDir(paths);
  if (resolved === null || resolved.error !== undefined) return { bytes: 0, files: 0 };
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? STORAGE_WIDGET_POSTER_GRACE_MS;
  const referenced = await referencedPosterNames(db);
  let bytes = 0;
  let files = 0;
  for (const file of listPosterFiles(resolved.dir)) {
    if (referenced.has(file.name)) continue;
    if (file.mtimeMs >= now - graceMs) continue;
    bytes += file.size;
    files += 1;
  }
  return { bytes, files };
}

/** Remove content-addressed poster files no longer referenced by any widget version. */
export async function cleanupUnreferencedWidgetPosters(
  db: Database,
  paths: AppPaths,
  options: WidgetPosterCleanupOptions = {},
): Promise<number> {
  const resolved = resolvePosterDir(paths);
  if (resolved === null || resolved.error !== undefined) return 0;
  const dir = resolved.dir;
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? STORAGE_WIDGET_POSTER_GRACE_MS;
  const referenced = await referencedPosterNames(db);
  let removed = 0;
  for (const file of listPosterFiles(dir)) {
    if (referenced.has(file.name)) continue;
    // Grace period: posters are written before the widget version row commits.
    if (file.mtimeMs >= now - graceMs) continue;
    try {
      rmSync(file.abs, { force: true });
      removed += 1;
    } catch {
      // best-effort cleanup
    }
  }
  return removed;
}

/** Read a poster path back as base64 (legacy inline base64 is returned as-is). */
export function readWidgetPosterFile(paths: AppPaths, value: string): string | null {
  if (!value.startsWith(WIDGET_POSTER_LOCAL_PREFIX)) return value;
  const root = path.resolve(widgetPosterDir(paths));
  const fileName = value.slice(WIDGET_POSTER_LOCAL_PREFIX.length);
  if (fileName.length === 0 || fileName.includes('/') || fileName.includes('\\')) return null;
  const absolute = path.resolve(root, fileName);
  if (!isInsidePath(absolute, root)) return null;
  try {
    return readFileSync(absolute).toString('base64');
  } catch {
    return null;
  }
}
