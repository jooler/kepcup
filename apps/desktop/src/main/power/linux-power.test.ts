import { describe, expect, it } from 'vitest';
import { PrivilegedScriptError } from './helper-install.js';
import type { CommandResult, CommandRunner } from './common.js';
import { createPowerHost, type PowerHostOptions } from './power-host.js';

const NOW = 1_700_000_000_000;
const SYSTEMCTL = '/usr/bin/systemctl';
const PKEXEC = '/usr/bin/pkexec';
const SYSTEMD_RUN_DIR = '/run/systemd/system';
const POLKIT_DIR = '/etc/polkit-1';
const RULE_PATH = '/etc/polkit-1/rules.d/49-kepcup-power.rules';

interface RecordedCommand {
  command: string;
  args: string[];
}

function baseFiles(ruleInstalled = false, includePkexec = true): Set<string> {
  const files = new Set<string>([SYSTEMCTL, SYSTEMD_RUN_DIR, POLKIT_DIR]);
  if (includePkexec) files.add(PKEXEC);
  if (ruleInstalled) files.add(RULE_PATH);
  return files;
}

function makeHost(
  options: {
    files?: Set<string>;
    results?: Array<Partial<CommandResult>>;
    now?: () => number;
    runPrivileged?: (script: string) => Promise<void>;
    username?: string;
    statFile?: (target: string) => { uid: number; gid: number; mode: number } | null;
  } = {},
) {
  const files = options.files ?? baseFiles();
  const calls: RecordedCommand[] = [];
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  let index = 0;
  const results = options.results ?? [];
  const runCommand: CommandRunner = async (command, args) => {
    calls.push({ command, args });
    const next = results[index] ?? { status: 0, stdout: '', stderr: '' };
    index += 1;
    return { status: 0, stdout: '', stderr: '', ...next };
  };
  const hostOptions: PowerHostOptions = {
    platform: 'linux',
    fileExists: (target) => files.has(target),
    statFile:
      options.statFile ??
      ((target) => (files.has(target) ? { uid: 0, gid: 0, mode: 0o100644 } : null)),
    runCommand,
    now: options.now ?? (() => NOW),
    username: options.username ?? 'alice',
    uid: 1000,
    runPrivileged: options.runPrivileged,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false } as unknown as ReturnType<typeof setTimeout>;
      timers.push(timer as never);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as unknown as { cleared: boolean }).cleared = true;
    },
  };
  return { host: createPowerHost(hostOptions), calls, timers, files };
}

describe('LinuxPowerHost', () => {
  it('reports systemd-logind backend status and distinguishes installed polkit rule', async () => {
    const plain = makeHost();
    expect(await plain.host.status()).toEqual({
      platform: 'linux',
      backend: 'linux-systemd-logind',
      supported: true,
      available: true,
      installSupported: true,
      helperBundled: true,
      helperInstalled: false,
      helperRunning: true,
      helperVersion: null,
      allowedUid: 1000,
      socketPath: '',
      pending: null,
      error: null,
    });

    const withRule = makeHost({ files: baseFiles(true) });
    const status = await withRule.host.status();
    expect(status.helperInstalled).toBe(true);
    expect(status.available).toBe(true);
  });

  it('returns structured unavailable errors when systemd or polkit is missing', async () => {
    const noSystemd = makeHost({ files: new Set([POLKIT_DIR]) });
    const noSystemdStatus = await noSystemd.host.status();
    expect(noSystemdStatus.supported).toBe(true);
    expect(noSystemdStatus.backend).toBeNull();
    expect(noSystemdStatus.available).toBe(false);
    expect(noSystemdStatus.helperBundled).toBe(false);
    expect(noSystemdStatus.error).toContain('systemctl');
    await expect(noSystemd.host.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_HELPER_UNAVAILABLE',
    });
    expect(noSystemd.calls).toHaveLength(0);
    expect((await noSystemd.host.install()).error?.code).toBe('POWER_SYSTEMD_UNAVAILABLE');

    const noPolkit = makeHost({ files: new Set([SYSTEMCTL, SYSTEMD_RUN_DIR, PKEXEC]) });
    const noPolkitStatus = await noPolkit.host.status();
    expect(noPolkitStatus.available).toBe(false);
    expect(noPolkitStatus.error).toContain('polkit');
    expect((await noPolkit.host.install()).error?.code).toBe('POWER_POLKIT_UNAVAILABLE');
    await expect(noPolkit.host.invoke({ action: 'sleep' })).rejects.toMatchObject({
      code: 'POWER_HELPER_UNAVAILABLE',
    });
  });

  it('executes immediate actions via systemctl --no-ask-password --no-block without shells', async () => {
    const { host, calls } = makeHost();
    const shutdown = await host.invoke({ action: 'shutdown', delaySeconds: 0 });
    expect(calls.at(-1)).toEqual({
      command: SYSTEMCTL,
      args: ['--no-ask-password', '--no-block', 'poweroff'],
    });
    expect(shutdown).toEqual({
      action: 'shutdown',
      scheduled: true,
      delaySeconds: 0,
      executeAt: NOW,
      pending: null,
    });

    const restart = await host.invoke({ action: 'restart', delaySeconds: 0 });
    expect(calls.at(-1)?.args).toEqual(['--no-ask-password', '--no-block', 'reboot']);
    expect(restart.pending).toBeNull();

    const sleep = await host.invoke({ action: 'sleep' });
    expect(calls.at(-1)?.args).toEqual(['--no-ask-password', '--no-block', 'suspend']);
    expect(sleep).toEqual({
      action: 'sleep',
      scheduled: true,
      delaySeconds: 0,
      executeAt: NOW,
      pending: null,
    });

    await expect(
      (host.invoke as unknown as (input: Record<string, unknown>) => Promise<unknown>)({
        action: 'shutdown',
        delaySeconds: -1,
      }),
    ).rejects.toMatchObject({ code: 'POWER_INVALID_REQUEST' });
    await expect(host.invoke({ action: 'sleep', delaySeconds: 2 })).rejects.toMatchObject({
      code: 'POWER_INVALID_REQUEST',
    });
    expect(calls).toHaveLength(3);
  });

  it('schedules delayed shutdown with an in-process timer and cancels precisely', async () => {
    const { host, calls, timers } = makeHost();
    const out = await host.invoke({ action: 'shutdown' });
    expect(calls).toHaveLength(0);
    expect(out).toEqual({
      action: 'shutdown',
      scheduled: true,
      delaySeconds: 60,
      executeAt: NOW + 60_000,
      pending: { action: 'shutdown', executeAt: NOW + 60_000 },
    });
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(60_000);
    expect((await host.status()).pending).toEqual({
      action: 'shutdown',
      executeAt: NOW + 60_000,
    });

    await expect(host.invoke({ action: 'restart' })).rejects.toMatchObject({
      code: 'POWER_ALREADY_PENDING',
    });
    await expect(host.invoke({ action: 'sleep' })).rejects.toMatchObject({
      code: 'POWER_ALREADY_PENDING',
    });

    const cancel = await host.invoke({ action: 'cancel' });
    expect(cancel).toEqual({ action: 'cancel', cancelled: true, pending: null });
    expect(timers[0]!.cleared).toBe(true);
    expect((await host.status()).pending).toBeNull();
    // 已取消的计划到点也不应再执行。
    timers[0]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(0);

    const second = await host.invoke({ action: 'restart', delaySeconds: 10 });
    expect(second.pending).toEqual({ action: 'restart', executeAt: NOW + 10_000 });
    timers[1]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.at(-1)).toEqual({
      command: SYSTEMCTL,
      args: ['--no-ask-password', '--no-block', 'reboot'],
    });
    expect((await host.status()).pending).toBeNull();
  });

  it('surfaces delayed execution failures in status instead of throwing asynchronously', async () => {
    const { host, timers } = makeHost({
      results: [{ status: 1, stderr: 'Failed to power off' }],
    });
    await host.invoke({ action: 'shutdown', delaySeconds: 5 });
    timers[0]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = await host.status();
    expect(status.pending).toBeNull();
    expect(status.error).toContain('计划执行的关机失败');
    expect(status.error).toContain('Failed to power off');
  });

  it('maps expired pending cancel to POWER_NOT_CANCELLABLE and keeps the due timer armed', async () => {
    let now = NOW;
    const { host, timers } = makeHost({ now: () => now });
    await host.invoke({ action: 'shutdown', delaySeconds: 30 });
    now += 31_000;
    await expect(host.invoke({ action: 'cancel' })).rejects.toMatchObject({
      code: 'POWER_NOT_CANCELLABLE',
    });
    expect(timers[0]!.cleared).toBe(false);
    expect((await host.status()).pending).not.toBeNull();
    const result = await host.cancelScheduled();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('POWER_NOT_CANCELLABLE');
  });

  it('maps polkit denial, command failure and spawn errors to structured errors', async () => {
    const denied = makeHost({
      results: [{ status: 1, stderr: 'Interactive authentication required.' }],
    });
    await expect(denied.host.invoke({ action: 'shutdown', delaySeconds: 0 })).rejects.toMatchObject(
      {
        code: 'POWER_HELPER_UNAVAILABLE',
        message: expect.stringContaining('设置 › 电源控制'),
      },
    );

    const failed = makeHost({ results: [{ status: 1, stderr: 'Failed to reboot: unit masked' }] });
    await expect(failed.host.invoke({ action: 'restart', delaySeconds: 0 })).rejects.toMatchObject({
      code: 'POWER_HELPER_ERROR',
      message: expect.stringContaining('unit masked'),
    });

    const spawnError = makeHost({
      results: [{ status: null, error: new Error('spawn EACCES') }],
    });
    await expect(spawnError.host.invoke({ action: 'sleep' })).rejects.toMatchObject({
      code: 'POWER_HELPER_ERROR',
      message: expect.stringContaining('spawn EACCES'),
    });
  });

  it('installs, verifies and uninstalls the polkit rule through the privileged runner only', async () => {
    const files = baseFiles(false);
    const scripts: string[] = [];
    const { host } = makeHost({
      files,
      runPrivileged: async (script) => {
        scripts.push(script);
        if (script.includes('/bin/cat >')) files.add(RULE_PATH);
        if (script.includes('/bin/rm -f')) files.delete(RULE_PATH);
      },
    });
    const installed = await host.install();
    expect(installed.ok).toBe(true);
    expect(installed.status.helperInstalled).toBe(true);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('subject.user !== "alice"');
    expect(scripts[0]).toContain(RULE_PATH);
    expect(scripts[0]).toContain('KEPCUP_POLKIT_RULE');
    expect(scripts[0]).not.toContain('sudo');

    const uninstalled = await host.uninstall();
    expect(uninstalled.ok).toBe(true);
    expect(uninstalled.status.helperInstalled).toBe(false);
    expect(scripts[1]).toContain(`/bin/rm -f '${RULE_PATH}'`);

    const notInstalled = await host.uninstall();
    expect(notInstalled.ok).toBe(true);
    expect(scripts).toHaveLength(2);
  });

  it('maps install/uninstall cancel, failure, missing pkexec and post-check failures', async () => {
    const cancelled = makeHost({
      runPrivileged: async () => {
        throw new PrivilegedScriptError('cancelled', '已取消管理员授权。');
      },
    });
    expect((await cancelled.host.install()).error?.code).toBe('POWER_INSTALL_CANCELLED');

    const failed = makeHost({
      runPrivileged: async () => {
        throw new PrivilegedScriptError('failed', 'permission denied');
      },
    });
    const failedResult = await failed.host.install();
    expect(failedResult.error?.code).toBe('POWER_INSTALL_FAILED');
    expect(failedResult.error?.message).toContain('permission denied');

    const missingPkexec = makeHost({ files: baseFiles(false, false) });
    const missingResult = await missingPkexec.host.install();
    expect(missingResult.ok).toBe(false);
    expect(missingResult.error?.code).toBe('POWER_INSTALL_FAILED');
    expect(missingResult.error?.message).toContain('pkexec');

    const noFile = makeHost({ files: baseFiles(false), runPrivileged: async () => {} });
    const notDetected = await noFile.host.install();
    expect(notDetected.ok).toBe(false);
    expect(notDetected.error?.code).toBe('POWER_INSTALL_FAILED');
    expect(notDetected.error?.message).toContain('未检测到规则文件');

    const badUser = makeHost({
      username: 'bad;user',
      runPrivileged: async () => {
        throw new Error('should not be called');
      },
    });
    expect((await badUser.host.install()).error?.code).toBe('POWER_INSTALL_FAILED');

    const installedFiles = baseFiles(true);
    const uninstallCancelled = makeHost({
      files: installedFiles,
      runPrivileged: async () => {
        throw new PrivilegedScriptError('cancelled', 'cancelled');
      },
    });
    expect((await uninstallCancelled.host.uninstall()).error?.code).toBe(
      'POWER_UNINSTALL_CANCELLED',
    );
    const uninstallFailed = makeHost({
      files: installedFiles,
      runPrivileged: async () => {
        throw new PrivilegedScriptError('failed', 'denied');
      },
    });
    const uninstallFailedResult = await uninstallFailed.host.uninstall();
    expect(uninstallFailedResult.error?.code).toBe('POWER_UNINSTALL_FAILED');
    expect(uninstallFailedResult.error?.message).toContain('denied');
  });

  it('rejects install when the rule file ownership / mode or metadata cannot be verified', async () => {
    const files = baseFiles(false);
    const wrongOwner = makeHost({
      files,
      runPrivileged: async () => {
        files.add(RULE_PATH);
      },
      statFile: () => ({ uid: 1000, gid: 1000, mode: 0o100644 }),
    });
    const wrongOwnerResult = await wrongOwner.host.install();
    expect(wrongOwnerResult.ok).toBe(false);
    expect(wrongOwnerResult.error?.code).toBe('POWER_INSTALL_FAILED');
    expect(wrongOwnerResult.error?.message).toContain('属主或权限不正确');
    expect(wrongOwnerResult.error?.message).toContain('0644');

    const files2 = baseFiles(false);
    const badMode = makeHost({
      files: files2,
      runPrivileged: async () => {
        files2.add(RULE_PATH);
      },
      statFile: () => ({ uid: 0, gid: 0, mode: 0o100666 }),
    });
    expect((await badMode.host.install()).error?.message).toContain('mode=0666');

    const files3 = baseFiles(false);
    const noStats = makeHost({
      files: files3,
      runPrivileged: async () => {
        files3.add(RULE_PATH);
      },
      statFile: () => null,
    });
    const noStatsResult = await noStats.host.install();
    expect(noStatsResult.error?.code).toBe('POWER_INSTALL_FAILED');
    expect(noStatsResult.error?.message).toContain('无法读取已安装的 polkit 规则文件状态');
  });

  it('cancels a pending timer when uninstalling the rule', async () => {
    const files = baseFiles(true);
    const { host, timers } = makeHost({
      files,
      runPrivileged: async () => {
        files.delete(RULE_PATH);
      },
    });
    await host.invoke({ action: 'shutdown', delaySeconds: 30 });
    const result = await host.uninstall();
    expect(result.ok).toBe(true);
    expect(timers[0]!.cleared).toBe(true);
    expect((await host.status()).pending).toBeNull();
  });
});
