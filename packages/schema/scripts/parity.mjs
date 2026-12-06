#!/usr/bin/env node
/**
 * `pnpm schema:parity [--store <name>]... [--require-pg] [--manifest <path>]...`
 *
 * Replays the frozen migrations into throwaway databases and compares the
 * result with the single logical model (`packages/core/schema/model.ts`):
 *
 * - SQLite: `main` / `runs` / `memory` / `wiki` (the last from `WIKI_FTS_DDL`).
 * - PostgreSQL (`main` / `runs` / `memory`): only when the closed-source
 *   `apps/team-server/postgres-adapter` checkout is mounted and the database
 *   is reachable; the model DDL is replayed into a second schema so both
 *   sides are introspected by PostgreSQL itself (it rewrites CHECK/default
 *   expressions).
 *
 * Default behavior: an unreachable PostgreSQL database prints `SKIP` and
 * exits 0 (public CI). `--require-pg` turns that into a failure.
 *
 * Exit codes: 0 all compared stores match (or PostgreSQL was skipped), 1 any
 * difference / required PostgreSQL unavailable, 2 usage or unexpected error.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadManifests, verifyManifests } from './lib/frozen.mjs';
import { inspectPostgres } from './lib/parity.ts';
import {
  applyPostgresMigrations,
  applyPostgresModel,
  checkSqliteStore,
  checkWikiStore,
  comparePostgresSnapshots,
} from './lib/parity-run.mjs';
import { storeTarget, targetAvailable, targetDir, teamMounted } from './lib/targets.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const SQLITE_STORES = ['main', 'runs', 'memory', 'wiki'];
const POSTGRES_STORES = ['main', 'runs', 'memory'];
const DEFAULT_PG_DSN = 'postgres://kepcup:kepcup@127.0.0.1:55432/kepcup_test';

function usage() {
  return [
    'usage: node packages/schema/scripts/parity.mjs [--store <name>]... [--team]',
    '                                                  [--require-pg]',
    '                                                  [--manifest <path>]...',
    '',
    '  --store <name>     main | runs | memory | wiki (repeatable; default: all)',
    '  --team             also compare the closed-source team schema',
    '                     (apps/team-server/schema/model.ts). A public',
    '                     checkout prints a SKIP line and exits 0.',
    '  --require-pg       fail instead of SKIP when PostgreSQL is unavailable',
    '  --manifest <path>  additionally verify a frozen manifest, repeatable or',
    '                     comma-separated (private repo)',
    '  --help             show this help',
  ].join('\n');
}

function addManifests(options, value) {
  for (const item of value.split(',')) {
    if (item.trim().length === 0) throw new Error('--manifest needs a path');
    options.manifestPaths.push(path.resolve(repoRoot, item.trim()));
  }
}

function parseArgs(argv) {
  const options = { stores: [], team: false, requirePg: false, manifestPaths: [], help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--store') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--store needs a name');
      if (!SQLITE_STORES.includes(value)) {
        throw new Error(`unknown store "${value}" (expected ${SQLITE_STORES.join(', ')})`);
      }
      options.stores.push(value);
      i += 1;
    } else if (arg === '--team') options.team = true;
    else if (arg === '--require-pg') options.requirePg = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--manifest') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--manifest needs a path');
      addManifests(options, value);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function formatCounts(counts) {
  const parts = [`${counts.tables} tables`, `${counts.indexes} indexes`];
  if (counts.triggers > 0)
    parts.push(`${counts.triggers} trigger${counts.triggers === 1 ? '' : 's'}`);
  if (counts.fts > 0) parts.push(`${counts.fts} FTS`);
  return parts.join(', ');
}

/** Connection string for logs, with any password removed. */
function redactDsn(dsn) {
  try {
    const url = new URL(dsn);
    if (url.password.length > 0) url.password = '***';
    return url.toString();
  } catch {
    return '<configured KEPCUP_TEST_PG_DSN>';
  }
}

function reportLine(label, report) {
  return `${label}: ${formatCounts(report.baseline)} — OK`;
}

function printProblems(label, problems) {
  for (const problem of problems) process.stderr.write(`  ${problem}\n`);
  process.stderr.write(`${label}: ${problems.length} schema difference(s)\n`);
}

async function loadCore() {
  const modelFile = path.join(repoRoot, 'packages/core/schema/model.ts');
  const wikiFile = path.join(repoRoot, 'packages/core/src/data/sqlite-schema.ts');
  const model = await import(pathToFileURL(modelFile).href);
  const wiki = await import(pathToFileURL(wikiFile).href);
  return { CORE_SCHEMA: model.CORE_SCHEMA, WIKI_FTS_DDL: wiki.WIKI_FTS_DDL };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usage()}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const stores = options.stores.length === 0 ? SQLITE_STORES : [...new Set(options.stores)];
  let failed = false;

  if (options.manifestPaths.length > 0) {
    try {
      const manifests = loadManifests(options.manifestPaths);
      const result = verifyManifests(manifests, { repoRoot });
      if (result.problems.length > 0) {
        for (const problem of result.problems) process.stderr.write(`${problem}\n`);
        process.stderr.write(
          `manifest ${options.manifestPaths.join(', ')}: ${result.problems.length} problem(s)\n`,
        );
        failed = true;
      } else {
        process.stdout.write(
          `manifest ${options.manifestPaths.join(', ')}: ${result.checked} frozen hash(es) OK\n`,
        );
      }
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }

  let core;
  try {
    core = await loadCore();
  } catch (error) {
    process.stderr.write(
      `cannot load the core model (Node type stripping needs Node >= 22.18): ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }

  let team = null;
  if (options.team) {
    if (!teamMounted(repoRoot)) {
      process.stdout.write(
        'SKIP team: closed-source apps/team-server is not mounted (nothing to compare)\n',
      );
    } else {
      try {
        const teamModel = path.join(repoRoot, 'apps/team-server/schema/model.ts');
        ({ TEAM_SCHEMA: team } = await import(pathToFileURL(teamModel).href));
      } catch (error) {
        process.stderr.write(
          `cannot load the team model (apps/team-server/schema/model.ts): ` +
            `${error instanceof Error ? error.message : String(error)}\n`,
        );
        return 2;
      }
    }
  }

  const requireFromCore = createRequire(path.join(repoRoot, 'packages/core/package.json'));
  let Database;
  try {
    Database = requireFromCore('better-sqlite3-multiple-ciphers');
  } catch (error) {
    process.stderr.write(
      `cannot resolve better-sqlite3-multiple-ciphers from packages/core: ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }

  const workDir = mkdtempSync(path.join(tmpdir(), 'kepcup-schema-parity-'));
  try {
    const migrationsRoot = path.join(repoRoot, 'packages/core/migrations');
    for (const store of stores) {
      try {
        const report =
          store === 'wiki'
            ? checkWikiStore({
                schema: core.CORE_SCHEMA.wiki,
                ddl: core.WIKI_FTS_DDL,
                Database,
                workDir,
              })
            : checkSqliteStore({
                store,
                schema: core.CORE_SCHEMA[store],
                migrationsDir: path.join(migrationsRoot, store),
                Database,
                workDir,
              });
        if (report.problems.length > 0) {
          failed = true;
          printProblems(`sqlite ${store}`, report.problems);
        } else {
          process.stdout.write(`${reportLine(store, report)}\n`);
        }
      } catch (error) {
        failed = true;
        process.stderr.write(
          `sqlite ${store}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }

    if (team !== null) {
      const teamTarget = storeTarget('team', 'team');
      const teamDir = targetDir(repoRoot, teamTarget, 'sqlite');
      try {
        const report = checkSqliteStore({
          store: 'team',
          schema: team,
          migrationsDir: teamDir,
          Database,
          workDir,
        });
        if (report.problems.length > 0) {
          failed = true;
          printProblems('sqlite team', report.problems);
        } else {
          process.stdout.write(`${reportLine('team', report)}\n`);
        }
      } catch (error) {
        failed = true;
        process.stderr.write(
          `sqlite team: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const pgStores = stores.filter((store) => POSTGRES_STORES.includes(store));
  // `--team` was requested but the closed-source team checkout is absent: there
  // is no team store to compare, and `--require-pg --team` must still fail even
  // with a SQLite-only `--store` selection.
  const teamMissing = options.team && team === null;
  if (pgStores.length === 0 && team === null) {
    return failed || (options.requirePg && teamMissing) ? 1 : 0;
  }

  const adapterDir = path.join(repoRoot, 'apps/team-server/postgres-adapter');
  let createSchemaSql;
  try {
    ({ createSchemaSql } = await import('../dist/index.js'));
  } catch (error) {
    process.stderr.write(
      `cannot load @kepcup/schema from ../dist (run "pnpm schema:parity", which builds first): ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  // Same "closed-source mount" rule as the generator: the adapter package must
  // exist before the `pg` driver (which may be resolvable from elsewhere in the
  // workspace) is taken as proof that PostgreSQL parity can run.
  const mounted = pgStores.every((store) => {
    const target = storeTarget('core', store);
    return target !== null && targetAvailable(repoRoot, target, 'postgres');
  });
  if (pgStores.length > 0 && !mounted) {
    process.stdout.write(
      'SKIP postgres: closed-source apps/team-server/postgres-adapter is not mounted\n',
    );
  }
  const teamTarget = team === null ? null : storeTarget('team', 'team');
  const teamMountedForPg = teamTarget !== null && targetAvailable(repoRoot, teamTarget, 'postgres');
  if (team !== null && !teamMountedForPg) {
    process.stdout.write('SKIP team (postgres): closed-source team database is not mounted\n');
  }
  // A requested store that could not be compared at all still fails
  // `--require-pg`, even when the other side of the workspace was available.
  // `options.team` (not `team`) is the request: an unmounted team checkout
  // leaves `team === null` but must still count as skipped.
  const pgSkipped = (pgStores.length > 0 && !mounted) || (options.team && !teamMountedForPg);
  if (!mounted && !teamMountedForPg) return options.requirePg || failed ? 1 : 0;
  let pg;
  try {
    pg = createRequire(path.join(adapterDir, 'package.json'))('pg');
  } catch (error) {
    process.stderr.write(
      `postgres adapter is mounted but the pg driver cannot be resolved: ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return options.requirePg || failed ? 1 : 0;
  }

  const dsn = process.env.KEPCUP_TEST_PG_DSN?.trim() || DEFAULT_PG_DSN;
  const Client = pg.Client ?? pg.default?.Client;
  const client = new Client({ connectionString: dsn, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
  } catch (error) {
    process.stdout.write(
      `SKIP postgres: ${redactDsn(dsn)} is not reachable (` +
        `${error instanceof Error ? error.message : String(error)})\n`,
    );
    return options.requirePg || failed ? 1 : 0;
  }

  const suffix = Math.random().toString(16).slice(2, 10);
  try {
    const migrationsRoot = path.join(adapterDir, 'migrations');
    const jobs = mounted
      ? pgStores.map((store) => ({
          label: store,
          migrationsDir: path.join(migrationsRoot, store),
          modelSql: createSchemaSql(core.CORE_SCHEMA[store], 'postgres'),
        }))
      : [];
    if (teamMountedForPg && teamTarget !== null) {
      jobs.push({
        label: 'team',
        migrationsDir: targetDir(repoRoot, teamTarget, 'postgres'),
        modelSql: createSchemaSql(team, 'postgres'),
      });
    }
    for (const job of jobs) {
      const baseName = `kepcup_parity_${suffix}_${job.label}_base`;
      const modelName = `kepcup_parity_${suffix}_${job.label}_model`;
      try {
        const baseline = await applyPostgresMigrations({
          client,
          schemaName: baseName,
          migrationsDir: job.migrationsDir,
          inspect: inspectPostgres,
        });
        const model = await applyPostgresModel({
          client,
          schemaName: modelName,
          modelSql: job.modelSql,
          inspect: inspectPostgres,
        });
        const report = comparePostgresSnapshots(job.label, baseline, model);
        if (report.problems.length > 0) {
          failed = true;
          printProblems(`postgres ${job.label}`, report.problems);
        } else {
          process.stdout.write(`${reportLine(`${job.label} (postgres)`, report)}\n`);
        }
      } catch (error) {
        failed = true;
        process.stderr.write(
          `postgres ${job.label}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  } finally {
    await client.end();
  }
  return failed || (options.requirePg && pgSkipped) ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(
    `schema:parity failed: ${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exitCode = 2;
}
