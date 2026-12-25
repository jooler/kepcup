import { describe, expect, it } from 'vitest';
import { powerControlMethodSpecs } from './power-methods.js';
import { createPowerHost } from './power/power-host.js';

describe('powerControl.invoke (port B method spec)', () => {
  it('is keyed by the shared registry and delegates validated input to the host', async () => {
    const calls: unknown[] = [];
    const host = createPowerHost({
      platform: 'darwin',
      allowedUid: 501,
      fileExists: () => true,
      client: {
        async request(request) {
          calls.push(request);
          return {
            ok: true,
            id: request.id,
            result: {
              scheduled: 'sleep',
              delaySeconds: 0,
              executeAt: 1_700_000_000_000,
              pending: null,
            },
          };
        },
      },
    });
    const specs = powerControlMethodSpecs(host);
    expect(Object.keys(specs)).toEqual(['powerControl.invoke']);
    const spec = specs['powerControl.invoke'];
    const result = await spec.handle({ action: 'sleep' });
    expect(result).toMatchObject({ action: 'sleep', scheduled: true, delaySeconds: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ action: 'sleep' });
  });

  it('propagates structured AppError codes from the host', async () => {
    const unsupported = createPowerHost({
      platform: 'freebsd',
      fileExists: () => false,
    });
    const unsupportedSpec = powerControlMethodSpecs(unsupported)['powerControl.invoke'];
    await expect(unsupportedSpec.handle({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_UNSUPPORTED',
    });

    const linuxMissing = createPowerHost({
      platform: 'linux',
      fileExists: () => false,
    });
    const linuxSpec = powerControlMethodSpecs(linuxMissing)['powerControl.invoke'];
    await expect(linuxSpec.handle({ action: 'shutdown' })).rejects.toMatchObject({
      code: 'POWER_HELPER_UNAVAILABLE',
    });
  });
});
