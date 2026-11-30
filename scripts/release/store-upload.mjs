#!/usr/bin/env node
// Submits a released version to the Microsoft Store (docs/dev/06-release.md 「商店上传」).
//
//   node scripts/release/store-upload.mjs [X.Y.Z] [--download-only] [--draft] [--dry-run]
//
// Runs on any OS (gh + msstore are cross-platform; nothing is built locally). The MSIX is the one
// release.yml built for the tagged commit (workflow artifact "store-msix"), so the Store gets the
// exact bits behind the GitHub Release. The package is unsigned on purpose: Partner Center accepts
// unsigned .msix packages and the Store re-signs them after certification.
//
//   --download-only  fetch the MSIX into apps/desktop/release/store/vX.Y.Z/ and stop
//                    (the Store's FIRST submission must be made by hand in Partner Center)
//   --draft          upload but leave the submission uncommitted (review it in Partner Center)
//   --dry-run        print what would run; secrets redacted
//
// Credentials come from .env.release (see .env.release.example): MSSTORE_TENANT_ID,
// MSSTORE_SELLER_ID, MSSTORE_CLIENT_ID, MSSTORE_CLIENT_SECRET, MSSTORE_PRODUCT_ID.
// release.yml 的 store job 在 MSSTORE_AUTO_PUBLISH=true 后自动做同一件事（store-submit.mjs）。
// Mac App Store and Flathub are deliberately absent: see the doc for why.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { appVersion, loadReleaseEnv, repoDir, requireTool, run, SEMVER } from './lib.mjs';

const args = process.argv.slice(2);
const downloadOnly = args.includes('--download-only');
const draft = args.includes('--draft');
const dryRun = args.includes('--dry-run');
const version = (args.find((arg) => !arg.startsWith('--')) ?? appVersion()).replace(/^v/, '');
if (!SEMVER.test(version)) throw new Error(`"${version}" is not a version`);
const tag = `v${version}`;

const env = loadReleaseEnv();
const repo = env.GH_REPO || 'jooler/kepcup';

requireTool('gh', 'install GitHub CLI and run `gh auth login`');
if (!downloadOnly) {
  if (!dryRun)
    requireTool(
      'msstore',
      'install the Microsoft Store Developer CLI: https://github.com/microsoft/msstore-cli',
    );
  const missing = [
    'MSSTORE_TENANT_ID',
    'MSSTORE_SELLER_ID',
    'MSSTORE_CLIENT_ID',
    'MSSTORE_CLIENT_SECRET',
    'MSSTORE_PRODUCT_ID',
  ].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`.env.release is missing: ${missing.join(', ')}`);
}

// 1. The GitHub Release must be published: the Store never gets ahead of the direct download.
const release = JSON.parse(
  run('gh', ['release', 'view', tag, '--repo', repo, '--json', 'isDraft,url'], { capture: true }),
);
if (release.isDraft) throw new Error(`${tag} is still a draft — wait for release.yml to finish`);
console.log(`[store] ${tag}: ${release.url}`);

// 2. Find the release.yml run that carries the MSIX. Resolve the TAG explicitly: the repo keeps
// version branches named vX.Y.Z too, and repos/{repo}/commits/{ref} prefers the branch, which
// points at a different commit. Tags can be annotated, so peel to the commit when needed.
const [refType, refSha] = run(
  'gh',
  ['api', `repos/${repo}/git/ref/tags/${tag}`, '--jq', '.object.type + " " + .object.sha'],
  { capture: true },
).split(' ');
const sha =
  refType === 'tag'
    ? run('gh', ['api', `repos/${repo}/git/tags/${refSha}`, '--jq', '.object.sha'], {
        capture: true,
      })
    : refSha;
// Don't filter by run status: the store job may be the only failed job after the Release was
// published, and a local retry must still find the artifact. The published Release above
// guarantees the build job got far enough to upload it.
const runs = JSON.parse(
  run(
    'gh',
    [
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      'release.yml',
      '--commit',
      sha,
      '--limit',
      '10',
      '--json',
      'databaseId,conclusion',
    ],
    { capture: true },
  ),
);
let runId = '';
for (const candidate of runs) {
  if (candidate.conclusion === 'skipped') continue;
  const artifact = run(
    'gh',
    [
      'api',
      `repos/${repo}/actions/runs/${candidate.databaseId}/artifacts`,
      '--jq',
      '.artifacts[] | select(.name == "store-msix" and (.expired | not)) | .id',
    ],
    { capture: true },
  );
  if (artifact !== '') {
    runId = String(candidate.databaseId);
    break;
  }
}
if (runId === '') {
  throw new Error(
    `no release.yml run with a store-msix artifact for ${tag} (${sha.slice(0, 7)}) — the Windows build failed or the artifact expired`,
  );
}

const outDir = path.join(repoDir, 'apps/desktop/release/store', tag);
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
run('gh', ['run', 'download', runId, '--repo', repo, '--name', 'store-msix', '--dir', outDir]);
const packages = readdirSync(outDir).filter(
  (name) => name.endsWith('.msix') && !name.includes('arm64'),
);
if (packages.length !== 1) {
  throw new Error(`expected one x64 .msix in ${outDir}, found: ${packages.join(', ') || 'none'}`);
}
const msix = path.join(outDir, packages[0]);
console.log(`[store] MSIX: ${path.relative(repoDir, msix)}`);
if (downloadOnly) process.exit(0);

// 3. msstore: shared with release.yml's store job (scripts/release/store-submit.mjs).
run(process.execPath, [
  path.join(repoDir, 'scripts/release/store-submit.mjs'),
  msix,
  ...(draft ? ['--draft'] : []),
  ...(dryRun ? ['--dry-run'] : []),
]);
