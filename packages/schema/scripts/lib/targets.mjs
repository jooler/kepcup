/**
 * Where generated migration SQL lives (Plan A S3).
 *
 * One entry per `<area>/<store>`: the SQLite output always exists in the
 * public repository; the PostgreSQL output and the `team` area belong to the
 * closed-source team-server checkout. A target marked `requires` is only
 * usable when that file/directory exists (public checkout: skip).
 *
 * This is the single extension point for store paths: core and the
 * closed-source team area are registered here, and nothing else in the
 * generator hard-codes a store path. A target marked `requires` is also
 * skipped when the mount is absent.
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
    // The team store is not a core store (S4): it lives under `team.team`.
    team: null,
  },
  // Closed-source team database (S4). Both dialects are owned by the nested
  // team-server checkout; a public checkout has no `server/package.json`, so
  // every team target is unmounted and skipped.
  team: {
    team: {
      sqlite: {
        dir: 'apps/team-server/server/migrations/team',
        requires: 'apps/team-server/server/package.json',
      },
      postgres: {
        dir: 'apps/team-server/server/migrations/team-pg',
        requires: 'apps/team-server/server/package.json',
      },
    },
  },
};

/**
 * Immutable spec directory of the closed-source team area. Scanned only when
 * the team checkout is mounted (or when the caller passes `--src` explicitly),
 * so the public `schema:generate` behavior is unchanged.
 */
export const TEAM_SPEC_DIR = 'apps/team-server/migrations-src';
const TEAM_MOUNT = 'apps/team-server/server/package.json';

/** Whether the closed-source team-server checkout is mounted. */
export function teamMounted(repoRoot) {
  return existsSync(path.join(repoRoot, TEAM_MOUNT));
}

/** Absolute team spec directory, or null when the private checkout is absent. */
export function teamSpecDir(repoRoot) {
  return teamMounted(repoRoot) ? path.join(repoRoot, TEAM_SPEC_DIR) : null;
}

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
