import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { canonicalPath } from '../../src/infra/paths.js';
import {
  LimaSandboxBackend,
  PodmanSandboxBackend,
  cwdCoverageRejections,
  type CliRunner,
} from '../../src/sandbox/backend-container.js';
import { LIMA_SHIM_BIN, LIMA_VM_NAME } from '../../src/sandbox/lima/constants.js';
import { encodeExecResponse } from '../../src/sandbox/wsl/protocol.js';
import type { SandboxExecRequest, SandboxPolicy } from '../../src/sandbox/types.js';

/**
 * 容器增强后端（Lima/Podman 共用基类）的纯函数与请求构造单测（P12 修复轮
 * BR-P12-005/006/007）：cwd 覆盖判定走标准路径原语、发行版基础 env 随请求
 * 注入、结果记录必须回带请求 nonce。真实 podman/lima 的平台绑定集成登记于
 * todo/cross-platform-acceptance.md P12。
 */

const logger = { info: () => {}, warn: () => {}, error: () => {} } as never;

// 测试目录放在宿主家目录下：mounts.ts 的 isSystemRoot 会把家目录外的绝对路径
// 当作「镜像自带系统目录」跳过（真实 Linux 上 /home/user 在家目录内）。
const WORKDIR = path.join(homedir(), 'kepcup-container-test', 'proj');

function policy(overrides: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return {
    readWrite: [WORKDIR],
    readOnly: [],
    denyRead: [homedir()],
    network: { mode: 'none', allowDomains: [] },
    env: {
      PATH: '/opt/kepcup/toolchains/node/bin:/usr/bin',
      npm_config_cache: '/home/user/.kepcup/cache/npm',
    },
    ...overrides,
  };
}

function execRequest(overrides: Partial<SandboxExecRequest> = {}): SandboxExecRequest {
  return { command: 'echo hi', cwd: WORKDIR, policy: policy(), timeoutMs: 30_000, ...overrides };
}

interface Captured {
  argv: string[][];
  inputs: string[];
  /** Nonce the shim echoes back; defaults to the request's own. */
  echoNonce?: string | null;
}

function podmanBackend(capture: Captured): PodmanSandboxBackend {
  const runner: CliRunner = {
    async run(argv, options = {}) {
      if (argv[0] === 'podman' && argv[1] === '--version') {
        return {
          exitCode: 0,
          stdout: Buffer.from('podman version 5.0.0'),
          stderr: Buffer.alloc(0),
        };
      }
      if (argv[0] === 'podman' && argv[1] === 'image') {
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      capture.argv.push(argv);
      const input = options.input ?? '';
      capture.inputs.push(input);
      const request = JSON.parse(input) as { nonce?: string };
      const nonce =
        capture.echoNonce === undefined
          ? request.nonce
          : capture.echoNonce === null
            ? undefined
            : capture.echoNonce;
      return {
        exitCode: 0,
        stdout: Buffer.from(
          `${encodeExecResponse({ exitCode: 0, timedOut: false, violations: [], ...(nonce !== undefined ? { nonce } : {}) })}\n`,
          'utf8',
        ),
        stderr: Buffer.alloc(0),
      };
    },
  };
  return new PodmanSandboxBackend({
    logger,
    platform: 'linux',
    registration: { registeredWindowsPaths: async () => [WORKDIR] },
    dataHome: path.join(homedir(), 'kepcup-container-test', '.kepcup'),
    runner,
  });
}

describe('cwdCoverageRejections（BR-P12-007：标准路径原语）', () => {
  const mounts = [{ source: '/home/user/proj', mode: 'ro' as const, role: 'grant' as const }];

  it('covers the mount itself and nested paths', () => {
    expect(cwdCoverageRejections('/home/user/proj', mounts, 'linux')).toEqual([]);
    expect(cwdCoverageRejections('/home/user/proj/sub/dir', mounts, 'linux')).toEqual([]);
  });

  it('rejects look-alike prefixes and unrelated cwds (boundary, not startsWith)', () => {
    // 手写 startsWith 时代的经典隐患：/home/user/proj-twin 不是 /home/user/proj 内部。
    expect(cwdCoverageRejections('/home/user/proj-twin', mounts, 'linux')).toHaveLength(1);
    expect(cwdCoverageRejections('/opt/elsewhere', mounts, 'linux')).toHaveLength(1);
    for (const cwd of ['/home/user/proj-twin', '/opt/elsewhere']) {
      expect(cwdCoverageRejections(cwd, mounts, 'linux')[0]).toMatchObject({
        kind: 'cwd',
        path: cwd,
      });
    }
  });

  it('windows flavor compares case-insensitively with both separators', () => {
    const winMounts = [
      { source: 'C:\\Code\\proj', mode: 'rw' as const, role: 'workspace' as const },
    ];
    expect(cwdCoverageRejections('c:/code/proj/sub', winMounts, 'win32')).toEqual([]);
    expect(cwdCoverageRejections('C:\\CODE\\proj', winMounts, 'win32')).toEqual([]);
    expect(cwdCoverageRejections('C:\\Code\\other', winMounts, 'win32')).toHaveLength(1);
  });
});

describe('LimaSandboxBackend exec argv（Lima 2.x：shell，不是 exec）', () => {
  it('使用 limactl shell + workdir，且不指定不存在的 --user', async () => {
    const capture: Captured = { argv: [], inputs: [] };
    const runner: CliRunner = {
      async run(argv, options = {}) {
        if (argv[0] === 'limactl' && argv[1] === '--version') {
          return {
            exitCode: 0,
            stdout: Buffer.from('limactl version 2.2.1'),
            stderr: Buffer.alloc(0),
          };
        }
        if (argv[0] === 'limactl' && argv[1] === 'list') {
          return {
            exitCode: 0,
            stdout: Buffer.from(`${JSON.stringify({ name: LIMA_VM_NAME, status: 'Running' })}\n`),
            stderr: Buffer.alloc(0),
          };
        }
        if (argv[0] === 'limactl' && argv[1] === 'shell' && argv.includes('test')) {
          return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        }
        capture.argv.push(argv);
        const input = options.input ?? '';
        capture.inputs.push(input);
        const request = JSON.parse(input) as { nonce?: string };
        return {
          exitCode: 0,
          stdout: Buffer.from(
            `${encodeExecResponse({ exitCode: 0, timedOut: false, violations: [], ...(request.nonce !== undefined ? { nonce: request.nonce } : {}) })}\n`,
            'utf8',
          ),
          stderr: Buffer.alloc(0),
        };
      },
    };
    const backend = new LimaSandboxBackend({
      logger,
      platform: 'darwin',
      registration: { registeredWindowsPaths: async () => [WORKDIR] },
      dataHome: path.join(homedir(), 'kepcup-container-test', '.kepcup'),
      runner,
    });
    await backend.exec(execRequest());
    const argv = capture.argv[0]!;
    expect(argv.slice(0, 5)).toEqual(['limactl', 'shell', '--tty=false', '--workdir', WORKDIR]);
    expect(argv).toContain(LIMA_VM_NAME);
    expect(argv).not.toContain('--user');
    expect(argv[argv.length - 1]).toBe(LIMA_SHIM_BIN);
  });
});

describe('LimaSandboxBackend 检测状态（设置页区分「未安装」与「未就绪」）', () => {
  function limaBackend(options: {
    cli: boolean;
    list?: { exitCode: number; stdout: string };
    shimReady?: boolean;
  }) {
    const runner: CliRunner = {
      async run(argv) {
        if (argv[0] === 'limactl' && argv[1] === '--version') {
          return options.cli
            ? { exitCode: 0, stdout: Buffer.from('limactl version 2.2.1'), stderr: Buffer.alloc(0) }
            : { exitCode: 127, stdout: Buffer.alloc(0), stderr: Buffer.from('not found') };
        }
        if (argv[0] === 'limactl' && argv[1] === 'list') {
          const list = options.list ?? { exitCode: 0, stdout: '' };
          return {
            exitCode: list.exitCode,
            stdout: Buffer.from(list.stdout),
            stderr: Buffer.alloc(0),
          };
        }
        if (argv[0] === 'limactl' && argv[1] === 'shell') {
          // 运行中的 VM 还会检查 shim 是否已初始化（test -x）。
          return options.shimReady === false
            ? { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
            : { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        }
        return { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    };
    return new LimaSandboxBackend({
      logger,
      platform: 'darwin',
      registration: { registeredWindowsPaths: async () => [WORKDIR] },
      dataHome: path.join(homedir(), 'kepcup-container-test', '.kepcup'),
      runner,
    });
  }

  it('limactl 缺失 → cli_missing（未安装）', async () => {
    const status = await limaBackend({ cli: false }).probe();
    expect(status).toMatchObject({ backend: 'lima', available: false, state: 'cli_missing' });
    expect(status.reason).toContain('未安装 Lima');
  });

  it('没有虚拟机实例（list 退出码 0、输出为空）→ instance_missing，而不是「未在运行」', async () => {
    const status = await limaBackend({ cli: true, list: { exitCode: 0, stdout: '' } }).probe();
    expect(status).toMatchObject({ backend: 'lima', available: false, state: 'instance_missing' });
    expect(status.reason).toContain('尚未创建');
  });

  it('虚拟机已创建但未运行 → instance_stopped', async () => {
    const status = await limaBackend({
      cli: true,
      list: { exitCode: 0, stdout: `${JSON.stringify({ name: 'kepcup', status: 'Stopped' })}\n` },
    }).probe();
    expect(status).toMatchObject({ backend: 'lima', available: false, state: 'instance_stopped' });
    expect(status.reason).toContain('未在运行');
  });

  it('虚拟机运行中 → available（不再出现未安装/未就绪）', async () => {
    const status = await limaBackend({
      cli: true,
      list: { exitCode: 0, stdout: `${JSON.stringify({ name: 'kepcup', status: 'Running' })}\n` },
    }).probe();
    expect(status).toMatchObject({ backend: 'lima', available: true });
    expect(status.state).toBeUndefined();
  });

  it('虚拟机运行但 shim 未初始化 → instance_unprovisioned', async () => {
    const status = await limaBackend({
      cli: true,
      shimReady: false,
      list: { exitCode: 0, stdout: `${JSON.stringify({ name: 'kepcup', status: 'Running' })}\n` },
    }).probe();
    expect(status).toMatchObject({
      backend: 'lima',
      available: false,
      state: 'instance_unprovisioned',
    });
    expect(status.reason).toContain('尚未初始化');
  });
});

describe('PodmanSandboxBackend exec 请求构造', () => {
  it.skipIf(process.platform === 'win32')(
    '注入发行版基础 env（BR-P12-006）；策略 PATH 覆盖宿主尾部',
    async () => {
      const capture: Captured = { argv: [], inputs: [] };
      const backend = podmanBackend(capture);
      const result = await backend.exec(execRequest());
      expect(result.exitCode).toBe(0);

      const request = JSON.parse(capture.inputs[0]!) as { env: Record<string, string> };
      // 基础身份/locale/temp 变量随请求进入镜像（shim 全量替换 env）。
      expect(request.env.HOME).toBe('/home/kepcup');
      expect(request.env.USER).toBe('kepcup');
      expect(request.env.LOGNAME).toBe('kepcup');
      expect(request.env.TMPDIR).toBe('/tmp');
      expect(request.env.LANG).toBe('C.UTF-8');
      // PATH：host 工具链前缀保留（1:1 绑定同径），宿主 PATH 尾部被镜像 PATH 替换。
      expect(request.env.PATH).toBe(
        '/opt/kepcup/toolchains/node/bin:/opt/kepcup/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      );
    },
  );

  it('exec 请求携带 D140-2 的固定 denyWrite（共享 srtFilesystemFor 规则层）', async () => {
    const capture: Captured = { argv: [], inputs: [] };
    const backend = podmanBackend(capture);
    await backend.exec(execRequest());
    const request = JSON.parse(capture.inputs[0]!) as {
      filesystem?: { denyWrite?: string[]; allowWrite?: string[] };
    };
    // 读宽（D140-2）后 srt 会自动放开 ~/.npm/_logs 与 ~/.claude/debug 的
    // 写入；srtFilesystemFor 显式 denyWrite 保持写范围不变。挂载式后端
    // （Podman/WSL）本就看不到宿主 home，这些条目在 guest 内为不存在路径、
    // 由 srt 跳过；Lima 同径挂载 home，与默认级完全一致。
    expect(request.filesystem?.denyWrite).toEqual([
      path.join(canonicalPath(homedir()), '.npm', '_logs'),
      path.join(canonicalPath(homedir()), '.claude', 'debug'),
    ]);
    expect(request.filesystem?.allowWrite).toEqual([WORKDIR]);
  });

  it('结果记录回带请求 nonce；不匹配的记录拒绝执行（BR-P12-005）', async () => {
    const capture: Captured = { argv: [], inputs: [] };
    const backend = podmanBackend(capture);
    const result = await backend.exec(execRequest());
    expect(result.exitCode).toBe(0);
    const request = JSON.parse(capture.inputs[0]!) as { nonce?: string };
    expect(typeof request.nonce).toBe('string');

    // shim 回带错误 nonce → host 拒绝（命令输出无法伪造结果）。
    const forged: Captured = { argv: [], inputs: [], echoNonce: 'forged' };
    const backend2 = podmanBackend(forged);
    await expect(backend2.exec(execRequest())).rejects.toThrowError(/nonce/);

    // 缺 nonce → 同样拒绝。
    const missing: Captured = { argv: [], inputs: [], echoNonce: null };
    const backend3 = podmanBackend(missing);
    await expect(backend3.exec(execRequest())).rejects.toThrowError(/nonce/);
  });

  it('podman argv：1:1 绑定 + workdir + 固定 shim 入口（红线挂载参数形态）', async () => {
    const capture: Captured = { argv: [], inputs: [] };
    const backend = podmanBackend(capture);
    await backend.exec(execRequest());
    const argv = capture.argv[0]!;
    expect(argv.slice(0, 6)).toEqual(['podman', 'run', '--rm', '-i', '--userns=keep-id', '--user']);
    expect(argv).toContain('-v');
    expect(argv.filter((arg) => arg === '-v')).toHaveLength(1);
    // 末位固定为镜像内 shim 入口（stdin JSON 协议，无 shell）。
    expect(argv[argv.length - 1]).toBe('/opt/kepcup/bin/kepcup-sandbox');
    expect(argv).toContain('-w');
  });
});

describe('ContainerSandboxBackend probe 缓存', () => {
  function imageBackend(state: { present: boolean }): {
    backend: PodmanSandboxBackend;
    imageChecks: () => number;
  } {
    let imageChecks = 0;
    const runner: CliRunner = {
      async run(argv) {
        if (argv[0] === 'podman' && argv[1] === '--version') {
          return {
            exitCode: 0,
            stdout: Buffer.from('podman version 5.0.0'),
            stderr: Buffer.alloc(0),
          };
        }
        if (argv[0] === 'podman' && argv[1] === 'image') {
          imageChecks += 1;
          return {
            exitCode: state.present ? 0 : 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
          };
        }
        throw new Error(`unexpected argv: ${argv.join(' ')}`);
      },
    };
    const backend = new PodmanSandboxBackend({
      logger,
      platform: 'linux',
      registration: { registeredWindowsPaths: async () => [] },
      dataHome: path.join(homedir(), 'kepcup-container-test', '.kepcup'),
      runner,
    });
    return { backend, imageChecks: () => imageChecks };
  }

  it('invalidate 后下一次 probe 重新检测（后台镜像导入完成后的缓存失效）', async () => {
    const image = { present: false };
    const { backend, imageChecks } = imageBackend(image);

    expect((await backend.probe()).available).toBe(false);
    expect((await backend.probe()).available).toBe(false);
    // 第二次命中缓存：设置页轮询 probe=false 时不应反复启动 podman。
    expect(imageChecks()).toBe(1);

    image.present = true;
    expect((await backend.probe()).available).toBe(false);
    backend.invalidate();
    expect((await backend.probe()).available).toBe(true);
    expect(imageChecks()).toBe(2);
  });

  it('probe(force) 跳过缓存', async () => {
    const image = { present: false };
    const { backend, imageChecks } = imageBackend(image);
    expect((await backend.probe()).available).toBe(false);
    image.present = true;
    expect((await backend.probe(true)).available).toBe(true);
    expect(imageChecks()).toBe(2);
  });
});
