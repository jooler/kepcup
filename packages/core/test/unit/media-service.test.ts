import { describe, expect, it } from 'vitest';
import { settingsSchema, type ProviderInstance, type Settings } from '@kepcup/shared';
import {
  buildModelRegistry,
  providerCompatBaseUrl,
  providerInfoList,
} from '../../src/agent/models.js';
import { ProvidersService } from '../../src/domain/providers.js';
import { MediaService } from '../../src/media/service.js';
import type { SettingsService } from '../../src/domain/settings.js';
import type { SecretsService } from '../../src/domain/secrets.js';

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

const KEYS = { 'provider:volcengine': 'sk-ark' };

function fakeSecrets(keys: Record<string, string>): SecretsService {
  return {
    getValue: (name: string) => keys[name] ?? null,
    hasValue: (name: string) => name in keys,
    names: () => Object.keys(keys),
    setValue: () => {},
    removeValue: () => {},
    registerRedactValue: () => {},
    redact: (text: string) => text,
    modelSessionKey: () => Buffer.alloc(32, 1),
  } as unknown as SecretsService;
}

function fakeSettingsStore(settings: Settings): SettingsService {
  return { get: () => settings } as unknown as SettingsService;
}

/**
 * 内置厂商实例：对话模型登记在实例上（16-capability-models.md：专有能力在
 * capabilityModels，provider 指向实例 id）。默认给两家具商实例，测试用例
 * 覆盖 modelProviders 即可换掉。
 */
const DASHSCOPE_INSTANCE: ProviderInstance = {
  id: 'dashscope',
  vendor: 'dashscope',
  name: '阿里云百炼',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  enabled: true,
  models: [],
};
const VOLCENGINE_INSTANCE: ProviderInstance = {
  id: 'volcengine',
  vendor: 'volcengine',
  name: '火山方舟',
  baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  enabled: true,
  models: [{ id: 'doubao-seed-2-1-pro-260915', capabilities: ['chat'] }],
};

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return settingsSchema.parse({
    modelProviders: [structuredClone(DASHSCOPE_INSTANCE), structuredClone(VOLCENGINE_INSTANCE)],
    ...overrides,
  });
}

function mediaService(
  settings: Settings,
  keys: Record<string, string>,
  fetchImpl?: typeof fetch,
): MediaService {
  return new MediaService({
    settings: fakeSettingsStore(settings),
    secrets: fakeSecrets(keys),
    logger: LOGGER,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
}

describe('厂商注册表（buildModelRegistry / providerInfoList）', () => {
  it('厂商条目的对话模型注册进对话注册表（模型 id 完整保留）', () => {
    const settings = makeSettings({});
    const models = buildModelRegistry({ settings, secrets: fakeSecrets({}), logger: LOGGER });
    const provider = models.getProvider('volcengine');
    expect(provider).toBeDefined();
    expect(models.getModels('volcengine').map((m) => m.id)).toEqual(['doubao-seed-2-1-pro-260915']);
    expect(models.getModel('volcengine', 'doubao-seed-2-1-pro-260915')).toBeDefined();
  });

  it('未建实例的内置厂商也列出 ProviderInfo（能力槽位需要 key 状态），但模型为空', async () => {
    const settings = makeSettings({ modelProviders: [] });
    const models = buildModelRegistry({ settings, secrets: fakeSecrets({}), logger: LOGGER });
    expect(models.getProvider('dashscope')).toBeUndefined();
    const infos = await providerInfoList(models, settings, fakeSecrets({}));
    const info = infos.find((p) => p.id === 'dashscope');
    expect(info).toMatchObject({ kind: 'vendor', vendor: 'dashscope', hasKey: false });
    expect(info?.models).toEqual([]);
  });

  it('百炼实例填 workspaceId：对话注册表与 providerCompatBaseUrl 用业务空间专属根；手填自定义 baseUrl 优先', () => {
    const chatModel = {
      id: 'qwen3.8-max',
      contextWindow: 128_000,
      input: ['text'],
      output: ['text'],
    };
    const settings = makeSettings({
      modelProviders: [
        { ...structuredClone(DASHSCOPE_INSTANCE), workspaceId: 'ws-demo', models: [chatModel] },
      ],
    });
    const derived = 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const models = buildModelRegistry({ settings, secrets: fakeSecrets({}), logger: LOGGER });
    expect(
      (models.getModel('dashscope', 'qwen3.8-max') as { baseUrl?: string } | undefined)?.baseUrl,
    ).toBe(derived);
    expect(providerCompatBaseUrl(settings, 'dashscope')).toBe(derived);

    const custom = makeSettings({
      modelProviders: [
        {
          ...structuredClone(DASHSCOPE_INSTANCE),
          baseUrl: 'https://mock.local/v1',
          workspaceId: 'ws-demo',
          models: [chatModel],
        },
      ],
    });
    const customModels = buildModelRegistry({
      settings: custom,
      secrets: fakeSecrets({}),
      logger: LOGGER,
    });
    expect(
      (customModels.getModel('dashscope', 'qwen3.8-max') as { baseUrl?: string } | undefined)
        ?.baseUrl,
    ).toBe('https://mock.local/v1');
    expect(providerCompatBaseUrl(custom, 'dashscope')).toBe('https://mock.local/v1');
  });

  it('providerInfoList：厂商条目带 baseUrl 与对话模型；hasKey 跟随 secrets', async () => {
    const settings = makeSettings({
      modelProviders: [
        { ...structuredClone(VOLCENGINE_INSTANCE), baseUrl: 'https://ark.alt.example/api/v3' },
      ],
    });
    const models = buildModelRegistry({ settings, secrets: fakeSecrets({}), logger: LOGGER });
    const infos = await providerInfoList(
      models,
      settings,
      fakeSecrets({ 'provider:volcengine': 'sk-1' }),
    );
    const info = infos.find((p) => p.id === 'volcengine');
    expect(info?.baseUrl).toBe('https://ark.alt.example/api/v3');
    expect(info?.hasKey).toBe(true);
    expect(info?.models).toEqual([
      {
        id: 'doubao-seed-2-1-pro-260915',
        name: 'doubao-seed-2-1-pro-260915',
        contextWindow: 128_000,
        input: ['text'],
        output: ['text'],
        capabilities: ['chat'],
      },
    ]);
  });

  it('providerCompatBaseUrl：实例 baseUrl、custom: 前缀、builtin 为 null', () => {
    const settings = makeSettings({
      modelProviders: [
        structuredClone(VOLCENGINE_INSTANCE),
        {
          id: 'custom:mine',
          vendor: null,
          name: 'Mine',
          baseUrl: 'https://mine.example/v1',
          enabled: true,
          models: [{ id: 'm1', name: 'M1', contextWindow: 8192, capabilities: ['chat'] }],
        },
      ],
    });
    expect(providerCompatBaseUrl(settings, 'volcengine')).toBe(
      'https://ark.cn-beijing.volces.com/api/v3',
    );
    expect(providerCompatBaseUrl(settings, 'custom:mine')).toBe('https://mine.example/v1');
    // 裸自定义 id（无 custom: 前缀）不再命中实例。
    expect(providerCompatBaseUrl(settings, 'mine')).toBeNull();
    expect(providerCompatBaseUrl(settings, 'openai')).toBeNull();
  });
});

describe('MediaService 路由（capabilityModels）', () => {
  const SETTINGS = makeSettings({
    capabilityModels: {
      embedding: null,
      rerank: null,
      multimodal: null,
      asr: null,
      tts: null,
    },
  });

  it('DEV-133：generateImage 条目路径 only——无条目时抛插件导向的未配置错误', async () => {
    const service = mediaService(SETTINGS, KEYS);
    await expect(service.generateImage({ prompt: 'x' })).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_CONFIGURED',
      message: expect.stringContaining('插件条目'),
    });
  });

  it('未配置该能力（CAPABILITY_NOT_CONFIGURED）给出明确错误', async () => {
    const service = mediaService(SETTINGS, KEYS);
    await expect(service.synthesizeSpeech({ text: 'hi' })).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_CONFIGURED',
    });
  });

  it('capabilityConfigured 只看配置存在与否，不发网络请求', async () => {
    const configured = makeSettings({
      capabilityModels: {
        ...SETTINGS.capabilityModels,
        tts: { provider: 'dashscope', model: 'qwen3-tts-flash' },
      },
    });
    const service = mediaService(configured, KEYS);
    expect(await service.capabilityConfigured('tts')).toBe(true);
    expect(await service.capabilityConfigured('asr')).toBe(false);
  });

  it('方舟的 tts/asr 为 NOT_IMPLEMENTED；描述符能力矩阵与适配器一致', async () => {
    const arkSettings = makeSettings({
      capabilityModels: {
        ...SETTINGS.capabilityModels,
        tts: { provider: 'volcengine', model: 'anything' },
      },
    });
    const service = mediaService(arkSettings, { 'provider:volcengine': 'sk-ark' });
    await expect(service.synthesizeSpeech({ text: 'x' })).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
    });
  });

  it('DEV-133：内置厂商不再声称 image / video（providers.test 能力探测按矩阵拒绝）', async () => {
    const service = mediaService(makeSettings({}), { 'provider:dashscope': 'k' });
    await expect(
      service.testCapability('image', { provider: 'dashscope', model: 'qwen-image' }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
    await expect(
      service.testCapability('video', { provider: 'dashscope', model: 'wan2.7-t2v' }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
    const ark = mediaService(makeSettings({}), KEYS);
    await expect(
      ark.testCapability('video', {
        provider: 'volcengine',
        model: 'doubao-seedance-1-0-pro-250528',
      }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  });

  it('rerank：百炼原生 text-rerank 端点，响应按 score 降序解析', async () => {
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(
        'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
      );
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        input: { query: string; documents: string[] };
        parameters: { top_n: number; return_documents: boolean };
      };
      expect(body.model).toBe('gte-rerank-v2');
      expect(body.input.query).toBe('相关文档');
      expect(body.input.documents).toEqual(['甲', '乙', '丙']);
      expect(body.parameters.top_n).toBe(3);
      expect(body.parameters.return_documents).toBe(false);
      return new Response(
        JSON.stringify({
          output: {
            results: [
              { index: 2, relevance_score: 0.9 },
              { index: 0, relevance_score: 0.5 },
              { index: 1, relevance_score: 0.1 },
            ],
          },
        }),
      );
    }) as unknown as typeof fetch;
    const settings = makeSettings({
      capabilityModels: {
        ...SETTINGS.capabilityModels,
        rerank: { provider: 'dashscope', model: 'gte-rerank-v2' },
      },
    });
    const result = await mediaService(settings, { 'provider:dashscope': 'k' }, fetchImpl).rerank({
      query: '相关文档',
      documents: ['甲', '乙', '丙'],
      topN: 3,
    });
    expect(result.results.map((row) => row.index)).toEqual([2, 0, 1]);
  });

  it('understandImage：OpenAI 兼容 chat + image_url 内容块，返回文本', async () => {
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      );
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
      expect(body.model).toBe('qwen3-vl-plus');
      expect(body.messages[0]!.content[0]).toMatchObject({
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,xxx' },
      });
      expect(body.messages[0]!.content[1]).toMatchObject({ type: 'text', text: '图中是什么' });
      return new Response(JSON.stringify({ choices: [{ message: { content: '一张图' } }] }));
    }) as unknown as typeof fetch;
    const settings = makeSettings({
      capabilityModels: {
        ...SETTINGS.capabilityModels,
        multimodal: { provider: 'dashscope', model: 'qwen3-vl-plus' },
      },
    });
    const result = await mediaService(
      settings,
      { 'provider:dashscope': 'k' },
      fetchImpl,
    ).understandImage({
      images: ['data:image/png;base64,xxx'],
      prompt: '图中是什么',
    });
    expect(result.text).toBe('一张图');
  });

  it('embeddingReady：配置与 key 齐备为 true，缺一为 false（不发网络请求）', async () => {
    const ready = makeSettings({
      capabilityModels: {
        ...SETTINGS.capabilityModels,
        embedding: { provider: 'volcengine', model: 'doubao-embedding-vision-251215' },
      },
    });
    expect(await mediaService(ready, KEYS).embeddingReady()).toBe(true);
    expect(await mediaService(ready, {}).embeddingReady()).toBe(false);
    expect(await mediaService(SETTINGS, KEYS).embeddingReady()).toBe(false);
  });
});

describe('按能力连通性测试（testCapability）', () => {
  it('embedding：方舟对 /embeddings/multimodal 发单词请求', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: RequestInfo | URL) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ data: { embedding: [0.1, 0.2] } }));
    }) as unknown as typeof fetch;
    await mediaService(makeSettings({}), KEYS, fetchImpl).testCapability('embedding', {
      provider: 'volcengine',
      model: 'doubao-embedding-vision-251215',
    });
    expect(seen).toEqual(['https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal']);
  });

  it('keyOverride：未保存先测——入参 key 直接探测，不读密钥表', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String(new Headers(init?.headers).get('Authorization')));
      return new Response(JSON.stringify({ data: { embedding: [0.1, 0.2] } }));
    }) as unknown as typeof fetch;
    const service = mediaService(makeSettings({}), {}, fetchImpl);
    // 密钥表为空也能测：入参 key 生效（providers.test 的未保存先测）。
    await service.testCapability(
      'embedding',
      { provider: 'volcengine', model: 'doubao-embedding-vision-251215' },
      { keyOverride: 'probe-key' },
    );
    expect(seen[0]).toContain('probe-key');
    // 无入参且密钥表为空：照旧 PROVIDER_AUTH_FAILED。
    await expect(
      service.testCapability('embedding', {
        provider: 'volcengine',
        model: 'doubao-embedding-vision-251215',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED' });
  });

  it('rerank：query + 2 条短文档的最小探测', async () => {
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: { documents: string[] } };
      expect(body.input.documents).toHaveLength(2);
      return new Response(
        JSON.stringify({ output: { results: [{ index: 0, relevance_score: 0.9 }] } }),
      );
    }) as unknown as typeof fetch;
    await mediaService(makeSettings({}), { 'provider:dashscope': 'k' }, fetchImpl).testCapability(
      'rerank',
      { provider: 'dashscope', model: 'gte-rerank-v2' },
    );
  });

  it('multimodal：内置纯色 PNG data URI 发给视觉模型', async () => {
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>;
      };
      const image = body.messages[0]!.content.find((part) => part.type === 'image_url');
      expect(image?.image_url?.url.startsWith('data:image/png;base64,')).toBe(true);
      return new Response(JSON.stringify({ choices: [{ message: { content: '红色' } }] }));
    }) as unknown as typeof fetch;
    await mediaService(makeSettings({}), { 'provider:dashscope': 'k' }, fetchImpl).testCapability(
      'multimodal',
      { provider: 'dashscope', model: 'qwen3-vl-plus' },
    );
  });

  it('自定义实例：embedding 走 OpenAI 兼容 /embeddings；未实现的能力报错', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: RequestInfo | URL) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }));
    }) as unknown as typeof fetch;
    const settings = makeSettings({
      modelProviders: [
        {
          id: 'custom:mine',
          vendor: null,
          name: 'Mine',
          baseUrl: 'https://mine.example/v1',
          enabled: true,
          models: [{ id: 'm1', capabilities: ['embedding'] }],
        },
      ],
    });
    await mediaService(settings, { 'provider:custom:mine': 'k' }, fetchImpl).testCapability(
      'embedding',
      { provider: 'custom:mine', model: 'm1' },
    );
    expect(seen).toEqual(['https://mine.example/v1/embeddings']);
    // DEV-133：自定义适配器补了标准 TTS / ASR——tts 探测会真实发起
    // /audio/speech（这里 fetch 未 mock → PROVIDER_UNREACHABLE 证明已过能力
    // 检查）；方舟矩阵未开放 tts 的照旧 NOT_IMPLEMENTED。
    await expect(
      mediaService(settings, { 'provider:custom:mine': 'k' }).testCapability('tts', {
        provider: 'custom:mine',
        model: 'm1',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE' });
    await expect(
      mediaService(makeSettings({}), { 'provider:volcengine': 'k' }).testCapability('tts', {
        provider: 'volcengine',
        model: 'x',
      }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  });

  it('tts：qwen3-tts 走 multimodal-generation；asr：静音 WAV 以 input_audio 发给兼容对话接口', async () => {
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(url), body });
      if (String(url).endsWith('multimodal-generation/generation')) {
        return new Response(
          JSON.stringify({ output: { audio: { data: Buffer.from('mp3').toString('base64') } } }),
        );
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '转写' } }] }));
    }) as unknown as typeof fetch;
    const service = mediaService(makeSettings({}), { 'provider:dashscope': 'k' }, fetchImpl);
    await service.testCapability('tts', { provider: 'dashscope', model: 'qwen3-tts-flash' });
    await service.testCapability('asr', { provider: 'dashscope', model: 'qwen3-asr-flash' });
    expect(requests.map((r) => r.url)).toEqual([
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    ]);
    // qwen3-tts：parameters.voice 默认 Cherry；asr：input_audio data URI 的
    // WAV 头尺寸与内容一致（44 字节头 + 静音样本）。
    expect((requests[0]!.body!.parameters as Record<string, unknown>).voice).toBe('Cherry');
    const content = (
      requests[1]!.body!.messages as Array<{ content: Array<Record<string, string>> }>
    )[0]!.content;
    const dataUri = content.find((part) => part.type === 'input_audio')!.input_audio.data;
    const wav = Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64');
    expect(wav.length).toBeGreaterThan(44);
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
  });

  it('realtime：openRealtimeSession 走能力槽位并注入 WebSocket；testCapability 开会话后关闭', async () => {
    class AutoRealtimeSocket {
      static readonly all: AutoRealtimeSocket[] = [];
      readonly url: string;
      readonly listeners = new Map<string, Array<(event?: unknown) => void>>();
      constructor(url: string) {
        this.url = url;
        AutoRealtimeSocket.all.push(this);
        queueMicrotask(() => this.emit('open'));
      }
      send(data: string): void {
        const payload = JSON.parse(data) as { type?: string };
        if (payload.type === 'session.update') {
          this.emit('message', {
            data: JSON.stringify({ type: 'session.updated', event_id: 'e', session: {} }),
          });
        } else if (payload.type === 'session.close') {
          this.emit('message', {
            data: JSON.stringify({ type: 'session.closed', reason: 'close_requested' }),
          });
        }
      }
      close(): void {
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
    const settings = makeSettings({
      modelProviders: [
        {
          ...structuredClone(DASHSCOPE_INSTANCE),
          baseUrl: 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        },
        structuredClone(VOLCENGINE_INSTANCE),
      ],
      capabilityModels: { realtime: { provider: 'dashscope', model: 'qwen-audio-4-live' } },
    });
    const service = new MediaService({
      settings: fakeSettingsStore(settings),
      secrets: fakeSecrets({ 'provider:dashscope': 'k' }),
      logger: LOGGER,
      webSocketImpl: AutoRealtimeSocket as never,
    });
    const session = await service.openRealtimeSession({ instructions: '测试' });
    expect(AutoRealtimeSocket.all[0]!.url).toBe(
      'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live',
    );
    await session.ready;
    await session.close();
    await service.testCapability('realtime', {
      provider: 'dashscope',
      model: 'qwen-audio-4-live',
    });
    expect(AutoRealtimeSocket.all).toHaveLength(2);
    await expect(
      mediaService(makeSettings({}), { 'provider:volcengine': 'k' }).testCapability('realtime', {
        provider: 'volcengine',
        model: 'x',
      }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  });

  it('realtime：百炼实例填 workspaceId 自动推导业务空间专属域名（缺省时提示指向 workspaceId）', async () => {
    class RecordingSocket {
      static readonly all: RecordingSocket[] = [];
      readonly url: string;
      readonly listeners = new Map<string, Array<(event?: unknown) => void>>();
      constructor(url: string) {
        this.url = url;
        RecordingSocket.all.push(this);
        queueMicrotask(() => this.emit('open'));
      }
      send(data: string): void {
        const payload = JSON.parse(data) as { type?: string };
        if (payload.type === 'session.update') {
          this.emit('message', {
            data: JSON.stringify({ type: 'session.updated', event_id: 'e', session: {} }),
          });
        } else if (payload.type === 'session.close') {
          this.emit('message', {
            data: JSON.stringify({ type: 'session.closed', reason: 'close_requested' }),
          });
        }
      }
      close(): void {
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
    const settings = makeSettings({
      modelProviders: [
        {
          ...structuredClone(DASHSCOPE_INSTANCE),
          workspaceId: 'ws-demo',
          region: 'ap-southeast-1',
        },
        structuredClone(VOLCENGINE_INSTANCE),
      ],
      capabilityModels: { realtime: { provider: 'dashscope', model: 'qwen-audio-4-live' } },
    });
    const service = new MediaService({
      settings: fakeSettingsStore(settings),
      secrets: fakeSecrets({ 'provider:dashscope': 'k' }),
      logger: LOGGER,
      webSocketImpl: RecordingSocket as never,
    });
    const session = await service.openRealtimeSession({});
    expect(RecordingSocket.all[0]!.url).toBe(
      'wss://ws-demo.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live',
    );
    await session.ready;
    await session.close();

    // 美国地域（us-east-1）同样推导专属域名。
    const usService = new MediaService({
      settings: fakeSettingsStore(
        makeSettings({
          modelProviders: [
            { ...structuredClone(DASHSCOPE_INSTANCE), workspaceId: 'ws-demo', region: 'us-east-1' },
          ],
          capabilityModels: { realtime: { provider: 'dashscope', model: 'qwen-audio-4-live' } },
        }),
      ),
      secrets: fakeSecrets({ 'provider:dashscope': 'k' }),
      logger: LOGGER,
      webSocketImpl: RecordingSocket as never,
    });
    const usSession = await usService.openRealtimeSession({});
    expect(RecordingSocket.all[1]!.url).toBe(
      'wss://ws-demo.us-east-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live',
    );
    await usSession.ready;
    await usSession.close();

    // 未填 workspaceId（公共根 / 带默认端口的公共根 / 地域子域）：照旧拒绝，提示指向 workspaceId 字段。
    for (const publicBaseUrl of [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'https://dashscope.aliyuncs.com:443/compatible-mode/v1',
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
      'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
      'https://us-east-1.maas.aliyuncs.com/compatible-mode/v1',
    ]) {
      await expect(
        mediaService(
          makeSettings({
            modelProviders: [{ ...structuredClone(DASHSCOPE_INSTANCE), baseUrl: publicBaseUrl }],
            capabilityModels: { realtime: { provider: 'dashscope', model: 'qwen-audio-4-live' } },
          }),
          { 'provider:dashscope': 'k' },
        ).testCapability('realtime', { provider: 'dashscope', model: 'qwen-audio-4-live' }),
        publicBaseUrl,
      ).rejects.toThrow(/workspaceId/);
    }
  });

  it('workspaceId：百炼 HTTP 媒体请求（TTS 等）同样改走业务空间专属根', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({ output: { audio: { data: Buffer.from('mp3').toString('base64') } } }),
      );
    }) as unknown as typeof fetch;
    const settings = makeSettings({
      modelProviders: [{ ...structuredClone(DASHSCOPE_INSTANCE), workspaceId: 'ws-demo' }],
    });
    await mediaService(settings, { 'provider:dashscope': 'k' }, fetchImpl).testCapability('tts', {
      provider: 'dashscope',
      model: 'qwen-audio-4-tts',
    });
    expect(urls).toEqual([
      'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
    ]);
  });
});

describe('ProvidersService.test 厂商缺省路由', () => {
  function providersService(
    settings: Settings,
    keys: Record<string, string>,
    fetchImpl?: typeof fetch,
  ): ProvidersService {
    const settingsStore = fakeSettingsStore(settings);
    const secrets = fakeSecrets(keys);
    return new ProvidersService({
      settings: settingsStore,
      secrets,
      logger: LOGGER,
      media: new MediaService({ settings: settingsStore, secrets, logger: LOGGER, fetchImpl }),
    });
  }

  it('缺省 capability：条目有对话模型 → 对话探测；只有能力配置 → 按该能力探测', async () => {
    // 「更换 Key」弹框的测试按钮不带 capability。（DEV-133：image / video 槽位
    // 已删，缺省路由只看保留的五个能力键——这里用 tts 验证。）
    const ttsOnly = makeSettings({
      capabilityModels: {
        embedding: null,
        rerank: null,
        multimodal: null,
        asr: null,
        tts: { provider: 'dashscope', model: 'qwen3-tts-flash' },
      },
    });
    const fetchImpl = (async (url: RequestInfo | URL) => {
      expect(String(url)).toBe(
        'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
      );
      return new Response(
        JSON.stringify({ output: { audio: { data: Buffer.from('mp3').toString('base64') } } }),
      );
    }) as unknown as typeof fetch;
    const service = providersService(ttsOnly, { 'provider:dashscope': 'k' }, fetchImpl);
    await expect(service.test('dashscope')).resolves.toBeUndefined();
    await expect(service.test('dashscope', 'qwen3-tts-flash')).resolves.toBeUndefined();
  });

  it('缺省 capability 且实例登记了对话模型 → 仍走对话注册表（连接错误而非 Unknown provider）', async () => {
    const settings = makeSettings({
      modelProviders: [
        {
          id: 'dashscope',
          vendor: 'dashscope',
          name: '阿里云百炼',
          // 指向必拒端口，证明走的是注册表的对话探测路径。
          baseUrl: 'http://127.0.0.1:9',
          enabled: true,
          models: [{ id: 'qwen-plus', capabilities: ['chat'] }],
        },
      ],
    });
    const service = providersService(settings, { 'provider:dashscope': 'k' });
    // pi 把连接拒绝包装成 "Connection error." → PROVIDER_UNAVAILABLE；
    // 关键是不得再抛 NOT_FOUND（Unknown provider）。
    await expect(service.test('dashscope')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('实例无对话模型且无能力配置、未登记对话模型 → 各自给出明确文案', async () => {
    const service = providersService(makeSettings({}), { 'provider:dashscope': 'k' });
    await expect(service.test('dashscope')).rejects.toThrow('尚未配置对话或能力模型');
    await expect(service.test('dashscope', undefined, 'chat')).rejects.toThrow(
      '阿里云百炼 未登记「chat」能力的模型',
    );
  });

  it('显式 capability：路由到实例的能力探测', async () => {
    const fetchImpl = (async (url: RequestInfo | URL) => {
      expect(String(url)).toBe('https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal');
      return new Response(JSON.stringify({ data: { embedding: [0.1] } }));
    }) as unknown as typeof fetch;
    const service = providersService(makeSettings({}), KEYS, fetchImpl);
    await expect(
      service.test('volcengine', 'doubao-embedding-vision-251215', 'embedding'),
    ).resolves.toBeUndefined();
  });
});

describe('厂商向量（网关 → 适配器）', () => {
  it('embedTexts：百炼兼容形态 16 条按 10+6 分批，跨批保持输入顺序', async () => {
    const batchSizes: number[] = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings');
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      batchSizes.push(body.input.length);
      return new Response(
        JSON.stringify({
          data: body.input.map((text, i) => ({ index: i, embedding: [body.input.length, i] })),
        }),
      );
    }) as unknown as typeof fetch;
    const result = await mediaService(
      makeSettings({}),
      { 'provider:dashscope': 'k' },
      fetchImpl,
    ).embedTexts(
      'dashscope',
      'text-embedding-v4',
      Array.from({ length: 16 }, (_, i) => `t${i}`),
    );
    expect(batchSizes).toEqual([10, 6]);
    expect(result).toHaveLength(16);
    expect(result[0]).toEqual([10, 0]);
    expect(result[10]).toEqual([6, 0]);
    expect(result[15]).toEqual([6, 5]);
  });

  it('testCapability embedding：厂商经适配器路由（vision 模型走原生端点）', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({ output: { embeddings: [{ index: 0, embedding: [0.4] }] } }),
      );
    }) as unknown as typeof fetch;
    await mediaService(makeSettings({}), { 'provider:dashscope': 'k' }, fetchImpl).testCapability(
      'embedding',
      { provider: 'dashscope', model: 'tongyi-embedding-vision-plus-2026-03-06' },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding',
    );
  });
});

describe('图片识别模型（multimodal）：能力模型候选与 pi 模型桥', () => {
  function openAiSseResponse(text: string): Response {
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    const body =
      chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n';
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  const DEEPSEEK_LIKE_INSTANCE: ProviderInstance = {
    id: 'deepseek',
    vendor: null,
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/anthropic',
    enabled: true,
    api: 'anthropic-messages',
    builtinCatalog: false,
    models: [{ id: 'deepseek-flash', capabilities: ['chat'], contextWindow: 128_000 }],
  };

  it('providerInfoList 只按 input∋image ∧ output∋text 标 vision，不再按 pi 目录 id 回填', async () => {
    const settings = makeSettings({
      modelProviders: [
        {
          ...structuredClone(DEEPSEEK_LIKE_INSTANCE),
          models: [
            {
              id: 'deepseek-flash',
              input: ['text', 'image'],
              output: ['text'],
              contextWindow: 128_000,
            },
            {
              id: 'deepseek-v4-pro',
              input: ['text'],
              output: ['text'],
              contextWindow: 128_000,
            },
            {
              id: 'my-vision',
              capabilities: ['chat'],
              contextWindow: 128_000,
              input: ['text', 'image'],
            },
            { id: 'my-mm', capabilities: ['multimodal'], contextWindow: 128_000 },
          ],
        },
        {
          id: 'zai',
          vendor: null,
          name: 'Z.ai',
          baseUrl: 'https://api.z.ai/api/paas/v4',
          enabled: true,
          models: [
            // 目录里是视觉模型，但显式只声明文本输入 → 不算图片识别模型。
            {
              id: 'GLM-5.3-Flash',
              input: ['text'],
              output: ['text'],
              contextWindow: 128_000,
            },
            {
              id: 'gpt-4o',
              input: ['text'],
              output: ['text'],
              contextWindow: 128_000,
            },
            { id: 'GLM-5.3', capabilities: ['chat'], contextWindow: 128_000 },
          ],
        },
      ],
    });
    const infos = await providerInfoList(
      buildModelRegistry({ settings, secrets: fakeSecrets({}), logger: LOGGER }),
      settings,
      fakeSecrets({}),
    );
    const ds = infos.find((entry) => entry.id === 'deepseek');
    expect(ds?.models.find((m) => m.id === 'deepseek-flash')?.vision).toBe(true);
    expect(ds?.models.find((m) => m.id === 'deepseek-v4-pro')?.vision).toBeUndefined();
    expect(ds?.models.find((m) => m.id === 'my-vision')?.vision).toBe(true);
    expect(ds?.models.find((m) => m.id === 'my-mm')?.vision).toBe(true);
    const zai = infos.find((entry) => entry.id === 'zai');
    expect(zai?.models.find((m) => m.id === 'GLM-5.3-Flash')?.vision).toBeUndefined();
    expect(zai?.models.find((m) => m.id === 'gpt-4o')?.vision).toBeUndefined();
    expect(zai?.models.find((m) => m.id === 'GLM-5.3')?.vision).toBeUndefined();
  });

  it('自定义供应商的支持视觉对话模型可作为图片识别模型：走 pi 模型桥发带图请求', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return openAiSseResponse('图里是一张红色图片');
    }) as unknown as typeof fetch;
    const settings = makeSettings({
      capabilityModels: {
        embedding: null,
        rerank: null,
        multimodal: { provider: 'custom:mine', model: 'deepseek-flash' },
        asr: null,
        tts: null,
      },
      modelProviders: [
        {
          id: 'custom:mine',
          vendor: null,
          name: 'Mine',
          baseUrl: 'https://mine.example/v1',
          enabled: true,
          api: 'openai-completions',
          models: [{ id: 'deepseek-flash', capabilities: ['chat'], contextWindow: 128_000 }],
        },
      ],
    });
    const result = await mediaService(
      settings,
      { 'provider:custom:mine': 'sk-mine' },
      fetchImpl,
    ).understandImage({
      images: ['data:image/png;base64,xxx'],
      prompt: '图里是什么',
    });
    expect(result.text).toBe('图里是一张红色图片');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://mine.example/v1/chat/completions');
    expect(requests[0]!.headers.get('authorization')).toBe('Bearer sk-mine');
    const serialized = JSON.stringify(requests[0]!.body);
    expect(serialized).toContain('data:image/png;base64,xxx');
    expect(serialized).toContain('图里是什么');
  });

  it('testCapability multimodal：自定义实例支持未保存 key 探测', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return openAiSseResponse('一张图');
    }) as unknown as typeof fetch;
    const settings = makeSettings({
      modelProviders: [
        {
          id: 'custom:mine',
          vendor: null,
          name: 'Mine',
          baseUrl: 'https://mine.example/v1',
          enabled: true,
          api: 'openai-completions',
          models: [{ id: 'glm-5.3-flash', capabilities: ['chat'], contextWindow: 128_000 }],
        },
      ],
    });
    await mediaService(settings, {}, fetchImpl).testCapability(
      'multimodal',
      { provider: 'custom:mine', model: 'glm-5.3-flash' },
      { keyOverride: 'probe-key' },
    );
    expect(requests[0]!.headers.get('authorization')).toBe('Bearer probe-key');
    expect(JSON.stringify(requests[0]!.body)).toContain('data:image/png;base64,');
  });

  it('Anthropic 协议模板实例（DeepSeek）的图片识别模型也能经 pi 模型桥调用', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      const event = (name: string, data: Record<string, unknown>) =>
        `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      const body = [
        event('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-flash',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
        event('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
        event('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '一张红色图片' },
        }),
        event('content_block_stop', { type: 'content_block_stop', index: 0 }),
        event('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 5 },
        }),
        event('message_stop', { type: 'message_stop' }),
      ].join('');
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;
    const settings = makeSettings({
      capabilityModels: {
        embedding: null,
        rerank: null,
        multimodal: { provider: 'deepseek', model: 'deepseek-flash' },
        asr: null,
        tts: null,
      },
      modelProviders: [structuredClone(DEEPSEEK_LIKE_INSTANCE)],
    });
    const result = await mediaService(
      settings,
      { 'provider:deepseek': 'sk-deepseek' },
      fetchImpl,
    ).understandImage({
      images: ['data:image/png;base64,xxx'],
      prompt: '图里是什么',
    });
    expect(result.text).toBe('一张红色图片');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain('api.deepseek.com');
    expect(requests[0]!.url).toContain('/messages');
    const serialized = JSON.stringify(requests[0]!.body);
    expect(serialized).toContain('"type":"image"');
    expect(serialized).toContain('"media_type":"image/png"');
    expect(serialized).toContain('"data":"xxx"');
    expect(serialized).toContain('图里是什么');
  });

  it('图片识别模型桥接：停用实例 / 缺 Key 给出明确错误码', async () => {
    const fetchImpl = (async () => {
      throw new Error('should not request without valid instance or key');
    }) as unknown as typeof fetch;
    const disabled = makeSettings({
      capabilityModels: {
        embedding: null,
        rerank: null,
        multimodal: { provider: 'custom:mine', model: 'deepseek-flash' },
        asr: null,
        tts: null,
      },
      modelProviders: [
        {
          id: 'custom:mine',
          vendor: null,
          name: 'Mine',
          baseUrl: 'https://mine.example/v1',
          enabled: false,
          api: 'openai-completions',
          models: [{ id: 'deepseek-flash', capabilities: ['chat'], contextWindow: 128_000 }],
        },
      ],
    });
    await expect(
      mediaService(disabled, { 'provider:custom:mine': 'sk-mine' }, fetchImpl).understandImage({
        images: ['data:image/png;base64,xxx'],
        prompt: '图里是什么',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    const noKey = makeSettings({
      capabilityModels: {
        embedding: null,
        rerank: null,
        multimodal: { provider: 'custom:mine', model: 'deepseek-flash' },
        asr: null,
        tts: null,
      },
      modelProviders: [
        {
          id: 'custom:mine',
          vendor: null,
          name: 'Mine',
          baseUrl: 'https://mine.example/v1',
          enabled: true,
          api: 'openai-completions',
          models: [{ id: 'deepseek-flash', capabilities: ['chat'], contextWindow: 128_000 }],
        },
      ],
    });
    await expect(
      mediaService(noKey, {}, fetchImpl).understandImage({
        images: ['data:image/png;base64,xxx'],
        prompt: '图里是什么',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED' });
  });
});
