import { describe, expect, test } from 'vitest';
import { createBrowserHostRpc, type BrowserRpcClient } from '../../src/browser/facade.js';

/**
 * 驱动路由（docs/design/69-real-browser-driver.md）：core 门面按设置把交互方法路由到
 * realBrowser.*，默认走内置 browser.*；fetchText 固定内置；清理类双驱动；控制面直转。
 */

interface Call {
  method: string;
  input: unknown;
}

function outputFor(method: string): unknown {
  if (method === 'browser.ensurePage' || method === 'realBrowser.ensurePage') return { ok: true };
  if (method === 'browser.navigate' || method === 'realBrowser.navigate') {
    return { ok: true, title: 'T', url: 'https://example.com' };
  }
  if (method.endsWith('.snapshot')) {
    return {
      title: 'T',
      url: 'https://example.com',
      elements: [],
      elementsTruncated: false,
      text: '',
      textTruncated: false,
    };
  }
  if (
    method.endsWith('.click') ||
    method.endsWith('.type') ||
    method.endsWith('.press') ||
    method.endsWith('.scroll') ||
    method.endsWith('.back')
  ) {
    return { ok: true, outcome: 'completed' };
  }
  if (method.endsWith('.screenshot')) {
    return { dataBase64: 'AAAA', mimeType: 'image/png', width: 10, height: 10 };
  }
  if (method.endsWith('.fetchText')) {
    return { ok: true, title: 'T', url: 'https://example.com', text: 'body' };
  }
  if (method === 'realBrowser.relayStatus') {
    return {
      listening: false,
      port: 0,
      paired: false,
      connected: false,
      extension: null,
      pairing: null,
    };
  }
  if (method === 'realBrowser.createPairing') {
    return { code: 'kepcup-1234-deadbeef', port: 1234, expiresAt: 42 };
  }
  return { ok: true };
}

function harness() {
  const calls: Call[] = [];
  const client: BrowserRpcClient = {
    call: async (method, input) => {
      calls.push({ method, input });
      return outputFor(method);
    },
    rejectPending: () => {},
  };
  const rpc = createBrowserHostRpc();
  rpc.bind(client);
  return { rpc, calls };
}

const pair = { botId: 'bot_1', conversationId: 'conv_1' };

describe('browser driver routing', () => {
  test('defaults to the built-in browser.* methods', async () => {
    const { rpc, calls } = harness();
    await rpc.ensurePage({
      ...pair,
      profileKey: 'bot:bot_1',
      networkContext: { allowLoopback: false },
      downloadsDir: '/tmp/ws/downloads/run_1',
    });
    await rpc.navigate({ ...pair, url: 'https://example.com' });
    expect(calls.map((c) => c.method)).toEqual(['browser.ensurePage', 'browser.navigate']);
  });

  test('routes interactive methods to realBrowser.* when enabled and injects allowedOrigins', async () => {
    const { rpc, calls } = harness();
    let enabled = true;
    rpc.configureDriver({
      isRealEnabled: async () => enabled,
      allowedOrigins: async () => ['example.com', 'docs.example.org'],
    });
    const ensureInput = {
      ...pair,
      profileKey: 'bot:bot_1',
      networkContext: { allowLoopback: true },
      downloadsDir: '/tmp/ws/downloads/run_1',
    };
    await rpc.ensurePage(ensureInput);
    await rpc.navigate({ ...pair, url: 'https://example.com' });
    await rpc.snapshot(pair);
    await rpc.click({ ...pair, ref: 'e1' });
    await rpc.type({ ...pair, ref: 'e1', text: 'hi' });
    await rpc.press({ ...pair, key: 'Enter' });
    await rpc.scroll({ ...pair, direction: 'down', amount: 100 });
    await rpc.screenshot(pair);
    await rpc.back(pair);
    await rpc.setNetworkContext({ ...pair, networkContext: { allowLoopback: false } });
    await rpc.close(pair);
    expect(calls.map((c) => c.method)).toEqual([
      'realBrowser.ensurePage',
      'realBrowser.navigate',
      'realBrowser.snapshot',
      'realBrowser.click',
      'realBrowser.type',
      'realBrowser.press',
      'realBrowser.scroll',
      'realBrowser.screenshot',
      'realBrowser.back',
      'realBrowser.setNetworkContext',
      'realBrowser.close',
    ]);
    expect(calls[0]?.input).toMatchObject({
      ...ensureInput,
      allowedOrigins: ['example.com', 'docs.example.org'],
    });
    expect(calls[0]?.input).not.toHaveProperty('allowedOrigins', undefined);
    // 切换到关闭后下一次调用立刻回到内置驱动。
    enabled = false;
    await rpc.navigate({ ...pair, url: 'https://example.com' });
    expect(calls.at(-1)?.method).toBe('browser.navigate');
  });

  test('fetchText always stays on the built-in host even when real driver is enabled', async () => {
    const { rpc, calls } = harness();
    rpc.configureDriver({
      isRealEnabled: async () => true,
      allowedOrigins: async () => [],
    });
    await rpc.fetchText({
      botId: 'bot_1',
      watchId: 'w1',
      profileKey: 'bot:bot_1',
      networkContext: { allowLoopback: false },
      url: 'https://example.com',
    });
    expect(calls.map((c) => c.method)).toEqual(['browser.fetchText']);
  });

  test('driver provider failures fall back to the built-in driver', async () => {
    const { rpc, calls } = harness();
    rpc.configureDriver({
      isRealEnabled: async () => {
        throw new Error('settings unavailable');
      },
      allowedOrigins: async () => [],
    });
    await rpc.navigate({ ...pair, url: 'https://example.com' });
    expect(calls.map((c) => c.method)).toEqual(['browser.navigate']);
  });

  test('cleanup methods clear both drivers (selected driver first)', async () => {
    const { rpc, calls } = harness();
    rpc.configureDriver({
      isRealEnabled: async () => true,
      allowedOrigins: async () => [],
    });
    await rpc.clearBotData({ botId: 'bot_1' });
    await rpc.closeBotPages({ botId: 'bot_1' });
    await rpc.clearProfileData({ profileId: 'profile_1', remove: true });
    await rpc.clearBotBrowserData({ botId: 'bot_1', profileKey: 'bot:bot_1' });
    expect(calls.map((c) => c.method)).toEqual([
      'realBrowser.clearBotData',
      'browser.clearBotData',
      'realBrowser.closeBotPages',
      'browser.closeBotPages',
      'realBrowser.clearProfileData',
      'browser.clearProfileData',
      'realBrowser.clearBotBrowserData',
      'browser.clearBotBrowserData',
    ]);
  });

  test('relay control methods call realBrowser controls and parse outputs', async () => {
    const { rpc, calls } = harness();
    await expect(rpc.browserRealRelayStatus()).resolves.toMatchObject({ listening: false });
    await expect(rpc.browserRealCreatePairing()).resolves.toMatchObject({ port: 1234 });
    await expect(rpc.browserRealResetPairing()).resolves.toEqual({ ok: true });
    expect(calls.map((c) => c.method)).toEqual([
      'realBrowser.relayStatus',
      'realBrowser.createPairing',
      'realBrowser.resetPairing',
    ]);
  });
});
