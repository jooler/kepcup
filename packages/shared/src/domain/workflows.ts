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
/**
 * 整次工作流的默认时限（10 分钟）与上限（240 分钟 = 4 小时）。
 * 上限与任务墙钟默认值（`TASK_LOOP_DEFAULTS.maxWallMinutes = 240`）对齐：发版这类
 * 多小时流水线可以在一个工作流里跑完；再长需要同时调高任务墙钟设置。
 */
export const WORKFLOW_TIMEOUT_DEFAULT_MS = 600_000;
export const WORKFLOW_TIMEOUT_MAX_MS = 14_400_000;
/** 单个步骤的默认时限与上限（步骤级 `timeout_ms`，缺省 = 不单独限时，只受工作流级兜底）。 */
export const WORKFLOW_STEP_TIMEOUT_MAX_MS = 14_400_000;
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
/** `workflow_run` 一次同步等待的最大时长（与任务级时限同量级：工作流上限 240 分钟）。 */
export const WORKFLOW_RUN_TIMEOUT_MS = WORKFLOW_TIMEOUT_MAX_MS;
/** 每次运行的临时目录（`vars.tmp`）的保留时长（24h GC）。 */
export const WORKFLOW_RUNS_TMP_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Bot Home 下存放工作流的目录名（`bots/{botId}/home/workflows/`；清空 Bot Home 时保留）。 */
export const WORKFLOW_HOME_DIR_NAME = 'workflows';
/** 运行临时目录名（位于 `bots/{botId}/home/workflows/.runs/{runId}/`）。 */
export const WORKFLOW_RUNS_DIR = '.runs';

/** P2：frontmatter `tags` 的上限（去重后的标签个数 / 单个标签字数）。 */
export const WORKFLOW_TAGS_MAX = 10;
export const WORKFLOW_TAG_MAX_CHARS = 32;

/** P2：工作流导出包（`.kepworkflow`，ZIP）。 */
export const WORKFLOW_PACKAGE_FORMAT = 'kepcup-workflow';
export const WORKFLOW_PACKAGE_VERSION = 1;
export const WORKFLOW_PACKAGE_SUFFIX = '.kepworkflow';
export const WORKFLOW_PACKAGE_MANIFEST_FILE = 'manifest.json';
export const WORKFLOW_PACKAGE_DEFINITION_FILE = 'workflow.md';

/** 工作流 id（slug）合法判定。 */
export function isValidWorkflowId(value: string): boolean {
  return WORKFLOW_ID_REGEX.test(value);
}

export const workflowIdSchema = z
  .string()
  .min(1)
  .max(WORKFLOW_ID_MAX_LENGTH)
  .regex(WORKFLOW_ID_REGEX, 'invalid workflow id');

export type WorkflowId = z.infer<typeof workflowIdSchema>;

/**
 * 「目标已存在同 id 工作流」冲突的结构化标记（放在 `AppError.details`）：`.kepworkflow`
 * 导入没带 `overwrite: true` 被拒，或 `workflows.duplicate`（另存为新工作流）目标已存在
 * 被拒。前端据此判定「是否覆盖」确认 / 「已存在」文案，不靠匹配中文报错文案；错误码仍是
 * INVALID_INPUT。
 */
export const WORKFLOW_IMPORT_CONFLICT_REASON = 'workflow_exists';
export interface WorkflowImportConflictDetails {
  reason: typeof WORKFLOW_IMPORT_CONFLICT_REASON;
  workflowId: string;
}

/** `.kepworkflow` 包内的 manifest.json（导出包格式 / 版本 / 来源 id）。 */
export const workflowPackageManifestSchema = z.object({
  format: z.literal(WORKFLOW_PACKAGE_FORMAT),
  version: z.literal(WORKFLOW_PACKAGE_VERSION),
  workflowId: workflowIdSchema,
  name: z.string().default(''),
  exportedAt: z.number().int().positive(),
});
export type WorkflowPackageManifest = z.infer<typeof workflowPackageManifestSchema>;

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
  /** P2：frontmatter `tags`（规范化后；旧工作流缺省 = 空数组）。 */
  tags: z.array(z.string()).optional(),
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
  /** P2：frontmatter `tags`（规范化后；旧工作流缺省 = 空数组）。 */
  tags: z.array(z.string()).optional(),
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
 * P2：导出单个工作流为 `.kepworkflow` 包（ZIP：manifest.json + workflow.md +
 * scripts/**；不含 `.git` / `.runs`）。`path` 是保存对话框选出的目标路径。
 */
export const workflowsExportInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
  path: z.string().min(1).max(4096),
});
export type WorkflowsExportInput = z.infer<typeof workflowsExportInputSchema>;

export const workflowsExportOutputSchema = z.object({
  path: z.string(),
  bytes: z.number().int(),
  workflowId: z.string(),
  /** 包内的脚本相对路径（`scripts/` 下，POSIX 分隔）。 */
  scripts: z.array(z.string()),
});
export type WorkflowsExportOutput = z.infer<typeof workflowsExportOutputSchema>;

/**
 * P2：从 `.kepworkflow` 包导入工作流。目标 id 缺省用包内 id；显式指定不同 id 时
 * 视为另存为新工作流（frontmatter 顶层 `id` 会同步改写为目标 id）。目标已存在时默认
 * 拒绝，只有 `overwrite: true` 才覆盖（覆盖前先备份，失败还原）。
 */
export const workflowsImportInputSchema = z.object({
  botId: z.string().min(1),
  path: z.string().min(1).max(4096),
  workflowId: z.string().min(1).optional(),
  overwrite: z.boolean().optional(),
});
export type WorkflowsImportInput = z.infer<typeof workflowsImportInputSchema>;

export const workflowsImportOutputSchema = z.object({
  workflowId: z.string(),
  name: z.string(),
  scripts: z.array(z.string()),
  /** 是否覆盖了已存在的同名工作流。 */
  overwritten: z.boolean(),
});
export type WorkflowsImportOutput = z.infer<typeof workflowsImportOutputSchema>;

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

/**
 * `workflows.duplicate`（桌面端「另存为新工作流」）：把源工作流的 workflow.md 与 `scripts/`
 * 一并复制为新 id（frontmatter 顶层 `id` 改写为目标 id；不复制 `.git` / `.runs`，源工作流
 * 不被改动）。`content` 可选 = 编辑中的草稿（缺省读源 workflow.md）；传入草稿时不要求源定义
 * 可解析（源无效、草稿修好也可另存），源 `scripts/` 仍须安全可读。目标已存在拒绝，错误码
 * INVALID_INPUT，`details = { reason: 'workflow_exists', workflowId }`；与源同 id / 源不可用
 * 拒绝（INVALID_INPUT，不带 details）。
 */
export const workflowsDuplicateInputSchema = z.object({
  botId: z.string().min(1),
  workflowId: z.string().min(1),
  newWorkflowId: z.string().min(1),
  content: z.string().optional(),
});
export type WorkflowsDuplicateInput = z.infer<typeof workflowsDuplicateInputSchema>;

export const workflowsDuplicateOutputSchema = z.object({
  workflowId: z.string(),
  name: z.string(),
  /** 新工作流复制过去的脚本（`scripts/xxx` 形式，带 `scripts/` 前缀、POSIX 分隔）。 */
  scripts: z.array(z.string()),
});
export type WorkflowsDuplicateOutput = z.infer<typeof workflowsDuplicateOutputSchema>;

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

/**
 * 步骤类型的白名单工具（设计稿 §3.1.2）：`tool` 步骤只能调用这些工具。
 * `git_remote`：工作流里发版 / 同步分支等 git 远程操作的工具通道（审批照常）；
 * `list_tasks`：只读，用于「等其它 Bot 空闲」这类步骤的条件判断。
 */
export const WORKFLOW_STEP_TOOL_WHITELIST = [
  'read',
  'ls',
  'find',
  'grep',
  'write',
  'edit',
  'bash',
  'git_remote',
  'list_tasks',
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
