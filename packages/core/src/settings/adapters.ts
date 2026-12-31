import { createHash } from 'node:crypto';
import {
  AppError,
  CAPABILITY_SETTING_IDS,
  TASK_CONCURRENCY_MAX,
  TASK_CONCURRENCY_MIN,
  interpretAppConnectionSelection,
  matchCatalogConnection,
  VENDOR_DESCRIPTORS,
  chatModelOptions,
  isChatModel,
  isVendorId,
  matchesCapabilitySlot,
  sanitizeDisplayText,
  createInstanceFromTemplate,
  webSearchProviderSchema,
  type AgentCatalogEntry,
  type AgentOptions,
  type CapabilityModelKey,
  type MailAccount,
  type McpServer,
  type McpToolPolicy,
  type ModelInput,
  type ModelOutput,
  type PluginInstanceSummary,
  type PluginSummary,
  type ProviderInfo,
  type ProviderModel,
  type Settings,
  type SettingFieldSpec,
  type SettingItem,
  type SettingItemStatus,
  type SettingOption,
  type SettingValues,
  type UnattendedState,
} from '@kepcup/shared';
import { homedir } from 'node:os';
import type { Bot } from '@kepcup/shared';
import { addKeyPoolEntry, readKeyPoolEntries, type KeyPoolSecrets } from '../domain/key-pool.js';

/**
 * 设置目录条目的 core 适配器（todo/conversational-app-setup.md §4.1）：读（脱敏后的当前状态）、
 * 写（调用设置页用的同一批 core 服务）、可选值、档位裁定要的两个判断（是否需要用户自填敏感
 * 字段、本次是不是放宽方向）。
 *
 * 约定：
 * - 读永不返回密钥、本机路径、用户画像原文；敏感字段只回「已配置 / 未配置」；用户自填的名称一律
 *   过 `sanitizeDisplayText`。
 * - 写只改本条目的字段：settings 里的整对象（capabilityModels / webSearch / agents /
 *   apps / providerConcurrency）一律在**最新**设置上按字段合并后写回，不发整对象；
 *   CAS（比对 `expected`）由 `SettingsCatalogHost` 在写锁里先做。
 * - 没有写入实现的条目（`write` 缺省）只能出卡 / 跳转，由用户在设置页完成。
 */

/** 条目作用对象（scope 决定哪个有意义）。 */
export interface SettingTargetRef {
  botId: string | null;
  conversationId: string | null;
  workdirId: string | null;
}

/** 条目的当前状态（脱敏）。 */
export interface ItemSnapshot {
  status: SettingItemStatus;
  /** 非敏感字段的当前值；渲染层 / 只读条目为 null（core 看不到或没有值）。 */
  values: SettingValues | null;
  /** 敏感字段 → 是否已配置。 */
  secrets: Readonly<Record<string, boolean>>;
  /** 一句人话（≤ 80 字）：「已配置：阿里云百炼 · qwen-image」。 */
  summary: string;
}

/** 一次写入：非敏感字段的完整新值（已与当前值合并）+ 本次给出的敏感字段。 */
export interface ItemWrite {
  next: SettingValues;
  secrets: Readonly<Record<string, string>>;
}

/**
 * 写入的收尾（写锁之外做）：要一并补发 `settings.changed` 的条目，以及写之后的异步副作用
 * （中断任务、关闭浏览器页面）。写锁里只放同步的「读 → 比对 → 写」关键区。
 */
export interface ItemWriteEffects {
  changedItemIds?: readonly string[];
  /** 返回的字符串是各步的失败说明（宿主记日志）；抛出同样只记日志，不影响已完成的写入。 */
  afterUnlock?: () => Promise<readonly string[] | void> | readonly string[] | void;
}

export type NormalizeResult = { ok: true; values: SettingValues } | { ok: false; message: string };

export interface ItemAdapter {
  /**
   * `focus`：条目内「按键寻址」时的键（如 agents.external 的 `agent`）——有就读这一个键对应的值，
   * CAS 只比对它，兄弟键（别的智能体）的并发修改不算冲突。宿主传本次的建议值 / 期望值。
   */
  read(item: SettingItem, target: SettingTargetRef, focus?: SettingValues): Promise<ItemSnapshot>;
  /** 动态可选值（`options` 不是 static 的字段）；缺省 = 没有可列的选项。 */
  options?(
    field: SettingFieldSpec,
    item: SettingItem,
    target: SettingTargetRef,
  ): Promise<SettingOption[]>;
  /** 校验并规范化 Bot / 卡片给的非敏感值（如模型引用补全厂商前缀）。缺省 = 原样接受。 */
  normalize?(
    item: SettingItem,
    values: SettingValues,
    target: SettingTargetRef,
  ): Promise<NormalizeResult>;
  /**
   * 写入（在写锁内、CAS 之后调用；宿主会 `await` 它，写锁在此期间保持）。缺省 = 这一项不能由宿主
   * 写，只能出卡 / 跳转。返回的收尾由宿主在释放写锁之后执行。
   */
  write?(
    item: SettingItem,
    write: ItemWrite,
    target: SettingTargetRef,
  ): Promise<void | ItemWriteEffects>;
  /**
   * 只用于 Bot 的提议（`settings_change`）：把 Bot 给的值整理成「建议值」——例如项目成员只能加、
   * 不能借预填移除。用户在卡上亲手保存（`settings.items.apply`）不经过这里。
   */
  proposal?(
    item: SettingItem,
    values: SettingValues,
    snapshot: ItemSnapshot,
  ): Promise<SettingValues>;
  /** 这次修改需要用户自填敏感字段（缺 Key、新厂商……）→ 至少 form。 */
  needsSensitiveInput?(
    item: SettingItem,
    proposed: SettingValues,
    snapshot: ItemSnapshot,
  ): Promise<boolean>;
  /**
   * 值没变也要出待填卡：条目的可填内容（token 等敏感凭据）不在 values 里，Bot 给的 values
   * 只是「寻址」；缺省 = 值相同且已配置就按「无需修改」短路，不出卡。
   */
  requiresForm?(
    item: SettingItem,
    proposed: SettingValues,
    snapshot: ItemSnapshot,
  ): Promise<boolean>;
  /**
   * 「卡上要的事做成了」的硬证据（「我已设置好」核对用）：true = 完成、false = 未完成
   * （保持 pending）、null = 核对不了（宿主按现有启发式兜底）。values 只是寻址
   * （`requiresForm`）的条目应当提供：configured / 提议值相同都不代表凭据已填。
   */
  verifyComplete?(
    item: SettingItem,
    proposed: SettingValues | null,
    snapshot: ItemSnapshot,
  ): Promise<boolean | null>;
  /** 这次修改是不是放宽方向（只对带 `wideningMode` 的条目有意义）；缺省 = 未知（按放宽处理）。 */
  valuesWiden?(item: SettingItem, before: SettingValues | null, proposed: SettingValues): boolean;
}

/** 一条目录连接工具的当前策略（用户覆盖 + 有效结果）。`policy === null` 表示按风险档默认。 */
export interface CatalogToolPolicyView {
  policy: McpToolPolicy | null;
  enabled: boolean;
  approval: 'auto' | 'ask';
}

export interface AdapterDeps {
  settings: { get(): Promise<Settings>; update(patch: Partial<Settings>): Promise<Settings> };
  secrets: {
    hasValue(name: string): Promise<boolean>;
    setValue(name: string, value: string): Promise<void>;
    /** 多 Key 池需要（生产装配是完整 SecretsService）；单测窄桩可省略，适配器会降级。 */
    names?(): Promise<string[]>;
    getValue?(name: string): Promise<string | null>;
    removeValue?(name: string): Promise<void>;
    registerRedactValue?(value: string): void;
  };
  providers: {
    list(): Promise<ProviderInfo[]>;
    setKey(provider: string, key: string): Promise<void>;
  };
  bots: {
    get(id: string): Promise<Bot | null>;
    /** 项目成员选项。缺省时卡片仍用通讯录，读适配器不列可选值。 */
    listActive?(): Promise<readonly Bot[]>;
  };
  /**
   * 写 Bot 配置的唯一入口：生产装配为 `applyBotProfileUpdate`（与 `bots.update` RPC 同一个函数：
   * 浏览器资料 / 外部智能体校验、`bot.updated`，写后中断任务与收回 MCP / 连接授权）。
   * 适配器不直接调 `bots.update`。
   */
  botProfiles: {
    apply(
      botId: string,
      profile: Bot['profile'],
    ): Promise<{
      bot: Bot;
      changedItemIds: readonly string[];
      /** 锁外收尾；返回各步的失败说明。 */
      settle(): Promise<readonly string[] | void>;
    }>;
  };
  /**
   * 已安装 MCP 服务变化后的撤销（与 `settings.update` 同一套 `mcpRevocationsBetween`）：停用正在
   * 用的服务会中断任务。缺省时 `mcp.servers` 不能由宿主写。
   */
  mcpServers?: {
    revokeChanges(previous: readonly McpServer[], next: readonly McpServer[]): void;
  };
  conversations?: {
    get(id: string): Promise<{
      title: string | null;
      type: string;
      goal?: string | null;
      leadBotId?: string | null;
    } | null>;
    memberBotIds?(id: string): Promise<readonly string[]>;
  };
  /** 项目组名称 / 目标 / 负责人。与设置页的 projects.* RPC 同一方法；缺省时不能由宿主写。 */
  projects?: {
    update(
      conversationId: string,
      patch: { title?: string; goal?: string | null },
    ): void | Promise<void>;
    setLead(conversationId: string, botId: string): void | Promise<void>;
  };
  /** 工作目录保护规则与端口（只读；写入留在工作目录设置组件）。 */
  workdirs?: {
    get(id: string): Promise<{
      /** 工作目录（只用于把规则里的绝对路径脱敏成 `<workdir>/…`，不进快照）。 */
      path?: string | null;
      protectRules: { denyRead: readonly string[]; denyWrite: readonly string[] };
      allowedPorts: ReadonlyArray<readonly [number, number]> | null;
    } | null>;
  };
  /** 用户家目录（只用于脱敏：规则里的家目录路径显示成 `~/…`）；缺省取 `os.homedir()`。 */
  homeDir?: string;
  /**
   * 目录连接的逐工具策略（只读）。写入留在 `apps.connections.setToolPolicy`：
   * 那条 RPC 在策略变严时会中断正在使用该连接的任务，写锁里只调服务方法会丢掉这段。
   */
  appConnections?: {
    list(): Promise<ReadonlyArray<{ id: string; label: string; connectorId: string }>>;
    peekTool(connectionId: string, toolName: string): Promise<CatalogToolPolicyView | null>;
  };
  unattended?: {
    effective(): Promise<UnattendedState>;
    disable(reason?: string): Promise<UnattendedState>;
  };
  agentCatalog?: () => readonly AgentCatalogEntry[];
  /** 最近一次探测缓存的模型 / 推理强度选项（未探测 = null）。 */
  agentOptions?: (agentId: string) => AgentOptions | null;
  /**
   * 本地向量来源。与设置页 `embedding.configure` 同一方法（重置维度并排队重建）；
   * 缺省时只写 `settings.embedding.source`。
   */
  embedding?: {
    configure(input: { source: 'local' | 'provider' }): void | Promise<void>;
    /**
     * `capabilityModels.embedding` 的厂商 / 模型被改后调用：清掉旧模型记录的维度并
     * 入队一次 memory_vec_rebuild（与 configureEmbedding 同一 job 形状 / dedupeKey）。
     * 缺省（精简单测装配）时适配器直接清 `settings.embedding.dim`。
     */
    modelChanged?(): void | Promise<void>;
  };
  /**
   * 技能启停，与设置页 `skills.enable` / `skills.disable` 同一方法。`scope`：`private` = 这个 Bot
   * 自己的技能（bot_skills 行）；`public` = 公共技能（所有 Bot 共用，启停是全局的）。
   */
  skills?: {
    list(botId: string): Promise<ReadonlyArray<{ name: string; status: string; scope?: string }>>;
    enable(botId: string, name: string): void | Promise<void>;
    disable(botId: string, name: string): void | Promise<void>;
  };
  /**
   * 本机技能（`~/.agents/skills` 等的扫描结果），与扩展中心「本机技能」页同一服务。
   * `list` 只读表（不强制重扫）；启停 / 可见性写入留在卡片自己的保存调用里。
   */
  localSkills?: {
    list(): Promise<
      ReadonlyArray<{
        name: string;
        description: string;
        status: string;
        statusReason: string | null;
        updateAvailable: boolean;
        botIds: readonly string[];
      }>
    >;
    setEnabled(name: string, enabled: boolean): void | Promise<void>;
    setBots(name: string, botIds: string[]): void | Promise<void>;
  };
  /**
   * 工具链安装行与系统项检测（只读概要）。写入留在环境页和原来的安装审批；
   * 适配器只数状态，不把安装记录 id 放进快照。
   */
  environment?: {
    listInstalls(): Promise<ReadonlyArray<{ status: string }>>;
    systemStatuses(): ReadonlyArray<{ available: boolean }>;
  };
  /**
   * 沙箱最近一次可用性（只读）。还没检测过为 null。
   * read 只读这个，不调用 `probe`，也不调用 `sandbox.wslPrepare`。
   */
  sandbox?: {
    lastAvailability(): { available: boolean } | null;
  };
  /**
   * 命令白名单（只读概要）。`allowlist.list` 是同步的。
   * 适配器只数启用和停用，不把条目 id 或命令模式放进快照。
   * 不提供 write：添加和启停留在组件，走原来的 `allowlist.add` / `allowlist.update`。
   */
  allowlist?: {
    list(): Promise<ReadonlyArray<{ enabled: boolean; builtin?: boolean }>>;
  };
  /**
   * OAuth 客户端条数（只读）。只数个数，不把 client id / secret 放进快照。
   * 缺省时 `developer.oauth-clients` 回 unknown（recheck 不结卡）。
   */
  oauthClients?: {
    count(): Promise<number>;
  };
  /**
   * 一个 Bot 当前有效的目录授权条数（只读）。不把路径放进快照。
   * 缺省时 `bot.file-access` 回 unknown。
   */
  fileGrants?: {
    countForBot(botId: string): Promise<number>;
  };
  /** 一个 Bot 的 active 定时任务条数（只读）。不把标题放进快照。缺省时回 unknown。 */
  schedules?: {
    countForBot(botId: string): Promise<number>;
  };
  /** 一个 Bot 未停止的网页监看条数（只读）。不把地址放进快照。缺省时回 unknown。 */
  watches?: {
    countForBot(botId: string): Promise<number>;
  };
  /** D146：一个 Bot 进行中 + 已暂停的触发器条数（只读）。缺省时回 unknown。 */
  triggers?: {
    countForBot(botId: string): Promise<number>;
  };
  /**
   * 已安装插件概要（只读）：邮件插件条目用它列候选、判断插件是否启用。
   * 缺省时 `mail.plugin` 回 unknown（不误判成「没装邮件插件」）。
   */
  plugins?: {
    list(): Promise<readonly PluginSummary[]>;
    /**
     * 一个插件的实例概要（安全投影，凭据只回「已存」键；`plugins.instances.list` 同源）。
     * 缺省时 `mcp.instance` 回 unknown。
     */
    instances?(pluginId: string): Promise<readonly PluginInstanceSummary[]>;
  };
  /**
   * 邮箱账号概要（只读）：已配置邮箱的绑定 / 暂停状态。
   * 缺省时 `mail.mailbox` 回 unknown。
   */
  mail?: {
    list(): Promise<readonly MailAccount[]>;
  };
  /**
   * D96 远程遥控设备概要（只读）：只数个数与在线状态，不把 deviceId /
   * 指纹放进快照。缺省（服务未就绪）回 unknown。写入全部走专用 RPC
   *（`remote.confirmPairing` / `remote.revokeDevice`），适配器不提供 write。
   */
  remote?: {
    devices(): Promise<ReadonlyArray<{ online: boolean; revoked: boolean }>>;
  };
  /** Bot 改动后广播（bot.updated）/ 开机启动变化（platform.autostart）。 */
  publish(event: string, payload: unknown): void;
}

const SUMMARY_MAX = 80;
const NAME_MAX = 60;

function clean(text: string, max = NAME_MAX): string {
  return sanitizeDisplayText(text, max);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

/** 多值字段：数组，或模型写成的换行 / 逗号分隔字符串。 */
function asStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (typeof value === 'string') return asStringList(value.split(/[\n,]/));
  return undefined;
}

function intIn(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

/** An integer ≥ min with no upper bound (Number.isSafeInteger rejects huge floats). */
function intAtLeast(value: unknown, min: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
    ? value
    : undefined;
}

const NETWORK_RANK: Readonly<Record<string, number>> = { none: 0, allowlist: 1, open: 2 };
const PERMISSION_RANK: Readonly<Record<string, number>> = { read_only: 0, ask: 1, workspace: 2 };

async function requireBot(deps: AdapterDeps, target: SettingTargetRef): Promise<Bot> {
  const bot = target.botId !== null ? await deps.bots.get(target.botId) : null;
  if (bot === null) throw new AppError('NOT_FOUND', '员工不存在');
  return bot;
}

/**
 * Bot runtime 的条目写入：在最新 Profile 上只改本条目的字段，经 `botProfiles.apply`（与
 * `bots.update` RPC 同一条路径）写入；写后的任务中断 / 授权收回交给宿主在锁外执行。
 */
async function writeRuntime(
  deps: AdapterDeps,
  target: SettingTargetRef,
  patch: (runtime: Bot['profile']['runtime']) => Bot['profile']['runtime'],
): Promise<ItemWriteEffects> {
  const bot = await requireBot(deps, target);
  const update = await deps.botProfiles.apply(bot.id, {
    ...bot.profile,
    runtime: patch(bot.profile.runtime),
  });
  return { changedItemIds: update.changedItemIds, afterUnlock: () => update.settle() };
}

function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function snapshot(
  status: SettingItemStatus,
  values: SettingValues | null,
  summary: string,
  secrets: Record<string, boolean> = {},
): ItemSnapshot {
  return { status, values, secrets, summary: clean(summary, SUMMARY_MAX) };
}

function staticOptions(field: SettingFieldSpec): SettingOption[] {
  return field.options === 'static' ? [...(field.staticOptions ?? [])] : [];
}

/** 模型引用 → 展示名（「厂商 · 模型」）；不认得就原样（清洗后）。 */
export function modelRefLabel(ref: string, providers: readonly ProviderInfo[]): string {
  if (ref.length === 0) return '';
  const option = chatModelOptions(providers).find((entry) => entry.ref === ref);
  if (option !== undefined) return clean(option.label);
  const slash = ref.indexOf('/');
  if (slash > 0 && isVendorId(ref.slice(0, slash))) {
    return clean(
      `${VENDOR_DESCRIPTORS[ref.slice(0, slash) as keyof typeof VENDOR_DESCRIPTORS].name} · ${ref.slice(slash + 1)}`,
    );
  }
  return clean(ref);
}

// --- 对话模型（默认主 / 轻量、组件审查、本 Bot 的模型）-------------------------------

/** 模型引用的厂商部分没有 Key（或厂商不存在）→ 需要用户先接入厂商（form）。 */
function modelNeedsKey(ref: string, providers: readonly ProviderInfo[]): boolean {
  if (ref.length === 0) return false;
  const slash = ref.indexOf('/');
  if (slash <= 0) return true;
  const provider = providers.find((entry) => entry.id === ref.slice(0, slash));
  return provider === undefined || !provider.hasKey;
}

function normalizeChatModel(
  values: SettingValues,
  providers: readonly ProviderInfo[],
  allowEmpty: boolean,
): NormalizeResult {
  if (!('model' in values)) return { ok: true, values };
  const ref = str(values.model);
  if (ref === undefined) return { ok: false, message: 'model 应为「厂商/模型」形式的字符串' };
  // 只在两区谓词判为对话模型（输入含 text ∧ 输出含 text）的模型里匹配。
  const chatProviders = providers.map((provider) => ({
    ...provider,
    models: provider.models.filter((model) => isChatModel(model.input, model.output)),
  }));
  if (ref.length === 0) {
    return allowEmpty
      ? { ok: true, values: { ...values, model: '' } }
      : { ok: false, message: 'model 不能为空' };
  }
  // 只给了模型 id：在已登记的模型里找唯一匹配。
  if (!ref.includes('/')) {
    const matches = chatProviders.flatMap((provider) =>
      provider.models
        .filter((model) => model.id === ref)
        .map((model) => `${provider.id}/${model.id}`),
    );
    if (matches.length === 1) return { ok: true, values: { ...values, model: matches[0]! } };
    return {
      ok: false,
      message: `找不到唯一的模型「${clean(ref)}」：请用 settings_read 给出的可选值（「厂商/模型」形式）`,
    };
  }
  const slash = ref.indexOf('/');
  const provider = chatProviders.find((entry) => entry.id === ref.slice(0, slash));
  if (provider === undefined) {
    return {
      ok: false,
      message: `没有厂商「${clean(ref.slice(0, slash))}」：要接入新厂商请改 models.provider`,
    };
  }
  if (!provider.models.some((model) => model.id === ref.slice(slash + 1))) {
    return {
      ok: false,
      message: `厂商「${clean(provider.name)}」下没有对话模型「${clean(ref.slice(slash + 1))}」：请用 settings_read 给出的可选值`,
    };
  }
  return { ok: true, values: { ...values, model: ref } };
}

async function chatModelOptionsOf(deps: AdapterDeps): Promise<SettingOption[]> {
  return chatModelOptions(await deps.providers.list()).map((option) => ({
    value: option.ref,
    label: clean(option.label),
  }));
}

/** settings 里一个对话模型字段（defaultMainModel / defaultLightModel / backgroundModel / widgetReviewModel）。 */
export function settingsModelAdapter(
  deps: AdapterDeps,
  key:
    | 'defaultMainModel'
    | 'defaultLightModel'
    | 'backgroundModel'
    | 'widgetReviewModel'
    | 'microAppModel',
  emptyMeaning: string | null,
): ItemAdapter {
  return {
    read: async () => {
      const ref = (await deps.settings.get())[key];
      const providers = await deps.providers.list();
      if (ref.length === 0) {
        return snapshot(
          emptyMeaning !== null ? 'configured' : 'unconfigured',
          { model: '' },
          emptyMeaning ?? '未配置',
        );
      }
      const label = modelRefLabel(ref, providers);
      return modelNeedsKey(ref, providers)
        ? snapshot('partial', { model: ref }, `${label}（厂商缺 Key）`)
        : snapshot('configured', { model: ref }, label);
    },
    options: async (field) =>
      field.type === 'model' ? await chatModelOptionsOf(deps) : staticOptions(field),
    normalize: async (_item, values) =>
      normalizeChatModel(values, await deps.providers.list(), emptyMeaning !== null),
    write: async (_item, { next }) => {
      const ref = str(next.model) ?? '';
      await deps.settings.update({ [key]: ref } as Partial<Settings>);
    },
    needsSensitiveInput: async (_item, proposed) =>
      modelNeedsKey(str(proposed.model) ?? '', await deps.providers.list()),
  };
}

/** 本 Bot 的主 / 轻量 / 后台任务模型（runtime.model / runtime.light_model / runtime.background_model；'' = 跟随默认）。 */
export function botModelAdapter(
  deps: AdapterDeps,
  key: 'model' | 'light_model' | 'background_model',
): ItemAdapter {
  return {
    read: async (_item, target) => {
      const bot = target.botId !== null ? await deps.bots.get(target.botId) : null;
      if (bot === null) return snapshot('unknown', null, '员工不存在');
      const ref = bot.profile.runtime[key];
      const providers = await deps.providers.list();
      if (ref.length === 0) {
        return snapshot(
          'configured',
          { model: '' },
          key === 'model'
            ? '跟随默认主模型'
            : key === 'light_model'
              ? '跟随默认轻量模型'
              : '跟随默认后台任务模型',
        );
      }
      const label = modelRefLabel(ref, providers);
      return modelNeedsKey(ref, providers)
        ? snapshot('partial', { model: ref }, `${label}（厂商缺 Key）`)
        : snapshot('configured', { model: ref }, label);
    },
    options: async (field) =>
      field.type === 'model' ? await chatModelOptionsOf(deps) : staticOptions(field),
    normalize: async (_item, values) =>
      normalizeChatModel(values, await deps.providers.list(), true),
    write: async (_item, { next }, target) =>
      writeRuntime(deps, target, (runtime) => ({ ...runtime, [key]: str(next.model) ?? '' })),
    needsSensitiveInput: async (_item, proposed) =>
      modelNeedsKey(str(proposed.model) ?? '', await deps.providers.list()),
  };
}

// --- 能力模型（capabilityModels.{能力}）-------------------------------------------

function capabilityOf(item: SettingItem): CapabilityModelKey | null {
  const entry = Object.entries(CAPABILITY_SETTING_IDS).find(([, id]) => id === item.id);
  return entry === undefined ? null : (entry[0] as CapabilityModelKey);
}

/** 某模型是否满足指定能力槽位：唯一判定是 shared 两区谓词（input ∧ output）。 */
function modelMatchesSlot(
  model: ProviderInfo['models'][number],
  capability: CapabilityModelKey,
): boolean {
  return matchesCapabilitySlot(capability, model.input, model.output);
}

/** 某供应商在指定能力下的模型候选（登记模型 + 厂商预置 id，排重）。 */
function capabilityModelOptions(
  provider: ProviderInfo,
  capability: CapabilityModelKey,
): Array<{ value: string; label: string }> {
  const declared = provider.models
    .filter((m) => modelMatchesSlot(m, capability))
    .map((m) => ({
      value: `${provider.id}/${m.id}`,
      label: `${provider.name} · ${m.name}`,
    }));
  const declaredIds = new Set(declared.map((option) => option.value));
  const presets = (
    provider.vendor !== undefined ? VENDOR_DESCRIPTORS[provider.vendor].presets[capability] : []
  )
    .filter((model) => !declaredIds.has(`${provider.id}/${model}`))
    .map((model) => ({
      value: `${provider.id}/${model}`,
      label: `${provider.name} · ${model}`,
    }));
  return [...declared, ...presets];
}

/** 能力槽位写入新建模型时使用的默认两区声明（百炼决策模型保守按纯文本输入）。 */
function defaultModelIoForCapability(capability: CapabilityModelKey): {
  input: ModelInput[];
  output: ModelOutput[];
} {
  switch (capability) {
    case 'embedding':
      return { input: ['text'], output: ['vector'] };
    case 'rerank':
      return { input: ['text'], output: ['rerank'] };
    case 'multimodal':
      return { input: ['text', 'image'], output: ['text'] };
    case 'asr':
      return { input: ['audio'], output: ['text'] };
    case 'tts':
      return { input: ['text'], output: ['audio'] };
    case 'realtime':
      return { input: ['text', 'audio'], output: ['realtime'] };
    case 'decision':
      return { input: ['text'], output: ['decision'] };
  }
}

interface CapabilityMergeSource {
  id: string;
  name?: string;
  contextWindow: number;
  input: readonly ModelInput[];
  output: readonly ModelOutput[];
  decisionApi?: ProviderModel['decisionApi'];
}

/**
 * 能力槽位写入新建 / 合并模型时使用的两区声明：保留已有模型的展示名与
 * `decisionApi` 等字段；已有决策模型（output 仅 decision）与非决策能力合并
 * 会拼出非法的混合输出，直接拒绝并说明原因。
 */
function mergeModelForCapability(
  model: CapabilityMergeSource | undefined,
  capability: CapabilityModelKey,
  modelId: string,
  contextWindow = 128_000,
): ProviderModel {
  const defaults = defaultModelIoForCapability(capability);
  if (model === undefined) {
    return { id: modelId, contextWindow, ...defaults };
  }
  const exclusive = model.output.find((value) => value === 'decision' || value === 'realtime');
  if (exclusive !== undefined && exclusive !== capability) {
    throw new AppError(
      'INVALID_INPUT',
      `模型「${modelId}」已声明为${exclusive === 'decision' ? '决策模型' : '实时语音模型'}，不能与「${capability}」能力合并`,
    );
  }
  const input = [...new Set<ModelInput>([...model.input, ...defaults.input])];
  const output: ModelOutput[] =
    capability === 'decision'
      ? ['decision']
      : capability === 'realtime'
        ? ['realtime']
        : [...new Set<ModelOutput>([...model.output, ...defaults.output])];
  const merged: ProviderModel = {
    id: modelId,
    ...(model.name !== undefined ? { name: model.name } : {}),
    contextWindow: model.contextWindow || contextWindow,
    input,
    output,
  };
  if (model.decisionApi !== undefined && output.includes('decision')) {
    merged.decisionApi = model.decisionApi;
  }
  return merged;
}

export function capabilityAdapter(deps: AdapterDeps): ItemAdapter {
  // 是否已配 Key 以 providers.list 为准（同一供应商可有多个 Key）。
  const keyed = async (provider: string): Promise<boolean> =>
    provider.length > 0 &&
    ((await deps.providers.list()).find((entry) => entry.id === provider)?.hasKey ?? false);
  const providerName = async (id: string): Promise<string> =>
    (await deps.providers.list()).find((p) => p.id === id)?.name ?? id;

  /** 支持该能力的供应商实例：内置厂商按描述符能力矩阵，自定义实例限有事实
   *  标准的 OpenAI 兼容接口（向量 / TTS / ASR，DEV-133 起语音也是标准端点）；
   *  停用的实例不进候选。图片识别（multimodal）与决策模型（decision）另算：
   *  用户已添加的任意供应商实例里，只要存在相应能力声明的模型就进候选
   *  （图片识别按模型自身 `input`/`output` 两区声明判定）。 */
  const capableProviders = async (capability: CapabilityModelKey): Promise<ProviderInfo[]> => {
    const settings = await deps.settings.get();
    const instanceIds = new Set(settings.modelProviders.map((p) => p.id));
    // 非图片识别能力：Anthropic 协议端点没有 OpenAI 兼容的媒体接口，候选要排除。
    const apiById = new Map(settings.modelProviders.map((p) => [p.id, p.api] as const));
    const providers = await deps.providers.list();
    const keyedIds = new Set(providers.filter((provider) => provider.hasKey).map((p) => p.id));
    return providers
      .filter((provider) => {
        if (!provider.enabled) return false;
        if (capability === 'multimodal' || capability === 'decision') {
          // 未添加的 pi 内置目录 / 占位供应商没有可配置模型，不进候选。
          if (provider.kind === 'builtin' && !instanceIds.has(provider.id)) return false;
          if (
            provider.kind !== 'builtin' &&
            provider.kind !== 'vendor' &&
            !instanceIds.has(provider.id)
          ) {
            return false;
          }
          return capabilityModelOptions(provider, capability).length > 0;
        }
        if (provider.kind === 'builtin') return false;
        if (provider.vendor !== undefined) {
          return VENDOR_DESCRIPTORS[provider.vendor].capabilities.includes(capability);
        }
        return (
          (capability === 'embedding' || capability === 'tts' || capability === 'asr') &&
          apiById.get(provider.id) !== 'anthropic-messages'
        );
      })
      .sort((a, b) => Number(keyedIds.has(b.id)) - Number(keyedIds.has(a.id)));
  };

  return {
    read: async (item) => {
      const capability = capabilityOf(item)!;
      const config = (await deps.settings.get()).capabilityModels[capability];
      if (config === null) {
        return snapshot('unconfigured', { provider: '', model: '' }, '未配置', { apiKey: false });
      }
      const hasKey = await keyed(config.provider);
      const label = `${await providerName(config.provider)} · ${config.model}`;
      return snapshot(
        hasKey ? 'configured' : 'partial',
        { provider: config.provider, model: `${config.provider}/${config.model}` },
        hasKey ? label : `${label}（缺 API Key）`,
        { apiKey: hasKey },
      );
    },
    options: async (field, item) => {
      const capability = capabilityOf(item)!;
      const candidates = await capableProviders(capability);
      if (field.name === 'provider') {
        const keyedIds = new Set(
          (await deps.providers.list()).filter((provider) => provider.hasKey).map((p) => p.id),
        );
        return candidates.map((provider) => ({
          value: provider.id,
          label: `${provider.name}${keyedIds.has(provider.id) ? '' : '（未配 Key）'}`,
        }));
      }
      if (field.name === 'model') {
        // 模型候选 = 实例里声明该能力（图片识别：多模态或支持图片输入）的
        // 登记模型 + 内置厂商的预置 id（实例未登记也能直接选）；已有 Key 的
        // 实例排前面。
        return candidates.flatMap((provider) => capabilityModelOptions(provider, capability));
      }
      return [];
    },
    normalize: async (item, values) => {
      const capability = capabilityOf(item)!;
      const current = (await deps.settings.get()).capabilityModels[capability];
      let provider = str(values.provider);
      let model = str(values.model);
      if (model !== undefined && model.includes('/')) {
        const prefix = model.slice(0, model.indexOf('/'));
        if (provider !== undefined && provider.length > 0 && provider !== prefix) {
          return { ok: false, message: 'provider 与 model 的供应商前缀不一致' };
        }
        provider = prefix;
        model = model.slice(model.indexOf('/') + 1);
      }
      if (provider === undefined && model === undefined) return { ok: true, values };
      provider ??= current?.provider ?? '';
      const candidate = (await capableProviders(capability)).find((p) => p.id === provider);
      if (candidate === undefined) {
        return {
          ok: false,
          message: `供应商「${clean(provider)}」不支持这项能力：可选 ${(
            await capableProviders(capability)
          )
            .map((p) => p.id)
            .join(' / ')}`,
        };
      }
      if (model === undefined) {
        if (current?.provider === provider) {
          model = current.model;
        } else {
          const first = capabilityModelOptions(candidate, capability)[0];
          model = first === undefined ? '' : first.value.slice(first.value.indexOf('/') + 1);
        }
      }
      if (model === undefined || model.length === 0) {
        return { ok: false, message: 'model 不能为空' };
      }
      if (
        capability === 'decision' &&
        !capabilityModelOptions(candidate, 'decision').some(
          (option) => option.value === `${provider}/${model}`,
        )
      ) {
        return { ok: false, message: `模型「${model}」未声明「决策模型」能力` };
      }
      return { ok: true, values: { ...values, provider, model: `${provider}/${model}` } };
    },
    write: async (item, { next, secrets }) => {
      const capability = capabilityOf(item)!;
      const provider = str(next.provider) ?? '';
      const ref = str(next.model) ?? '';
      const model = ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref;
      if (provider.length === 0 || model.length === 0) {
        throw new AppError('INVALID_INPUT', '需要选择供应商与模型');
      }
      if (capability === 'decision') {
        const candidate = (await deps.providers.list()).find(
          (entry) => entry.id === provider && entry.enabled,
        );
        const allowed =
          candidate !== undefined &&
          capabilityModelOptions(candidate, 'decision').some(
            (option) => option.value === `${provider}/${model}`,
          );
        if (!allowed) {
          throw new AppError('INVALID_INPUT', `模型「${provider}/${model}」未声明「决策模型」能力`);
        }
      }
      // 旧值要在任何写入之前取：写完后要靠它判断向量模型是否真的换了。
      const previous = (await deps.settings.get()).capabilityModels[capability];
      const apiKey = str(secrets.apiKey);
      if (apiKey !== undefined && apiKey.length > 0) await deps.providers.setKey(provider, apiKey);
      // 内置厂商实例可能尚不存在（providers.list 里的占位条目也可被选中）：
      // 先落地实例（预填预置对话模型）并把该模型补登记为声明能力，避免写出
      // 读路径会被置空的悬空引用（normalizeModelProviders 会清掉指向不存在
      // 实例的能力配置）。
      const settings = await deps.settings.get();
      if (isVendorId(provider)) {
        let instance = settings.modelProviders.find((p) => p.id === provider);
        let modelProviders = settings.modelProviders;
        if (instance === undefined) {
          instance = createInstanceFromTemplate(
            modelProviders.map((p) => p.id),
            provider,
          );
          modelProviders = [...modelProviders, instance];
        }
        const existing = instance.models.find((m) => m.id === model);
        if (
          existing === undefined ||
          !matchesCapabilitySlot(capability, existing.input, existing.output)
        ) {
          const merged = mergeModelForCapability(existing, capability, model);
          modelProviders = modelProviders.map((p) =>
            p.id === instance.id
              ? {
                  ...p,
                  models:
                    existing === undefined
                      ? [...p.models, merged]
                      : p.models.map((m) => (m.id === model ? merged : m)),
                }
              : p,
          );
        }
        await deps.settings.update({ modelProviders });
      }
      // 只改这一项能力：在最新设置上合并（兄弟能力的并发修改不被覆盖）。
      const latest = (await deps.settings.get()).capabilityModels;
      await deps.settings.update({
        capabilityModels: { ...latest, [capability]: { provider, model } },
      });
      // 换了厂商向量模型：旧模型记录的维度失效。生产装配经 memory 服务清维度并
      // 排队 memory_vec_rebuild（它读的是上面刚写好的最新设置）；精简装配没有
      // jobs 依赖，只清维度，不碰 source。
      if (
        capability === 'embedding' &&
        (previous?.provider !== provider || previous?.model !== model)
      ) {
        if (deps.embedding?.modelChanged !== undefined) {
          await deps.embedding.modelChanged();
        } else {
          const current = (await deps.settings.get()).embedding;
          if (current.dim !== null) {
            await deps.settings.update({ embedding: { ...current, dim: null } });
          }
        }
      }
    },
    needsSensitiveInput: async (item, proposed, current) => {
      const provider = str(proposed.provider) ?? str(current.values?.provider) ?? '';
      return provider.length === 0 || !(await keyed(provider));
    },
  };
}

// --- 联网检索 ---------------------------------------------------------------------

/** AdapterDeps.secrets 里的完整 key 池切片（单测窄桩缺池方法时返回 null）。 */
function keyPoolSecretsOf(secrets: AdapterDeps['secrets']): KeyPoolSecrets | null {
  if (
    typeof secrets.names === 'function' &&
    typeof secrets.getValue === 'function' &&
    typeof secrets.removeValue === 'function' &&
    typeof secrets.registerRedactValue === 'function'
  ) {
    return secrets as KeyPoolSecrets;
  }
  return null;
}

export function webSearchAdapter(deps: AdapterDeps): ItemAdapter {
  // 存在启用中的 Key（全部停用视为无可用 Key）；旧单 Key 纯文本值按一条启用
  // 条目读出，自然兼容。
  const keyed = async (provider: string): Promise<boolean> => {
    if (provider.length === 0) return false;
    if (!webSearchProviderSchema.safeParse(provider).success) return false;
    const pool = keyPoolSecretsOf(deps.secrets);
    if (pool === null) return deps.secrets.hasValue(`websearch:${provider}`);
    const entries = await readKeyPoolEntries(pool, `websearch:${provider}`);
    return entries.some((entry) => entry.enabled);
  };
  return {
    read: async () => {
      const provider = (await deps.settings.get()).webSearch.provider;
      if (provider === null) {
        return snapshot('unconfigured', { provider: '' }, '未配置', { apiKey: false });
      }
      const hasKey = await keyed(provider);
      return snapshot(
        hasKey ? 'configured' : 'partial',
        { provider },
        hasKey ? provider : `${provider}（缺 API Key）`,
        { apiKey: hasKey },
      );
    },
    options: async (field) => {
      if (field.name !== 'provider') return [];
      const options: SettingOption[] = [];
      for (const provider of webSearchProviderSchema.options) {
        options.push({
          value: provider,
          label: `${provider}${(await keyed(provider)) ? '' : '（未配 Key）'}`,
        });
      }
      return options;
    },
    normalize: async (_item, values) => {
      const provider = str(values.provider);
      if (provider === undefined) return { ok: true, values };
      return webSearchProviderSchema.safeParse(provider).success
        ? { ok: true, values: { ...values, provider } }
        : { ok: false, message: `检索供应商只能是 ${webSearchProviderSchema.options.join(' / ')}` };
    },
    write: async (_item, { next, secrets }) => {
      const parsed = webSearchProviderSchema.safeParse(str(next.provider));
      if (!parsed.success) throw new AppError('INVALID_INPUT', '需要选择检索供应商');
      const apiKey = str(secrets.apiKey);
      if (apiKey !== undefined && apiKey.length > 0) {
        // 追加到该供应商的 Key 池（不覆盖已有 Key；重复值不重复写入）。
        const pool = keyPoolSecretsOf(deps.secrets);
        if (pool !== null) await addKeyPoolEntry(pool, `websearch:${parsed.data}`, apiKey);
        else await deps.secrets.setValue(`websearch:${parsed.data}`, apiKey);
      }
      const latest = (await deps.settings.get()).webSearch;
      await deps.settings.update({ webSearch: { ...latest, provider: parsed.data } });
    },
    needsSensitiveInput: async (_item, proposed, current) =>
      !(await keyed(str(proposed.provider) ?? str(current.values?.provider) ?? '')),
  };
}

// --- 厂商与 Key -------------------------------------------------------------------

export function providerKeyAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const providers = await deps.providers.list();
      const keyedNames = providers
        .filter((provider) => provider.hasKey)
        .map((p) => clean(p.name, 30));
      return keyedNames.length > 0
        ? snapshot('configured', { provider: '' }, `已接入：${keyedNames.join('、')}`, {
            apiKey: true,
          })
        : snapshot('unconfigured', { provider: '' }, '还没有接入任何模型厂商', { apiKey: false });
    },
    options: async (field) =>
      field.name === 'provider'
        ? (await deps.providers.list()).map((provider) => ({
            value: provider.id,
            label: provider.name,
          }))
        : [],
    write: async (_item, { next, secrets }) => {
      const provider = str(next.provider) ?? '';
      const apiKey = str(secrets.apiKey) ?? '';
      if (provider.length === 0 || apiKey.length === 0) {
        throw new AppError('INVALID_INPUT', '需要选择供应商并填写 API Key');
      }
      await deps.providers.setKey(provider, apiKey);
      // 内置厂商：确保有实例（预填预置对话模型），之后设置页里登记/调整模型。
      if (isVendorId(provider)) {
        const latest = (await deps.settings.get()).modelProviders;
        if (!latest.some((p) => p.id === provider)) {
          await deps.settings.update({
            modelProviders: [
              ...latest,
              createInstanceFromTemplate(
                latest.map((p) => p.id),
                provider,
              ),
            ],
          });
        }
      }
    },
    needsSensitiveInput: async () => true,
  };
}

// --- 其他 settings 字段 -----------------------------------------------------------

export function launchAtLoginAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const enabled = (await deps.settings.get()).launchAtLogin;
      return snapshot('configured', { enabled }, enabled ? '已开启' : '已关闭');
    },
    normalize: async (_item, values) =>
      'enabled' in values && bool(values.enabled) === undefined
        ? { ok: false, message: 'enabled 应为 true / false' }
        : { ok: true, values },
    write: async (_item, { next }) => {
      const enabled = bool(next.enabled) ?? true;
      const previous = (await deps.settings.get()).launchAtLogin;
      await deps.settings.update({ launchAtLogin: enabled });
      if (previous !== enabled) deps.publish('platform.autostart', { enabled });
    },
  };
}

/**
 * D93 任务 Loop 设置：空转检测与软预算。schema 只做粗边界，这里做交叉校验
 * （stop > warn、window >= stop），越界不静默夹取。
 */
export function taskLoopAdapter(deps: AdapterDeps): ItemAdapter {
  const normalizeValues = (
    current: Settings['taskLoop'],
    values: SettingValues,
  ): NormalizeResult => {
    const next = { ...current };
    if ('idleGuardEnabled' in values) {
      const enabled = bool(values.idleGuardEnabled);
      if (enabled === undefined) {
        return { ok: false, message: '启用空转检测应为 true / false' };
      }
      next.idleGuardEnabled = enabled;
    }
    const numbers: Array<{
      key:
        | 'idleWarnAfter'
        | 'idleStopAfter'
        | 'idleWindowCalls'
        | 'tokenSoftBudget'
        | 'stallTimeoutMinutes'
        | 'maxWallMinutes';
      label: string;
      min: number;
      max: number;
    }> = [
      { key: 'idleWarnAfter', label: '提醒阈值', min: 2, max: 10 },
      { key: 'idleStopAfter', label: '中止阈值', min: 3, max: 20 },
      { key: 'idleWindowCalls', label: '检测窗口', min: 3, max: 50 },
      { key: 'tokenSoftBudget', label: 'token 软预算', min: 0, max: 10_000_000 },
      { key: 'stallTimeoutMinutes', label: '无活动超时', min: 0, max: 120 },
      { key: 'maxWallMinutes', label: '最长运行', min: 0, max: 1_440 },
    ];
    for (const entry of numbers) {
      if (!(entry.key in values)) continue;
      const parsed = intIn(values[entry.key], entry.min, entry.max);
      if (parsed === undefined) {
        return { ok: false, message: `${entry.label}应为 ${entry.min}–${entry.max} 的整数` };
      }
      next[entry.key] = parsed;
    }
    if (next.idleStopAfter <= next.idleWarnAfter) {
      return { ok: false, message: '中止阈值必须大于提醒阈值' };
    }
    if (next.idleWindowCalls < next.idleStopAfter) {
      return { ok: false, message: '检测窗口不能小于中止阈值' };
    }
    if (next.stallTimeoutMinutes !== 0 && next.stallTimeoutMinutes < 10) {
      return { ok: false, message: '无活动超时应为 0（关闭）或 10–120 分钟' };
    }
    return { ok: true, values: next };
  };

  return {
    read: async () => {
      const taskLoop = (await deps.settings.get()).taskLoop;
      const summary = [
        taskLoop.idleGuardEnabled
          ? `空转检测 ${taskLoop.idleWarnAfter}/${taskLoop.idleStopAfter}/${taskLoop.idleWindowCalls}`
          : '空转检测已关闭',
        `软预算 ${taskLoop.tokenSoftBudget > 0 ? taskLoop.tokenSoftBudget : '不限'}`,
        `无活动超时 ${taskLoop.stallTimeoutMinutes > 0 ? `${taskLoop.stallTimeoutMinutes} 分钟` : '关闭'}`,
        `最长运行 ${taskLoop.maxWallMinutes > 0 ? `${taskLoop.maxWallMinutes} 分钟` : '不限'}`,
      ].join('；');
      return snapshot('configured', { ...taskLoop }, summary);
    },
    normalize: async (_item, values) =>
      normalizeValues((await deps.settings.get()).taskLoop, values),
    write: async (_item, { next }) => {
      const normalized = normalizeValues((await deps.settings.get()).taskLoop, next);
      if (!normalized.ok) throw new AppError('INVALID_INPUT', normalized.message);
      await deps.settings.update({ taskLoop: normalized.values as Settings['taskLoop'] });
    },
    valuesWiden: () => false,
  };
}

/**
 * 任务并发上限（设置 → 通用 → 任务并发上限）：全局 / 本对话两个整数上限。
 * 越界不静默夹取（非法值直接报错）；运行时 TaskHost 现读，改完即时生效。
 */
export function taskConcurrencyAdapter(deps: AdapterDeps): ItemAdapter {
  const normalizeValues = (
    current: Settings['taskConcurrency'],
    values: SettingValues,
  ): NormalizeResult => {
    const next = { ...current };
    const numbers: Array<{ key: 'global' | 'perConversation'; label: string }> = [
      { key: 'global', label: '全局并发上限' },
      { key: 'perConversation', label: '本对话并发上限' },
    ];
    for (const entry of numbers) {
      if (!(entry.key in values)) continue;
      const parsed = intIn(values[entry.key], TASK_CONCURRENCY_MIN, TASK_CONCURRENCY_MAX);
      if (parsed === undefined) {
        return {
          ok: false,
          message: `${entry.label}应为 ${TASK_CONCURRENCY_MIN}–${TASK_CONCURRENCY_MAX} 的整数`,
        };
      }
      next[entry.key] = parsed;
    }
    return { ok: true, values: next };
  };

  return {
    read: async () => {
      const concurrency = (await deps.settings.get()).taskConcurrency;
      return snapshot(
        'configured',
        { ...concurrency },
        `全局 ${concurrency.global}；本对话 ${concurrency.perConversation}`,
      );
    },
    normalize: async (_item, values) =>
      normalizeValues((await deps.settings.get()).taskConcurrency, values),
    write: async (_item, { next }) => {
      const normalized = normalizeValues((await deps.settings.get()).taskConcurrency, next);
      if (!normalized.ok) throw new AppError('INVALID_INPUT', normalized.message);
      await deps.settings.update({
        taskConcurrency: normalized.values as Settings['taskConcurrency'],
      });
    },
    valuesWiden: () => false,
  };
}

/** 默认任务执行引擎（settings.defaultTaskAgentId；'' = 内置智能体）。 */
export function defaultTaskEngineAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const agent = (await deps.settings.get()).defaultTaskAgentId;
      return agent.length > 0
        ? snapshot('configured', { agent }, `任务默认由外部智能体执行（${clean(agent, 40)}）`)
        : snapshot('unconfigured', { agent: '' }, '内置智能体');
    },
    options: async () =>
      (deps.agentCatalog?.() ?? []).map((entry) => ({ value: entry.id, label: clean(entry.name) })),
    normalize: async (_item, values) => {
      const agent = str(values.agent);
      if (agent === undefined || agent.length === 0) return { ok: true, values };
      return (deps.agentCatalog?.() ?? []).some((entry) => entry.id === agent)
        ? { ok: true, values }
        : { ok: false, message: `智能体「${clean(agent)}」不在目录中` };
    },
    write: async (_item, { next }) => {
      await deps.settings.update({ defaultTaskAgentId: str(next.agent) ?? '' });
    },
  };
}

export function externalAgentsAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    // 按智能体寻址（focus.agent）：值是「这一个智能体是否启用」；概况列出全部已启用的。
    // 不给 focus 时值是「已启用的全部智能体」（排序后以逗号连接），CAS 覆盖整个集合。
    read: async (_item, _target, focus) => {
      const agents = (await deps.settings.get()).agents;
      const enabled = Object.entries(agents)
        .filter(([, value]) => value.enabled)
        .map(([id]) => id)
        .sort();
      const summary =
        enabled.length > 0
          ? `已启用：${enabled.map((id) => clean(id, 30)).join('、')}`
          : '没有启用的外部智能体';
      const status = enabled.length > 0 ? 'configured' : 'unconfigured';
      const focused = str(focus?.agent);
      if (focused !== undefined && focused.length > 0) {
        const on = agents[focused]?.enabled === true;
        const model = agents[focused]?.model ?? '';
        return snapshot(
          on ? 'configured' : status === 'configured' ? 'partial' : 'unconfigured',
          { agent: focused, enabled: on, model },
          model.length > 0 ? `${summary} · 默认模型 ${clean(model, 40)}` : summary,
          {
            login: on,
          },
        );
      }
      return snapshot(status, { agent: enabled.join(','), enabled: enabled.length > 0 }, summary, {
        login: enabled.length > 0,
      });
    },
    options: async (field) =>
      field.options === 'agents'
        ? (deps.agentCatalog?.() ?? []).map((entry) => ({
            value: entry.id,
            label: clean(entry.name),
          }))
        : staticOptions(field),
    normalize: async (_item, values) => {
      const next = { ...values };
      if ('model' in next && typeof next.model === 'string') next.model = next.model.trim();
      return { ok: true, values: next };
    },
    write: async (_item, { next }) => {
      const agent = str(next.agent) ?? '';
      if (agent.length === 0) throw new AppError('INVALID_INPUT', '需要选择智能体');
      if (!(deps.agentCatalog?.() ?? []).some((entry) => entry.id === agent)) {
        throw new AppError('INVALID_INPUT', `智能体「${clean(agent)}」不在目录中`);
      }
      // 只改这一个智能体的 enabled / 默认模型（installedVersion / source 由 core 的 agents.* 维护）。
      const latest = (await deps.settings.get()).agents;
      const previous = latest[agent] ?? {
        enabled: false,
        source: 'managed' as const,
        loadUserConfig: false,
        reuseLocalAuth: false,
        model: '',
      };
      const model = str(next.model);
      await deps.settings.update({
        agents: {
          ...latest,
          [agent]: {
            ...previous,
            enabled: bool(next.enabled) ?? true,
            ...(model !== undefined ? { model } : {}),
          },
        },
      });
    },
    // 登录由用户在卡片里完成：一律需要用户自己操作。
    needsSensitiveInput: async () => true,
  };
}

export function taintGuardAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const enabled = (await deps.settings.get()).apps.taintGuard;
      return snapshot('configured', { enabled }, enabled ? '已开启' : '已关闭');
    },
    write: async (_item, { next }) => {
      const latest = (await deps.settings.get()).apps;
      await deps.settings.update({
        apps: { ...latest, taintGuard: bool(next.enabled) ?? latest.taintGuard },
      });
    },
    valuesWiden: (_item, _before, proposed) => bool(proposed.enabled) === false,
  };
}

export function unattendedAdapter(deps: AdapterDeps, kind: 'enable' | 'disable'): ItemAdapter {
  const state = async (): Promise<UnattendedState | null> =>
    (await deps.unattended?.effective()) ?? null;
  return {
    read: async () => {
      const current = await state();
      if (current === null) return snapshot('unknown', null, '状态未知');
      const values = { enabled: current.enabled };
      return snapshot(
        kind === 'enable' ? (current.enabled ? 'configured' : 'unconfigured') : 'configured',
        values,
        current.enabled ? '无人值守进行中' : '未开启无人值守',
      );
    },
    // 开启只能由用户在设置页亲手完成（风险确认在组件里）；关闭可以由宿主执行。
    ...(kind === 'disable'
      ? {
          write: async () => {
            if (deps.unattended === undefined)
              throw new AppError('NOT_IMPLEMENTED', '无人值守服务未就绪');
            await deps.unattended.disable('用户在设置卡上关闭');
          },
        }
      : {}),
  };
}

// --- P1：模型并发、本地向量、Bot 配置片段 -------------------------------------------

export function concurrencyAdapter(deps: AdapterDeps): ItemAdapter {
  // 每家厂商并发上限：任意 ≥1 的整数（不设上界）；键空间与 `providerConcurrency` 一致：
  // default、已接入的厂商 id、外部智能体（`agent:{id}`）。
  const knownConcurrencyProvider = async (provider: string): Promise<boolean> =>
    provider.length === 0 ||
    provider === 'default' ||
    (await deps.providers.list()).some((entry) => entry.id === provider) ||
    (provider.startsWith('agent:') &&
      (deps.agentCatalog?.() ?? []).some((entry) => `agent:${entry.id}` === provider));
  return {
    read: async () => {
      const concurrency = (await deps.settings.get()).providerConcurrency;
      const limit = concurrency.default;
      return snapshot('configured', { provider: 'default', limit }, `默认每家 ${limit} 个并发`);
    },
    options: async (field) =>
      field.name === 'provider'
        ? [
            { value: 'default', label: '默认（每家厂商）' },
            ...(await deps.providers.list()).map((provider) => ({
              value: provider.id,
              label: clean(provider.name),
            })),
          ]
        : staticOptions(field),
    normalize: async (_item, values) => {
      if ('limit' in values && intAtLeast(values.limit, 1) === undefined) {
        return { ok: false, message: 'limit 应为 ≥1 的整数' };
      }
      if ('provider' in values) {
        const provider = str(values.provider) ?? '';
        if (!(await knownConcurrencyProvider(provider))) {
          return {
            ok: false,
            message: `没有已接入的厂商「${clean(provider, 40)}」：provider 填 default 或 settings_read 给出的厂商 id`,
          };
        }
        return { ok: true, values: { ...values, provider } };
      }
      return { ok: true, values };
    },
    write: async (_item, { next }) => {
      const limit = intAtLeast(next.limit, 1);
      if (limit === undefined) {
        throw new AppError('INVALID_INPUT', 'limit 应为 ≥1 的整数');
      }
      const provider = str(next.provider) ?? 'default';
      // 写锁里再核对一次：只给已接入的厂商写上限，不让任意字符串进 providerConcurrency。
      if (!(await knownConcurrencyProvider(provider))) {
        throw new AppError('INVALID_INPUT', `没有已接入的厂商「${clean(provider, 40)}」`);
      }
      const latest = (await deps.settings.get()).providerConcurrency;
      await deps.settings.update({
        providerConcurrency:
          provider.length === 0 || provider === 'default'
            ? { ...latest, default: limit }
            : { ...latest, [provider]: limit },
      });
    },
  };
}

export function embeddingLocalAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const source = (await deps.settings.get()).embedding.source;
      return source === ''
        ? snapshot('unconfigured', { source: '' }, '未配置（记忆检索退化为全文搜索）')
        : snapshot('configured', { source }, source === 'local' ? '本地模型' : '厂商接口');
    },
    normalize: async (_item, values) => {
      if (!('source' in values)) return { ok: true, values };
      const source = str(values.source) ?? '';
      return source === 'local' || source === 'provider'
        ? { ok: true, values: { ...values, source } }
        : { ok: false, message: 'source 应为 local（本地模型）或 provider（厂商接口）' };
    },
    write: async (_item, { next }) => {
      const source = str(next.source);
      if (source !== 'local' && source !== 'provider') {
        throw new AppError('INVALID_INPUT', '需要选择本地模型或厂商接口');
      }
      if (deps.embedding !== undefined) {
        await deps.embedding.configure({ source });
        return;
      }
      const current = (await deps.settings.get()).embedding;
      await deps.settings.update({ embedding: { ...current, source } });
    },
  };
}

export function browserProfileAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const profileId = await botField(deps, target, (bot) => bot.profile.runtime.browser_profile);
      if (profileId === null) return snapshot('unknown', null, '员工不存在');
      if (profileId.length === 0) return snapshot('configured', { profile: '' }, '私有资料');
      const shared = (await deps.settings.get()).browserProfiles.find(
        (profile) => profile.id === profileId,
      );
      return snapshot(
        'configured',
        { profile: profileId },
        `共享资料「${clean(shared?.name ?? profileId, 30)}」`,
      );
    },
    options: async () => [
      { value: '', label: '私有资料' },
      ...(await deps.settings.get()).browserProfiles.map((profile) => ({
        value: profile.id,
        label: clean(profile.name),
      })),
    ],
    normalize: async (_item, values) =>
      'profile' in values && str(values.profile) === undefined && typeof values.profile !== 'string'
        ? { ok: false, message: 'profile 应为资料 id，空串表示私有资料' }
        : { ok: true, values },
    // 资料是否存在由 `botProfiles.apply` 的 `assertSelectable` 校验（与 bots.update 同一处）。
    write: async (_item, { next }, target) => {
      const profile = str(next.profile) ?? '';
      return await writeRuntime(deps, target, (runtime) => ({
        ...runtime,
        browser_profile: profile,
      }));
    },
  };
}

/**
 * 共享浏览器资料的新建。没有 focus 时回有几份；focus 里有 `name` 时，已有同名资料回
 * `{ name }` 且 configured（再建一个同名的不出卡），还没有回空名称、unconfigured。
 * 快照不带资料 id。不提供 write——组件走 `browserProfiles.create`，服务读当前列表再追加
 * （`newId` + `cleanName`）。写锁里整表替换会丢掉这段，也可能覆盖刚建的另一条资料。
 * 重命名要资料 id，目录里没有这个字段；清除和删除会把挂在上面的 Bot 退回私有资料并中断任务，
 * 都留在设置页。
 */
export function browserSharedProfilesAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, _target, focus) => {
      const profiles = (await deps.settings.get()).browserProfiles;
      const name = str(focus?.name);
      if (name === undefined || name.length === 0) {
        return snapshot(
          profiles.length === 0 ? 'unconfigured' : 'configured',
          null,
          profiles.length === 0 ? '还没有共享浏览器资料' : `有 ${profiles.length} 份共享资料`,
        );
      }
      const existing = profiles.find((profile) => profile.name === name);
      if (existing === undefined) {
        return snapshot('unconfigured', { name: '' }, '还没有这份共享资料');
      }
      return snapshot('configured', { name }, `已有共享资料「${clean(name, 40)}」`);
    },
  };
}

export function networkAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const runtime = await botField(deps, target, (bot) => bot.profile.runtime);
      if (runtime === null) return snapshot('unknown', null, '员工不存在');
      const label =
        { none: '不联网', allowlist: '白名单', open: '开放' }[runtime.network_policy] ??
        runtime.network_policy;
      return snapshot(
        'configured',
        {
          policy: runtime.network_policy,
          allowlist: runtime.network_allowlist.map((domain) => clean(domain, 100)),
        },
        label,
      );
    },
    normalize: async (_item, values) => {
      const next = { ...values };
      if ('policy' in next) {
        const policy = str(next.policy);
        if (policy !== 'none' && policy !== 'allowlist' && policy !== 'open') {
          return { ok: false, message: 'policy 应为 none / allowlist / open' };
        }
        next.policy = policy;
      }
      if ('allowlist' in next) {
        const allowlist = asStringList(next.allowlist);
        if (allowlist === undefined) return { ok: false, message: 'allowlist 应为域名列表' };
        next.allowlist = allowlist;
      }
      return { ok: true, values: next };
    },
    write: async (_item, { next }, target) => {
      const policy = str(next.policy);
      if (policy !== 'none' && policy !== 'allowlist' && policy !== 'open') {
        throw new AppError('INVALID_INPUT', '需要选择网络策略');
      }
      // 白名单只在「白名单」策略下可见（卡片与右栏都只在这一档露出输入框）：别的策略下保持已存的
      // 白名单不动，不存用户在卡上看不到的域名——否则之后切到白名单时它们会悄悄生效。
      const allowlist = policy === 'allowlist' ? (asStringList(next.allowlist) ?? []) : null;
      return await writeRuntime(deps, target, (runtime) => ({
        ...runtime,
        network_policy: policy,
        network_allowlist: allowlist ?? runtime.network_allowlist,
      }));
    },
    // 放开网络、或给出任何一个现在没有的域名，都是放宽（与策略无关：策略不是白名单时域名虽然不
    // 生效，也会在之后切到白名单时生效）。看不出方向由宿主按放宽处理。
    valuesWiden: (_item, before, proposed) => {
      const beforePolicy = str(before?.policy) ?? 'none';
      const nextPolicy = str(proposed.policy) ?? beforePolicy;
      if ((NETWORK_RANK[nextPolicy] ?? 0) > (NETWORK_RANK[beforePolicy] ?? 0)) return true;
      if (!('allowlist' in proposed)) return false;
      const nextList = asStringList(proposed.allowlist);
      if (nextList === undefined) return true;
      const known = new Set(asStringList(before?.allowlist) ?? []);
      return nextList.some((domain) => !known.has(domain));
    },
  };
}

export function botMcpAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const ids = await botField(deps, target, (bot) => bot.profile.runtime.mcp_server_ids);
      if (ids === null) return snapshot('unknown', null, '员工不存在');
      return snapshot(
        ids.length > 0 ? 'configured' : 'unconfigured',
        { servers: [...ids] },
        `启用 ${ids.length} 个 MCP 服务`,
      );
    },
    options: async () =>
      (await deps.settings.get()).mcpServers
        .filter((server) => server.enabled !== false)
        .map((server) => ({ value: server.id, label: clean(server.name) })),
    normalize: async (_item, values) => {
      if (!('servers' in values)) return { ok: true, values };
      const servers = asStringList(values.servers);
      return servers === undefined
        ? { ok: false, message: 'servers 应为 MCP 服务 id 列表' }
        : { ok: true, values: { ...values, servers } };
    },
    write: async (_item, { next }, target) => {
      const servers = asStringList(next.servers);
      if (servers === undefined) throw new AppError('INVALID_INPUT', '需要给出 MCP 服务列表');
      const known = new Set(
        (await deps.settings.get()).mcpServers
          .filter((server) => server.enabled !== false)
          .map((server) => server.id),
      );
      const current = (await requireBot(deps, target)).profile.runtime.mcp_server_ids;
      for (const id of current) known.add(id);
      const unknown = servers.find((id) => !known.has(id));
      if (unknown !== undefined) {
        throw new AppError('INVALID_INPUT', `没有已安装的 MCP 服务「${clean(unknown)}」`);
      }
      return await writeRuntime(deps, target, (runtime) => ({
        ...runtime,
        mcp_server_ids: servers,
      }));
    },
  };
}

export function botAppsAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const ids = await botField(deps, target, (bot) => bot.profile.runtime.app_connection_ids);
      if (ids === null) return snapshot('unknown', null, '员工不存在');
      return snapshot(
        ids.length > 0 ? 'configured' : 'unconfigured',
        { connections: [...ids] },
        `授权了 ${ids.length} 个连接`,
      );
    },
    options: async (field) => {
      if (field.options !== 'connections' || deps.appConnections === undefined) return [];
      return (await deps.appConnections.list()).map((row) => ({
        value: row.id,
        label: clean(row.label.length > 0 ? row.label : row.connectorId),
      }));
    },
    normalize: async (_item, values) => {
      if (!('connections' in values)) return { ok: true, values };
      const connections = asStringList(values.connections);
      return connections === undefined
        ? { ok: false, message: 'connections 应为连接 id 列表' }
        : { ok: true, values: { ...values, connections } };
    },
    write: async (_item, { next }, target) => {
      const connections = asStringList(next.connections);
      if (connections === undefined) throw new AppError('INVALID_INPUT', '需要给出连接列表');
      const rows = await deps.appConnections?.list();
      // 模型常把目录 slug（如 cloudflare）填进 connections。能唯一对上已连接账号时解析成
      // 连接 id，并追加到现有授权上；全是连接 id 时仍按完整名单替换。
      let ids = connections;
      if (rows !== undefined) {
        const bot = await requireBot(deps, target);
        const interpreted = interpretAppConnectionSelection(
          bot.profile.runtime.app_connection_ids,
          connections,
          rows,
        );
        if (!interpreted.ok) {
          throw new AppError(
            'INVALID_INPUT',
            interpreted.reason === 'ambiguous'
              ? `「${interpreted.connectionId}」对应多个账号，请选择具体的一个`
              : `连接 ${interpreted.connectionId} 不存在或已删除`,
            { connectionId: interpreted.connectionId },
          );
        }
        ids = interpreted.ids;
      }
      return await writeRuntime(deps, target, (runtime) => ({
        ...runtime,
        app_connection_ids: ids,
      }));
    },
  };
}

/**
 * D145 M2：这个 Bot 的 codemode 开关（任务面脚本化工具调用）。缺省开（任务面
 * 开、对话轮不注册——O2，本字段只影响任务面）。嵌套调用走同一套工具管线
 * （审批 / 写域 / 认领 / 台账照旧），开关不改变权限面，不算放权。
 */
export function botCodemodeAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const enabled = await botField(deps, target, (bot) => bot.profile.runtime.codemode_enabled);
      if (enabled === null) return snapshot('unknown', null, '员工不存在');
      return snapshot(
        'configured',
        { enabled },
        enabled ? '任务里可用脚本批量调用工具' : '已关闭（只按单次工具调用执行任务）',
      );
    },
    normalize: async (_item, values) => {
      if (!('enabled' in values)) return { ok: true, values };
      const enabled = bool(values.enabled);
      return enabled === undefined
        ? { ok: false, message: 'enabled 应为布尔值' }
        : { ok: true, values: { ...values, enabled } };
    },
    write: async (_item, { next }, target) => {
      const enabled = bool(next.enabled);
      if (enabled === undefined) throw new AppError('INVALID_INPUT', '需要给出 enabled 开关值');
      return await writeRuntime(deps, target, (runtime) => ({
        ...runtime,
        codemode_enabled: enabled,
      }));
    },
  };
}

export function botAgentAdapter(deps: AdapterDeps): ItemAdapter {
  /** runtime.agent.id → 卡片的三态 engine 值。 */
  const engineOf = (id: string): 'default' | 'builtin' | 'agent' =>
    id === 'builtin' ? 'builtin' : id.length > 0 ? 'agent' : 'default';
  return {
    read: async (_item, target) => {
      const agent = await botField(deps, target, (bot) => bot.profile.runtime.agent);
      if (agent === null) return snapshot('unknown', null, '员工不存在');
      const engine = engineOf(agent.id);
      const values = {
        engine,
        agent: engine === 'agent' ? agent.id : '',
        model: agent.model,
        permission: agent.permission,
      };
      return engine === 'default'
        ? snapshot(
            'configured',
            values,
            `跟随应用默认（${((await deps.settings.get()).defaultTaskAgentId ?? '').length > 0 ? '外部智能体' : '内置智能体'}）`,
          )
        : engine === 'builtin'
          ? snapshot('configured', values, '内置智能体')
          : snapshot('configured', values, `外部智能体 ${clean(agent.id, 30)}`);
    },
    options: async (field, _item, target) => {
      if (field.name === 'agent') {
        return (deps.agentCatalog?.() ?? []).map((entry) => ({
          value: entry.id,
          label: clean(entry.name),
        }));
      }
      if (field.name === 'model') {
        const bot = target.botId !== null ? await deps.bots.get(target.botId) : null;
        const id = bot?.profile.runtime.agent.id ?? '';
        if (engineOf(id) === 'agent') {
          const options = id.length > 0 ? (deps.agentOptions?.(id) ?? null) : null;
          return (options?.models ?? []).map((model) => ({
            value: model.value,
            label:
              model.description.length > 0
                ? `${clean(model.name, 40)}（${clean(model.description, 60)}）`
                : clean(model.name, 40),
          }));
        }
        // 内置引擎的任务模型：内置对话模型列表。
        return await chatModelOptionsOf(deps);
      }
      return staticOptions(field);
    },
    normalize: async (_item, values) => {
      const next = { ...values };
      if ('engine' in next) {
        const engine = str(next.engine);
        if (engine !== 'default' && engine !== 'builtin' && engine !== 'agent') {
          return { ok: false, message: 'engine 应为 default / builtin / agent' };
        }
        next.engine = engine;
      }
      if ('permission' in next) {
        const permission = str(next.permission);
        if (permission !== 'read_only' && permission !== 'ask' && permission !== 'workspace') {
          return { ok: false, message: 'permission 应为 read_only / ask / workspace' };
        }
        next.permission = permission;
      }
      if ('agent' in next && typeof next.agent === 'string') next.agent = next.agent.trim();
      if ('model' in next && typeof next.model === 'string') next.model = next.model.trim();
      return { ok: true, values: next };
    },
    write: async (_item, { next }, target) => {
      const bot = await requireBot(deps, target);
      const current = bot.profile.runtime.agent;
      const engine = str(next.engine) ?? engineOf(current.id);
      // 换成另一个外部智能体时的实验开关与目录校验在 `botProfiles.apply` 里（与 bots.update 同一处）。
      if (engine === 'default') {
        return await writeRuntime(deps, target, (runtime) => ({
          ...runtime,
          agent: { id: '', model: '', effort: '', permission: 'workspace', capabilities: null },
        }));
      }
      if (engine === 'builtin') {
        const model = str(next.model) ?? (engineOf(current.id) === 'builtin' ? current.model : '');
        return await writeRuntime(deps, target, (runtime) => ({
          ...runtime,
          agent: { id: 'builtin', model, effort: '', permission: 'workspace', capabilities: null },
        }));
      }
      const id = str(next.agent) ?? (engineOf(current.id) === 'agent' ? current.id : '');
      const permission = str(next.permission) ?? current.permission;
      if (permission !== 'read_only' && permission !== 'ask' && permission !== 'workspace') {
        throw new AppError('INVALID_INPUT', '权限档位无效');
      }
      const sameAgent = id === current.id;
      return await writeRuntime(deps, target, (runtime) => ({
        ...runtime,
        agent: {
          ...runtime.agent,
          id,
          model: str(next.model) ?? (sameAgent ? current.model : ''),
          effort: sameAgent ? current.effort : '',
          permission,
          capabilities: sameAgent ? current.capabilities : null,
        },
      }));
    },
    valuesWiden: (_item, before, proposed) => {
      const beforeEngine = str(before?.engine) ?? 'default';
      const nextEngine = str(proposed.engine) ?? beforeEngine;
      if (beforeEngine !== 'agent' && nextEngine === 'agent') return true;
      const beforePermission = str(before?.permission) ?? 'read_only';
      const nextPermission = str(proposed.permission) ?? beforePermission;
      if ((PERMISSION_RANK[nextPermission] ?? 0) > (PERMISSION_RANK[beforePermission] ?? 0)) {
        return true;
      }
      return false;
    },
  };
}

/**
 * 这个 Bot 的技能启停。条目说的是「这个 Bot」：只能启停 Bot 自己的（私有）技能。公共技能没有
 * 这个 Bot 的私有行，`skills.enable` / `disable` 会改公共行、对所有 Bot 生效——这里拒绝并说明
 * 去技能页管理，不让一张「这个 Bot」的卡改全局状态。快照带 `scope`（public / private）。
 */
export function botSkillsAdapter(deps: AdapterDeps): ItemAdapter {
  const listed = async (
    botId: string,
  ): Promise<ReadonlyArray<{ name: string; status: string; scope?: string }>> =>
    (await deps.skills?.list(botId)) ?? [];
  const isPublic = (skill: { scope?: string } | undefined): boolean => skill?.scope === 'public';
  const publicRefusal = (name: string): string =>
    `「${clean(name, 40)}」是公共技能，启停会影响所有员工，不能在这个员工的设置卡上改；请在技能页（扩展中心「Skills」）管理公共技能`;
  return {
    read: async (_item, target, focus) => {
      if (deps.skills === undefined || target.botId === null) {
        return snapshot('unknown', null, '状态未知');
      }
      const skills = await listed(target.botId);
      const own = skills.filter((skill) => !isPublic(skill));
      const enabled = own.filter((skill) => skill.status === 'active').map((skill) => skill.name);
      const publicCount = skills.length - own.length;
      const summary = [
        enabled.length > 0
          ? `自己的技能启用 ${enabled.length} 个`
          : own.length > 0
            ? '自己的技能都没有启用'
            : '没有自己的技能',
        ...(publicCount > 0 ? [`另有 ${publicCount} 个公共技能（在技能页管理）`] : []),
      ].join('；');
      const focused = str(focus?.skill);
      if (focused !== undefined && focused.length > 0) {
        const skill = skills.find((entry) => entry.name === focused);
        const on = skill?.status === 'active';
        const scope = skill === undefined ? '' : isPublic(skill) ? 'public' : 'private';
        return snapshot(
          on ? 'configured' : 'unconfigured',
          { skill: focused, enabled: on, scope },
          scope === 'public'
            ? `「${clean(focused, 40)}」是公共技能（${on ? '已启用' : '已停用'}，所有员工共用）`
            : summary,
        );
      }
      return snapshot(own.length > 0 ? 'configured' : 'unconfigured', null, summary);
    },
    options: async (_field, _item, target) =>
      target.botId === null
        ? []
        : (await listed(target.botId)).map((skill) => ({
            value: skill.name,
            label: isPublic(skill)
              ? `${clean(skill.name)}（公共技能，只能在技能页管理）`
              : clean(skill.name),
          })),
    normalize: async (_item, values, target) => {
      if ('enabled' in values && bool(values.enabled) === undefined) {
        return { ok: false, message: 'enabled 应为 true / false' };
      }
      const name = str(values.skill);
      if (name !== undefined && name.length > 0 && target.botId !== null) {
        const skill = (await listed(target.botId)).find((entry) => entry.name === name);
        if (skill === undefined) {
          return { ok: false, message: `这个员工没有技能「${clean(name, 40)}」` };
        }
        if (isPublic(skill)) return { ok: false, message: publicRefusal(name) };
      }
      return { ok: true, values };
    },
    write: async (_item, { next }, target) => {
      if (deps.skills === undefined || target.botId === null) {
        throw new AppError('NOT_IMPLEMENTED', '技能服务未就绪');
      }
      const skill = str(next.skill);
      if (skill === undefined || skill.length === 0) {
        throw new AppError('INVALID_INPUT', '需要选择技能');
      }
      // 写锁里再查一次：读快照之后才变成公共技能（或私有行被删）时同样拒绝，不碰公共行。
      const row = (await listed(target.botId)).find((entry) => entry.name === skill);
      if (row === undefined) {
        throw new AppError('INVALID_INPUT', `这个员工没有技能「${clean(skill, 40)}」`);
      }
      if (isPublic(row)) throw new AppError('INVALID_INPUT', publicRefusal(skill));
      if (bool(next.enabled) === false) await deps.skills.disable(target.botId, skill);
      else await deps.skills.enable(target.botId, skill);
    },
  };
}

type CatalogPolicy = 'ask' | 'allow' | 'deny';

function catalogPolicyWord(value: unknown): CatalogPolicy | null {
  return value === 'ask' || value === 'allow' || value === 'deny' ? value : null;
}

/** 有效策略 → 目录词。停用是 deny；直接允许（含按风险档默认就是免审批）是 allow。 */
function catalogPolicyOf(tool: Pick<CatalogToolPolicyView, 'enabled' | 'approval'>): CatalogPolicy {
  if (!tool.enabled) return 'deny';
  return tool.approval === 'auto' ? 'allow' : 'ask';
}

/**
 * 放宽：改为直接允许，或把已禁用的工具重新启用。收紧（改为每次询问、停用）返回 false，可以预填。
 * 看不出方向（缺旧值、缺新值、不是目录词）按放宽。
 */
function toolPolicyWidens(before: SettingValues | null, proposed: SettingValues): boolean {
  const next = catalogPolicyWord(proposed.policy);
  const current = catalogPolicyWord(before?.policy);
  if (next === null || current === null) return true;
  if (next === 'allow' && current !== 'allow') return true;
  if (current === 'deny' && next !== 'deny') return true;
  return false;
}

/**
 * 连接的逐工具策略。只读：快照带上 `connection` 和 `tool`（user-only 会清空整份预填，卡片靠
 * before 定位是哪一条）。不提供 write——组件调用 `apps.connections.setToolPolicy`，策略变严时
 * 那条 RPC 会中断正在使用该连接的任务。
 */
export function toolPolicyAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, _target, focus) => {
      const rawConnection = str(focus?.connection);
      const rawTool = str(focus?.tool);
      const rows = (await deps.appConnections?.list()) ?? null;
      let connection = rawConnection;
      let connectorId: string | undefined;
      if (rawConnection !== undefined && rows !== null) {
        const hit = matchCatalogConnection(rawConnection, rows);
        if (hit.ok) {
          connection = hit.id;
          connectorId = rows.find((row) => row.id === hit.id)?.connectorId;
        }
      }
      const toolNames =
        rawTool === undefined
          ? []
          : [
              rawTool,
              ...(connectorId !== undefined && rawTool.startsWith(`app_${connectorId}_`)
                ? [rawTool.slice(`app_${connectorId}_`.length)]
                : []),
            ];
      const located: SettingValues = {};
      if (connection !== undefined && connection.length > 0) located.connection = connection;
      if (rawTool !== undefined && rawTool.length > 0) located.tool = toolNames[0] ?? rawTool;
      const hasTarget = located.connection !== undefined && located.tool !== undefined;
      if (!hasTarget) {
        return snapshot(
          'unknown',
          Object.keys(located).length > 0 ? located : null,
          '需要指定连接和工具',
        );
      }
      if (deps.appConnections === undefined) {
        return snapshot('unknown', located, '状态未知');
      }
      let found: CatalogToolPolicyView | null = null;
      let matchedTool = String(located.tool);
      for (const name of toolNames) {
        const candidate = await deps.appConnections.peekTool(String(located.connection), name);
        if (candidate !== null) {
          found = candidate;
          matchedTool = name;
          break;
        }
      }
      if (found === null) return snapshot('unconfigured', located, '没有这条工具');
      located.tool = matchedTool;
      const policy = catalogPolicyOf(found);
      const word = policy === 'allow' ? '直接允许' : policy === 'deny' ? '已禁用' : '每次询问';
      return snapshot('configured', { ...located, policy }, `「${clean(matchedTool, 40)}」${word}`);
    },
    options: async (field) => {
      if (field.options !== 'connections' || deps.appConnections === undefined) return [];
      return (await deps.appConnections.list()).map((row) => ({
        value: row.id,
        label: clean(row.label.length > 0 ? row.label : row.id),
      }));
    },
    valuesWiden: (_item, before, proposed) => toolPolicyWidens(before, proposed),
  };
}

/** The project conversation of this target, or null (not a project / no conversation). */
async function projectConversation(
  deps: AdapterDeps,
  target: SettingTargetRef,
): Promise<{
  title: string | null;
  type: string;
  goal?: string | null;
  leadBotId?: string | null;
} | null> {
  if (target.conversationId === null) return null;
  const conversation = (await deps.conversations?.get(target.conversationId)) ?? null;
  return conversation !== null && conversation.type === 'project' ? conversation : null;
}

export function projectTitleAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const conversation = await projectConversation(deps, target);
      if (conversation === null) {
        return snapshot('unknown', null, '该会话不是项目组');
      }
      const title = clean(conversation.title ?? '', 60);
      return snapshot('configured', { title }, title.length > 0 ? title : '（未命名）');
    },
    normalize: async (_item, values) => {
      if (!('title' in values)) return { ok: true, values };
      const title = str(values.title);
      return title !== undefined && title.length > 0
        ? { ok: true, values: { ...values, title } }
        : { ok: false, message: '项目名称不能为空' };
    },
    write: async (_item, { next }, target) => {
      const title = str(next.title);
      if (title === undefined || title.length === 0) {
        throw new AppError('INVALID_INPUT', '项目名称不能为空');
      }
      if (target.conversationId === null || deps.projects === undefined) {
        throw new AppError('NOT_IMPLEMENTED', '项目组服务未就绪');
      }
      await deps.projects.update(target.conversationId, { title });
    },
  };
}

export function projectGoalAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const conversation = await projectConversation(deps, target);
      if (conversation === null) {
        return snapshot('unknown', null, '该会话不是项目组');
      }
      const goal = clean(conversation.goal ?? '', 200);
      return snapshot('configured', { goal }, goal.length > 0 ? goal : '（未填写）');
    },
    normalize: async (_item, values) => {
      if (!('goal' in values)) return { ok: true, values };
      const goal = str(values.goal);
      return goal !== undefined && goal.length > 0
        ? { ok: true, values: { ...values, goal } }
        : { ok: false, message: '项目目标不能为空' };
    },
    write: async (_item, { next }, target) => {
      const goal = str(next.goal);
      if (goal === undefined || goal.length === 0) {
        throw new AppError('INVALID_INPUT', '项目目标不能为空');
      }
      if (target.conversationId === null || deps.projects === undefined) {
        throw new AppError('NOT_IMPLEMENTED', '项目组服务未就绪');
      }
      await deps.projects.update(target.conversationId, { goal });
    },
  };
}

export function projectMembersAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const conversation = await projectConversation(deps, target);
      if (conversation === null || target.conversationId === null) {
        return snapshot('unknown', null, '该会话不是项目组');
      }
      const ids = await deps.conversations?.memberBotIds?.(target.conversationId);
      if (ids === undefined) return snapshot('unknown', null, '状态未知');
      const names: string[] = [];
      for (const id of ids) {
        const bot = await deps.bots.get(id);
        names.push(clean(bot?.name ?? id, 30));
      }
      const summary = names.length === 0 ? '还没有成员' : clean(names.join('、'), SUMMARY_MAX);
      return snapshot('configured', { bots: [...ids] }, summary);
    },
    options: async () =>
      // 管家不加入项目组（D92 T1a）：可选项只有领域 Bot。
      ((await deps.bots.listActive?.()) ?? [])
        .filter((bot) => bot.systemRole !== 'butler')
        .map((bot) => ({ value: bot.id, label: clean(bot.name) })),
    // Bot 只能提议「拉谁进项目组」：建议值 = 现有成员 ∪ Bot 给的。移出成员只能由用户在卡上亲手
    // 取消勾选（卡片把「将移出」单独列出来），预填永远不会少掉现有成员。
    proposal: async (_item, values, current) => {
      if (!('bots' in values)) return values;
      const existing = Array.isArray(current.values?.bots)
        ? current.values.bots.filter((id): id is string => typeof id === 'string')
        : [];
      const proposed = asStringList(values.bots) ?? [];
      return { ...values, bots: [...new Set([...existing, ...proposed])] };
    },
  };
}

export function projectLeadAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const conversation = await projectConversation(deps, target);
      if (conversation === null || target.conversationId === null) {
        return snapshot('unknown', null, '该会话不是项目组');
      }
      const leadBotId = conversation.leadBotId ?? null;
      const name =
        leadBotId !== null ? ((await deps.bots.get(leadBotId))?.name ?? leadBotId) : null;
      return snapshot(
        'configured',
        leadBotId === null ? null : { botId: leadBotId },
        name ?? '（未设置）',
      );
    },
    options: async (_field, _item, target) => {
      if (target.conversationId === null) return [];
      const ids = (await deps.conversations?.memberBotIds?.(target.conversationId)) ?? [];
      // 选项 = 本项目成员（管家不加入项目组，天然不在成员里）。
      const options: SettingOption[] = [];
      for (const id of ids) {
        const bot = await deps.bots.get(id);
        if (bot?.systemRole === 'butler') continue;
        options.push({ value: id, label: clean(bot?.name ?? id) });
      }
      return options;
    },
    normalize: async (_item, values, target) => {
      if (!('botId' in values)) return { ok: true, values };
      const botId = str(values.botId);
      if (botId === undefined) return { ok: false, message: '缺少负责人 botId' };
      const bot = await deps.bots.get(botId);
      if (bot === null) return { ok: false, message: '负责的员工不存在' };
      if (bot.systemRole === 'butler') {
        return { ok: false, message: '管家不能当项目负责人' };
      }
      if (
        target.conversationId !== null &&
        !(await deps.conversations?.memberBotIds?.(target.conversationId))?.includes(botId)
      ) {
        return { ok: false, message: '负责人必须是项目组成员' };
      }
      return { ok: true, values: { ...values, botId } };
    },
    write: async (_item, { next }, target) => {
      const botId = str(next.botId);
      if (botId === undefined || botId.length === 0) {
        throw new AppError('INVALID_INPUT', '缺少负责人 botId');
      }
      if (target.conversationId === null || deps.projects === undefined) {
        throw new AppError('NOT_IMPLEMENTED', '项目组服务未就绪');
      }
      await deps.projects.setLead(target.conversationId, botId);
    },
  };
}

/** 保护规则快照里每类最多列几条（其余只计数）。 */
const PROTECT_PATTERNS_SHOWN = 20;
/** 每条规则形状的长度上限。 */
const PROTECT_PATTERN_MAX = 60;

function isAbsolutePattern(pattern: string): boolean {
  return pattern.startsWith('/') || pattern.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(pattern);
}

function stripPrefix(pattern: string, prefix: string): string | null {
  const normalized = prefix.replace(/[\\/]+$/, '');
  if (normalized.length === 0) return null;
  if (pattern === normalized) return '';
  for (const separator of ['/', '\\']) {
    if (pattern.startsWith(`${normalized}${separator}`)) {
      return pattern.slice(normalized.length + 1);
    }
  }
  return null;
}

/**
 * 一条保护规则的脱敏形状：工作目录下 → `<workdir>/…`，家目录下 → `~/…`，其余绝对路径只留最后一段
 * （`…/文件名`）；相对的 glob（`*.pem`、`.git/config`）原样。都过 `sanitizeDisplayText` 并截短。
 */
export function redactPathPattern(
  pattern: string,
  workdirRoot: string | null,
  homeDir: string | null,
): string {
  let shape = pattern;
  if (workdirRoot !== null) {
    const rest = stripPrefix(pattern, workdirRoot);
    if (rest !== null) shape = rest.length > 0 ? `<workdir>/${rest}` : '<workdir>';
  }
  if (shape === pattern && homeDir !== null) {
    const rest = stripPrefix(pattern, homeDir);
    if (rest !== null) shape = rest.length > 0 ? `~/${rest}` : '~';
  }
  if (shape === pattern && isAbsolutePattern(pattern)) {
    const segments = pattern.split(/[\\/]+/).filter((segment) => segment.length > 0);
    shape = `…/${segments.at(-1) ?? ''}`;
  }
  return clean(shape, PROTECT_PATTERN_MAX);
}

export function workdirRulesAdapter(deps: AdapterDeps, kind: 'rules' | 'ports'): ItemAdapter {
  return {
    read: async (_item, target) => {
      const workdir =
        target.workdirId !== null ? ((await deps.workdirs?.get(target.workdirId)) ?? null) : null;
      if (workdir === null) return snapshot('unknown', null, '当前对话没有绑定工作目录');
      if (kind === 'ports') {
        const ports = (workdir.allowedPorts ?? []).map(([from, to]) =>
          from === to ? `${from}` : `${from}-${to}`,
        );
        return snapshot(
          'configured',
          { ports },
          ports.length === 0 ? '不限制本机端口' : clean(ports.join('、'), SUMMARY_MAX),
        );
      }
      // 读也要脱敏（方案 §七）：规则可能写成本机绝对路径——只回条数和脱敏后的形状
      // （家目录 → `~`、工作目录 → `<workdir>`、其余绝对路径只留文件名），每条截短、条数封顶。
      const redact = (patterns: readonly string[]): string[] =>
        patterns
          .slice(0, PROTECT_PATTERNS_SHOWN)
          .map((pattern) =>
            redactPathPattern(pattern, workdir.path ?? null, deps.homeDir ?? homedir()),
          );
      const { denyRead, denyWrite } = workdir.protectRules;
      return snapshot(
        'configured',
        { denyRead: redact(denyRead), denyWrite: redact(denyWrite) },
        `禁止读取 ${denyRead.length} 条，禁止写入 ${denyWrite.length} 条`,
      );
    },
  };
}

/**
 * 放宽：从停用改为启用。停用（true → false）返回 false，可以预填。
 * 看不出方向（缺旧值、缺新值、不是布尔）按放宽。
 */
function mcpServerWidens(before: SettingValues | null, proposed: SettingValues): boolean {
  const next = bool(proposed.enabled);
  const current = bool(before?.enabled);
  if (next === undefined || current === undefined) return true;
  return current === false && next === true;
}

/**
 * 已安装 MCP 的启停。有 focus 时快照带上 `server` 和当前 `enabled`（user-only 会清空整份预填，
 * 卡片靠 before 定位是哪一个服务）；没有 focus 时仍回安装概要。
 *
 * 写入（D89 审查修复）：在写锁里读**最新**的 `mcpServers`，只改这一个服务的 `enabled`（兄弟服务、
 * `toolPolicies`、并发新增的服务都不动，CAS 比对 `enabled`），锁外再用 `mcpRevocationsBetween`
 * 收回授权（停用正在用的服务会中断任务，与 `settings.update` 同一套）。启停不改 URL / 认证方式，
 * 所以不需要 `reconcileServers`。卡片的组件经 `settings.items.apply` 走这里，不再从渲染层缓存
 * 整表提交 `settings.update`。启用（放宽）仍是 user-only：只有用户在卡上亲手点才会写。
 */
export function mcpServersAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, _target, focus) => {
      const servers = (await deps.settings.get()).mcpServers;
      const enabledCount = servers.filter((server) => server.enabled === true).length;
      const overview =
        servers.length === 0
          ? '没有安装 MCP 服务'
          : `已安装 ${servers.length} 个，启用 ${enabledCount} 个`;
      const serverId = str(focus?.server);
      if (serverId === undefined || serverId.length === 0) {
        return snapshot(servers.length === 0 ? 'unconfigured' : 'configured', null, overview);
      }
      const server = servers.find((entry) => entry.id === serverId);
      if (server === undefined) {
        return snapshot('unconfigured', { server: serverId }, '没有这个 MCP 服务');
      }
      const on = server.enabled === true;
      return snapshot(
        on ? 'configured' : 'unconfigured',
        { server: serverId, enabled: on },
        `「${clean(server.name, 40)}」${on ? '已启用' : '已停用'}`,
      );
    },
    options: async (field) => {
      if (field.options !== 'mcp-servers') return [];
      return (await deps.settings.get()).mcpServers.map((server) => ({
        value: server.id,
        label: clean(server.name),
      }));
    },
    normalize: async (_item, values) => {
      if (!('server' in values)) return { ok: true, values };
      const serverId = str(values.server) ?? '';
      return (await deps.settings.get()).mcpServers.some((server) => server.id === serverId)
        ? { ok: true, values: { ...values, server: serverId } }
        : { ok: false, message: `没有已安装的 MCP 服务「${clean(serverId)}」` };
    },
    write: async (_item, { next }) => {
      const revoke = deps.mcpServers;
      if (revoke === undefined) throw new AppError('NOT_IMPLEMENTED', 'MCP 模块未就绪');
      const serverId = str(next.server) ?? '';
      const enabled = bool(next.enabled);
      if (serverId.length === 0 || enabled === undefined) {
        throw new AppError('INVALID_INPUT', '需要指定 MCP 服务和启用状态');
      }
      const previous = (await deps.settings.get()).mcpServers;
      if (!previous.some((server) => server.id === serverId)) {
        throw new AppError('INVALID_INPUT', `没有已安装的 MCP 服务「${clean(serverId)}」`);
      }
      const updated = previous.map((server) =>
        server.id === serverId ? { ...server, enabled } : server,
      );
      await deps.settings.update({ mcpServers: updated });
      return { afterUnlock: () => revoke.revokeChanges(previous, updated) };
    },
    valuesWiden: (_item, before, proposed) => mcpServerWidens(before, proposed),
  };
}

/**
 * 工具链只读概要。目录没有字段，快照 `values` 保持 null，也不放安装记录 id。
 * 已安装：`status === 'installed'` 的安装行，加上检测为可用的系统项。
 * 失败或缺失：`status === 'failed'` 的安装行，加上检测为不可用的系统项。
 * 正在安装、已卸载不计入。没有失败或缺失时 `configured`（「我已设置好」才能通过）；
 * 有问题时，已经有安装为 `partial`，一项都没有为 `unconfigured`。
 * 不提供 write：安装仍走环境审批，重新检测和重装由组件自己调原来的 RPC。
 */
export function environmentToolchainsAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const environment = deps.environment;
      if (environment === undefined) return snapshot('unconfigured', null, '还看不到工具链状态');
      let installed = 0;
      let problems = 0;
      for (const row of await environment.listInstalls()) {
        if (row.status === 'installed') installed += 1;
        else if (row.status === 'failed') problems += 1;
      }
      for (const system of environment.systemStatuses()) {
        if (system.available) installed += 1;
        else problems += 1;
      }
      const status = problems > 0 ? (installed > 0 ? 'partial' : 'unconfigured') : 'configured';
      return snapshot(status, null, `已安装 ${installed} 项，失败或缺失 ${problems} 项`);
    },
  };
}

/**
 * 沙箱只读概要。目录没有字段，快照 `values` 保持 null。
 * 只读最近一次可用性：还没检测过是 `unknown`（「还没检测过沙箱」）；
 * 可用为 `configured`，不可用为 `unconfigured`（沙箱仍不可用时「我已设置好」核对不过）。
 * 不放 fixHint、本机路径或修复命令。不提供 write：重新检测和准备向导留在组件。
 */
export function environmentSandboxAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const last = deps.sandbox?.lastAvailability() ?? null;
      if (last === null) return snapshot('unknown', null, '还没检测过沙箱');
      return last.available
        ? snapshot('configured', null, '沙箱可用')
        : snapshot('unconfigured', null, '沙箱不可用');
    },
  };
}

/**
 * 命令白名单只读概要。目录没有字段，快照 `values` 保持 null，不放条目 id 或命令模式。
 *
 * 状态恒为 `unknown`：Bot 要的是「某一条命令能不能免审批」，名单里有没有启用的条目（内置条目
 * 默认就是启用的）说明不了这件事。所以：
 * - 任务里 `required:true` 不会因为「已配置」直接放行（只有 `configured` 才会）；
 * - 「已经是想要的值」的短路也不会命中；
 * - 用户点「我已设置好」按用户所说结卡（无法核对）；打开对话时的自动核对（`auto`）只在名单
 *   相对出卡时变过（概要里的条数变了）才结卡。
 * 概要分开数内置与自定义、启用与停用。加一条命令豁免是放宽，保持 user-only，不提供 write。
 */
export function environmentAllowlistAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const allowlist = deps.allowlist;
      if (allowlist === undefined) return snapshot('unknown', null, '还看不到命令白名单');
      let customEnabled = 0;
      let customDisabled = 0;
      let builtinEnabled = 0;
      let builtinDisabled = 0;
      for (const entry of await allowlist.list()) {
        if (entry.builtin === true) {
          if (entry.enabled) builtinEnabled += 1;
          else builtinDisabled += 1;
        } else if (entry.enabled) customEnabled += 1;
        else customDisabled += 1;
      }
      return snapshot(
        'unknown',
        null,
        `自定义启用 ${customEnabled} 条、停用 ${customDisabled} 条；内置启用 ${builtinEnabled} 条、停用 ${builtinDisabled} 条`,
      );
    },
  };
}

// --- 仍是跳转卡的条目：非敏感 values，供重开对话时 recheck（design 38 §4.3）--------
//
// `settings_read` 会把 values / summary 给模型，出卡时 before 也记下这份快照。
// 这里只放开关、条数或稳定摘要，不放命令、环境变量、密钥、本机路径、技能名、
// 网页地址、画像或人设原文。`profile.user-facts` 没有这样的安全信号，继续走下面的
// 兜底适配器（configured + values null），recheck 不把它标完成。

function counted(count: number, none: string, some: string): ItemSnapshot {
  return snapshot('configured', { count }, count > 0 ? some : none);
}

/** 人设 / 职责 / 边界的稳定摘要。原文不进快照；摘要变了才算改过。 */
function identityDigest(profile: Bot['profile']): string {
  const canonical = JSON.stringify({
    personality: profile.persona.personality,
    tone: profile.persona.tone,
    style: profile.persona.style,
    values: profile.persona.values,
    sample_dialogues: profile.persona.sample_dialogues,
    expertise: profile.role.expertise,
    responsibilities: profile.role.responsibilities,
    boundaries: profile.boundaries,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function identityFilled(profile: Bot['profile']): boolean {
  const persona = profile.persona;
  return (
    persona.personality.length > 0 ||
    persona.tone.length > 0 ||
    persona.style.length > 0 ||
    persona.values.length > 0 ||
    persona.sample_dialogues.length > 0 ||
    profile.role.expertise.length > 0 ||
    profile.role.responsibilities.length > 0 ||
    profile.boundaries.some((entry) => entry.length > 0)
  );
}

export function botIdentityAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const profile = await botField(deps, target, (bot) => bot.profile);
      if (profile === null) return snapshot('unknown', null, '员工不存在');
      return snapshot(
        'configured',
        { digest: identityDigest(profile) },
        identityFilled(profile) ? '已填写人设' : '还没有填写人设',
      );
    },
  };
}

export function botFileAccessAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      if (deps.fileGrants === undefined || target.botId === null) {
        return snapshot('unknown', null, '还看不到目录授权');
      }
      const count = await deps.fileGrants.countForBot(target.botId);
      return counted(count, '还没有目录授权', `授权 ${count} 条`);
    },
  };
}

export function scheduleCountAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      if (deps.schedules === undefined || target.botId === null) {
        return snapshot('unknown', null, '还看不到定时任务');
      }
      const count = await deps.schedules.countForBot(target.botId);
      return counted(count, '还没有定时任务', `${count} 个定时任务`);
    },
  };
}

export function triggerCountAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      if (deps.triggers === undefined || target.botId === null) {
        return snapshot('unknown', null, '还看不到条件触发器');
      }
      const count = await deps.triggers.countForBot(target.botId);
      return counted(count, '还没有条件触发器', `${count} 个条件触发器`);
    },
  };
}

export function watchCountAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      if (deps.watches === undefined || target.botId === null) {
        return snapshot('unknown', null, '还看不到网页监看');
      }
      const count = await deps.watches.countForBot(target.botId);
      return counted(count, '还没有网页监看', `${count} 个网页监看`);
    },
  };
}

export function inkcopLocalCollabAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const collab = (await deps.settings.get()).inkcopLocalCollab;
      const hasKey = collab.apiKey.trim().length > 0;
      const status = !collab.enabled ? 'unconfigured' : hasKey ? 'configured' : 'partial';
      const summary = !collab.enabled
        ? '未启用'
        : hasKey
          ? '已启用本机应用协作'
          : '已启用（未填写 API 密钥）';
      return snapshot(status, { enabled: collab.enabled }, summary, { apiKey: hasKey });
    },
  };
}

export function botInkcopAgentsAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async (_item, target) => {
      const keys = await botField(deps, target, (bot) => bot.profile.runtime.inkcop_agent_keys);
      if (keys === null) return snapshot('unknown', null, '员工不存在');
      return keys.length === 0
        ? snapshot('unconfigured', { agents: [] }, '未关联 InkCop 智能体')
        : snapshot('configured', { agents: keys }, `已关联 ${keys.length} 个 InkCop 智能体`);
    },
  };
}

export function developerCustomMcpAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const count = (await deps.settings.get()).mcpServers.filter(
        (server) => server.source?.kind !== 'mcpb',
      ).length;
      return counted(count, '还没有自定义 MCP', `${count} 个自定义 MCP`);
    },
  };
}

export function developerOauthClientsAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      if (deps.oauthClients === undefined) {
        return snapshot('unknown', null, '还看不到 OAuth 客户端');
      }
      const count = await deps.oauthClients.count();
      return counted(count, '还没有 OAuth 客户端', `${count} 个 OAuth 客户端`);
    },
  };
}

export function developerMcpbAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      const count = (await deps.settings.get()).mcpServers.filter(
        (server) => server.source?.kind === 'mcpb',
      ).length;
      return counted(count, '还没有 .mcpb 包', `${count} 个 .mcpb 包`);
    },
  };
}

async function botField<T>(
  deps: AdapterDeps,
  target: SettingTargetRef,
  pick: (bot: Bot) => T,
): Promise<T | null> {
  const bot = target.botId !== null ? await deps.bots.get(target.botId) : null;
  return bot === null ? null : pick(bot);
}

/**
 * `remote.devices`（D96）：设备概要只读——开关开着且有未撤销设备为 configured，
 * 开着但一台没有为 unconfigured（「我已设置好」核对不过，引导去配对）；开关关着
 * 也是 unconfigured（状态一句话讲清）。不提供 write：配对 / 撤销走专用 RPC
 *（`remote.confirmPairing` / `remote.revokeDevice`），设备名与指纹不出现在快照。
 */
export function remoteDevicesAdapter(deps: AdapterDeps): ItemAdapter {
  return {
    read: async () => {
      if (deps.remote === undefined) {
        return snapshot('unknown', null, '还看不到遥控设备状态');
      }
      const devices = await deps.remote.devices();
      const active = devices.filter((device) => !device.revoked);
      const online = active.filter((device) => device.online).length;
      const status = active.length > 0 ? 'configured' : 'unconfigured';
      return snapshot(
        status,
        null,
        active.length > 0 ? `${active.length} 台已配对，在线 ${online} 台` : '还没有配对的手机',
      );
    },
  };
}

export const RENDERER_ADAPTER: ItemAdapter = {
  read: async () => snapshot('unknown', null, '状态未知（只在本机界面可见）'),
};

export const READONLY_ITEM_ADAPTER: ItemAdapter = {
  read: async () => snapshot('readonly', null, '只能在设置中查看'),
};

/** 经专门工具的条目：只给一句话，修改一律改用该工具。 */
export function viaToolAdapter(tool: string): ItemAdapter {
  return { read: async () => snapshot('configured', null, `由 ${tool} 工具管理`) };
}

/**
 * 条目适配器的登记与装配已移到 `contributions/`（todo/settings-catalog-registry.md §4.2）：
 * `contributions/index.ts` 的 `buildItemAdapters` 从 `SETTING_ADAPTER_CONTRIBUTIONS` 装配，
 * 漏登记的条目回 `unknown`（不再静默报 `configured`），闭合由
 * `settingsAdapterCoverageProblems` + core 单测强制。这个文件只留类型、共享 helper
 * 与各条目的适配器实现。
 */

/**
 * 本机技能（`skills.local`）：启用 / 停用 + 对哪些 Bot 可见。卡片（`LocalSkillsCard`）与
 * 扩展中心「本机技能」页调同一批 RPC；这里给 `settings_read` / `settings_change` 用的是同一个服务。
 */
export function localSkillsAdapter(deps: AdapterDeps): ItemAdapter {
  const listed = async () => (await deps.localSkills?.list()) ?? [];
  const statusText = (skill: { status: string; statusReason: string | null }): string => {
    switch (skill.status) {
      case 'active':
        return '已启用';
      case 'disabled':
        return '已停用';
      case 'missing':
        return '来源目录已移除';
      case 'skipped':
        return `已跳过：${clean(skill.statusReason ?? '', 60)}`;
      default:
        return skill.status;
    }
  };
  return {
    read: async (_item, _target, focus) => {
      if (deps.localSkills === undefined) return snapshot('unknown', null, '状态未知');
      const all = await listed();
      const active = all.filter((skill) => skill.status === 'active');
      const summary =
        all.length === 0
          ? '还没有扫描到本机技能（可用 npx skills add 安装）'
          : `本机技能 ${all.length} 个，启用 ${active.length} 个`;
      const focused = str(focus?.skill);
      if (focused !== undefined && focused.length > 0) {
        const skill = all.find((entry) => entry.name === focused);
        if (skill === undefined) return snapshot('unconfigured', null, summary);
        return snapshot(
          skill.status === 'active' ? 'configured' : 'unconfigured',
          { skill: skill.name, enabled: skill.status === 'active', bots: [...skill.botIds] },
          `${clean(skill.name, 40)}：${statusText(skill)}`,
        );
      }
      const needsAttention = all.filter(
        (skill) => skill.status === 'active' && skill.updateAvailable,
      ).length;
      return snapshot(
        all.length > 0 ? 'configured' : 'unconfigured',
        null,
        needsAttention > 0 ? `${summary}；${needsAttention} 个有更新` : summary,
      );
    },
    options: async (field) => {
      if (field.options !== 'bots') return [];
      return ((await deps.bots.listActive?.()) ?? []).map((bot) => ({
        value: bot.id,
        label: clean(bot.name),
      }));
    },
    normalize: async (_item, values) => {
      if ('enabled' in values && bool(values.enabled) === undefined) {
        return { ok: false, message: 'enabled 应为 true / false' };
      }
      const name = str(values.skill);
      if (name === undefined || name.length === 0) return { ok: true, values };
      const skill = (await listed()).find((entry) => entry.name === name);
      if (skill === undefined) {
        return { ok: false, message: `没有扫描到本机技能「${clean(name, 40)}」` };
      }
      if ('bots' in values) {
        const ids = asStringList(values.bots) ?? [];
        const active = new Set(((await deps.bots.listActive?.()) ?? []).map((bot) => bot.id));
        const unknown = ids.find((id) => !active.has(id));
        if (unknown !== undefined) {
          return { ok: false, message: '员工列表里有不存在或已停用的员工' };
        }
      }
      return { ok: true, values };
    },
    write: async (_item, { next }) => {
      if (deps.localSkills === undefined) {
        throw new AppError('NOT_IMPLEMENTED', '本机技能服务未就绪');
      }
      const name = str(next.skill);
      if (name === undefined || name.length === 0) {
        throw new AppError('INVALID_INPUT', '需要选择本机技能');
      }
      const skill = (await listed()).find((entry) => entry.name === name);
      if (skill === undefined) {
        throw new AppError('INVALID_INPUT', `没有扫描到本机技能「${clean(name, 40)}」`);
      }
      // 先落可见 Bot 列表，再启停：启用时会按这份列表给每个 Bot 写技能行。
      if ('bots' in next) await deps.localSkills.setBots(name, asStringList(next.bots) ?? []);
      if ('enabled' in next) {
        await deps.localSkills.setEnabled(name, bool(next.enabled) ?? skill.status === 'active');
      }
    },
  };
}
