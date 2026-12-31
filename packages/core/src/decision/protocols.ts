import type {
  ClassifierContext,
  ClassifierResult,
  ProviderClassifier,
} from '@earendil-works/pi-ai';
import { typesafeSystemOneApi } from '@earendil-works/pi-ai/api/typesafe-system-one.lazy';
import { openAIDecisionsApi } from '@earendil-works/pi-ai/api/openai-decisions.lazy';
import { cloudflareWorkersAISystemOneApi } from '@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one.lazy';
import { piDecisionApi } from '@earendil-works/pi-ai/api/pi-decision.lazy';
import { llamaCppClassifyApi } from '@earendil-works/pi-ai/api/llama-cpp-classify.lazy';
import {
  KNOWN_DECISION_PROTOCOLS,
  type ModelInput,
  type ProviderInstance,
  type Settings,
} from '@kepcup/shared';
import { classifyPiClassifierModel } from '../agent/models.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';

/**
 * 决策模型协议注册表（docs/design/68-command-guard-and-decision-model.md）。
 *
 * 每个协议把统一的 `ClassifierContext`（结构化 state + typed questions）
 * 转成自家上游的请求格式，并把结果归一为 pi-ai 的 `ClassifierResult`
 * （choice / score / bool 答案 + confidence + usage）。内置协议全部基于
 * pi-ai 的 classifier 实现（`type: 'classifier'`、`models.classify()`）；
 * 新协议可通过 `registerDecisionProtocol` 扩展（不依赖外部枚举）。
 *
 * 注：`chat-json` 是「无可用分类协议」时的对话式 JSON 回退，由 decision/model.ts
 * 单独处理，不在此注册表内。
 */

export interface DecisionProtocolContext {
  settings: Settings;
  secrets: SecretsService;
  logger: CoreLogger;
  provider: string;
  model: string;
  instance: ProviderInstance;
  /** 非 builtinCatalog 实例的端点根（builtinCatalog 用 pi 目录里 classifier 的 baseUrl）。 */
  baseUrl: string;
  /** 模型声明的输入类型（传给 pi 时过滤为 text/image）。 */
  input?: readonly ModelInput[];
  /** pi System One 兼容覆盖（OpenRouter / OpenCode 等）。 */
  compat?: Record<string, unknown>;
  /** 未保存先测（providers.test）或显式指定的单条 Key。 */
  apiKey?: string;
  signal: AbortSignal;
}

export interface DecisionProtocolAdapter {
  readonly id: string;
  classify(input: DecisionProtocolContext, context: ClassifierContext): Promise<ClassifierResult>;
}

const protocols = new Map<string, DecisionProtocolAdapter>();

export function registerDecisionProtocol(adapter: DecisionProtocolAdapter): void {
  protocols.set(adapter.id, adapter);
}

export function unregisterDecisionProtocol(id: string): void {
  protocols.delete(id);
}

export function getDecisionProtocol(id: string): DecisionProtocolAdapter | undefined {
  return protocols.get(id);
}

export function listDecisionProtocols(): string[] {
  return [...protocols.keys()];
}

function piClassifierProtocol(
  id: string,
  classifierApi: ProviderClassifier,
): DecisionProtocolAdapter {
  return {
    id,
    classify: (input, context) =>
      classifyPiClassifierModel({
        settings: input.settings,
        secrets: input.secrets,
        logger: input.logger,
        provider: input.provider,
        model: input.model,
        protocol: id,
        classifierApi,
        baseUrl: input.baseUrl,
        ...(input.input !== undefined ? { input: input.input } : {}),
        ...(input.compat !== undefined ? { compat: input.compat } : {}),
        context,
        signal: input.signal,
        ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
      }),
  };
}

const BUILTIN_PI_PROTOCOLS: readonly [string, () => ProviderClassifier][] = [
  ['typesafe-system-one', typesafeSystemOneApi],
  ['openai-decisions', openAIDecisionsApi],
  ['cloudflare-workers-ai-system-one', cloudflareWorkersAISystemOneApi],
  ['pi-decision', piDecisionApi],
  ['llama-cpp-classify', llamaCppClassifyApi],
];

for (const [id, api] of BUILTIN_PI_PROTOCOLS) {
  registerDecisionProtocol(piClassifierProtocol(id, api()));
}

/** 已知协议 id（含 chat-json 回退）；UI 候选与校验共用。 */
export const KNOWN_DECISION_PROTOCOL_IDS: readonly string[] = [...KNOWN_DECISION_PROTOCOLS];
