import { describe, expect, it } from 'vitest';
import type { CommandResult, CommandRunner } from './common.js';
import { createPowerHost, type PowerHostOptions } from './power-host.js';

const NOW = 1_700_000_000_000;
const SHUTDOWN_EXE = 'C:\\Windows\\System32\\shutdown.exe';
const RUNDLL32_EXE = 'C:\\Windows\\System32\\rundll32.exe';

interface RecordedCommand {
  command: string;
  args: string[];
}

function winFiles(present = true): (target: string) => boolean {
  return (target) =>
    present &&
    (target === SHUTDOWN_EXE ||
      target === RUNDLL32_EXE ||
      target.endsWith('\\shutdown.exe') ||
      target.endsWith('\\rundll32.exe'));
}

function makeHost(
  options: {
    present?: boolean;
    results?: Array<Partial<CommandResult>>;
    now?: () => number;
  } = {},
) {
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
    platform: 'win32',
    fileExists: winFiles(options.present ?? true),
    runCommand,
    now: options.now ?? (() => NOW),
    uid: 42,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false } as unknown as ReturnType<typeof setTimeout>;
      timers.push(timer as never);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as unknown as { cleared: boolean }).cleared = true;
    },
  };
  return { host: createPowerHost(hostOptions), calls, timers };
}

describe('WindowsPowerHost', () => {
  it('reports ready status without any install requirement and hides unavailable reasons', async () => {
    const { host, calls } = makeHost();
    const status = await host.status();
    expect(status).toEqual({
      platform: 'win32',
      backend: 'windows-shutdown',
      supported: true,
      available: true,
      installSupported: false,
      helperBundled: true,
      helperInstalled: true,
      helperRunning: true,
      helperVersion: null,
      allowedUid: 42,
      socketPath: '',
      pending: null,
      error: null,
    });
    expect(calls).toHaveLength(0);

    const missing = makeHost({ present: false });
    const missingStatus = await missing.host.status();
    expect(missingStatus.available).toBe(false);
    expect(missingStatus.helperBundled).toBe(false);
    expect(missingStatus.helperInstalled).toBe(true);
    expect(missingStatus.error).toContain('shutdown.exe');
    await expect(missing.host.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      name: 'AppError',
      code: 'POWER_HELPER_UNAVAILABLE',
    });
    expect(missing.calls).toHaveLength(0);
  });

  it('schedules shutdown with /s /f /t 60, reports pending and cancels via /a', async () => {
    const { host, calls, timers } = makeHost();
    const out = await host.invoke({ action: 'shutdown' });
    expect(calls).toEqual([{ command: SHUTDOWN_EXE, args: ['/s', '/f', '/t', '60'] }]);
    expect(out).toEqual({
      action: 'shutdown',
      scheduled: true,
      delaySeconds: 60,
      executeAt: NOW + 60_000,
      pending: { action: 'shutdown', executeAt: NOW + 60_000 },
    });
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(60_000);

    const status = await host.status();
    expect(status.pending).toEqual({ action: 'shutdown', executeAt: NOW + 60_000 });

    const cancel = await host.invoke({ action: 'cancel' });
    expect(calls.at(-1)).toEqual({ command: SHUTDOWN_EXE, args: ['/a'] });
    expect(cancel).toEqual({ action: 'cancel', cancelled: true, pending: null });
    expect(timers[0]!.cleared).toBe(true);
    expect((await host.status()).pending).toBeNull();
  });

  it('supports restart delay, immediate actions and sleep through fixed command arguments', async () => {
    const { host, calls } = makeHost();
    const restart = await host.invoke({ action: 'restart', delaySeconds: 120 });
    expect(calls.at(-1)).toEqual({ command: SHUTDOWN_EXE, args: ['/r', '/f', '/t', '120'] });
    expect(restart).toMatchObject({
      action: 'restart',
      scheduled: true,
      delaySeconds: 120,
      pending: { action: 'restart', executeAt: NOW + 120_000 },
    });

    await expect(host.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_ALREADY_PENDING',
    });
    await expect(host.invoke({ action: 'sleep' })).rejects.toMatchObject({
      code: 'POWER_ALREADY_PENDING',
    });
    await host.invoke({ action: 'cancel' });

    const zero = await host.invoke({ action: 'shutdown', delaySeconds: 0 });
    expect(calls.at(-1)).toEqual({ command: SHUTDOWN_EXE, args: ['/s', '/f', '/t', '0'] });
    expect(zero).toEqual({
      action: 'shutdown',
      scheduled: true,
      delaySeconds: 0,
      executeAt: NOW,
      pending: null,
    });

    const sleep = await host.invoke({ action: 'sleep' });
    expect(calls.at(-1)).toEqual({
      command: RUNDLL32_EXE,
      args: ['powrprof.dll,SetSuspendState', '0,1,0'],
    });
    expect(sleep).toEqual({
      action: 'sleep',
      scheduled: true,
      delaySeconds: 0,
      executeAt: NOW,
      pending: null,
    });
  });

  it('rejects malformed input and surfaces command failures without shell fallback', async () => {
    const { host, calls } = makeHost();
    await expect(
      (host.invoke as unknown as (input: Record<string, unknown>) => Promise<unknown>)({
        action: 'shutdown',
        delaySeconds: 3601,
      }),
    ).rejects.toMatchObject({ code: 'POWER_INVALID_REQUEST' });
    await expect(host.invoke({ action: 'sleep', delaySeconds: 5 })).rejects.toMatchObject({
      code: 'POWER_INVALID_REQUEST',
    });
    expect(calls).toHaveLength(0);

    const failing = makeHost({
      results: [{ status: 1, stderr: 'Access is denied.' }],
    });
    await expect(failing.host.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_HELPER_ERROR',
      message: expect.stringContaining('Access is denied'),
    });

    const spawnError = makeHost({
      results: [{ status: null, error: new Error('spawn ENOENT') }],
    });
    await expect(spawnError.host.invoke({ action: 'sleep' })).rejects.toMatchObject({
      code: 'POWER_HELPER_ERROR',
      message: expect.stringContaining('spawn ENOENT'),
    });
  });

  it('maps cancel edge cases: no shutdown in progress, in-progress, expired pending', async () => {
    const noPending = makeHost({
      results: [
        { status: 1116, stderr: 'No shutdown in progress' },
        { status: 1116, stderr: 'No shutdown in progress' },
      ],
    });
    const cancelNone = await noPending.host.invoke({ action: 'cancel' });
    expect(cancelNone).toEqual({ action: 'cancel', cancelled: false, pending: null });
    const cancelScheduledNone = await noPending.host.cancelScheduled();
    expect(cancelScheduledNone.ok).toBe(true);
    expect(cancelScheduledNone.error).toBeNull();

    // 本地记录仍为待执行，但系统报告没有正在进行的关机（1116）时按「无可取消」处理并清理本地状态。
    const stalePending = makeHost({
      results: [{ status: 0 }, { status: 1116, stderr: 'No shutdown in progress' }],
    });
    await stalePending.host.invoke({ action: 'shutdown', delaySeconds: 60 });
    expect(await stalePending.host.invoke({ action: 'cancel' })).toEqual({
      action: 'cancel',
      cancelled: false,
      pending: null,
    });
    expect((await stalePending.host.status()).pending).toBeNull();

    let now = NOW;
    const expired = makeHost({ now: () => now });
    await expired.host.invoke({ action: 'shutdown', delaySeconds: 60 });
    now += 60_000;
    await expect(expired.host.invoke({ action: 'cancel' })).rejects.toMatchObject({
      code: 'POWER_NOT_CANCELLABLE',
    });
    expect(expired.calls).toHaveLength(1);
    expect((await expired.host.status()).pending).toBeNull();

    const now2 = NOW;
    const inProgress = makeHost({
      now: () => now2,
      results: [
        { status: 0 },
        { status: 1190, stderr: 'A system shutdown has already been scheduled.' },
        { status: 1190, stderr: 'A system shutdown has already been scheduled.' },
      ],
    });
    await inProgress.host.invoke({ action: 'shutdown', delaySeconds: 60 });
    await expect(inProgress.host.invoke({ action: 'cancel' })).rejects.toMatchObject({
      code: 'POWER_NOT_CANCELLABLE',
    });
    const result = await inProgress.host.cancelScheduled();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('POWER_NOT_CANCELLABLE');
  });

  it('clears pending when the delay timer fires and treats install/uninstall as not applicable', async () => {
    const { host, timers } = makeHost();
    await host.invoke({ action: 'restart', delaySeconds: 30 });
    expect((await host.status()).pending?.action).toBe('restart');
    timers[0]!.callback();
    expect((await host.status()).pending).toBeNull();

    const install = await host.install();
    expect(install.ok).toBe(false);
    expect(install.error?.code).toBe('POWER_UNSUPPORTED');
    const uninstall = await host.uninstall();
    expect(uninstall.ok).toBe(false);
    expect(uninstall.error?.code).toBe('POWER_UNSUPPORTED');
  });
});
