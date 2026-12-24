import { describe, expect, test } from 'vitest';
import { HostDnsResolver } from './dns-resolver.js';
import { decideRealBrowserRequest } from './real-browser-net.js';

const addresses: Record<string, string[] | null> = {
  'example.com': ['93.184.216.34'],
  'docs.example.org': ['93.184.216.35'],
  'internal.test': ['10.0.0.5'],
  'metadata.test': ['169.254.169.254'],
  'linklocal.test': ['fe80::1'],
  'mixed.test': ['93.184.216.34', '192.168.1.2'],
  'gone.test': null,
};

const resolver = new HostDnsResolver({
  lookup: async (host) => (host in addresses ? (addresses[host] ?? null) : ['93.184.216.34']),
});

function decide(url: string, options?: { allowLoopback?: boolean; allowedOrigins?: string[] }) {
  return decideRealBrowserRequest(
    {
      url,
      context: { allowLoopback: options?.allowLoopback === true },
      allowedOrigins: options?.allowedOrigins ?? [],
    },
    resolver,
  );
}

describe('decideRealBrowserRequest', () => {
  test('allows public http/https hosts', async () => {
    await expect(decide('https://example.com/a')).resolves.toEqual({ action: 'allow' });
    await expect(decide('http://docs.example.org/')).resolves.toEqual({ action: 'allow' });
  });

  test('blocks private, metadata, link-local, mixed-DNS and unresolvable hosts (fail-closed)', async () => {
    await expect(decide('http://internal.test/')).resolves.toEqual({
      action: 'cancel',
      reason: 'private-address',
    });
    await expect(decide('http://metadata.test/latest')).resolves.toEqual({
      action: 'cancel',
      reason: 'metadata-address',
    });
    await expect(decide('http://linklocal.test/')).resolves.toEqual({
      action: 'cancel',
      reason: 'link-local-address',
    });
    await expect(decide('http://mixed.test/')).resolves.toEqual({
      action: 'cancel',
      reason: 'private-address',
    });
    await expect(decide('https://gone.test/')).resolves.toEqual({
      action: 'cancel',
      reason: 'unresolvable-host',
    });
  });

  test('blocks loopback unless the page network context allows it', async () => {
    await expect(decide('http://localhost:3000/')).resolves.toEqual({
      action: 'cancel',
      reason: 'loopback-not-allowed',
    });
    await expect(decide('http://localhost:3000/', { allowLoopback: true })).resolves.toEqual({
      action: 'allow',
    });
    await expect(decide('http://127.0.0.1:8080/', { allowLoopback: true })).resolves.toEqual({
      action: 'allow',
    });
  });

  test('enforces allowedOrigins host suffix whitelist on top of network rules', async () => {
    await expect(
      decide('https://example.com/', { allowedOrigins: ['example.com'] }),
    ).resolves.toEqual({ action: 'allow' });
    await expect(
      decide('https://docs.example.com/', { allowedOrigins: ['example.com'] }),
    ).resolves.toEqual({ action: 'allow' });
    await expect(
      decide('https://evil.test/', { allowedOrigins: ['example.com'] }),
    ).resolves.toEqual({ action: 'cancel', reason: 'origin-not-allowed' });
    // 白名单不能放行私网：网络规则仍然优先拦截。
    await expect(
      decide('http://internal.test/', { allowedOrigins: ['internal.test'] }),
    ).resolves.toEqual({ action: 'cancel', reason: 'private-address' });
  });

  test('rejects non-http(s) schemes and malformed URLs', async () => {
    await expect(decide('file:///etc/passwd')).resolves.toEqual({
      action: 'cancel',
      reason: 'unsupported-scheme',
    });
    await expect(decide('not a url')).resolves.toEqual({
      action: 'cancel',
      reason: 'unsupported-scheme',
    });
  });
});
