import {
  AppError,
  deriveCapabilities,
  isChatModel,
  isVendorId,
  maskApiKey,
  matchesCapabilitySlot,
  resolveProviderBaseUrl,
  VENDOR_DESCRIPTORS,
  type ModelCapability,
  type ModelInput,
  type ModelOutput,
  type ProviderInfo,
  type ProviderInstance,
  type Settings,
} from '@kepcup/shared';
import {
  createModels,
  createProvider,
  type Api,
  type ClassifierApi,
  type ClassifierContext,
  type ClassifierModel,
  type ClassifierResult,
  type Credential,
  type CredentialStore,
  type Model,
  type Models,
  type ProviderClassifier,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

/** Any registered model, regardless of its wire API. */
export type AnyModel = Model<Api>;
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { builtinProviders, getBuiltinClassifierModels } from '@earendil-works/pi-ai/providers/all';
import type { SecretsService } from '../domain/secrets.js';
import {
  addKeyPoolEntry,
  keyPoolAllDisabled,
  keyPoolSecretNames,
  readKeyPoolEntries,
  readKeyPoolKeys,
  removeKeyPoolEntryAt,
  replaceKeyPoolEntries,
  selectNextKeyPoolEntry,
  updateKeyPoolEntryMeta,
  type KeyPoolEntry,
} from '../domain/key-pool.js';
import type { CoreLogger } from '../infra/logger.js';
import { isModelRouteChangedError } from './model-retry.js';
import { providerTestSessionId } from './model-session-id.js';
import { vendorErrorCodeForStatus } from '../media/http.js';

/** pi-ai 只接受 text / image 输入（video / audio 当前只是模型元数据）。 */
export function piModelInput(input: readonly ModelInput[] | undefined): ('text' | 'image')[] {
  const filtered = (input ?? ['text']).filter(
    (value): value is 'text' | 'image' => value === 'text' || value === 'image',
  );
  return filtered.length > 0 ? [...new Set(filtered)] : ['text'];
}

/** pi 内置目录里的 classifier 模型是否存在（内置目录实例的决策模型候选校验）。 */
export function isCatalogClassifierModel(providerId: string, modelId: string): boolean {
  try {
    return getBuiltinClassifierModels(providerId as never).some((model) => model.id === modelId);
  } catch {
    return false;
  }
}

/** 实例线协议 → pi 的 API 实现（ZCode 模板携带 anthropic / responses 端点）。 */
function apiImpl(api: Settings['modelProviders'][number]['api']): ProviderStreams {
  switch (api) {
    case 'anthropic-messages':
      return anthropicMessagesApi();
    case 'openai-responses':
      return openAIResponsesApi();
    default:
      return openAICompletionsApi();
  }
}

/** Secret name holding a provider's API key. */
export function providerSecretName(providerId: string): string {
  return `provider:${providerId}`;
}

/** 已存 Key 的单条状态：值 + 标注（别名、启停）。 */
export type ProviderKeyEntry = KeyPoolEntry;

/** 已存 Key 的 secret 名，按存储顺序（首个在前）。 */
export async function providerKeySecretNames(
  secrets: SecretsService,
  providerId: string,
): Promise<string[]> {
  return keyPoolSecretNames(secrets, providerSecretName(providerId));
}

/** 按存储顺序读出全部 Key 条目；损坏的条目跳过，不让设置页整体失败。 */
export async function readProviderEntries(
  secrets: SecretsService,
  providerId: string,
): Promise<ProviderKeyEntry[]> {
  return readKeyPoolEntries(secrets, providerSecretName(providerId));
}

/** 按存储顺序读出全部 Key 值。 */
export async function readProviderKeys(
  secrets: SecretsService,
  providerId: string,
): Promise<string[]> {
  return readKeyPoolKeys(secrets, providerSecretName(providerId));
}

/** 整体替换 Key 列表（providers.setKey 的语义：单 Key 覆盖，标注一并重置）。 */
export async function replaceProviderKeys(
  secrets: SecretsService,
  providerId: string,
  entries: readonly ProviderKeyEntry[],
): Promise<void> {
  return replaceKeyPoolEntries(secrets, providerSecretName(providerId), entries);
}

/** 追加一个 Key；已存在相同值时不重复写入。 */
export async function addProviderKey(
  secrets: SecretsService,
  providerId: string,
  key: string,
): Promise<void> {
  return addKeyPoolEntry(secrets, providerSecretName(providerId), key);
}

/** 按下标删除一个 Key 并重新编号（其余条目的标注原样保留）；下标非法时报 INVALID_INPUT。 */
export async function removeProviderKeyAt(
  secrets: SecretsService,
  providerId: string,
  index: number,
): Promise<void> {
  return removeKeyPoolEntryAt(secrets, providerSecretName(providerId), index);
}

/** 更新单个 Key 的标注（别名 / 启停）；其余条目不动。 */
export async function updateProviderKeyMeta(
  secrets: SecretsService,
  providerId: string,
  index: number,
  patch: { alias?: string; enabled?: boolean },
): Promise<void> {
  return updateKeyPoolEntryMeta(secrets, providerSecretName(providerId), index, patch);
}

/** 有已存 Key 但全部停用。这是用户明确的意图（不是「还没配 Key」），调用必须
 * 失败而不是回退：内置厂商会落到环境变量凭据，兼容实例会带着占位 key 发出去，
 * 表现出来的就是「停用的 Key 仍在被使用」。 */
function providerKeysAllDisabled(entries: readonly ProviderKeyEntry[]): boolean {
  return keyPoolAllDisabled(entries);
}

/** 取下一次调用应使用的 Key（跳过停用条目）；没有可用 Key 时返回 null。 */
export async function nextProviderApiKey(
  secrets: SecretsService,
  providerId: string,
): Promise<string | null> {
  return (
    selectNextKeyPoolEntry(
      await readProviderEntries(secrets, providerId),
      providerSecretName(providerId),
    )?.key ?? null
  );
}

/**
 * 每个供应商在本进程内记一次「有哪几条 Key」（只记掩码）。多 Key 轮换时，
 * 429 到底是哪条 Key 的额度、请求是否在两条 Key 之间来回切，看这一行就知道。
 */
const loggedProviderKeys = new Set<string>();

function logProviderKeys(
  logger: CoreLogger,
  providerId: string,
  entries: readonly ProviderKeyEntry[],
): void {
  if (loggedProviderKeys.has(providerId)) return;
  loggedProviderKeys.add(providerId);
  const enabled = entries.filter((entry) => entry.enabled);
  logger.info(
    {
      providerId,
      enabledKeys: enabled.length,
      disabledKeys: entries.length - enabled.length,
      keyMasks: enabled.map((entry) => maskApiKey(entry.key)),
    },
    'provider keys loaded',
  );
}

/**
 * 供应商实例查找（settings.modelProviders）。实例 id 即运行时注册表 id：
 * 内置厂商实例沿用厂商 id（首个）或 `dashscope-2` 之类的派生 id，自定义
 * 实例带 `custom:` 前缀。
 */
export function findProviderInstance(
  settings: Settings,
  providerId: string,
): ProviderInstance | undefined {
  return settings.modelProviders.find((p) => p.id === providerId);
}

/**
 * A provider's effective OpenAI-compatible root: 供应商实例用实例上的
 * baseUrl（内置厂商实例含覆盖值与描述符默认根的合并结果）；vendor id 兜底
 * 描述符默认根（覆盖迁移前遗留的裸厂商引用）；内置 pi 供应商为 null（它
 * 们的 baseUrl 在 pi 的目录里）。
 */
export function providerCompatBaseUrl(settings: Settings, providerId: string): string | null {
  const instance = findProviderInstance(settings, providerId);
  // 生效根：百炼实例填了 workspaceId 且 baseUrl 缺省 / 仍是公共根时推导为业务空间专属根。
  if (instance) return resolveProviderBaseUrl(instance) ?? null;
  if (isVendorId(providerId)) return VENDOR_DESCRIPTORS[providerId].baseUrl;
  return null;
}

export class ModelResolutionError extends AppError {}

/** kepcup CredentialStore（加密 secrets 的按请求轮换读）——两条模型桥共用。 */
function buildCredentialStore(deps: {
  secrets: SecretsService;
  logger: CoreLogger;
}): CredentialStore {
  return {
    async read(providerId: string): Promise<Credential | undefined> {
      const entries = await readProviderEntries(deps.secrets, providerId);
      if (providerKeysAllDisabled(entries)) {
        throw new AppError(
          'PROVIDER_AUTH_FAILED',
          `供应商 ${providerId} 的 API Key 已全部停用（启用至少一个后再试）`,
        );
      }
      const value =
        entries.length === 0
          ? null
          : (selectNextKeyPoolEntry(entries, providerSecretName(providerId))?.key ?? null);
      if (value === null) return undefined;
      logProviderKeys(deps.logger, providerId, entries);
      return { type: 'api_key', key: value };
    },
    async list() {
      return (await deps.secrets.names())
        .filter((n) => n.startsWith('provider:'))
        .map((n) => ({ providerId: n.slice('provider:'.length), type: 'api_key' as const }));
    },
    async modify() {
      throw new AppError('INTERNAL', 'Credential writes go through the secrets service');
    },
    async delete() {
      throw new AppError('INTERNAL', 'Credential writes go through the secrets service');
    },
  };
}

/**
 * Builds a pi-ai Models collection from the app settings and the encrypted
 * secrets table. Built-in providers resolve keys through a credential store
 * that decrypts on every request; 供应商实例里声明了 `chat` 能力的模型注册为
 * OpenAI 兼容端点（专有模型——向量/重排/…——不进对话注册表，由 media 网关
 * 按 capabilityModels 路由）。
 *
 * `capabilities`: which model capabilities to register. Default `['chat']`
 * keeps the conversation registry unchanged; the decision model client passes
 * `['decision']` so a decision-only model (exclusive with `chat`) gets the
 * same provider/auth/protocol wiring without leaking into chat routing.
 */
export function buildModelRegistry(deps: {
  settings: Settings;
  secrets: SecretsService;
  logger: CoreLogger;
  capabilities?: readonly ModelCapability[];
}): Models {
  const credentialStore = buildCredentialStore(deps);
  const wanted = new Set<ModelCapability>(deps.capabilities ?? ['chat']);

  const models = createModels({ credentials: credentialStore });
  for (const provider of builtinProviders()) {
    models.setProvider(provider);
  }
  for (const instance of deps.settings.modelProviders) {
    // pi 内置目录实例：注册表已有同名 provider（builtinProviders），不覆盖，
    // 模型清单直接用 pi 目录。
    if (instance.builtinCatalog) continue;
    if (!instance.enabled) continue;
    const registeredModels = instance.models.filter((m) =>
      [...wanted].some((capability) => matchesCapabilitySlot(capability, m.input, m.output)),
    );
    if (registeredModels.length === 0) continue;
    const baseUrl = resolveProviderBaseUrl(instance) ?? '';
    models.setProvider(
      createProvider({
        id: instance.id,
        name: instance.name,
        baseUrl,
        auth: {
          apiKey: {
            name: instance.name,
            resolve: async ({ credential }) => {
              // credentialStore 已按请求轮换出本次 Key；这里直接沿用，
              // 不再前进游标（否则每个请求会消耗两次轮换）。
              const key =
                credential?.type === 'api_key'
                  ? credential.key
                  : await nextProviderApiKey(deps.secrets, instance.id);
              return { auth: { apiKey: key ?? 'unused' } };
            },
          },
        },
        models: registeredModels.map((m): Model<'openai-completions'> => ({
          id: m.id,
          name: m.name ?? m.id,
          api: 'openai-completions',
          provider: instance.id,
          baseUrl,
          reasoning: false,
          // P11: models declaring "image" receive browser screenshots.
          input: piModelInput(m.input),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: m.contextWindow,
          maxTokens: Math.min(32_000, Math.max(1_024, Math.floor(m.contextWindow / 4))),
          // 兼容收敛：developer 角色与 OpenAI 专有的 store（蒸馏存储开关）
          // 都不是通用兼容端点的字段——Gemini 等严格校验的实现会因未知字段
          // 整单 400，一律不发（不发 store 对 OpenAI 也无行为差异，缺省即 false）。
          compat: { supportsDeveloperRole: false, supportsStore: false },
        })),
        api: apiImpl(instance.api),
      }),
    );
  }

  return models;
}

/**
 * 通过 pi classifier 协议执行一次结构化分类（System One / OpenAI Decisions /
 * Cloudflare / pi-decision / llama-cpp 等）。pi 内置目录实例（builtinCatalog）
 * 直接使用 pi 目录里的 classifier 模型（保留其 baseUrl / compat 元数据）；
 * 其余实例构造一个带该协议的 classifier provider。Key 仍走同一 credentialStore
 * 按请求轮换（`apiKey` 覆盖优先，供设置页测试未保存 Key）。
 */
export async function classifyPiClassifierModel(input: {
  settings: Settings;
  secrets: SecretsService;
  logger: CoreLogger;
  provider: string;
  model: string;
  /** 协议 id（作为 ClassifierModel.api）。 */
  protocol: string;
  /** pi-ai 的分类协议实现（与 protocol 对应）。 */
  classifierApi: ProviderClassifier;
  /** 非 builtinCatalog 实例的端点根（pi-ai 按协议在其后拼 /systemone 或 /decisions）。 */
  baseUrl: string;
  /** 模型支持的输入类型（传给 pi 时只保留 text / image）。 */
  input?: readonly ModelInput[];
  /** pi System One 兼容覆盖（例如 OpenCode 的 state-image-urls）。 */
  compat?: Record<string, unknown>;
  context: ClassifierContext;
  signal: AbortSignal;
  /** Unsaved key override (providers.test) or a single selected key. */
  apiKey?: string;
}): Promise<ClassifierResult> {
  const instance = findProviderInstance(input.settings, input.provider);
  if (instance === undefined) {
    throw new AppError('NOT_FOUND', `供应商实例 "${input.provider}" 不存在`);
  }
  if (!instance.enabled) {
    throw new AppError('PROVIDER_UNAVAILABLE', `供应商 ${instance.name} 已停用`);
  }
  const credentialStore = buildCredentialStore({
    secrets: input.secrets,
    logger: input.logger,
  });
  const models = createModels({ credentials: credentialStore });
  for (const provider of builtinProviders()) models.setProvider(provider);
  const apiKeyOption =
    input.apiKey !== undefined && input.apiKey.length > 0 ? { apiKey: input.apiKey } : {};
  if (instance.builtinCatalog) {
    const model = models.getModelOfType('classifier', instance.id, input.model);
    if (model === undefined) {
      throw new AppError('NOT_FOUND', `模型 "${input.model}" 不在 pi 内置目录的 classifier 模型中`);
    }
    return await models.classify(model, input.context, {
      signal: input.signal,
      ...apiKeyOption,
    });
  }
  const model: ClassifierModel<ClassifierApi> = {
    type: 'classifier',
    id: input.model,
    name: input.model,
    api: input.protocol,
    provider: instance.id,
    baseUrl: input.baseUrl,
    input: piModelInput(input.input),
    contextWindow: 256_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(input.compat !== undefined ? { compat: input.compat as never } : {}),
  };
  models.setProvider(
    createProvider({
      id: instance.id,
      name: instance.name,
      baseUrl: input.baseUrl,
      auth: {
        apiKey: {
          name: instance.name,
          resolve: async ({ credential }) => {
            const key =
              credential?.type === 'api_key'
                ? credential.key
                : await nextProviderApiKey(input.secrets, instance.id);
            return { auth: { apiKey: key ?? 'unused' } };
          },
        },
      },
      models: [model],
      classifiers: { [input.protocol]: input.classifierApi },
    }),
  );
  return await models.classify(model, input.context, {
    signal: input.signal,
    ...apiKeyOption,
  });
}

/** data URI → pi-ai ImageContent 的 base64 + mime；非 data URI 返回 null。 */
function parseImageDataUri(uri: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]*)((?:;[^,]*)*),(.*)$/s.exec(uri);
  if (match === null) return null;
  const mimeType = match[1] !== undefined && match[1].length > 0 ? match[1] : 'image/png';
  const meta = match[2] ?? '';
  const payload = match[3] ?? '';
  if (/;base64/i.test(meta)) return { mimeType, data: payload.replace(/\s+/g, '') };
  return { mimeType, data: Buffer.from(decodeURIComponent(payload), 'utf8').toString('base64') };
}

/** 图片输入归一为 pi-ai image block（data URI 直读；http(s) URL 下载后转 base64）。 */
async function resolveVisionImage(
  image: string,
  fetchImpl?: typeof fetch,
): Promise<{ type: 'image'; data: string; mimeType: string }> {
  const parsed = parseImageDataUri(image);
  if (parsed !== null) return { type: 'image', data: parsed.data, mimeType: parsed.mimeType };
  if (/^https?:\/\//i.test(image)) {
    const fetchFn = fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchFn(image, { signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new AppError(
        'PROVIDER_UNREACHABLE',
        `图片下载失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      throw new AppError('PROVIDER_UNREACHABLE', `图片下载失败（HTTP ${response.status}）`);
    }
    const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
    const bytes = Buffer.from(await response.arrayBuffer());
    return { type: 'image', data: bytes.toString('base64'), mimeType };
  }
  throw new AppError('INVALID_INPUT', '图片必须是 data URI 或 http(s) URL');
}

/**
 * 图片理解调用（能力槽位 `multimodal`）：自定义 / 模板 / pi 内置目录实例的
 * 图片识别模型经 pi 模型注册表按实例线协议（openai-completions / anthropic-
 * messages / openai-responses / pi 内置目录）发一次带图问答。dashscope /
 * volcengine 厂商实例仍走 media 原生适配器，不经过这里。
 *
 * 注册该实例的全部登记模型（不限 chat 能力，纯多模态模型也可用），并统一
 * 声明图片输入——模板预置模型（如 deepseek-flash、glm-5.3-flash）的模型登记
 * 未落 input，但图片识别槽位已按目录判定它们支持图片输入。
 */
export async function completeVisionImage(
  deps: {
    settings: Settings;
    secrets: SecretsService;
    logger: CoreLogger;
    fetchImpl?: typeof fetch;
  },
  input: {
    provider: string;
    model: string;
    images: string[];
    prompt: string;
    /** 未保存先测（providers.test）：覆盖已存 Key。 */
    keyOverride?: string;
  },
): Promise<{ text: string }> {
  const instance = findProviderInstance(deps.settings, input.provider);
  if (instance === undefined) {
    throw new AppError('NOT_FOUND', `供应商实例 "${input.provider}" 不存在`);
  }
  if (!instance.enabled) {
    throw new AppError('PROVIDER_UNAVAILABLE', `供应商 ${instance.name} 已停用`);
  }
  const keyOverride = input.keyOverride?.trim();
  if (keyOverride === undefined || keyOverride.length === 0) {
    const entries = await readProviderEntries(deps.secrets, instance.id);
    if (entries.length === 0) {
      throw new AppError('PROVIDER_AUTH_FAILED', `供应商 ${instance.name} 未配置 API Key`);
    }
    if (providerKeysAllDisabled(entries)) {
      throw new AppError(
        'PROVIDER_AUTH_FAILED',
        `供应商 ${instance.name} 的 API Key 已全部停用（启用至少一个后再试）`,
      );
    }
  }
  const credentialStore = buildCredentialStore({
    secrets: deps.secrets,
    logger: deps.logger,
  });
  const models = createModels({ credentials: credentialStore });
  for (const provider of builtinProviders()) {
    models.setProvider(provider);
  }
  if (!instance.builtinCatalog) {
    if (instance.models.length === 0) {
      throw new AppError('NOT_FOUND', `供应商 ${instance.name} 未登记模型`);
    }
    const baseUrl = resolveProviderBaseUrl(instance) ?? '';
    models.setProvider(
      createProvider({
        id: instance.id,
        name: instance.name,
        baseUrl,
        auth: {
          apiKey: {
            name: instance.name,
            resolve: async ({ credential }) => {
              const key =
                credential?.type === 'api_key'
                  ? credential.key
                  : await nextProviderApiKey(deps.secrets, instance.id);
              return { auth: { apiKey: key ?? 'unused' } };
            },
          },
        },
        models: instance.models
          .filter((m) => m.output.includes('text'))
          .map((m): Model<'openai-completions'> => ({
            id: m.id,
            name: m.name ?? m.id,
            api: 'openai-completions',
            provider: instance.id,
            baseUrl,
            reasoning: false,
            input: ['text', 'image'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: m.contextWindow,
            maxTokens: Math.min(32_000, Math.max(1_024, Math.floor(m.contextWindow / 4))),
            compat: { supportsDeveloperRole: false, supportsStore: false },
          })),
        api: apiImpl(instance.api),
      }),
    );
  }
  const model = models.getModel(input.provider, input.model);
  if (model === undefined) {
    throw new AppError('NOT_FOUND', `模型 "${input.model}" 不在供应商 ${instance.name} 中`);
  }
  const images = await Promise.all(
    input.images.map((image) => resolveVisionImage(image, deps.fetchImpl)),
  );
  if (images.length === 0) throw new AppError('INVALID_INPUT', '没有可用的图片');
  const sessionId = providerTestSessionId(() => deps.secrets.modelSessionKey(), input.provider);
  try {
    const result = await models.complete(
      model as never,
      {
        messages: [
          {
            role: 'user',
            content: [...images, { type: 'text', text: input.prompt }],
            timestamp: Date.now(),
          },
        ],
      } as never,
      {
        maxTokens: 4_096,
        signal: AbortSignal.timeout(120_000),
        ...(keyOverride !== undefined && keyOverride.length > 0 ? { apiKey: keyOverride } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(deps.fetchImpl !== undefined ? { fetch: deps.fetchImpl } : {}),
      } as never,
    );
    if (result.stopReason === 'error') {
      throw mapProviderError(new Error(result.errorMessage ?? '图片理解请求失败'));
    }
    if (result.stopReason === 'aborted') {
      throw new AppError('PROVIDER_UNREACHABLE', '图片理解请求超时或已取消');
    }
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => (block as { text: string }).text)
      .join('')
      .trim();
    if (text.length === 0) {
      throw new AppError('PROVIDER_UNAVAILABLE', '图片理解接口未返回文本');
    }
    return { text };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapProviderError(error);
  }
}

/**
 * D145 A1 模型桥（SDK 会话用）：pi-coding-agent `ModelRuntime`，kepcup
 * `CredentialStore` 原样复用（按请求解密轮换 Key）。`modelsPath: null` +
 * `refreshOnCreate: false` 关掉全部文件与网络面（已核实 ModelConfig.load /
 * FileModelsStore 在该形态下不落盘、不读 models.json）；内置厂商目录来自
 * pi 包内建数据（无网络刷新），供应商实例经 `registerProvider` 合成——
 * 实例的 Key 不写进 config，仍由 credentialStore 按请求轮换读出。
 */
export async function buildModelRuntime(deps: {
  settings: Settings;
  secrets: SecretsService;
  logger: CoreLogger;
}): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    credentials: buildCredentialStore(deps),
    modelsPath: null,
    refreshOnCreate: false,
  });
  for (const instance of deps.settings.modelProviders) {
    // pi 内置目录实例：runtime 已带同名 provider（内建目录），不覆盖。
    if (instance.builtinCatalog) continue;
    if (!instance.enabled) continue;
    const chatModels = instance.models.filter((m) => isChatModel(m.input, m.output));
    if (chatModels.length === 0) continue;
    runtime.registerProvider(instance.id, {
      name: instance.name,
      baseUrl: resolveProviderBaseUrl(instance) ?? '',
      api: instance.api,
      // 占位 Key（与现行 createProvider 的 `key ?? 'unused'` 同款）：SDK 的
      // prompt 预检要求 provider configured；真实 Key 不写进 config——有存储
      // 凭据时 resolve 走 credentialStore 的按请求轮换 Key，无凭据时才用它
      // 占位（mock 端点不校验，与旧行为一致）。
      apiKey: 'unused',
      models: chatModels.map((m) => ({
        id: m.id,
        name: m.name ?? m.id,
        reasoning: false,
        // P11: models declaring "image" receive browser screenshots.
        input: piModelInput(m.input),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: m.contextWindow,
        maxTokens: Math.min(32_000, Math.max(1_024, Math.floor(m.contextWindow / 4))),
        // 兼容收敛（与 buildModelRegistry 同口径）：developer 角色与 store
        // 字段对严格校验端点会整单 400，一律不发。
        compat: { supportsDeveloperRole: false, supportsStore: false },
      })),
    });
  }
  return runtime;
}

/** Resolves a "provider/modelId" reference against a ModelRuntime registry. */
export function resolveRuntimeModel(runtime: ModelRuntime, ref: string): AnyModel {
  const { provider, modelId } = parseModelRef(ref);
  const model = runtime.getModel(provider, modelId);
  if (!model) {
    throw new AppError('NOT_FOUND', `Unknown model "${ref}"`);
  }
  return model as AnyModel;
}

/** Splits a "provider/modelId" reference. */
export function parseModelRef(ref: string): { provider: string; modelId: string } {
  const index = ref.indexOf('/');
  if (index <= 0 || index === ref.length - 1) {
    throw new AppError('INVALID_INPUT', `Invalid model reference "${ref}"`);
  }
  return { provider: ref.slice(0, index), modelId: ref.slice(index + 1) };
}

/** Resolves a "provider/modelId" reference against the registry. */
export function resolveModel(models: Models, ref: string): AnyModel {
  const { provider, modelId } = parseModelRef(ref);
  const model = models.getModel(provider, modelId);
  if (!model) {
    throw new AppError('NOT_FOUND', `Unknown model "${ref}"`);
  }
  return model;
}

/**
 * 模型的图片识别能力判定（能力槽位 `multimodal` 候选口径）：两区谓词
 * 「输入含 image ∧ 输出含 text」——唯一事实源是模型自己的 `input` / `output`
 * （模板预置与旧数据迁移时已按 pi 目录落好图片输入）。决策模型（输出
 * decision）即使能接收图片也不计入。
 */
export function modelSupportsImageRecognition(model: {
  id: string;
  input?: readonly ModelInput[];
  output?: readonly ModelOutput[];
}): boolean {
  return matchesCapabilitySlot('multimodal', model.input ?? ['text'], model.output ?? ['text']);
}

/** Provider metadata for the settings page (never includes keys). */
export async function providerInfoList(
  models: Models,
  settings: Settings,
  secrets: SecretsService,
): Promise<ProviderInfo[]> {
  const infos: ProviderInfo[] = [];
  const keyInfo = async (
    providerId: string,
  ): Promise<Pick<ProviderInfo, 'hasKey' | 'keyPreviews'>> => {
    const entries = await readProviderEntries(secrets, providerId);
    return {
      // 全部停用视为无可用 Key：调用层会跳过，模型下拉 / 能力预检也应视为未配置。
      hasKey: entries.some((entry) => entry.enabled),
      keyPreviews: entries.map((entry) => ({
        mask: maskApiKey(entry.key),
        ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
        enabled: entry.enabled,
      })),
    };
  };
  const instanceIds = new Set(settings.modelProviders.map((p) => p.id));
  const mapCatalogModel = (m: AnyModel): ProviderInfo['models'][number] | null => {
    const raw = m as {
      type?: string;
      id: string;
      name: string;
      api?: string;
      contextWindow?: number;
      input?: readonly string[];
    };
    if (raw.type === 'classifier') {
      const input = piModelInput(raw.input as readonly ModelInput[]);
      const output: ModelOutput[] = ['decision'];
      return {
        id: raw.id,
        name: raw.name,
        contextWindow: Number(raw.contextWindow ?? 0),
        input,
        output,
        capabilities: deriveCapabilities(input, output),
        ...(raw.api !== undefined ? { decisionApi: raw.api } : {}),
      };
    }
    if (raw.type === undefined || raw.type === 'chat') {
      const input = piModelInput(raw.input as readonly ModelInput[]);
      const output: ModelOutput[] = ['text'];
      return {
        id: raw.id,
        name: raw.name,
        contextWindow: Number(raw.contextWindow ?? 0),
        input,
        output,
        capabilities: deriveCapabilities(input, output),
        ...(input.includes('image') ? { vision: true as const } : {}),
      };
    }
    return null;
  };
  for (const provider of models.getProviders()) {
    // 供应商实例在下方按 settings 合成（含专有能力模型）；pi 内置目录里
    // 撞了实例 id 的行跳过（不应发生，防御目录变更）。
    if (instanceIds.has(provider.id)) continue;
    // pi 内置目录里的普通供应商只列对话模型（classifier 模型在对应模板实例里列出）。
    const chatModels = provider
      .getModels()
      .map((m) => mapCatalogModel(m as AnyModel))
      .filter((m): m is ProviderInfo['models'][number] => m !== null);
    if (chatModels.length === 0) continue;
    infos.push({
      id: provider.id,
      name: provider.name,
      kind: 'builtin',
      enabled: true,
      models: [...chatModels],
      ...(await keyInfo(provider.id)),
    });
  }
  // 供应商实例：全部模型（含专有能力模型）带两区声明列出，供设置页渲染
  // 模型行与能力槽位候选；停用实例照列（UI 显示状态）。pi 内置目录实例
  // （builtinCatalog）的模型清单取自注册表里的同名 pi provider——同时列出
  // 对话模型与 classifier 模型（动态读取，不硬编码型号列表）。
  for (const instance of settings.modelProviders) {
    if (instance.builtinCatalog) {
      const provider = models.getProvider(instance.id);
      const allModels = provider
        ? (provider.getAllModels?.() ?? provider.getModels())
            .map((m) => mapCatalogModel(m as AnyModel))
            .filter((m): m is ProviderInfo['models'][number] => m !== null)
        : [];
      if (allModels.length === 0) continue;
      infos.push({
        id: instance.id,
        name: instance.name,
        kind: 'builtin',
        baseUrl: instance.baseUrl,
        enabled: instance.enabled,
        builtinCatalog: true,
        api: instance.api,
        models: allModels,
        ...(await keyInfo(instance.id)),
      });
      continue;
    }
    infos.push({
      id: instance.id,
      name: instance.name,
      kind: instance.vendor === null ? 'custom' : 'vendor',
      ...(instance.vendor !== null ? { vendor: instance.vendor } : {}),
      baseUrl: instance.baseUrl,
      enabled: instance.enabled,
      builtinCatalog: false,
      api: instance.api,
      models: instance.models.map((m) => {
        const capabilities = deriveCapabilities(m.input, m.output);
        return {
          id: m.id,
          name: m.name ?? m.id,
          contextWindow: m.contextWindow,
          input: [...m.input],
          output: [...m.output],
          capabilities,
          ...(m.decisionApi !== undefined ? { decisionApi: m.decisionApi } : {}),
          ...(modelSupportsImageRecognition(m) ? { vision: true as const } : {}),
        };
      }),
      ...(await keyInfo(instance.id)),
    });
  }
  // 尚未建实例的内置厂商始终列出（模型为空）：能力槽位与对话内设置卡需要
  // 能选到它们（配 Key / 配能力模型时由设置页或适配器补建实例）。
  for (const vendor of Object.values(VENDOR_DESCRIPTORS)) {
    if (infos.some((info) => info.id === vendor.id)) continue;
    infos.push({
      id: vendor.id,
      name: vendor.name,
      kind: 'vendor',
      vendor: vendor.id,
      baseUrl: vendor.baseUrl,
      enabled: true,
      models: [],
      ...(await keyInfo(vendor.id)),
    });
  }
  return infos;
}

/**
 * Minimal provider request used by "测试连接". Throws an AppError whose code
 * distinguishes auth failures from network failures.
 */
export async function testProvider(deps: {
  models: Models;
  model: AnyModel;
  signal?: AbortSignal;
  /**
   * Unsaved key from the setup/add-provider form: overrides the stored
   * credential for this call only (never written anywhere).
   */
  apiKey?: string;
  /**
   * Opaque session id (`providerTestSessionId` in model-session-id.ts). pi-ai
   * sends it to the provider as routing / prompt-cache hints.
   */
  sessionId?: string;
}): Promise<void> {
  let result;
  try {
    result = await deps.models.complete(
      deps.model,
      {
        systemPrompt: 'You are a connection test. Reply with the single word: ok',
        messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
        tools: [],
      },
      {
        maxTokens: 1_024,
        ...(deps.apiKey !== undefined ? { apiKey: deps.apiKey } : {}),
        ...(deps.sessionId !== undefined ? { sessionId: deps.sessionId } : {}),
      },
    );
  } catch (error) {
    throw mapProviderError(error);
  }
  // Provider errors can arrive as an error stop reason instead of a throw.
  if (result.stopReason === 'error') {
    throw mapProviderError(new Error(result.errorMessage ?? 'provider request failed'));
  }
}

/** Maps pi/provider errors onto the app error codes. */
export function mapProviderError(error: unknown): AppError {
  if (isModelRouteChangedError(error)) {
    return new AppError(
      'PROVIDER_UNAVAILABLE',
      error instanceof Error ? error.message : '模型设置已变更，中止对旧模型的重试',
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  // SDK provider errors carry the HTTP status even when the message does not
  // mention it; prefer the status so 401/429 stay classified across adapters.
  // 401/402/403/429 的错误码与媒体 HTTP 基座同一口径：403 / 429 可能是额度 /
  // 欠费（PROVIDER_QUOTA），不能一律归成认证失败（见 media/http.ts 注释）。
  const status = httpStatusOf(error) ?? statusFromErrorMessage(message);
  if (status === 401 || status === 402 || status === 403 || status === 429) {
    return new AppError(vendorErrorCodeForStatus(status, message), message);
  }
  // 429 限流文案里可能夹带其它数字（如 "Used 403"），先判限流 / 配额，
  // 再看 401/403 数字，避免把限流误判成鉴权失败。
  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return new AppError(vendorErrorCodeForStatus(429, message), message);
  }
  if (lower.includes('401')) {
    return new AppError(vendorErrorCodeForStatus(401, message), message);
  }
  if (lower.includes('403')) {
    return new AppError(vendorErrorCodeForStatus(403, message), message);
  }
  if (
    lower.includes('api key') ||
    lower.includes('unauthorized') ||
    lower.includes('invalid api key')
  ) {
    return new AppError('PROVIDER_AUTH_FAILED', message);
  }
  if (
    lower.includes('econnrefused') ||
    lower.includes('fetch failed') ||
    lower.includes('enotfound') ||
    lower.includes('etimedout') ||
    lower.includes('aborted') ||
    lower.includes('404')
  ) {
    return new AppError('PROVIDER_UNREACHABLE', message);
  }
  if (
    lower.includes('context length') ||
    lower.includes('too large') ||
    lower.includes('max_tokens')
  ) {
    return new AppError('CONTEXT_TOO_LARGE', message);
  }
  return new AppError('PROVIDER_UNAVAILABLE', message);
}

function httpStatusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * 从错误文案里取 HTTP 状态码。pi-ai 把供应商错误包成纯 Error，形如
 * `403: {"type":"RegionError",...}`（或 "HTTP 403 ..." / "status code 403"）——
 * 只认带上下文的形态，避免限流文案里的「Used 403」被当成 403。
 */
function statusFromErrorMessage(message: string): number | undefined {
  const match =
    /^\s*(?:http\s+)?(401|402|403|404|408|409|422|429|5\d\d)\b/i.exec(message) ??
    /\b(?:http(?:\s+status)?|status(?:\s+code)?|code)\s*[:=]?\s*(401|402|403|404|408|409|422|429|5\d\d)\b/i.exec(
      message,
    );
  return match?.[1] !== undefined ? Number(match[1]) : undefined;
}

/**
 * 失败分类：`permanent` = 重试不会恢复的配置 / 区域 / 鉴权 / 模型不存在类错误
 * （403 RegionError「This model is not available in your country」、401、无效 Key、
 * 未知模型），后台 job 遇到它必须立即终态失败并停止重试；`transient` = 限流 / 网络 /
 * 5xx 之类，可以按退避重试。非厂商错误返回 null。
 */
export type ProviderFailureKind = 'permanent' | 'transient';

const PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set([
  'PROVIDER_AUTH_FAILED',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_QUOTA',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_UNREACHABLE',
]);

/**
 * 文案层的永久错误标记：只保留带明确语义的措辞（区域限制、Key / 权限、
 * 模型不存在 / 不支持），不匹配裸数字 401/403——那种判断在 mapProviderError
 * 里按结构化状态或带上下文的文案完成，避免 429 文案里出现「Used 403」之类
 * 被误判。5xx 过载的「temporarily not available」也不在永久之列。
 */
const PERMANENT_PROVIDER_MESSAGE =
  /regionerror|not available in your (?:country|region)|invalid api key|incorrect api key|unauthorized|permission_denied|unknown model|invalid model|model[^.\n]{0,60}(?:not found|does not exist|not supported|unsupported|(?<!temporarily )not available)/i;

function isPermanentProviderMessage(message: string): boolean {
  return PERMANENT_PROVIDER_MESSAGE.test(message);
}

export function providerFailureKind(error: unknown): ProviderFailureKind | null {
  const code =
    error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const details =
    error !== null && typeof error === 'object'
      ? (error as { details?: unknown }).details
      : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error ?? '');
  // 调用方已判定为永久失败（如记忆整理把主模型永久错误包装后重抛）时直接认。
  if (
    details !== null &&
    typeof details === 'object' &&
    (details as { permanent?: unknown }).permanent === true
  ) {
    return 'permanent';
  }
  if (code === 'NOT_FOUND' && /model/i.test(message)) return 'permanent';
  if (typeof code !== 'string' || !PROVIDER_ERROR_CODES.has(code)) {
    // 没有厂商错误码时只认明确的区域 / 模型不可用标记，避免把普通业务错误当厂商失败。
    if (/regionerror/i.test(message) || /not available in your (?:country|region)/i.test(message)) {
      return 'permanent';
    }
    return null;
  }
  if (code === 'PROVIDER_AUTH_FAILED') return 'permanent';
  // 限流与配额 / 欠费是瞬时 / 可恢复状态（等窗口或充值即可）：不套文案的永久规则，
  // 否则 429 响应正文里出现独立数字 403 之类会被误判成永久失败、一次即终态。
  if (code === 'PROVIDER_RATE_LIMITED' || code === 'PROVIDER_QUOTA') return 'transient';
  if (code === 'PROVIDER_UNAVAILABLE' && isPermanentProviderMessage(message)) return 'permanent';
  return 'transient';
}
