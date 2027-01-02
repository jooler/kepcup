import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IndexPublicKey, Settings } from '@kepcup/shared';
import { PLUGIN_INDEX_BASE_URL } from '@kepcup/shared';
import { MarketplaceService } from '../../src/plugins/marketplace-service.js';
import type { MarketplaceSyncEvents } from '../../src/plugins/marketplace-sync.js';
import {
  buildPluginFixture,
  buildPluginIndex,
  makeMarketKey,
  memoryMarketFetch,
  pluginIndexEntryFor,
  type PluginMarketKey,
} from '@kepcup/testkit';

/**
 * MarketplaceService 的单元测试（D104 P1-1 步骤 3.2）：官方 / 自建端点解析、公钥信任根、
 * 缓存目录隔离、切换（停旧建新 + 事件）与 endpointId。
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

const NOW = Date.parse('2026-10-10T12:00:00.000Z');

interface FakeSettings {
  pluginMarketplaceUrl: string;
  pluginMarketplacePublicKey: string;
  pluginAutoCheckUpdates: boolean;
}

interface Harness {
  settings: FakeSettings;
  cacheDir: string;
  officialKey: PluginMarketKey;
  customKey: PluginMarketKey;
  events: Array<{ name: string; payload: unknown }>;
  servers: Map<string, ReturnType<typeof memoryMarketFetch>>;
  requests: Map<string, number>;
  make(options?: {
    officialKeys?: IndexPublicKey[];
    officialBaseUrl?: string;
    settings?: Partial<FakeSettings>;
  }): MarketplaceService;
  setSettings(patch: Partial<FakeSettings>): void;
}

function harness(): Harness {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'market-svc-'));
  dirs.push(cacheDir);
  const settings: FakeSettings = {
    pluginMarketplaceUrl: '',
    pluginMarketplacePublicKey: '',
    pluginAutoCheckUpdates: true,
  };
  const officialKey = makeMarketKey('official-test');
  // The service registers custom public keys under the fixed keyId 'custom' — custom
  // indexes must be signed with a key carrying that id.
  const customKey = makeMarketKey('custom');
  const calls: Array<{ name: string; payload: unknown }> = [];
  const bus = {
    emit: (name: never, payload: never) => {
      calls.push({ name, payload });
    },
  } as unknown as MarketplaceSyncEvents;
  const servers = new Map<string, ReturnType<typeof memoryMarketFetch>>();
  const requests = new Map<string, number>();
  const fetchFactory = () => async (input: string) => {
    const base =
      new URL(input).origin +
      new URL(input).pathname.replace(/\/(?:index(?:\.json)?(?:\.sig)?|search)$/, '');
    requests.set(base, (requests.get(base) ?? 0) + 1);
    const server = servers.get(base);
    if (server === undefined) return new Response('not found', { status: 404 });
    return server.fetch(input);
  };
  const clock = { t: NOW, now: () => clock.t };
  const logger = { info() {}, warn() {}, error() {} } as never;
  return {
    settings,
    cacheDir,
    officialKey,
    customKey,
    events: calls,
    servers,
    requests,
    make: (options = {}) =>
      new MarketplaceService({
        settings: {
          get: async () => ({ ...settings, ...options.settings }) as Settings,
        },
        cacheDir,
        clock,
        logger,
        events: bus,
        official: {
          keys: options.officialKeys ?? [officialKey.publicEntry],
          baseUrl: options.officialBaseUrl ?? 'https://official.example.com/plugins/v1',
        },
        fetchFactory,
        timing: { initialDelayMs: 10, intervalMs: 3600_000 },
      }),
    setSettings(patch: Partial<FakeSettings>) {
      Object.assign(settings, patch);
    },
  };
}

/** Serves a signed index (the given key) at `base` (`index` for official Connect, else `index.json`). */
async function serve(
  h: Harness,
  base: string,
  key: PluginMarketKey,
  generatedAt = NOW,
  indexFile = 'index.json',
): Promise<void> {
  const server = memoryMarketFetch(new Map());
  const fixture = await buildPluginFixture({ dir: mkdtempSync(path.join(tmpdir(), 'svc-pkg-')) });
  dirs.push(path.dirname(fixture.path));
  const entry = pluginIndexEntryFor(fixture);
  const signed = buildPluginIndex({ key, generatedAt, entries: [{ ...entry, id: 'io.a/b' }] });
  server.publish(`${base}/${indexFile}`, signed.indexBytes);
  server.publish(`${base}/index.json.sig`, Buffer.from(`${signed.sig}\n`));
  h.servers.set(base, server);
}

describe('official endpoint', () => {
  it('resolves the official market when the url is empty', async () => {
    const h = harness();
    const service = h.make();
    expect(await service.isOfficial()).toBe(true);
    expect(await service.endpointId()).toBe('https://official.example.com/plugins/v1');
    const sync = await service.current();
    expect(sync).not.toBeNull();
    expect(sync!.endpoint).toBe('official');
    expect(await service.status()).toMatchObject({ state: 'stale', endpoint: 'official' });
  });

  it('stays enabled with no signing keys (Connect direct index, design 72 §2.2)', async () => {
    const h = harness();
    const service = h.make({ officialKeys: [] });
    const sync = await service.current();
    expect(sync).not.toBeNull();
    expect(sync!.unsigned).toBe(true);
    expect(await service.status()).toMatchObject({
      state: 'stale',
      disabledReason: null,
      endpoint: 'official',
    });
  });

  it('requests the Connect index endpoint (/index) and never index.json.sig', async () => {
    const h = harness();
    const server = memoryMarketFetch(new Map());
    const fixture = await buildPluginFixture({ dir: mkdtempSync(path.join(tmpdir(), 'svc-pkg-')) });
    dirs.push(path.dirname(fixture.path));
    const base = 'https://connect.example.com/api/v1/plugins';
    const entry = { ...pluginIndexEntryFor(fixture), id: 'io.a/direct' };
    server.publish(
      `${base}/index`,
      Buffer.from(JSON.stringify({ version: 1, generatedAt: NOW, entries: [entry], revoked: [] })),
    );
    h.servers.set(base, server);
    const service = h.make({ officialBaseUrl: base, officialKeys: [] });
    const sync = (await service.current())!;
    expect((await sync.sync()).state).toBe('ok');
    expect(server.requests).toContain(`${base}/index`);
    expect(server.requests.some((url) => url.endsWith('index.json.sig'))).toBe(false);
    expect(sync.entries()).toHaveLength(1);
  });

  it('accepts a direct index without index.json.sig and resolves relative downloadUrl', async () => {
    const h = harness();
    const server = memoryMarketFetch(new Map());
    const fixture = await buildPluginFixture({ dir: mkdtempSync(path.join(tmpdir(), 'svc-pkg-')) });
    dirs.push(path.dirname(fixture.path));
    const base = 'https://official.example.com/plugins/v1';
    const entry = {
      ...pluginIndexEntryFor(fixture),
      id: 'io.a/direct',
      encrypted: true,
      downloadUrl: '/api/v1/plugins/io.a%2Fdirect/versions/1.0.0/package',
    };
    const body = {
      version: 1,
      generatedAt: NOW,
      keyId: 'connect-direct',
      entries: [entry],
      revoked: [],
    };
    server.publish(`${base}/index`, Buffer.from(JSON.stringify(body)));
    h.servers.set(base, server);
    const service = h.make();
    const sync = (await service.current())!;
    expect((await sync.sync()).state).toBe('ok');
    expect(sync.entries()).toHaveLength(1);
    expect(sync.entries()[0]!.encrypted).toBe(true);
    expect(sync.entries()[0]!.downloadUrl).toBe(
      'https://official.example.com/api/v1/plugins/io.a%2Fdirect/versions/1.0.0/package',
    );
    // The signature file is never requested for the official endpoint.
    expect(server.requests.includes(`${base}/index.json.sig`)).toBe(false);
  });
});

describe('custom endpoint', () => {
  it('is disabled with no_custom_key when no public key is registered', async () => {
    const h = harness();
    const service = h.make();
    h.setSettings({ pluginMarketplaceUrl: 'https://self.example.com/plugins/v1' });
    expect(await service.current()).toBeNull();
    expect(await service.isOfficial()).toBe(false);
    expect(await service.status()).toMatchObject({
      state: 'disabled',
      disabledReason: 'no_custom_key',
      endpoint: 'custom',
    });
    expect(await service.endpointId()).toBe('https://self.example.com/plugins/v1');
  });

  it('verifies with the registered custom key and rejects an official-signed index', async () => {
    const h = harness();
    await serve(h, 'https://self.example.com/plugins/v1', h.customKey);
    const service = h.make();
    h.setSettings({
      pluginMarketplaceUrl: 'https://self.example.com/plugins/v1',
      pluginMarketplacePublicKey: h.customKey.publicEntry.publicKey,
    });
    const sync = await service.current();
    expect(sync).not.toBeNull();
    expect(sync!.endpoint).toBe('custom');
    expect((await sync!.sync()).state).toBe('ok');
    expect(sync!.entries()).toHaveLength(1);
    // Custom tiers cap at community even though the index says verified.
    expect(sync!.entries()[0]!.tier).toBe('community');
  });

  it('rejects an index signed with the official key on a custom endpoint', async () => {
    const h = harness();
    await serve(h, 'https://self.example.com/plugins/v1', h.officialKey);
    const service = h.make();
    h.setSettings({
      pluginMarketplaceUrl: 'https://self.example.com/plugins/v1',
      pluginMarketplacePublicKey: h.customKey.publicEntry.publicKey,
    });
    const sync = (await service.current())!;
    // The official keyId is not registered on the custom endpoint → rejected outright.
    expect((await sync.sync()).state).toBe('degraded');
    expect((await sync.sync()).error).toContain('unknown_key');
    expect(sync.entries()).toEqual([]);
  });
});

describe('endpoint switch', () => {
  it('stops the old instance, uses an independent cache dir and announces the switch', async () => {
    vi.useFakeTimers();
    const h = harness();
    await serve(h, 'https://official.example.com/plugins/v1', h.officialKey, NOW, 'index');
    await serve(h, 'https://self.example.com/plugins/v1', h.customKey);
    const service = h.make();
    await service.start();
    const official = (await service.current())!;
    await vi.advanceTimersByTimeAsync(50);
    const officialRequests = h.requests.get('https://official.example.com/plugins/v1') ?? 0;
    expect(officialRequests).toBeGreaterThan(0);

    h.setSettings({
      pluginMarketplaceUrl: 'https://self.example.com/plugins/v1',
      pluginMarketplacePublicKey: h.customKey.publicEntry.publicKey,
    });
    const custom = (await service.current())!;
    expect(custom).not.toBe(official);
    expect(custom.endpoint).toBe('custom');
    await custom.sync();
    expect(custom.entries()).toHaveLength(1);
    // The old instance no longer pulls: advance well past its interval.
    await vi.advanceTimersByTimeAsync(10 * 3600_000);
    expect(h.requests.get('https://official.example.com/plugins/v1')).toBe(officialRequests);
    expect(h.events).toContainEqual({
      name: 'plugins.marketplace.updated',
      payload: { generatedAt: null },
    });
    service.stop();
  });

  it('switching back to official stops the custom instance', async () => {
    const h = harness();
    await serve(h, 'https://self.example.com/plugins/v1', h.customKey);
    const service = h.make();
    h.setSettings({
      pluginMarketplaceUrl: 'https://self.example.com/plugins/v1',
      pluginMarketplacePublicKey: h.customKey.publicEntry.publicKey,
    });
    const custom = (await service.current())!;
    expect(custom.endpoint).toBe('custom');
    h.setSettings({ pluginMarketplaceUrl: '', pluginMarketplacePublicKey: '' });
    const official = (await service.current())!;
    expect(official).not.toBe(custom);
    expect(official.endpoint).toBe('official');
  });
});

describe('endpointId normalization', () => {
  it('trims trailing slashes of a custom url', async () => {
    const h = harness();
    const service = h.make();
    h.setSettings({ pluginMarketplaceUrl: 'https://self.example.com/plugins/v1///' });
    expect(await service.endpointId()).toBe('https://self.example.com/plugins/v1');
  });

  it('falls back to the shared official base url constant by default', async () => {
    const h = harness();
    const service = h.make({ officialBaseUrl: PLUGIN_INDEX_BASE_URL, officialKeys: [] });
    expect(PLUGIN_INDEX_BASE_URL).toBe('https://connect.yihu.team/api/v1/plugins');
    expect(await service.endpointId()).toBe(PLUGIN_INDEX_BASE_URL);
    expect((await service.status()).disabledReason).toBeNull();
  });

  it('recognises the legacy official endpointId as an alias only on the official endpoint', async () => {
    const h = harness();
    const service = h.make();
    expect(await service.matchesEndpointId(await service.endpointId())).toBe(true);
    // 升级前官方插件行里记的是旧域名 endpointId。
    expect(await service.matchesEndpointId('https://dl.kepcup.com/plugins/v1')).toBe(true);
    expect(await service.matchesEndpointId('https://dl.kepcup.com/plugins/v1/')).toBe(true);
    expect(await service.matchesEndpointId('https://other.example.com/plugins/v1')).toBe(false);
    expect(await service.matchesEndpointId(null)).toBe(false);

    h.setSettings({
      pluginMarketplaceUrl: 'https://self.example.com/plugins/v1',
      pluginMarketplacePublicKey: h.customKey.publicEntry.publicKey,
    });
    expect(await service.matchesEndpointId('https://self.example.com/plugins/v1')).toBe(true);
    expect(await service.matchesEndpointId('https://dl.kepcup.com/plugins/v1')).toBe(false);
  });
});

describe('server-side search (design 72 §3.1)', () => {
  it('searches the official Connect endpoint and merges hits into the local entries view', async () => {
    const h = harness();
    const base = 'https://connect.example.com/api/v1/plugins';
    const server = memoryMarketFetch(new Map());
    const fixture = await buildPluginFixture({
      dir: mkdtempSync(path.join(tmpdir(), 'svc-pkg-')),
    });
    dirs.push(path.dirname(fixture.path));
    const indexed = { ...pluginIndexEntryFor(fixture), id: 'io.a/indexed' };
    const hit = { ...pluginIndexEntryFor(fixture), id: 'io.a/searched', tier: 'community' };
    server.publish(
      `${base}/index`,
      Buffer.from(
        JSON.stringify({ version: 1, generatedAt: NOW, entries: [indexed], revoked: [] }),
      ),
    );
    server.publish(
      `${base}/search?q=github&limit=20`,
      Buffer.from(JSON.stringify({ entries: [hit] })),
    );
    h.servers.set(base, server);
    const service = h.make({ officialBaseUrl: base, officialKeys: [] });
    await (await service.current())!.sync();
    const hits = await service.search('  github  ');
    expect(hits.map((entry) => entry.id)).toEqual(['io.a/searched']);
    expect(server.requests).toContain(`${base}/search?q=github&limit=20`);
    const sync = await service.current();
    expect(
      sync!
        .entries()
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(['io.a/indexed', 'io.a/searched']);
  });

  it('returns [] from search on a custom endpoint (no backend search)', async () => {
    const h = harness();
    const base = 'https://self.example.com/plugins/v1';
    h.setSettings({
      pluginMarketplaceUrl: base,
      pluginMarketplacePublicKey: h.customKey.publicEntry.publicKey,
    });
    await serve(h, base, h.customKey, NOW, 'index.json');
    const service = h.make();
    const sync = (await service.current())!;
    await sync.sync();
    expect(await service.search('github')).toEqual([]);
  });
});
