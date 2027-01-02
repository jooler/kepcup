import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { PluginInspectOutput, PluginSummary } from '@kepcup/shared';
import { PluginStore, withRemoteSource } from '@kepcup/core';
import {
  buildPluginFixture,
  buildPluginIndex,
  createTestStack,
  makeBot,
  makeMarketKey,
  pluginIndexEntryFor,
  type TestStack,
} from '@kepcup/testkit';
import { bindPluginsMethods } from '../../src/rpc/plugins-bindings.js';
import type { DirectoryFetch } from '../../src/plugins/marketplace-sync.js';

/**
 * 插件市场集成（D104 P1-1 步骤 4）：签名索引同步 → `plugins.marketplace.list / refresh` →
 * `plugins.inspect / install` 的 marketplace 来源全流程（下载、sha256 / 清单核对、撤销、
 * `updateAvailable`）、官方与自建端点切换、防回滚与篡改拒绝、定时开关、远程端点约束。
 */

const root = mkdtempSync(path.join(tmpdir(), 'plugins-marketplace-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

const OFFICIAL_BASE = 'https://market.test/plugins/v1';
const CUSTOM_BASE = 'https://self.test/plugins/v1';
const T1 = Date.parse('2026-10-09T00:00:00.000Z');
const T2 = Date.parse('2026-10-10T00:00:00.000Z');
const T3 = Date.parse('2026-10-11T00:00:00.000Z');
const T4 = Date.parse('2026-10-12T00:00:00.000Z');

interface Package {
  id: string;
  version: string;
  sha256: string;
  size: number;
  path: string;
}

async function makePackage(options: { id?: string; version?: string } = {}): Promise<Package> {
  const fixture = await buildPluginFixture({
    dir: mkdtempSync(path.join(root, 'pkg-')),
    manifest: {
      ...(options.id !== undefined ? { id: options.id } : {}),
      ...(options.version !== undefined ? { version: options.version } : {}),
    },
    skills: [{ name: 'market-demo' }],
  });
  const manifest = fixture.manifest as { id: string; version: string };
  return {
    id: manifest.id,
    version: manifest.version,
    sha256: fixture.sha256,
    size: fixture.size,
    path: fixture.path,
  };
}

/** In-memory market + package server wired into the test stack (fresh ETags per put). */
class Market {
  readonly requests: string[] = [];
  readonly #files = new Map<string, Buffer>();
  readonly #etags = new Map<string, string>();
  #version = 0;
  readonly fetch: DirectoryFetch = async (input, init) => {
    this.requests.push(input);
    const file = this.#files.get(input);
    if (file === undefined) return new Response('not found', { status: 404 });
    const etag = this.#etags.get(input) ?? '"missing"';
    if ((init?.headers?.['if-none-match'] ?? null) === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }
    return new Response(new Uint8Array(file), { status: 200, headers: { etag } });
  };
  get indexRequests(): number {
    return this.requests.filter(
      (url) => (url.endsWith('/index') || url.endsWith('/index.json')) && !url.endsWith('.sig'),
    ).length;
  }
  put(url: string, bytes: Buffer): void {
    this.#files.set(url, bytes);
    this.#etags.set(url, `"v${++this.#version}"`);
  }
  drop(url: string): void {
    this.#files.delete(url);
  }
  publish(input: {
    base: string;
    key: ReturnType<typeof makeMarketKey>;
    generatedAt: number;
    entries: Array<Record<string, unknown>>;
    revoked?: Array<Record<string, unknown>>;
    tamperedIndex?: boolean;
    badSignature?: boolean;
  }): void {
    const signed = buildPluginIndex({
      key: input.key,
      generatedAt: input.generatedAt,
      entries: input.entries,
      ...(input.revoked !== undefined ? { revoked: input.revoked } : {}),
    });
    const indexBytes =
      input.tamperedIndex === true
        ? Buffer.from(signed.indexBytes.toString('utf8').replace('"1.0.0"', '"9.9.9"'))
        : signed.indexBytes;
    const indexFile = input.base === OFFICIAL_BASE ? 'index' : 'index.json';
    this.put(`${input.base}/${indexFile}`, indexBytes);
    if (indexFile === 'index.json') {
      this.put(
        `${input.base}/index.json.sig`,
        Buffer.from(`${input.badSignature === true ? `${'A'.repeat(86)}==` : signed.sig}\n`),
      );
    }
  }
  servePackage(base: string, pkg: Package): void {
    this.put(`${base}/${pkg.sha256}.kepcup`, readFileSync(pkg.path));
  }
}

interface Rig {
  stack: TestStack;
  market: Market;
  officialKey: ReturnType<typeof makeMarketKey>;
  customKey: ReturnType<typeof makeMarketKey>;
}

const stacks: TestStack[] = [];
afterAll(() => {
  for (const stack of stacks.splice(0)) void stack.cleanup();
});

async function setup(
  options: {
    officialKeys?: boolean;
    /** Explicit official key (tests that publish the index before the stack starts). */
    officialKey?: ReturnType<typeof makeMarketKey>;
    baseUrl?: string;
    fetch?: DirectoryFetch;
    downloadFetch?: DirectoryFetch;
    intervalMs?: number;
    initialDelayMs?: number;
  } = {},
): Promise<Rig> {
  const market = new Market();
  const officialKey = options.officialKey ?? makeMarketKey('official-test');
  const customKey = makeMarketKey('custom');
  const stack = await createTestStack({
    mcpbRuntimes: { node: { command: process.execPath, version: '24.21.0' } },
    pluginMarketplace: {
      // 空公钥列表 = 市场关闭（生产常量在公钥登记后非空，这里显式给空来测这个行为）。
      ...(options.officialKeys === false ? { keys: [] } : { keys: [officialKey.publicEntry] }),
      baseUrl: options.baseUrl ?? OFFICIAL_BASE,
      fetch: options.fetch ?? market.fetch,
      ...(options.downloadFetch !== undefined ? { downloadFetch: options.downloadFetch } : {}),
      ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
      ...(options.initialDelayMs !== undefined
        ? { initialDelayMs: options.initialDelayMs }
        : { initialDelayMs: 3600_000 }),
    },
  });
  stacks.push(stack);
  return { stack, market, officialKey, customKey };
}

async function marketList(stack: TestStack) {
  return (await stack.core.rpc.call('plugins.marketplace.list', undefined)) as {
    status: {
      state: string;
      disabledReason: string | null;
      lastSync: number | null;
      error: string | null;
      endpoint: string;
    };
    entries: Array<{
      id: string;
      version: string;
      tier: string;
      compatible: boolean;
      incompatibleReason: string | null;
      capabilitySummary: string;
      installed: { version: string; updateAvailable: boolean } | null;
      revoked: string | null;
      iconDataUri: string | null;
    }>;
  };
}

async function refresh(stack: TestStack) {
  return (await stack.core.rpc.call('plugins.marketplace.refresh', undefined)) as {
    status: { state: string; error: string | null };
  };
}

describe('plugins marketplace integration (P1-1)', () => {
  it('官方端点不依赖签名公钥：公钥列表为空时市场仍启用，且不请求 index.json.sig', async () => {
    const { stack, market } = await setup({ officialKeys: false, initialDelayMs: 10 });
    const list = await marketList(stack);
    expect(list.status.disabledReason).toBeNull();
    expect(list.status.state).not.toBe('disabled');
    expect(list.entries).toEqual([]);
    await expect(
      stack.core.rpc.call('plugins.inspect', {
        source: { kind: 'marketplace', id: 'io.a/b' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // 官方端点走 Connect 直连索引（设计 72 §2.2）：永远不会拉取签名文件。
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(market.requests.some((url) => url.endsWith('/index.json.sig'))).toBe(false);
  }, 30_000);

  it('注入测试密钥后 refresh → list → inspect → install 全流程', async () => {
    const { stack, market, officialKey } = await setup();
    const pkg = await makePackage({ id: 'io.official/demo', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, pkg);
    const icon =
      'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=';
    const entry = pluginIndexEntryFor(
      {
        path: pkg.path,
        sha256: pkg.sha256,
        size: pkg.size,
        manifest: { id: pkg.id, version: pkg.version } as never,
      },
      {
        downloadUrl: `${OFFICIAL_BASE}/${pkg.sha256}.kepcup`,
        summary: { icon },
      },
    );
    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T1, entries: [entry] });

    const refreshed = await refresh(stack);
    expect(refreshed.status.state).toBe('ok');
    const list = await marketList(stack);
    expect(list.entries).toHaveLength(1);
    expect(list.entries[0]).toMatchObject({
      id: pkg.id,
      version: '1.0.0',
      tier: 'verified',
      compatible: true,
      installed: null,
      revoked: null,
      iconDataUri: icon,
    });

    const inspect = (await stack.core.rpc.call('plugins.inspect', {
      source: { kind: 'marketplace', id: pkg.id },
    })) as PluginInspectOutput;
    expect(inspect).toMatchObject({
      id: pkg.id,
      version: '1.0.0',
      origin: 'marketplace',
      tier: 'verified',
      packageSha256: pkg.sha256,
      installable: true,
    });

    const install = (await stack.core.rpc.call('plugins.install', {
      source: { kind: 'marketplace', id: pkg.id },
      sha256: inspect.packageSha256,
      userConfig: {},
    })) as { plugin: PluginSummary };
    expect(install.plugin).toMatchObject({
      id: pkg.id,
      origin: 'marketplace',
      tier: 'verified',
      marketplace: OFFICIAL_BASE,
      revoked: null,
    });
    const plugins = (await stack.core.rpc.call('plugins.list', undefined)) as {
      plugins: PluginSummary[];
    };
    expect(plugins.plugins[0]).toMatchObject({
      origin: 'marketplace',
      tier: 'verified',
      marketplace: OFFICIAL_BASE,
    });
  }, 60_000);

  it('capabilitySummary：索引携带则原样透出；老条目缺省按 categories 回退推导（P4）', async () => {
    const { stack, market, officialKey } = await setup();
    const carried = await makePackage({ id: 'io.official/summarized', version: '1.0.0' });
    const legacy = await makePackage({ id: 'io.official/legacy', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, carried);
    market.servePackage(OFFICIAL_BASE, legacy);
    const carriedEntry = pluginIndexEntryFor(
      {
        path: carried.path,
        sha256: carried.sha256,
        size: carried.size,
        manifest: { id: carried.id, version: carried.version } as never,
      },
      {
        downloadUrl: `${OFFICIAL_BASE}/${carried.sha256}.kepcup`,
        capabilitySummary: '提供 1 个技能（market-demo）',
      },
    );
    const legacyEntry = pluginIndexEntryFor(
      {
        path: legacy.path,
        sha256: legacy.sha256,
        size: legacy.size,
        manifest: { id: legacy.id, version: legacy.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${legacy.sha256}.kepcup`, categories: ['skill', 'mcp'] },
    );
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T1,
      entries: [carriedEntry, legacyEntry],
    });
    expect((await refresh(stack)).status.state).toBe('ok');
    const list = await marketList(stack);
    expect(list.entries.find((entry) => entry.id === carried.id)?.capabilitySummary).toBe(
      '提供 1 个技能（market-demo）',
    );
    expect(list.entries.find((entry) => entry.id === legacy.id)?.capabilitySummary).toBe(
      '提供技能、工具能力',
    );
  }, 60_000);

  it('篡改：包字节 / 包内清单与索引不符 → 全部拒绝（官方索引不再验签）', async () => {
    const { stack, market, officialKey } = await setup();
    const pkg = await makePackage({ id: 'io.official/tamper', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, pkg);
    const entry = pluginIndexEntryFor(
      {
        path: pkg.path,
        sha256: pkg.sha256,
        size: pkg.size,
        manifest: { id: pkg.id, version: pkg.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${pkg.sha256}.kepcup` },
    );
    // 官方端点走 Connect 直连索引（设计 72 §2.2）：签名文件损坏也不影响同步。
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T1,
      entries: [entry],
      badSignature: true,
    });
    expect((await refresh(stack)).status.state).toBe('ok');

    // 索引正常但包字节被改：sha256 不符 → install 拒绝且没有装上。
    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T3, entries: [entry] });
    expect((await refresh(stack)).status.state).toBe('ok');
    market.put(`${OFFICIAL_BASE}/${pkg.sha256}.kepcup`, Buffer.from('tampered-bytes'));
    await expect(
      stack.core.rpc.call('plugins.install', {
        source: { kind: 'marketplace', id: pkg.id },
        sha256: pkg.sha256,
        userConfig: {},
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_INVALID' });
    market.servePackage(OFFICIAL_BASE, pkg);

    // 服务端送来的包字节与索引 sha256 不符：inspect 也在同意面板之前拒绝（下载层校验，
    // 到不了注册表的清单核对）。
    const other = await makePackage({ id: 'io.official/other', version: '1.0.0' });
    market.put(`${OFFICIAL_BASE}/${pkg.sha256}.kepcup`, readFileSync(other.path));
    await expect(
      stack.core.rpc.call('plugins.inspect', {
        source: { kind: 'marketplace', id: pkg.id },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_INVALID' });
    await expect(
      stack.core.rpc.call('plugins.install', {
        source: { kind: 'marketplace', id: pkg.id },
        sha256: pkg.sha256,
        userConfig: {},
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_INVALID' });
    market.servePackage(OFFICIAL_BASE, pkg);

    // 索引条目谎报身份（sha256 / 字节都对得上，但条目 version ≠ 包内清单 version）：
    // 下载与 staging 一路通过，由注册表的「包内清单与索引一致」校验在 inspect（同意面板
    // 之前）与 install 两处拒绝（P1-1 步骤 4.1）。
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T4,
      entries: [{ ...entry, version: '9.9.9' }],
    });
    expect((await refresh(stack)).status.state).toBe('ok');
    await expect(
      stack.core.rpc.call('plugins.inspect', {
        source: { kind: 'marketplace', id: pkg.id },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_INVALID' });
    await expect(
      stack.core.rpc.call('plugins.install', {
        source: { kind: 'marketplace', id: pkg.id },
        sha256: pkg.sha256,
        userConfig: {},
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_INVALID' });
    const plugins = (await stack.core.rpc.call('plugins.list', undefined)) as {
      plugins: PluginSummary[];
    };
    expect(plugins.plugins).toHaveLength(0);
  }, 60_000);

  it('防回滚：更旧的合法索引被拒并保留旧视图', async () => {
    const { stack, market, officialKey } = await setup();
    const pkg = await makePackage({ id: 'io.official/rollback', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, pkg);
    const entry = pluginIndexEntryFor(
      {
        path: pkg.path,
        sha256: pkg.sha256,
        size: pkg.size,
        manifest: { id: pkg.id, version: pkg.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${pkg.sha256}.kepcup` },
    );
    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T2, entries: [entry] });
    expect((await refresh(stack)).status.state).toBe('ok');

    const newer = await makePackage({ id: 'io.official/rollback', version: '1.1.0' });
    market.servePackage(OFFICIAL_BASE, newer);
    const newerEntry = pluginIndexEntryFor(
      {
        path: newer.path,
        sha256: newer.sha256,
        size: newer.size,
        manifest: { id: newer.id, version: newer.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${newer.sha256}.kepcup` },
    );
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T3,
      entries: [newerEntry],
    });
    expect((await refresh(stack)).status.state).toBe('ok');

    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T1, entries: [entry] });
    const rolled = await refresh(stack);
    expect(rolled.status.error).toContain('rollback');
    const list = await marketList(stack);
    expect(list.entries.map((item) => item.version)).toEqual(['1.1.0']);
  }, 60_000);

  it('撤销：disable 自动停用已装插件、再装被拒；warn 只标记', async () => {
    const { stack, market, officialKey } = await setup();
    const { core } = stack;
    const bot = await makeBot(core, 'market-bot');
    const pkg = await makePackage({ id: 'io.official/revoke', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, pkg);
    const entry = pluginIndexEntryFor(
      {
        path: pkg.path,
        sha256: pkg.sha256,
        size: pkg.size,
        manifest: { id: pkg.id, version: pkg.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${pkg.sha256}.kepcup` },
    );
    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T1, entries: [entry] });
    await refresh(stack);
    const inspect = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'marketplace', id: pkg.id },
    })) as PluginInspectOutput;
    await core.rpc.call('plugins.install', {
      source: { kind: 'marketplace', id: pkg.id },
      sha256: inspect.packageSha256,
      userConfig: {},
    });

    // 新索引：disable 撤销 → 采纳后已装插件被自动停用（技能消失）。
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T2,
      entries: [entry],
      revoked: [{ id: pkg.id, action: 'disable', reason: 'malware' }],
    });
    await refresh(stack);
    // 撤销执行走注册表互斥锁（fire-and-forget）：等它落定。
    await vi.waitFor(async () => {
      const disabled = (await core.rpc.call('plugins.list', undefined)) as {
        plugins: PluginSummary[];
      };
      expect(disabled.plugins[0]).toMatchObject({ enabled: false, revoked: 'disable' });
    });
    const disabled = (await core.rpc.call('plugins.list', undefined)) as {
      plugins: PluginSummary[];
    };
    expect(disabled.plugins[0]).toMatchObject({ enabled: false, revoked: 'disable' });
    const skills = (await core.rpc.call('skills.list', { botId: bot.id })) as {
      skills: Array<{ name: string; scope: string }>;
    };
    expect(skills.skills.filter((skill) => skill.scope === 'public')).toHaveLength(0);

    // 再装被拒。
    await expect(
      core.rpc.call('plugins.install', {
        source: { kind: 'marketplace', id: pkg.id },
        sha256: inspect.packageSha256,
        userConfig: {},
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_INVALID' });

    // warn 只标记：不改变 enabled，只给 revoked 字段。
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T3,
      entries: [entry],
      revoked: [{ id: pkg.id, action: 'warn' }],
    });
    await refresh(stack);
    const warned = (await core.rpc.call('plugins.list', undefined)) as {
      plugins: PluginSummary[];
    };
    expect(warned.plugins[0]).toMatchObject({ enabled: false, revoked: 'warn' });
  }, 90_000);

  it('updateAvailable：索引有更高版本给出标记，被撤销后消失', async () => {
    const { stack, market, officialKey } = await setup();
    const { core } = stack;
    const v1 = await makePackage({ id: 'io.official/updates', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, v1);
    const entryV1 = pluginIndexEntryFor(
      {
        path: v1.path,
        sha256: v1.sha256,
        size: v1.size,
        manifest: { id: v1.id, version: v1.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${v1.sha256}.kepcup` },
    );
    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T1, entries: [entryV1] });
    await refresh(stack);
    const inspect = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'marketplace', id: v1.id },
    })) as PluginInspectOutput;
    await core.rpc.call('plugins.install', {
      source: { kind: 'marketplace', id: v1.id },
      sha256: inspect.packageSha256,
      userConfig: {},
    });

    const v2 = await makePackage({ id: 'io.official/updates', version: '1.1.0' });
    market.servePackage(OFFICIAL_BASE, v2);
    const entryV2 = pluginIndexEntryFor(
      {
        path: v2.path,
        sha256: v2.sha256,
        size: v2.size,
        manifest: { id: v2.id, version: v2.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${v2.sha256}.kepcup` },
    );
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T2,
      entries: [entryV1, entryV2],
    });
    await refresh(stack);
    let list = await marketList(stack);
    expect(list.entries[0]!.installed).toEqual({ version: '1.0.0', updateAvailable: true });
    let plugins = (await core.rpc.call('plugins.list', undefined)) as { plugins: PluginSummary[] };
    expect(plugins.plugins[0]!.updateAvailable).toEqual({ version: '1.1.0' });

    // 1.1.0 被撤销 → updateAvailable 回落 null（1.0.0 未被撤销）。
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T3,
      entries: [entryV1, entryV2],
      revoked: [{ id: v1.id, version: '1.1.0', action: 'warn' }],
    });
    await refresh(stack);
    list = await marketList(stack);
    expect(list.entries[0]!.installed).toEqual({ version: '1.0.0', updateAvailable: false });
    plugins = (await core.rpc.call('plugins.list', undefined)) as { plugins: PluginSummary[] };
    expect(plugins.plugins[0]!.updateAvailable).toBeNull();
  }, 90_000);

  it('旧官方 endpointId 行（真实 MarketplaceService）：撤销 / updateAvailable / inspect / 更新后迁到当前端点', async () => {
    const { stack, market, officialKey } = await setup();
    const { core } = stack;
    const LEGACY = 'https://dl.kepcup.com/plugins/v1';
    const v1 = await makePackage({ id: 'io.official/legacy-ep', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, v1);
    const entryV1 = pluginIndexEntryFor(
      {
        path: v1.path,
        sha256: v1.sha256,
        size: v1.size,
        manifest: { id: v1.id, version: v1.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${v1.sha256}.kepcup` },
    );
    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T1, entries: [entryV1] });
    await refresh(stack);
    const inspect1 = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'marketplace', id: v1.id },
    })) as PluginInspectOutput;
    await core.rpc.call('plugins.install', {
      source: { kind: 'marketplace', id: v1.id },
      sha256: inspect1.packageSha256,
      userConfig: {},
    });
    // 模拟升级前旧客户端写入的官方 endpointId。
    const store = new PluginStore(core.services.mainDb!);
    await store.update(v1.id, { marketplace: LEGACY });
    expect((await store.get(v1.id))?.marketplace).toBe(LEGACY);

    // 撤销名单经旧别名命中已装行。
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T2,
      entries: [entryV1],
      revoked: [{ id: v1.id, version: '1.0.0', action: 'warn' }],
    });
    await refresh(stack);
    let plugins = (await core.rpc.call('plugins.list', undefined)) as {
      plugins: PluginSummary[];
    };
    expect(plugins.plugins[0]).toMatchObject({ marketplace: LEGACY, revoked: 'warn' });

    // 新版本：updateAvailable / inspect（真服务 matchesEndpointId）→ 更新写入当前端点。
    const v2 = await makePackage({ id: 'io.official/legacy-ep', version: '1.1.0' });
    market.servePackage(OFFICIAL_BASE, v2);
    const entryV2 = pluginIndexEntryFor(
      {
        path: v2.path,
        sha256: v2.sha256,
        size: v2.size,
        manifest: { id: v2.id, version: v2.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${v2.sha256}.kepcup` },
    );
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T3,
      entries: [entryV1, entryV2],
    });
    await refresh(stack);
    plugins = (await core.rpc.call('plugins.list', undefined)) as { plugins: PluginSummary[] };
    expect(plugins.plugins[0]).toMatchObject({
      marketplace: LEGACY,
      revoked: null,
      updateAvailable: { version: '1.1.0' },
    });
    const inspect2 = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'marketplace', id: v1.id },
    })) as PluginInspectOutput;
    expect(inspect2).toMatchObject({ existing: { version: '1.0.0' }, installable: true });
    expect(inspect2.update).toMatchObject({ from: '1.0.0' });
    const updated = (await core.rpc.call('plugins.update', {
      id: v1.id,
      sha256: v2.sha256,
      userConfig: {},
    })) as { plugin: PluginSummary };
    expect(updated.plugin).toMatchObject({ version: '1.1.0', marketplace: OFFICIAL_BASE });
    expect((await store.get(v1.id))?.marketplace).toBe(OFFICIAL_BASE);
  }, 90_000);

  it('自建端点：无公钥关闭；登记公钥后用自己的密钥、封顶 community；切回官方后旧实例停止', async () => {
    const { stack, market, officialKey, customKey } = await setup();
    const { core } = stack;

    // 无公钥 → no_custom_key。
    await core.rpc.call('settings.update', { pluginMarketplaceUrl: CUSTOM_BASE });
    let list = await marketList(stack);
    expect(list.status).toMatchObject({
      state: 'disabled',
      disabledReason: 'no_custom_key',
      endpoint: 'custom',
    });

    // 官方公钥签的索引被自建端点拒绝（unknown_key：官方 keyId 未登记）。
    const pkg = await makePackage({ id: 'io.self/demo', version: '1.0.0' });
    market.servePackage(CUSTOM_BASE, pkg);
    const entry = pluginIndexEntryFor(
      {
        path: pkg.path,
        sha256: pkg.sha256,
        size: pkg.size,
        manifest: { id: pkg.id, version: pkg.version } as never,
      },
      { downloadUrl: `${CUSTOM_BASE}/${pkg.sha256}.kepcup` },
    );
    market.publish({ base: CUSTOM_BASE, key: officialKey, generatedAt: T1, entries: [entry] });
    await core.rpc.call('settings.update', {
      pluginMarketplaceUrl: CUSTOM_BASE,
      pluginMarketplacePublicKey: customKey.publicEntry.publicKey,
    });
    expect((await refresh(stack)).status).toMatchObject({ state: 'degraded', endpoint: 'custom' });
    expect((await marketList(stack)).entries).toEqual([]);

    // 自建密钥签的索引可用；条目封顶 community。
    market.publish({ base: CUSTOM_BASE, key: customKey, generatedAt: T1, entries: [entry] });
    expect((await refresh(stack)).status.state).toBe('ok');
    list = await marketList(stack);
    expect(list.entries[0]).toMatchObject({ id: pkg.id, tier: 'community' });

    // 自建来源安装：marketplace 列 = 自建 URL。
    const inspect = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'marketplace', id: pkg.id },
    })) as PluginInspectOutput;
    const install = (await core.rpc.call('plugins.install', {
      source: { kind: 'marketplace', id: pkg.id },
      sha256: inspect.packageSha256,
      userConfig: {},
    })) as { plugin: PluginSummary };
    expect(install.plugin).toMatchObject({
      origin: 'marketplace',
      tier: 'community',
      marketplace: CUSTOM_BASE,
    });

    // 切回官方：current() 换成官方实例，旧的自建实例停止（不再被 current() 返回）。
    const customSync = (await core.services.marketplace!.current())!;
    await core.rpc.call('settings.update', { pluginMarketplaceUrl: '' });
    const official = (await core.services.marketplace!.current())!;
    expect(official.endpoint).toBe('official');
    expect(official).not.toBe(customSync);
  }, 90_000);

  it('远程端点可以走 marketplace 来源但不能走 file 来源', async () => {
    const { stack, market, officialKey } = await setup();
    const pkg = await makePackage({ id: 'io.remote/demo', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, pkg);
    const entry = pluginIndexEntryFor(
      {
        path: pkg.path,
        sha256: pkg.sha256,
        size: pkg.size,
        manifest: { id: pkg.id, version: pkg.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${pkg.sha256}.kepcup` },
    );
    market.publish({ base: OFFICIAL_BASE, key: officialKey, generatedAt: T1, entries: [entry] });
    await refresh(stack);
    const methods = bindPluginsMethods(stack.core.services);
    const inspect = methods['plugins.inspect']!;
    // file 来源在远程端点被拒（P0a 行为回归）。
    await expect(
      withRemoteSource('dev_x' as never, () =>
        inspect.handle({ source: { kind: 'file', path: pkg.path } }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // marketplace 来源经 core 下载，远程端点允许（同来源在本地端点也正常）。
    const remote = (await withRemoteSource('dev_x' as never, () =>
      inspect.handle({ source: { kind: 'marketplace', id: pkg.id } }),
    )) as PluginInspectOutput;
    expect(remote).toMatchObject({ origin: 'marketplace', installable: true });
  }, 60_000);

  it('pluginAutoCheckUpdates=false：定时不拉取，手动 refresh 仍拉取', async () => {
    // 先把索引发布好再起 stack：initialDelay 只有 10ms，首跳不能吃 404（否则定时器按
    // 重试间隔退避，测试就观察不到恢复后的自动拉取）。
    const market = new Market();
    const officialKey = makeMarketKey('official-test');
    const pkg = await makePackage({ id: 'io.official/cadence', version: '1.0.0' });
    market.servePackage(OFFICIAL_BASE, pkg);
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T1,
      entries: [
        pluginIndexEntryFor(
          {
            path: pkg.path,
            sha256: pkg.sha256,
            size: pkg.size,
            manifest: { id: pkg.id, version: pkg.version } as never,
          },
          { downloadUrl: `${OFFICIAL_BASE}/${pkg.sha256}.kepcup` },
        ),
      ],
    });
    // 索引在 stack 启动前发布好（initialDelay 只有 10ms，首跳不能吃 404 / 坏签名——否则
    // 定时器按重试间隔退避，观察不到恢复后的自动拉取）。
    const { stack } = await setup({
      officialKey,
      intervalMs: 10,
      initialDelayMs: 10,
      fetch: market.fetch,
    });
    const { core } = stack;

    // 关掉自动检查（core 启动后定时器已在跑，先让在途的一跳结束再取基线）。
    await core.rpc.call('settings.update', { pluginAutoCheckUpdates: false });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const baseline = market.indexRequests;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(market.indexRequests).toBe(baseline); // 定时循环在跑但不拉取

    // 手动 refresh 不看开关。
    await refresh(stack);
    const pullsManual = market.indexRequests;
    expect(pullsManual).toBeGreaterThan(baseline);

    // 重新打开：定时恢复（CI 负载下计时器可能延迟，轮询而不是睡死等）。
    await core.rpc.call('settings.update', { pluginAutoCheckUpdates: true });
    await vi.waitFor(
      () => {
        expect(market.indexRequests).toBeGreaterThan(pullsManual);
      },
      { timeout: 5_000, interval: 50 },
    );
  }, 60_000);
  it('市场搜索走后端并把服务端命中而本地索引没有的条目并入本地（plugins.marketplace.search）', async () => {
    const { stack, market, officialKey } = await setup();
    const indexed = await makePackage({ id: 'io.official/indexed', version: '1.0.0' });
    const searched = await makePackage({ id: 'io.kepcup/mcp-github', version: '0.1.0' });
    market.servePackage(OFFICIAL_BASE, indexed);
    market.servePackage(OFFICIAL_BASE, searched);
    const indexedEntry = pluginIndexEntryFor(
      {
        path: indexed.path,
        sha256: indexed.sha256,
        size: indexed.size,
        manifest: { id: indexed.id, version: indexed.version } as never,
      },
      { downloadUrl: `${OFFICIAL_BASE}/${indexed.sha256}.kepcup` },
    );
    const searchedEntry = pluginIndexEntryFor(
      {
        path: searched.path,
        sha256: searched.sha256,
        size: searched.size,
        manifest: { id: searched.id, version: searched.version } as never,
      },
      {
        tier: 'community',
        downloadUrl: `${OFFICIAL_BASE}/${searched.sha256}.kepcup`,
        summary: { name: 'GitHub 连接', description: '连接 GitHub 账号', author: 'KepCup' },
      },
    );
    market.publish({
      base: OFFICIAL_BASE,
      key: officialKey,
      generatedAt: T1,
      entries: [indexedEntry],
    });
    const query = 'github 连接';
    market.put(
      `${OFFICIAL_BASE}/search?q=${encodeURIComponent(query)}&limit=20`,
      Buffer.from(JSON.stringify({ entries: [searchedEntry] })),
    );
    expect((await refresh(stack)).status.state).toBe('ok');
    expect((await marketList(stack)).entries.map((entry) => entry.id)).toEqual([indexed.id]);

    const result = (await stack.core.rpc.call('plugins.marketplace.search', { query })) as {
      entries: Array<{
        id: string;
        tier: string;
        version: string;
        compatible: boolean;
        installed: unknown;
      }>;
    };
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: searched.id,
      version: '0.1.0',
      tier: 'community',
      compatible: true,
      installed: null,
    });

    // 服务端命中而本地索引没有的条目已并入本地市场列表：后续 list 看得到，也能解析安装。
    const after = await marketList(stack);
    expect(after.entries.map((entry) => entry.id).sort()).toEqual([indexed.id, searched.id].sort());
    const inspect = (await stack.core.rpc.call('plugins.inspect', {
      source: { kind: 'marketplace', id: searched.id },
    })) as PluginInspectOutput;
    expect(inspect).toMatchObject({
      id: searched.id,
      version: '0.1.0',
      origin: 'marketplace',
      tier: 'community',
    });
  }, 60_000);
});
