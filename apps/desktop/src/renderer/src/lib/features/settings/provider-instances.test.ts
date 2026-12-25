import { describe, expect, it } from 'vitest';
import type { ProviderInfo, ProviderInstance } from '@kepcup/shared';
import {
  capabilityModelChoices,
  capabilityProviderCandidates,
  supportsImageRecognition,
} from './provider-instances';

/**
 * 图片识别模型（能力槽位 `multimodal`）候选：不再只限内置厂商与声明 multimodal
 * 的模型；用户已添加的任意供应商里，支持图片输入的对话模型（deepseek-flash、
 * glm-5.3-flash 等）同样可作为图片识别模型，且支持 pi 内置目录实例。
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
  capabilities: ['chat'],
  ...extra,
});

describe('supportsImageRecognition', () => {
  it('接受 multimodal 能力、image 输入声明与 vision 标记', () => {
    expect(supportsImageRecognition(model('m', { capabilities: ['multimodal'] }))).toBe(true);
    expect(supportsImageRecognition(model('m', { input: ['text', 'image'] }))).toBe(true);
    expect(supportsImageRecognition(model('m', { vision: true }))).toBe(true);
    expect(supportsImageRecognition(model('m', { input: ['text'] }))).toBe(false);
  });
});

describe('capabilityModelChoices（图片识别）', () => {
  it('包含声明支持图片输入的对话模型（deepseek-flash / glm-5.3-flash）', () => {
    const infoByProvider = info('zai-standard-api', [
      model('GLM-5.3'),
      model('GLM-5.3-Flash', { vision: true }),
      model('deepseek-flash', { input: ['text', 'image'] }),
    ]);
    const choices = capabilityModelChoices(
      instance({ id: 'zai-standard-api' }),
      'multimodal',
      infoByProvider,
    );
    expect(choices).toEqual(['GLM-5.3-Flash', 'deepseek-flash']);
  });

  it('自定义供应商的多模态模型与厂商预置 id 一并保留，且去重', () => {
    const vendorInstance = instance({ id: 'dashscope', vendor: 'dashscope' });
    const choices = capabilityModelChoices(
      vendorInstance,
      'multimodal',
      info('dashscope', [
        model('qwen3-vl-plus', { capabilities: ['multimodal'] }),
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
      info('google', [model('gemini-4-argon', { vision: true }), model('text-only')], {
        kind: 'builtin',
      }),
    );
    expect(choices).toEqual(['gemini-4-argon']);
  });

  it('info 缺省时退回实例登记模型（input 声明的模型可识别）', () => {
    const custom = instance({
      id: 'custom:mine',
      models: [
        {
          id: 'qwen3-vl',
          capabilities: ['chat'],
          contextWindow: 128_000,
          input: ['text', 'image'],
        },
        { id: 'plain', capabilities: ['chat'], contextWindow: 128_000 },
      ],
    });
    expect(capabilityModelChoices(custom, 'multimodal')).toEqual(['qwen3-vl']);
  });
});

describe('capabilityProviderCandidates（图片识别）', () => {
  it('任意已添加供应商只要有图片识别模型就进入候选，不只是内置厂商', () => {
    const instances = [
      instance({ id: 'deepseek', api: 'anthropic-messages' }),
      instance({ id: 'custom:text-only', api: 'anthropic-messages' }),
      instance({ id: 'dashscope', vendor: 'dashscope' }),
      instance({ id: 'disabled-vision', enabled: false }),
    ];
    const infos = [
      info('deepseek', [model('deepseek-flash', { vision: true }), model('deepseek-v4-pro')]),
      info('custom:text-only', [model('plain')]),
      info('dashscope', [], { kind: 'vendor', vendor: 'dashscope' }),
      info('disabled-vision', [model('vision', { vision: true })]),
    ];
    const candidates = capabilityProviderCandidates(instances, 'multimodal', new Map(), infos);
    expect(candidates.map((entry) => entry.id).sort()).toEqual(['dashscope', 'deepseek']);
  });

  it('自定义供应商没有图片识别模型时不进入图片识别候选', () => {
    const instances = [instance({ id: 'custom:mine' })];
    const infos = [info('custom:mine', [model('m1', { capabilities: ['chat', 'embedding'] })])];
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
        model('embed', { capabilities: ['embedding'] }),
        model('vision', { vision: true }),
      ]),
      info('custom:claude', [model('embed2', { capabilities: ['embedding'] })]),
      info('catalog', [model('vision2', { vision: true })]),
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
      info('a', [model('va', { vision: true })]),
      info('b', [model('vb', { vision: true })]),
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
        { id: 'dec-1', capabilities: ['decision'], contextWindow: 128_000 },
        { id: 'chat-1', capabilities: ['chat'], contextWindow: 128_000 },
      ],
    }),
    instance({
      id: 'custom:chat',
      models: [{ id: 'chat-only', capabilities: ['chat'], contextWindow: 128_000 }],
    }),
    instance({ id: 'custom:empty' }),
  ];
  const infos = [
    info('custom:dec', [model('dec-1', { capabilities: ['decision'] }), model('chat-1')]),
    info('custom:chat', [model('chat-only')]),
    info('custom:empty', []),
  ];

  it('模型候选只包含声明 decision 的模型，不混入对话模型', () => {
    expect(capabilityModelChoices(instances[0]!, 'decision', infos[0]!)).toEqual(['dec-1']);
  });

  it('供应商候选只包含存在 decision 模型的启用实例', () => {
    expect(
      capabilityProviderCandidates(instances, 'decision', new Map(), infos).map(
        (entry) => entry.id,
      ),
    ).toEqual(['custom:dec']);
  });
});
