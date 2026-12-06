#!/usr/bin/env node
/**
 * `pnpm schema:generate [--check]`
 *
 * Regenerates the SQLite/PostgreSQL migration files from the immutable specs
 * in `migrations-src/**`. `--check` writes nothing and exits 1 when a file is
 * missing, drifted, orphaned, or a spec violates the version/frozen rules.
 *
 * The real emitter is loaded from the built package (`../dist/index.js`); the
 * root scripts build `@kepcup/schema` first. Exit codes: 0 ok, 1 generation or
 * check failure, 2 usage/import failure.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FROZEN_MANIFEST } from './lib/frozen.mjs';
import { applyPlan, planGeneration } from './lib/generate.mjs';
import { TEAM_SPEC_DIR, teamMounted } from './lib/targets.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const TEAM_MANIFEST = 'apps/team-server/schema/frozen-migrations.json';

function usage() {
  return [
    'usage: node packages/schema/scripts/generate.mjs [--check] [--manifest <path>]...',
    '                                                  [--src <dir>]... [--team]',
    '',
    '  --check            compare without writing (exit 1 on any difference)',
    '  --manifest <path>  frozen manifest, repeatable or comma-separated',
    '                     (default: packages/core/schema/frozen-migrations.json)',
    '  --src <dir>        immutable spec root, repeatable or comma-separated',
    '                     (default: migrations-src)',
    '  --team             closed-source team area only: scans',
    '                     apps/team-server/migrations-src and verifies the public',
    '                     plus the private manifest. A public checkout prints a',
    '                     SKIP line and exits 0.',
    '  --help             show this help',
  ].join('\n');
}

function addManifests(options, value) {
  for (const item of value.split(',')) {
    if (item.trim().length === 0) throw new Error('--manifest needs a path');
    options.manifestPaths.push(path.resolve(repoRoot, item.trim()));
  }
}

function addSources(options, value) {
  for (const item of value.split(',')) {
    if (item.trim().length === 0) throw new Error('--src needs a directory');
    options.srcPaths.push(path.resolve(repoRoot, item.trim()));
  }
}

function parseArgs(argv) {
  const options = { check: false, manifestPaths: [], srcPaths: [], team: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') options.check = true;
    else if (arg === '--team') options.team = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--manifest') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--manifest needs a path');
      addManifests(options, value);
      i += 1;
    } else if (arg === '--src') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--src needs a directory');
      addSources(options, value);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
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

  // The team area lives in the closed-source nested checkout. A public
  // checkout must print a clear message instead of a stack trace.
  let srcDirs;
  let areas;
  let privateManifest;
  if (options.team) {
    if (!teamMounted(repoRoot)) {
      process.stdout.write(
        'SKIP team: closed-source apps/team-server is not mounted (nothing to generate)\n',
      );
      return 0;
    }
    privateManifest = path.join(repoRoot, TEAM_MANIFEST);
    if (!existsSync(privateManifest)) {
      process.stderr.write(
        `team checkout is mounted but ${TEAM_MANIFEST} is missing; ` +
          'restore it or run without --team\n',
      );
      return 2;
    }
    srcDirs = options.srcPaths.length > 0 ? options.srcPaths : [path.join(repoRoot, TEAM_SPEC_DIR)];
    areas = ['team'];
  } else if (options.srcPaths.length > 0) {
    srcDirs = options.srcPaths;
  }

  let createMigrationSql;
  try {
    ({ createMigrationSql } = await import('../dist/index.js'));
  } catch (error) {
    process.stderr.write(
      `cannot load @kepcup/schema from ../dist (run "pnpm schema:generate", which builds first): ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }

  const publicManifest = path.join(repoRoot, DEFAULT_FROZEN_MANIFEST);
  // `--team` always verifies both manifests, so team specs see the public
  // core SQLite frozen range and core PostgreSQL history stays protected.
  const manifestPaths = options.team
    ? [...new Set([...options.manifestPaths, publicManifest, privateManifest])]
    : options.manifestPaths.length > 0
      ? options.manifestPaths
      : [publicManifest];
  const plan = await planGeneration({
    repoRoot,
    srcDirs,
    areas,
    manifestPaths,
    check: options.check,
    renderMigration: createMigrationSql,
  });

  for (const line of plan.skipped) process.stdout.write(`skip ${line}\n`);
  for (const error of plan.errors) process.stderr.write(`error ${error}\n`);
  if (options.check) {
    for (const problem of plan.problems) process.stderr.write(`${problem}\n`);
  }

  if (plan.errors.length > 0 || (options.check && plan.problems.length > 0)) {
    process.stderr.write(
      options.check
        ? `schema:generate:check failed (${plan.errors.length} error(s), ` +
            `${plan.problems.length} difference(s))\n`
        : `schema:generate failed (${plan.errors.length} error(s))\n`,
    );
    return 1;
  }

  if (options.check) {
    process.stdout.write(
      `schema:generate:check OK (${plan.writes.length} file(s), ` +
        `${plan.frozen.checked} frozen hash(es) checked)\n`,
    );
    return 0;
  }

  const applied = applyPlan(plan);
  for (const file of applied.written) process.stdout.write(`wrote ${file}\n`);
  for (const file of applied.unchanged) process.stdout.write(`unchanged ${file}\n`);
  process.stdout.write(
    `schema:generate OK (${applied.written.length} written, ` +
      `${applied.unchanged.length} unchanged, ${plan.frozen.checked} frozen hash(es) checked)\n`,
  );
  return 0;
}

process.exitCode = await main();
