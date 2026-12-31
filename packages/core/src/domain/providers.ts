import {
  AppError,
  isChatModel,
  isVendorId,
  VENDOR_DESCRIPTORS,
  type CapabilityModelKey,
  type FetchedProviderModel,
  type ModelCapability,
  type ProviderApi,
  type ProviderInfo,
} from '@kepcup/shared';
import {
  addProviderKey,
  buildModelRegistry,
  findProviderInstance,
  mapProviderError,
  providerInfoList,
  readProviderEntries,
  removeProviderKeyAt,
  replaceProviderKeys,
  resolveModel,
  testProvider,
  updateProviderKeyMeta,
} from '../agent/models.js';
import { fetchProviderModels } from './provider-model-fetch.js';
import { completeDecisionModel } from '../decision/model.js';
import { providerTestSessionId } from '../agent/model-session-id.js';
import type { MediaService } from '../media/service.js';
import type { SettingsService } from './settings.js';
import type { SecretsService } from './secrets.js';
import type { CoreLogger } from '../infra/logger.js';

/**
 * 无对话模型的实例做连通性测试时，按能力配置的引用顺序探测第一种能力。
 * DEV-133：image / video 槽位已删（生成能力走插件条目），不再参与探测。
 */
const CAPABILITY_PROBE_ORDER = [
  'embedding',
  'rerank',
  'multimodal',
  'asr',
  'tts',
  'realtime',
  'decision',
] as const;

/** P5B: one-shot completion used by the team setup wizard's model step. */
export interface ProviderCompletion {
  ok: true;
  text: string;
  latencyMs: number;
}

/** Provider management behind the `providers.*` RPC methods. */
export class ProvidersService {
  readonly #settings: SettingsService;
  readonly #secrets: SecretsService;
  readonly #logger: CoreLogger;
  /** 按能力测试的路由（image/tts/asr/video/embedding 的最小真实探测）。 */
  readonly #media: MediaService | null;

  constructor(deps: {
    settings: SettingsService;
    secrets: SecretsService;
    logger: CoreLogger;
    media?: MediaService;
  }) {
    this.#settings = deps.settings;
    this.#secrets = deps.secrets;
    this.#logger = deps.logger;
    this.#media = deps.media ?? null;
  }

  async list(): Promise<ProviderInfo[]> {
    const models = buildModelRegistry({
      settings: await this.#settings.get(),
      secrets: this.#secrets,
      logger: this.#logger,
    });
    return await providerInfoList(models, await this.#settings.get(), this.#secrets);
  }

  async setKey(provider: string, key: string): Promise<void> {
    await this.#assertProviderExists(provider);
    await replaceProviderKeys(this.#secrets, provider, [{ key, enabled: true }]);
  }

  /** 追加一个 Key（同一供应商多 Key 轮询）；setKey 仍是整体替换。 */
  async addKey(provider: string, key: string): Promise<void> {
    await this.#assertProviderExists(provider);
    await addProviderKey(this.#secrets, provider, key);
  }

  async removeKeyAt(provider: string, index: number): Promise<void> {
    await this.#assertProviderExists(provider);
    await removeProviderKeyAt(this.#secrets, provider, index);
  }

  /** 更新单个 Key 的标注：别名（空串清除）与启停；停用的 Key 调用时跳过。 */
  async setKeyMeta(
    provider: string,
    index: number,
    patch: { alias?: string; enabled?: boolean },
  ): Promise<void> {
    await this.#assertProviderExists(provider);
    await updateProviderKeyMeta(this.#secrets, provider, index, patch);
  }

  async removeKey(provider: string): Promise<void> {
    await this.#assertProviderExists(provider);
    await replaceProviderKeys(this.#secrets, provider, []);
  }

  /**
   * Minimal live request; throws PROVIDER_AUTH_FAILED / PROVIDER_UNREACHABLE.
   * capability 缺省 = 对话探测（历史行为）；其他能力路由到 media 网关
   * 的对应接口探测。
   *
   * 供应商实例的缺省测试按配置路由：实例登记了对话模型 → 对话探测；未登记
   * 但能力配置（capabilityModels）引用了它 → 按该能力探测（校验 key）。这样
   * 「更换 Key」弹框的不带 capability 测试不会误报 Unknown provider。
   *
   * keyIndex = 只测该下标的已存 Key（详情页每条 Key 的「测试」）：core 从密钥
   * 表解析明文作为本次覆盖值，不走轮换；停用的 Key 也允许显式测试。与
   * keyOverride 互斥。
   */
  async test(
    provider: string,
    modelId?: string,
    capability?: ModelCapability,
    keyOverride?: string,
    keyIndex?: number,
  ): Promise<void> {
    const override = await this.#resolveTestKey(provider, keyOverride, keyIndex);
    const settings = await this.#settings.get();
    const instance = findProviderInstance(settings, provider);
    const chatModels = instance?.models.filter((m) => isChatModel(m.input, m.output));

    if (
      capability === undefined &&
      chatModels !== undefined &&
      chatModels.length === 0 &&
      // pi 内置目录实例的 models 恒为空（清单来自注册表），不能按「无对话
      // 模型」落到能力探测：下面的 chat 分支会从 pi 目录取模型。
      instance?.builtinCatalog !== true
    ) {
      // 无对话模型：落到能力配置引用的第一种能力。
      const capabilityKey = CAPABILITY_PROBE_ORDER.find(
        (key) => settings.capabilityModels[key]?.provider === provider,
      );
      const config = capabilityKey !== undefined ? settings.capabilityModels[capabilityKey] : null;
      if (config === null) {
        throw new AppError(
          'NOT_FOUND',
          `供应商 ${instance?.name ?? provider} 尚未配置对话或能力模型`,
        );
      }
      capability = capabilityKey;
      modelId ??= config.model;
    }
    if (capability === 'decision') {
      const model = modelId ?? settings.capabilityModels.decision?.model ?? null;
      if (model === null) {
        throw new AppError('NOT_FOUND', '未指定模型，且未配置「decision」能力模型');
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      timer.unref?.();
      try {
        const decision = await completeDecisionModel({
          settings,
          secrets: this.#secrets,
          logger: this.#logger,
          provider,
          model,
          systemPrompt: 'You are a connection test. Reply with the single word: ok',
          prompt: 'ping',
          maxTokens: 256,
          signal: controller.signal,
          ...(override !== undefined && override.length > 0 ? { apiKey: override } : {}),
        });
        const answer = decision.answers.verdict;
        // 结构化分类协议必须返回可用的 verdict；chat-JSON 回退兼容旧行为
        // （旧决策模型只做一次对话可达性探测，不强制模型输出判定 JSON）。
        const valid =
          (answer !== undefined && answer.type === 'choice') ||
          (decision.protocol === 'chat-json' && decision.parseError === true);
        if (!valid) {
          throw new AppError('PROVIDER_UNAVAILABLE', '决策模型未返回有效判定');
        }
      } catch (error) {
        if (controller.signal.aborted) {
          throw new AppError('PROVIDER_UNREACHABLE', '决策模型响应超时（15000 ms）');
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
      return;
    }
    if (capability !== undefined && capability !== 'chat') {
      if (this.#media === null) {
        throw new AppError('INTERNAL', 'media 网关未装配');
      }
      const model =
        modelId ??
        (await this.#settings.get()).capabilityModels[capability as CapabilityModelKey]?.model ??
        null;
      if (model === null) {
        throw new AppError('NOT_FOUND', `未指定模型，且未配置「${capability}」能力模型`);
      }
      await this.#media.testCapability(capability, { provider, model }, { keyOverride: override });
      return;
    }
    const models = buildModelRegistry({
      settings: await this.#settings.get(),
      secrets: this.#secrets,
      logger: this.#logger,
    });
    const info = models.getProvider(provider);
    if (!info) {
      if (instance !== undefined) {
        throw new AppError('NOT_FOUND', `供应商 ${instance.name} 未登记「chat」能力的模型`);
      }
      if (isVendorId(provider)) {
        throw new AppError(
          'NOT_FOUND',
          `厂商 ${VENDOR_DESCRIPTORS[provider].name} 尚未添加（设置-模型里添加后登记对话模型）`,
        );
      }
      throw new AppError('NOT_FOUND', `Unknown provider "${provider}"`);
    }
    const modelPool = models.getModels(provider);
    const target = modelId ?? modelPool[0]?.id;
    if (!target) throw new AppError('NOT_FOUND', `Provider "${provider}" has no models`);
    const model = resolveModel(models, `${provider}/${target}`);
    await testProvider({
      models,
      model,
      sessionId: providerTestSessionId(() => this.#secrets.modelSessionKey(), provider),
      ...(override !== undefined && override.length > 0 ? { apiKey: override } : {}),
    });
  }

  /**
   * 拉取供应商可用模型列表（设置页「获取模型」）：keyOverride = 新增表单用
   * 未保存的 Key（与 providers.test 同一取向）；provider = 详情页从 secrets
   * 解析已存 Key；两者都缺省时匿名探测（本地服务）。
   */
  async fetchModels(input: {
    provider?: string;
    baseUrl: string;
    api: ProviderApi;
    keyOverride?: string;
  }): Promise<FetchedProviderModel[]> {
    const key =
      input.keyOverride !== undefined && input.keyOverride.length > 0
        ? input.keyOverride
        : input.provider !== undefined
          ? ((await readProviderEntries(this.#secrets, input.provider)).find((e) => e.enabled)
              ?.key ?? null)
          : null;
    return fetchProviderModels({ baseUrl: input.baseUrl, api: input.api, key });
  }

  /**
   * Whether a provider id has at least one usable (enabled) stored key. The
   * setup wizard needs this per template/instance without exposing masks; it
   * reads only the encrypted secrets, never the team settings/DB copy.
   */
  async hasKey(provider: string): Promise<boolean> {
    return (await readProviderEntries(this.#secrets, provider)).some((entry) => entry.enabled);
  }

  /**
   * P5B: one minimal chat completion through the existing Models registry and
   * the encrypted provider keys. Creates no run, message, task or tool effect
   * and never logs the prompt or key. The timeout aborts the provider request
   * with an AbortSignal; provider failures go through `mapProviderError` so the
   * caller sees PROVIDER_AUTH_FAILED / PROVIDER_UNREACHABLE /
   * PROVIDER_RATE_LIMITED / PROVIDER_UNAVAILABLE.
   */
  async completeOnce(input: {
    /** Provider instance id (or vendor id, as the console's modelProviders use). */
    provider: string;
    /** Model id registered on that provider. */
    model: string;
    /** User message content; defaults to "OK". */
    prompt?: string;
    /** Completion cap; defaults to 8 tokens. */
    maxTokens?: number;
    /** Abort budget; defaults to 15 seconds. */
    timeoutMs?: number;
  }): Promise<ProviderCompletion> {
    const maxTokens = clampInteger(input.maxTokens, 8, 1, 4_096);
    const timeoutMs = clampInteger(input.timeoutMs, 15_000, 1, 120_000);
    const prompt = input.prompt?.trim() ?? '';
    const settings = await this.#settings.get();
    const models = buildModelRegistry({
      settings,
      secrets: this.#secrets,
      logger: this.#logger,
    });
    const info = models.getProvider(input.provider);
    if (!info) throw new AppError('NOT_FOUND', `Unknown provider "${input.provider}"`);
    const model = models.getModel(input.provider, input.model);
    if (!model) {
      throw new AppError('NOT_FOUND', `Unknown model "${input.provider}/${input.model}"`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // Never keep the process alive just for this guard (setup tests).
    timer.unref?.();
    const startedAt = Date.now();
    let result;
    try {
      result = await models.complete(
        model,
        {
          systemPrompt: 'Reply with OK',
          messages: [
            { role: 'user', content: prompt.length > 0 ? prompt : 'OK', timestamp: Date.now() },
          ],
          tools: [],
        },
        {
          maxTokens,
          signal: controller.signal,
          // Same opaque per-provider routing id as `providers.test` /
          // `testProvider`: pi-ai turns it into OpenCode's required
          // `x-opencode-session` (and other providers' session-affinity
          // headers). Without it a one-shot verification against OpenCode
          // fails with MissingSessionID even when the key and model are valid.
          sessionId: providerTestSessionId(() => this.#secrets.modelSessionKey(), input.provider),
        },
      );
    } catch (error) {
      if (controller.signal.aborted) {
        throw new AppError('PROVIDER_UNREACHABLE', `模型响应超时（${timeoutMs} ms）`);
      }
      throw mapProviderError(error);
    } finally {
      clearTimeout(timer);
    }
    // `models.complete` resolves with an aborted/partial message instead of
    // rejecting on cancellation; the timer is the only timeout source here.
    if (controller.signal.aborted) {
      throw new AppError('PROVIDER_UNREACHABLE', `模型响应超时（${timeoutMs} ms）`);
    }
    if (result.stopReason === 'error') {
      throw mapProviderError(new Error(result.errorMessage ?? 'provider request failed'));
    }
    if (result.stopReason === 'aborted') {
      throw new AppError('PROVIDER_UNREACHABLE', `模型响应超时（${timeoutMs} ms）`);
    }
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();
    return { ok: true, text, latencyMs: Date.now() - startedAt };
  }

  /**
   * 本次探测用的 Key：keyIndex 从密钥表取对应条目（含停用条目，用户显式选择
   * 即测）；否则沿用未保存先测的 keyOverride。两者同时给出属于调用方错误。
   */
  async #resolveTestKey(
    provider: string,
    keyOverride?: string,
    keyIndex?: number,
  ): Promise<string | undefined> {
    if (keyIndex === undefined) return keyOverride;
    if (keyOverride !== undefined && keyOverride.length > 0) {
      throw new AppError('INVALID_INPUT', 'keyOverride 与 keyIndex 不能同时指定');
    }
    const entries = await readProviderEntries(this.#secrets, provider);
    const entry = entries[keyIndex];
    if (entry === undefined) {
      throw new AppError('INVALID_INPUT', `API Key #${keyIndex} 不存在`);
    }
    return entry.key;
  }

  async #assertProviderExists(provider: string): Promise<void> {
    // 内置 pi 厂商与未建实例的国内厂商始终接受（key 可先于实例存在）；
    // 自定义实例必须已存在。'unknown' 是历史占位，保持接受。
    if (!provider.startsWith('custom:') || provider === 'unknown') {
      return;
    }
    if (findProviderInstance(await this.#settings.get(), provider)) return;
    throw new AppError('NOT_FOUND', `Unknown provider "${provider}"`);
  }
}

/** No silent fallback for NaN / non-finite values: use the default. */
function clampInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
