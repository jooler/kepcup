import type { CliRunner } from './backend-container.js';
import { PODMAN_IMAGE } from './backend-container.js';
import type { CoreLogger } from '../infra/logger.js';

/** Staging tag. The runnable tag is published only after the guest user exists. */
export const PODMAN_STAGING_IMAGE = 'kepcup-sandbox:staging';

const INIT_CONTAINER = 'kepcup-sandbox-init';

export type PodmanImageOutcome = 'present' | 'imported' | 'skipped' | 'failed';

export interface PodmanImportStep {
  argv: string[];
  /** A missing container/tag on cleanup must not fail the import. */
  optional: boolean;
  timeoutMs: number;
}

function guestUserScript(uid: number, gid: number): string {
  // uid/gid are integers from os.userInfo(), interpolated only after that check.
  return [
    'set -eu',
    'if id -u kepcup >/dev/null 2>&1; then exit 0; fi',
    `if ! getent group ${gid} >/dev/null 2>&1; then groupadd -g ${gid} -o kepcup || true; fi`,
    `useradd -m -u ${uid} -g ${gid} -o -s /bin/bash kepcup || useradd -m -u ${uid} -o -s /bin/bash kepcup`,
  ].join('\n');
}

/**
 * Import the bundled rootfs, then create the `kepcup` account with the host
 * uid/gid so `podman run --userns=keep-id --user kepcup` can write bind mounts.
 * The final tag is applied only after that succeeds. uid 0 keeps the image's
 * root account and just retags (useradd -u 0 cannot replace root).
 */
export function buildPodmanImportPlan(input: {
  rootfs: string;
  uid: number;
  gid: number;
}): PodmanImportStep[] {
  if (!Number.isInteger(input.uid) || input.uid < 0 || !Number.isInteger(input.gid) || input.gid < 0) {
    throw new Error('podman import: uid/gid must be non-negative integers');
  }
  const importStep: PodmanImportStep = {
    argv: ['podman', 'import', input.rootfs, PODMAN_STAGING_IMAGE],
    optional: false,
    timeoutMs: 10 * 60_000,
  };
  const dropStaging: PodmanImportStep = {
    argv: ['podman', 'rmi', PODMAN_STAGING_IMAGE],
    optional: true,
    timeoutMs: 60_000,
  };
  // A previous attempt may have left the staging tag or the init container.
  // Those steps are optional so a clean machine (nothing to remove) still proceeds.
  const cleanup: PodmanImportStep[] = [
    { argv: ['podman', 'rm', '-f', INIT_CONTAINER], optional: true, timeoutMs: 30_000 },
    { argv: ['podman', 'rmi', '-f', PODMAN_STAGING_IMAGE], optional: true, timeoutMs: 60_000 },
  ];
  if (input.uid === 0) {
    return [
      ...cleanup,
      importStep,
      {
        argv: ['podman', 'tag', PODMAN_STAGING_IMAGE, PODMAN_IMAGE],
        optional: false,
        timeoutMs: 60_000,
      },
      dropStaging,
    ];
  }
  return [
    ...cleanup,
    importStep,
    { argv: ['podman', 'rm', '-f', INIT_CONTAINER], optional: true, timeoutMs: 30_000 },
    {
      argv: [
        'podman',
        'run',
        '--name',
        INIT_CONTAINER,
        '--user',
        '0',
        PODMAN_STAGING_IMAGE,
        '/bin/bash',
        '-c',
        guestUserScript(input.uid, input.gid),
      ],
      optional: false,
      timeoutMs: 120_000,
    },
    {
      argv: ['podman', 'commit', INIT_CONTAINER, PODMAN_IMAGE],
      optional: false,
      timeoutMs: 10 * 60_000,
    },
    { argv: ['podman', 'rm', '-f', INIT_CONTAINER], optional: true, timeoutMs: 30_000 },
    dropStaging,
  ];
}

/**
 * Background import of the bundled rootfs. Never throws for a missing podman
 * or a missing tarball — the default srt sandbox must keep running.
 * `imported` means the caller should drop the probe cache.
 */
export async function ensurePodmanSandboxImage(options: {
  runner: CliRunner;
  rootfs: string | null;
  uid: number;
  gid: number;
  logger: CoreLogger;
}): Promise<PodmanImageOutcome> {
  if (options.rootfs === null) return 'skipped';
  const exists = await options.runner.run(['podman', 'image', 'exists', PODMAN_IMAGE], { timeoutMs: 15_000 });
  if (exists.error !== undefined) return 'skipped';
  if (exists.exitCode === 0) return 'present';

  let plan: PodmanImportStep[];
  try {
    plan = buildPodmanImportPlan({ rootfs: options.rootfs, uid: options.uid, gid: options.gid });
  } catch (error) {
    options.logger.warn({ err: error }, 'podman sandbox image import skipped');
    return 'skipped';
  }

  options.logger.info({ rootfs: options.rootfs }, 'importing bundled podman sandbox image');
  for (const step of plan) {
    const result = await options.runner.run(step.argv, { timeoutMs: step.timeoutMs });
    if (step.optional) continue;
    if (result.error !== undefined || result.exitCode !== 0) {
      const stderr = result.stderr.toString('utf8').trim().slice(0, 500);
      options.logger.warn(
        { argv: step.argv.slice(0, 4), exitCode: result.exitCode, stderr },
        'podman sandbox image import failed',
      );
      return 'failed';
    }
  }
  options.logger.info('podman sandbox image imported');
  return 'imported';
}
