import { describe, expect, it } from 'vitest';
import { AppError, type PowerInvokeOutput } from '@kepcup/shared';
import { HelperClientError, type PowerHelperClient } from './helper-client.js';
import { PrivilegedScriptError } from './helper-install.js';
import { createPowerHost, type PowerHostOptions } from './power-host.js';
import {
  POWER_HELPER_INSTALL_PATH,
  POWER_HELPER_PLIST_PATH,
  POWER_HELPER_SOCKET_PATH,
  type HelperRequest,
  type HelperResponse,
} from './protocol.js';

type Handler = (request: HelperRequest) => HelperResponse | Promise<HelperResponse>;

function fakeClient(handler: Handler): PowerHelperClient & { requests: HelperRequest[] } {
  const requests: HelperRequest[] = [];
  return {
    requests,
    request: async (request) => {
      requests.push(request);
      return handler(request);
    },
  };
}

const BUNDLED = '/app/Contents/Resources/power-helper/kepcup-power-helper';

function hostOptions(overrides: PowerHostOptions = {}): PowerHostOptions {
  return {
    platform: 'darwin',
    isPackaged: false,
    bundledHelperPath: BUNDLED,
    allowedUid: 501,
    socketPath: POWER_HELPER_SOCKET_PATH,
    fileExists: (target) => target === BUNDLED,
    checkSignature: () => ({ ok: true, enforced: false }),
    hashFile: () => 'ab'.repeat(32),
    runPrivileged: async () => {},
    sleep: async () => {},
    client: fakeClient(() => {
      throw new HelperClientError('HELPER_UNAVAILABLE', 'not running');
    }),
    ...overrides,
  };
}

function installedFiles(...extra: string[]): (target: string) => boolean {
  const files = new Set([BUNDLED, POWER_HELPER_INSTALL_PATH, POWER_HELPER_PLIST_PATH, ...extra]);
  return (target) => files.has(target);
}

function statusResponse(pending: unknown = null): HelperResponse {
  return {
    ok: true,
    id: null,
    result: {
      helperVersion: '1.0.0',
      pid: 99,
      allowedUid: 501,
      socketPath: POWER_HELPER_SOCKET_PATH,
      pending: pending as HelperResponse extends { ok: true } ? never : never,
    },
  } as unknown as HelperResponse;
}

describe('PowerHost (main process power backend)', () => {
  it('reports unsupported on unknown platforms and refuses install/invoke without system dialogs', async () => {
    const client = fakeClient(() => {
      throw new Error('should not be called');
    });
    const runPrivileged = async (): Promise<void> => {
      throw new Error('should not be called');
    };
    const host = createPowerHost(
      hostOptions({
        platform: 'freebsd',
        bundledHelperPath: null,
        client,
        runPrivileged,
      }),
    );
    const status = await host.status();
    expect(status).toMatchObject({
      platform: 'freebsd',
      backend: null,
      supported: false,
      available: false,
      installSupported: false,
      helperBundled: false,
      helperInstalled: false,
      helperRunning: false,
      pending: null,
      error: null,
    });
    expect(client.requests).toHaveLength(0);

    await expect(host.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      name: 'AppError',
      code: 'POWER_UNSUPPORTED',
    });
    const install = await host.install();
    expect(install.ok).toBe(false);
    expect(install.error?.code).toBe('POWER_UNSUPPORTED');
    const uninstall = await host.uninstall();
    expect(uninstall.ok).toBe(false);
    expect(uninstall.error?.code).toBe('POWER_UNSUPPORTED');
    const cancel = await host.cancelScheduled();
    expect(cancel.ok).toBe(false);
    expect(cancel.error?.code).toBe('POWER_UNSUPPORTED');
  });

  it('reports uninstalled status without probing the socket and gives install guidance when invoked', async () => {
    const client = fakeClient(() => {
      throw new Error('socket should not be probed before install');
    });
    const host = createPowerHost(hostOptions({ client, fileExists: (p) => p === BUNDLED }));
    const status = await host.status();
    expect(status.helperBundled).toBe(true);
    expect(status.helperInstalled).toBe(false);
    expect(status.helperRunning).toBe(false);
    expect(status.error).toBeNull();
    expect(client.requests).toHaveLength(0);

    const failingClient = fakeClient(() => {
      throw new HelperClientError('HELPER_UNAVAILABLE', '电源 helper 未运行或未安装（ENOENT）');
    });
    const host2 = createPowerHost(hostOptions({ client: failingClient }));
    await expect(host2.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      name: 'AppError',
      code: 'POWER_HELPER_UNAVAILABLE',
    });
    try {
      await host2.invoke({ action: 'shutdown' });
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      const message = (error as AppError).message;
      expect(message).toContain('设置 › 电源控制');
      expect(message).toContain('安装电源 helper');
      expect(message).toContain('不会弹出任何授权或确认框');
    }
  });

  it('reports installed helper status including pending shutdown plans', async () => {
    const client = fakeClient(() => ({
      ok: true,
      id: null,
      result: {
        helperVersion: '1.0.0',
        pid: 7,
        allowedUid: 501,
        socketPath: POWER_HELPER_SOCKET_PATH,
        pending: { action: 'shutdown', executeAt: 1_700_000_060_000, delaySeconds: 60 },
      },
    }));
    const host = createPowerHost(
      hostOptions({ client, fileExists: installedFiles(), isPackaged: true }),
    );
    const status = await host.status();
    expect(status).toMatchObject({
      supported: true,
      helperBundled: true,
      helperInstalled: true,
      helperRunning: true,
      helperVersion: '1.0.0',
      pending: { action: 'shutdown', executeAt: 1_700_000_060_000 },
      error: null,
    });
  });

  it('surfaces helper status errors without pretending the helper is running', async () => {
    const host = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        client: fakeClient(() => ({
          ok: false,
          id: null,
          error: { code: 'INVALID_REQUEST', message: 'bad status' },
        })),
      }),
    );
    const status = await host.status();
    expect(status.helperRunning).toBe(false);
    expect(status.error).toContain('bad status');

    const unreachable = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        client: fakeClient(() => {
          throw new HelperClientError('HELPER_UNAVAILABLE', 'helper 未运行');
        }),
      }),
    );
    const status2 = await unreachable.status();
    expect(status2.helperRunning).toBe(false);
    expect(status2.error).toContain('helper 未运行');
  });

  it('invokes whitelisted actions and maps replies to the app contract', async () => {
    let pending: unknown = null;
    const client = fakeClient((request) => {
      if (request.action === 'shutdown' || request.action === 'restart') {
        const executeAt = 1_700_000_000_000;
        return {
          ok: true,
          id: null,
          result: {
            scheduled: request.action,
            delaySeconds: request.delaySeconds ?? 60,
            executeAt,
            pending: {
              action: request.action,
              executeAt,
              delaySeconds: request.delaySeconds ?? 60,
            },
          },
        };
      }
      if (request.action === 'sleep') {
        return {
          ok: true,
          id: null,
          result: { scheduled: 'sleep', delaySeconds: 0, executeAt: 1_700_000_000_000 },
        };
      }
      if (request.action === 'cancel') {
        const had = pending !== null;
        pending = null;
        return { ok: true, id: null, result: { cancelled: had, previous: null, pending: null } };
      }
      return statusResponse(pending);
    });
    const host = createPowerHost(hostOptions({ client, fileExists: installedFiles() }));

    const shutdown = await host.invoke({ action: 'shutdown' });
    expect(client.requests.at(-1)).toMatchObject({ action: 'shutdown' });
    expect('delaySeconds' in (client.requests.at(-1) ?? {})).toBe(false);
    expect(shutdown).toEqual({
      action: 'shutdown',
      scheduled: true,
      delaySeconds: 60,
      executeAt: 1_700_000_000_000,
      pending: { action: 'shutdown', executeAt: 1_700_000_000_000 },
    });

    const restart = await host.invoke({ action: 'restart', delaySeconds: 120 });
    expect(client.requests.at(-1)).toMatchObject({ action: 'restart', delaySeconds: 120 });
    expect(restart.delaySeconds).toBe(120);

    const sleep = await host.invoke({ action: 'sleep' });
    expect(client.requests.at(-1)).toMatchObject({ action: 'sleep' });
    expect(sleep).toMatchObject({
      action: 'sleep',
      scheduled: true,
      delaySeconds: 0,
      pending: null,
    });

    const cancel = await host.invoke({ action: 'cancel' });
    expect(cancel).toEqual({
      action: 'cancel',
      cancelled: false,
      pending: null,
    });
  });

  it('rejects invalid inputs and helper failures with structured error codes', async () => {
    const client = fakeClient(() => ({
      ok: true,
      id: null,
      result: { scheduled: 'shutdown', delaySeconds: 60, executeAt: 1, pending: null },
    }));
    const host = createPowerHost(hostOptions({ client, fileExists: installedFiles() }));

    await expect(host.invoke({ action: 'sleep', delaySeconds: 5 })).rejects.toMatchObject({
      code: 'POWER_INVALID_REQUEST',
    });
    expect(client.requests).toHaveLength(0);

    await expect(
      (host.invoke as unknown as (input: Record<string, unknown>) => Promise<PowerInvokeOutput>)({
        action: 'poweroff',
      }),
    ).rejects.toMatchObject({ code: 'POWER_INVALID_REQUEST' });

    const pendingHost = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        client: fakeClient(() => ({
          ok: false,
          id: null,
          error: { code: 'ALREADY_PENDING', message: '已有待执行计划' },
        })),
      }),
    );
    await expect(pendingHost.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_ALREADY_PENDING',
    });

    const invalidHost = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        client: fakeClient(() => ({
          ok: false,
          id: null,
          error: { code: 'UNSUPPORTED_ACTION', message: 'unsupported' },
        })),
      }),
    );
    await expect(invalidHost.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_INVALID_REQUEST',
    });

    const malformedHost = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        client: fakeClient(() => ({
          ok: true,
          id: null,
          result: { scheduled: 'restart', delaySeconds: 60, executeAt: 1 },
        })),
      }),
    );
    await expect(malformedHost.invoke({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_HELPER_ERROR',
    });
  });

  it('installs via the privileged script only after signature verification and waits for readiness', async () => {
    const privilegedScripts: string[] = [];
    const client = fakeClient((request) =>
      request.action === 'status'
        ? {
            ok: true,
            id: null,
            result: {
              helperVersion: '1.0.0',
              pid: 1,
              allowedUid: 501,
              socketPath: POWER_HELPER_SOCKET_PATH,
              pending: null,
            },
          }
        : { ok: false, id: null, error: { code: 'INVALID_REQUEST', message: 'unexpected' } },
    );
    const host = createPowerHost(
      hostOptions({
        client,
        fileExists: (p) =>
          p === BUNDLED || p === POWER_HELPER_INSTALL_PATH || p === POWER_HELPER_PLIST_PATH,
        checkSignature: () => ({ ok: true, enforced: true }),
        runPrivileged: async (script) => {
          privilegedScripts.push(script);
        },
      }),
    );
    const result = await host.install();
    expect(result.ok).toBe(true);
    expect(result.status.helperRunning).toBe(true);
    expect(result.error).toBeNull();
    expect(privilegedScripts).toHaveLength(1);
    expect(privilegedScripts[0]).toContain(BUNDLED);
    expect(privilegedScripts[0]).toContain('--allowed-uid');
    expect(privilegedScripts[0]).toContain('/bin/launchctl bootstrap system');
    expect(privilegedScripts[0]).toContain(`EXPECTED_SHA256='${'ab'.repeat(32)}'`);
    expect(privilegedScripts[0]).toContain('sha256 mismatch');
    expect(client.requests.map((r) => r.action)).toEqual(['status']);
  });

  it('fails install cleanly for missing bundle, rejected signature, cancel and helper not starting', async () => {
    let privilegedCalls = 0;
    const runPrivileged = async (): Promise<void> => {
      privilegedCalls += 1;
    };

    const missing = createPowerHost(hostOptions({ fileExists: () => false, runPrivileged }));
    expect((await missing.install()).error?.code).toBe('POWER_HELPER_MISSING');

    const badSignature = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        checkSignature: () => ({ ok: false, reason: '签名不一致' }),
        runPrivileged,
      }),
    );
    const badSigResult = await badSignature.install();
    expect(badSigResult.ok).toBe(false);
    expect(badSigResult.error).toEqual({
      code: 'POWER_HELPER_SIGNATURE_INVALID',
      message: '签名不一致',
    });
    expect(privilegedCalls).toBe(0);

    const cancelled = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        runPrivileged: async () => {
          throw new PrivilegedScriptError('cancelled', '已取消管理员授权。');
        },
      }),
    );
    expect((await cancelled.install()).error?.code).toBe('POWER_INSTALL_CANCELLED');

    const failed = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        runPrivileged: async () => {
          throw new PrivilegedScriptError('failed', 'boom');
        },
      }),
    );
    const failedResult = await failed.install();
    expect(failedResult.error?.code).toBe('POWER_INSTALL_FAILED');
    expect(failedResult.error?.message).toContain('boom');

    const notStarting = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        client: fakeClient(() => {
          throw new HelperClientError('HELPER_UNAVAILABLE', 'still down');
        }),
        runPrivileged,
        sleep: async () => {},
      }),
    );
    const notStartingResult = await notStarting.install();
    expect(notStartingResult.ok).toBe(false);
    expect(notStartingResult.error?.code).toBe('POWER_HELPER_NOT_RUNNING');
  });

  it('uninstalls and cancels pending plans through the same audited path', async () => {
    const scripts: string[] = [];
    const client = fakeClient((request) => {
      if (request.action === 'cancel') {
        return { ok: true, id: null, result: { cancelled: true, previous: null, pending: null } };
      }
      return {
        ok: true,
        id: null,
        result: {
          helperVersion: '1.0.0',
          pid: 1,
          allowedUid: 501,
          socketPath: POWER_HELPER_SOCKET_PATH,
          pending: null,
        },
      };
    });
    const host = createPowerHost(
      hostOptions({
        client,
        isPackaged: true,
        fileExists: installedFiles(),
        runPrivileged: async (script) => {
          scripts.push(script);
        },
      }),
    );
    const uninstall = await host.uninstall();
    expect(uninstall.ok).toBe(true);
    expect(scripts[0]).toContain('/bin/launchctl bootout "system/$LABEL"');
    expect(scripts[0]).toContain(POWER_HELPER_INSTALL_PATH);

    const cancel = await host.cancelScheduled();
    expect(cancel.ok).toBe(true);
    expect(cancel.error).toBeNull();
    expect(client.requests.map((r) => r.action)).toContain('cancel');

    const cancelCancelled = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        runPrivileged: async () => {
          throw new PrivilegedScriptError('cancelled', 'cancelled');
        },
      }),
    );
    expect((await cancelCancelled.uninstall()).error?.code).toBe('POWER_UNINSTALL_CANCELLED');

    const cancelFailed = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        runPrivileged: async () => {
          throw new Error('disk full');
        },
      }),
    );
    const cancelFailedResult = await cancelFailed.uninstall();
    expect(cancelFailedResult.error?.code).toBe('POWER_UNINSTALL_FAILED');
    expect(cancelFailedResult.error?.message).toContain('disk full');

    const cancelErrorHost = createPowerHost(
      hostOptions({
        fileExists: installedFiles(),
        client: fakeClient(() => {
          throw new HelperClientError('HELPER_UNAVAILABLE', 'not running');
        }),
      }),
    );
    const cancelError = await cancelErrorHost.cancelScheduled();
    expect(cancelError.ok).toBe(false);
    expect(cancelError.error?.code).toBe('POWER_HELPER_UNAVAILABLE');
  });
});
