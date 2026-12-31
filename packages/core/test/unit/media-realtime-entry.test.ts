import { describe, expect, it } from 'vitest';
import { settingsSchema, type Settings } from '@kepcup/shared';
import { MediaService, type MediaEntrySource } from '../../src/media/service.js';
import type { SettingsService } from '../../src/domain/settings.js';
import type { SecretsService } from '../../src/domain/secrets.js';

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

/** 自动应答的最小 WebSocket：记录构造 URL / 握手头；session.update → updated，session.close → closed。 */
class AutoRealtimeSocket {
  static readonly all: AutoRealtimeSocket[] = [];
  readonly url: string;
  readonly options: { headers?: Record<string, string> } | undefined;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly listeners = new Map<string, Array<(event?: unknown) => void>>();
  closeCalls = 0;

  constructor(url: string, options?: { headers?: Record<string, string> }) {
    this.url = url;
    this.options = options;
    AutoRealtimeSocket.all.push(this);
    queueMicrotask(() => this.emit('open'));
  }

  send(data: string): void {
    const payload = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(payload);
    if (payload['type'] === 'session.update') {
      queueMicrotask(() =>
        this.emit('message', {
          data: JSON.stringify({ type: 'session.updated', event_id: 'e', session: {} }),
        }),
      );
    } else if (payload['type'] === 'session.close') {
      queueMicrotask(() =>
        this.emit('message', {
          data: JSON.stringify({ type: 'session.closed', reason: 'close_requested' }),
        }),
      );
    }
  }

  close(): void {
    this.closeCalls += 1;
    this.emit('close', { code: 1000, reason: '' });
  }

  addEventListener(type: string, listener: (event?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event?: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

const SETTINGS: Settings = settingsSchema.parse({
  modelProviders: [],
  capabilityModels: { realtime: null },
});

function fakeSecrets(): SecretsService {
  return {
    getValue: () => null,
    hasValue: () => false,
    names: () => [],
    registerRedactValue: () => {},
  } as unknown as SecretsService;
}

function makeService(instanceConfig: Record<string, unknown>): MediaService {
  const source: MediaEntrySource = {
    entriesFor: async (_botId, capability) =>
      capability === 'realtime'
        ? [
            {
              pluginId: 'io.kepcup/dashscope',
              entryId: 'qwen-audio-4-live',
              model: 'qwen-audio-4-live',
              displayName: 'Qwen-Audio-4-Live 实时语音',
              engine: 'dashscope',
              source: 'engine',
              instanceId: 'pli_live',
              instances: ['pli_live'],
            },
          ]
        : [],
    entryOf: async () => null,
    instancesOf: async () => ['pli_live'],
    instanceCredential: async (_pluginId, _instanceId, key, keyOverride) =>
      key === 'apiKey' ? (keyOverride ?? 'sk-plugin') : null,
    instanceConfig: async () => instanceConfig,
    capabilityInstanceOf: async () => null,
  };
  const service = new MediaService({
    settings: { get: () => SETTINGS } as unknown as SettingsService,
    secrets: fakeSecrets(),
    logger: LOGGER,
    webSocketImpl: AutoRealtimeSocket as never,
  });
  service.attachEntrySource(source);
  return service;
}

describe('实时语音中间层：插件条目路径（能力模型条目 + 引擎实例）', () => {
  it('百炼引擎实例填 workspaceId + region 自动推导业务空间专属根（条目路径与全局槽位同口径）', async () => {
    AutoRealtimeSocket.all.length = 0;
    const service = makeService({ workspaceId: 'ws-demo', region: 'ap-southeast-1' });
    const session = await service.openRealtimeSession({}, null, { botId: 'bot_1' });
    const socket = AutoRealtimeSocket.all[0]!;
    expect(socket.url).toBe(
      'wss://ws-demo.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live',
    );
    expect(socket.options?.headers).toEqual({ Authorization: 'Bearer sk-plugin' });
    await session.ready;
    await session.close();
  });

  it('条目实例手填的专属 baseUrl 优先于 workspaceId 推导；缺两者时公共根报 workspaceId 提示', async () => {
    AutoRealtimeSocket.all.length = 0;
    const explicitBase = 'https://custom-ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const service = makeService({ baseUrl: explicitBase, workspaceId: 'ws-other' });
    const session = await service.openRealtimeSession({}, null, { botId: 'bot_1' });
    expect(AutoRealtimeSocket.all[0]!.url).toBe(
      'wss://custom-ws.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live',
    );
    await session.ready;
    await session.close();

    const bare = makeService({});
    await expect(bare.openRealtimeSession({}, null, { botId: 'bot_1' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(bare.openRealtimeSession({}, null, { botId: 'bot_1' })).rejects.toThrow(
      /workspaceId/,
    );
  });
});
