import { describe, expect, it } from 'vitest';
import type { ProviderInfo, ProviderInstance } from '@kepcup/shared';
import {
  capabilityModelChoices,
  capabilityProviderCandidates,
  isValidDashscopeWorkspaceId,
  mergeVendorChatModels,
  modelCapabilityBadges,
  supportsImageRecognition,
  vendorChatModelIds,
} from './provider-instances';

/**
 * 能力槽位候选（两区化）：所有槽位按 shared `matchesCapabilitySlot` 的
 * 「输入条件 ∧ 输出条件」筛选——图片识别 = input∋image ∧ output∋text（决策
 * 模型即使勾了图片输入也被排除）；决策 = output∋decision；向量 = output∋vector。
 */

function instance(overrides: Partial<ProviderInstance> & { id: string }): ProviderInstance {
  return {
    vendor: null,
    name: overrides.id,
    baseUrl: 'https://example.test/v1',
    enabled: true,
    api: 'openai-completions',
    builtinCatalog: false,
    models: [],
    ...overrides,
  };
}

function info(
  id: string,
  models: ProviderInfo['models'],
  overrides: Partial<ProviderInfo> = {},
): ProviderInfo {
  return {
    id,
    name: id,
    kind: 'custom',
    enabled: true,
    models,
    hasKey: true,
    keyPreviews: [],
    ...overrides,
  };
}

const model = (
  id: string,
  extra: Partial<ProviderInfo['models'][number]> = {},
): ProviderInfo['models'][number] => ({
  id,
  name: id,
  contextWindow: 128_000,
  input: ['text'],
  output: ['text'],
  capabilities: ['chat'],
  ...extra,
});

describe('supportsImageRecognition', () => {
  it('输入含 image 且输出含 text 才算；只有 vision 标记不再旁路', () => {
    expect(supportsImageRecognition(model('vl', { input: ['text', 'image'], vision: true }))).toBe(
      true,
    );
    expect(supportsImageRecognition(model('vl2', { input: ['text', 'image'] }))).toBe(true);
    expect(supportsImageRecognition(model('plain', { input: ['text'] }))).toBe(false);
    expect(supportsImageRecognition(model('flag', { input: ['text'], vision: true }))).toBe(false);
  });

  it('决策模型即使勾了图片输入也不算图片识别模型', () => {
    expect(
      supportsImageRecognition(
        model('dec', {
          input: ['text', 'image'],
          output: ['decision'],
          capabilities: ['decision'],
        }),
      ),
    ).toBe(false);
  });

  it('旧 capabilities 形状按 shared 迁移兜底', () => {
    const legacy = { id: 'legacy', capabilities: ['multimodal'] } as never;
    expect(supportsImageRecognition(legacy)).toBe(true);
    expect(supportsImageRecognition({ id: 'plain', capabilities: ['chat'] } as never)).toBe(false);
  });
});

describe('capabilityModelChoices（图片识别）', () => {
  it('包含声明支持图片输入的对话模型（deepseek-flash / glm-5.3-flash）', () => {
    const infoByProvider = info('zai-standard-api', [
      model('GLM-5.3'),
      model('GLM-5.3-Flash', { input: ['text', 'image'], vision: true }),
      model('deepseek-flash', { input: ['text', 'image'] }),
    ]);
    const choices = capabilityModelChoices(
      instance({ id: 'zai-standard-api' }),
      'multimodal',
      infoByProvider,
    );
    expect(choices).toEqual(['GLM-5.3-Flash', 'deepseek-flash']);
  });

  it('决策模型（输出 decision）带图片输入也不进图片识别候选', () => {
    const infoByProvider = info('custom:dec', [
      model('dec-vision', {
        input: ['text', 'image'],
        output: ['decision'],
        capabilities: ['decision'],
      }),
      model('chat-vision', { input: ['text', 'image'] }),
    ]);
    const choices = capabilityModelChoices(
      instance({ id: 'custom:dec' }),
      'multimodal',
      infoByProvider,
    );
    expect(choices).toEqual(['chat-vision']);
  });

  it('自定义供应商的多模态模型与厂商预置 id 一并保留，且去重', () => {
    const vendorInstance = instance({ id: 'dashscope', vendor: 'dashscope' });
    const choices = capabilityModelChoices(
      vendorInstance,
      'multimodal',
      info('dashscope', [
        model('qwen3-vl-plus', {
          input: ['text', 'image'],
          capabilities: ['chat', 'multimodal'],
        }),
        model('qwen-plus'),
      ]),
    );
    expect(choices).toContain('qwen3-vl-plus');
    expect(choices).toContain('qwen-vl-plus');
    expect(choices).not.toContain('qwen-plus');
    expect(new Set(choices).size).toBe(choices.length);
  });

  it('builtinCatalog 实例的模型清单取自 ProviderInfo（实例自身 models 为空）', () => {
    const catalogInstance = instance({
      id: 'google',
      vendor: null,
      builtinCatalog: true,
      api: 'openai-completions',
    });
    const choices = capabilityModelChoices(
      catalogInstance,
      'multimodal',
      info(
        'google',
        [model('gemini-4-argon', { input: ['text', 'image'], vision: true }), model('text-only')],
        { kind: 'builtin' },
      ),
    );
    expect(choices).toEqual(['gemini-4-argon']);
  });

  it('info 缺省时退回实例登记模型（两区声明判定）', () => {
    const custom = instance({
      id: 'custom:mine',
      models: [
        { id: 'qwen3-vl', input: ['text', 'image'], output: ['text'], contextWindow: 128_000 },
        { id: 'plain', input: ['text'], output: ['text'], contextWindow: 128_000 },
      ],
    });
    expect(capabilityModelChoices(custom, 'multimodal')).toEqual(['qwen3-vl']);
  });

  it('其它槽位也按输入 ∧ 输出谓词筛选（向量 / 重排 / 语音识别 / 语音合成）', () => {
    const models = [
      model('emb', { input: ['text'], output: ['vector'] }),
      model('emb-vision', { input: ['text', 'image'], output: ['vector'] }),
      model('rr', { input: ['text'], output: ['rerank'] }),
      model('asr', {
        input: ['audio'],
        output: ['text'],
        capabilities: ['asr'],
      }),
      model('tts', {
        input: ['text'],
        output: ['audio'],
        capabilities: ['tts'],
      }),
      model('chat', { input: ['text'], output: ['text'] }),
    ];
    const custom = instance({ id: 'custom:io', models });
    expect(capabilityModelChoices(custom, 'embedding')).toEqual(['emb', 'emb-vision']);
    expect(capabilityModelChoices(custom, 'rerank')).toEqual(['rr']);
    expect(capabilityModelChoices(custom, 'asr')).toEqual(['asr']);
    expect(capabilityModelChoices(custom, 'tts')).toEqual(['tts']);
  });
});

describe('capabilityProviderCandidates（图片识别）', () => {
  it('任意已添加供应商只要有图片识别模型就进入候选，不只是内置厂商', () => {
    const instances = [
      instance({ id: 'deepseek', api: 'anthropic-messages' }),
      instance({ id: 'custom:text-only', api: 'anthropic-messages' }),
      instance({ id: 'dashscope', vendor: 'dashscope' }),
      instance({ id: 'disabled-vision', enabled: false }),
      instance({ id: 'custom:dec', api: 'openai-completions' }),
    ];
    const infos = [
      info('deepseek', [
        model('deepseek-flash', { input: ['text', 'image'], vision: true }),
        model('deepseek-v4-pro'),
      ]),
      info('custom:text-only', [model('plain')]),
      info('dashscope', [], { kind: 'vendor', vendor: 'dashscope' }),
      info('disabled-vision', [model('vision', { vision: true })]),
      info('custom:dec', [
        model('dec-vision', {
          input: ['text', 'image'],
          output: ['decision'],
          capabilities: ['decision'],
        }),
      ]),
    ];
    const candidates = capabilityProviderCandidates(instances, 'multimodal', new Map(), infos);
    expect(candidates.map((entry) => entry.id).sort()).toEqual(['dashscope', 'deepseek']);
  });

  it('自定义供应商没有图片识别模型时不进入图片识别候选', () => {
    const instances = [instance({ id: 'custom:mine' })];
    const infos = [info('custom:mine', [model('m1', { output: ['text', 'vector'] })])];
    expect(capabilityProviderCandidates(instances, 'multimodal', new Map(), infos)).toEqual([]);
  });

  it('其他能力槽位的候选口径保持不变（自定义实例仍只开放向量 / 语音）', () => {
    const instances = [
      instance({ id: 'custom:mine', api: 'openai-completions' }),
      instance({ id: 'custom:claude', api: 'anthropic-messages' }),
      instance({ id: 'catalog', builtinCatalog: true }),
    ];
    const infos = [
      info('custom:mine', [
        model('embed', { output: ['vector'] }),
        model('vision', { input: ['text', 'image'], vision: true }),
      ]),
      info('custom:claude', [model('embed2', { output: ['vector'] })]),
      info('catalog', [model('vision2', { input: ['text', 'image'], vision: true })]),
    ];
    expect(
      capabilityProviderCandidates(instances, 'embedding', new Map(), infos).map((p) => p.id),
    ).toEqual(['custom:mine']);
    expect(
      capabilityProviderCandidates(instances, 'rerank', new Map(), infos).map((p) => p.id),
    ).toEqual([]);
  });

  it('已配 Key 的实例排在前面', () => {
    const instances = [instance({ id: 'a' }), instance({ id: 'b' })];
    const infos = [
      info('a', [model('va', { input: ['text', 'image'], vision: true })]),
      info('b', [model('vb', { input: ['text', 'image'], vision: true })]),
    ];
    const candidates = capabilityProviderCandidates(
      instances,
      'multimodal',
      new Map([['b', true]]),
      infos,
    );
    expect(candidates.map((entry) => entry.id)).toEqual(['b', 'a']);
  });
});

describe('决策模型（decision）候选', () => {
  const instances = [
    instance({
      id: 'custom:dec',
      models: [
        { id: 'dec-1', input: ['text'], output: ['decision'], contextWindow: 128_000 },
        { id: 'chat-1', input: ['text'], output: ['text'], contextWindow: 128_000 },
      ],
    }),
    instance({
      id: 'custom:chat',
      models: [{ id: 'chat-only', input: ['text'], output: ['text'], contextWindow: 128_000 }],
    }),
    instance({ id: 'custom:empty' }),
  ];
  const infos = [
    info('custom:dec', [
      model('dec-1', { output: ['decision'], capabilities: ['decision'] }),
      model('chat-1'),
    ]),
    info('custom:chat', [model('chat-only')]),
    info('custom:empty', []),
  ];

  it('模型候选只包含输出含 decision 的模型，不混入对话模型', () => {
    expect(capabilityModelChoices(instances[0]!, 'decision', infos[0]!)).toEqual(['dec-1']);
  });

  it('供应商候选只包含存在 decision 模型的启用实例', () => {
    expect(
      capabilityProviderCandidates(instances, 'decision', new Map(), infos).map(
        (entry) => entry.id,
      ),
    ).toEqual(['custom:dec']);
  });

  it('决策模型带图片输入仍在决策候选里（只由输出决定）', () => {
    const decInstance = instance({
      id: 'custom:dec-vision',
      models: [
        {
          id: 'dec-v',
          input: ['text', 'image'],
          output: ['decision'],
          contextWindow: 128_000,
        },
      ],
    });
    expect(capabilityModelChoices(decInstance, 'decision')).toEqual(['dec-v']);
    expect(capabilityModelChoices(decInstance, 'multimodal')).toEqual([]);
  });
});

describe('模型能力 badge（由两区声明派生）', () => {
  it('chat 不显示；多模态 / 决策 / 向量等按谓词派生', () => {
    expect(modelCapabilityBadges(model('chat'))).toEqual([]);
    expect(modelCapabilityBadges(model('vl', { input: ['text', 'image'] }))).toEqual([
      'multimodal',
    ]);
    expect(
      modelCapabilityBadges(model('dec', { input: ['text', 'image'], output: ['decision'] })),
    ).toEqual(['decision']);
    expect(modelCapabilityBadges(model('emb', { output: ['vector'] }))).toEqual(['embedding']);
  });

  it('历史异常混合输出（decision + 其它）按决策优先归一，不再派生 chat / multimodal', () => {
    expect(
      modelCapabilityBadges({ input: ['text', 'image'], output: ['decision', 'text'] }),
    ).toEqual(['decision']);
    expect(
      supportsImageRecognition({
        id: 'mix',
        input: ['text', 'image'],
        output: ['text', 'decision'],
      }),
    ).toBe(false);
  });
});

describe('供应商表单的对话模型合并（两区化后不冲掉已编辑的 input/output）', () => {
  it('既有对话模型整条保留，新 id 落 text/text，专有模型不动', () => {
    const existing = instance({
      id: 'dashscope',
      vendor: 'dashscope',
      models: [
        {
          id: 'qwen-vl',
          name: 'Qwen VL',
          contextWindow: 262_144,
          input: ['text', 'image'],
          output: ['text'],
        },
        { id: 'qwen-plus', contextWindow: 128_000, input: ['text'], output: ['text'] },
        { id: 'decision-model', contextWindow: 128_000, input: ['text'], output: ['decision'] },
        { id: 'text-embedding-v4', contextWindow: 8_000, input: ['text'], output: ['vector'] },
      ],
    });
    const merged = mergeVendorChatModels(existing, ['qwen-vl', 'qwen-max']);
    expect(merged.map((m) => m.id)).toEqual([
      'decision-model',
      'text-embedding-v4',
      'qwen-vl',
      'qwen-max',
    ]);
    expect(merged.find((m) => m.id === 'qwen-vl')).toEqual(existing.models[0]);
    expect(merged.find((m) => m.id === 'qwen-max')).toEqual({
      id: 'qwen-max',
      contextWindow: 128_000,
      input: ['text'],
      output: ['text'],
    });
    // 从对话清单移除的旧对话模型（qwen-plus）不再保留
    expect(merged.some((m) => m.id === 'qwen-plus')).toBe(false);
  });

  it('从清单移除的对话模型不再保留；重复 / 空白 id 去重', () => {
    const existing = instance({
      id: 'dashscope',
      vendor: 'dashscope',
      models: [
        { id: 'qwen-plus', contextWindow: 128_000, input: ['text'], output: ['text'] },
        { id: 'decision-model', contextWindow: 128_000, input: ['text'], output: ['decision'] },
      ],
    });
    const merged = mergeVendorChatModels(existing, [' qwen-max ', 'qwen-max', '']);
    expect(merged.map((m) => m.id)).toEqual(['decision-model', 'qwen-max']);
  });

  it('已登记的对话模型 id 清单只取两区谓词判定的对话模型', () => {
    const existing = instance({
      id: 'dashscope',
      vendor: 'dashscope',
      models: [
        { id: 'qwen-vl', input: ['text', 'image'], output: ['text'], contextWindow: 128_000 },
        { id: 'decision-model', input: ['text'], output: ['decision'], contextWindow: 128_000 },
        { id: 'embed', input: ['text'], output: ['vector'], contextWindow: 128_000 },
      ],
    });
    expect(vendorChatModelIds(existing)).toEqual(['qwen-vl']);
    expect(vendorChatModelIds(null)).toEqual([]);
  });
});

describe('isValidDashscopeWorkspaceId（业务空间 ID 输入校验）', () => {
  it('接受合法 DNS 标签，拒绝大写 / 下划线 / 点 / 首尾连字符 / 超长 / 空串', () => {
    expect(isValidDashscopeWorkspaceId('llm-abc123')).toBe(true);
    expect(isValidDashscopeWorkspaceId('ws')).toBe(true);
    for (const bad of [
      '',
      'WS-demo',
      'ws_demo',
      'ws.demo',
      '-ws',
      'ws-',
      'a'.repeat(64),
      '工作空间',
    ]) {
      expect(isValidDashscopeWorkspaceId(bad), bad).toBe(false);
    }
  });
});
