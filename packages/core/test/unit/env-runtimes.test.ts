import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { environmentListOutputSchema, envRuntimeStatusSchema } from '@kepcup/shared';
import { EnvManager, type EnvManagerDeps } from '../../src/env/manager.js';
import {
  LoginShellPathProbe,
  isExecutableFile,
  isNodeExecutableName,
  parseLoginShellPath,
  probeRuntimeVersion,
  resolveCustomExecutable,
  resolveSystemRuntime,
  runtimeExtraDirs,
  systemRuntimeResolution,
} from '../../src/env/runtimes.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tmp(prefix = 'env-runtimes-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** 写入一个可执行占位运行时（默认内容为空文件，可执行位置 755）。 */
async function fakeExe(file: string, script = ''): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, script);
  await chmod(file, 0o755);
  return file;
}

interface Row {
  id: string;
  item: string;
  version: string;
  rel_path: string;
  size_bytes: number | null;
  status: 'installing' | 'installed' | 'failed' | 'removed';
  requested_by: string | null;
  approval_id: string | null;
  installed_at: number | null;
  last_used_at: number | null;
}

function installedRow(item: string, version: string): Row {
  return {
    id: `env_${item}`,
    item,
    version,
    rel_path: `${item}/${version}`,
    size_bytes: null,
    status: 'installed',
    requested_by: null,
    approval_id: null,
    installed_at: 1,
    last_used_at: null,
  };
}

function fakeDb(rows: Row[]) {
  return {
    prepare(sql: string) {
      return {
        get: async (...params: unknown[]) => {
          if (sql.includes("status in ('installed', 'installing')")) {
            return rows.find(
              (row) =>
                row.item === params[0] &&
                (row.status === 'installed' || row.status === 'installing'),
            );
          }
          return undefined;
        },
        all: async () => (sql.includes('from env_installs order by') ? rows : []),
        run: async () => ({ changes: 0 }),
      };
    },
  };
}

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} } as never;

interface RigOptions {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  runtimePath?: string;
  customNodePath?: string;
  rows?: Row[];
  shellProbe?: { get(): Promise<string | null>; invalidate(): void };
  probeRuntimeVersion?: (command: string) => string | null;
  settingsGet?: () => Promise<unknown>;
}

async function makeRig(options: RigOptions = {}) {
  const home = await tmp();
  const toolchainsDir = path.join(home, 'toolchains');
  const rows = options.rows ?? [];
  const deps = {
    db: fakeDb(rows),
    paths: { home, toolchainsDir } as never,
    clock: { now: () => 1000 } as never,
    logger: silentLogger,
    approvals: {} as never,
    bots: {} as never,
    conversations: {} as never,
    publish: () => {},
    catalog: [],
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    runtimePath: options.runtimePath ?? options.env?.PATH ?? '/nonexistent-dir',
    ...(options.shellProbe !== undefined ? { loginShellProbe: options.shellProbe } : {}),
    ...(options.probeRuntimeVersion !== undefined
      ? { probeRuntimeVersion: options.probeRuntimeVersion }
      : {}),
    ...(options.customNodePath !== undefined || options.settingsGet !== undefined
      ? {
          settings: {
            get: options.settingsGet ?? (async () => ({ customNodePath: options.customNodePath })),
          },
        }
      : {}),
  } as unknown as EnvManagerDeps;
  const manager = new EnvManager(deps);
  return { manager, home, toolchainsDir, rows };
}

// 运行时探测的单元用例大量依赖 POSIX 语义（chmod 可执行位、'/' 与 ':' 分隔的 PATH、
// #!/bin/sh 占位脚本）；Windows 宿主上这些前提不成立，按平台跳过（Windows 适配见下个版本）。
describe.skipIf(process.platform === 'win32')('runtime candidate validation', () => {
  it('accepts regular executable files and rejects directories / non-executable / broken symlinks', async () => {
    const dir = await tmp();
    const good = await fakeExe(path.join(dir, 'good'));
    expect(isExecutableFile(good)).toBe(true);

    await mkdir(path.join(dir, 'dir'));
    expect(isExecutableFile(path.join(dir, 'dir'))).toBe(false);

    await writeFile(path.join(dir, 'plain'), '');
    await chmod(path.join(dir, 'plain'), 0o644);
    expect(isExecutableFile(path.join(dir, 'plain'))).toBe(false);

    await symlink(path.join(dir, 'missing-target'), path.join(dir, 'broken'));
    expect(isExecutableFile(path.join(dir, 'broken'))).toBe(false);

    const validLink = path.join(dir, 'link');
    await symlink(good, validLink);
    expect(isExecutableFile(validLink)).toBe(true);
  });

  it('resolveCustomExecutable requires an absolute path to an executable node file', async () => {
    const dir = await tmp();
    const good = await fakeExe(path.join(dir, 'node'));
    expect(resolveCustomExecutable(`  ${good}  `)).toBe(path.resolve(good));
    expect(resolveCustomExecutable('node')).toBeNull();
    expect(resolveCustomExecutable('./node')).toBeNull();
    expect(resolveCustomExecutable(path.join(dir, 'nope'))).toBeNull();
    expect(resolveCustomExecutable(path.join(dir))).toBeNull();
    expect(resolveCustomExecutable('')).toBeNull();
    // nodejs（Debian 等）与 .exe 也接受
    expect(isNodeExecutableName('/usr/bin/nodejs')).toBe(true);
    expect(isNodeExecutableName('C:\\Program Files\\nodejs\\node.exe')).toBe(true);
    const nodejs = await fakeExe(path.join(dir, 'nodejs'));
    expect(resolveCustomExecutable(nodejs)).toBe(path.resolve(nodejs));
  });

  it('rejects executables that are not node (/usr/bin/python3, /bin/ls, arbitrary wrappers)', async () => {
    const dir = await tmp();
    const python = await fakeExe(path.join(dir, 'python3'));
    const ls = await fakeExe(path.join(dir, 'ls'));
    const wrapper = await fakeExe(path.join(dir, 'my-node-wrapper'));
    expect(isExecutableFile(python)).toBe(true);
    expect(resolveCustomExecutable(python)).toBeNull();
    expect(resolveCustomExecutable(ls)).toBeNull();
    expect(resolveCustomExecutable(wrapper)).toBeNull();
  });
});

describe('version-manager directories (fake HOME)', () => {
  it('finds node under nvm versions, preferring the highest version', async () => {
    const home = await tmp();
    await fakeExe(path.join(home, '.nvm', 'versions', 'node', 'v18.20.0', 'bin', 'node'));
    const newest = await fakeExe(
      path.join(home, '.nvm', 'versions', 'node', 'v22.11.0', 'bin', 'node'),
    );
    const found = systemRuntimeResolution('node', {
      platform: 'linux',
      path: '/nonexistent-dir',
      homeDir: home,
    });
    expect(found).toEqual({ command: path.resolve(newest), version: null });
  });

  it.each([
    ['~/.local/bin', ['.local', 'bin']],
    ['~/bin', ['bin']],
    [
      'fnm (macOS)',
      ['Library', 'Application Support', 'fnm', 'node-versions', 'v21.0.0', 'installation', 'bin'],
    ],
    ['fnm (Linux)', ['.local', 'share', 'fnm', 'node-versions', 'v21.0.0', 'installation', 'bin']],
    ['volta', ['.volta', 'bin']],
    ['asdf shims', ['.asdf', 'shims']],
    ['mise shims', ['.local', 'share', 'mise', 'shims']],
    ['nodenv', ['.nodenv', 'versions', 'v20.0.0', 'bin']],
  ])('finds node in %s', async (_label, segments) => {
    const home = await tmp();
    const exe = await fakeExe(path.join(home, ...segments, 'node'));
    const found = systemRuntimeResolution('node', {
      platform: 'linux',
      path: '/nonexistent-dir',
      homeDir: home,
    });
    expect(found).toEqual({ command: path.resolve(exe), version: null });
  });

  it('prefers the nvm default alias version, then falls back to descending version order', async () => {
    const home = await tmp();
    const v18 = await fakeExe(
      path.join(home, '.nvm', 'versions', 'node', 'v18.20.0', 'bin', 'node'),
    );
    await fakeExe(path.join(home, '.nvm', 'versions', 'node', 'v22.11.0', 'bin', 'node'));
    await fakeExe(path.join(home, '.nvm', 'versions', 'node', 'v24.1.0', 'bin', 'node'));
    const nvmDirs = (): string[] =>
      runtimeExtraDirs({ platform: 'linux', homeDir: home }).filter((dir) =>
        dir.includes(`${path.sep}.nvm${path.sep}`),
      );
    // 没有 default 别名：最高版本在前
    expect(nvmDirs()[0]).toBe(path.join(home, '.nvm', 'versions', 'node', 'v24.1.0', 'bin'));
    // default 指向 v18（完整版本号）：与终端里 nvm use 的版本一致
    await mkdir(path.join(home, '.nvm', 'alias'), { recursive: true });
    await writeFile(path.join(home, '.nvm', 'alias', 'default'), 'v18.20.0\n');
    expect(nvmDirs()[0]).toBe(path.dirname(v18));
    // 主版本号别名（22 → v22.11.0）
    await writeFile(path.join(home, '.nvm', 'alias', 'default'), '22\n');
    expect(nvmDirs()[0]).toBe(path.join(home, '.nvm', 'versions', 'node', 'v22.11.0', 'bin'));
    // 解析不了的别名（lts/*）：回退最高版本
    await writeFile(path.join(home, '.nvm', 'alias', 'default'), 'lts/*\n');
    expect(nvmDirs()[0]).toBe(path.join(home, '.nvm', 'versions', 'node', 'v24.1.0', 'bin'));
  });

  it('orders Homebrew node dirs newest first (unversioned node, then node@N descending)', async () => {
    const home = await tmp();
    const opt = await tmp();
    await fakeExe(path.join(opt, 'node@18', 'bin', 'node'));
    await fakeExe(path.join(opt, 'node@22', 'bin', 'node'));
    const homebrew = (): string[] =>
      runtimeExtraDirs({ platform: 'darwin', homeDir: home, homebrewOptDir: opt }).filter((dir) =>
        dir.startsWith(opt),
      );
    expect(homebrew()).toEqual([
      path.join(opt, 'node@22', 'bin'),
      path.join(opt, 'node@18', 'bin'),
    ]);
    await fakeExe(path.join(opt, 'node', 'bin', 'node'));
    expect(homebrew()[0]).toBe(path.join(opt, 'node', 'bin'));
  });

  it('does not append version-manager dirs when an explicit PATH is given without homeDir', async () => {
    const home = await tmp();
    await fakeExe(path.join(home, '.local', 'bin', 'node'));
    const dirs = runtimeExtraDirs({ platform: 'linux', homeDir: home });
    expect(dirs).toContain(path.join(home, '.local', 'bin'));

    const found = systemRuntimeResolution('node', {
      platform: 'linux',
      path: '/nonexistent-dir',
    });
    // 旧的 PATH-only 语义保留：显式 path 不传 homeDir 时不扫版本管理器目录
    expect(found).toBeNull();
    expect(
      systemRuntimeResolution('node', { platform: 'linux', path: '', homeDir: null }),
    ).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('skips invalid candidates and keeps scanning', async () => {
    const dir = await tmp();
    const bad = path.join(dir, 'bad');
    const good = path.join(dir, 'good');
    await mkdir(path.join(bad, 'node'), { recursive: true }); // 目录
    await writeFile(path.join(dir, 'noexec-placeholder'), '');
    await fakeExe(path.join(good, 'node'));

    const found = systemRuntimeResolution('node', {
      platform: 'linux',
      path: `${bad}:${good}`,
      homeDir: null,
    });
    expect(found).toEqual({ command: path.resolve(path.join(good, 'node')), version: null });
  });
});

describe('login shell PATH probe', () => {
  it('parses the PATH marker out of shell output with banners', () => {
    expect(
      parseLoginShellPath('welcome\n__KEPCUP_PATH__/Users/me/.nvm/bin:/usr/bin__END__\nbye'),
    ).toBe('/Users/me/.nvm/bin:/usr/bin');
    expect(parseLoginShellPath('no marker')).toBeNull();
    expect(parseLoginShellPath('__KEPCUP_PATH____END__')).toBeNull();
  });

  it('caches the probed PATH and invalidates on demand', async () => {
    let calls = 0;
    const probe = new LoginShellPathProbe({
      platform: 'darwin',
      env: { SHELL: '/bin/zsh', PATH: '/usr/bin' },
      runShell: async () => {
        calls += 1;
        return '__KEPCUP_PATH__/opt/node/bin__END__';
      },
    });
    expect(await probe.get()).toBe('/opt/node/bin');
    expect(await probe.get()).toBe('/opt/node/bin');
    expect(calls).toBe(1);
    probe.invalidate();
    expect(await probe.get()).toBe('/opt/node/bin');
    expect(calls).toBe(2);
  });

  it('silently returns null on shell failure / timeout and caches it', async () => {
    let calls = 0;
    const failing = new LoginShellPathProbe({
      platform: 'linux',
      timeoutMs: 20,
      runShell: async () => {
        calls += 1;
        throw new Error('shell missing');
      },
    });
    expect(await failing.get()).toBeNull();
    expect(await failing.get()).toBeNull();
    expect(calls).toBe(1);

    const hanging = new LoginShellPathProbe({
      platform: 'linux',
      timeoutMs: 20,
      runShell: () => new Promise<string | null>(() => {}),
    });
    const started = Date.now();
    expect(await hanging.get()).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('invalidate() during an in-flight probe does not let the stale result overwrite the cache', async () => {
    const gates: Array<(value: string | null) => void> = [];
    const probe = new LoginShellPathProbe({
      platform: 'linux',
      runShell: () => new Promise<string | null>((resolve) => gates.push(resolve)),
    });
    const stale = probe.get();
    expect(gates).toHaveLength(1);
    probe.invalidate();
    const fresh = probe.get();
    expect(gates).toHaveLength(2);
    // 新探测先返回 → 写缓存
    gates[1]!('__KEPCUP_PATH__/new/bin__END__');
    await expect(fresh).resolves.toBe('/new/bin');
    // 旧探测晚到：调用方拿到自己的结果，但不得覆盖缓存
    gates[0]!('__KEPCUP_PATH__/old/bin__END__');
    await expect(stale).resolves.toBe('/old/bin');
    expect(await probe.get()).toBe('/new/bin');
    expect(gates).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))(
    'real spawn timeout kills the whole process group (rc children do not survive)',
    async () => {
      const home = await tmp();
      const dir = await tmp();
      const marker = path.join(dir, 'marker');
      // 登录 rc：后台子进程 0.8s 后写 marker；shell 主进程被慢命令拖住 → 触发超时
      await writeFile(
        path.join(home, '.bash_profile'),
        `sh -c 'sleep 0.8; echo alive > "$KEPCUP_TEST_MARKER"' >/dev/null 2>&1 &\nsleep 3\n`,
      );
      const probe = new LoginShellPathProbe({
        platform: 'darwin',
        timeoutMs: 300,
        env: { SHELL: '/bin/bash', HOME: home, KEPCUP_TEST_MARKER: marker },
      });
      expect(await probe.get()).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 1300));
      // 只杀 shell 主进程时后台子进程会存活并写出 marker（重要项 1 的原缺陷）
      expect(existsSync(marker)).toBe(false);
    },
    10_000,
  );

  it('does not spawn a shell on win32', async () => {
    let calls = 0;
    const probe = new LoginShellPathProbe({
      platform: 'win32',
      runShell: async () => {
        calls += 1;
        return 'x';
      },
    });
    expect(await probe.get()).toBeNull();
    expect(calls).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('resolveSystemRuntime falls back to the login shell PATH when static scan misses', async () => {
    const shellDir = await tmp();
    const exe = await fakeExe(path.join(shellDir, 'node'));
    const probe = new LoginShellPathProbe({
      platform: 'linux',
      runShell: async () => `__KEPCUP_PATH__${shellDir}__END__`,
    });
    const resolved = await resolveSystemRuntime('node', {
      platform: 'linux',
      path: '/nonexistent-dir',
      homeDir: null,
      shellProbe: probe,
    });
    expect(resolved).toEqual({ command: path.resolve(exe), version: null, source: 'system' });
  });
});

describe.skipIf(process.platform === 'win32')('EnvManager runtime resolution', () => {
  it('prefers custom path > managed toolchain > system / login shell', async () => {
    const customDir = await tmp();
    const custom = await fakeExe(path.join(customDir, 'node'));
    const systemDir = await tmp();
    const system = await fakeExe(path.join(systemDir, 'node'));

    const { manager, toolchainsDir } = await makeRig({
      platform: 'linux',
      env: { PATH: systemDir },
      customNodePath: custom,
      rows: [installedRow('node', '24.1.0')],
      shellProbe: { get: async () => null, invalidate: () => {} },
    });
    const managedBin = await fakeExe(path.join(toolchainsDir, 'node', '24.1.0', 'bin', 'node'));
    expect(await manager.resolveRuntime('node')).toEqual({
      command: path.resolve(custom),
      version: null,
      source: 'custom',
    });

    // 自定义路径无效：回退受管工具链
    const invalidCustom = await makeRig({
      platform: 'linux',
      env: { PATH: systemDir },
      customNodePath: path.join(customDir, 'missing-node'),
      rows: [installedRow('node', '24.1.0')],
      shellProbe: { get: async () => null, invalidate: () => {} },
    });
    // 让受管行落在同一个 toolchainsDir 下
    await fakeExe(path.join(invalidCustom.toolchainsDir, 'node', '24.1.0', 'bin', 'node'));
    expect(await invalidCustom.manager.resolveRuntime('node')).toEqual({
      command: path.resolve(managedBin.replace(toolchainsDir, invalidCustom.toolchainsDir)),
      version: '24.1.0',
      source: 'managed',
    });

    // 无自定义 / 无受管行：系统 PATH
    const systemOnly = await makeRig({
      platform: 'linux',
      env: { PATH: systemDir },
      shellProbe: { get: async () => null, invalidate: () => {} },
    });
    expect(await systemOnly.manager.resolveRuntime('node')).toEqual({
      command: path.resolve(system),
      version: null,
      source: 'system',
    });

    // 静态扫描找不到：登录 shell PATH 兜底
    const emptyHome = await tmp();
    const shellProbe = { get: async () => systemDir, invalidate: () => {} };
    const shellOnly = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      homeDir: emptyHome,
      shellProbe,
    });
    expect(await shellOnly.manager.resolveRuntime('node')).toEqual({
      command: path.resolve(system),
      version: null,
      source: 'system',
    });
  });

  it('reports runtime statuses with source/version/detail and flags invalid custom paths', async () => {
    const customDir = await tmp();
    const custom = await fakeExe(path.join(customDir, 'node'));
    const { manager } = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      customNodePath: custom,
      shellProbe: { get: async () => null, invalidate: () => {} },
      probeRuntimeVersion: () => 'v24.21.0',
    });
    const statuses = await manager.runtimeStatuses();
    expect(statuses.map((status) => status.item)).toEqual(['node', 'python', 'uv']);
    expect(statuses[0]).toEqual({
      item: 'node',
      available: true,
      detail: '使用自定义路径',
      path: path.resolve(custom),
      version: 'v24.21.0',
      source: 'custom',
    });
    expect(statuses[1]).toEqual({
      item: 'python',
      available: false,
      detail: '未检测到运行时',
      path: '',
      version: null,
      source: null,
    });
    for (const status of statuses)
      expect(envRuntimeStatusSchema.safeParse(status).success).toBe(true);

    const invalidCustom = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      customNodePath: '/nonexistent/node',
      shellProbe: { get: async () => null, invalidate: () => {} },
    });
    const invalidStatuses = await invalidCustom.manager.runtimeStatuses();
    expect(invalidStatuses[0]).toMatchObject({
      item: 'node',
      available: false,
      path: '',
      source: null,
    });
    expect(invalidStatuses[0]!.detail).toContain('自定义路径不可用，已回退');
    // 回退文案只属于 node：python / uv 不会填自定义路径，不应套用 node 的回退说明
    for (const other of invalidStatuses.filter((entry) => entry.item !== 'node')) {
      expect(other.detail).toBe('未检测到运行时');
    }
  });

  it('rejects a non-node custom path and falls back to auto detection', async () => {
    const dir = await tmp();
    const python = await fakeExe(path.join(dir, 'python3'));
    const systemDir = await tmp();
    const system = await fakeExe(path.join(systemDir, 'node'));
    const { manager } = await makeRig({
      platform: 'linux',
      env: { PATH: systemDir },
      customNodePath: python,
      shellProbe: { get: async () => null, invalidate: () => {} },
      probeRuntimeVersion: () => null,
    });
    expect(await manager.resolveRuntime('node')).toEqual({
      command: path.resolve(system),
      version: null,
      source: 'system',
    });
    const status = (await manager.runtimeStatuses()).find((entry) => entry.item === 'node')!;
    expect(status.source).toBe('system');
    expect(status.detail).toBe('自定义路径不可用，已回退（使用系统检测到的运行时）');
  });

  it('probes --version asynchronously with a single-flight cache, cleared on recheck', async () => {
    const customDir = await tmp();
    const custom = await fakeExe(path.join(customDir, 'node'));
    const probed: string[] = [];
    let release: (() => void) | null = null;
    const { manager } = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      customNodePath: custom,
      shellProbe: { get: async () => null, invalidate: () => {} },
      probeRuntimeVersion: (command) => {
        probed.push(command);
        return new Promise<string | null>((resolve) => {
          release = () => resolve('v24.21.0');
        });
      },
    });
    // 两路并发调用共享同一次在途探测（单飞）
    const both = Promise.all([manager.runtimeStatuses(), manager.runtimeStatuses()]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(probed).toEqual([path.resolve(custom)]);
    release!();
    const [first, second] = await both;
    expect(first[0]?.version).toBe('v24.21.0');
    expect(second[0]?.version).toBe('v24.21.0');
    expect(probed).toHaveLength(1);
    // 缓存命中：不重新 spawn
    await manager.runtimeStatuses();
    expect(probed).toHaveLength(1);
    // recheck 清空版本缓存 → 重新探测
    await manager.recheck();
    const after = manager.runtimeStatuses();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(probed).toHaveLength(2);
    release!();
    await after;
  });

  it('caches runtime resolution until recheck (first command does not re-probe every time)', async () => {
    const systemDir = await tmp();
    await fakeExe(path.join(systemDir, 'node'));
    let shellCalls = 0;
    let shellPath: string | null = null;
    const { manager } = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      homeDir: await tmp(),
      shellProbe: {
        get: async () => {
          shellCalls += 1;
          return shellPath;
        },
        invalidate: () => {},
      },
    });
    expect(await manager.resolveRuntime('node')).toBeNull();
    expect(shellCalls).toBe(1);
    // 未 recheck：命中解析缓存，不再走登录 shell 探测
    expect(await manager.resolveRuntime('node')).toBeNull();
    expect(shellCalls).toBe(1);
    // 用户装好 node 后点「重新检测」：缓存清空，重新解析到
    shellPath = systemDir;
    await manager.recheck();
    expect(await manager.resolveRuntime('node')).toMatchObject({
      command: path.resolve(path.join(systemDir, 'node')),
      source: 'system',
    });
    expect(shellCalls).toBe(2);
  });

  it('falls back to managed/system and marks the custom-path fallback in detail', async () => {
    const systemDir = await tmp();
    const system = await fakeExe(path.join(systemDir, 'node'));
    const { manager } = await makeRig({
      platform: 'linux',
      env: { PATH: systemDir },
      customNodePath: '/nope/node',
      shellProbe: { get: async () => null, invalidate: () => {} },
      probeRuntimeVersion: () => null,
    });
    const status = (await manager.runtimeStatuses()).find((entry) => entry.item === 'node')!;
    expect(status).toEqual({
      item: 'node',
      available: true,
      detail: '自定义路径不可用，已回退（使用系统检测到的运行时）',
      path: path.resolve(system),
      version: null,
      source: 'system',
    });
  });

  it('depAvailable uses the same resolver and toolchainPathPrefix includes the node dir', async () => {
    const customDir = await tmp();
    const custom = await fakeExe(path.join(customDir, 'node'));
    const { manager } = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      customNodePath: custom,
      shellProbe: { get: async () => null, invalidate: () => {} },
    });
    expect(await manager.depAvailable('node')).toBe(true);
    expect(await manager.depAvailable('python3')).toBe(false);
    expect(await manager.toolchainPathPrefix('linux')).toBe(path.dirname(path.resolve(custom)));

    const bare = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      shellProbe: { get: async () => null, invalidate: () => {} },
    });
    expect(await bare.manager.depAvailable('node')).toBe(false);
    expect(await bare.manager.toolchainPathPrefix('linux')).toBeNull();
  });

  it('toolchainPathPrefix keeps installed toolchains first, then the custom node dir (no shadowing)', async () => {
    const customDir = await tmp();
    const custom = await fakeExe(path.join(customDir, 'node'));
    const { manager, toolchainsDir } = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      customNodePath: custom,
      rows: [installedRow('node', '24.1.0')],
      shellProbe: { get: async () => null, invalidate: () => {} },
    });
    const managedDir = path.join(toolchainsDir, 'node', '24.1.0', 'bin');
    await fakeExe(path.join(managedDir, 'node'));
    // 自定义目录可能指向 /usr/local/bin 这类通用目录：放在受管工具链之后，不 shadow 受管命令
    expect(await manager.toolchainPathPrefix('linux')).toBe(
      `${managedDir}:${path.dirname(path.resolve(custom))}`,
    );
  });

  it('recheck invalidates the login shell PATH cache', async () => {
    let invalidated = 0;
    const { manager } = await makeRig({
      platform: 'linux',
      env: { PATH: '/nonexistent-dir' },
      shellProbe: {
        get: async () => null,
        invalidate: () => {
          invalidated += 1;
        },
      },
    });
    await manager.recheck();
    expect(invalidated).toBe(1);
  });
});

describe.skipIf(process.platform === 'win32')('probeRuntimeVersion (async spawn)', () => {
  it('reads the first line of --version output and returns null on failure', async () => {
    const dir = await tmp();
    const ok = await fakeExe(path.join(dir, 'ok'), '#!/bin/sh\necho "v99.1.0"\n');
    const empty = await fakeExe(path.join(dir, 'empty'), '#!/bin/sh\n');
    const fails = await fakeExe(path.join(dir, 'fails'), '#!/bin/sh\nexit 1\n');
    expect(await probeRuntimeVersion(ok)).toBe('v99.1.0');
    expect(await probeRuntimeVersion(empty)).toBeNull();
    expect(await probeRuntimeVersion(fails)).toBeNull();
    expect(await probeRuntimeVersion(path.join(dir, 'missing'))).toBeNull();
  });
});

describe('environment runtimes output schema', () => {
  it('defaults runtimes to [] for old data and accepts runtime entries', () => {
    const parsed = environmentListOutputSchema.parse({ installs: [], system: [] });
    expect(parsed.runtimes).toEqual([]);
    const withRuntime = environmentListOutputSchema.parse({
      installs: [],
      system: [],
      runtimes: [
        {
          item: 'node',
          available: true,
          detail: '使用自定义路径',
          path: '/usr/local/bin/node',
          version: 'v24.21.0',
          source: 'custom',
        },
      ],
    });
    expect(withRuntime.runtimes).toHaveLength(1);
    expect(
      environmentListOutputSchema.safeParse({
        installs: [],
        system: [],
        runtimes: [{ item: 'node' }],
      }).success,
    ).toBe(false);
  });
});
