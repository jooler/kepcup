import { redactStepPayload, stripImageBlocks } from '../infra/redact.js';
import type { RunsService } from '../domain/runs.js';
import type { SecretsService } from '../domain/secrets.js';
import type { EngineEvent, RunHandle } from './types.js';

/**
 * The sensitive flag as the model may send it: pi coerces `"true"` / `1` to
 * a boolean for the tool (TypeBox Value.Convert) while the raw args the
 * tool_call step sees keep the original — both must count as sensitive.
 */
function truthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value !== 'string') return false;
  return ['true', '1', 'yes', 'y', 'on'].includes(value.trim().toLowerCase());
}

/**
 * W1 按工具的参数脱敏表（todo/borrowings-from-personal-agents.md W1 设计 4）：
 * 命中的参数在落盘的 tool_call 步骤里替换为 `«redacted:N chars»`，参数值登记
 * 为本 run 的敏感值，此后落盘的步骤（下一次 request 里模型自己的 tool call
 * 参数与 pi 的参数校验报错回显、工具结果、助手文本）都会抹掉它，已写入的本 run
 * 最近一条助手步骤与此前的 tool_call 步骤也会被改写。只改落盘副本——工具执行
 * 拿到的 params 对象不动。执行时才发现的敏感参数（密码框、被 pi 强转的
 * sensitive）由 tool_result 的 `sensitiveParams` 补报。
 */
const PARAM_REDACTIONS: Record<
  string,
  ReadonlyArray<{ param: string; when: (args: Record<string, unknown>) => boolean }>
> = {
  browser_type: [{ param: 'text', when: (args) => truthyFlag(args['sensitive']) }],
  /**
   * D152：`ssh_exec` 的远程命令与原因按敏感参数打码（run_steps 只记「一条 N 字符
   * 的命令」而不落原文）。审批卡 / 审计仍使用原始值——它们有独立的用户可见性与
   * 安全边界。
   */
  ssh_exec: [
    { param: 'command', when: () => true },
    { param: 'reason', when: () => true },
  ],
};

/**
 * Registered sensitive values shorter than this are not substring-scrubbed
 * (a 1–3 character value would mangle unrelated text); they are still
 * removed structurally wherever they appear as the sensitive param itself
 * (`"text": "123"` in args objects, JSON argument strings, validation echoes).
 */
export const SENSITIVE_SCRUB_MIN_CHARS = 4;

const MASK = '«redacted»';

/** One registered sensitive param value. */
export interface SensitiveEntry {
  param: string;
  value: string;
}

/**
 * Redacts the sensitive params of one tool call's args (table rules plus
 * `extraParams` reported at execution time). Returns a copy, the redacted
 * string values and their param names; non-object args come back unchanged.
 */
export function redactToolArgs(
  toolName: string,
  args: unknown,
  extraParams: readonly string[] = [],
): { args: unknown; values: string[]; entries: SensitiveEntry[] } {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { args, values: [], entries: [] };
  }
  const record = args as Record<string, unknown>;
  const params = new Set(extraParams);
  for (const rule of PARAM_REDACTIONS[toolName] ?? []) {
    if (rule.when(record)) params.add(rule.param);
  }
  const entries: SensitiveEntry[] = [];
  let copy: Record<string, unknown> | null = null;
  for (const param of params) {
    const value = record[param];
    if (typeof value !== 'string') continue;
    copy ??= { ...record };
    copy[param] = `«redacted:${value.length} chars»`;
    if (value.length > 0) entries.push({ param, value });
  }
  return { args: copy ?? args, values: entries.map((e) => e.value), entries };
}

/** Keys that carry identifiers (call/result pairing): never rewritten. */
const IDENTIFIER_KEYS = new Set([
  'id',
  'call_id',
  'tool_call_id',
  'tool_use_id',
  'toolCallId',
  'toolName',
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes registered sensitive values from a payload:
 * - structurally, at any length: an object field named like the param that
 *   holds the value, and `"param": "value"` inside JSON text (provider
 *   tool-call `arguments` strings, pi's "Received arguments:" validation echo),
 *   also one escaping level deeper;
 * - as a substring (raw and JSON-escaped) for values of 4+ characters.
 * Identifier fields (call ids, tool names) are left alone.
 */
export function scrubSensitiveValues(
  payload: unknown,
  entries: Iterable<SensitiveEntry | string>,
): unknown {
  const fields = new Map<string, Set<string>>();
  const patterns: Array<{ re: RegExp; replacement: string }> = [];
  const needles = new Set<string>();
  for (const raw of entries) {
    const entry = typeof raw === 'string' ? { param: '', value: raw } : raw;
    if (entry.value.length === 0) continue;
    if (entry.param.length > 0) {
      let values = fields.get(entry.param);
      if (values === undefined) fields.set(entry.param, (values = new Set()));
      values.add(entry.value);
      const quoted = JSON.stringify(entry.value);
      const key = JSON.stringify(entry.param);
      patterns.push({
        re: new RegExp(`${escapeRegExp(key)}\\s*:\\s*${escapeRegExp(quoted)}`, 'g'),
        replacement: `${key}: "${MASK}"`,
      });
      const quotedEsc = JSON.stringify(quoted).slice(1, -1);
      const keyEsc = JSON.stringify(key).slice(1, -1);
      patterns.push({
        re: new RegExp(`${escapeRegExp(keyEsc)}\\s*:\\s*${escapeRegExp(quotedEsc)}`, 'g'),
        replacement: `${keyEsc}: \\"${MASK}\\"`,
      });
    }
    if (entry.value.length >= SENSITIVE_SCRUB_MIN_CHARS) {
      needles.add(entry.value);
      const escaped = JSON.stringify(entry.value).slice(1, -1);
      if (escaped !== entry.value) needles.add(escaped);
    }
  }
  if (fields.size === 0 && needles.size === 0) return payload;
  // Longest first: an escaped form may contain the raw one.
  const ordered = [...needles].sort((a, b) => b.length - a.length);
  const scrubText = (node: string): string => {
    let text = node;
    for (const { re, replacement } of patterns) text = text.replace(re, replacement);
    for (const needle of ordered) {
      if (text.includes(needle)) text = text.split(needle).join(MASK);
    }
    return text;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return scrubText(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (IDENTIFIER_KEYS.has(key)) out[key] = value;
        else if (typeof value === 'string' && fields.get(key)?.has(value) === true) out[key] = MASK;
        else out[key] = walk(value);
      }
      return out;
    }
    return node;
  };
  return walk(payload);
}

/**
 * 引擎事件 → run_steps 落库（「模型看到的一切都在日志里」，
 * docs/dev/03-data-model.md）。response loop（orchestrator）与 subagent 子
 * run（D66）共用同一条路径；差别只在是否把进度转发给 UI。
 */
export function persistEngineSteps(input: {
  runs: RunsService;
  secrets: SecretsService;
  runId: string;
  handle: RunHandle;
  /** Progress forwarding (run.progress events); omitted for quiet sub runs. */
  onProgress?: (progress: { toolName?: string; text?: string }) => void;
  /**
   * Where a failed step write goes. Engine events are emitted synchronously and
   * cannot wait, so the listener has no caller to receive a rejection; without
   * this hook the failure is dropped (the run itself is unaffected either way).
   */
  onError?: (error: unknown) => void;
}): () => void {
  const { runs, secrets, runId, handle, onProgress } = input;
  // W1: this run's sensitive values and the tool_call steps still waiting for
  // their result (late redaction). Newly registered values rewrite every
  // already-written text step (assistant / steer / tool_result / progress /
  // system / tool_call) of this run.
  const sensitive = new Map<string, SensitiveEntry>();
  const pendingCalls = new Map<string, { stepId: string; event: Record<string, unknown> }>();

  const scrub = <T>(payload: T): T =>
    sensitive.size === 0 ? payload : (scrubSensitiveValues(payload, sensitive.values()) as T);
  const redactText = (text: string): string => scrub(secrets.redact(text));
  const redactJson = <T>(payload: T): T =>
    redactStepPayload((text) => secrets.redact(text), payload) as T;
  /** Assistant text fields can quote credentials the model just saw / typed. */
  const redactAssistant = (payload: unknown): unknown => {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const record = payload as Record<string, unknown>;
    return {
      ...record,
      ...(typeof record['text'] === 'string' ? { text: redactText(record['text']) } : {}),
      ...(typeof record['thinking'] === 'string'
        ? { thinking: redactText(record['thinking']) }
        : {}),
      ...(typeof record['errorMessage'] === 'string'
        ? { errorMessage: redactText(record['errorMessage']) }
        : {}),
    };
  };
  /** A steer can carry a user's credential (or an attachment name that quotes one). */
  const redactSteer = (payload: unknown): unknown => {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const record = payload as Record<string, unknown>;
    const attachments = Array.isArray(record['attachments'])
      ? record['attachments'].map((entry) =>
          entry !== null && typeof entry === 'object' && !Array.isArray(entry)
            ? {
                ...(entry as Record<string, unknown>),
                ...(typeof (entry as Record<string, unknown>)['fileName'] === 'string'
                  ? {
                      fileName: redactText(String((entry as Record<string, unknown>)['fileName'])),
                    }
                  : {}),
              }
            : entry,
        )
      : record['attachments'];
    return {
      ...record,
      ...(typeof record['text'] === 'string' ? { text: redactText(record['text']) } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    };
  };
  /** tool_call payload: only args / title are scrubbed, never identifiers. */
  const scrubCall = (payload: Record<string, unknown>): Record<string, unknown> => ({
    ...payload,
    args: scrub(payload['args']),
    ...(typeof payload['title'] === 'string' ? { title: scrub(payload['title']) } : {}),
  });
  /** Registers values; when new ones arrive, rewrites every already-written step. */
  const register = async (entries: readonly SensitiveEntry[]): Promise<void> => {
    let added = false;
    for (const entry of entries) {
      const key = `${entry.param}\u0000${entry.value}`;
      if (sensitive.has(key)) continue;
      sensitive.set(key, entry);
      added = true;
    }
    if (!added) return;
    // Request steps are intentionally excluded: they are the largest payloads
    // and are never returned verbatim by the read tools (inspect_task_process
    // only shows their summary; get_run_steps omits the request body).
    const steps = await runs.stepsForTypes(runId, [
      'assistant',
      'steer',
      'tool_call',
      'tool_result',
      'progress',
      'system',
    ]);
    for (const step of steps) {
      const next =
        step.type === 'tool_call' && step.payload !== null && typeof step.payload === 'object'
          ? scrubCall(step.payload as Record<string, unknown>)
          : scrub(step.payload);
      if (JSON.stringify(next) === JSON.stringify(step.payload)) continue;
      await runs.replaceStepPayload(step.id, next);
    }
  };

  const handleEvent = async (event: EngineEvent): Promise<void> => {
    switch (event.type) {
      case 'request':
        await runs.appendStep({
          runId,
          type: 'request',
          payload: scrub(redactJson(stripImageBlocks(event.payload))),
        });
        return;
      case 'assistant': {
        const payload = scrub(redactAssistant(event.payload));
        await runs.appendStep({ runId, type: 'assistant', payload });
        return;
      }
      case 'tool_call': {
        const redacted = redactToolArgs(event.payload.toolName, event.payload.args);
        await register(redacted.entries);
        const payload = scrubCall(
          redactJson({ ...event.payload, args: redacted.args }) as Record<string, unknown>,
        );
        const step = await runs.appendStep({ runId, type: 'tool_call', payload });
        pendingCalls.set(event.payload.toolCallId, {
          stepId: step.id,
          event: event.payload as unknown as Record<string, unknown>,
        });
        if (onProgress !== undefined && event.payload.toolName.length > 0) {
          // External agents' human-readable title wins on the status line (D72 P5).
          // Agent titles are free text (often the command itself): redacted
          // like the persisted payload (P5 审查 #8).
          const title = event.payload.title;
          onProgress({
            toolName: event.payload.toolName,
            ...(title !== undefined && title.length > 0 ? { text: redactText(title) } : {}),
          });
        }
        return;
      }
      case 'tool_result': {
        const call = pendingCalls.get(event.payload.toolCallId);
        pendingCalls.delete(event.payload.toolCallId);
        const late = event.payload.sensitiveParams ?? [];
        if (call !== undefined && late.length > 0) {
          // Found sensitive only while executing (browser_type into a password
          // field, or a coerced flag): rewrite the already-persisted tool_call.
          const redacted = redactToolArgs(event.payload.toolName, call.event['args'], late);
          await register(redacted.entries);
          const payload = scrubCall(
            redactJson({ ...call.event, args: redacted.args }) as Record<string, unknown>,
          );
          await runs.replaceStepPayload(call.stepId, payload);
        }
        await runs.appendStep({
          runId,
          type: 'tool_result',
          payload: {
            ...event.payload,
            content: redactText(String(event.payload.content)),
          },
        });
        return;
      }
      case 'progress': {
        // Progress text can quote agent titles / tool output: redacted (审查 #8).
        const text = redactText(String(event.payload.text));
        // 工具执行进度（「正在执行命令 …」）只服务状态行：落库会把每次调用再
        // 复述一遍，任务时间线 / 续接记录里都是噪声。
        if (event.payload.transient !== true) {
          await runs.appendStep({ runId, type: 'progress', payload: { ...event.payload, text } });
        }
        if (onProgress !== undefined && text.length > 0) onProgress({ text });
        return;
      }
      case 'steer':
        await runs.appendStep({ runId, type: 'steer', payload: scrub(redactSteer(event.payload)) });
        return;
    }
  };
  // Events arrive synchronously and persistence is asynchronous: chain them so
  // the steps keep the emission order, and route a failure to the error hook.
  let pending: Promise<void> = Promise.resolve();
  return handle.onEvent((event) => {
    pending = pending
      .then(() => handleEvent(event))
      .catch((error: unknown) => {
        input.onError?.(error);
      });
  });
}
