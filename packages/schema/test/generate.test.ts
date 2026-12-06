import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createMigrationSql } from '@kepcup/schema';
import { inspectSqlite } from '../scripts/lib/parity.js';
import { runSqliteMigrations } from '../scripts/lib/parity-run.mjs';
import {
  applyPlan,
  GENERATED_MARK,
  isGeneratedContent,
  planGeneration,
} from '../scripts/lib/generate.mjs';
import {
  buildPublicManifest,
  readManifest,
  sha256,
  writeManifest,
} from '../scripts/lib/frozen.mjs';
import { STORE_TARGETS, targetAvailable } from '../scripts/lib/targets.mjs';

const requireFromCore = createRequire(new URL('../../core/package.json', import.meta.url));
const Database = requireFromCore('better-sqlite3-multiple-ciphers') as new (file: string) => {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  pragma(sql: string, options?: { simple?: boolean }): unknown;
};

/**
 * Generator safety tests. Every case builds a throwaway repository under
 * `os.tmpdir()`; the real `migrations-src/**` and history directories are
 * never touched (no real 0091 file is produced).
 */

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OPERATIONS = `[
  {
    kind: 'createTable',
    table: {
      name: 'widgets',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'name', type: 'text', notNull: true },
      ],
    },
  },
  {
    kind: 'addColumn',
    table: 'widgets',
    column: { name: 'score', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
  },
  { kind: 'createIndex', table: 'widgets', index: { name: 'widgets_name', columns: ['name'] } },
  { kind: 'raw', dialect: 'both', sql: 'CREATE TABLE raw_extra (id TEXT);' },
]`;

function specSource({
  name,
  store,
  sqlite,
  postgres,
  requiresForeignKeysOff = false,
  operations = OPERATIONS,
}) {
  return `import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: ${JSON.stringify(name)},
  store: ${JSON.stringify(store)},
  versions: { sqlite: ${sqlite}, postgres: ${postgres} },
  requiresForeignKeysOff: ${requiresForeignKeysOff},
  operations: ${operations},
};
`;
}

function createRepo({ withPostgres = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'kepcup-schema-generate-'));
  temporaryDirs.push(root);
  for (const store of ['main', 'runs', 'memory']) {
    mkdirSync(path.join(root, 'migrations-src/core', store), { recursive: true });
    mkdirSync(path.join(root, 'packages/core/migrations', store), { recursive: true });
    writeFileSync(
      path.join(root, 'packages/core/migrations', store, '0001_init.sql'),
      `-- 0001 baseline (${store})\nCREATE TABLE legacy_${store}(id TEXT PRIMARY KEY);\n`,
    );
  }
  if (withPostgres) {
    for (const store of ['main', 'runs', 'memory']) {
      mkdirSync(path.join(root, 'apps/team-server/postgres-adapter/migrations', store), {
        recursive: true,
      });
      writeFileSync(
        path.join(root, 'apps/team-server/postgres-adapter/migrations', store, '0001_init.sql'),
        `create table legacy_${store} (id text primary key);\n`,
      );
    }
    writeFileSync(
      path.join(root, 'apps/team-server/postgres-adapter/package.json'),
      '{"name":"fake-postgres-adapter","private":true}\n',
    );
  }
  const manifestPath = path.join(root, 'packages/core/schema/frozen-migrations.json');
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  writeManifest(manifestPath, buildPublicManifest(root));
  return { root, manifestPath };
}

function writeSpec(root, store, version, name, source) {
  const dir = path.join(root, 'migrations-src/core', store);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${String(version).padStart(4, '0')}_${name}.ts`);
  writeFileSync(file, source);
  return file;
}

function plan(root, manifestPath, check = false) {
  return planGeneration({
    repoRoot: root,
    manifestPath,
    check,
    renderMigration: createMigrationSql,
  });
}

function planWith(root, manifestPaths, check = false) {
  return planGeneration({
    repoRoot: root,
    manifestPaths,
    check,
    renderMigration: createMigrationSql,
  });
}

describe('schema:generate', () => {
  it('generates SQLite and PostgreSQL files with header, source and version', async () => {
    const { root, manifestPath } = createRepo();
    writeSpec(
      root,
      'main',
      2,
      'add_widgets',
      specSource({ name: 'add_widgets', store: 'main', sqlite: 2, postgres: 2 }),
    );

    const result = await plan(root, manifestPath);
    expect(result.errors).toEqual([]);
    expect(result.writes).toHaveLength(2);
    const applied = applyPlan(result);
    expect(applied.written).toEqual([
      'packages/core/migrations/main/0002_add_widgets.sql',
      'apps/team-server/postgres-adapter/migrations/main/0002_add_widgets.sql',
    ]);

    const sqlite = readFileSync(
      path.join(root, 'packages/core/migrations/main/0002_add_widgets.sql'),
      'utf8',
    );
    expect(sqlite.split('\n')[0]).toBe(
      `-- ${GENERATED_MARK}; source: migrations-src/core/main/0002_add_widgets.ts`,
    );
    expect(sqlite).toContain('-- createTable: widgets');
    expect(sqlite).toContain('CREATE TABLE "widgets"');
    expect(sqlite).toContain(
      'ALTER TABLE "widgets" ADD COLUMN "score" INTEGER NOT NULL DEFAULT 0;',
    );
    expect(sqlite).toContain('CREATE INDEX "widgets_name" ON "widgets" ("name");');
    expect(sqlite.endsWith('\n')).toBe(true);

    const postgres = readFileSync(
      path.join(root, 'apps/team-server/postgres-adapter/migrations/main/0002_add_widgets.sql'),
      'utf8',
    );
    expect(postgres.split('\n')[0]).toContain(GENERATED_MARK);
    expect(postgres).toContain('CREATE TABLE "widgets"');

    const check = await plan(root, manifestPath, true);
    expect(check.ok).toBe(true);
    expect(check.problems).toEqual([]);
  });

  it('generates two consecutive new specs in one run', async () => {
    const { root, manifestPath } = createRepo();
    writeSpec(
      root,
      'main',
      2,
      'first_new',
      specSource({ name: 'first_new', store: 'main', sqlite: 2, postgres: 2 }),
    );
    writeSpec(
      root,
      'main',
      3,
      'second_new',
      specSource({ name: 'second_new', store: 'main', sqlite: 3, postgres: 3 }),
    );

    const result = await plan(root, manifestPath);
    expect(result.errors).toEqual([]);
    expect(result.writes.map((write) => write.relativePath)).toEqual([
      'packages/core/migrations/main/0002_first_new.sql',
      'packages/core/migrations/main/0003_second_new.sql',
      'apps/team-server/postgres-adapter/migrations/main/0002_first_new.sql',
      'apps/team-server/postgres-adapter/migrations/main/0003_second_new.sql',
    ]);
    applyPlan(result);
    const check = await plan(root, manifestPath, true);
    expect(check.ok).toBe(true);
    expect(check.problems).toEqual([]);
  });

  it('rejects a file name whose version differs from versions.sqlite', async () => {
    const { root, manifestPath } = createRepo();
    writeSpec(
      root,
      'main',
      2,
      'wrong_version',
      specSource({ name: 'wrong_version', store: 'main', sqlite: 3, postgres: 3 }),
    );
    const result = await plan(root, manifestPath);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain(
      'file name version 0002 must equal versions.sqlite 3',
    );
    expect(result.writes).toEqual([]);
  });

  it('generates a legal header-only file when the dialect emits no SQL', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    writeSpec(
      root,
      'main',
      2,
      'pg_only',
      specSource({
        name: 'pg_only',
        store: 'main',
        sqlite: 2,
        postgres: 2,
        operations:
          "[{ kind: 'raw', dialect: 'postgres', sql: 'CREATE TABLE pg_only (id TEXT);' }]",
      }),
    );
    const result = await plan(root, manifestPath);
    expect(result.errors).toEqual([]);
    applyPlan(result);
    const content = readFileSync(
      path.join(root, 'packages/core/migrations/main/0002_pg_only.sql'),
      'utf8',
    );
    expect(content.split('\n')[0]).toContain(`${GENERATED_MARK}; source:`);
    expect(content.split('\n')[1]).toBe('-- 请勿手改：pnpm schema:generate');
    expect(content.endsWith('\n')).toBe(true);

    const db = new Database(path.join(root, 'applied-empty.db'));
    try {
      const applied = runSqliteMigrations(db, path.join(root, 'packages/core/migrations/main'));
      expect(applied).toEqual([1, 2]);
      expect(db.pragma('user_version', { simple: true })).toBe(2);
    } finally {
      db.close();
    }
  });

  it('verifies multiple manifests and applies a private frozen section', async () => {
    const { root, manifestPath } = createRepo();
    const pgDir = path.join(root, 'apps/team-server/postgres-adapter/migrations/main');
    const existing = path.join(pgDir, '0002_add_widgets.sql');
    writeFileSync(
      existing,
      `-- ${GENERATED_MARK}; source: migrations-src/core/main/0002_add_widgets.ts\n` +
        '-- 请勿手改：pnpm schema:generate\n\nCREATE TABLE legacy_widgets (id TEXT);\n',
    );
    const privateManifest = path.join(root, 'apps/team-server/schema/frozen-migrations.json');
    mkdirSync(path.dirname(privateManifest), { recursive: true });
    writeManifest(privateManifest, {
      core: {
        postgres: {
          main: {
            through: 2,
            sha256: {
              '0001_init.sql': sha256(readFileSync(path.join(pgDir, '0001_init.sql'))),
              '0002_add_widgets.sql': sha256(readFileSync(existing)),
            },
          },
        },
      },
    });
    writeSpec(
      root,
      'main',
      2,
      'add_widgets',
      specSource({ name: 'add_widgets', store: 'main', sqlite: 2, postgres: 2 }),
    );

    const result = await planWith(root, [manifestPath, privateManifest]);
    expect(result.errors.join('\n')).toContain('postgres version 2 is frozen (through 2)');
    // The public manifest still lets the SQLite side through; only PG is frozen.
    expect(result.writes.map((write) => write.dialect)).toEqual(['sqlite']);
  });

  it('reports conflicting entries between two manifests', async () => {
    const { root, manifestPath } = createRepo();
    const privateManifest = path.join(root, 'private-frozen.json');
    const publicManifest = readManifest(manifestPath);
    writeManifest(privateManifest, {
      core: {
        sqlite: {
          main: {
            ...publicManifest.core.sqlite.main,
            dir: 'packages/core/migrations/main',
          },
        },
      },
    });
    const result = await planWith(root, [manifestPath, privateManifest]);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('conflicting frozen entries');
  });

  it('frozen CLI verifies several manifests and refuses --update with more than one', () => {
    const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
    const script = path.join(repoRoot, 'packages/schema/scripts/frozen.mjs');
    const publicManifest = path.join(repoRoot, 'packages/core/schema/frozen-migrations.json');
    const copyDir = mkdtempSync(path.join(tmpdir(), 'kepcup-frozen-copy-'));
    temporaryDirs.push(copyDir);
    const copy = path.join(copyDir, 'frozen-copy.json');
    writeFileSync(copy, readFileSync(publicManifest, 'utf8'));

    const comma = spawnSync(process.execPath, [script, '--manifest', `${publicManifest},${copy}`], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const publicSections = readManifest(publicManifest).core.sqlite;
    const hashCount = Object.values(publicSections).reduce(
      (count, entry) => count + Object.keys(entry.sha256).length,
      0,
    );
    expect(comma.status).toBe(0);
    expect(comma.stdout).toContain(`${hashCount * 2} hash(es) checked`);

    const repeated = spawnSync(
      process.execPath,
      [script, '--manifest', publicManifest, '--manifest', copy, '--update'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(repeated.status).toBe(2);
    expect(repeated.stderr).toContain('exactly one manifest');
  });

  it('puts the FK-off directive first and the header second', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    writeSpec(
      root,
      'main',
      2,
      'rebuild_widgets',
      specSource({
        name: 'rebuild_widgets',
        store: 'main',
        sqlite: 2,
        postgres: 2,
        requiresForeignKeysOff: true,
      }),
    );
    const result = await plan(root, manifestPath);
    expect(result.errors).toEqual([]);
    applyPlan(result);
    const content = readFileSync(
      path.join(root, 'packages/core/migrations/main/0002_rebuild_widgets.sql'),
      'utf8',
    );
    expect(content.split('\n')[0]).toBe('-- kepcup:foreign-keys=off');
    expect(content.split('\n')[1]).toContain(GENERATED_MARK);
  });

  it('--check fails on content drift with a diff summary and writes nothing', async () => {
    const { root, manifestPath } = createRepo();
    writeSpec(
      root,
      'main',
      2,
      'add_widgets',
      specSource({ name: 'add_widgets', store: 'main', sqlite: 2, postgres: 2 }),
    );
    expect((await plan(root, manifestPath)).errors).toEqual([]);

    const checkBefore = await plan(root, manifestPath, true);
    expect(checkBefore.ok).toBe(false);
    expect(checkBefore.problems.join('\n')).toContain('generated file is missing');
    expect(existsSync(path.join(root, 'packages/core/migrations/main/0002_add_widgets.sql'))).toBe(
      false,
    );
    expect(checkBefore.writes).toHaveLength(2);

    applyPlan(await plan(root, manifestPath));
    const file = path.join(root, 'packages/core/migrations/main/0002_add_widgets.sql');
    writeFileSync(file, `${readFileSync(file, 'utf8')}-- manual edit\n`);
    const drifted = await plan(root, manifestPath, true);
    expect(drifted.ok).toBe(false);
    expect(drifted.problems.join('\n')).toContain(
      '--- packages/core/migrations/main/0002_add_widgets.sql (on disk)',
    );
    expect(drifted.problems.join('\n')).toContain(
      '+++ packages/core/migrations/main/0002_add_widgets.sql (generated)',
    );
  });

  it('refuses to overwrite an existing file without the @generated header', async () => {
    const { root, manifestPath } = createRepo();
    writeFileSync(
      path.join(root, 'packages/core/migrations/main/0002_add_widgets.sql'),
      '-- hand-written migration\nSELECT 1;\n',
    );
    writeSpec(
      root,
      'main',
      2,
      'add_widgets',
      specSource({ name: 'add_widgets', store: 'main', sqlite: 2, postgres: 2 }),
    );
    const result = await plan(root, manifestPath);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('no @generated header');
    const applied = applyPlan(result);
    expect(applied.written).toEqual([]);
    expect(
      readFileSync(path.join(root, 'packages/core/migrations/main/0002_add_widgets.sql'), 'utf8'),
    ).toBe('-- hand-written migration\nSELECT 1;\n');
  });

  it('rejects a version conflict between two specs', async () => {
    const { root, manifestPath } = createRepo();
    writeSpec(
      root,
      'main',
      2,
      'first',
      specSource({ name: 'first', store: 'main', sqlite: 2, postgres: 2 }),
    );
    writeSpec(
      root,
      'main',
      2,
      'second',
      specSource({ name: 'second', store: 'main', sqlite: 2, postgres: 2 }),
    );
    const result = await plan(root, manifestPath);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('version 2 is used by both');
  });

  it('rejects version gaps and versions below the next version', async () => {
    const { root, manifestPath } = createRepo();
    writeSpec(
      root,
      'main',
      4,
      'skip_ahead',
      specSource({ name: 'skip_ahead', store: 'main', sqlite: 4, postgres: 4 }),
    );
    const ahead = await plan(root, manifestPath);
    expect(ahead.ok).toBe(false);
    expect(ahead.errors.join('\n')).toContain('version 4 skips ahead');

    const { root: root2, manifestPath: manifestPath2 } = createRepo();
    writeSpec(
      root2,
      'main',
      1,
      'stale',
      specSource({ name: 'stale', store: 'main', sqlite: 1, postgres: 1 }),
    );
    const stale = await plan(root2, manifestPath2);
    expect(stale.ok).toBe(false);
    expect(stale.errors.join('\n')).toContain(
      'version 1 already exists as packages/core/migrations/main/0001_init.sql',
    );

    // A gap in the (non-generated) history: version 2 is below the next
    // version 4 and there is no 0002 file to regenerate.
    const { root: root3, manifestPath: manifestPath3 } = createRepo();
    writeFileSync(
      path.join(root3, 'packages/core/migrations/main/0003_gap.sql'),
      '-- historical gap\nSELECT 1;\n',
    );
    writeSpec(
      root3,
      'main',
      2,
      'below',
      specSource({ name: 'below', store: 'main', sqlite: 2, postgres: 2 }),
    );
    const below = await plan(root3, manifestPath3);
    expect(below.ok).toBe(false);
    expect(below.errors.join('\n')).toContain('version 2 is below the next version 4');
  });

  it('detects generated files without a matching spec as orphans', async () => {
    const { root, manifestPath } = createRepo();
    writeFileSync(
      path.join(root, 'packages/core/migrations/main/0007_gone.sql'),
      `-- ${GENERATED_MARK}; source: migrations-src/core/main/0007_gone.ts\n-- 请勿手改：pnpm schema:generate\n\nSELECT 1;\n`,
    );
    // Prose that merely mentions the marker is not a generated header.
    writeFileSync(
      path.join(root, 'packages/core/migrations/main/0008_prose.sql'),
      '-- note: files with the @generated by @kepcup/schema marker are generated\nSELECT 1;\n',
    );
    const result = await plan(root, manifestPath, true);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain(
      'packages/core/migrations/main/0007_gone.sql: generated file has no matching spec (orphan)',
    );
    expect(result.problems.join('\n')).not.toContain('0008_prose.sql');
    expect(isGeneratedContent('-- prose @generated by @kepcup/schema\nSELECT 1;')).toBe(false);
  });

  it('skips the PostgreSQL target when the closed-source checkout is absent', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    // A generated-looking file below an unmounted target is out of scope: the
    // orphan scan only reads configured *and mounted* directories.
    const strayDir = path.join(root, 'apps/team-server/postgres-adapter/migrations/main');
    mkdirSync(strayDir, { recursive: true });
    writeFileSync(
      path.join(strayDir, '0009_stray.sql'),
      `-- ${GENERATED_MARK}; source: migrations-src/core/main/0009_stray.ts\n-- 请勿手改：pnpm schema:generate\n\nSELECT 1;\n`,
    );
    writeSpec(
      root,
      'main',
      2,
      'add_widgets',
      specSource({ name: 'add_widgets', store: 'main', sqlite: 2, postgres: 2 }),
    );
    const result = await plan(root, manifestPath);
    expect(result.errors).toEqual([]);
    expect(result.writes.map((write) => write.dialect)).toEqual(['sqlite']);
    expect(result.skipped.join('\n')).toContain('postgres target is not mounted');

    applyPlan(result);
    const check = await plan(root, manifestPath, true);
    expect(check.ok).toBe(true);
    expect(check.problems.join('\n')).not.toContain('0009_stray.sql');
  });

  it('checks frozen hashes and refuses to regenerate frozen versions', async () => {
    const { root, manifestPath } = createRepo();
    writeFileSync(
      path.join(root, 'packages/core/migrations/main/0001_init.sql'),
      `-- ${GENERATED_MARK}; source: migrations-src/core/main/0001_init.ts\n-- 请勿手改：pnpm schema:generate\n\nSELECT 1;\n`,
    );
    writeManifest(manifestPath, buildPublicManifest(root));
    writeSpec(
      root,
      'main',
      1,
      'init',
      specSource({ name: 'init', store: 'main', sqlite: 1, postgres: 1 }),
    );
    const result = await plan(root, manifestPath);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('sqlite version 1 is frozen (through 1)');
  });

  it('passes --check after a generated file becomes frozen', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    writeSpec(
      root,
      'main',
      2,
      'add_widgets',
      specSource({ name: 'add_widgets', store: 'main', sqlite: 2, postgres: 2 }),
    );
    applyPlan(await plan(root, manifestPath));
    writeManifest(manifestPath, buildPublicManifest(root));

    const check = await plan(root, manifestPath, true);
    expect(check.errors).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.problems).toEqual([]);

    const again = await plan(root, manifestPath);
    expect(again.errors).toEqual([]);
    const applied = applyPlan(again);
    expect(applied.written).toEqual([]);
    expect(applied.unchanged).toContain('packages/core/migrations/main/0002_add_widgets.sql');
  });

  it('reports a frozen hash mismatch before any write', async () => {
    const { root, manifestPath } = createRepo();
    writeFileSync(
      path.join(root, 'packages/core/migrations/main/0001_init.sql'),
      '-- edited history\nSELECT 1;\n',
    );
    const result = await plan(root, manifestPath, true);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('frozen:');
    expect(result.errors.join('\n')).toContain('does not match frozen');
  });

  it('rejects an out-of-range through and a manifest dir escaping the repo', async () => {
    const { root, manifestPath } = createRepo();
    const manifest = readManifest(manifestPath);
    manifest.core.sqlite.main.through = 99;
    writeManifest(manifestPath, manifest);
    const through = await plan(root, manifestPath);
    expect(through.errors.join('\n')).toContain('through 99 but the newest file');

    manifest.core.sqlite.main.through = 1;
    manifest.core.sqlite.main.dir = '../outside';
    writeManifest(manifestPath, manifest);
    const escaped = await plan(root, manifestPath);
    expect(escaped.errors.join('\n')).toContain('escapes the repository root');

    manifest.core.sqlite.main.dir = '/etc';
    writeManifest(manifestPath, manifest);
    const absolute = await plan(root, manifestPath);
    expect(absolute.errors.join('\n')).toContain('escapes the repository root');
  });

  it('rejects unlisted historical files and missing frozen files', async () => {
    const { root, manifestPath } = createRepo();
    writeFileSync(
      path.join(root, 'packages/core/migrations/main/0002_unlisted.sql'),
      '-- hand-written history\nSELECT 1;\n',
    );
    const manifest = readManifest(manifestPath);
    manifest.core.sqlite.main.through = 2;
    writeManifest(manifestPath, manifest);
    const unlisted = await plan(root, manifestPath);
    expect(unlisted.errors.join('\n')).toContain('is not listed in the frozen manifest');

    rmSync(path.join(root, 'packages/core/migrations/main/0001_init.sql'));
    const missing = await plan(root, manifestPath);
    expect(missing.errors.join('\n')).toContain('frozen file');
    expect(missing.errors.join('\n')).toContain('is missing');
  });

  it('accepts empty store directories and preserves other manifest sections', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    for (const store of ['main', 'runs', 'memory']) {
      rmSync(path.join(root, 'packages/core/migrations', store, '0001_init.sql'));
    }
    const previous = {
      core: { postgres: { main: { through: 0, sha256: {} } } },
      team: { sqlite: { members: { through: 3, sha256: {}, dir: 'team/migrations' } } },
    };
    const preserved = buildPublicManifest(root, previous);
    expect(preserved.core.postgres).toEqual(previous.core.postgres);
    expect(preserved.team).toEqual(previous.team);

    writeManifest(manifestPath, buildPublicManifest(root));
    const written = readManifest(manifestPath);
    expect(written.core.sqlite.main).toEqual({ through: 0, sha256: {} });
    expect(written.core.sqlite.runs).toEqual({ through: 0, sha256: {} });
    expect(written.core.sqlite.memory).toEqual({ through: 0, sha256: {} });
    const result = await plan(root, manifestPath, true);
    expect(result.ok).toBe(true);
    expect(result.frozen.checked).toBe(0);

    rmSync(path.join(root, 'packages/core/migrations/memory'), { recursive: true });
    expect(() => buildPublicManifest(root)).toThrow(/does not exist/);
  });

  it('gates a PostgreSQL target on the closed-source adapter package', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-targets-'));
    temporaryDirs.push(root);
    expect(targetAvailable(root, STORE_TARGETS.core.main, 'postgres')).toBe(false);
    mkdirSync(path.join(root, 'apps/team-server/postgres-adapter'), { recursive: true });
    writeFileSync(path.join(root, 'apps/team-server/postgres-adapter/package.json'), '{}\n');
    expect(targetAvailable(root, STORE_TARGETS.core.main, 'postgres')).toBe(true);
  });

  it('scans several --src roots and writes the closed-source team area', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    mkdirSync(path.join(root, 'apps/team-server/server'), { recursive: true });
    writeFileSync(path.join(root, 'apps/team-server/server/package.json'), '{}\n');
    for (const dir of ['team', 'team-pg']) {
      mkdirSync(path.join(root, 'apps/team-server/server/migrations', dir), { recursive: true });
    }
    const specRoot = path.join(root, 'team-specs');
    mkdirSync(path.join(specRoot, 'team/team'), { recursive: true });
    writeFileSync(
      path.join(specRoot, 'team/team/0001_team_init.ts'),
      specSource({ name: 'team_init', store: 'team', sqlite: 1, postgres: 1 }),
    );
    // A second root proves multi-root scanning: version planning and the write
    // guard advance across roots, and repeating the first root de-duplicates.
    const secondRoot = path.join(root, 'team-specs-next');
    mkdirSync(path.join(secondRoot, 'team/team'), { recursive: true });
    writeFileSync(
      path.join(secondRoot, 'team/team/0002_team_more.ts'),
      specSource({ name: 'team_more', store: 'team', sqlite: 2, postgres: 2 }),
    );

    expect(targetAvailable(root, STORE_TARGETS.team.team, 'sqlite')).toBe(true);
    const srcDirs = [specRoot, secondRoot, specRoot];
    const result = await planGeneration({
      repoRoot: root,
      srcDirs,
      areas: ['team'],
      manifestPath,
      renderMigration: createMigrationSql,
    });
    expect(result.errors).toEqual([]);
    expect(result.writes).toHaveLength(4);
    applyPlan(result);

    const sqliteDir = path.join(root, 'apps/team-server/server/migrations/team');
    const postgresDir = path.join(root, 'apps/team-server/server/migrations/team-pg');
    const sqliteFiles = readdirSync(sqliteDir).sort();
    expect(sqliteFiles).toEqual(['0001_team_init.sql', '0002_team_more.sql']);
    expect(readdirSync(postgresDir).sort()).toEqual(sqliteFiles);
    const generated = readFileSync(path.join(sqliteDir, '0001_team_init.sql'), 'utf8');
    expect(generated).toContain('source: team-specs/team/team/0001_team_init.ts');
    expect(generated).toContain('CREATE TABLE "widgets"');
    const second = readFileSync(path.join(sqliteDir, '0002_team_more.sql'), 'utf8');
    expect(second).toContain('source: team-specs-next/team/team/0002_team_more.ts');

    // A team-only plan never treats the public generated files as orphans, and
    // a repeated root is de-duplicated (it would otherwise double the writes).
    const checked = await planGeneration({
      repoRoot: root,
      srcDirs,
      areas: ['team'],
      manifestPath,
      check: true,
      renderMigration: createMigrationSql,
    });
    expect(checked.ok).toBe(true);
    expect(checked.problems).toEqual([]);
    expect(checked.orphans).toEqual([]);
    expect(checked.writes).toHaveLength(4);

    // A plain public plan (default spec root, no areas) must not report the
    // team-generated files as orphans of the core area.
    const publicCheck = await planGeneration({
      repoRoot: root,
      manifestPath,
      check: true,
      renderMigration: createMigrationSql,
    });
    expect(publicCheck.ok).toBe(true);
    expect(publicCheck.orphans).toEqual([]);
  });

  it('keeps the team target unmounted without the closed-source server package', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    const specRoot = path.join(root, 'team-specs');
    mkdirSync(path.join(specRoot, 'team/team'), { recursive: true });
    writeFileSync(
      path.join(specRoot, 'team/team/0001_team_init.ts'),
      specSource({ name: 'team_init', store: 'team', sqlite: 1, postgres: 1 }),
    );
    expect(targetAvailable(root, STORE_TARGETS.team.team, 'sqlite')).toBe(false);
    const result = await planGeneration({
      repoRoot: root,
      srcDirs: [specRoot],
      areas: ['team'],
      manifestPath,
      renderMigration: createMigrationSql,
    });
    expect(result.writes).toEqual([]);
    expect(result.skipped.join('\n')).toContain('sqlite target is not mounted');
    expect(result.errors).toEqual([]);
  });

  it('applies the generated SQLite SQL to a real database', async () => {
    const { root, manifestPath } = createRepo({ withPostgres: false });
    writeSpec(
      root,
      'main',
      2,
      'add_widgets',
      specSource({ name: 'add_widgets', store: 'main', sqlite: 2, postgres: 2 }),
    );
    applyPlan(await plan(root, manifestPath));
    const sql = readFileSync(
      path.join(root, 'packages/core/migrations/main/0002_add_widgets.sql'),
      'utf8',
    );
    const dbFile = path.join(root, 'applied.db');
    const db = new Database(dbFile);
    try {
      db.exec(sql);
      const snapshot = inspectSqlite(db);
      const widgets = snapshot.tables.get('widgets');
      expect(widgets).toBeDefined();
      expect(widgets!.columns.map((column) => column.name)).toEqual(['id', 'name', 'score']);
      expect(widgets!.columns.find((column) => column.name === 'score')).toMatchObject({
        type: 'INTEGER',
        notNull: true,
        default: '0',
      });
      expect(snapshot.tables.has('raw_extra')).toBe(true);
      expect(snapshot.indexes.get('widgets_name')).toMatchObject({
        table: 'widgets',
        fields: ['name'],
      });
    } finally {
      db.close();
    }
  });

  it('passes --check with no specs when the frozen manifest is consistent', async () => {
    const { root, manifestPath } = createRepo();
    const result = await plan(root, manifestPath, true);
    expect(result.ok).toBe(true);
    expect(result.writes).toEqual([]);
    expect(result.frozen.checked).toBe(3);
  });
});
