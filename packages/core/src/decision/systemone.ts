import { AppError, VENDOR_DESCRIPTORS, type ProviderInstance } from '@kepcup/shared';
import type {
  ClassifierChoiceAnswer,
  ClassifierContext,
  ClassifierResult,
  JsonObject,
} from '@earendil-works/pi-ai';

/**
 * 阿里云百炼决策模型（`decision-model` / `decision-model-preview`）走 TypeSafe
 * System One 协议：`POST {baseUrl}/systemone`，请求体是 `{ model, state, questions }`
 * （`choice` / `noul` / `score` 题目），一次前向返回结构化判定与概率分布，不生成文本。
 * 它挂在 OpenAI 兼容根（`…/compatible-mode/v1`）下面，但不是 chat completions。
 */
export const SYSTEM_ONE_VERDICT_QUESTION_ID = 'verdict';

/** choice 题目的选项：与 PermissionDecisionService 的 verdict 契约一一对应。 */
export const SYSTEM_ONE_VERDICT_CRITERIA: Readonly<Record<string, string>> = {
  safe: '无需弹卡，可直接批准',
  needs_approval: '需要弹卡请求用户确认',
  catastrophic: '灾难性命令或破坏关键应用数据，必须保留弹卡并不得自动批准',
  unknown: '无法从上下文确定，保留弹卡',
};

/**
 * 百炼决策模型的 System One 端点只在业务空间专属域名
 * （`{WorkspaceId}.{region}.maas.aliyuncs.com`）或试用域名
 * （`trial.{region}.maas.aliyuncs.com`）上提供；存量 DashScope 域名
 * （`dashscope.aliyuncs.com` 等）没有 `/systemone`（404）。配置里仍是旧域名时
 * 映射到对应地域的试用域名，用户无需改对话/媒体的 Base URL。
 */
const DASHSCOPE_TRIAL_HOSTS: Readonly<Record<string, string>> = {
  'dashscope.aliyuncs.com': 'trial.cn-beijing.maas.aliyuncs.com',
  'dashscope-intl.aliyuncs.com': 'trial.ap-southeast-1.maas.aliyuncs.com',
  'cn-hongkong.dashscope.aliyuncs.com': 'trial.cn-hongkong.maas.aliyuncs.com',
};

function hostOf(baseUrl: string | undefined): string | null {
  if (baseUrl === undefined || baseUrl.trim().length === 0) return null;
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 该模型是否使用百炼决策模型的 System One 协议：模型 id 是 `decision-model`
 * 系列，且供应商是百炼厂商实例（vendor = dashscope）或 Base URL 指向百炼域名。
 * 其它声明 `decision` 能力的通用模型仍走 OpenAI 兼容 / Anthropic chat 路径。
 */
export function isDashScopeSystemOneModel(
  instance: Pick<ProviderInstance, 'vendor' | 'baseUrl'>,
  modelId: string,
): boolean {
  if (!/^decision-model(?:$|-)/i.test(modelId.trim())) return false;
  if (instance.vendor === 'dashscope') return true;
  const host = hostOf(instance.baseUrl);
  if (host === null) return false;
  return (
    host === 'dashscope.aliyuncs.com' ||
    host.endsWith('.dashscope.aliyuncs.com') ||
    host.endsWith('.maas.aliyuncs.com')
  );
}

/**
 * Resolves the compatible-mode base URL that serves `/systemone` for a DashScope
 * decision model. Accepts the vendor default, legacy DashScope domains (mapped
 * to the regional trial gateway), workspace/trial gateways, trailing slashes and
 * a missing `/compatible-mode/v1` suffix. Custom (non-DashScope) base URLs are
 * kept as-is so local mock endpoints work in tests.
 */
export function resolveDashScopeSystemOneBaseUrl(baseUrl: string | undefined): string {
  const raw =
    baseUrl !== undefined && baseUrl.trim().length > 0
      ? baseUrl.trim()
      : VENDOR_DESCRIPTORS.dashscope.baseUrl;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('INVALID_INPUT', `决策模型供应商 Base URL 无效：${raw}`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'dashscope-us.aliyuncs.com') {
    throw new AppError(
      'PROVIDER_UNREACHABLE',
      '阿里云百炼决策模型不支持 dashscope-us.aliyuncs.com 接入域名，请把供应商 Base URL 改为业务空间专属域名 https://{WorkspaceId}.us-east-1.maas.aliyuncs.com/compatible-mode/v1',
    );
  }
  const trialHost = DASHSCOPE_TRIAL_HOSTS[host];
  if (trialHost !== undefined) return `https://${trialHost}/compatible-mode/v1`;
  const pathname = url.pathname.replace(/\/+$/u, '');
  if (host.endsWith('.maas.aliyuncs.com')) {
    if (pathname.endsWith('/compatible-mode/v1')) return `${url.origin}${pathname}`;
    return `${url.origin}/compatible-mode/v1`;
  }
  return pathname.length === 0 ? url.origin : `${url.origin}${pathname}`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Drops non-JSON values (undefined, functions) the same way JSON.stringify would. */
function toJsonObject(value: unknown): JsonObject | null {
  if (!isJsonObject(value)) return null;
  try {
    const cloned = JSON.parse(JSON.stringify(value)) as unknown;
    return isJsonObject(cloned) ? cloned : null;
  } catch {
    return null;
  }
}

function stateFromPrompt(prompt: string): JsonObject | null {
  try {
    return toJsonObject(JSON.parse(prompt) as unknown);
  } catch {
    return null;
  }
}

/**
 * Builds the System One request context for one permission decision:
 * - `state`: the sanitized approval context object (falls back to parsing the
 *   serialized prompt, then to `{ input: prompt }` for arbitrary callers);
 * - `questions.verdict`: a `choice` question carrying the decision policy as
 *   `instructions` and the four verdicts as `criteria`.
 */
export function buildSystemOneVerdictContext(input: {
  instructions: string;
  prompt: string;
  /** Structured sanitized payload when the caller has it (avoids re-parsing). */
  state?: unknown;
}): ClassifierContext {
  const state = toJsonObject(input.state) ??
    stateFromPrompt(input.prompt) ?? { input: input.prompt };
  return {
    state,
    questions: {
      [SYSTEM_ONE_VERDICT_QUESTION_ID]: {
        type: 'choice',
        instructions: input.instructions,
        criteria: { ...SYSTEM_ONE_VERDICT_CRITERIA },
      },
    },
  };
}

function formatProbability(value: number): string {
  return Number.isFinite(value) ? String(Number(value.toFixed(4))) : String(value);
}

/**
 * Converts a System One classification result into the JSON text contract the
 * decision service parses (`parseDecisionOutput`): verdict + confidence +
 * a short reason listing the probability distribution.
 */
export function systemOneDecisionJson(result: ClassifierResult): string {
  const answer = result.answers[SYSTEM_ONE_VERDICT_QUESTION_ID];
  if (answer === undefined || answer.type !== 'choice') {
    throw new AppError('PROVIDER_UNAVAILABLE', '决策模型未返回有效判定');
  }
  const choice: ClassifierChoiceAnswer = answer;
  const probabilities = Object.entries(choice.probabilities)
    .map(([key, value]) => `${key}=${formatProbability(value)}`)
    .join(', ');
  const reason =
    probabilities.length > 0
      ? `System One 判定 ${choice.choice}（${probabilities}）`
      : `System One 判定 ${choice.choice}`;
  return JSON.stringify({
    verdict: choice.choice,
    confidence: choice.confidence,
    reason,
  });
}
