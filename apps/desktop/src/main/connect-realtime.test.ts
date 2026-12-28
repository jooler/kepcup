import { describe, expect, it } from 'vitest';
import { ConnectRealtime, type CentrifugeClientLike } from './connect-realtime';

interface FakeClient extends CentrifugeClientLike {
  handlers: Map<string, Array<(ctx: unknown) => void>>;
  connected: boolean;
  emit(event: string, ctx?: unknown): void;
}

function fakeClient(): FakeClient {
  const handlers = new Map<string, Array<(ctx: unknown) => void>>();
  return {
    handlers,
    connected: false,
    on(event, listener) {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
    },
    connect() {
      this.connected = true;
    },
    disconnect() {
      this.connected = false;
    },
    emit(event, ctx) {
      for (const listener of handlers.get(event) ?? []) listener(ctx);
    },
  };
}

const TOKEN = {
  token: 'connect-jwt',
  wsUrl: 'ws://localhost:8000/connection/websocket',
  expiresAt: '2026-12-29T01:00:00.000Z',
  channels: ['user:u-1'],
};

describe('ConnectRealtime', () => {
  it('订阅 user 频道：connected / sync publication / disconnected 状态与提示', async () => {
    const created: { client: FakeClient | null; options: Record<string, unknown> | null } = {
      client: null,
      options: null,
    };
    const statuses: string[] = [];
    const hints: Array<{ cursor: number | null }> = [];
    const realtime = new ConnectRealtime({
      getToken: async () => TOKEN,
      onStatus: (status) => statuses.push(status),
      onSyncHint: (hint) => hints.push(hint),
      createClient: (_wsUrl, options) => {
        created.options = options;
        created.client = fakeClient();
        return created.client;
      },
    });
    await realtime.start();
    expect(created.options?.token).toBe('connect-jwt');
    const client = created.client;
    expect(client).not.toBeNull();
    expect(client?.connected).toBe(true);
    client!.emit('connected');
    expect(realtime.status).toBe('connected');
    client!.emit('publication', { channel: 'user:u-1', data: { type: 'sync', cursor: 42 } });
    client!.emit('publication', { channel: 'user:u-1', data: { type: 'other' } });
    client!.emit('publication', { data: { type: 'sync' } });
    expect(hints).toEqual([{ cursor: 42 }, { cursor: null }]);
    client!.emit('disconnected', { code: 1, reason: 'transport closed' });
    expect(realtime.status).toBe('disconnected');
    realtime.stop();
    expect(realtime.status).toBe('idle');
    expect(statuses).toContain('connecting');
    expect(statuses).toContain('connected');
    expect(statuses).toContain('disconnected');
  });

  it('未登录 / Centrifugo 未配置 / 无频道时降级 unavailable', async () => {
    const statuses: Array<[string, string | undefined]> = [];
    const noAuth = new ConnectRealtime({
      getToken: async () => null,
      onStatus: (status, detail) => statuses.push([status, detail]),
    });
    await noAuth.start();
    expect(noAuth.status).toBe('unavailable');
    expect(statuses.at(-1)).toEqual(['unavailable', 'not_authenticated']);

    const unavailable = new ConnectRealtime({
      getToken: async () => {
        throw new Error(JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'not configured' }));
      },
      onStatus: (status, detail) => statuses.push([status, detail]),
    });
    await unavailable.start();
    expect(unavailable.status).toBe('unavailable');
    expect(statuses.at(-1)).toEqual(['unavailable', 'SERVICE_UNAVAILABLE']);

    const noChannels = new ConnectRealtime({
      getToken: async () => ({ ...TOKEN, channels: [] }),
    });
    await noChannels.start();
    expect(noChannels.status).toBe('unavailable');
  });
});
