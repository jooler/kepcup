import { describe, expect, it } from 'vitest';

import {
  buildEnvironmentReport,
  environmentHasError,
  type EnvironmentReportInput,
} from './environment-report';
import type {
  DiagnosticsOutput,
  EnvInstall,
  EnvSystemStatus,
  SandboxStatusOutput,
} from '@kepcup/shared';

const sandbox = {
  platform: 'linux',
  backend: 'srt',
  available: false,
  reason: '沙箱自检命令失败（退出码 126）：apply-seccomp: Not a directory',
  fixHint: 'sudo dnf install bubblewrap socat',
  enhanced: {
    backend: 'podman',
    available: false,
    reason: '增强沙箱镜像尚未导入',
    fixHint: '检测到可用的增强沙箱镜像，正在后台导入。',
    state: 'instance_missing',
  },
} as unknown as SandboxStatusOutput;

const installs = [
  {
    id: 'env_python',
    item: 'python',
    version: '3.12.4',
    status: 'failed',
    healthy: false,
  },
  {
    id: 'env_node',
    item: 'node',
    version: '24.0.0',
    status: 'installed',
    healthy: true,
  },
] as unknown as EnvInstall[];

const diagnostics = {
  core: { status: 'ready' },
  keystore: { kind: 'keyring', ok: false, reason: 'keyring unavailable' },
  databases: [
    { name: 'main', open: false, detail: 'migration failed' },
    { name: 'runs', open: true },
  ],
  toolchain: [{ id: 'python', kind: 'language', healthy: false, detail: 'missing shim' }],
} as unknown as DiagnosticsOutput;

function input(overrides: Partial<EnvironmentReportInput> = {}): EnvironmentReportInput {
  return {
    installs,
    system: [{ item: 'git', available: false, detail: 'not on PATH' }],
    sandbox,
    info: {
      version: '0.6.12',
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '24.0.0',
      dataDir: '/home/u/.kepcup',
      coreStatus: 'ready',
    },
    diagnostics,
    now: new Date('2026-12-06T00:00:00.000Z'),
    ...overrides,
  };
}

describe('environmentHasError', () => {
  const healthySandbox = { ...sandbox, available: true };
  const gitOnPath = [{ item: 'git', available: true, detail: '' }] as unknown as EnvSystemStatus[];
  const nodeInstalled = [
    { item: 'node', version: '24.0.0', status: 'installed', healthy: true },
  ] as unknown as EnvInstall[];

  it('true for an unavailable sandbox or a failed/unhealthy install', () => {
    expect(environmentHasError({ installs: nodeInstalled, system: gitOnPath, sandbox })).toBe(true);
    expect(
      environmentHasError({
        installs: [{ status: 'failed', healthy: null }] as unknown as EnvInstall[],
        system: gitOnPath,
        sandbox: healthySandbox,
      }),
    ).toBe(true);
  });

  it('true when a required runtime is missing (normal users cannot install it themselves)', () => {
    expect(environmentHasError({ installs: [], system: gitOnPath, sandbox: healthySandbox })).toBe(
      true,
    );
    expect(
      environmentHasError({
        installs: nodeInstalled,
        system: [{ item: 'git', available: false, detail: '' }] as unknown as EnvSystemStatus[],
        sandbox: healthySandbox,
      }),
    ).toBe(true);
  });

  it('false when the sandbox and required runtimes are fine; optional enhanced deps do not count', () => {
    expect(
      environmentHasError({
        installs: nodeInstalled,
        system: [
          ...gitOnPath,
          { item: 'podman', available: false, detail: 'not installed' },
          { item: 'lima', available: false, detail: 'not installed' },
        ] as unknown as EnvSystemStatus[],
        sandbox: healthySandbox,
      }),
    ).toBe(false);
  });
});

describe('buildEnvironmentReport', () => {
  it('carries the actionable environment facts and skips healthy rows', () => {
    const report = buildEnvironmentReport(input());
    expect(report).toContain('【环境自助处理】');
    expect(report).toContain('v0.6.12 / linux-x64');
    expect(report).toContain('后端：srt');
    expect(report).toContain('退出码 126');
    expect(report).toContain('sudo dnf install bubblewrap socat');
    expect(report).toContain('podman / 不可用（instance_missing）');
    expect(report).toContain('python 3.12.4');
    expect(report).toContain('git：not on PATH');
    expect(report).toContain('常用运行环境：');
    expect(report).toContain('Node.js（运行项目脚本与 Node 工具）：已安装 24.0.0');
    expect(report).toContain('Git（拉取与提交代码）：应用内未安装');
    expect(report).toContain('请优先处理：Git');
    expect(report).toContain('keyring unavailable');
    expect(report).toContain('main 未打开：migration failed');
    expect(report).toContain('python：missing shim');
    expect(report).not.toContain('env_node');
  });

  it('falls back to the diagnostics sandbox verdict when sandbox.status failed', () => {
    const report = buildEnvironmentReport(
      input({
        sandbox: null,
        diagnostics: {
          ...diagnostics,
          sandbox: {
            backend: 'srt',
            available: false,
            reason: 'diagnostics says unavailable',
            enhancedBackend: null,
            enhancedAvailable: null,
          },
        } as unknown as DiagnosticsOutput,
      }),
    );
    expect(report).toContain('后端：srt');
    expect(report).toContain('diagnostics says unavailable');
    expect(report).not.toContain('状态未加载');
  });

  it('includes terminal install errors when present', () => {
    const report = buildEnvironmentReport(
      input({ progress: { env_python: { stage: 'failed', error: 'checksum mismatch' } } }),
    );
    expect(report).toContain('checksum mismatch');
  });

  it('never cuts a surrogate pair at the clip boundary', () => {
    const report = buildEnvironmentReport(
      input({ sandbox: { ...sandbox, fixHint: `${'a'.repeat(599)}😀tail` } }),
    );
    expect(report).toContain(`${'a'.repeat(599)}…`);
    expect(report.includes('😀')).toBe(false);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(report)).toBe(false);
  });

  it('stays a valid message even without sandbox/info/diagnostics', () => {
    const report = buildEnvironmentReport(
      input({ sandbox: null, info: null, diagnostics: null, installs: [], system: [] }),
    );
    expect(report).toContain('状态未加载');
    expect(report).toContain('system.info 不可用');
    expect(report.length).toBeLessThan(100_000);
  });

  it('caps the report at the messages.send limit', () => {
    const noisy = buildEnvironmentReport(
      input({
        installs: Array.from({ length: 2000 }, (_, index) => ({
          id: `env_${index}`,
          item: 'python',
          version: '3.12.4',
          status: 'failed',
          healthy: false,
        })) as unknown as EnvInstall[],
      }),
    );
    expect(noisy.length).toBeLessThanOrEqual(50_100);
    expect(noisy.endsWith('…（已截断）')).toBe(true);
  });
});
