import {
  AppError,
  matchesCapabilitySlot,
  resolveProviderBaseUrl,
  type ProviderInstance,
  type ProviderModel,
  type Settings,
} from '@kepcup/shared';
import type { ClassifierResult } from '@earendil-works/pi-ai';
import { getBuiltinClassifierModels } from '@earendil-works/pi-ai/providers/all';
import {
  buildModelRegistry,
  isCatalogClassifierModel,
  mapProviderError,
  readProviderEntries,
  resolveModel,
} from '../agent/models.js';
import { providerTestSessionId } from '../agent/model-session-id.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';
import { parseDecisionOutput } from './parse.js';
import { getDecisionProtocol } from './protocols.js';
import {
  buildSystemOneVerdictContext,
  isDashScopeSystemOneModel,
  resolveDashScopeSystemOneBaseUrl,
  SYSTEM_ONE_VERDICT_QUESTION_ID,
} from './systemone.js';
import type { DecisionAnswer, DecisionResult, DecisionUsage } from './types.js';

export interface DecisionModelCompletionInput {
  settings: Settings;
  secrets: SecretsService;
  logger: CoreLogger;
  provider: string;
  model: string;
  systemPrompt: string;
  prompt: string;
  signal: AbortSignal;
  maxTokens?: number;
  /** Unsaved key override (providers.test), or a single selected key. */
  apiKey?: string;
  /**
   * Question instructions for structured decision models (the policy without
   * the chat JSON-output contract); defaults to `systemPrompt`.
   */
  instructions?: string;
  /** Structured sanitized context for decision models (avoids re-parsing `prompt`). */
  state?: unknown;
}

/** 模型条目里与本次决策调用对应的那条（读路径已把实例内重复 id 去重、决策优先，这里只做槽位兜底）。 */
function decisionModelEntry(
  instance: ProviderInstance,
  modelId: string,
): ProviderModel | undefined {
  const entries = instance.models.filter((entry) => entry.id === modelId);
  return (
    entries.find((entry) => matchesCapabilitySlot('decision', entry.input, entry.output)) ??
    entries[0]
  );
}

function hostnameOf(url: string | undefined): string | null {
  if (url === undefined || url.trim().length === 0) return null;
  try {
    return new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * System One 兼容覆盖：自定义端点（非 builtinCatalog）按宿主推断服务方言，
 * 与 pi 内置目录 classifier 的 compat 保持一致——OpenCode / Baseten 的
 * System One 用 state 里的 image_url 接收图片（不发 TypeSafe 的 opt-in header）；
 * OpenRouter 由 pi 自行按宿主识别。
 */
function resolveDecisionCompat(
  instance: ProviderInstance,
  protocolId: string,
): Record<string, unknown> | undefined {
  if (instance.builtinCatalog || protocolId !== 'typesafe-system-one') return undefined;
  const host = hostnameOf(instance.baseUrl);
  if (host === null) return undefined;
  if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
    return { imageInput: 'state-image-urls', sendImageOptInHeader: false };
  }
  if (host === 'inference.baseten.co' || host.endsWith('.baseten.co')) {
    return { imageInput: 'state-image-urls', sendImageOptInHeader: false };
  }
  return undefined;
}

function isOpenAIDecisionsModel(instance: ProviderInstance, modelId: string): boolean {
  if (instance.vendor !== null) return false;
  if (hostnameOf(instance.baseUrl) !== 'api.openai.com') return false;
  try {
    return getBuiltinClassifierModels('openai').some((model) => model.id === modelId);
  } catch {
    return false;
  }
}

/**
 * 决策协议解析（显式配置优先，其次内置目录 / 模板 / 百炼域名等推断，最后
 * 回退到 chat-JSON）：
 * 1. 模型级 `decisionApi`（非 auto）；
 * 2. 实例级 `decisionApi`（非 auto；模板默认，如 OpenAI / 百炼 / TypeSafe）；
 * 3. pi 内置目录实例 → 该 model id 对应的 classifier 模型协议；
 * 4. 百炼 `decision-model*` 模型（存量无显式字段的实例）→ typesafe-system-one；
 * 5. OpenAI 官方端点 + 内置目录里的 classifier 模型 → openai-decisions；
 * 6. 其余 → chat-json 回退。
 */
export function resolveDecisionProtocolId(instance: ProviderInstance, modelId: string): string {
  const entry = decisionModelEntry(instance, modelId);
  const modelProtocol = entry?.decisionApi;
  if (modelProtocol !== undefined && modelProtocol !== 'auto') return modelProtocol;
  if (instance.decisionApi !== undefined && instance.decisionApi !== 'auto') {
    return instance.decisionApi;
  }
  if (instance.builtinCatalog) {
    try {
      const catalog = getBuiltinClassifierModels(instance.id as never).find(
        (model) => model.id === modelId,
      );
      if (catalog !== undefined) return catalog.api;
    } catch {
      // 未知 provider id：回落到下面的推断。
    }
  }
  if (isDashScopeSystemOneModel(instance, modelId)) return 'typesafe-system-one';
  if (isOpenAIDecisionsModel(instance, modelId)) return 'openai-decisions';
  return 'chat-json';
}

/**
 * True only when the decision model is **properly configured**: the global
 * `capabilityModels.decision` slot is set, its provider instance exists and is
 * enabled, the referenced model declares the decision output (or is a pi
 * catalog classifier model for builtinCatalog instances), and the provider has
 * at least one enabled API key. Anything short of that leaves the decision
 * step completely off (normal static card flow).
 */
export async function isDecisionModelConfigured(
  settings: Settings,
  secrets: SecretsService,
): Promise<boolean> {
  const config = settings.capabilityModels.decision;
  if (config === null) return false;
  const instance = settings.modelProviders.find((provider) => provider.id === config.provider);
  if (instance === undefined || !instance.enabled) return false;
  if (instance.builtinCatalog) {
    if (!isCatalogClassifierModel(instance.id, config.model)) return false;
  } else {
    const model = instance.models.find(
      (entry) =>
        entry.id === config.model && matchesCapabilitySlot('decision', entry.input, entry.output),
    );
    if (model === undefined) return false;
  }
  try {
    const entries = await readProviderEntries(secrets, config.provider);
    return entries.some((entry) => entry.enabled);
  } catch {
    return false;
  }
}

/**
 * 决策模型调用的端点根：
 * - pi 内置目录实例 → ''（baseUrl 在 pi 目录里，由 classifyPiClassifierModel 取目录模型）；
 * - 百炼 `decision-model*` → `resolveDashScopeSystemOneBaseUrl(生效根)`（生效根与对话 /
 *   媒体同一口径 `resolveProviderBaseUrl`：填了 workspaceId 且 baseUrl 缺省 / 仍是
 *   公共根时为业务空间专属根；已是 .maas.aliyuncs.com 时原样补齐 /compatible-mode/v1）；
 * - 其它 → 生效根原样（无则 ''）。
 */
export function resolveDecisionBaseUrl(instance: ProviderInstance, modelId: string): string {
  if (instance.builtinCatalog) return '';
  const effectiveBaseUrl = resolveProviderBaseUrl(instance);
  if (isDashScopeSystemOneModel(instance, modelId)) {
    return resolveDashScopeSystemOneBaseUrl(effectiveBaseUrl);
  }
  return effectiveBaseUrl ?? '';
}

function mapUsage(usage: ClassifierResult['usage'] | undefined): DecisionUsage | undefined {
  if (usage === undefined) return undefined;
  return {
    ...(typeof usage.input === 'number' ? { inputTokens: usage.input } : {}),
    ...(typeof usage.output === 'number' ? { outputTokens: usage.output } : {}),
    ...(typeof usage.totalTokens === 'number' ? { totalTokens: usage.totalTokens } : {}),
    ...(typeof usage.cost?.total === 'number' ? { costUsd: usage.cost.total } : {}),
  };
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? String(Number(value.toFixed(4))) : String(value);
}

function protocolLabel(protocol: string): string {
  if (protocol === 'typesafe-system-one') return 'System One';
  if (protocol === 'openai-decisions') return 'OpenAI Decisions';
  return protocol;
}

function formatStructuredReason(protocol: string, result: ClassifierResult): string {
  const answer = result.answers[SYSTEM_ONE_VERDICT_QUESTION_ID];
  if (answer === undefined || answer.type !== 'choice') {
    throw new AppError('PROVIDER_UNAVAILABLE', '决策模型未返回有效判定');
  }
  const probabilities = Object.entries(answer.probabilities)
    .map(([key, value]) => `${key}=${formatNumber(value)}`)
    .join(', ');
  return probabilities.length > 0
    ? `${protocolLabel(protocol)} 判定 ${answer.choice}（${probabilities}）`
    : `${protocolLabel(protocol)} 判定 ${answer.choice}`;
}

/**
 * 一次决策模型调用（协议无关的结构化结果）。
 *
 * 协议 dispatch：显式 / 推断出的 classifier 协议走 pi-ai 的结构化分类
 * （`type: 'classifier'`、`models.classify`）；未配置可用分类协议、但模型被
 * 标成决策输出的走 chat-JSON 回退（`parseDecisionOutput` 只在回退路径使用）。
 */
export async function completeDecisionModel(
  input: DecisionModelCompletionInput,
): Promise<DecisionResult> {
  const instance = input.settings.modelProviders.find((p) => p.id === input.provider);
  if (instance === undefined) {
    throw new AppError('NOT_FOUND', `供应商实例 "${input.provider}" 不存在`);
  }
  if (!instance.enabled) {
    throw new AppError('PROVIDER_UNAVAILABLE', `供应商 ${instance.name} 已停用`);
  }
  const protocolId = resolveDecisionProtocolId(instance, input.model);
  if (protocolId === 'chat-json') {
    return await completeChatJsonDecision(input);
  }
  const adapter = getDecisionProtocol(protocolId);
  if (adapter === undefined) {
    throw new AppError('PROVIDER_UNAVAILABLE', `不支持的决策协议「${protocolId}」`);
  }
  const entry = decisionModelEntry(instance, input.model);
  const context = buildSystemOneVerdictContext({
    instructions: input.instructions ?? input.systemPrompt,
    prompt: input.prompt,
    ...(input.state !== undefined ? { state: input.state } : {}),
  });
  const baseUrl = resolveDecisionBaseUrl(instance, input.model);
  const compat = resolveDecisionCompat(instance, protocolId);
  const startedAt = Date.now();
  let result: ClassifierResult;
  try {
    result = await adapter.classify(
      {
        settings: input.settings,
        secrets: input.secrets,
        logger: input.logger,
        provider: instance.id,
        model: input.model,
        instance,
        baseUrl,
        ...(compat !== undefined ? { compat } : {}),
        ...(entry !== undefined ? { input: entry.input } : {}),
        ...(input.apiKey !== undefined && input.apiKey.length > 0 ? { apiKey: input.apiKey } : {}),
        signal: input.signal,
      },
      context,
    );
  } catch (error) {
    if (input.signal.aborted) {
      throw new AppError('PROVIDER_UNREACHABLE', '决策模型请求超时或已取消');
    }
    if (error instanceof AppError) throw error;
    throw mapProviderError(error);
  }
  if (input.signal.aborted || result.stopReason === 'aborted') {
    throw new AppError('PROVIDER_UNREACHABLE', '决策模型请求超时或已取消');
  }
  if (result.stopReason === 'error') {
    throw mapProviderError(new Error(result.errorMessage ?? '决策模型请求失败'));
  }
  const reason = formatStructuredReason(protocolId, result);
  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, answer] of Object.entries(result.answers)) {
    answers[id] = answer as DecisionAnswer;
  }
  const usage = mapUsage(result.usage);
  return {
    protocol: protocolId,
    answers,
    reason,
    ...(usage !== undefined ? { usage } : {}),
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * chat-JSON 回退：没有可用 classifier 协议、但用户把模型的输出标成决策时，
 * 复用对话注册表发一次 chat completion，要求模型输出 verdict JSON。
 */
async function completeChatJsonDecision(
  input: DecisionModelCompletionInput,
): Promise<DecisionResult> {
  const startedAt = Date.now();
  const models = buildModelRegistry({
    settings: input.settings,
    secrets: input.secrets,
    logger: input.logger,
    capabilities: ['decision'],
  });
  const model = resolveModel(models, `${input.provider}/${input.model}`);
  let result;
  try {
    result = await models.complete(
      model,
      {
        systemPrompt: input.systemPrompt,
        messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }],
        tools: [],
      },
      {
        maxTokens: input.maxTokens ?? 512,
        signal: input.signal,
        ...(input.apiKey !== undefined && input.apiKey.length > 0 ? { apiKey: input.apiKey } : {}),
        sessionId: providerTestSessionId(() => input.secrets.modelSessionKey(), input.provider),
      },
    );
  } catch (error) {
    if (input.signal.aborted) {
      throw new AppError('PROVIDER_UNREACHABLE', '决策模型请求超时或已取消');
    }
    throw mapProviderError(error);
  }
  if (input.signal.aborted || result.stopReason === 'aborted') {
    throw new AppError('PROVIDER_UNREACHABLE', '决策模型请求超时或已取消');
  }
  if (result.stopReason === 'error') {
    throw mapProviderError(new Error(result.errorMessage ?? '决策模型请求失败'));
  }
  const text = result.content
    .filter((block) => block.type === 'text')
    .map((block) => (block as { text: string }).text)
    .join('')
    .trim();
  const usage: DecisionUsage | undefined =
    result.usage !== undefined
      ? {
          inputTokens: result.usage.input,
          outputTokens: result.usage.output,
          totalTokens: result.usage.totalTokens,
        }
      : undefined;
  const latencyMs = Date.now() - startedAt;
  const parsed = parseDecisionOutput(text);
  if (parsed === null) {
    return {
      protocol: 'chat-json',
      answers: {},
      rawOutput: text,
      parseError: true,
      reason: '决策模型输出无法解析',
      ...(usage !== undefined ? { usage } : {}),
      latencyMs,
    };
  }
  const confidence = parsed.confidence ?? 1;
  return {
    protocol: 'chat-json',
    answers: {
      [SYSTEM_ONE_VERDICT_QUESTION_ID]: {
        type: 'choice',
        choice: parsed.verdict,
        confidence,
        probabilities: { [parsed.verdict]: confidence },
      },
    },
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    rawOutput: text,
    ...(usage !== undefined ? { usage } : {}),
    latencyMs,
  };
}
