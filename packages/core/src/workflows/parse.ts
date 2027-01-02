import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { load as loadYaml } from 'js-yaml';
import {
  WORKFLOW_DESCRIPTION_MAX_CHARS,
  WORKFLOW_LLM_MAX_CHARS_DEFAULT,
  WORKFLOW_LLM_MAX_CHARS_LIMIT,
  WORKFLOW_NAME_MAX_CHARS,
  WORKFLOW_STEPS_MAX,
  WORKFLOW_STEP_RETRIES_MAX,
  WORKFLOW_STEP_TOOL_WHITELIST,
  WORKFLOW_STEP_TIMEOUT_MAX_MS,
  WORKFLOW_TAG_MAX_CHARS,
  WORKFLOW_TAGS_MAX,
  WORKFLOW_TIMEOUT_DEFAULT_MS,
  WORKFLOW_TIMEOUT_MAX_MS,
  isValidWorkflowId,
  workflowInputNameRegex,
  workflowInputValueSchema,
  workflowStepIdRegex,
  type WorkflowInputDecl,
  type WorkflowInputType,
  type WorkflowInputValue,
} from '@kepcup/shared';

/**
 * `workflow.md` 的解析与校验（docs/design/74-bot-workflows.md §3.1.2）。
 *
 * 文件形态：YAML frontmatter（`---` 包围）+ 自由 Markdown 正文（运行时不用，只给人 /
 * Bot 看）。字段全部可选有默认；不认识的字段一律报错（防拼写错误静默失效）。校验是
 * 纯函数：解析失败给出可直接回给 Bot 的可读原因（带行号，能定位时）。
 */

export type WorkflowStepType = 'script' | 'llm' | 'tool';

/** P1 步骤控制流（三种步骤共用）：`when` 真值才执行、`on_error` 失败策略、`retries` 重试次数。 */
interface WorkflowStepControl {
  /** 模板字符串；渲染后为空 / false / 0 时跳过该步（缺省 = 总执行）。 */
  when?: string;
  /** 失败策略（缺省 stop）；continue 记录失败并继续后续步骤。 */
  onError?: 'stop' | 'continue';
  /** 失败后的重试次数（0–3，缺省 0；只重跑该步，不重跑已完成步骤）。 */
  retries?: number;
}

export interface WorkflowScriptStep extends WorkflowStepControl {
  id: string;
  name: string;
  type: 'script';
  run: string;
  args: string[];
  cwd: 'workflow' | 'run';
  timeoutMs?: number;
}

export interface WorkflowLlmStep extends WorkflowStepControl {
  id: string;
  name: string;
  type: 'llm';
  prompt: string;
  maxChars: number;
}

export interface WorkflowToolStep extends WorkflowStepControl {
  id: string;
  name: string;
  type: 'tool';
  tool: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
}

export type WorkflowStep = WorkflowScriptStep | WorkflowLlmStep | WorkflowToolStep;

export interface ParsedWorkflow {
  id: string;
  name: string;
  description: string;
  /** P2：frontmatter `tags`（已 trim / 去重 / 忽略空值）。 */
  tags: string[];
  inputs: WorkflowInputDecl[];
  timeoutMs: number;
  steps: WorkflowStep[];
  /** 自由 Markdown 正文（不参与执行）。 */
  body: string;
}

export type WorkflowParseResult =
  { ok: true; workflow: ParsedWorkflow } | { ok: false; error: string };

const TOP_LEVEL_KEYS = new Set([
  'id',
  'name',
  'description',
  'version',
  'tags',
  'inputs',
  'timeout_ms',
  'steps',
]);
const INPUT_KEYS = new Set(['name', 'type', 'description', 'required', 'default']);
const STEP_KEYS = new Set([
  'id',
  'name',
  'type',
  'run',
  'args',
  'cwd',
  'timeout_ms',
  'prompt',
  'max_chars',
  'tool',
  'when',
  'on_error',
  'retries',
]);

const TEMPLATE_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const SCRIPT_PATH_HINT = /[\\/]|\.(?:sh|bash|zsh|mjs|cjs|js|ts|py|rb|pl|ps1)$/i;

class WorkflowValidationError extends Error {}

function fail(message: string): never {
  throw new WorkflowValidationError(message);
}

/** 在原文里找 key（顶层或步骤内）所在行号（1-based），找不到返回 null。 */
export function findLineOf(source: string, key: string): number | null {
  const lines = source.split(/\r?\n/);
  const pattern = new RegExp(`^\\s*(?:-\\s+)?${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`);
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i]!)) return i + 1;
  }
  return null;
}

/** 拆出 frontmatter（含结束 `---` 之后的内容）；无 frontmatter 或未闭合返回 null。 */
export function splitWorkflowFrontmatter(
  source: string,
): { frontmatter: string; body: string; frontmatterStartLine: number } | null {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---')) return null;
  const lines = text.split('\n');
  if (lines[0]!.trim() !== '---') return null;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === '---') {
      return {
        frontmatter: lines.slice(1, i).join('\n'),
        body: lines.slice(i + 1).join('\n'),
        frontmatterStartLine: 2,
      };
    }
  }
  return null;
}

function lineHint(source: string, needle: string): string {
  const line = findLineOf(source, needle);
  return line === null ? '' : `（第 ${line} 行）`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertKnownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string,
  source: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail(
        `${where}有未知字段 \`${key}\`${lineHint(source, key)}；允许的字段：${[...allowed].join(' / ')}`,
      );
    }
  }
}

function asString(value: unknown, field: string, source: string): string {
  if (typeof value !== 'string') {
    fail(`${field} 必须是字符串${lineHint(source, field)}`);
  }
  return value;
}

function validateTemplateExprs(
  text: string,
  context: {
    field: string;
    source: string;
    inputNames: ReadonlySet<string>;
    earlierStepIds: ReadonlySet<string>;
  },
): void {
  for (const match of text.matchAll(TEMPLATE_RE)) {
    const expr = (match[1] ?? '').trim();
    const hint = `模板 \`{{${expr}}}\`（${context.field}）`;
    if (expr === 'vars.tmp') continue;
    if (expr.startsWith('inputs.')) {
      const name = expr.slice('inputs.'.length);
      if (!context.inputNames.has(name)) {
        fail(`${hint}引用了未声明的输入参数 \`${name}\`${lineHint(context.source, 'inputs')}`);
      }
      continue;
    }
    if (expr.startsWith('steps.')) {
      const rest = expr.slice('steps.'.length);
      const dot = rest.lastIndexOf('.');
      if (dot <= 0) {
        fail(`${hint}格式不对，应为 \`steps.<id>.output\` 或 \`steps.<id>.status\``);
      }
      const refId = rest.slice(0, dot);
      const field = rest.slice(dot + 1);
      if (field !== 'output' && field !== 'status') {
        fail(`${hint}只能引用 \`steps.<id>.output\` 或 \`steps.<id>.status\``);
      }
      if (!context.earlierStepIds.has(refId)) {
        fail(`${hint}只能引用前面已定义的步骤（\`${refId}\` 不存在或排在本步骤之后）`);
      }
      continue;
    }
    fail(
      `${hint}无法识别；可用变量：{{inputs.<name>}}、{{steps.<id>.output}}、{{steps.<id>.status}}、{{vars.tmp}}`,
    );
  }
  // 未闭合的 `{{` 也报错（防拼写错误静默残留）。
  const stripped = text.replace(TEMPLATE_RE, '');
  if (stripped.includes('{{') || stripped.includes('}}')) {
    fail(
      `${context.field} 里有未闭合的模板括号（\`{{\` / \`}}\`）${lineHint(context.source, 'args')}`,
    );
  }
}

function validateArgsValue(
  value: unknown,
  context: {
    field: string;
    source: string;
    inputNames: ReadonlySet<string>;
    earlierStepIds: ReadonlySet<string>;
  },
): void {
  if (typeof value === 'string') {
    validateTemplateExprs(value, context);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      validateArgsValue(entry, { ...context, field: `${context.field}[${index}]` }),
    );
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      validateArgsValue(entry, { ...context, field: `${context.field}.${key}` });
    }
  }
}

/**
 * 校验脚本命令字面量：`run` 不接受模板；路径类的 token 必须是相对路径且不越界
 * （拒绝绝对路径、`..`、`~`；存在时 realpath 必须仍在工作流目录内 —— 符号链接逃逸）。
 * `cwd: 'run'` 时交由运行时沙箱判定，这里只做字面量检查。
 */
export function validateScriptRun(
  run: string,
  options: { cwd: 'workflow' | 'run'; workflowDir?: string; source: string },
): void {
  const command = run.trim();
  if (command.length === 0) fail('script 步骤的 run 不能为空');
  if (/[\r\n]/.test(command)) fail('script 步骤的 run 必须是单行命令');
  if (/\{\{|\}\}/.test(command)) {
    fail('script 步骤的 run 字段不支持模板变量（只允许 args 参数使用模板）');
  }
  if (options.cwd !== 'workflow') return;
  const tokens = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^["']|["']$/g, '');
    if (token.length === 0) continue;
    const isPathLike = SCRIPT_PATH_HINT.test(token);
    if (!isPathLike) continue;
    if (token.startsWith('/') || token.startsWith('~') || /^[A-Za-z]:[\\/]/.test(token)) {
      fail(`run 里不能使用绝对路径 \`${token}\`：脚本必须放在工作流目录内（如 scripts/xxx.mjs）`);
    }
    const segments = token.split(/[\\/]+/);
    if (segments.includes('..')) {
      fail(`run 里的路径 \`${token}\` 不能包含 \`..\`（不能越出工作流目录）`);
    }
    if (options.workflowDir !== undefined) {
      // 存在时检查符号链接逃逸（realpath 必须在工作流目录内）。
      try {
        const candidate = path.resolve(options.workflowDir, token);
        if (existsSync(candidate)) {
          const real = realpathSync(candidate);
          const rootReal = realpathSync(options.workflowDir);
          const relative = path.relative(rootReal, real);
          if (relative.startsWith('..') || path.isAbsolute(relative)) {
            fail(`run 里的路径 \`${token}\` 经符号链接指向工作流目录之外，拒绝`);
          }
        }
      } catch (error) {
        if (error instanceof WorkflowValidationError) throw error;
        // 文件系统不可用（纯解析场景）时跳过 realpath 检查。
      }
    }
  }
}

/**
 * 解析并校验一份 `workflow.md`。`slug` 是目录名（工作流 id）；frontmatter 里若写了
 * `id` 必须与它一致。校验通过返回规范化后的定义。
 */
export function parseWorkflow(source: string, slug: string): WorkflowParseResult {
  try {
    return { ok: true, workflow: parseWorkflowOrThrow(source, slug) };
  } catch (error) {
    if (error instanceof WorkflowValidationError) {
      return { ok: false, error: error.message };
    }
    return {
      ok: false,
      error: `解析 workflow.md 失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function parseWorkflowOrThrow(source: string, slug: string): ParsedWorkflow {
  // id 规则以 shared 的 WORKFLOW_ID_REGEX（isValidWorkflowId，≤64 字符、不含下划线）为单一
  // 事实来源：这里不能用步骤 id 的 workflowStepIdRegex（允许 `_`、上限 48），否则 49–64 字符的
  // id 永远存不进来、含 `_` 的 slug 保存时被拒但报错口径也不同。
  if (!isValidWorkflowId(slug)) {
    fail('工作流 id（目录名）只能用小写字母、数字与连字符，且以字母或数字开头（≤64 字符）');
  }
  const split = splitWorkflowFrontmatter(source);
  if (split === null) {
    fail('workflow.md 必须以 `---` 开头的 YAML frontmatter 起始，并以单独一行 `---` 结束');
  }
  let raw: unknown;
  try {
    raw = loadYaml(split.frontmatter);
  } catch (error) {
    const mark = (error as { mark?: { line?: number } }).mark;
    const line =
      mark?.line !== undefined ? `（第 ${mark.line + split.frontmatterStartLine} 行附近）` : '';
    fail(
      `YAML frontmatter 语法错误${line}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (raw === null || raw === undefined) raw = {};
  if (!isRecord(raw)) fail('workflow.md 的 frontmatter 必须是映射（key: value）');
  const data = raw as Record<string, unknown>;
  assertKnownKeys(data, TOP_LEVEL_KEYS, 'frontmatter ', source);

  let id = slug;
  if (data['id'] !== undefined) {
    const declared = asString(data['id'], 'id', source).trim();
    if (declared !== slug) {
      fail(`frontmatter 里的 id \`${declared}\` 必须与目录名（工作流 id）\`${slug}\` 一致`);
    }
    id = declared;
  }

  let name = id;
  if (data['name'] !== undefined) {
    name = asString(data['name'], 'name', source).trim();
    if (name.length === 0) name = id;
    if ([...name].length > WORKFLOW_NAME_MAX_CHARS) {
      fail(`name 过长（最多 ${WORKFLOW_NAME_MAX_CHARS} 字）`);
    }
  }

  let description = '';
  if (data['description'] !== undefined) {
    description = asString(data['description'], 'description', source).trim();
    if ([...description].length > WORKFLOW_DESCRIPTION_MAX_CHARS) {
      fail(`description 过长（最多 ${WORKFLOW_DESCRIPTION_MAX_CHARS} 字）`);
    }
  }

  if (data['version'] !== undefined) {
    const version = data['version'];
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      fail('version 必须是 ≥1 的整数');
    }
  }

  // --- tags（P2，可选）：去重 / 忽略空值 / 单个长度与个数上限 ---
  const tags: string[] = [];
  if (data['tags'] !== undefined) {
    if (!Array.isArray(data['tags'])) fail('tags 必须是字符串数组');
    for (const [index, entry] of (data['tags'] as unknown[]).entries()) {
      if (typeof entry !== 'string') fail(`tags[${index}] 必须是字符串`);
      const tag = entry.trim();
      if (tag.length === 0) continue;
      if ([...tag].length > WORKFLOW_TAG_MAX_CHARS) {
        fail(`tags[${index}] 过长（每个标签最多 ${WORKFLOW_TAG_MAX_CHARS} 字）`);
      }
      if (!tags.includes(tag)) tags.push(tag);
    }
    if (tags.length > WORKFLOW_TAGS_MAX) {
      fail(`tags 最多 ${WORKFLOW_TAGS_MAX} 个（当前去重后 ${tags.length} 个）`);
    }
  }

  let timeoutMs = WORKFLOW_TIMEOUT_DEFAULT_MS;
  if (data['timeout_ms'] !== undefined) {
    const value = data['timeout_ms'];
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > WORKFLOW_TIMEOUT_MAX_MS
    ) {
      fail(`timeout_ms 必须是 1–${WORKFLOW_TIMEOUT_MAX_MS} 的整数（毫秒）`);
    }
    timeoutMs = value;
  }

  // --- inputs ---
  const inputs: WorkflowInputDecl[] = [];
  const inputNames = new Set<string>();
  if (data['inputs'] !== undefined) {
    if (!Array.isArray(data['inputs'])) fail('inputs 必须是数组');
    for (const [index, entry] of (data['inputs'] as unknown[]).entries()) {
      if (!isRecord(entry)) fail(`inputs[${index}] 必须是对象`);
      const item = entry as Record<string, unknown>;
      assertKnownKeys(item, INPUT_KEYS, `inputs[${index}] `, source);
      const inputName = asString(item['name'], `inputs[${index}].name`, source).trim();
      if (!workflowInputNameRegex.test(inputName)) {
        fail(
          `inputs[${index}].name \`${inputName}\` 不合法（小写字母 / 数字 / 下划线，以字母或数字开头，≤32 字符）`,
        );
      }
      if (inputNames.has(inputName)) fail(`inputs 里有重复的参数名 \`${inputName}\``);
      const type = item['type'] === undefined ? 'string' : item['type'];
      if (type !== 'string' && type !== 'number' && type !== 'boolean') {
        fail(`inputs[${index}].type 只能是 string / number / boolean`);
      }
      const inputDescription =
        item['description'] === undefined
          ? ''
          : asString(item['description'], `inputs[${index}].description`, source);
      const required = item['required'] === undefined ? false : item['required'];
      if (typeof required !== 'boolean') fail(`inputs[${index}].required 必须是 true / false`);
      let defaultValue: WorkflowInputValue | undefined;
      if (item['default'] !== undefined) {
        const parsed = workflowInputValueSchema.safeParse(item['default']);
        if (!parsed.success) fail(`inputs[${index}].default 只能是 string / number / boolean`);
        if (typeof parsed.data !== (type as WorkflowInputType)) {
          fail(`inputs[${index}].default 的类型与 type（${type}）不一致`);
        }
        defaultValue = parsed.data;
      }
      inputs.push({
        name: inputName,
        type,
        description: inputDescription,
        required,
        ...(defaultValue !== undefined ? { default: defaultValue } : {}),
      });
      inputNames.add(inputName);
    }
  }

  // --- steps ---
  const rawSteps = data['steps'];
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    fail('steps 必填，且至少包含一个步骤');
  }
  if (rawSteps.length > WORKFLOW_STEPS_MAX) {
    fail(`steps 最多 ${WORKFLOW_STEPS_MAX} 步（当前 ${rawSteps.length} 步）`);
  }
  const steps: WorkflowStep[] = [];
  const stepIds = new Set<string>();
  for (const [index, entry] of rawSteps.entries()) {
    const where = `steps[${index}]`;
    if (!isRecord(entry)) fail(`${where} 必须是对象`);
    const item = entry as Record<string, unknown>;
    assertKnownKeys(item, STEP_KEYS, `${where} `, source);
    const stepId = asString(item['id'], `${where}.id`, source).trim();
    if (!workflowStepIdRegex.test(stepId)) {
      fail(
        `${where}.id \`${stepId}\` 不合法（小写字母 / 数字 / 下划线 / 连字符，以字母或数字开头，≤48 字符）`,
      );
    }
    if (stepIds.has(stepId)) fail(`步骤 id 重复：\`${stepId}\``);
    const stepName =
      item['name'] === undefined
        ? stepId
        : asString(item['name'], `${where}.name`, source).trim() || stepId;
    const type = item['type'];
    if (type !== 'script' && type !== 'llm' && type !== 'tool') {
      fail(`${where}.type 必须是 script / llm / tool`);
    }
    const stepContext = {
      source,
      inputNames,
      earlierStepIds: new Set(stepIds),
    };
    // P1 控制流字段（三种步骤共用）：校验后按需写入每一步。
    let when: string | undefined;
    if (item['when'] !== undefined) {
      const rawWhen = asString(item['when'], `${where}.when`, source);
      if (rawWhen.trim().length === 0) fail(`${where}.when 不能为空`);
      validateTemplateExprs(rawWhen, { ...stepContext, field: `${where}.when` });
      when = rawWhen;
    }
    let onError: 'stop' | 'continue' | undefined;
    if (item['on_error'] !== undefined) {
      if (item['on_error'] !== 'stop' && item['on_error'] !== 'continue') {
        fail(`${where}.on_error 只能是 stop（默认，失败即停）或 continue（记录失败并继续）`);
      }
      onError = item['on_error'];
    }
    let retries: number | undefined;
    if (item['retries'] !== undefined) {
      const value = item['retries'];
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > WORKFLOW_STEP_RETRIES_MAX
      ) {
        fail(`${where}.retries 必须是 0–${WORKFLOW_STEP_RETRIES_MAX} 的整数`);
      }
      retries = value;
    }
    const control: WorkflowStepControl = {
      ...(when !== undefined ? { when } : {}),
      ...(onError !== undefined ? { onError } : {}),
      ...(retries !== undefined ? { retries } : {}),
    };
    if (type === 'script') {
      for (const key of ['prompt', 'max_chars', 'tool'] as const) {
        if (item[key] !== undefined) fail(`script 步骤不支持字段 \`${key}\`（${where} ${stepId}）`);
      }
      const run = asString(item['run'], `${where}.run`, source);
      const cwd = item['cwd'] === undefined ? 'workflow' : item['cwd'];
      if (cwd !== 'workflow' && cwd !== 'run') {
        fail(`${where}.cwd 只能是 workflow（默认）或 run`);
      }
      validateScriptRun(run, { cwd, source });
      let args: string[] = [];
      if (item['args'] !== undefined) {
        if (!Array.isArray(item['args'])) fail(`${where}.args 必须是字符串数组`);
        args = (item['args'] as unknown[]).map((arg, argIndex) => {
          if (typeof arg !== 'string') fail(`${where}.args[${argIndex}] 必须是字符串`);
          validateTemplateExprs(arg, { ...stepContext, field: `${where}.args[${argIndex}]` });
          return arg;
        });
      }
      let stepTimeout: number | undefined;
      if (item['timeout_ms'] !== undefined) {
        const value = item['timeout_ms'];
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 1 ||
          value > WORKFLOW_STEP_TIMEOUT_MAX_MS
        ) {
          fail(`${where}.timeout_ms 必须是 1–${WORKFLOW_STEP_TIMEOUT_MAX_MS} 的整数（毫秒）`);
        }
        stepTimeout = value;
      }
      steps.push({
        ...control,
        id: stepId,
        name: stepName,
        type: 'script',
        run: run.trim(),
        args,
        cwd,
        ...(stepTimeout !== undefined ? { timeoutMs: stepTimeout } : {}),
      });
    } else if (type === 'llm') {
      for (const key of ['run', 'args', 'cwd', 'timeout_ms', 'tool'] as const) {
        if (item[key] !== undefined) fail(`llm 步骤不支持字段 \`${key}\`（${where} ${stepId}）`);
      }
      const prompt = asString(item['prompt'], `${where}.prompt`, source);
      if (prompt.trim().length === 0) fail(`${where}.prompt 不能为空`);
      validateTemplateExprs(prompt, { ...stepContext, field: `${where}.prompt` });
      let maxChars = WORKFLOW_LLM_MAX_CHARS_DEFAULT;
      if (item['max_chars'] !== undefined) {
        const value = item['max_chars'];
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 1 ||
          value > WORKFLOW_LLM_MAX_CHARS_LIMIT
        ) {
          fail(`${where}.max_chars 必须是 1–${WORKFLOW_LLM_MAX_CHARS_LIMIT} 的整数`);
        }
        maxChars = value;
      }
      steps.push({ ...control, id: stepId, name: stepName, type: 'llm', prompt, maxChars });
    } else {
      for (const key of ['run', 'cwd', 'prompt', 'max_chars'] as const) {
        if (item[key] !== undefined) fail(`tool 步骤不支持字段 \`${key}\`（${where} ${stepId}）`);
      }
      const tool = asString(item['tool'], `${where}.tool`, source).trim();
      if (!(WORKFLOW_STEP_TOOL_WHITELIST as readonly string[]).includes(tool)) {
        fail(
          `${where}.tool \`${tool}\` 不在工作流可用工具白名单内；可用：${WORKFLOW_STEP_TOOL_WHITELIST.join('、')}`,
        );
      }
      let toolArgs: Record<string, unknown> = {};
      if (item['args'] !== undefined) {
        if (!isRecord(item['args'])) fail(`${where}.args 必须是对象`);
        toolArgs = item['args'] as Record<string, unknown>;
        validateArgsValue(toolArgs, { ...stepContext, field: `${where}.args` });
      }
      let stepTimeout: number | undefined;
      if (item['timeout_ms'] !== undefined) {
        const value = item['timeout_ms'];
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 1 ||
          value > WORKFLOW_STEP_TIMEOUT_MAX_MS
        ) {
          fail(`${where}.timeout_ms 必须是 1–${WORKFLOW_STEP_TIMEOUT_MAX_MS} 的整数（毫秒）`);
        }
        stepTimeout = value;
      }
      steps.push({
        ...control,
        id: stepId,
        name: stepName,
        type: 'tool',
        tool,
        args: toolArgs,
        ...(stepTimeout !== undefined ? { timeoutMs: stepTimeout } : {}),
      });
    }
    stepIds.add(stepId);
  }

  return {
    id,
    name,
    description,
    tags,
    inputs,
    timeoutMs,
    steps,
    body: split.body,
  };
}

/** frontmatter 顶层 `id` 键（含 YAML 允许的引号键形式）。 */
const FRONTMATTER_ID_KEY_RE = /^(?:id|"id"|'id')[ \t]*:/;

/**
 * 把 frontmatter 顶层 `id:` 改写为目标 id（导入 `/` 另存为新 id 时用）。只有原定义
 * 显式写了顶层 `id` 才改写；没有 `id` 字段时原样返回（解析时默认取目录名）。
 *
 * 边角处理：`id` 写成块标量 / 折行标量（`id: |`、`id:` 换行缩进接值）时，连它的缩进
 * 续行一起替换/去掉，避免留下孤立缩进行变成非法 YAML；重复的 `id` 键只保留一条。
 * 其余行（注释、其它键、正文）原样保留；文件换行统一为 LF（与原实现一致）。
 */
export function rewriteWorkflowFrontmatterId(source: string, targetId: string): string {
  if (splitWorkflowFrontmatter(source) === null) return source;
  const lines = source
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  if (lines[0]?.trim() !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return source;
  const out: string[] = [lines[0]!];
  let replaced = false;
  let i = 1;
  while (i < end) {
    const line = lines[i]!;
    if (FRONTMATTER_ID_KEY_RE.test(line)) {
      if (!replaced) {
        out.push(`id: ${targetId}`);
        replaced = true;
      }
      i += 1;
      // 跳过该标量的续行（缩进行；以及后面仍跟缩进续行的空行）。
      while (i < end) {
        const next = lines[i]!;
        if (/^[ \t]/.test(next)) {
          i += 1;
          continue;
        }
        if (next.trim().length === 0) {
          let lookahead = i + 1;
          while (lookahead < end && lines[lookahead]!.trim().length === 0) lookahead += 1;
          if (lookahead < end && /^[ \t]/.test(lines[lookahead]!)) {
            i = lookahead;
            continue;
          }
        }
        break;
      }
      continue;
    }
    out.push(line);
    i += 1;
  }
  if (!replaced) return source;
  out.push(...lines.slice(end));
  return out.join('\n');
}

/**
 * P1 `when` 条件的真值判断：渲染后的字符串去掉首尾空白后为空、`false`（不分大小写）或
 * `0` 视为假，其它非空为真（设计稿 §3.1.2）。
 */
export function isWorkflowWhenTruthy(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === '0') return false;
  return trimmed.toLowerCase() !== 'false';
}

/** 一步的摘要（右栏列表 / 详情与 `workflow_get` 用）。 */
export function summarizeStep(step: WorkflowStep): string {
  if (step.type === 'script') {
    const args = step.args.length > 0 ? ` ${step.args.join(' ')}` : '';
    return `${step.run}${args}`;
  }
  if (step.type === 'llm') {
    const firstLine = step.prompt.trim().split('\n')[0] ?? '';
    return firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine;
  }
  return `工具 ${step.tool}`;
}

/** 模板渲染上下文。 */
export interface WorkflowTemplateContext {
  inputs: Record<string, string>;
  stepOutputs: ReadonlyMap<string, string>;
  stepStatus: ReadonlyMap<string, string>;
  tmpDir: string;
  /**
   * 把 `{{steps.<id>.output}}` 替换成结果时做什么包装（LLM 步骤把脚本 / 上一步输出
   * 用不可信边界包裹；传给工具参数与脚本参数时不包）。
   */
  wrapStepOutput?: (stepId: string, output: string) => string;
}

/** 渲染一个字符串里的模板变量（未知表达式抛错，解析阶段已拦住）。 */
export function renderWorkflowTemplate(text: string, context: WorkflowTemplateContext): string {
  return text.replace(TEMPLATE_RE, (_match, rawExpr: string) => {
    const expr = rawExpr.trim();
    if (expr === 'vars.tmp') return context.tmpDir;
    if (expr.startsWith('inputs.')) {
      const name = expr.slice('inputs.'.length);
      return context.inputs[name] ?? '';
    }
    if (expr.startsWith('steps.')) {
      const rest = expr.slice('steps.'.length);
      const dot = rest.lastIndexOf('.');
      const refId = rest.slice(0, dot);
      const field = rest.slice(dot + 1);
      if (field === 'status') return context.stepStatus.get(refId) ?? '';
      const output = context.stepOutputs.get(refId) ?? '';
      return context.wrapStepOutput !== undefined ? context.wrapStepOutput(refId, output) : output;
    }
    throw new Error(`未知模板变量：{{${expr}}}`);
  });
}

/** 递归渲染工具参数的字符串值。 */
export function renderWorkflowArgs(value: unknown, context: WorkflowTemplateContext): unknown {
  if (typeof value === 'string') return renderWorkflowTemplate(value, context);
  if (Array.isArray(value)) return value.map((entry) => renderWorkflowArgs(entry, context));
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = renderWorkflowArgs(entry, context);
    }
    return result;
  }
  return value;
}

/** POSIX shell 单引号转义（脚本参数模板值用；避免把输出拼成额外命令）。 */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
