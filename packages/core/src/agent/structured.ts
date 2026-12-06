import type { Tool } from '@earendil-works/pi-ai';
import type { ZodType } from 'zod';
import { AppError, parseAgentModelRef } from '@kepcup/shared';
import { isModelRouteChangedError } from './model-retry.js';
import { mapProviderError } from './models.js';
import type { CompletionRequest, CompletionToolCall, EngineMessage, RunIdentity } from './types.js';

export class StructuredParseError extends Error {}

const SUBMIT_TOOL = 'submit';

/** Route re-resolutions allowed within one attempt (settings flapping guard). */
const MAX_ROUTE_SWITCHES = 3;

export interface CompleteStructuredInput<T> {
  complete(req: CompletionRequest): Promise<{
    text: string;
    toolCalls: CompletionToolCall[];
    usage?: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number | null;
    } | null;
  }>;
  identity: RunIdentity;
  model: string;
  systemPrompt: string;
  messages: EngineMessage[];
  /** TypeBox schema: becomes the `submit` tool's parameters. */
  parametersSchema: unknown;
  /** Parallel zod schema used for validation. */
  schema: ZodType<T>;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Receives usage from every attempt (billing counts each call). Awaited. */
  onUsage?: (
    usage: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number | null;
    } | null,
  ) => void | Promise<void>;
  /**
   * Re-resolve the route (engine + model) this call runs on. When settings /
   * the Bot's model change mid-request, same-model retries stop and the call is
   * re-issued on the new route — engine and model always travel together, so a
   * switch between the built-in engine and an external agent is safe. `null` =
   * no route any more (the call fails). Omitted = the route is fixed.
   */
  resolveRoute?: () => Promise<{
    engine: { complete: CompleteStructuredInput<T>['complete'] };
    modelRef: string;
  } | null>;
}

/**
 * 外部智能体的「只输出 JSON」约定（D72 P6，design 28 §8）：一次性精简会话里
 * 没有可调用的 submit 工具，输出 Schema 写进系统提示词，结果走文本 JSON 回退。
 */
export function jsonOnlyInstruction(parametersSchema: unknown): string {
  return [
    '<output_format>',
    '只输出一个 JSON 对象，不要任何其他文字（不要 Markdown 代码块、不要解释），也不要调用任何工具。',
    '上文若提到 submit 工具：它在这里不可用——把本应提交给它的参数直接作为这个 JSON 对象输出。',
    'JSON 必须符合以下 JSON Schema：',
    JSON.stringify(parametersSchema),
    '</output_format>',
  ].join('\n');
}

/**
 * Single-shot structured call (docs/dev/04-agent-runtime.md "结构化输出"):
 * 1. one `submit` tool whose parameters are the output schema;
 * 2. JSON parsed from the text when the model does not call the tool;
 * 3. zod validation; failures are fed back to the model for one retry.
 *
 * External agents (`agent:{id}/…` refs, D72 P6) get no tool: the schema goes
 * into the system prompt as a JSON-only instruction, the text JSON fallback
 * parses the answer and the retry asks for JSON only.
 */
export async function completeStructured<T>(input: CompleteStructuredInput<T>): Promise<T> {
  const submit = {
    name: SUBMIT_TOOL,
    description: '提交结构化结果；必须调用本工具提交。',
    parameters: input.parametersSchema,
  } as Tool;
  // The route of the latest attempt: external agents get no tool, and the
  // retry feedback below must match the kind that actually answered.
  let jsonOnly = parseAgentModelRef(input.model) !== null;
  let target = { complete: input.complete, model: input.model };
  /**
   * Follows the current route; keeps the last one when none resolves. Only
   * built-in → built-in switches are followed (2026-11 revision: routes are
   * always built-in now; the agent-ref guard stays as a defensive check for
   * test-injected engines).
   */
  const refreshTarget = async (): Promise<boolean> => {
    const next = await input.resolveRoute?.();
    if (next === undefined || next === null || next.modelRef === target.model) return false;
    if (parseAgentModelRef(next.modelRef) !== null || parseAgentModelRef(target.model) !== null) {
      return false;
    }
    target = { complete: (req) => next.engine.complete(req), model: next.modelRef };
    return true;
  };

  /**
   * Awaits the usage sink so a rejected ledger write is not left unhandled.
   * A ledger closed by core shutdown (`DB_CLOSED`) is silent: the model call
   * itself already succeeded and its result must survive the shutdown.
   */
  const deliverUsage = async (
    usage: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number | null;
    } | null,
  ): Promise<void> => {
    try {
      await input.onUsage?.(usage);
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'DB_CLOSED')) throw error;
    }
  };

  const attempt = async (messages: EngineMessage[]): Promise<T> => {
    let result: Awaited<ReturnType<CompleteStructuredInput<T>['complete']>>;
    for (let switches = 0; ; switches++) {
      const route = target;
      jsonOnly = parseAgentModelRef(route.model) !== null;
      const systemPrompt = jsonOnly
        ? `${input.systemPrompt}\n\n${jsonOnlyInstruction(input.parametersSchema)}`
        : input.systemPrompt;
      try {
        result = await route.complete({
          identity: input.identity,
          model: route.model,
          systemPrompt,
          messages,
          ...(jsonOnly ? {} : { tools: [submit] }),
          maxTokens: input.maxTokens,
          signal: input.signal,
          ...(input.resolveRoute
            ? {
                isRouteCurrent: async () => (await input.resolveRoute!())?.modelRef === route.model,
              }
            : {}),
        });
        break;
      } catch (error) {
        // Settings changed under an in-flight retry: re-issue on the new route.
        if (
          isModelRouteChangedError(error) &&
          switches < MAX_ROUTE_SWITCHES &&
          (await refreshTarget())
        ) {
          continue;
        }
        // A failed / timed-out external agent call still spent a session of the
        // subscription: a zero-token row (counted as one round by the budgets),
        // attributed like a successful one. Built-in calls: unchanged.
        if (jsonOnly) {
          try {
            // The call's own error wins over a failed usage write here.
            await input.onUsage?.({
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              costUsd: null,
            });
          } catch {
            // Ledger unavailable (core shutting down): the call's error wins.
          }
        }
        throw isModelRouteChangedError(error) ? mapProviderError(error) : error;
      }
    }
    await deliverUsage(result.usage ?? null);
    const submitted = result.toolCalls.find((c) => c.name === SUBMIT_TOOL);
    if (submitted) return validate(submitted.arguments, input.schema);
    return validateWithJsonFallback(result.text, input.schema, jsonOnly);
  };

  try {
    return await attempt(input.messages);
  } catch (error) {
    // 只有「模型答了但格式不对」才值得把原因回喂再问一次。调用本身失败（鉴权 /
    // 限流 / 配额 / 网络 / 超时）重试只会把同一个错误再打一次；外部 Agent 每次
    // 尝试还花掉一整段订阅会话（审查 C3）。
    if (!(error instanceof StructuredParseError)) throw error;
    const reason = error.message;
    // The retry follows the route as it is now (the failure may be a switch).
    await refreshTarget();
    const feedback =
      parseAgentModelRef(target.model) !== null
        ? `你上一次的输出无法通过校验：${reason}。请重新输出：只输出 JSON——一个符合 Schema 的 JSON 对象，不要任何其他文字。`
        : `你上一次的输出无法通过校验：${reason}。请再次输出，直接调用 submit 工具提交结果。`;
    return attempt([...input.messages, { role: 'user', content: feedback, timestamp: Date.now() }]);
  }
}

function validate<T>(value: unknown, schema: ZodType<T>): T {
  const check = schema.safeParse(value);
  if (!check.success) {
    throw new StructuredParseError(
      check.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  return check.data;
}

function validateWithJsonFallback<T>(text: string, schema: ZodType<T>, jsonOnly = false): T {
  const candidates: string[] = [text.trim()];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const braced = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (braced >= 0 && lastBrace > braced) candidates.push(text.slice(braced, lastBrace + 1));
  let lastError: StructuredParseError | null = null;
  for (const candidate of candidates) {
    try {
      return validate(JSON.parse(candidate), schema);
    } catch (error) {
      if (error instanceof StructuredParseError) lastError = error;
    }
  }
  throw (
    lastError ??
    new StructuredParseError(
      jsonOnly ? '输出中没有可解析的 JSON' : '模型没有调用 submit 且输出中没有可解析的 JSON',
    )
  );
}
