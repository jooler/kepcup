import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PluginIndexEntry } from '@kepcup/shared';
import { encryptPluginContainer } from '@kepcup/shared/plugin-container';
import { MarketplaceSync, type MarketplaceSyncDeps } from '../../src/plugins/marketplace-sync.js';
import { normalizePluginDetail } from '../../src/plugins/marketplace-service.js';
import {
  buildPluginFixture,
  memoryMarketFetch,
  pluginIndexEntryFor,
  type PluginMarketFetch,
} from '@kepcup/testkit';

/**
 * 设计 72 客户端改造核心路径：官方直连索引（不拉 sig）、加密包 unlock + 容器解密、
 * 明文临时文件清理、详情规范化。
 */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const BASE = 'https://connect.yihu.team/api/v1/plugins';
const PASSWORD = 'kepcup-test-password';

function events() {
  const calls: Array<{ name: string; payload: unknown }> = [];
  return {
    calls,
    bus: {
      emit(name: string, payload: unknown) {
        calls.push({ name, payload });
      },
    },
  };
}

async function fixtureDir(prefix: string): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeSync(options: {
  fetch: MarketplaceMarketFetch;
  downloadFetch?: MarketplaceMarketFetch;
  packagesDir: string;
  unsigned?: boolean;
  dir?: string;
}): MarketplaceSync {
  const bus = events();
  const deps: MarketplaceSyncDeps = {
    dir: options.dir ?? mkdtempSync(path.join(tmpdir(), 'market-idx-')),
    packagesDir: options.packagesDir,
    baseUrl: BASE,
    keys: [],
    endpoint: 'official',
    indexFile: 'index',
    unsigned: options.unsigned ?? true,
    fetch: options.fetch as never,
    downloadFetch: (options.downloadFetch ?? options.fetch) as never,
    clock: { t: NOW, now: () => NOW },
    logger: { info() {}, warn() {}, error() {} } as never,
    events: bus.bus,
  };
  dirs.push(deps.dir);
  return new MarketplaceSync(deps);
}

type MarketplaceMarketFetch = typeof PluginMarketFetch;

describe('official direct index (design 72 §2.2)', () => {
  it('skips index.json.sig and keeps the generatedAt ratchet', async () => {
    const files = new Map<string, Buffer>();
    const server = memoryMarketFetch(files);
    const dir = mkdtempSync(path.join(tmpdir(), 'market-idx-'));
    dirs.push(dir);
    const sync = makeSync({ fetch: server.fetch, packagesDir: await fixtureDir('pkg-'), dir });
    const entry = {
      id: 'io.a/b',
      version: '1.0.0',
      tier: 'verified',
      sha256: 'a'.repeat(64),
      size: 1024,
      downloadUrl: '/api/v1/plugins/io.a%2Fb/versions/1.0.0/package',
      categories: ['skill'],
      summary: { name: 'B', description: '', author: null, icon: null },
      updatedAt: NOW,
    };
    files.set(
      `${BASE}/index`,
      Buffer.from(JSON.stringify({ version: 1, generatedAt: NOW, entries: [entry], revoked: [] })),
    );
    expect((await sync.sync()).state).toBe('ok');
    expect(server.requests.includes(`${BASE}/index`)).toBe(true);
    expect(server.requests.includes(`${BASE}/index.json.sig`)).toBe(false);
    expect(sync.entries()[0]!.downloadUrl).toBe(
      'https://connect.yihu.team/api/v1/plugins/io.a%2Fb/versions/1.0.0/package',
    );
    expect(sync.entries()[0]!.encrypted).toBe(false);

    // Replaying an older generatedAt is rejected (rollback ratchet kept): a fresh instance
    // loading the persisted ratchet rejects an older index from a fresh (no-304) server.
    const olderBytes = Buffer.from(
      JSON.stringify({ version: 1, generatedAt: NOW - 1, entries: [entry], revoked: [] }),
    );
    const replay = makeSync({
      fetch: async () => new Response(new Uint8Array(olderBytes), { status: 200 }),
      packagesDir: await fixtureDir('pkg-'),
      dir,
    });
    expect((await replay.sync()).error).toContain('rollback');
  });

  it('rejects a future-dated unsigned index (future_dated guard kept)', async () => {
    const files = new Map<string, Buffer>();
    const server = memoryMarketFetch(files);
    files.set(
      `${BASE}/index`,
      Buffer.from(
        JSON.stringify({ version: 1, generatedAt: NOW + 25 * 3600_000, entries: [], revoked: [] }),
      ),
    );
    const sync = makeSync({ fetch: server.fetch, packagesDir: await fixtureDir('pkg-') });
    expect((await sync.sync()).error).toContain('future_dated');
  });
});

describe('encrypted package download (design 72 §5)', () => {
  async function encryptedFixture() {
    const fixture = await buildPluginFixture({ dir: await fixtureDir('enc-pkg-') });
    const plainBytes = readFileSync(fixture.path);
    const sha256 = createHash('sha256').update(plainBytes).digest('hex');
    const entry = {
      ...pluginIndexEntryFor(fixture),
      encrypted: true,
      sha256,
      size: plainBytes.byteLength,
      downloadUrl: `${BASE}/io.a%2Fenc/versions/1.0.0/package`,
    } as PluginIndexEntry;
    return { fixture, plainBytes, entry, sha256 };
  }

  it('unlocks, downloads the container, decrypts in a worker and cleans the plaintext temp file', async () => {
    const { entry, plainBytes } = await encryptedFixture();
    const container = encryptPluginContainer(plainBytes, {
      password: PASSWORD,
      chunkSize: 16,
      scryptN: 1024,
      salt: Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'),
      baseNonce: Buffer.from('101112131415161718191a1b', 'hex'),
    });
    const files = new Map<string, Buffer>();
    const server = memoryMarketFetch(files);
    const containerUrl = 'https://oss.example.com/plugins/enc.enc';
    files.set(containerUrl, container);
    const unlockUrl = `${BASE}/io.a%2Fenc/versions/1.0.0/unlock`;
    let unlockBody: unknown = null;
    const fetch: MarketplaceMarketFetch = async (input, init) => {
      if (input === unlockUrl) {
        unlockBody = JSON.parse(String((init as { body?: string } | undefined)?.body ?? '{}'));
        const password = (unlockBody as { password?: string }).password;
        if (password !== PASSWORD) {
          return new Response(
            JSON.stringify({ error: { code: 'PLUGIN_PASSWORD_INVALID', message: 'bad password' } }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ url: containerUrl, token: 'tok', expiresAt: '2026-12-30T12:05:00Z' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return server.fetch(input, init);
    };
    const packagesDir = await fixtureDir('pkg-');
    const sync = makeSync({ fetch, packagesDir });
    const downloaded = await sync.downloadPackage(entry, { password: PASSWORD });
    expect(unlockBody).toEqual({ password: PASSWORD });
    expect(readFileSync(downloaded.filePath).equals(plainBytes)).toBe(true);
    expect(path.dirname(downloaded.filePath)).toBe(packagesDir);
    await downloaded.cleanup();
    expect(existsSync(downloaded.filePath)).toBe(false);
  });

  it('maps PLUGIN_PASSWORD_INVALID to a readable error and leaves no temp files', async () => {
    const { entry } = await encryptedFixture();
    const unlockUrl = `${BASE}/io.a%2Fenc/versions/1.0.0/unlock`;
    const fetch: MarketplaceMarketFetch = async (input) => {
      if (input === unlockUrl) {
        return new Response(
          JSON.stringify({ error: { code: 'PLUGIN_PASSWORD_INVALID', message: 'bad' } }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
    const packagesDir = await fixtureDir('pkg-');
    const sync = makeSync({ fetch, packagesDir });
    await expect(sync.downloadPackage(entry, { password: 'wrong-password' })).rejects.toThrow(
      '解锁密码错误',
    );
    await expect(sync.downloadPackage(entry)).rejects.toThrow('加密插件需要先输入密码解锁下载');
  });

  it('unlock 错误里的 URL 脱敏：解锁令牌 / 预签名 query 不进错误文案', async () => {
    const { entry } = await encryptedFixture();
    const unlockUrl = `${BASE}/io.a%2Fenc/versions/1.0.0/unlock`;
    // 1) 解锁返回不安全下载地址：只保留 origin + path。
    const unsafeFetch: MarketplaceMarketFetch = async (input) => {
      if (input === unlockUrl) {
        return new Response(
          JSON.stringify({ url: 'http://insecure.example/plugins/x.kepcup?unlockToken=SECRET' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
    const sync = makeSync({ fetch: unsafeFetch, packagesDir: await fixtureDir('pkg-') });
    const unsafe = await sync
      .downloadPackage(entry, { password: PASSWORD })
      .catch((e: unknown) => e);
    expect((unsafe as Error).message).toBe(
      '解锁下载地址不安全：http://insecure.example/plugins/x.kepcup',
    );
    expect((unsafe as Error).message).not.toContain('SECRET');

    // 2) 解锁请求抛错且错误文本里带 URL：文本里的 URL 同样剥掉 query。
    const throwingFetch: MarketplaceMarketFetch = async (input) => {
      if (input === unlockUrl) {
        throw new Error('redirect to https://oss.example.com/x.kepcup?unlockToken=SECRET refused');
      }
      return new Response('not found', { status: 404 });
    };
    const sync2 = makeSync({ fetch: throwingFetch, packagesDir: await fixtureDir('pkg-') });
    const failed = await sync2
      .downloadPackage(entry, { password: PASSWORD })
      .catch((e: unknown) => e);
    expect((failed as Error).message).toBe(
      '解锁请求失败：redirect to https://oss.example.com/x.kepcup refused',
    );
    expect((failed as Error).message).not.toContain('SECRET');
  });
});

describe('normalizePluginDetail', () => {
  it('resolves media URLs, parses times and keeps only valid categories', () => {
    const detail = normalizePluginDetail(
      {
        id: 'io.a/b',
        tier: 'verified',
        name: 'P',
        description: 'd',
        author: 'me',
        iconDataUri: null,
        categories: ['skill', 'unknown-kind'],
        latestVersion: '1.0.0',
        encrypted: false,
        readmeMarkdown: '# Hi',
        media: [
          {
            key: 'shot-1',
            kind: 'screenshot',
            mime: 'image/png',
            width: 800,
            height: 600,
            url: '/api/v1/plugins/io.a%2Fb/media/shot-1?token=abc',
          },
        ],
        versions: [
          {
            version: '1.0.0',
            sha256: 'a'.repeat(64),
            size: 10,
            encrypted: false,
            publishedAt: '2026-12-30T00:00:00Z',
            downloadUrl: '/x',
          },
        ],
        updatedAt: '2026-12-30T01:00:00Z',
      },
      BASE,
    );
    expect(detail).not.toBeNull();
    expect(detail!.categories).toEqual(['skill']);
    expect(detail!.media[0]!.url).toBe(
      'https://connect.yihu.team/api/v1/plugins/io.a%2Fb/media/shot-1?token=abc',
    );
    expect(detail!.versions[0]!.publishedAt).toBe(Date.parse('2026-12-30T00:00:00Z'));
    expect(detail!.updatedAt).toBe(Date.parse('2026-12-30T01:00:00Z'));
  });

  it('returns null for malformed input', () => {
    expect(normalizePluginDetail(null, BASE)).toBeNull();
    expect(normalizePluginDetail({ id: 'x' }, BASE)).toBeNull();
  });
});

describe('server-side marketplace search (design 72 §3.1)', () => {
  function remoteEntry(
    id: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      id,
      version: '1.0.0',
      tier: 'community',
      sha256: 'a'.repeat(64),
      size: 1024,
      downloadUrl: `/api/v1/plugins/${encodeURIComponent(id)}/versions/1.0.0/package`,
      categories: ['skill'],
      summary: {
        name: 'GitHub 连接',
        description: '连接 GitHub 账号',
        author: 'KepCup',
        icon: null,
      },
      updatedAt: NOW,
      ...overrides,
    };
  }

  it('merges server search hits into entries() and lets the index take over once it covers them', async () => {
    const files = new Map<string, Buffer>();
    const requests: string[] = [];
    const server = {
      requests,
      fetch: async (input: string): Promise<Response> => {
        requests.push(input);
        const file = files.get(input);
        if (file === undefined) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array(file), { status: 200 });
      },
    };
    const indexed = remoteEntry('io.kepcup/other', {
      summary: { name: 'Other', description: '', author: null, icon: null },
    });
    files.set(
      `${BASE}/index`,
      Buffer.from(
        JSON.stringify({ version: 1, generatedAt: NOW, entries: [indexed], revoked: [] }),
      ),
    );
    const sync = makeSync({ fetch: server.fetch, packagesDir: await fixtureDir('pkg-') });
    expect((await sync.sync()).state).toBe('ok');
    expect(sync.entries().map((entry) => entry.id)).toEqual(['io.kepcup/other']);

    const hit = remoteEntry('io.kepcup/mcp-github');
    const searchUrl = `${BASE}/search?q=${encodeURIComponent('github 连接')}&limit=20`;
    files.set(searchUrl, Buffer.from(JSON.stringify({ entries: [hit, { id: 'not-a-plugin' }] })));
    const hits = await sync.searchRemote('  github 连接  ');
    expect(server.requests).toContain(searchUrl);
    // 坏条目跳过，合法命中返回；相对 downloadUrl 解析成绝对地址。
    expect(hits.map((entry) => entry.id)).toEqual(['io.kepcup/mcp-github']);
    expect(hits[0]!.downloadUrl).toBe(
      'https://connect.yihu.team/api/v1/plugins/io.kepcup%2Fmcp-github/versions/1.0.0/package',
    );
    // 服务端命中而本地索引没有的条目并入本地条目视图（find / 安装可解析）。
    expect(
      sync
        .entries()
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(['io.kepcup/mcp-github', 'io.kepcup/other']);
    expect(
      sync.find('io.kepcup/mcp-github', { appVersion: '0.6.38', platform: 'darwin' }),
    ).not.toBeNull();

    // 索引更新并已包含该插件后，以索引条目为准且不会重复。
    files.set(
      `${BASE}/index`,
      Buffer.from(
        JSON.stringify({
          version: 1,
          generatedAt: NOW + 1000,
          entries: [indexed, hit],
          revoked: [],
        }),
      ),
    );
    expect((await sync.sync()).state).toBe('ok');
    expect(
      sync
        .entries()
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(['io.kepcup/mcp-github', 'io.kepcup/other']);

    // 索引未包含同一 id 时，索引已有 id 的条目以索引为准（搜索返回旧版本/不同字段也不覆盖）。
    const indexedAgain = remoteEntry('io.kepcup/mcp-github', {
      version: '0.9.0',
      summary: { name: 'Indexed name', description: '', author: null, icon: null },
    });
    const staleSearchUrl = `${BASE}/search?q=indexed&limit=20`;
    files.set(staleSearchUrl, Buffer.from(JSON.stringify({ entries: [indexedAgain] })));
    await sync.searchRemote('indexed');
    const merged = sync.entries().filter((entry) => entry.id === 'io.kepcup/mcp-github');
    expect(merged).toHaveLength(1);
    expect(merged[0]!.version).toBe('1.0.0');
  });

  it('returns [] and does not throw on HTTP failure / malformed responses / blank query', async () => {
    let calls = 0;
    const sync = makeSync({
      fetch: async (url) => {
        calls += 1;
        if (url.includes('/search')) return new Response('boom', { status: 500 });
        return new Response('not found', { status: 404 });
      },
      packagesDir: await fixtureDir('pkg-'),
    });
    expect(await sync.searchRemote('github')).toEqual([]);
    expect(calls).toBe(1);
    expect(await sync.searchRemote('   ')).toEqual([]);
    expect(calls).toBe(1);
    expect(sync.entries()).toEqual([]);

    const malformed = makeSync({
      fetch: async () => new Response(JSON.stringify({ entries: 'not-an-array' }), { status: 200 }),
      packagesDir: await fixtureDir('pkg-'),
    });
    expect(await malformed.searchRemote('github')).toEqual([]);
    expect(malformed.entries()).toEqual([]);
  });

  it('does not call the backend for custom or signed endpoints', async () => {
    let called = 0;
    const fetch = async (): Promise<Response> => {
      called += 1;
      return new Response('{}', { status: 200 });
    };
    const custom = new MarketplaceSync({
      dir: await fixtureDir('market-custom-'),
      packagesDir: await fixtureDir('pkg-'),
      baseUrl: 'https://self.example.com/plugins/v1',
      keys: [],
      endpoint: 'custom',
      unsigned: false,
      fetch,
      clock: { t: NOW, now: () => NOW },
      logger: { info() {}, warn() {}, error() {} } as never,
      events: events().bus as never,
    });
    expect(await custom.searchRemote('github')).toEqual([]);
    expect(called).toBe(0);
  });

  it('drops search-only entries after the next successful sync (unpublished plugins disappear)', async () => {
    const files = new Map<string, Buffer>();
    const server = {
      fetch: async (input: string): Promise<Response> => {
        const file = files.get(input);
        if (file === undefined) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array(file), { status: 200 });
      },
    };
    const bus = events();
    const sync = new MarketplaceSync({
      dir: await fixtureDir('market-idx-'),
      packagesDir: await fixtureDir('pkg-'),
      baseUrl: BASE,
      keys: [],
      endpoint: 'official',
      indexFile: 'index',
      unsigned: true,
      fetch: server.fetch as never,
      clock: { t: NOW, now: () => NOW },
      logger: { info() {}, warn() {}, error() {} } as never,
      events: bus.bus as never,
    });
    const indexed = remoteEntry('io.kepcup/other', {
      summary: { name: 'Other', description: '', author: null, icon: null },
    });
    files.set(
      `${BASE}/index`,
      Buffer.from(
        JSON.stringify({ version: 1, generatedAt: NOW, entries: [indexed], revoked: [] }),
      ),
    );
    expect((await sync.sync()).state).toBe('ok');
    expect(sync.entries().map((entry) => entry.id)).toEqual(['io.kepcup/other']);

    // 搜索命中本地索引没有的插件（服务端发布、索引还没轮到它）。
    const hit = remoteEntry('io.kepcup/mcp-github');
    files.set(
      `${BASE}/search?q=${encodeURIComponent('github')}&limit=20`,
      Buffer.from(JSON.stringify({ entries: [hit] })),
    );
    expect((await sync.searchRemote('github')).map((entry) => entry.id)).toEqual([
      'io.kepcup/mcp-github',
    ]);
    expect(
      sync
        .entries()
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(['io.kepcup/mcp-github', 'io.kepcup/other']);
    expect(
      sync.find('io.kepcup/mcp-github', { appVersion: '0.6.38', platform: 'darwin' }),
    ).not.toBeNull();

    // 服务端下架该插件：索引仍只有 io.kepcup/other（与上次内容相同、revision 不前进）。
    // 再经过一次成功同步后，搜索补入的条目不残留（索引是唯一事实来源）。
    const before = bus.calls.length;
    expect((await sync.sync()).state).toBe('ok');
    expect(sync.entries().map((entry) => entry.id)).toEqual(['io.kepcup/other']);
    expect(
      sync.find('io.kepcup/mcp-github', { appVersion: '0.6.38', platform: 'darwin' }),
    ).toBeNull();
    // 条目视图变了 → 广播一次市场更新（即使索引内容未变），渲染端才会重拉列表。
    expect(bus.calls.slice(before).map((call) => call.name)).toEqual([
      'plugins.marketplace.updated',
      'plugins.changed',
    ]);

    // 没有搜索补入条目时，内容未变的同步不再重复广播。
    const quiet = bus.calls.length;
    expect((await sync.sync()).state).toBe('ok');
    expect(bus.calls.length).toBe(quiet);
  });
});
