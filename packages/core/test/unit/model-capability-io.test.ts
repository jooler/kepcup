import { describe, expect, it } from 'vitest';
import {
  chatModelOptions,
  PROVIDER_TEMPLATES,
  settingsSchema,
  templatePresetInputs,
} from '@kepcup/shared';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import { buildModelRegistry, piModelInput, providerInfoList } from '../../src/agent/models.js';
import { catalogModelSupportsImage } from '../../src/agent/model-vision-catalog.js';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as CoreLogger;

const noSecrets = {
  names: async () => [],
  hasValue: async () => false,
  getValue: async () => null,
  getSecret: async () => null,
  setSecret: async () => undefined,
  deleteSecret: async () => undefined,
  modelSessionKey: () => Buffer.alloc(32),
  registerRedactValue: () => {},
  redact: (text: string) => text,
  readKeyPool: async () => [],
} as unknown as SecretsService;

function settingsWith(models: Array<Record<string, unknown>>, builtinCatalog = false) {
  return settingsSchema.parse({
    modelProviders: [
      {
        id: 'custom:io',
        vendor: null,
        name: 'IO',
        baseUrl: 'https://io.example/v1',
        enabled: true,
        builtinCatalog,
        models,
      },
    ],
  });
}

describe('输入 / 输出两区化：能力派生与候选过滤', () => {
  it('决策模型（含图片输入）只派生 decision，不进图片理解候选也不标 vision', async () => {
    const settings = settingsWith([
      { id: 'm-dec', input: ['text', 'image'], output: ['decision'] },
      { id: 'm-vision', input: ['text', 'image'], output: ['text'] },
    ]);
    const models = buildModelRegistry({ settings, secrets: noSecrets, logger: silentLogger });
    const infos = await providerInfoList(models, settings, noSecrets);
    const info = infos.find((entry) => entry.id === 'custom:io');
    const decision = info?.models.find((model) => model.id === 'm-dec');
    expect(decision).toMatchObject({
      input: ['text', 'image'],
      output: ['decision'],
      capabilities: ['decision'],
    });
    expect(decision?.vision).toBeUndefined();
    const vision = info?.models.find((model) => model.id === 'm-vision');
    expect(vision).toMatchObject({
      input: ['text', 'image'],
      output: ['text'],
      capabilities: ['chat', 'multimodal'],
      vision: true,
    });
  });

  it('显式 input 只含 text 的视觉模型 id（如 gpt-4o）不再被 pi 目录回填为 vision / 图片识别候选', async () => {
    const settings = settingsWith([
      { id: 'gpt-4o', input: ['text'], output: ['text'] },
      { id: 'gpt-4o-vision', input: ['text', 'image'], output: ['text'] },
    ]);
    const models = buildModelRegistry({ settings, secrets: noSecrets, logger: silentLogger });
    const infos = await providerInfoList(models, settings, noSecrets);
    const info = infos.find((entry) => entry.id === 'custom:io');
    expect(info?.models.find((model) => model.id === 'gpt-4o')?.vision).toBeUndefined();
    expect(info?.models.find((model) => model.id === 'gpt-4o')?.capabilities).toEqual(['chat']);
    expect(info?.models.find((model) => model.id === 'gpt-4o-vision')?.vision).toBe(true);
  });

  it('多模态向量、ASR、TTS 不进对话模型下拉；图片理解只认输入 image ∧ 输出 text', async () => {
    const settings = settingsWith([
      { id: 'm-chat', input: ['text'], output: ['text'] },
      { id: 'm-mvec', input: ['image'], output: ['vector'] },
      { id: 'm-asr', input: ['audio'], output: ['text'] },
      { id: 'm-tts', input: ['text'], output: ['audio'] },
    ]);
    const models = buildModelRegistry({ settings, secrets: noSecrets, logger: silentLogger });
    const infos = await providerInfoList(models, settings, noSecrets);
    const info = infos.find((entry) => entry.id === 'custom:io');
    expect(info?.models.find((m) => m.id === 'm-mvec')?.capabilities).toEqual(['embedding']);
    expect(info?.models.find((m) => m.id === 'm-mvec')?.vision).toBeUndefined();
    expect(info?.models.find((m) => m.id === 'm-asr')?.capabilities).toEqual(['asr']);
    expect(info?.models.find((m) => m.id === 'm-tts')?.capabilities).toEqual(['tts']);
    const withKey = [{ ...info!, hasKey: true }];
    const refs = chatModelOptions(withKey).map((option) => option.ref);
    expect(refs).toEqual(['custom:io/m-chat']);
  });

  it('传给 pi 的 input 只保留 text / image（video / audio 被过滤）', () => {
    expect(piModelInput(['text', 'image', 'video', 'audio'])).toEqual(['text', 'image']);
    expect(piModelInput(['video', 'audio'])).toEqual(['text']);
    const settings = settingsWith([
      {
        id: 'm-all',
        input: ['text', 'image', 'video', 'audio'],
        output: ['text'],
      },
    ]);
    const models = buildModelRegistry({ settings, secrets: noSecrets, logger: silentLogger });
    expect(models.getModel('custom:io', 'm-all')?.input).toEqual(['text', 'image']);
  });

  it('pi 内置目录实例（builtinCatalog）动态列出 classifier 决策模型', async () => {
    const settings = settingsSchema.parse({
      modelProviders: [
        {
          id: 'typesafe',
          vendor: null,
          name: 'TypeSafe',
          enabled: true,
          builtinCatalog: true,
          models: [],
        },
      ],
    });
    const models = buildModelRegistry({ settings, secrets: noSecrets, logger: silentLogger });
    const infos = await providerInfoList(models, settings, noSecrets);
    const info = infos.find((entry) => entry.id === 'typesafe');
    const classifier = info?.models.find((model) => model.id === 'jev-latest');
    expect(classifier).toMatchObject({
      input: ['text', 'image'],
      output: ['decision'],
      capabilities: ['decision'],
      decisionApi: 'typesafe-system-one',
    });
    expect(classifier?.vision).toBeUndefined();
  });

  it('OpenCode Zen 内置目录实例动态列出 System One classifier 与对话模型', async () => {
    const settings = settingsSchema.parse({
      modelProviders: [
        {
          id: 'opencode',
          vendor: null,
          name: 'OpenCode Zen',
          enabled: true,
          builtinCatalog: true,
          models: [],
        },
      ],
    });
    const models = buildModelRegistry({ settings, secrets: noSecrets, logger: silentLogger });
    const infos = await providerInfoList(models, settings, noSecrets);
    const info = infos.find((entry) => entry.id === 'opencode');
    expect(info?.models.some((model) => model.output.includes('text'))).toBe(true);
    const classifier = info?.models.find((model) => model.id === 'gemini-decision-1');
    expect(classifier).toMatchObject({
      output: ['decision'],
      capabilities: ['decision'],
      decisionApi: 'typesafe-system-one',
    });
    expect(classifier?.vision).toBeUndefined();
  });
});

describe('模板预置模型视觉静态表与 pi 目录契约', () => {
  it('templatePresetInputs 的 image 判定与 catalogModelSupportsImage 对全部模板预置模型一致', () => {
    const ids = new Set<string>();
    for (const template of PROVIDER_TEMPLATES) {
      for (const id of template.presets) ids.add(id);
      for (const id of template.decisionPresets ?? []) ids.add(id);
    }
    expect(ids.size).toBeGreaterThan(0);
    const mismatches: Array<{ id: string; staticImage: boolean; catalogImage: boolean }> = [];
    for (const id of ids) {
      const staticImage = templatePresetInputs(id).includes('image');
      const catalogImage = catalogModelSupportsImage(id);
      if (staticImage !== catalogImage) mismatches.push({ id, staticImage, catalogImage });
    }
    expect(mismatches).toEqual([]);
  });
});
