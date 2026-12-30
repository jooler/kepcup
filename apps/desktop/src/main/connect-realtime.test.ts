import { describe, expect, it } from 'vitest';
import {
  ConnectRealtime,
  type CentrifugeClientLike,
  type CentrifugeSubscriptionLike,
} from './connect-realtime';

interface FakeSubscription extends CentrifugeSubscriptionLike {
  channel: string;
  handlers: Map<string, Array<(ctx: unknown) => void>>;
  subscribed: boolean;
  emit(event: string, ctx?: unknown): void;
}

function fakeSubscription(channel: string): FakeSubscription {
  const handlers = new Map<string, Array<(ctx: unknown) => void>>();
  return {
    channel,
    handlers,
    subscribed: false,
    on(event, listener) {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
    },
    subscribe() {
      this.subscribed = true;
    },
    unsubscribe() {
      this.subscribed = false;
    },
    emit(event, ctx) {
      for (const listener of handlers.get(event) ?? []) listener(ctx);
    },
  };
}

interface FakeClient extends CentrifugeClientLike {
  handlers: Map<string, Array<(ctx: unknown) => void>>;
  subscriptions: FakeSubscription[];
  connected: boolean;
  emit(event: string, ctx?: unknown): void;
}

function fakeClient(): FakeClient {
  const handlers = new Map<string, Array<(ctx: unknown) => void>>();
  return {
    handlers,
    subscriptions: [],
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
    newSubscription(channel) {
      const sub = fakeSubscription(channel);
      this.subscriptions.push(sub);
      return sub;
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
    // 审查 C-15：连接建立但订阅尚未确认前保持 connecting（不假装已连接）。
    expect(realtime.status).toBe('connecting');
    // token 不再声明 channels/subs：客户端显式订阅个人频道（走 Centrifugo subscribe proxy 校验）。
    expect(client?.subscriptions.map((sub) => sub.channel)).toEqual(['user:u-1']);
    expect(client?.subscriptions[0]?.subscribed).toBe(true);
    client!.subscriptions[0]!.emit('subscribed');
    expect(realtime.status).toBe('connected');
    // 订阅上的 publication 到达（真实 Centrifugo 路径）与旧 client 级 publication 都能处理。
    client!.subscriptions[0]!.emit('publication', {
      channel: 'user:u-1',
      data: { type: 'sync', cursor: 7 },
    });
    client!.emit('publication', { channel: 'user:u-1', data: { type: 'sync', cursor: 42 } });
    client!.emit('publication', { channel: 'user:u-1', data: { type: 'other' } });
    client!.emit('publication', { data: { type: 'sync' } });
    expect(hints).toEqual([{ cursor: 7 }, { cursor: 42 }, { cursor: null }]);
    client!.emit('disconnected', { code: 1, reason: 'transport closed' });
    expect(realtime.status).toBe('disconnected');
    realtime.stop();
    expect(realtime.status).toBe('idle');
    expect(client?.subscriptions[0]?.subscribed).toBe(false);
    expect(statuses).toContain('connecting');
    expect(statuses).toContain('connected');
    expect(statuses).toContain('disconnected');
  });

  it('订阅被 proxy 拒绝（error / unsubscribed）时降级 disconnected', async () => {
    const statuses: Array<[string, string | undefined]> = [];
    let client: FakeClient | null = null;
    const realtime = new ConnectRealtime({
      getToken: async () => TOKEN,
      onStatus: (status, detail) => statuses.push([status, detail]),
      createClient: () => {
        client = fakeClient();
        return client;
      },
    });
    await realtime.start();
    client!.emit('connected');
    expect(realtime.status).toBe('connecting');
    // 订阅校验拒绝（如 device_revoked / channel_not_allowed）：不应显示 connected。
    client!.subscriptions[0]!.emit('error', { error: 'device_revoked' });
    expect(realtime.status).toBe('disconnected');
    expect(statuses.at(-1)).toEqual(['disconnected', 'device_revoked']);
    // 重新订阅成功后才回到 connected。
    client!.subscriptions[0]!.emit('subscribed');
    expect(realtime.status).toBe('connected');
    // 订阅被服务端退订（如吊销 disconnect）：降级 disconnected。
    client!.subscriptions[0]!.emit('unsubscribed', { reason: 'device_revoked' });
    expect(realtime.status).toBe('disconnected');
    expect(statuses.at(-1)).toEqual(['disconnected', 'device_revoked']);
    realtime.stop();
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
