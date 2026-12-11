import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { canonicalPath, resolvePaths } from '../../src/infra/paths.js';
import { srtFilesystemFor } from '../../src/sandbox/backend-srt.js';
import { buildLimaInstanceYaml } from '../../src/sandbox/lima/yaml.js';
import { buildSandboxPolicy, type PolicyInput } from '../../src/sandbox/policy.js';
import { readOnlyRoots } from '../../src/sandbox/sensitive-paths.js';
import {
  planMounts,
  resolvePolicyMounts,
  type MountRegistration,
} from '../../src/sandbox/wsl/mounts.js';
import type { SandboxNetworkPolicy } from '../../src/sandbox/types.js';

/**
 * D154 Phase 1D: the Bot Home's sandbox semantics on every backend. The home
 * is `bots/{id}/home` under the app data directory (which is read-denied as
 * the red line), so it must be re-opened explicitly; a `cwd:'home'` write
 * task gets it read-write, every other run read-only, and its built-in
 * protect names are denied on the read side.
 *
 * Enforcement reality (srt 0.0.78): `denyRead` globs are expanded at command
 * build and work on macOS and Linux. `denyWrite` globs work ONLY on the macOS
 * host srt — on Linux `stripWriteGlobs` silently drops glob-containing denyWrite
 * entries, so the Linux host srt, Lima's Linux VM, WSL and Podman guarantee
 * only the home directory's whole ro/rw mode. The denyWrite assertions below
 * therefore describe the POLICY OUTPUT consumed by macOS, not Linux
 * enforcement. The gateway's file-tool denial of sensitive names is
 * independent and still applies. Per-file read protection is effective on
 * every srt flavor (docs/design/67 §5.3).
 */

const dataHome = canonicalPath(mkdtempSync(path.join(os.tmpdir(), 'kepcup-bot-home-')));
const paths = resolvePaths(dataHome);
const botHome = path.join(paths.home, 'bots', 'bot_1', 'home');
const workspace = path.join(paths.home, 'bots', 'bot_1', 'workspaces', 'conv_1');
mkdirSync(botHome, { recursive: true });

afterAll(() => {
  rmSync(dataHome, { recursive: true, force: true });
});

const NETWORK: SandboxNetworkPolicy = { mode: 'open', allowDomains: [] };

function input(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return {
    platform: process.platform,
    paths,
    workspacePath: workspace,
    network: NETWORK,
    ...overrides,
  };
}

function writeGrant(grantPath: string) {
  return {
    id: `grt_${grantPath.length}`,
    botId: 'bot_1',
    conversationId: 'conv_1',
    path: grantPath,
    access: 'write' as const,
    duration: 'conversation' as const,
    runId: null,
    approvalId: null,
    createdAt: 0,
    revokedAt: null,
  };
}

/** A bound workdir outside the data home (no lease). */
function workdirInput() {
  return {
    path: path.join(path.dirname(paths.home), 'kepcup-workdir'),
    hasLease: false,
    denyReadGlobs: [`${path.dirname(paths.home)}/kepcup-workdir/.env`],
  };
}

/**
 * `WORKDIR_DEFAULT_PROTECT_RULES.denyRead` anchored at the home root, exactly
 * like the workdir construction: literal spelling plus the `**` spelling for
 * slash-less patterns.
 */
const PROTECT_GLOBS = [
  `${botHome}/.env`,
  `${botHome}/**/.env`,
  `${botHome}/.env.*`,
  `${botHome}/**/.env.*`,
  `${botHome}/*.pem`,
  `${botHome}/**/*.pem`,
  `${botHome}/*.key`,
  `${botHome}/**/*.key`,
  `${botHome}/*.p12`,
  `${botHome}/**/*.p12`,
  `${botHome}/id_rsa*`,
  `${botHome}/**/id_rsa*`,
];

const srtHome = canonicalPath(os.homedir());

describe('srt backend — Bot Home policy output', () => {
  it('writable home task: read-write home, data-home red line kept, read globs denied and denyWrite globs emitted for macOS', () => {
    const policy = buildSandboxPolicy(input({ botHome: { path: botHome, writable: true } }));
    expect(policy.readWrite).toContain(botHome);
    expect(policy.readOnly).not.toContain(botHome);

    const filesystem = srtFilesystemFor(policy);
    expect(filesystem.allowWrite).toContain(botHome);
    expect(filesystem.allowRead).toContain(botHome);
    // deny-then-allow: the data home stays denied and the home allow below it
    // re-opens exactly this subtree.
    expect(filesystem.denyRead).toContain(paths.home);
    expect(filesystem.denyRead).not.toContain(botHome);
    for (const glob of PROTECT_GLOBS) {
      expect(filesystem.denyRead).toContain(glob);
      // Policy output only: macOS srt enforces denyWrite globs; Linux srt
      // (stripWriteGlobs) drops them and keeps the whole-directory mode.
      expect(filesystem.denyWrite).toContain(glob);
    }
    // The pinned srt convenience write paths stay closed next to the home
    // protect names.
    expect(filesystem.denyWrite).toContain(path.join(srtHome, '.npm', '_logs'));
    expect(filesystem.denyWrite).toContain(path.join(srtHome, '.claude', 'debug'));
  });

  it('conversation turn / non-home task: home is read-only', () => {
    const policy = buildSandboxPolicy(input({ botHome: { path: botHome, writable: false } }));
    expect(policy.readWrite).not.toContain(botHome);
    expect(policy.readOnly).toContain(botHome);

    const filesystem = srtFilesystemFor(policy);
    expect(filesystem.allowRead).toContain(botHome);
    expect(filesystem.allowWrite).not.toContain(botHome);
    expect(filesystem.denyRead).toContain(paths.home);
    expect(filesystem.denyRead).toContain(`${botHome}/.env`);
  });

  it('read-only run stays read-only even when botHome.writable is true', () => {
    const policy = buildSandboxPolicy(
      input({ botHome: { path: botHome, writable: true }, readOnlyRun: true }),
    );
    expect(policy.readWrite).not.toContain(botHome);
    expect(policy.readOnly).toContain(botHome);
    const filesystem = srtFilesystemFor(policy);
    expect(filesystem.allowWrite).not.toContain(botHome);
    expect(filesystem.allowRead).toContain(botHome);
  });

  it('no `.env.example` template re-open inside the home (explicit D154 decision)', () => {
    const policy = buildSandboxPolicy(input({ botHome: { path: botHome, writable: true } }));
    const filesystem = srtFilesystemFor(policy);
    expect(filesystem.allowRead).not.toContain(`${botHome}/.env.example`);
    // The broad `.env.*` deny still covers the template name.
    expect(filesystem.denyRead).toContain(`${botHome}/.env.*`);
  });

  it('grants inside the home never upgrade it to writable and do not strip its protect globs', () => {
    // A write grant at the home root is the risky shape: it must not make the
    // home writable, and it must not remove the home's protect denies.
    const policy = buildSandboxPolicy(
      input({
        botHome: { path: botHome, writable: false },
        grants: [writeGrant(botHome), writeGrant(path.join(botHome, 'scripts'))],
      }),
    );
    expect(policy.readWrite).not.toContain(botHome);
    expect(policy.readWrite).not.toContain(path.join(botHome, 'scripts'));
    expect(policy.readOnly).toContain(botHome);
    expect(policy.denyRead).toContain(`${botHome}/.env`);
    expect(policy.denyRead).toContain(paths.home);

    const filesystem = srtFilesystemFor(policy);
    expect(filesystem.allowWrite).not.toContain(botHome);
    expect(filesystem.allowWrite).not.toContain(path.join(botHome, 'scripts'));
  });

  it('a read-only run keeps home read-only despite a write grant and writable=true', () => {
    const policy = buildSandboxPolicy(
      input({
        botHome: { path: botHome, writable: true },
        readOnlyRun: true,
        grants: [writeGrant(botHome)],
      }),
    );
    expect(policy.readWrite).not.toContain(botHome);
    expect(policy.readOnly).toContain(botHome);
  });

  it('does not add a home directory that does not exist yet (not in any list)', () => {
    const missing = path.join(paths.home, 'bots', 'bot_2', 'home');
    const policy = buildSandboxPolicy(input({ botHome: { path: missing, writable: true } }));
    for (const list of [policy.readWrite, policy.readOnly, policy.denyRead]) {
      expect(list.some((entry) => entry.startsWith(missing))).toBe(false);
    }
    expect(policy.denyWrite).toBeUndefined();
    // Only the two pinned srt convenience write paths remain denied.
    expect(srtFilesystemFor(policy).denyWrite).toEqual([
      path.join(srtHome, '.npm', '_logs'),
      path.join(srtHome, '.claude', 'debug'),
    ]);
  });

  // --- D154 补充 2: trust mode (default on) -------------------------------
  it('trusted: every run gets the home read-write and no protect globs', () => {
    for (const overrides of [
      { botHome: { path: botHome, writable: false, trusted: true } },
      // A conversation turn / read-only task is read-only everywhere else,
      // but a trusted home is writable for it too.
      { botHome: { path: botHome, writable: false, trusted: true }, readOnlyRun: true },
      { botHome: { path: botHome, writable: false, trusted: true }, workdir: workdirInput() },
    ] satisfies Array<Partial<PolicyInput>>) {
      const policy = buildSandboxPolicy(input(overrides));
      expect(policy.readWrite).toContain(botHome);
      expect(policy.readOnly).not.toContain(botHome);
      expect(policy.denyRead).toContain(paths.home);
      for (const glob of PROTECT_GLOBS) expect(policy.denyRead).not.toContain(glob);
      expect(policy.denyWrite ?? []).not.toContain(`${botHome}/.env`);

      const filesystem = srtFilesystemFor(policy);
      expect(filesystem.allowWrite).toContain(botHome);
      expect(filesystem.allowRead).toContain(botHome);
      for (const glob of PROTECT_GLOBS) expect(filesystem.denyWrite).not.toContain(glob);
    }
  });

  it('trusted: WSL / Podman plan the home rw for a non-home run', async () => {
    const policy = buildSandboxPolicy(
      input({ botHome: { path: botHome, writable: false, trusted: true } }),
    );
    const wsl = await planMounts(policy, {
      cwd: workspace,
      registration: { registeredWindowsPaths: async () => [paths.home] },
      homeDir: path.dirname(paths.home),
    });
    expect(wsl.mounts.find((entry) => entry.source === botHome)?.mode).toBe('rw');
    const podman = await resolvePolicyMounts(policy, {
      cwd: workspace,
      registration: { registeredWindowsPaths: async () => [paths.home] },
      homeDir: path.dirname(paths.home),
      trustedReadOnlyRoots: readOnlyRoots(process.platform),
    });
    expect(podman.entries.find((entry) => entry.source === botHome)?.mode).toBe('rw');
  });
});

describe('WSL backend — mount plan', () => {
  // The data home is the registered mountable root; the planner's
  // system-root check anchors at its parent (all policy paths are absolute).
  const registration: MountRegistration = {
    registeredWindowsPaths: async () => [paths.home],
  };
  const options = {
    cwd: workspace,
    registration,
    homeDir: path.dirname(paths.home),
    skipReadOnlyRoots: readOnlyRoots(process.platform),
  };

  it('WSL: plans the home bind rw for a writable home task', async () => {
    const policy = buildSandboxPolicy(input({ botHome: { path: botHome, writable: true } }));
    const plan = await planMounts(policy, options);
    expect(plan.rejections).toEqual([]);
    const mount = plan.mounts.find((entry) => entry.source === botHome);
    expect(mount?.mode).toBe('rw');
    expect(plan.distroReadWrites).toContain(mount!.mountpoint);
  });

  it('WSL: plans the home bind ro for every other run', async () => {
    for (const overrides of [
      { botHome: { path: botHome, writable: false } },
      { botHome: { path: botHome, writable: true }, readOnlyRun: true },
    ] satisfies Array<Partial<PolicyInput>>) {
      const plan = await planMounts(buildSandboxPolicy(input(overrides)), options);
      expect(plan.rejections).toEqual([]);
      const mount = plan.mounts.find((entry) => entry.source === botHome);
      expect(mount?.mode).toBe('ro');
      expect(plan.distroReadOnlys).toContain(mount!.mountpoint);
      expect(plan.distroReadWrites).not.toContain(mount!.mountpoint);
    }
  });

  it('WSL: plans no home mount when the policy carries no home', async () => {
    const plan = await planMounts(buildSandboxPolicy(input()), options);
    expect(plan.rejections).toEqual([]);
    expect(plan.mounts.some((entry) => entry.source === botHome)).toBe(false);
  });
});

describe('Podman backend — mount plan', () => {
  // backend-container.ts runs the same resolvePolicyMounts walk and the same
  // 1:1 binds (`-v src:src`); only the trusted read-only roots differ from
  // the WSL planner options.
  const registration: MountRegistration = {
    registeredWindowsPaths: async () => [paths.home],
  };
  const options = {
    cwd: workspace,
    registration,
    homeDir: path.dirname(paths.home),
    trustedReadOnlyRoots: readOnlyRoots(process.platform),
  };

  it('Podman: binds the home rw for a writable home task', async () => {
    const policy = buildSandboxPolicy(input({ botHome: { path: botHome, writable: true } }));
    const resolved = await resolvePolicyMounts(policy, options);
    expect(resolved.rejections).toEqual([]);
    const mount = resolved.entries.find((entry) => entry.source === botHome);
    expect(mount?.mode).toBe('rw');
  });

  it('Podman: binds the home ro for every other run', async () => {
    for (const overrides of [
      { botHome: { path: botHome, writable: false } },
      { botHome: { path: botHome, writable: true }, readOnlyRun: true },
    ] satisfies Array<Partial<PolicyInput>>) {
      const resolved = await resolvePolicyMounts(
        buildSandboxPolicy(input(overrides)),
        options,
      );
      expect(resolved.rejections).toEqual([]);
      expect(resolved.entries.find((entry) => entry.source === botHome)?.mode).toBe('ro');
    }
  });

  it('Podman: binds no home when the policy carries no home', async () => {
    const resolved = await resolvePolicyMounts(buildSandboxPolicy(input()), options);
    expect(resolved.rejections).toEqual([]);
    expect(resolved.entries.some((entry) => entry.source === botHome)).toBe(false);
  });
});

describe('Lima backend — current yaml + policy-level verification', () => {
  it('Lima: keeps the same-path writable ~ mount; the in-VM srt decides the home mode', () => {
    // Lima is not driven by the mount planner: the VM mounts `~` writable at
    // the identical path, and the same SandboxPolicy travels to the in-VM srt
    // shim. The in-VM srt is Linux: per-file READ globs apply, while
    // denyWrite globs are stripped (see the module comment), so the write
    // guarantee is the home's whole-directory mode. Home semantics are
    // verified at the policy layer (the srt cases above) — no yaml change.
    const yaml = buildLimaInstanceYaml();
    expect(yaml).toContain('location: "~"');
    expect(yaml).toContain('writable: true');

    const writable = srtFilesystemFor(
      buildSandboxPolicy(input({ botHome: { path: botHome, writable: true } })),
    );
    expect(writable.allowWrite).toContain(botHome);
    expect(writable.denyRead).toContain(`${botHome}/.env`);

    const readOnly = srtFilesystemFor(
      buildSandboxPolicy(input({ botHome: { path: botHome, writable: false } })),
    );
    expect(readOnly.allowWrite).not.toContain(botHome);
    expect(readOnly.allowRead).toContain(botHome);
  });
});
