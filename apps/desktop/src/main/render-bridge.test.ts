import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const sessionMock = vi.hoisted(() => ({
  setPermissionRequestHandler: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
  setDevicePermissionHandler: vi.fn(),
  on: vi.fn(),
  webRequest: { onBeforeRequest: vi.fn() },
}));

vi.mock('electron', () => ({
  BrowserWindow: class {},
  session: { fromPartition: () => sessionMock },
}));

import { RenderBridge } from './render-bridge';

const homes: string[] = [];
const bridges: RenderBridge[] = [];

afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function startBridge(): Promise<{
  bridge: RenderBridge;
  url: string;
  token: string;
  port: number;
}> {
  const home = await mkdtemp(path.join(tmpdir(), 'kepcup-render-bridge-'));
  homes.push(home);
  const bridge = new RenderBridge({ env: { KEPCUP_HOME: home } });
  bridges.push(bridge);
  await bridge.start();
  const descriptor = JSON.parse(
    await readFile(path.join(home, 'runtime', 'poster-render-bridge.json'), 'utf8'),
  ) as { url: string; token: string };
  const port = new URL(descriptor.url).port;
  return { bridge, url: descriptor.url, token: descriptor.token, port: Number(port) };
}

function post(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('render bridge HTTP boundary', () => {
  test('rejects missing bearer tokens and malformed bodies', async () => {
    const { url, token, port } = await startBridge();
    const host = `127.0.0.1:${port}`;

    const unauthorized = await post(url, '{}', { host, 'content-type': 'application/json' });
    expect(unauthorized.status).toBe(401);

    const badHost = await post(url, '{}', {
      host: `localhost:${port}`,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    });
    expect(badHost.status).toBe(403);

    const badBody = await post(url, '{', {
      host,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    });
    expect(badBody.status).toBe(400);

    const badUrl = await post(
      url,
      JSON.stringify({ url: 'https://example.com/', width: 300, height: 200 }),
      { host, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    );
    expect(badUrl.status).toBe(400);

    const tooWide = await post(
      url,
      JSON.stringify({ url: 'http://127.0.0.1:1/', width: 8193, height: 200 }),
      { host, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    );
    expect(tooWide.status).toBe(400);
  });

  test('start/close is idempotent and removes the descriptor', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-render-bridge-close-'));
    homes.push(home);
    const bridge = new RenderBridge({ env: { KEPCUP_HOME: home } });
    bridges.push(bridge);
    await bridge.start();
    const descriptor = path.join(home, 'runtime', 'poster-render-bridge.json');
    expect(await readFile(descriptor, 'utf8')).toContain('"version": 1');
    await bridge.close();
    await expect(readFile(descriptor, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await bridge.close();
  });
});
