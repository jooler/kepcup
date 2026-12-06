/**
 * Where generated migration SQL lives (Plan A S3).
 *
 * One entry per `<area>/<store>`: the SQLite output always exists in the
 * public repository; the PostgreSQL output and the `team` area belong to the
 * closed-source team-server checkout. A target marked `requires` is only
 * usable when that file/directory exists (public checkout: skip).
 *
 * This is the single extension point for S4: add the `team` area (and its
 * `server/migrations/team{,-pg}` paths) here, with the same
 * "closed-source mount, skip when absent" rule. Nothing else in the
 * generator hard-codes a store path.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

function core(store) {
  return {
    sqlite: { dir: `packages/core/migrations/${store}` },
    postgres: {
      dir: `apps/team-server/postgres-adapter/migrations/${store}`,
      requires: 'apps/team-server/postgres-adapter/package.json',
    },
  };
}

export const STORE_TARGETS = {
  core: {
    main: core('main'),
    runs: core('runs'),
    memory: core('memory'),
    // The project wiki store is created at runtime from WIKI_FTS_DDL; it has
    // no migration sequence.
    wiki: null,
    // S4 owns the team store (private repository).
    team: null,
  },
};

/** The configured target for `area/store`, or null when the store has no files. */
export function storeTarget(area, store) {
  return STORE_TARGETS[area]?.[store] ?? null;
}

/** Absolute output directory of one target for a dialect. */
export function targetDir(repoRoot, target, dialect) {
  const entry = target?.[dialect];
  return entry === undefined ? null : path.join(repoRoot, entry.dir);
}

/** Whether a dialect target is mounted (closed-source targets check `requires`). */
export function targetAvailable(repoRoot, target, dialect) {
  const entry = target?.[dialect];
  if (entry === undefined) return false;
  if (entry.requires !== undefined && !existsSync(path.join(repoRoot, entry.requires))) {
    return false;
  }
  return true;
}
