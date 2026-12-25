import { describe, expect, it } from 'vitest';
import {
  DESKTOP_ONLY_CAPABILITIES,
  TEAM_SURFACE_IDS,
  endpointCapabilityIdSchema,
  endpointHasCapability,
  getSettingItem,
  itemIdsForSettingsPaths,
  powerHostActionResultSchema,
  powerHostStatusSchema,
  powerInvokeInputSchema,
  powerInvokeOutputSchema,
  rpcMethodSchemas,
  settingsSchema,
  settingsUpdateInputSchema,
} from '../../src/index.js';

/** 电源控制（docs/design/70-macos-power-helper.md）的公共契约。 */
describe('power control settings and schemas', () => {
  it('defaults powerEnabled off and lets settings.update change it as a boolean', () => {
    expect(settingsSchema.parse({}).powerEnabled).toBe(false);
    expect(settingsUpdateInputSchema.parse({ powerEnabled: true })).toEqual({ powerEnabled: true });
    expect(settingsUpdateInputSchema.safeParse({ powerEnabled: 'yes' }).success).toBe(false);
  });

  it('registers the user-only power.control catalog item as a generic top-level scalar', () => {
    const item = getSettingItem('power.control');
    expect(item).not.toBeNull();
    expect(item?.group).toBe('power');
    expect(item?.scope).toBe('global');
    expect(item?.owner).toBe('core');
    expect(item?.write.maxMode).toBe('user-only');
    expect(item?.write.via).toBe('catalog');
    expect(item?.card).toBe('field-editor');
    expect(item?.deepLink).toEqual({
      surface: 'settings',
      section: 'power',
      anchor: 'power-control',
    });
    expect(item?.store).toEqual({
      kind: 'settings',
      paths: ['powerEnabled'],
      generic: true,
    });
    expect(item?.fields.map((field) => [field.name, field.type, field.path])).toEqual([
      ['enabled', 'toggle', 'powerEnabled'],
    ]);
    expect(itemIdsForSettingsPaths(['powerEnabled'])).toContain('power.control');
  });

  it('validates powerControl.invoke actions and bounded integer delays', () => {
    expect(powerInvokeInputSchema.parse({ action: 'shutdown' })).toEqual({ action: 'shutdown' });
    expect(powerInvokeInputSchema.parse({ action: 'restart', delaySeconds: 3600 })).toEqual({
      action: 'restart',
      delaySeconds: 3600,
    });
    expect(powerInvokeInputSchema.parse({ action: 'sleep' })).toEqual({ action: 'sleep' });
    expect(powerInvokeInputSchema.parse({ action: 'cancel' })).toEqual({ action: 'cancel' });
    for (const bad of [
      {},
      { action: 'poweroff' },
      { action: 'shutdown', delaySeconds: -1 },
      { action: 'shutdown', delaySeconds: 3601 },
      { action: 'shutdown', delaySeconds: 1.5 },
      { action: 'shutdown', delaySeconds: '60' },
    ]) {
      expect(powerInvokeInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(rpcMethodSchemas['powerControl.invoke'].input).toBe(powerInvokeInputSchema);
    expect(rpcMethodSchemas['powerControl.invoke'].output).toBe(powerInvokeOutputSchema);
  });

  it('parses invoke outputs and host status / action results', () => {
    expect(
      powerInvokeOutputSchema.parse({
        action: 'shutdown',
        scheduled: true,
        delaySeconds: 60,
        executeAt: 1_700_000_000_000,
        pending: { action: 'shutdown', executeAt: 1_700_000_000_000 },
      }).scheduled,
    ).toBe(true);
    expect(powerInvokeOutputSchema.parse({ action: 'cancel', cancelled: false }).cancelled).toBe(
      false,
    );
    expect(
      powerHostStatusSchema.parse({
        platform: 'darwin',
        backend: 'macos-launchdaemon',
        supported: true,
        available: true,
        installSupported: true,
        helperBundled: true,
        helperInstalled: true,
        helperRunning: true,
        helperVersion: '1.0.0',
        allowedUid: 501,
        socketPath: '/var/run/app.kepcup.power-helper.sock',
        pending: null,
        error: null,
      }).helperRunning,
    ).toBe(true);
    expect(
      powerHostActionResultSchema.parse({
        ok: false,
        status: powerHostStatusSchema.parse({
          platform: 'freebsd',
          backend: null,
          supported: false,
          available: false,
          installSupported: false,
          helperBundled: false,
          helperInstalled: false,
          helperRunning: false,
          helperVersion: null,
          allowedUid: 0,
          socketPath: '/var/run/app.kepcup.power-helper.sock',
          pending: null,
          error: null,
        }),
        error: { code: 'POWER_UNSUPPORTED', message: 'unsupported' },
      }).ok,
    ).toBe(false);
  });

  it('declares power-control as desktop-only and registers the power surfaces', () => {
    expect(endpointCapabilityIdSchema.options).toContain('power-control');
    expect(DESKTOP_ONLY_CAPABILITIES).toContain('power-control');
    expect(endpointHasCapability('desktop', 'power-control')).toBe(true);
    expect(endpointHasCapability('remote', 'power-control')).toBe(false);
    expect(TEAM_SURFACE_IDS).toContain('power');
    expect(TEAM_SURFACE_IDS).toContain('power-control');
  });
});
