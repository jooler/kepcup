import os from 'node:os';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { canonicalPath, resolvePaths } from '../../src/infra/paths.js';
import {
  buildSandboxPolicy,
  alwaysDeniedAddresses,
  alwaysDeniedDomainEntries,
} from '../../src/sandbox/policy.js';
import {
  allowMacosStartupSysctls,
  childEnvFor,
  srtFilesystemFor,
  srtNetworkConfigFor,
} from '../../src/sandbox/backend-srt.js';
import { sensitivePaths } from '../../src/sandbox/sensitive-paths.js';
import type { SandboxNetworkPolicy } from '../../src/sandbox/types.js';
const paths = resolvePaths('/tmp/kepcup-policy-test');

function policyFor(network: SandboxNetworkPolicy) {
  return buildSandboxPolicy({
    platform: process.platform,
    paths,
    workspacePath: workspace(),
    network,
  });
}

function workspace(): string {
  return path.join(paths.home, 'bots', 'bot_1', 'workspaces', 'conv_1');
}

describe('buildSandboxPolicy commandEnv', () => {
  it('插件命令环境进入 policy.env，宿主缓存 / PATH 变量不可被插件覆盖', () => {
    const policy = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'open', allowDomains: [] },
      commandEnv: {
        MINERU_TOKEN: 'tok-value',
        PIP_CACHE_DIR: '/plugin/should/not/win',
        PATH: '/plugin/should/not/win',
      },
    });
    expect(policy.env.MINERU_TOKEN).toBe('tok-value');
    expect(policy.env.PIP_CACHE_DIR).toBe(paths.cachePipDir);
    expect(policy.env.PATH).not.toBe('/plugin/should/not/win');
    // PATH 由 toolchain 前缀 / 父进程 PATH 组装（commandEnv 的覆盖被丢弃）。
    expect((policy.env.PATH ?? '').length).toBeGreaterThan(0);
    // 未声明 commandEnv 的策略不带插件变量。
    const plain = policyFor({ mode: 'open', allowDomains: [] });
    expect(plain.env.MINERU_TOKEN).toBeUndefined();
  });
});

describe('buildSandboxPolicy', () => {
  it('marks the workspace and app caches read-write, never the tmpdir ancestor', () => {
    const policy = policyFor({ mode: 'open', allowDomains: [] });
    expect(policy.readWrite).toContain(workspace());
    expect(policy.readWrite).toContain(paths.cacheNpmDir);
    // os.tmpdir() is an ancestor of the data home in tests; allowing it would
    // un-do the data-home deny in the sandbox profile. srt manages TMPDIR
    // itself.
    expect(policy.readWrite).not.toContain(os.tmpdir());
    expect(policy.readWrite).toContain(paths.cachePipDir);
    expect(policy.readWrite).toContain(paths.cacheXdgDir);
    expect(policy.readWrite).toContain(paths.cacheCargoDir);
    expect(policy.readWrite).toContain(paths.cacheUvDir);
    expect(policy.readWrite).toContain(paths.cachePycacheDir);
  });

  it('reads the whole machine but denies the data home and every sensitive location (D140-2)', () => {
    const policy = policyFor({ mode: 'open', allowDomains: [] });
    // D140-2 read-wide: the canonical user home itself is NOT denied anymore
    // — ~/Documents, shell history and other checkouts are readable, matching
    // the file tools. Only the data home and the sensitive list stay denied.
    expect(policy.denyRead).not.toContain(canonicalPath(os.homedir()));
    expect(policy.denyRead).toContain(paths.home);
    for (const sensitive of sensitivePaths(process.platform)) {
      expect(policy.denyRead).toContain(sensitive);
    }
    // The workspace is writable as before.
    expect(policy.readWrite).toContain(workspace());
  });

  it.skipIf(process.platform === 'win32')(
    'keeps a real toolchain root read-only when it exists',
    () => {
      const policy = policyFor({ mode: 'open', allowDomains: [] });
      // /usr exists on macOS and Linux CI runners.
      expect(policy.readOnly).toContain('/usr');
    },
  );

  it('merges effective grants into readWrite/readOnly (P03)', () => {
    const writeGrant = {
      id: 'grt_w',
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/granted-write',
      access: 'write' as const,
      duration: 'once' as const,
      runId: null,
      approvalId: null,
      createdAt: 0,
      revokedAt: null,
    };
    const readGrant = {
      ...writeGrant,
      id: 'grt_r',
      path: '/tmp/granted-read',
      access: 'read' as const,
    };
    const policy = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'none', allowDomains: [] },
      grants: [writeGrant, readGrant],
    });
    expect(policy.readWrite).toContain('/tmp/granted-write');
    expect(policy.readWrite).not.toContain('/tmp/granted-read');
    expect(policy.readOnly).toContain('/tmp/granted-read');
  });

  it('read-only run (D75): workspace, leased workdir and write grants are all read-only', () => {
    const writeGrant = {
      id: 'grt_w',
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/granted-write',
      access: 'write' as const,
      duration: 'conversation' as const,
      runId: null,
      approvalId: null,
      createdAt: 0,
      revokedAt: null,
    };
    const input = {
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'none' as const, allowDomains: [] },
      grants: [writeGrant],
      workdir: { path: '/tmp/ro-workdir', hasLease: true, denyReadGlobs: [] },
    };
    const writable = buildSandboxPolicy(input);
    expect(writable.readWrite).toEqual(
      expect.arrayContaining([workspace(), '/tmp/ro-workdir', '/tmp/granted-write']),
    );

    const policy = buildSandboxPolicy({ ...input, readOnlyRun: true });
    for (const dir of [workspace(), '/tmp/ro-workdir', '/tmp/granted-write']) {
      expect(policy.readWrite).not.toContain(dir);
      expect(policy.readOnly).toContain(dir);
    }
    // Still readable (the machine is readable by default) and the app caches
    // stay writable (package-manager caches, not user files).
    expect(policy.denyRead).not.toContain(workspace());
    expect(policy.readWrite).toContain(paths.cacheNpmDir);
    expect(policy.readWrite).toContain(paths.cachePycacheDir);
    expect(policy.readWrite).toContain(paths.cacheUvDir);
  });

  it('mounts multiple bound workdirs independently by their own lease state and protect rules', () => {
    const policy = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'none', allowDomains: [] },
      workdirs: [
        {
          path: '/tmp/multi-primary',
          hasLease: true,
          denyReadGlobs: ['/tmp/multi-primary/**/.env'],
          allowReadGlobs: ['/tmp/multi-primary/.env.example'],
        },
        {
          path: '/tmp/multi-extra',
          hasLease: false,
          denyReadGlobs: ['/tmp/multi-extra/secret.txt'],
          allowReadGlobs: ['/tmp/multi-extra/.env.example'],
        },
      ],
    });
    // Leased primary writable, unleased extra read-only.
    expect(policy.readWrite).toContain('/tmp/multi-primary');
    expect(policy.readWrite).not.toContain('/tmp/multi-extra');
    expect(policy.readOnly).toContain('/tmp/multi-extra');
    // Each workdir keeps its own protect/allow globs.
    expect(policy.denyRead).toContain('/tmp/multi-primary/**/.env');
    expect(policy.denyRead).toContain('/tmp/multi-extra/secret.txt');
    expect(policy.denyRead).not.toContain('/tmp/multi-extra/**/.env');
    expect(policy.readOnly).toContain('/tmp/multi-primary/.env.example');
    expect(policy.readOnly).toContain('/tmp/multi-extra/.env.example');
    // Dedupes the legacy primary field repeated in `workdirs`.
    const deduped = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'none', allowDomains: [] },
      workdir: { path: '/tmp/multi-primary', hasLease: false, denyReadGlobs: [] },
      workdirs: [{ path: '/tmp/multi-primary', hasLease: false, denyReadGlobs: [] }],
    });
    expect(deduped.readOnly.filter((entry) => entry === '/tmp/multi-primary')).toHaveLength(1);
  });

  it('removes a granted path from denyRead (policy level)', () => {
    // The data home is always in denyRead; at the policy layer a covering
    // grant removes it (the gateway never creates such a grant for the data
    // home — this pins the denyRead filtering logic itself).
    const preGrant = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'none', allowDomains: [] },
    });
    expect(preGrant.denyRead).toContain(paths.home);
    const postGrant = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'none', allowDomains: [] },
      grants: [
        {
          id: 'grt_s',
          botId: 'bot_1',
          conversationId: 'conv_1',
          path: paths.home,
          access: 'read',
          duration: 'once',
          runId: null,
          approvalId: null,
          createdAt: 0,
          revokedAt: null,
        },
      ],
    });
    expect(postGrant.denyRead).not.toContain(paths.home);
    expect(postGrant.readOnly).toContain(paths.home);
  });

  it('points package-manager caches at the app cache directory', () => {
    const policy = policyFor({ mode: 'open', allowDomains: [] });
    expect(policy.env['npm_config_cache']).toBe(paths.cacheNpmDir);
    expect(policy.env['PIP_CACHE_DIR']).toBe(paths.cachePipDir);
    expect(policy.env['XDG_CACHE_HOME']).toBe(paths.cacheXdgDir);
    expect(policy.env['CARGO_HOME']).toBe(paths.cacheCargoDir);
    expect(policy.env['UV_CACHE_DIR']).toBe(paths.cacheUvDir);
    // Never the user's real caches (PATH carries the host lookup path and is
    // exempt; every other entry is an app-cache path).
    for (const [name, value] of Object.entries(policy.env)) {
      if (name === 'PATH') continue;
      expect(value.startsWith(paths.home + path.sep)).toBe(true);
      expect(value).not.toContain(os.homedir());
    }
  });

  it('prefixes PATH with installed toolchain bin dirs and exposes the toolchains root read-only (P06)', () => {
    // Policy only lists the toolchains root when it exists (created at startup).
    mkdirSync(paths.toolchainsDir, { recursive: true });
    const prefix = ['/tc/uv', '/tc/node/bin'].join(path.delimiter);
    const policy = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'open', allowDomains: [] },
      toolchainPathPrefix: prefix,
      toolchainsRoot: paths.toolchainsDir,
    });
    expect(policy.env['PATH']).toBe(`${prefix}${path.delimiter}${process.env.PATH ?? ''}`);
    // The toolchains root lives under the denied data home and is re-exposed
    // read-only (srt read model: deny-then-allow, last match wins).
    expect(policy.readOnly).toContain(paths.toolchainsDir);
    const without = buildSandboxPolicy({
      platform: process.platform,
      paths,
      workspacePath: workspace(),
      network: { mode: 'open', allowDomains: [] },
    });
    expect(without.env['PATH']).toBe(process.env.PATH ?? '');
    // Default wiring: the existing toolchains root stays read-only even
    // without an explicit prefix (production always has the dir).
    expect(without.readOnly).toContain(paths.toolchainsDir);
  });

  it('builds the sandbox child environment from the host allowlist plus policy env', () => {
    const child = childEnvFor(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/u',
        SECRET_TOKEN: 'leak-me',
        APP_SUPER_SECRET: 'leak-me-too',
      },
      { npm_config_cache: paths.cacheNpmDir },
    );
    expect(child['PATH']).toBe('/usr/bin:/bin');
    expect(child['HOME']).toBe('/home/u');
    expect(child['npm_config_cache']).toBe(paths.cacheNpmDir);
    expect(Object.keys(child)).not.toContain('SECRET_TOKEN');
    expect(Object.keys(child)).not.toContain('APP_SUPER_SECRET');
  });

  it('keeps no ~/.CFUserTextEncoding re-allow and never denies the home (D140-2)', () => {
    // The re-allow existed only because the home was denied; with the whole
    // machine readable the file is readable along with the rest of the home.
    const home = canonicalPath(os.homedir());
    for (const platform of ['darwin', 'linux'] as const) {
      const policy = buildSandboxPolicy({
        platform,
        paths,
        workspacePath: workspace(),
        network: { mode: 'none', allowDomains: [] },
      });
      expect(policy.readOnly.some((entry) => entry.endsWith('.CFUserTextEncoding'))).toBe(false);
      expect(policy.readWrite.some((entry) => entry.endsWith('.CFUserTextEncoding'))).toBe(false);
      expect(policy.denyRead).not.toContain(home);
    }
  });

  it('pins srt default convenience write paths closed in denyWrite (D140-2)', () => {
    const home = canonicalPath(os.homedir());
    const policy = policyFor({ mode: 'none', allowDomains: [] });
    const filesystem = srtFilesystemFor(policy);
    // srt's getDefaultWritePaths auto-allows ~/.npm/_logs and ~/.claude/debug
    // once the home is not read-denied; the write surface must stay
    // byte-for-byte what it was, so both are denied explicitly.
    expect(filesystem.denyWrite).toEqual([
      path.join(home, '.npm', '_logs'),
      path.join(home, '.claude', 'debug'),
    ]);
    expect(filesystem.allowWrite).toBe(policy.readWrite);
    expect(filesystem.allowRead).toEqual([...policy.readOnly, ...policy.readWrite]);
    expect(filesystem.denyRead).toBe(policy.denyRead);
  });
});

describe('D123 write-domain narrowing', () => {
  const base = {
    platform: process.platform,
    paths,
    workspacePath: workspace(),
    network: { mode: 'open', allowDomains: [] } as SandboxNetworkPolicy,
  };
  const workdir = { path: '/tmp/kepcup-policy-test/proj', hasLease: true, denyReadGlobs: [] };

  it('narrows a workspace-rooted domain to the declared dirs', () => {
    const policy = buildSandboxPolicy({
      ...base,
      writeDomain: { root: workspace(), patterns: ['apps/**'] },
    });
    expect(policy.readWrite).toContain(path.join(workspace(), 'apps'));
    expect(policy.readWrite).not.toContain(workspace());
    expect(policy.readOnly).toContain(workspace());
  });

  it('makes the workspace read-only when the domain is rooted in the workdir', () => {
    const policy = buildSandboxPolicy({
      ...base,
      workdir,
      writeDomain: { root: workdir.path, patterns: ['apps/**'] },
    });
    expect(policy.readWrite).toContain(path.join(workdir.path, 'apps'));
    expect(policy.readWrite).not.toContain(workdir.path);
    expect(policy.readWrite).not.toContain(workspace());
    expect(policy.readOnly).toContain(workspace());
  });

  it('keeps the whole roots when a pattern is not expressible as a directory', () => {
    const policy = buildSandboxPolicy({
      ...base,
      workdir,
      writeDomain: { root: workdir.path, patterns: ['*.md'] },
    });
    expect(policy.readWrite).toContain(workdir.path);
    expect(policy.readWrite).toContain(workspace());
  });
});

describe('D140-4 worktree (two-root) policy', () => {
  const base = {
    platform: process.platform,
    paths,
    workspacePath: workspace(),
    network: { mode: 'open', allowDomains: [] } as SandboxNetworkPolicy,
  };
  const workdir = {
    path: '/tmp/kepcup-policy-test/proj',
    // The task's lease is keyed on the tree, not the workdir.
    hasLease: false,
    denyReadGlobs: ['/tmp/kepcup-policy-test/proj/.env', '/tmp/kepcup-policy-test/proj/**/.env'],
  };
  const taskWorktree = {
    path: '/tmp/kepcup-policy-test/.worktree/proj-3f9a1c2d',
    gitWorktreeMeta: '/tmp/kepcup-policy-test/proj/.git/worktrees/proj-3f9a1c2d',
    gitObjectsDir: '/tmp/kepcup-policy-test/proj/.git/objects',
    denyReadGlobs: [
      '/tmp/kepcup-policy-test/.worktree/proj-3f9a1c2d/.env',
      '/tmp/kepcup-policy-test/.worktree/proj-3f9a1c2d/**/.env',
    ],
  };

  it('makes the tree and its precise .git subtrees writable, the workdir read-only', () => {
    const policy = buildSandboxPolicy({ ...base, workdir, taskWorktree });
    expect(policy.readWrite).toContain(taskWorktree.path);
    expect(policy.readWrite).toContain(taskWorktree.gitWorktreeMeta);
    expect(policy.readWrite).toContain(taskWorktree.gitObjectsDir);
    expect(policy.readWrite).not.toContain(workdir.path);
    expect(policy.readOnly).toContain(workdir.path);
    // The workdir's whole .git is NOT opened by the worktree entries.
    expect(policy.readWrite).not.toContain('/tmp/kepcup-policy-test/proj/.git');
    expect(policy.readWrite).not.toContain('/tmp/kepcup-policy-test/proj/.git/config');
  });

  it('re-applies the workdir protect globs anchored at the tree root', () => {
    const policy = buildSandboxPolicy({ ...base, workdir, taskWorktree });
    expect(policy.denyRead).toContain('/tmp/kepcup-policy-test/.worktree/proj-3f9a1c2d/.env');
    expect(policy.denyRead).toContain('/tmp/kepcup-policy-test/.worktree/proj-3f9a1c2d/**/.env');
    // The workdir's own globs stay in place too (the dir remains readable).
    expect(policy.denyRead).toContain('/tmp/kepcup-policy-test/proj/.env');
    // Sibling trees under the same home are other tasks' private areas; the
    // task's own tree re-opens itself through readWrite (deny-then-allow).
    expect(policy.denyRead).toContain('/tmp/kepcup-policy-test/.worktree');
    expect(policy.readWrite).toContain(taskWorktree.path);
  });

  it('narrows a tree-rooted write domain to its expressible dirs', () => {
    const policy = buildSandboxPolicy({
      ...base,
      workdir,
      taskWorktree,
      writeDomain: { root: taskWorktree.path, patterns: ['apps/**'] },
    });
    expect(policy.readWrite).toContain(path.join(taskWorktree.path, 'apps'));
    expect(policy.readWrite).toContain(taskWorktree.gitWorktreeMeta);
    expect(policy.readWrite).not.toContain(taskWorktree.path);
    expect(policy.readWrite).not.toContain(workspace());
  });

  it('keeps a read-only run read-only (no tree write mount) but keeps the read denies', () => {
    const policy = buildSandboxPolicy({ ...base, workdir, taskWorktree, readOnlyRun: true });
    expect(policy.readWrite).not.toContain(taskWorktree.path);
    expect(policy.readWrite).not.toContain(taskWorktree.gitWorktreeMeta);
    // A read-only subagent still reads the tree (re-opened inside the denied
    // home) and the protect rules follow it in.
    expect(policy.readOnly).toContain(taskWorktree.path);
    expect(policy.denyRead).toContain('/tmp/kepcup-policy-test/.worktree/proj-3f9a1c2d/.env');
    expect(policy.denyRead).toContain('/tmp/kepcup-policy-test/.worktree');
  });
});

describe('macOS startup sandbox allowances', () => {
  it('inserts kern.iossupportversion and vfs.disk-space info into a seatbelt profile once', () => {
    const profile = [
      '(version 1)',
      '(deny default)',
      '(allow sysctl-read',
      '  (sysctl-name "kern.osproductversion")',
      ')',
      '(allow distributed-notification-post)',
    ].join('\n');
    const wrapped = `/usr/bin/sandbox-exec -p '${profile}' /bin/bash -c true`;
    const once = allowMacosStartupSysctls(wrapped);
    expect(once).toContain('(sysctl-name "kern.iossupportversion")');
    // macOS 的真实 OID 是 iossupportversion（两个 s）；拼错的旧名字不得出现。
    expect(once).not.toContain('(sysctl-name "kern.iosupportversion")');
    expect(once.split('kern.iossupportversion').length - 1).toBe(1);
    expect(once.indexOf('kern.iossupportversion')).toBeGreaterThan(
      once.indexOf('kern.osproductversion'),
    );
    expect(once).toContain('(allow system-info (info-type "vfs.disk-space"))');
    expect(once.split('(info-type "vfs.disk-space")').length - 1).toBe(1);
    expect(once.indexOf('(info-type "vfs.disk-space")')).toBeLessThan(
      once.indexOf('(allow distributed-notification-post)'),
    );
    expect(allowMacosStartupSysctls(once)).toBe(once);
    expect(allowMacosStartupSysctls('bwrap --ro-bind / / true')).toBe('bwrap --ro-bind / / true');
  });

  it('ignores profile-like text in the user command instead of patching the command', () => {
    const profile = [
      '(version 1)',
      '(deny default)',
      '(allow sysctl-read',
      '  (sysctl-name "kern.osproductversion")',
      ')',
      '(allow distributed-notification-post)',
    ].join('\n');
    const command = `echo '(info-type "vfs.disk-space") kern.iossupportversion'`;
    const wrapped = `/usr/bin/sandbox-exec -p '${profile}' /bin/bash -c '${command.replace(/'/g, `'"'"'`)}'`;
    const patched = allowMacosStartupSysctls(wrapped);
    expect(patched).toContain('(sysctl-name "kern.iossupportversion")');
    expect(patched).toContain('(allow system-info (info-type "vfs.disk-space"))');
    expect(patched.endsWith(`-c '${command.replace(/'/g, `'"'"'`)}'`)).toBe(true);
    // bwrap looks nothing like sandbox-exec; leave it byte-for-byte unchanged.
    const bwrap = `bwrap --ro-bind / / -- /bin/bash -c 'echo /usr/bin/sandbox-exec -p'`;
    expect(allowMacosStartupSysctls(bwrap)).toBe(bwrap);
  });
});

describe('srt network config mapping', () => {
  const denied = alwaysDeniedAddresses();
  const { domains: deniedDomains } = alwaysDeniedDomainEntries();

  it('denies loopback, RFC1918, link-local and metadata addresses in every mode', () => {
    for (const group of [
      '127.0.0.0/8',
      '10.0.0.0/8',
      '172.16.0.0/12',
      '192.168.0.0/16',
      '169.254.0.0/16',
    ]) {
      expect(denied).toContain(group);
    }
    expect(denied).toContain('localhost');
    expect(denied).toContain('::1');
    expect(denied).toContain('100.100.100.200'); // Alibaba metadata
    expect(denied).toContain('168.63.129.16'); // Azure WireServer
  });

  it('splits hostname entries out of the resolved-address list', () => {
    const { domains, resolvedAddresses } = alwaysDeniedDomainEntries();
    expect(domains).toContain('localhost');
    expect(resolvedAddresses).not.toContain('localhost');
    expect(resolvedAddresses).toContain('192.168.0.0/16');
  });

  it('configures none mode as a strict empty allowlist', () => {
    const config = srtNetworkConfigFor(policyFor({ mode: 'none', allowDomains: [] }));
    expect(config.allowedDomains).toEqual([]);
    expect(config.strictAllowlist).toBe(true);
    expect(config.allowLocalBinding).toBe(false);
    expect(config.deniedDomains).toEqual(deniedDomains);
    expect(config.deniedResolvedAddresses).toEqual(denied.filter((entry) => entry !== 'localhost'));
  });

  it('configures allowlist mode with the profile domains', () => {
    const config = srtNetworkConfigFor(
      policyFor({ mode: 'allowlist', allowDomains: ['example.com', '*.github.com'] }),
    );
    expect(config.allowedDomains).toEqual(['example.com', '*.github.com']);
    expect(config.strictAllowlist).toBe(true);
  });

  it('configures open mode to fall through to the always-allow callback', () => {
    const config = srtNetworkConfigFor(policyFor({ mode: 'open', allowDomains: [] }));
    expect(config.allowedDomains).toEqual([]);
    expect(config.strictAllowlist).toBe(false);
    expect(config.deniedDomains).toEqual(deniedDomains);
  });
});
