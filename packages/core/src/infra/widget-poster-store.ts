import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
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

/** Remove content-addressed poster files no longer referenced by any widget version. */
export async function cleanupUnreferencedWidgetPosters(
  db: Database,
  paths: AppPaths,
): Promise<number> {
  const dir = path.resolve(widgetPosterDir(paths));
  if (!existsSync(dir)) return 0;
  const rows = (await db
    .prepare('select poster_png from widget_versions where poster_png like ?')
    .all(`${WIDGET_POSTER_LOCAL_PREFIX}%`)) as Array<{ poster_png: string }>;
  const referenced = new Set(
    rows.map((row) => row.poster_png.slice(WIDGET_POSTER_LOCAL_PREFIX.length)),
  );
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || referenced.has(entry.name)) continue;
    try {
      rmSync(path.join(dir, entry.name), { force: true });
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
