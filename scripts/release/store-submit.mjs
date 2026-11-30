#!/usr/bin/env node
// Submits a built MSIX to the Microsoft Store as an update (docs/dev/06-release.md「商店上传」).
//
//   node scripts/release/store-submit.mjs <file.msix|directory> [--draft] [--dry-run]
//
// Only updates an app that is already live: the FIRST submission must be made by hand in
// Partner Center (age rating, pricing, listing). The Store API creates every later submission
// from the last published one, which is exactly what an update needs.
//
// Credentials: MSSTORE_TENANT_ID, MSSTORE_SELLER_ID, MSSTORE_CLIENT_ID, MSSTORE_CLIENT_SECRET,
// MSSTORE_PRODUCT_ID. `.env.release` is read when present (local use); the process environment
// wins (release.yml passes repository secrets). The msstore CLI only accepts
// .msix/.msixbundle/.msixupload files, so electron-builder.yml names the appx-target artifact
// `.msix` (same container format); release.yml and store-upload.mjs rely on that.
//
// The CLI's update operations currently support free products only. KepCup is free; a paid
// product must be submitted from Partner Center instead.
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseEnvFile, repoDir, requireTool, run } from './lib.mjs';

const args = process.argv.slice(2);
const draft = args.includes('--draft');
const dryRun = args.includes('--dry-run');
const target = args.find((arg) => !arg.startsWith('--'));
if (target === undefined) {
  throw new Error('usage: store-submit.mjs <file.msix|directory> [--draft] [--dry-run]');
}

// 本地（.env.release）与 CI（仓库机密/变量）共用；环境变量优先。
const env = { ...parseEnvFile(path.join(repoDir, '.env.release')), ...process.env };
const required = [
  'MSSTORE_TENANT_ID',
  'MSSTORE_SELLER_ID',
  'MSSTORE_CLIENT_ID',
  'MSSTORE_CLIENT_SECRET',
  'MSSTORE_PRODUCT_ID',
];
const missing = required.filter((name) => !env[name]);
if (missing.length > 0) throw new Error(`missing Store credentials: ${missing.join(', ')}`);

/** File or directory → exactly one x64 .msix (the store build never produces arm64). */
function resolvePackage(input) {
  const resolved = path.resolve(repoDir, input);
  if (!existsSync(resolved)) throw new Error(`no such file or directory: ${resolved}`);
  const candidates = statSync(resolved).isDirectory()
    ? readdirSync(resolved)
        .filter((name) => name.endsWith('.msix') && !name.includes('arm64'))
        .map((name) => path.join(resolved, name))
    : [resolved];
  if (candidates.length !== 1) {
    throw new Error(`expected one x64 .msix, found: ${candidates.join(', ') || 'none'}`);
  }
  if (!candidates[0].endsWith('.msix')) {
    throw new Error(
      `${candidates[0]} is not .msix — the Store CLI only accepts .msix/.msixbundle/.msixupload`,
    );
  }
  return candidates[0];
}

const msix = resolvePackage(target);
console.log(`[store] MSIX: ${path.relative(repoDir, msix)}`);

if (!dryRun) {
  requireTool(
    'msstore',
    'install the Microsoft Store Developer CLI: https://github.com/microsoft/msstore-cli',
  );
}

function msstore(commandArgs, redacted = commandArgs) {
  console.log(`[store] msstore ${redacted.join(' ')}`);
  if (!dryRun) run('msstore', commandArgs);
}

// reconfigure only accepts flags, so the secret is on argv for this one call. GitHub Actions
// masks repository secrets in logs; this script never prints the value (redacted below).
const credentialArgs = [
  'reconfigure',
  '--tenantId',
  env.MSSTORE_TENANT_ID,
  '--sellerId',
  env.MSSTORE_SELLER_ID,
  '--clientId',
  env.MSSTORE_CLIENT_ID,
];
msstore(
  [...credentialArgs, '--clientSecret', env.MSSTORE_CLIENT_SECRET],
  [...credentialArgs, '--clientSecret', '***'],
);
// publish deletes any pending draft and recreates it from the last published submission, so
// listing/metadata edits belong after this step (or in Partner Center before the next one).
msstore(['publish', msix, '--appId', env.MSSTORE_PRODUCT_ID, ...(draft ? ['--noCommit'] : [])]);
console.log(
  draft
    ? '[store] uploaded as a draft — review and submit it in Partner Center'
    : '[store] submitted — certification usually takes from a few hours to 3 business days',
);
