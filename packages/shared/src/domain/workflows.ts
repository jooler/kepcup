import { z } from 'zod';

/**
 * Bot 工作流（D74，docs/design/74-bot-workflows.md）：Bot 把有固定处理流程的事务固化成
 * 「工作流」，定义是 Bot 员工文件夹下的声明式文件（`bots/{botId}/home/workflows/{slug}/workflow.md`
 * + `scripts/`）。这里只放常量、共享类型与 RPC 契约；解析 / 校验 / 执行在 core 的
 * `workflows/` 模块（设计稿 §3.1–§3.3）。
 */

/** 工作流 id（= 目录名 = frontmatter `id`，省略时取目录名）的合法格式。 */
export const WORKFLOW_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const WORKFLOW_ID_MAX_LENGTH = 64;
/** 每个 Bot 的工作流数量上限。 */
export const WORKFLOWS_PER_BOT_MAX = 50;
/** 单个 `workflow.md` 的字节上限（64 KiB）。 */
export const WORKFLOW_MD_MAX_BYTES = 64 * 1024;
/** `scripts/` 目录的文件数上限。 */
export const WORKFLOW_SCRIPTS_MAX_FILES = 50;
/** `scripts/` 里单个文件的字节上限（2 MiB）。 */
export const WORKFLOW_SCRIPT_MAX_BYTES = 2 * 1024 * 1024;
/** 单个工作流的步骤上限（P0 线性顺序）。 */
export const WORKFLOW_STEPS_MAX = 20;
/** 步骤级重试次数上限（不含首次执行：最多额外重试 3 次）。 */
export const WORKFLOW_STEP_RETRIES_MAX = 3;
/** 步骤 `on_error` 的两种取值：`stop`（默认，失败即停）与 `continue`（记录失败并继续）。 */
export const WORKFLOW_ON_ERROR_MODES = ['stop', 'continue'] as const;
export type WorkflowOnError = (typeof WORKFLOW_ON_ERROR_MODES)[number];
/** 整次工作流的默认时限（10 分钟）与上限（60 分钟）。 */
export const WORKFLOW_TIMEOUT_DEFAULT_MS = 600_000;
export const WORKFLOW_TIMEOUT_MAX_MS = 3_600_000;
/** 单个步骤的默认时限与上限（步骤级 `timeout_ms`，缺省 = 不单独限时，只受工作流级兜底）。 */
export const WORKFLOW_STEP_TIMEOUT_MAX_MS = 3_600_000;
/** 展示名 / 描述的长度上限。 */
export const WORKFLOW_NAME_MAX_CHARS = 60;
export const WORKFLOW_DESCRIPTION_MAX_CHARS = 300;
/** LLM 步骤输出截断上限（`max_chars` 缺省 8000，可调范围 1..32000）。 */
export const WORKFLOW_LLM_MAX_CHARS_DEFAULT = 8000;
export const WORKFLOW_LLM_MAX_CHARS_LIMIT = 32_000;
/** 回给模型 / 任务结果的工作流摘要上限（4000 字，超出截断并标注）。 */
export const WORKFLOW_RUN_SUMMARY_MAX_CHARS = 4000;
/** 失败时错误输出摘录的最大字数（2000 字）。 */
export const WORKFLOW_FAILURE_OUTPUT_MAX_CHARS = 2000;
/** `workflow_run` 一次同步等待的最大时长（与任务级时限同量级：工作流上限 60 分钟）。 */
export const WORKFLOW_RUN_TIMEOUT_MS = WORKFLOW_TIMEOUT_MAX_MS;
/** 每次运行的临时目录（`vars.tmp`）的保留时长（24h GC）。 */
export const WORKFLOW_RUNS_TMP_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Bot Home 下存放工作流的目录名（`bots/{botId}/home/workflows/`；清空 Bot Home 时保留）。 */
export const WORKFLOW_HOME_DIR_NAME = 'workflows';
/** 运行临时目录名（位于 `bots/{botId}/home/workflows/.runs/{runId}/`）。 */
export const WORKFLOW_RUNS_DIR = '.runs';

/** 工作流 id（slug）合法判定。 */
export function isValidWorkflowId(value: string): boolean {
  return WORKFLOW_ID_REGEX.test(value);
}

export const workflowInputTypeSchema = z.enum(['string', 'number', 'boolean']);
export type WorkflowInputType = z.infer<typeof workflowInputTypeSchema>;

export const workflowInputValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type WorkflowInputValue = z.infer<typeof workflowInputValueSchema>;

export const workflowInputNameRegex = /^[a-z0-9][a-z0-9_]{0,31}$/;
export const workflowStepIdRegex = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const workflowInputDeclSchema = z.object({
  name: z.string().min(1).max(32),
  type: workflowInputTypeSchema.default('string'),
  description: z.string().default(''),
  required: z.boolean().default(false),
  default: workflowInputValueSchema.optional(),
});
export type WorkflowInputDecl = z.infer<typeof workflowInputDeclSchema>;

export const workflowInputSummarySchema = z.object({
  name: z.string(),
  type: workflowInputTypeSchema,
  description: z.string(),
  required: z.boolean(),
  default: workflowInputValueSchema.optional(),
});
export type WorkflowInputSummary = z.infer<typeof workflowInputSummarySchema>;

/** `workflow.md` 的保存输入（工具 `workflow_save` 只收完整文本）。 */
export const workflowSaveInputSchema = z.object({
  workflow_id: z.string(),
  content: z.string(),
});
export type WorkflowSaveInput = z.infer<typeof workflowSaveInputSchema>;

export const workflowSaveOutputSchema = z.object({
  ok: z.boolean(),
  workflowId: z.string(),
  valid: z.boolean(),
  error: z.string().optional(),
});
export type WorkflowSaveOutput = z.infer<typeof workflowSaveOutputSchema>;

// --- RPC 契约（设计稿 §3.5.3）---------------------------------------------------

export const workflowsListInputSchema = z.object({ botId: z.string().min(1) });

export const workflowLastRunSchema = z.object({
  runId: z.string(),
  status: z.string(),
  finishedAt: z.number().nullable(),
  conversationId: z.string().nullable(),
});
export type WorkflowLastRun = z.infer<typeof workflowLastRunSchema>;

export const workflowsListItemSchema = z.object({
  workflowId: z.string(),
  name: z.string(),
  description: z.string(),
  valid: z.boolean(),
  error: z.string().optional(),
  inputs: z.array(workflowInputSummarySchema),
  stepCount: z.number().int(),
  updatedAt: z.number(),
  lastRun: workflowLastRunSchema.optional(),
});
export type WorkflowsListItem = z.infer<typeof workflowsListItemSchema>;

export const workflowsListOutputSchema = z.object({
  workflows: z.array(workflowsListItemSchema),
});

export const workflowsGetInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
});

export const workflowStepSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  /** 一句话摘要：脚本命令 / 工具名 / prompt 首行。 */
  summary: z.string(),
  /** P1：步骤级条件（模板字符串，真值才执行；缺省 = 总执行）。 */
  when: z.string().optional(),
  /** P1：失败策略（缺省 stop = 失败即停；continue = 记录失败并继续）。 */
  onError: z.enum(WORKFLOW_ON_ERROR_MODES).optional(),
  /** P1：失败后的重试次数（0–3，缺省 0）。 */
  retries: z.number().int().optional(),
});
export type WorkflowStepSummary = z.infer<typeof workflowStepSummarySchema>;

export const workflowsGetOutputSchema = z.object({
  workflowId: z.string(),
  name: z.string(),
  description: z.string(),
  valid: z.boolean(),
  error: z.string().optional(),
  content: z.string(),
  inputs: z.array(workflowInputSummarySchema),
  steps: z.array(workflowStepSummarySchema),
  timeoutMs: z.number().int(),
  scripts: z.array(z.string()),
  updatedAt: z.number(),
});
export type WorkflowsGetOutput = z.infer<typeof workflowsGetOutputSchema>;

export const workflowsRunInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
  conversationId: z.string().min(1),
  inputs: z.record(z.string(), workflowInputValueSchema).optional(),
});

export const workflowsRunOutputSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
});
export type WorkflowsRunOutput = z.infer<typeof workflowsRunOutputSchema>;

export const workflowsDeleteInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
});
export const workflowsDeleteOutputSchema = z.object({ ok: z.boolean() });

/**
 * `workflows.save`（P1 桌面端编辑 / 另存）：保存 workflow.md 完整文本，与 Bot 工具
 * `workflow_save`（`workflowSaveInputSchema`，id 用 snake_case）同一实现。定义不合法
 * 不是抛错，而是返回 `{ ok: false, valid: false, error }`（旧文件保留不动）。
 */
export const workflowsSaveInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
  content: z.string(),
});
export type WorkflowsSaveInput = z.infer<typeof workflowsSaveInputSchema>;

export const workflowsSaveOutputSchema = workflowSaveOutputSchema;
export type WorkflowsSaveOutput = WorkflowSaveOutput;

// --- P1：运行历史（从 runs 表按 workflowId 聚合，不建新表、零迁移）---------------

export const workflowRunHistoryItemSchema = z.object({
  runId: z.string(),
  /** 父任务 run id（由任务体系触发时；直接工具调用为空）。 */
  taskId: z.string().nullable(),
  status: z.string(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  /** 失败 / 取消原因摘要（已脱敏，≤2000 字）；成功为 null。 */
  errorSummary: z.string().nullable(),
  conversationId: z.string().nullable(),
});
export type WorkflowRunHistoryItem = z.infer<typeof workflowRunHistoryItemSchema>;

export const workflowsRunsInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
  /** 键集游标（上一页最后一行的 createdAt + runId），取严格更旧的行。 */
  before: z.object({ createdAt: z.number(), runId: z.string().min(1) }).optional(),
});

export const workflowsRunsOutputSchema = z.object({
  runs: z.array(workflowRunHistoryItemSchema),
  hasMore: z.boolean(),
});
export type WorkflowsRunsOutput = z.infer<typeof workflowsRunsOutputSchema>;

// --- P1：版本快照（es-git，`bots/{botId}/home/workflows/.git`）-----------------

export const workflowVersionSchema = z.object({
  commit: z.string(),
  message: z.string(),
  createdAt: z.number(),
  /** 是否最近一次触及该工作流的版本（最新一条提交；同一列表里有且只有一条为 true）。 */
  current: z.boolean(),
});
export type WorkflowVersion = z.infer<typeof workflowVersionSchema>;

export const workflowsVersionsInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
});
export const workflowsVersionsOutputSchema = z.object({ versions: z.array(workflowVersionSchema) });
export type WorkflowsVersionsOutput = z.infer<typeof workflowsVersionsOutputSchema>;

export const workflowsVersionGetInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
  commit: z.string().min(1),
});
export const workflowsVersionGetOutputSchema = z.object({
  workflowId: z.string(),
  commit: z.string(),
  content: z.string(),
  createdAt: z.number(),
});
export type WorkflowsVersionGetOutput = z.infer<typeof workflowsVersionGetOutputSchema>;

export const workflowsRestoreVersionInputSchema = workflowsVersionGetInputSchema;
export const workflowsRestoreVersionOutputSchema = z.object({
  ok: z.boolean(),
  /** 回滚产生的新版本 commit。 */
  commit: z.string(),
  workflowId: z.string(),
});

// --- P1：定时任务 / 触发器「到点运行工作流」的动作标记 ----------------------------
//
// 不新增表 / 列（零迁移）：动作以一行 HTML 注释形式嵌在 schedule / trigger 的 note
// 开头，人类阅读与 Markdown 渲染时不可见；触发时由 ScheduleService / TriggerService
// 解析出来，走与右栏运行同一套任务系统（`orchestrator.startWorkflowTask`）。

export const WORKFLOW_ACTION_MARKER_PREFIX = '<!--kepcup-run-workflow:';
export const WORKFLOW_ACTION_MARKER_SUFFIX = '-->';

export interface WorkflowActionSpec {
  workflowId: string;
  inputs: Record<string, WorkflowInputValue>;
}

/** 构造带工作流动作标记的 note（标记在第一行，后面是给人 / 模型看的说明文字）。 */
export function buildWorkflowActionNote(spec: WorkflowActionSpec, text = ''): string {
  const cleanText = text.trim();
  const marker = `${WORKFLOW_ACTION_MARKER_PREFIX}${JSON.stringify({
    workflowId: spec.workflowId,
    inputs: spec.inputs,
  })}${WORKFLOW_ACTION_MARKER_SUFFIX}`;
  return cleanText.length > 0 ? `${marker}\n${cleanText}` : marker;
}

/**
 * 解析 note 开头的工作流动作标记：不是动作 note 或标记损坏返回 null。
 * 返回的 `text` 是去掉标记后的说明文字。
 */
export function parseWorkflowActionNote(
  note: string,
): { spec: WorkflowActionSpec; text: string } | null {
  const trimmed = note.replace(/^\uFEFF/, '');
  if (!trimmed.startsWith(WORKFLOW_ACTION_MARKER_PREFIX)) return null;
  const lineEnd = trimmed.indexOf('\n');
  const firstLine = lineEnd === -1 ? trimmed : trimmed.slice(0, lineEnd);
  const rest = lineEnd === -1 ? '' : trimmed.slice(lineEnd + 1).trim();
  if (!firstLine.endsWith(WORKFLOW_ACTION_MARKER_SUFFIX)) return null;
  const json = firstLine.slice(
    WORKFLOW_ACTION_MARKER_PREFIX.length,
    firstLine.length - WORKFLOW_ACTION_MARKER_SUFFIX.length,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const workflowId = record['workflowId'];
  if (typeof workflowId !== 'string' || !isValidWorkflowId(workflowId)) return null;
  const rawInputs = record['inputs'];
  const inputs: Record<string, WorkflowInputValue> = {};
  if (rawInputs !== null && typeof rawInputs === 'object' && !Array.isArray(rawInputs)) {
    for (const [key, value] of Object.entries(rawInputs as Record<string, unknown>)) {
      const checked = workflowInputValueSchema.safeParse(value);
      if (checked.success) inputs[key] = checked.data;
    }
  }
  return { spec: { workflowId, inputs }, text: rest };
}

/** 去掉 note 开头的工作流动作标记（展示用）。 */
export function workflowActionNoteText(note: string): string {
  const parsed = parseWorkflowActionNote(note);
  return parsed === null ? note : parsed.text;
}

/** 步骤类型的白名单工具（设计稿 §3.1.2）：`tool` 步骤只能调用这些工具。 */
export const WORKFLOW_STEP_TOOL_WHITELIST = [
  'read',
  'ls',
  'find',
  'grep',
  'write',
  'edit',
  'bash',
  'web_search',
  'web_fetch',
  'present',
  'send_message',
  'remember',
  'recall_memory',
  'wiki_search',
  'wiki_read',
] as const;
export type WorkflowStepTool = (typeof WORKFLOW_STEP_TOOL_WHITELIST)[number];

/** 工作流相关的五个 Bot 工具名。 */
export const WORKFLOW_TOOL_NAMES = [
  'workflow_list',
  'workflow_get',
  'workflow_save',
  'workflow_delete',
  'workflow_run',
] as const;
