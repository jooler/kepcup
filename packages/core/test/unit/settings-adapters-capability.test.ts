import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_SETTING_IDS,
  getSettingItem,
  settingsSchema,
  type ProviderInfo,
  type SettingItem,
} from '@kepcup/shared';
import { capabilityAdapter } from '../../src/settings/adapters.js';
import type { AdapterDeps } from '../../src/settings/adapters.js';

/**
 * M4.5 P1：`capability.embedding` 写入（厂商向量模型换 provider/model）必须
 * 让已记录的维度失效并通知 memory 服务排队重建；同值重写、其他能力、未变化
 * 时不触发。没有 memory 服务（精简装配）时适配器自己清 dim。
 */

function item(id: string): SettingItem {
  const found = getSettingItem(id);
  if (found === null) throw new Error(`missing catalog item ${id}`);
  return found;
}

interface HarnessOptions {
  /** false = 精简装配（没有 AdapterDeps.embedding）。 */
  withEmbedding?: boolean;
  dim?: number | null;
  current?: { provider: string; model: string } | null;
}

function harness(options: HarnessOptions = {}) {
  let settings = settingsSchema.parse({
    embedding: { source: 'provider', dim: options.dim === undefined ? 1024 : options.dim },
    capabilityModels: {
      embedding:
        options.current === undefined
          ? { provider: 'custom:alpha', model: 'embed-1024' }
          : options.current,
    },
    modelProviders: [
      { id: 'custom:alpha', name: 'Alpha' },
      { id: 'custom:beta', name: 'Beta' },
    ],
  });
  /** modelChanged 被调用时看到的状态（应已是写入后的最新设置）。 */
  const modelChangedCalls: Array<{
    dim: number | null;
    target: { provider: string; model: string } | null;
  }> = [];
  const embedding =
    options.withEmbedding === false
      ? undefined
      : {
          configure: () => undefined,
          modelChanged: () => {
            modelChangedCalls.push({
              dim: settings.embedding.dim,
              target: settings.capabilityModels.embedding,
            });
            // 与 MemoryService.onEmbeddingModelChanged 同一效果：清掉旧维度。
            const config = settings.embedding;
            if (config.dim !== null) {
              settings = settingsSchema.parse({ ...settings, embedding: { ...config, dim: null } });
            }
          },
        };
  const deps: AdapterDeps = {
    settings: {
      get: async () => settings,
      update: async (patch) => {
        settings = settingsSchema.parse({ ...settings, ...patch });
        return settings;
      },
    },
    secrets: { hasValue: async () => false, setValue: async () => undefined },
    providers: { list: async () => [], setKey: async () => undefined },
    bots: { get: async () => null },
    botProfiles: {
      apply: async () => ({ bot: {} as never, changedItemIds: [], settle: async () => undefined }),
    },
    publish: () => undefined,
    ...(embedding !== undefined ? { embedding } : {}),
  };
  const adapter = capabilityAdapter(deps);
  const target = { botId: null, conversationId: null, workdirId: null };
  const write = async (id: string, next: Record<string, string>): Promise<void> => {
    await adapter.write!(item(id), { next, secrets: {} }, target);
  };
  return { write, settings: () => settings, modelChangedCalls };
}

describe('capability.embedding 适配器写入（M4.5 P1）', () => {
  it('换 provider → 通知 memory 并清掉旧维度，modelChanged 看到的是新设置', async () => {
    const rig = harness();
    await rig.write(CAPABILITY_SETTING_IDS.embedding, {
      provider: 'custom:beta',
      model: 'custom:beta/embed-1024',
    });
    expect(rig.settings().capabilityModels.embedding).toEqual({
      provider: 'custom:beta',
      model: 'embed-1024',
    });
    expect(rig.modelChangedCalls).toEqual([
      { dim: 1024, target: { provider: 'custom:beta', model: 'embed-1024' } },
    ]);
    expect(rig.settings().embedding).toMatchObject({ source: 'provider', dim: null });
  });
  it('同一 provider 换 model → 通知 memory 并清掉旧维度', async () => {
    const rig = harness();
    await rig.write(CAPABILITY_SETTING_IDS.embedding, {
      provider: 'custom:alpha',
      model: 'custom:alpha/embed-2048',
    });
    expect(rig.modelChangedCalls).toHaveLength(1);
    expect(rig.modelChangedCalls[0]!.target).toEqual({
      provider: 'custom:alpha',
      model: 'embed-2048',
    });
    expect(rig.settings().embedding.dim).toBeNull();
  });
  it('重写同一 provider/model → 不通知、不清维度', async () => {
    const rig = harness();
    await rig.write(CAPABILITY_SETTING_IDS.embedding, {
      provider: 'custom:alpha',
      model: 'custom:alpha/embed-1024',
    });
    expect(rig.modelChangedCalls).toEqual([]);
    expect(rig.settings().embedding.dim).toBe(1024);
  });
  it('非 embedding 能力变更 → 不通知、不动向量维度', async () => {
    const rig = harness();
    await rig.write(CAPABILITY_SETTING_IDS.rerank, {
      provider: 'custom:beta',
      model: 'custom:beta/rerank-2',
    });
    expect(rig.settings().capabilityModels.rerank).toEqual({
      provider: 'custom:beta',
      model: 'rerank-2',
    });
    expect(rig.modelChangedCalls).toEqual([]);
    expect(rig.settings().embedding.dim).toBe(1024);
  });
  it('缺省 deps.embedding（精简装配）→ 直接清 dim，不碰 source', async () => {
    const rig = harness({ withEmbedding: false });
    await rig.write(CAPABILITY_SETTING_IDS.embedding, {
      provider: 'custom:beta',
      model: 'custom:beta/embed-2048',
    });
    expect(rig.modelChangedCalls).toEqual([]);
    expect(rig.settings().capabilityModels.embedding).toEqual({
      provider: 'custom:beta',
      model: 'embed-2048',
    });
    expect(rig.settings().embedding).toMatchObject({ source: 'provider', dim: null });
  });
  it('dim 已是 null 时换模型 → 仍通知（入队由 memory 负责）', async () => {
    const rig = harness({ dim: null });
    await rig.write(CAPABILITY_SETTING_IDS.embedding, {
      provider: 'custom:beta',
      model: 'custom:beta/embed-2048',
    });
    expect(rig.modelChangedCalls).toHaveLength(1);
    expect(rig.settings().embedding.dim).toBeNull();
  });
});

describe('capability.multimodal（图片识别模型）候选与写入', () => {
  function multimodalHarness() {
    let settings = settingsSchema.parse({
      modelProviders: [
        {
          id: 'deepseek',
          vendor: null,
          name: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com/anthropic',
          enabled: true,
          api: 'anthropic-messages',
          models: [{ id: 'deepseek-flash', capabilities: ['chat'], contextWindow: 128_000 }],
        },
        {
          id: 'custom:plain',
          vendor: null,
          name: 'Plain',
          baseUrl: 'https://plain.example/v1',
          enabled: true,
          models: [{ id: 'plain-model', capabilities: ['chat'], contextWindow: 128_000 }],
        },
        {
          id: 'google',
          vendor: null,
          name: 'Google Gemini',
          baseUrl: undefined,
          enabled: true,
          builtinCatalog: true,
          models: [],
        },
      ],
    });
    const providers = (): ProviderInfo[] => [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        kind: 'custom',
        enabled: true,
        hasKey: true,
        keyPreviews: [],
        models: [
          {
            id: 'deepseek-flash',
            name: 'deepseek-flash',
            contextWindow: 128_000,
            input: ['text', 'image'],
            output: ['text'],
            capabilities: ['chat', 'multimodal'],
            vision: true,
          },
          {
            id: 'deepseek-v4-pro',
            name: 'deepseek-v4-pro',
            contextWindow: 128_000,
            input: ['text'],
            output: ['text'],
            capabilities: ['chat'],
          },
        ],
      },
      {
        id: 'custom:plain',
        name: 'Plain',
        kind: 'custom',
        enabled: true,
        hasKey: true,
        keyPreviews: [],
        models: [
          {
            id: 'plain-model',
            name: 'plain-model',
            contextWindow: 128_000,
            input: ['text'],
            output: ['text'],
            capabilities: ['chat'],
          },
        ],
      },
      {
        id: 'google',
        name: 'Google Gemini',
        kind: 'builtin',
        enabled: true,
        hasKey: true,
        keyPreviews: [],
        models: [
          {
            id: 'gemini-vision',
            name: 'gemini-vision',
            contextWindow: 128_000,
            input: ['text', 'image'],
            output: ['text'],
            capabilities: ['chat', 'multimodal'],
            vision: true,
          },
        ],
      },
      // 未添加为实例的 pi 内置供应商：不进候选。
      {
        id: 'openai',
        name: 'OpenAI',
        kind: 'builtin',
        enabled: true,
        hasKey: true,
        keyPreviews: [],
        models: [
          {
            id: 'gpt-vision',
            name: 'gpt-vision',
            contextWindow: 128_000,
            input: ['text', 'image'],
            output: ['text'],
            capabilities: ['chat', 'multimodal'],
            vision: true,
          },
        ],
      },
      // 未建实例的厂商占位（百炼）：保留多模态预置 id。
      {
        id: 'dashscope',
        name: '阿里云百炼',
        kind: 'vendor',
        vendor: 'dashscope',
        enabled: true,
        hasKey: false,
        keyPreviews: [],
        models: [],
      },
    ];
    const deps: AdapterDeps = {
      settings: {
        get: async () => settings,
        update: async (patch) => {
          settings = settingsSchema.parse({ ...settings, ...patch });
          return settings;
        },
      },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => providers(), setKey: async () => undefined },
      bots: { get: async () => null },
      botProfiles: {
        apply: async () => ({
          bot: {} as never,
          changedItemIds: [],
          settle: async () => undefined,
        }),
      },
      publish: () => undefined,
    };
    return { adapter: capabilityAdapter(deps), settings: () => settings };
  }

  it('模型候选包含已添加供应商里支持图片输入的对话模型与内置目录视觉模型，不含纯文本模型', async () => {
    const rig = multimodalHarness();
    const target = item(CAPABILITY_SETTING_IDS.multimodal);
    const fieldOf = (name: string) => target.fields.find((field) => field.name === name)!;
    const values = (await rig.adapter.options!(fieldOf('model'), target)).map((o) => o.value);
    expect(values).toContain('deepseek/deepseek-flash');
    expect(values).not.toContain('deepseek/deepseek-v4-pro');
    expect(values).toContain('google/gemini-vision');
    expect(values).toContain('dashscope/qwen3-vl-plus');
    expect(values.some((value) => value.startsWith('openai/'))).toBe(false);
    expect(values.some((value) => value.startsWith('custom:plain/'))).toBe(false);
    const providerValues = (await rig.adapter.options!(fieldOf('provider'), target)).map(
      (o) => o.value,
    );
    expect(providerValues).toEqual(['deepseek', 'google', 'dashscope']);
  });

  it('normalize 缺省模型 → 取首个图片识别模型；写入保存 capabilityModels.multimodal', async () => {
    const rig = multimodalHarness();
    const target = item(CAPABILITY_SETTING_IDS.multimodal);
    const normalized = await rig.adapter.normalize!(target, { provider: 'deepseek' });
    expect(normalized).toMatchObject({
      ok: true,
      values: { provider: 'deepseek', model: 'deepseek/deepseek-flash' },
    });
    if (!normalized.ok) throw new Error('normalize failed');
    await rig.adapter.write!(
      target,
      { next: normalized.values, secrets: {} },
      {
        botId: null,
        conversationId: null,
        workdirId: null,
      },
    );
    expect(rig.settings().capabilityModels.multimodal).toEqual({
      provider: 'deepseek',
      model: 'deepseek-flash',
    });
  });

  it('已有配置不在新候选中时，normalize 保留当前模型而不是静默改写', async () => {
    const rig = multimodalHarness();
    const target = item(CAPABILITY_SETTING_IDS.multimodal);
    const targetRef = { botId: null, conversationId: null, workdirId: null };
    await rig.adapter.write!(
      target,
      { next: { provider: 'deepseek', model: 'deepseek/old-vision-model' }, secrets: {} },
      targetRef,
    );
    const normalized = await rig.adapter.normalize!(target, { provider: 'deepseek' });
    expect(normalized).toMatchObject({
      ok: true,
      values: { provider: 'deepseek', model: 'deepseek/old-vision-model' },
    });
  });
});

describe('capability.decision（决策模型）候选与校验', () => {
  function decisionHarness() {
    let settings = settingsSchema.parse({
      modelProviders: [
        {
          id: 'custom:dec',
          vendor: null,
          name: 'Decision',
          baseUrl: 'https://dec.example/v1',
          enabled: true,
          models: [
            { id: 'dec-1', capabilities: ['decision'], contextWindow: 128_000 },
            { id: 'chat-1', capabilities: ['chat'], contextWindow: 128_000 },
          ],
        },
        {
          id: 'custom:chat',
          vendor: null,
          name: 'Chat',
          baseUrl: 'https://chat.example/v1',
          enabled: true,
          models: [{ id: 'chat-only', capabilities: ['chat'], contextWindow: 128_000 }],
        },
      ],
    });
    const providers = (): ProviderInfo[] => [
      {
        id: 'custom:dec',
        name: 'Decision',
        kind: 'custom',
        enabled: true,
        hasKey: true,
        keyPreviews: [],
        models: [
          {
            id: 'dec-1',
            name: 'dec-1',
            contextWindow: 128_000,
            input: ['text', 'image'],
            output: ['decision'],
            capabilities: ['decision'],
          },
          {
            id: 'chat-1',
            name: 'chat-1',
            contextWindow: 128_000,
            input: ['text'],
            output: ['text'],
            capabilities: ['chat'],
          },
        ],
      },
      {
        id: 'custom:chat',
        name: 'Chat',
        kind: 'custom',
        enabled: true,
        hasKey: true,
        keyPreviews: [],
        models: [
          {
            id: 'chat-only',
            name: 'chat-only',
            contextWindow: 128_000,
            input: ['text'],
            output: ['text'],
            capabilities: ['chat'],
          },
        ],
      },
    ];
    const deps: AdapterDeps = {
      settings: {
        get: async () => settings,
        update: async (patch) => {
          settings = settingsSchema.parse({ ...settings, ...patch });
          return settings;
        },
      },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => providers(), setKey: async () => undefined },
      bots: { get: async () => null },
      botProfiles: {
        apply: async () => ({
          bot: {} as never,
          changedItemIds: [],
          settle: async () => undefined,
        }),
      },
      publish: () => undefined,
    };
    return { adapter: capabilityAdapter(deps), settings: () => settings };
  }

  it('候选只包含声明了 decision 能力的模型与实例', async () => {
    const rig = decisionHarness();
    const target = item(CAPABILITY_SETTING_IDS.decision);
    const fieldOf = (name: string) => target.fields.find((field) => field.name === name)!;
    expect((await rig.adapter.options!(fieldOf('provider'), target)).map((o) => o.value)).toEqual([
      'custom:dec',
    ]);
    expect((await rig.adapter.options!(fieldOf('model'), target)).map((o) => o.value)).toEqual([
      'custom:dec/dec-1',
    ]);
  });

  it('决策模型勾了图片输入（output=decision）仍不进图片识别候选', async () => {
    const rig = decisionHarness();
    const multimodal = item(CAPABILITY_SETTING_IDS.multimodal);
    const fieldOf = (name: string) => multimodal.fields.find((field) => field.name === name)!;
    const values = (await rig.adapter.options!(fieldOf('model'), multimodal)).map((o) => o.value);
    expect(values).not.toContain('custom:dec/dec-1');
    const decision = item(CAPABILITY_SETTING_IDS.decision);
    const decisionValues = (
      await rig.adapter.options!(
        decision.fields.find((field) => field.name === 'model')!,
        decision,
      )
    ).map((o) => o.value);
    expect(decisionValues).toContain('custom:dec/dec-1');
  });

  it('normalize 拒绝未声明 decision 的模型，缺省模型取首个候选', async () => {
    const rig = decisionHarness();
    const target = item(CAPABILITY_SETTING_IDS.decision);
    const rejected = await rig.adapter.normalize!(target, {
      provider: 'custom:dec',
      model: 'custom:dec/chat-1',
    });
    expect(rejected).toMatchObject({ ok: false });
    if (!rejected.ok) expect(rejected.message).toContain('未声明「决策模型」能力');
    const normalized = await rig.adapter.normalize!(target, { provider: 'custom:dec' });
    expect(normalized).toMatchObject({
      ok: true,
      values: { provider: 'custom:dec', model: 'custom:dec/dec-1' },
    });
  });

  it('write 校验决策能力并保存 capabilityModels.decision', async () => {
    const rig = decisionHarness();
    const target = item(CAPABILITY_SETTING_IDS.decision);
    const targetRef = { botId: null, conversationId: null, workdirId: null };
    await expect(
      rig.adapter.write!(
        target,
        { next: { provider: 'custom:dec', model: 'custom:dec/chat-1' }, secrets: {} },
        targetRef,
      ),
    ).rejects.toThrow(/未声明「决策模型」能力/);
    await rig.adapter.write!(
      target,
      { next: { provider: 'custom:dec', model: 'custom:dec/dec-1' }, secrets: {} },
      targetRef,
    );
    expect(rig.settings().capabilityModels.decision).toEqual({
      provider: 'custom:dec',
      model: 'dec-1',
    });
  });
});

describe('能力槽位写入合并已有模型（保留字段 / 拒绝混合输出）', () => {
  function mergeHarness(models: Array<Record<string, unknown>>) {
    let settings = settingsSchema.parse({
      modelProviders: [
        {
          id: 'dashscope',
          vendor: 'dashscope',
          name: '阿里云百炼',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          enabled: true,
          api: 'openai-completions',
          models,
        },
      ],
    });
    const providers = (): ProviderInfo[] => [
      {
        id: 'dashscope',
        name: '阿里云百炼',
        kind: 'vendor',
        vendor: 'dashscope',
        enabled: true,
        hasKey: true,
        keyPreviews: [],
        models: settings.modelProviders[0]!.models.map((m) => ({
          id: m.id,
          name: m.name ?? m.id,
          contextWindow: m.contextWindow,
          input: [...m.input],
          output: [...m.output],
          capabilities: [],
          ...(m.decisionApi !== undefined ? { decisionApi: m.decisionApi } : {}),
        })),
      },
    ];
    const deps: AdapterDeps = {
      settings: {
        get: async () => settings,
        update: async (patch) => {
          settings = settingsSchema.parse({ ...settings, ...patch });
          return settings;
        },
      },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => providers(), setKey: async () => undefined },
      bots: { get: async () => null },
      botProfiles: {
        apply: async () => ({
          bot: {} as never,
          changedItemIds: [],
          settle: async () => undefined,
        }),
      },
      publish: () => undefined,
    };
    return { adapter: capabilityAdapter(deps), settings: () => settings };
  }

  const targetRef = { botId: null, conversationId: null, workdirId: null };

  it('合并已有模型保留展示名 / 上下文窗口；决策合并保留 decisionApi', async () => {
    const rig = mergeHarness([
      {
        id: 'qwen-plus',
        name: '我的 Qwen',
        contextWindow: 64_000,
        input: ['text'],
        output: ['text'],
      },
      {
        id: 'decision-model',
        name: '我的决策',
        contextWindow: 64_000,
        input: ['text'],
        output: ['text'],
        decisionApi: 'custom-decision',
      },
    ]);
    await rig.adapter.write!(
      item(CAPABILITY_SETTING_IDS.embedding),
      { next: { provider: 'dashscope', model: 'dashscope/qwen-plus' }, secrets: {} },
      targetRef,
    );
    const afterEmbedding = rig
      .settings()
      .modelProviders[0]!.models.find((m) => m.id === 'qwen-plus')!;
    expect(afterEmbedding).toMatchObject({
      id: 'qwen-plus',
      name: '我的 Qwen',
      contextWindow: 64_000,
      input: ['text'],
    });
    expect(afterEmbedding.output).toEqual(['text', 'vector']);

    await rig.adapter.write!(
      item(CAPABILITY_SETTING_IDS.decision),
      { next: { provider: 'dashscope', model: 'dashscope/decision-model' }, secrets: {} },
      targetRef,
    );
    const afterDecision = rig
      .settings()
      .modelProviders[0]!.models.find((m) => m.id === 'decision-model')!;
    expect(afterDecision).toMatchObject({
      id: 'decision-model',
      name: '我的决策',
      contextWindow: 64_000,
      input: ['text'],
      output: ['decision'],
      decisionApi: 'custom-decision',
    });
  });

  it('已有决策模型不能并入非决策能力：明确拒绝，不写出混合 output', async () => {
    const rig = mergeHarness([
      {
        id: 'decision-model',
        input: ['text'],
        output: ['decision'],
        decisionApi: 'typesafe-system-one',
      },
    ]);
    await expect(
      rig.adapter.write!(
        item(CAPABILITY_SETTING_IDS.embedding),
        { next: { provider: 'dashscope', model: 'dashscope/decision-model' }, secrets: {} },
        targetRef,
      ),
    ).rejects.toThrow(/决策模型/);
    expect(rig.settings().modelProviders[0]!.models[0]).toMatchObject({
      output: ['decision'],
      decisionApi: 'typesafe-system-one',
    });
    expect(rig.settings().capabilityModels.embedding).toBeNull();
  });
});
