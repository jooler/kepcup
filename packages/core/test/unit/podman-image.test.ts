import { describe, expect, it } from 'vitest';

import { PODMAN_IMAGE } from '../../src/sandbox/backend-container.js';
import {
  PODMAN_STAGING_IMAGE,
  buildPodmanImportPlan,
  ensurePodmanSandboxImage,
  type PodmanImageOutcome,
} from '../../src/sandbox/podman-image.js';
import type { CliRunner } from '../../src/sandbox/backend-container.js';

const logger = { info: () => {}, warn: () => {}, error: () => {} } as never;

describe('buildPodmanImportPlan', () => {
  it('imports to a staging tag, creates kepcup with the host uid, then publishes', () => {
    const plan = buildPodmanImportPlan({ rootfs: '/opt/KepCup/resources/wsl/rootfs.tar', uid: 1000, gid: 1000 });
    const importStep = plan.find((step) => step.argv[1] === 'import');
    expect(importStep?.argv).toEqual(['podman', 'import', '/opt/KepCup/resources/wsl/rootfs.tar', PODMAN_STAGING_IMAGE]);
    expect(plan[0]?.argv.slice(0, 3)).toEqual(['podman', 'rm', '-f']);
    expect(plan[0]?.optional).toBe(true);
    const run = plan.find((step) => step.argv[1] === 'run');
    expect(run?.argv.slice(0, 6)).toEqual(['podman', 'run', '--name', 'kepcup-sandbox-init', '--user', '0']);
    expect(run?.argv.at(-3)).toBe('/bin/bash');
    expect(run?.argv.at(-1)).toContain('useradd -m -u 1000 -g 1000');
    expect(plan.some((step) => step.argv[1] === 'commit' && step.argv.at(-1) === PODMAN_IMAGE)).toBe(true);
    // The runnable tag is not applied before the guest user exists.
    const commitAt = plan.findIndex((step) => step.argv[1] === 'commit');
    const tagAt = plan.findIndex((step) => step.argv[1] === 'tag' && step.argv.includes(PODMAN_IMAGE));
    expect(commitAt).toBeGreaterThan(0);
    expect(tagAt).toBe(-1);
  });

  it('uid 0 only retags; useradd -u 0 cannot replace root', () => {
    const plan = buildPodmanImportPlan({ rootfs: '/tmp/rootfs.tar', uid: 0, gid: 0 });
    expect(plan.some((step) => step.argv.includes('/bin/bash'))).toBe(false);
    expect(plan.some((step) => step.argv[1] === 'tag' && step.argv.at(-1) === PODMAN_IMAGE)).toBe(true);
  });

  it('rejects a non-integer uid before it can reach the guest shell', () => {
    expect(() => buildPodmanImportPlan({ rootfs: '/tmp/rootfs.tar', uid: 1.5, gid: 1 })).toThrow(/uid/);
  });
});

describe('ensurePodmanSandboxImage', () => {
  function runner(script: (argv: string[]) => { exitCode: number; error?: string }): CliRunner & { calls: string[][] } {
    const calls: string[][] = [];
    return {
      calls,
      async run(argv) {
        calls.push(argv);
        const result = script(argv);
        return {
          exitCode: result.exitCode,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from(result.error ?? ''),
          ...(result.error !== undefined && result.exitCode === null ? { error: result.error } : {}),
        };
      },
    };
  }

  it('does not call podman when the package has no rootfs', async () => {
    const cli = runner(() => ({ exitCode: 0 }));
    const outcome = await ensurePodmanSandboxImage({
      runner: cli,
      rootfs: null,
      uid: 1000,
      gid: 1000,
      logger,
    });
    expect(outcome).toBe('skipped');
    expect(cli.calls).toEqual([]);
  });

  it('leaves an existing image alone', async () => {
    const cli = runner((argv) => ({ exitCode: argv[1] === 'image' ? 0 : 1 }));
    const outcome: PodmanImageOutcome = await ensurePodmanSandboxImage({
      runner: cli,
      rootfs: '/tmp/rootfs.tar',
      uid: 1000,
      gid: 1000,
      logger,
    });
    expect(outcome).toBe('present');
    expect(cli.calls).toEqual([['podman', 'image', 'exists', PODMAN_IMAGE]]);
  });

  it('skips when podman itself cannot start', async () => {
    const cli: CliRunner = {
      async run() {
        return { exitCode: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: 'spawn podman ENOENT' };
      },
    };
    const outcome = await ensurePodmanSandboxImage({
      runner: cli,
      rootfs: '/tmp/rootfs.tar',
      uid: 1000,
      gid: 1000,
      logger,
    });
    expect(outcome).toBe('skipped');
  });
});
