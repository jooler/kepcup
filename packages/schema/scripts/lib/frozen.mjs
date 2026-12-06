/**
 * Frozen historical migrations (Plan A S3).
 *
 * A manifest records, per store/dialect, the highest frozen version
 * (`through`) and a sha256 per file. Generated/edited history is rejected:
 * migrations at or below `through` must exist and hash to the recorded value,
 * and no unlisted migration may appear in that range.
 *
 * Public manifest (`packages/core/schema/frozen-migrations.json`) only contains
 * core SQLite files. The closed-source private repository has its own manifest
 * with `core.postgres` and `team` sections; `--manifest <path>` verifies both
 * with the same code. Unknown areas/dialects need an explicit `dir` (relative
 * to the repository root) or a default mapping below.
 *
 * Format:
 * ```json
 * {
 *   "core": {
 *     "sqlite": {
 *       "main": { "through": 90, "sha256": { "0001_x.sql": "…" } }
 *     },
 *     "postgres": {
 *       "main": { "through": 2, "sha256": { … } }
 *     }
 *   }
 * }
 * ```
 * A dialect-level single-directory entry (`{ "through": 15, "sha256": …, "dir": "…" }`)
 * is also accepted, for private areas with one migration directory.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MIGRATION_FILE_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
export const DEFAULT_FROZEN_MANIFEST = 'packages/core/schema/frozen-migrations.json';
/** Directories the public manifest covers (core SQLite only). */
export const PUBLIC_FROZEN_STORES = ['main', 'runs', 'memory'];

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** `NNNN_name.sql` files of one directory, sorted by version. */
export function listMigrationFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((file) => {
      const match = MIGRATION_FILE_PATTERN.exec(file);
      return match === null ? null : { file, version: Number(match[1]) };
    })
    .filter((entry) => entry !== null)
    .sort((a, b) => a.version - b.version || a.file.localeCompare(b.file));
}

/** Default directory of a known (area, dialect, store) combination. */
export function defaultDirFor(area, dialect, store) {
  if (area === 'core' && store !== undefined && store !== null) {
    if (dialect === 'sqlite') return `packages/core/migrations/${store}`;
    if (dialect === 'postgres') {
      return `apps/team-server/postgres-adapter/migrations/${store}`;
    }
  }
  return null;
}

/** Reads and parses a manifest; throws a readable error on invalid JSON. */
export function readManifest(file) {
  const text = readFileSync(file, 'utf8');
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file}: invalid JSON: ${error instanceof Error ? error.message : error}`, {
      cause: error,
    });
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`${file}: manifest must be a JSON object`);
  }
  return manifest;
}

/**
 * The `{ through, sha256 }` entry for one store, or null. A dialect-level
 * entry (with its own `through`) applies to every store of that dialect.
 */
export function manifestEntry(manifest, area, dialect, store) {
  const dialectSection = manifest?.[area]?.[dialect];
  if (dialectSection === null || typeof dialectSection !== 'object') return null;
  if (typeof dialectSection.through === 'number') return dialectSection;
  const entry = dialectSection[store];
  return entry !== null && typeof entry === 'object' ? entry : null;
}

/** Reads several manifests, keeping the file path next to each parsed object. */
export function loadManifests(files) {
  return files.map((file) => ({ file, manifest: readManifest(file) }));
}

/** Deterministic JSON (sorted keys) used to compare entries from two manifests. */
function stableJson(value) {
  return JSON.stringify(sortKeys(value));
}

/**
 * The frozen entry for one `area/dialect/store`, merged across manifests.
 *
 * S4 needs to verify the public manifest (core SQLite) and the private manifest
 * (core PostgreSQL + team) at once. The same lookup key may therefore appear in
 * more than one manifest; identical entries are harmless, differing ones are
 * reported as a conflict instead of silently picking one.
 */
export function lookupFrozenEntry(manifests, area, dialect, store) {
  const matches = [];
  for (const { file, manifest } of manifests) {
    const entry = manifestEntry(manifest, area, dialect, store);
    if (entry !== null) matches.push({ file, entry });
  }
  if (matches.length === 0) return { entry: null, problems: [] };
  const signature = stableJson(matches[0].entry);
  const conflicting = matches.filter((match) => stableJson(match.entry) !== signature);
  if (conflicting.length > 0) {
    return {
      entry: null,
      problems: [
        `${area}.${dialect}.${store}: conflicting frozen entries in ` +
          matches.map((match) => match.file).join(' and '),
      ],
    };
  }
  return { entry: matches[0].entry, problems: [] };
}

/** Exact `area.dialect[.store]` keys of one manifest (dialect-level = no store). */
function manifestKeys(manifest) {
  const keys = new Map();
  for (const [area, dialects] of Object.entries(manifest ?? {})) {
    if (dialects === null || typeof dialects !== 'object' || Array.isArray(dialects)) continue;
    for (const [dialect, section] of Object.entries(dialects)) {
      if (section === null || typeof section !== 'object' || Array.isArray(section)) continue;
      if (typeof section.through === 'number') {
        keys.set(`${area}.${dialect}`, section);
        continue;
      }
      for (const [store, entry] of Object.entries(section)) {
        keys.set(`${area}.${dialect}.${store}`, entry);
      }
    }
  }
  return keys;
}

/**
 * Verifies every manifest independently and rejects an exact `area.dialect[.store]`
 * key that two manifests define differently. Problems are prefixed with the
 * manifest path only when more than one manifest is in play.
 */
export function verifyManifests(manifests, { repoRoot }) {
  const problems = [];
  const sections = [];
  let checked = 0;
  const multiple = manifests.length > 1;
  for (const { file, manifest } of manifests) {
    const result = verifyManifest(manifest, { repoRoot });
    for (const problem of result.problems) {
      problems.push(multiple ? `${file}: ${problem}` : problem);
    }
    checked += result.checked;
    sections.push(...result.sections);
  }

  const seen = new Map();
  for (const { file, manifest } of manifests) {
    for (const [key, entry] of manifestKeys(manifest)) {
      const signature = stableJson(entry);
      const previous = seen.get(key);
      if (previous === undefined) {
        seen.set(key, { file, signature });
      } else if (previous.signature !== signature) {
        problems.push(
          `${multiple ? `${file}: ` : ''}${key}: conflicting frozen entries in ` +
            `${previous.file} and ${file}`,
        );
      }
    }
  }
  return { problems, checked, sections: [...new Set(sections)] };
}

function verifyEntry(manifest, entry, { area, dialect, store, repoRoot }) {
  const problems = [];
  const label = `${area}.${dialect}${store === undefined ? '' : `.${store}`}`;
  const relativeDir =
    typeof entry.dir === 'string' ? entry.dir : defaultDirFor(area, dialect, store);
  if (relativeDir === null) {
    problems.push(
      `${label}: no directory mapping; add "dir" to the manifest entry or extend scripts/lib/targets.mjs`,
    );
    return { problems, checked: 0 };
  }
  const root = path.resolve(repoRoot);
  const dir = path.resolve(root, relativeDir);
  const inside = path.relative(root, dir);
  const escapes = inside === '..' || inside.startsWith(`..${path.sep}`);
  if (path.isAbsolute(relativeDir) || escapes || path.isAbsolute(inside)) {
    problems.push(
      `${label}: directory "${relativeDir}" escapes the repository root (dir must be relative and inside the repo)`,
    );
    return { problems, checked: 0 };
  }
  if (!existsSync(dir)) {
    problems.push(`${label}: migration directory ${relativeDir} does not exist`);
    return { problems, checked: 0 };
  }
  if (
    !Number.isInteger(entry.through) ||
    entry.through < 0 ||
    entry.sha256 === null ||
    typeof entry.sha256 !== 'object' ||
    Array.isArray(entry.sha256)
  ) {
    problems.push(`${label}: "through" must be a non-negative integer and "sha256" an object`);
    return { problems, checked: 0 };
  }

  const files = listMigrationFiles(dir);
  const listed = entry.sha256;
  let checked = 0;
  for (const [file, expected] of Object.entries(listed)) {
    const match = MIGRATION_FILE_PATTERN.exec(file);
    if (match === null) {
      problems.push(`${label}: "${file}" does not match NNNN_name.sql`);
      continue;
    }
    if (Number(match[1]) > entry.through) {
      problems.push(`${label}: "${file}" is above the frozen version ${entry.through}`);
      continue;
    }
    const absolute = path.join(dir, file);
    if (!existsSync(absolute)) {
      problems.push(`${label}: frozen file "${relativeDir}/${file}" is missing`);
      continue;
    }
    const actual = sha256(readFileSync(absolute));
    if (actual !== expected) {
      problems.push(
        `${label}: "${relativeDir}/${file}" hash ${actual} does not match frozen ${String(expected)}`,
      );
    }
    checked += 1;
  }

  for (const { file, version } of files) {
    if (version <= entry.through && !Object.hasOwn(listed, file)) {
      problems.push(
        `${label}: "${relativeDir}/${file}" is not listed in the frozen manifest (version <= ${entry.through})`,
      );
    }
  }
  const newest = files.length === 0 ? 0 : files[files.length - 1].version;
  if (entry.through > newest) {
    problems.push(
      `${label}: through ${entry.through} but the newest file in ${relativeDir} is ${newest}`,
    );
  }
  return { problems, checked };
}

/** Verifies every listed hash and the frozen range of every section. */
export function verifyManifest(manifest, { repoRoot }) {
  const problems = [];
  let checked = 0;
  const sections = [];
  for (const [area, dialects] of Object.entries(manifest)) {
    if (dialects === null || typeof dialects !== 'object' || Array.isArray(dialects)) {
      problems.push(`${area}: expected an object of dialects`);
      continue;
    }
    for (const [dialect, section] of Object.entries(dialects)) {
      if (section === null || typeof section !== 'object' || Array.isArray(section)) {
        problems.push(`${area}.${dialect}: expected an object`);
        continue;
      }
      const entries =
        typeof section.through === 'number' ? [[undefined, section]] : Object.entries(section);
      for (const [store, entry] of entries) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          problems.push(`${area}.${dialect}.${store}: expected an object`);
          continue;
        }
        const result = verifyEntry(manifest, entry, { area, dialect, store, repoRoot });
        problems.push(...result.problems);
        checked += result.checked;
        sections.push(`${area}.${dialect}${store === undefined ? '' : `.${store}`}`);
      }
    }
  }
  return { problems, checked, sections };
}

/** Rebuilds the public core SQLite sections; other keys are preserved. */
export function buildPublicManifest(repoRoot, previous = {}) {
  const manifest = JSON.parse(JSON.stringify(previous));
  if (manifest.core === null || typeof manifest.core !== 'object' || Array.isArray(manifest.core)) {
    manifest.core = {};
  }
  if (
    manifest.core.sqlite === null ||
    typeof manifest.core.sqlite !== 'object' ||
    Array.isArray(manifest.core.sqlite)
  ) {
    manifest.core.sqlite = {};
  }
  // A dialect-level entry (`through`/`sha256` at the section level) cannot
  // coexist with the per-store objects written below.
  for (const key of ['through', 'sha256', 'dir']) delete manifest.core.sqlite[key];
  const missing = [];
  for (const store of PUBLIC_FROZEN_STORES) {
    const relativeDir = defaultDirFor('core', 'sqlite', store);
    const dir = path.join(repoRoot, relativeDir);
    if (!existsSync(dir)) {
      // Never rewrite `through` to 0 because a checkout is sparse/broken; that
      // would throw away the frozen history of the store.
      missing.push(relativeDir);
      continue;
    }
    const files = listMigrationFiles(dir);
    const hashes = {};
    for (const { file } of files) {
      hashes[file] = sha256(readFileSync(path.join(dir, file)));
    }
    manifest.core.sqlite[store] = {
      through: files.length === 0 ? 0 : files[files.length - 1].version,
      sha256: hashes,
    };
  }
  if (missing.length > 0) {
    throw new Error(
      `cannot build the public manifest: migration directory ${missing.join(', ')} does not exist`,
    );
  }
  return manifest;
}

/** Writes a manifest deterministically (sorted keys, two-space indent). */
export function writeManifest(file, manifest) {
  writeFileSync(file, `${JSON.stringify(sortKeys(manifest), null, 2)}\n`);
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])]),
  );
}
