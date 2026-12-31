import { describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../src/domain/settings.js';

/** 单行 settings 表的桩：get 返回构造时给定的 value_json，run 记下写回值。 */
function fakeDb(valueJson: string | undefined) {
  let stored = valueJson;
  return {
    prepare: () => ({
      get: () => (stored === undefined ? undefined : { value_json: stored }),
      run: (_key: string, valueJson: string) => {
        stored = valueJson;
      },
    }),
    get stored() {
      return stored;
    },
  } as never as {
    prepare: () => { get: () => { value_json: string } | undefined; run: () => void };
    stored: string | undefined;
  };
}

const CLOCK = { now: () => 0 } as never;

describe('SettingsService：legacy 供应商数据迁移（modelProviders 实例化）', () => {
  it('vendorProviders / customProviders / capabilityModels 一次性搬进实例列表，未知厂商被丢弃', async () => {
    const stored = {
      defaultMainModel: 'dashscope/qwen-plus',
      vendorProviders: [
        { id: 'siliconflow', models: [{ id: 'deepseek-ai/DeepSeek-V3.1' }] },
        { id: 'dashscope', models: [{ id: 'qwen-plus', name: 'Qwen Plus' }] },
      ],
      customProviders: [
        {
          id: 'proxy',
          name: 'Proxy',
          baseUrl: 'https://proxy.example.com/v1',
          models: [{ id: 'm1' }],
        },
      ],
      capabilityModels: {
        embedding: { vendor: 'siliconflow', model: 'BAAI/bge-m3' },
        tts: { vendor: 'dashscope', model: 'cosyvoice-v2' },
      },
    };
    const db = fakeDb(JSON.stringify(stored));
    const settings = await new SettingsService(db, CLOCK).get();
    // 未知厂商条目被丢弃，dashscope 实例沿用厂商 id（ref 兼容）。
    expect(
      settings.modelProviders.map((p) => ({ id: p.id, vendor: p.vendor, name: p.name })),
    ).toEqual([
      { id: 'dashscope', vendor: 'dashscope', name: '阿里云百炼' },
      { id: 'custom:proxy', vendor: null, name: 'Proxy' },
    ]);
    expect(settings.modelProviders[0]!.models[0]).toEqual({
      id: 'qwen-plus',
      name: 'Qwen Plus',
      contextWindow: 128_000,
      input: ['text'],
      output: ['text'],
    });
    // 能力配置：未知厂商引用置空；有效引用改写为 {provider, model}，模型补进实例。
    // （DEV-133：image / video 槽位已删；legacy 数据里的残留键随 parse 静默剥离。）
    expect(settings.capabilityModels.embedding).toBeNull();
    expect(settings.capabilityModels.tts).toEqual({ provider: 'dashscope', model: 'cosyvoice-v2' });
    expect(settings.modelProviders[0]!.models.map((m) => m.id)).toEqual([
      'qwen-plus',
      'cosyvoice-v2',
    ]);
    expect(settings.modelProviders[0]!.models[1]!.input).toEqual(['text']);
    expect(settings.modelProviders[0]!.models[1]!.output).toEqual(['audio']);
    expect(settings.defaultMainModel).toBe('dashscope/qwen-plus');
    // 迁移写回：legacy 字段不再存库（下次读取不再迁移）。
    const persisted = JSON.parse(db.stored!);
    expect(persisted.vendorProviders).toBeUndefined();
    expect(persisted.customProviders).toBeUndefined();
    expect(persisted.modelProviders).toHaveLength(2);
  });

  it('能力配置引用的厂商无条目时补建空实例（对齐旧行为：能力模型可单独配置）', async () => {
    const stored = {
      capabilityModels: { rerank: { vendor: 'dashscope', model: 'gte-rerank-v2' } },
    };
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK).get();
    expect(settings.modelProviders).toEqual([
      {
        id: 'dashscope',
        vendor: 'dashscope',
        name: '阿里云百炼',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        enabled: true,
        api: 'openai-completions',
        builtinCatalog: false,
        models: [
          {
            id: 'gte-rerank-v2',
            contextWindow: 128_000,
            input: ['text'],
            output: ['rerank'],
          },
        ],
      },
    ]);
    expect(settings.capabilityModels.rerank).toEqual({
      provider: 'dashscope',
      model: 'gte-rerank-v2',
    });
  });

  it('已迁移（modelProviders 非空）或无 legacy 数据时原样解析；空库返回默认值', async () => {
    const stored = {
      modelProviders: [
        { id: 'custom:a', vendor: null, name: 'A', baseUrl: 'https://a.example.com' },
      ],
      vendorProviders: [{ id: 'dashscope', models: [] }],
      capabilityModels: { embedding: { vendor: 'dashscope', model: 'text-embedding-v4' } },
    };
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK).get();
    expect(settings.modelProviders).toEqual([
      {
        id: 'custom:a',
        vendor: null,
        name: 'A',
        baseUrl: 'https://a.example.com',
        enabled: true,
        api: 'openai-completions',
        builtinCatalog: false,
        models: [],
      },
    ]);
    expect((await new SettingsService(fakeDb(undefined), CLOCK).get()).modelProviders).toEqual([]);
  });
});

describe('SettingsService：modelProviders 存量归一化', () => {
  it('非法实例条目被丢弃并告警；悬空的能力引用置空', async () => {
    const stored = {
      modelProviders: [
        {
          id: 'custom:ok',
          vendor: null,
          name: 'OK',
          baseUrl: 'https://ok.example.com',
          models: [],
        },
        { id: 'bad id!', vendor: null, name: 'Bad', baseUrl: 'https://bad.example.com' },
        { id: 'dashscope', vendor: 'siliconflow', name: 'X', baseUrl: 'https://x.example.com' },
      ],
      capabilityModels: { embedding: { provider: 'custom:gone', model: 'm' } },
    };
    const warn = vi.fn();
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK, {
      warn,
    }).get();
    expect(settings.modelProviders.map((p) => p.id)).toEqual(['custom:ok']);
    expect(settings.capabilityModels.embedding).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('SettingsService：已移除的无人值守模式', () => {
  it('旧库里的 settings.unattended 不挡读取，且被 schema 静默剥离', async () => {
    const db = fakeDb(
      JSON.stringify({
        unattended: { enabled: true, until: 123, enabledAt: 1 },
        defaultMainModel: 'dashscope/qwen-plus',
      }),
    );
    const settings = (await new SettingsService(db, CLOCK).get()) as unknown as Record<
      string,
      unknown
    >;
    expect('unattended' in settings).toBe(false);
    expect(settings['defaultMainModel']).toBe('dashscope/qwen-plus');
  });
});

describe('SettingsService：已移除的 InkCop ACP 设置', () => {
  it('读路径清除存量条目与默认引擎，并一次性写回', async () => {
    const db = fakeDb(
      JSON.stringify({
        agents: {
          inkcop: {
            enabled: true,
            source: 'system',
            loadUserConfig: false,
            reuseLocalAuth: false,
            model: '',
          },
          fake: { enabled: true },
        },
        defaultTaskAgentId: 'inkcop',
      }),
    );
    const service = new SettingsService(db, CLOCK);
    const settings = await service.get();
    expect(settings.agents.inkcop).toBeUndefined();
    expect(settings.agents.fake?.enabled).toBe(true);
    expect(settings.defaultTaskAgentId).toBe('');
    const persisted = JSON.parse(db.stored!);
    expect(persisted.agents.inkcop).toBeUndefined();
    expect(persisted.agents.fake?.enabled).toBe(true);
    expect(persisted.defaultTaskAgentId).toBe('');
  });

  it('cleans each retired branch independently and leaves a valid default alone', async () => {
    const onlyAgents = await new SettingsService(
      fakeDb(JSON.stringify({ agents: { inkcop: { enabled: true }, fake: { enabled: true } } })),
      CLOCK,
    ).get();
    expect(onlyAgents.agents.inkcop).toBeUndefined();
    expect(onlyAgents.agents.fake?.enabled).toBe(true);
    expect(onlyAgents.defaultTaskAgentId).toBe('');

    const onlyDefault = await new SettingsService(
      fakeDb(JSON.stringify({ defaultTaskAgentId: 'inkcop' })),
      CLOCK,
    ).get();
    expect(onlyDefault.defaultTaskAgentId).toBe('');

    const valid = await new SettingsService(
      fakeDb(JSON.stringify({ defaultTaskAgentId: 'fake' })),
      CLOCK,
    ).get();
    expect(valid.defaultTaskAgentId).toBe('fake');
  });

  it('a failed migration write-back does not break reading settings', async () => {
    const warn = vi.fn();
    const db = {
      prepare: () => ({
        get: () => ({ value_json: JSON.stringify({ defaultTaskAgentId: 'inkcop' }) }),
        run: () => {
          throw new Error('read only');
        },
      }),
    } as never;
    const settings = await new SettingsService(db, CLOCK, { warn }).get();
    expect(settings.defaultTaskAgentId).toBe('');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'read only' }),
      'settings migration write-back failed',
    );
  });
});

describe('SettingsService：工作台开关（D90）', () => {
  it('缺省关闭；update 可自由打开 / 关闭，与定时任务数量无关', async () => {
    let stored: string | undefined;
    const db = {
      prepare: () => ({
        get: () => (stored === undefined ? undefined : { value_json: stored }),
        run: (_key: string, valueJson: string) => {
          stored = valueJson;
        },
      }),
    } as never;
    const service = new SettingsService(db, CLOCK);
    expect((await service.get()).workbenchEnabled).toBe(false);
    expect((await service.get()).workbenchNudgeDismissed).toBe(false);
    expect((await service.update({ workbenchEnabled: true })).workbenchEnabled).toBe(true);
    expect((await service.get()).workbenchEnabled).toBe(true);
    expect((await service.update({ workbenchEnabled: false })).workbenchEnabled).toBe(false);
  });
});

describe('SettingsService：显示管家开关', () => {
  it('旧配置无该字段时默认开启；update 可关闭 / 重新开启', async () => {
    let stored: string | undefined;
    const db = {
      prepare: () => ({
        get: () => (stored === undefined ? undefined : { value_json: stored }),
        run: (_key: string, valueJson: string) => {
          stored = valueJson;
        },
      }),
    } as never;
    const service = new SettingsService(db, CLOCK);
    expect((await service.get()).showButler).toBe(true);
    expect((await service.update({ showButler: false })).showButler).toBe(false);
    expect((await service.get()).showButler).toBe(false);
    expect((await service.update({ showButler: true })).showButler).toBe(true);
  });
});

describe('SettingsService：显示数字员工之间的对话开关', () => {
  it('旧配置无该字段时默认关闭；update 可打开 / 再关闭', async () => {
    let stored: string | undefined;
    const db = {
      prepare: () => ({
        get: () => (stored === undefined ? undefined : { value_json: stored }),
        run: (_key: string, valueJson: string) => {
          stored = valueJson;
        },
      }),
    } as never;
    const service = new SettingsService(db, CLOCK);
    expect((await service.get()).showBotPairs).toBe(false);
    expect((await service.update({ showBotPairs: true })).showBotPairs).toBe(true);
    expect((await service.get()).showBotPairs).toBe(true);
    expect((await service.update({ showBotPairs: false })).showBotPairs).toBe(false);
  });
});

describe('SettingsService：MCP 服务器 id 校验（D91 后续）', () => {
  const server = (id: string) => ({
    id,
    name: id || 'n',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    enabled: true,
  });

  it('读路径：个别非法 id 的条目被丢弃并告警，合法条目与其余设置照常读出', async () => {
    const stored = {
      defaultMainModel: 'a/b',
      mcpServers: [server('good'), server('x</capabilities>'), server('also.good'), server('a b')],
    };
    const warn = vi.fn();
    const service = new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK, { warn });
    const settings = await service.get();
    expect(settings.mcpServers.map((entry) => entry.id)).toEqual(['good', 'also.good']);
    expect(settings.defaultMainModel).toBe('a/b');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).toContain('x</capabilities>');
    // get() is called all the time: the same bad entry is warned about only once.
    await service.get();
    await service.get();
    expect(warn).toHaveBeenCalledTimes(2);
    // Without a logger the read still works.
    expect(
      (await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK).get()).mcpServers,
    ).toHaveLength(2);
  });

  it('读路径：没有非法条目时不动；缺 mcpServers 时为空', async () => {
    const stored = { mcpServers: [server('a'), server('b')] };
    expect(
      (await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK).get()).mcpServers,
    ).toHaveLength(2);
    expect((await new SettingsService(fakeDb(JSON.stringify({})), CLOCK).get()).mcpServers).toEqual(
      [],
    );
  });

  it('写路径：update 拒绝非法 id（不写库）；合法 id 写入，下次保存时读路径丢弃的条目不再写回', async () => {
    let stored: string | undefined = JSON.stringify({
      mcpServers: [server('bad id'), server('ok')],
    });
    const db = {
      prepare: () => ({
        get: () => (stored === undefined ? undefined : { value_json: stored }),
        run: (_key: string, valueJson: string) => {
          stored = valueJson;
        },
      }),
    } as never;
    const service = new SettingsService(db, CLOCK);
    const before = stored;
    await expect(
      service.update({ mcpServers: [server('x</capabilities>')] as never }),
    ).rejects.toThrow();
    expect(stored).toBe(before);
    await service.update({
      mcpServers: [...(await service.get()).mcpServers, server('next') as never],
    });
    expect(JSON.parse(stored!).mcpServers.map((entry: { id: string }) => entry.id)).toEqual([
      'ok',
      'next',
    ]);
  });
});

describe('SettingsService：默认中转地址迁移（remote.kepcup.com → remote.yihu.team）', () => {
  it('存量等于旧默认（含尾斜杠）时迁到新默认并一次性写回', async () => {
    for (const legacy of ['wss://remote.kepcup.com', 'wss://remote.kepcup.com/']) {
      const db = fakeDb(JSON.stringify({ remoteRelayUrl: legacy, remoteEnabled: true }));
      const settings = await new SettingsService(db, CLOCK).get();
      expect(settings.remoteRelayUrl).toBe('wss://remote.yihu.team');
      expect(settings.remoteEnabled).toBe(true);
      expect(JSON.parse(db.stored!).remoteRelayUrl).toBe('wss://remote.yihu.team');
    }
  });

  it('用户自填的其它中转地址保留不动且不触发写回', async () => {
    const original = JSON.stringify({ remoteRelayUrl: 'wss://relay.example.com' });
    const db = fakeDb(original);
    const settings = await new SettingsService(db, CLOCK).get();
    expect(settings.remoteRelayUrl).toBe('wss://relay.example.com');
    expect(db.stored).toBe(original);
  });
});

describe('SettingsService：决策模型输出互斥', () => {
  it('读取时存量异常组合按决策优先迁移为 output=[decision]', async () => {
    const stored = {
      modelProviders: [
        {
          id: 'custom:d',
          vendor: null,
          name: 'D',
          baseUrl: 'https://d.example.com/v1',
          models: [{ id: 'dec', capabilities: ['chat', 'decision', 'embedding'] }],
        },
      ],
    };
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK).get();
    expect(settings.modelProviders[0]!.models[0]!.input).toEqual(['text']);
    expect(settings.modelProviders[0]!.models[0]!.output).toEqual(['decision']);
  });

  it('旧数据迁移：未声明 input 的 pi 目录视觉模型落 image，显式 input 不被目录覆盖', async () => {
    const stored = {
      modelProviders: [
        {
          id: 'custom:m',
          vendor: null,
          name: 'M',
          baseUrl: 'https://m.example.com/v1',
          models: [
            // 旧 capabilities 形状、未声明 input：deepseek-flash 在 pi 目录里是视觉模型。
            { id: 'deepseek-flash', capabilities: ['chat'] },
            // 旧形状但用户显式只声明 text：不得被目录覆盖。
            { id: 'gpt-4o', capabilities: ['chat'], input: ['text'] },
            // 非视觉模型不补 image。
            { id: 'deepseek-v4-pro', capabilities: ['chat'] },
            // 决策模型保持原输入，不补 image。
            { id: 'gpt-6-luna', capabilities: ['decision'] },
          ],
        },
        {
          id: 'custom:n',
          vendor: null,
          name: 'N',
          baseUrl: 'https://n.example.com/v1',
          // 新形状显式 text：不得被目录覆盖。
          models: [{ id: 'gpt-4o', input: ['text'], output: ['text'] }],
        },
      ],
    };
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK).get();
    const m = settings.modelProviders.find((p) => p.id === 'custom:m')!;
    expect(m.models.find((x) => x.id === 'deepseek-flash')?.input).toEqual(['text', 'image']);
    expect(m.models.find((x) => x.id === 'gpt-4o')?.input).toEqual(['text']);
    expect(m.models.find((x) => x.id === 'deepseek-v4-pro')?.input).toEqual(['text']);
    expect(m.models.find((x) => x.id === 'gpt-6-luna')).toMatchObject({
      input: ['text'],
      output: ['decision'],
    });
    const n = settings.modelProviders.find((p) => p.id === 'custom:n')!;
    expect(n.models[0]?.input).toEqual(['text']);
  });

  it('读取时新形状的混合 output（decision + 其它）按决策优先归一，实例不被丢弃', async () => {
    const stored = {
      modelProviders: [
        {
          id: 'custom:mix',
          vendor: null,
          name: 'Mix',
          baseUrl: 'https://mix.example.com/v1',
          models: [
            { id: 'dec', input: ['text', 'image'], output: ['decision', 'text'] },
            { id: 'chat', input: ['text'], output: ['text'] },
          ],
        },
      ],
    };
    const warn = vi.fn();
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK, {
      warn,
    }).get();
    expect(warn).not.toHaveBeenCalled();
    const instance = settings.modelProviders.find((p) => p.id === 'custom:mix');
    expect(instance?.models.map((m) => m.id)).toEqual(['dec', 'chat']);
    expect(instance?.models[0]).toMatchObject({ input: ['text', 'image'], output: ['decision'] });
  });

  it('读取时实例内重复模型 id 去重（决策优先，否则保留首条），实例与其它模型保留', async () => {
    const stored = {
      modelProviders: [
        {
          id: 'custom:dup',
          vendor: null,
          name: 'Dup',
          baseUrl: 'https://dup.example.com/v1',
          models: [
            // 上轮缺陷版本存下的 OpenAI 模板形状：同 id 既普通又决策。
            { id: 'gpt-6-luna', input: ['text'], output: ['text'] },
            { id: 'gpt-6-luna', input: ['text', 'image'], output: ['decision'] },
            { id: 'gpt-5.4', input: ['text'], output: ['text'] },
            { id: 'gpt-5.4', input: ['text', 'image'], output: ['text'] },
          ],
        },
      ],
      capabilityModels: { decision: { provider: 'custom:dup', model: 'gpt-6-luna' } },
    };
    const warn = vi.fn();
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK, {
      warn,
    }).get();
    expect(warn).not.toHaveBeenCalled();
    const instance = settings.modelProviders.find((p) => p.id === 'custom:dup');
    expect(instance?.models.map((m) => m.id)).toEqual(['gpt-6-luna', 'gpt-5.4']);
    expect(instance?.models[0]).toMatchObject({
      input: ['text', 'image'],
      output: ['decision'],
    });
    // 非决策重复项保留首条。
    expect(instance?.models[1]).toMatchObject({ input: ['text'], output: ['text'] });
    // 悬空引用清理不触发：实例保留，能力引用仍有效。
    expect(settings.capabilityModels.decision).toEqual({
      provider: 'custom:dup',
      model: 'gpt-6-luna',
    });
  });

  it('旧数据迁移：legacy vendorProviders 的视觉对话模型也落 image（不被提前写入的 input 绕过）', async () => {
    const stored = {
      vendorProviders: [
        {
          id: 'dashscope',
          models: [{ id: 'deepseek-flash' }, { id: 'qwen-plus' }, { id: 'gpt-4o' }],
        },
      ],
    };
    const settings = await new SettingsService(fakeDb(JSON.stringify(stored)), CLOCK).get();
    const dashscope = settings.modelProviders.find((p) => p.id === 'dashscope');
    expect(dashscope?.models.find((m) => m.id === 'deepseek-flash')?.input).toEqual([
      'text',
      'image',
    ]);
    expect(dashscope?.models.find((m) => m.id === 'qwen-plus')?.input).toEqual(['text']);
    // 未声明 input 的视觉模型都按目录回填（不只 deepseek-flash）。
    expect(dashscope?.models.find((m) => m.id === 'gpt-4o')?.input).toEqual(['text', 'image']);
  });

  it('写入 output 同时含 decision 与其它输出被 schema 拒绝', async () => {
    const service = new SettingsService(fakeDb(JSON.stringify({})), CLOCK);
    await expect(
      service.update({
        modelProviders: [
          {
            id: 'custom:d',
            vendor: null,
            name: 'D',
            baseUrl: 'https://d.example.com/v1',
            enabled: true,
            api: 'openai-completions',
            builtinCatalog: false,
            models: [
              {
                id: 'dec',
                contextWindow: 128_000,
                input: ['text'],
                output: ['decision', 'text'],
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow();
  });
});
