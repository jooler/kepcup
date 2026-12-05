import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_SETTING_IDS,
  getSettingItem,
  settingsSchema,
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
