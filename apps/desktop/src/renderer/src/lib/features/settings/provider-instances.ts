import type {
  CapabilityModelKey,
  FetchedProviderModel,
  ModelCapability,
  ModelInput,
  ModelOutput,
  ProviderApi,
  ProviderInfo,
  ProviderInstance,
  ProviderModel,
  Settings,
} from '@kepcup/shared';
import {
  DASHSCOPE_WORKSPACE_ID_PATTERN,
  deriveCapabilities,
  isChatModel,
  isModelInput,
  isModelOutput,
  matchesCapabilitySlot,
  migrateLegacyModel,
  VENDOR_DESCRIPTORS,
} from '@kepcup/shared';

/**
 * 供应商实例（settings.modelProviders）的设置页纯逻辑：左栏导航投影、
 * 状态点、能力槽位候选与实例增删改的落盘。组件只做渲染；这里全部是
 * 可单测的纯函数。
 */

/** 左栏供应商条目的状态点：绿 = 可用，黄 = 配置不完整，灰 = 已停用。 */
export type ProviderNavStatus = 'ready' | 'incomplete' | 'disabled';

/** 自定义供应商可选的数据风格（预置模板的线协议由模板固定）；展示文案 i18n `settings.providerApi.{api}`。 */
export const PROVIDER_API_OPTIONS: readonly ProviderApi[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
];

/**
 * 阿里云百炼业务空间 ID 校验（与 shared `dashscopeWorkspaceIdSchema` 同一正则）：
 * 非空值必须是合法 DNS 标签（小写字母 / 数字 / 连字符，首尾不能是连字符），
 * 空串表示不填（清除，回退实例 baseUrl）。
 */
export function isValidDashscopeWorkspaceId(value: string): boolean {
  return DASHSCOPE_WORKSPACE_ID_PATTERN.test(value);
}

/** 状态点判定：停用 = 灰；有 Key 且登记了模型 = 绿；其余 = 黄（不完整）。 */
export function providerNavStatus(instance: ProviderInstance, hasKey: boolean): ProviderNavStatus {
  if (!instance.enabled) return 'disabled';
  return hasKey && instance.models.length > 0 ? 'ready' : 'incomplete';
}

/** 左栏导航条目：实例 + 展示所需的派生状态。 */
export interface ProviderNavItem {
  instance: ProviderInstance;
  status: ProviderNavStatus;
}

/** 左栏导航分组（分组能力保留，当前不开放编辑）。 */
export interface ProviderNavGroup {
  /** 分组 id（= 实例的 group 字段；隐式分组为 ''）。 */
  id: string;
  /** 分组标题；隐式分组不渲染标题。 */
  title: string | null;
  items: ProviderNavItem[];
}

/**
 * 实例 → 左栏分组投影：按 `group` 字段聚合（保持出现顺序），未设分组的
 * 归入隐式分组（不渲染标题）。未来自有供应商 = 给实例写 group，并在此处
 * 登记分组标题（常量表）。
 */
export function buildProviderNavGroups(
  instances: readonly ProviderInstance[],
  hasKeyById: ReadonlyMap<string, boolean>,
): ProviderNavGroup[] {
  const groups: ProviderNavGroup[] = [{ id: '', title: null, items: [] }];
  const byId = new Map<string, ProviderNavGroup>([['', groups[0]!]]);
  for (const instance of instances) {
    const key = instance.group ?? '';
    let group = byId.get(key);
    if (group === undefined) {
      group = { id: key, title: key, items: [] };
      byId.set(key, group);
      groups.push(group);
    }
    group.items.push({
      instance,
      status: providerNavStatus(instance, hasKeyById.get(instance.id) ?? false),
    });
  }
  return groups.filter((group) => group.items.length > 0);
}

/**
 * 能力槽位候选：声明了该能力的供应商实例（内置厂商实例还要求描述符能力
 * 矩阵开放该能力；自定义实例限有事实标准的 OpenAI 兼容接口——向量与
 * DEV-133 起的语音 TTS / ASR）。图片识别（multimodal）与决策模型（decision）
 * 特例：用户已添加的任意供应商实例（含自定义 / 模板 / pi 内置目录）只要模型
 * 候选里存在对应能力的模型即可选。与 core 侧 capabilityAdapter 的
 * capableProviders 同一语义；hasKeyById 用于把已配 Key 的实例排前面，infos
 * （providers.list 的 ProviderInfo）提供 builtinCatalog 模型清单与派生的
 * 两区声明 / vision 标记。
 */
export function capabilityProviderCandidates(
  providers: readonly ProviderInstance[],
  capability: CapabilityModelKey,
  hasKeyById: ReadonlyMap<string, boolean> = new Map(),
  infos: readonly ProviderInfo[] = [],
): ProviderInstance[] {
  const infoById = new Map(infos.map((info) => [info.id, info] as const));
  return providers
    .filter((instance) => {
      if (!instance.enabled) return false;
      if (capability === 'multimodal' || capability === 'decision') {
        return (
          capabilityModelChoices(instance, capability, infoById.get(instance.id) ?? null).length > 0
        );
      }
      if (instance.vendor !== null) {
        return VENDOR_DESCRIPTORS[instance.vendor].capabilities.includes(capability);
      }
      // Anthropic 协议端点没有 OpenAI 兼容的媒体接口；pi 目录实例同理不进。
      if (instance.api === 'anthropic-messages' || instance.builtinCatalog) return false;
      return capability === 'embedding' || capability === 'tts' || capability === 'asr';
    })
    .sort((a, b) => Number(hasKeyById.get(b.id) ?? false) - Number(hasKeyById.get(a.id) ?? false));
}

/** 模型（登记模型 / ProviderInfo 投影）的两区声明面。 */
export interface ModelIoLike {
  id: string;
  input?: readonly string[];
  output?: readonly string[];
  /** 旧形状（仅兼容迁移；新写入不再落盘 capabilities）。 */
  capabilities?: readonly string[];
  /** 派生的图片识别标记（input∋image ∧ output∋text）；判定只认 input / output。 */
  vision?: boolean;
}

function modelIoOf(model: Omit<ModelIoLike, 'id'>): { input: ModelInput[]; output: ModelOutput[] } {
  const migrated = migrateLegacyModel({
    ...(model.input !== undefined ? { input: model.input } : {}),
    ...(model.output !== undefined ? { output: model.output } : {}),
    ...(model.capabilities !== undefined ? { capabilities: model.capabilities } : {}),
  }) as { input?: unknown; output?: unknown };
  const input = (Array.isArray(migrated.input) ? migrated.input : []).filter(isModelInput);
  const output = (Array.isArray(migrated.output) ? migrated.output : []).filter(isModelOutput);
  const uniqueOutput = [...new Set(output)];
  return {
    input: [...new Set(input)],
    // 历史异常混合输出按互斥类型优先归一（决策优先，其次实时语音；与 model-capabilities 同口径）。
    output: uniqueOutput.includes('decision')
      ? ['decision']
      : uniqueOutput.includes('realtime')
        ? ['realtime']
        : uniqueOutput,
  };
}

/**
 * 模型是否匹配某能力槽位：唯一判定是 shared `matchesCapabilitySlot`（输入条件 ∧
 * 输出条件）；`input` 是图片能力的唯一事实源（vision 只是它的派生展示）。
 * 决策模型输出为 decision，即使勾了图片输入也不会匹配 multimodal。
 */
function modelMatchesSlot(model: ModelIoLike, capability: CapabilityModelKey): boolean {
  const io = modelIoOf(model);
  return matchesCapabilitySlot(capability, io.input, io.output);
}

/** 模型是否具备图片识别能力：输入含 image ∧ 输出含 text。 */
export function supportsImageRecognition(model: ModelIoLike): boolean {
  return modelMatchesSlot(model, 'multimodal');
}

/**
 * 一个实例在某能力下的模型候选：登记的声明模型优先，预置 id 补后（排重）。
 * 所有槽位（对话除外）统一按两区声明经 shared `matchesCapabilitySlot` 筛选——
 * 图片识别 = input∋image ∧ output∋text（支持图片输入的对话模型如 deepseek-flash、
 * glm-5.3-flash 同样可选，决策模型被排除）；决策 = output∋decision；向量 = output∋vector。
 * info 缺省时退回实例登记的模型（builtinCatalog 实例需要 ProviderInfo 清单）。
 */
export function capabilityModelChoices(
  instance: ProviderInstance,
  capability: CapabilityModelKey,
  info?: ProviderInfo | null,
): string[] {
  const models: readonly ModelIoLike[] =
    info !== undefined && info !== null ? info.models : instance.models;
  const declared = models.filter((m) => modelMatchesSlot(m, capability)).map((m) => m.id);
  const presets =
    instance.vendor !== null ? VENDOR_DESCRIPTORS[instance.vendor].presets[capability] : [];
  return [...new Set([...declared, ...presets])];
}

/** 上下文窗口的紧凑展示（1M / 128K / 4096）。 */
export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(tokens);
}

/** 实例上单个模型的能力 badge：由两区声明派生的能力（chat 不显示，模型列表默认即对话）。 */
export function modelCapabilityBadges(model: Omit<ModelIoLike, 'id'>): ModelCapability[] {
  const io = modelIoOf(model);
  return deriveCapabilities(io.input, io.output).filter((c) => c !== 'chat');
}

/** 供应商表单里已登记的对话模型 id（按两区声明 isChatModel 判定）。 */
export function vendorChatModelIds(instance: ProviderInstance | null | undefined): string[] {
  return (instance?.models ?? []).filter((m) => isChatModel(m.input, m.output)).map((m) => m.id);
}

/**
 * 供应商表单保存时的模型合并：编辑过的对话模型 id 清单替换 chat 模型，专有模型
 * （决策 / 向量 / 语音等）保留；同 id 的既有对话模型整条沿用（不冲掉用户已编辑的
 * 展示名 / 上下文 / 输入 / 输出），新 id 落默认两区声明 text/text。
 */
export function mergeVendorChatModels(
  instance: ProviderInstance,
  chatModelIds: readonly string[],
): ProviderModel[] {
  const existing = new Map(instance.models.map((m) => [m.id, m] as const));
  const seen = new Set<string>();
  const nextChat: ProviderModel[] = [];
  for (const raw of chatModelIds) {
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const current = existing.get(id);
    if (current !== undefined && isChatModel(current.input, current.output)) {
      nextChat.push(current);
    } else {
      nextChat.push({
        id,
        ...(current?.name !== undefined ? { name: current.name } : {}),
        contextWindow: current?.contextWindow ?? 128_000,
        input: ['text'],
        output: ['text'],
      });
    }
  }
  const preserved = instance.models.filter(
    (m) => !isChatModel(m.input, m.output) && !seen.has(m.id),
  );
  return [...preserved, ...nextChat];
}

/**
 * 删除实例的联动清理：引用它的能力槽位置空（在传入的最新设置上生成补丁，
 * 不动兄弟能力）；Key 由调用方走 providers.removeKey 一并删除。
 */
export function settingsWithoutInstance(settings: Settings, id: string): Partial<Settings> {
  const capabilityModels = { ...settings.capabilityModels };
  for (const key of Object.keys(capabilityModels) as CapabilityModelKey[]) {
    if (capabilityModels[key]?.provider === id) capabilityModels[key] = null;
  }
  return {
    modelProviders: settings.modelProviders.filter((p) => p.id !== id),
    capabilityModels,
  };
}

/**
 * 拉取条目 → 模型登记：contextWindow 取 core 已补全的值（远端提示 > pi-ai
 * 目录），两者都缺省时落 128k；缺省两区声明 = 文本输入 / 文本输出（对话模型）。
 */
export function fetchedToProviderModel(m: FetchedProviderModel): ProviderModel {
  return {
    id: m.id,
    ...(m.name !== undefined ? { name: m.name } : {}),
    contextWindow: m.contextWindow ?? 128_000,
    input: ['text'],
    output: ['text'],
  };
}

/**
 * 「获取模型」的合并：只新增不覆盖——已登记的同 id 条目保持手工编辑过的
 * 展示名 / 上下文 / 能力不变（重新拉取不会冲掉用户的修改）。
 */
export function mergeFetchedProviderModels(
  instance: ProviderInstance,
  fetched: readonly FetchedProviderModel[],
): ProviderModel[] {
  const existing = new Set(instance.models.map((m) => m.id));
  return [
    ...instance.models,
    ...fetched.filter((m) => !existing.has(m.id)).map(fetchedToProviderModel),
  ];
}

/** 模板卡的首字母头像配色（按 id 稳定取色）。 */
const AVATAR_STYLES = [
  'bg-sky-500/15 text-sky-600 dark:text-sky-400',
  'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  'bg-amber-500/15 text-amber-600 dark:text-amber-400',
  'bg-violet-500/15 text-violet-600 dark:text-violet-400',
  'bg-rose-500/15 text-rose-600 dark:text-rose-400',
  'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400',
  'bg-orange-500/15 text-orange-600 dark:text-orange-400',
] as const;

export function templateAvatarStyle(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return AVATAR_STYLES[hash % AVATAR_STYLES.length]!;
}
