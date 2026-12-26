import { AppError, type Settings } from '@kepcup/shared';
import type { ClassifierResult } from '@earendil-works/pi-ai';
import {
  buildModelRegistry,
  classifySystemOneModel,
  mapProviderError,
  readProviderEntries,
  resolveModel,
} from '../agent/models.js';
import { providerTestSessionId } from '../agent/model-session-id.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';
import {
  buildSystemOneVerdictContext,
  isDashScopeSystemOneModel,
  resolveDashScopeSystemOneBaseUrl,
  systemOneDecisionJson,
} from './systemone.js';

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
   * Question instructions for System One decision models (the policy without
   * the chat JSON-output contract); defaults to `systemPrompt`.
   */
  instructions?: string;
  /** Structured sanitized context for System One `state` (avoids re-parsing `prompt`). */
  state?: unknown;
}

/**
 * One-shot completion against the configured decision capability model.
 *
 * Decision models are declared with the exclusive `decision` capability, not
 * `chat`; the regular chat registry skips them. Build a registry that
 * registers the decision-capable models instead and reuse the same provider
 * instances (keys, baseUrl, wire API openai-completions / anthropic-messages
 * / openai-responses).
 */
/**
 * True only when the decision model is **properly configured**: the global
 * `capabilityModels.decision` slot is set, its provider instance exists and is
 * enabled, the referenced model declares the exclusive `decision` capability,
 * and the provider has at least one enabled API key. Anything short of that
 * leaves the decision step completely off (normal static card flow).
 */
export async function isDecisionModelConfigured(
  settings: Settings,
  secrets: SecretsService,
): Promise<boolean> {
  const config = settings.capabilityModels.decision;
  if (config === null) return false;
  const instance = settings.modelProviders.find((provider) => provider.id === config.provider);
  if (instance === undefined || !instance.enabled) return false;
  const model = instance.models.find((entry) => entry.id === config.model);
  if (model === undefined || !model.capabilities.includes('decision')) return false;
  try {
    const entries = await readProviderEntries(secrets, config.provider);
    return entries.some((entry) => entry.enabled);
  } catch {
    return false;
  }
}

export async function completeDecisionModel(input: DecisionModelCompletionInput): Promise<string> {
  const instance = input.settings.modelProviders.find((p) => p.id === input.provider);
  if (instance === undefined) {
    throw new AppError('NOT_FOUND', `供应商实例 "${input.provider}" 不存在`);
  }
  if (!instance.enabled) {
    throw new AppError('PROVIDER_UNAVAILABLE', `供应商 ${instance.name} 已停用`);
  }
  // 阿里云百炼决策模型（decision-model 系列）走独立的 TypeSafe System One 协议
  // （POST {compatible-mode/v1}/systemone，state + typed questions），不是 chat
  // completions；通用模型继续走下面的 OpenAI 兼容 / Anthropic 对话路径。
  if (isDashScopeSystemOneModel(instance, input.model)) {
    return await completeSystemOneDecision(input, instance);
  }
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
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => (block as { text: string }).text)
    .join('')
    .trim();
}

/** One classification call through the DashScope System One decision protocol. */
async function completeSystemOneDecision(
  input: DecisionModelCompletionInput,
  instance: { id: string; baseUrl?: string },
): Promise<string> {
  const baseUrl = resolveDashScopeSystemOneBaseUrl(instance.baseUrl);
  const context = buildSystemOneVerdictContext({
    instructions: input.instructions ?? input.systemPrompt,
    prompt: input.prompt,
    ...(input.state !== undefined ? { state: input.state } : {}),
  });
  let result: ClassifierResult;
  try {
    result = await classifySystemOneModel({
      settings: input.settings,
      secrets: input.secrets,
      logger: input.logger,
      provider: instance.id,
      model: input.model,
      baseUrl,
      context,
      signal: input.signal,
      ...(input.apiKey !== undefined && input.apiKey.length > 0 ? { apiKey: input.apiKey } : {}),
    });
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
  return systemOneDecisionJson(result);
}
