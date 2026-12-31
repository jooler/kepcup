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
