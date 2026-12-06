#!/usr/bin/env node
/**
 * `pnpm schema:frozen [--manifest <path>]... [--update]`
 *
 * Verifies the frozen migration hashes (no historical file may change). The
 * public manifest only lists core SQLite files; the closed-source repository
 * has a private manifest with `core.postgres` / `team` sections, checked with
 * the same command via `--manifest`.
 *
 * `--update` is the explicit opt-in for recording newly frozen files; never
 * use it to "fix" a hash mismatch on history that is already shipped.
 *
 * Exit codes: 0 ok, 1 hash/range mismatch, 2 usage or unreadable manifest.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPublicManifest,
  DEFAULT_FROZEN_MANIFEST,
  loadManifests,
  readManifest,
  verifyManifest,
  verifyManifests,
  writeManifest,
} from './lib/frozen.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function usage() {
  return [
    'usage: node packages/schema/scripts/frozen.mjs [--manifest <path>]... [--update]',
    '',
    '  --manifest <path>  manifest to verify, repeatable or comma-separated',
    '                     (default: packages/core/schema/frozen-migrations.json)',
    '  --update           rewrite the core SQLite sections from the files on disk',
    '                     (exactly one --manifest)',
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
  const options = { manifestPaths: [], update: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') options.update = true;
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

  const manifestPaths =
    options.manifestPaths.length > 0
      ? options.manifestPaths
      : [path.join(repoRoot, DEFAULT_FROZEN_MANIFEST)];

  if (options.update) {
    if (manifestPaths.length !== 1) {
      process.stderr.write(
        `--update rewrites exactly one manifest; got ${manifestPaths.length} ` +
          `(${manifestPaths.join(', ')})\n`,
      );
      return 2;
    }
    const [manifestPath] = manifestPaths;
    let previous = {};
    if (existsSync(manifestPath)) {
      try {
        previous = readManifest(manifestPath);
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 2;
      }
    }
    let manifest;
    try {
      manifest = buildPublicManifest(repoRoot, previous);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    try {
      writeManifest(manifestPath, manifest);
    } catch (error) {
      process.stderr.write(
        `cannot write ${manifestPath}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }
    const result = verifyManifest(manifest, { repoRoot });
    process.stdout.write(
      `frozen: updated ${manifestPath} (${result.checked} files, ` +
        `${result.sections.join(', ')})\n`,
    );
    if (result.problems.length > 0) {
      for (const problem of result.problems) process.stderr.write(`${problem}\n`);
      return 1;
    }
    return 0;
  }

  let manifests;
  try {
    manifests = loadManifests(manifestPaths);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const result = verifyManifests(manifests, { repoRoot });
  if (result.problems.length > 0) {
    for (const problem of result.problems) process.stderr.write(`${problem}\n`);
    process.stderr.write(
      `schema:frozen failed (${result.checked} hash(es) checked, ` +
        `${result.problems.length} problem(s))\n`,
    );
    return 1;
  }
  process.stdout.write(
    `schema:frozen OK (${result.checked} hash(es) checked: ${result.sections.join(', ')})\n`,
  );
  return 0;
}

process.exitCode = await main();
