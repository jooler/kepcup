import { Type } from 'typebox';
import {
  AppError,
  ASK_USER_FIELDS_MAX,
  ASK_USER_OPTION_MAX_CHARS,
  askUserFieldsSchema,
  TASK_ATTACHMENTS_MAX,
  TASK_CAPABILITIES_MAX,
  TASK_CLAIM_PATHS_MAX,
  TASK_INSTRUCTION_MAX_CHARS,
  TASK_PEER_MESSAGE_MAX_CHARS,
  TASK_PEER_SEND_MAX_PER_RUN,
  TASK_PEER_WAIT_TTL_MAX_MS,
  TASK_PEER_WAIT_TTL_MS,
  TASK_SOURCE_MESSAGES_MAX,
  TASK_TITLE_MAX_CHARS,
  type AskUserField,
  type AskUserMode,
  type RunStatus,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';
import type { AttachmentsService } from '../domain/attachments.js';
import type { ToolGateway } from '../gateway/index.js';
import { detachUploadedAttachments, uploadAttachmentPaths } from './attachment-paths.js';
import { WORKFLOW_TASK_MARKER_PREFIX } from '../workflows/marker.js';

/**
 * 任务管理工具（D75，docs/design/30-supervisor-and-tasks.md §4.1）：对话层用
 * `start_task` / `inject_task` / `cancel_task` / `list_tasks` 枚举化地路由。
 * 任务结果不进对话（不提供原文转发工具）：用户在任务卡上自行查看执行报告，
 * 对话轮按结论口径转述（成功默认一句；失败 / 风险才展开，§6.1）。宿主（TaskHost）
 * 逐项校验归属、状态与配额；这里只做参数校验与执行期的深度校验——任务内
 * 调用 `start_task` 一律拒绝（深度 1，§2.2）。本文件只定义工具，不注册进任何
 * 工具面（对话轮工具面由 W2 组装）。
 */

/** Task state as tools report it: `queued` rows are `submitted` (§3.1). */
export type TaskState =
  'submitted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface StartTaskInput {
  title: string;
  instruction: string;
  /** The user's original messages the task works from (verbatim in its brief, §2.4.5). */
  sourceMessageIds: string[];
  /**
   * Write task: takes the cwd write lease for its whole run (§5.1). `true` =
   * the whole cwd, a glob array = declared write domains (D123), `false` /
   * omitted = read-only. A continuation without `writes` inherits the source
   * task's declaration.
   */
  writes?: boolean | string[];
  /**
   * Cwd root. Omitted: a background write task defaults to `home`; otherwise
   * the bound workdir when available, else `home`. `home` is the bot's own
   * persistent folder (D154) and supports no glob write domains.
   */
  /** `'workspace' | 'workdir' | 'home'`, or an absolute path of another bound workdir. */
  cwd?: string | undefined;
  /**
   * D140-4: run the task in an isolated `git worktree` next to the workdir
   * (`<workdir parent>/.worktree/`). Write tasks only, built-in engine only;
   * the changes come back through a「应用到工作目录」card.
   */
  isolation?: 'worktree' | undefined;
  /** Replay this settled task's process into the new one (D56 budget, §7.1). */
  continuesTaskId?: string | undefined;
  /**
   * D153 / D154: a background task — no card, no status line, no user-facing
   * settlement; its result only goes back to the background turn. A background
   * write task defaults to the bot's own home (even when a workdir is bound)
   * and may write only home or the conversation workspace; a background turn
   * can only dispatch background tasks. Default false.
   */
  background?: boolean | undefined;
  /**
   * D91: external capability ids (`<capabilities>` ids such as `app:github`) the task mounts one
   * by one; omitted / empty = none (the rest stays reachable through `capability_search`).
   */
  capabilities?: string[] | undefined;
}

export interface StartTaskResult {
  taskId: string;
  /** The row's true state: terminal when it settled synchronously. */
  state: TaskState;
  /** Why a submitted task waits (concurrency / write lease); null otherwise. */
  queueReason: string | null;
  /**
   * The turn being retried had already started this very task (审查 L6): it
   * is returned instead of a duplicate.
   */
  alreadyStarted?: boolean;
  /**
   * D91: declared capabilities that are not `ready` right now (expired authorization, disabled …):
   * accepted, but the task does not mount them.
   */
  notReadyCapabilities?: string[];
}

export interface InjectTaskInput {
  taskId: string;
  text: string;
  sourceMessageIds?: string[] | undefined;
  /**
   * D115 附件直注：注入坞直带的附件 id（已上传到任务所在会话、未绑定）。core
   * 校验归属后 claim 到注入条目；`inject_task` 工具不收它——Bot 侧靠
   * source_message_ids 引用带附件的原消息。
   */
  attachmentIds?: string[] | undefined;
  /**
   * Replaces the inject tail's「对话中的你追加了新的指令」framing (D114: a
   * delegation supplement comes from another Bot, not the task owner).
   */
  note?: string | undefined;
}

export interface InjectTaskResult {
  /**
   * delivered = the task sees it (steered now, or folded into its brief / the
   * next steer); queued = the run could not take it (it is ending, or an
   * engine without steering, §8.2) — recorded only, no later delivery here.
   */
  delivery: 'delivered' | 'queued';
}

/** D123: `send_to_task` — a message to a sibling task (task tool surface only). */
export interface SendToTaskInput {
  taskId: string;
  text: string;
  sourceMessageIds?: string[] | undefined;
  /** Files uploaded into the conversation and bound to the delivered peer_message entry. */
  attachmentIds?: string[] | undefined;
}

/** D123: `wait_for_task` — block on a sibling task's terminal state. */
export interface WaitForTaskInput {
  taskId: string;
  /** Defaults to `TASK_PEER_WAIT_TTL_MS`, capped at `TASK_PEER_WAIT_TTL_MAX_MS`. */
  timeoutMinutes?: number | undefined;
}

export type PeerTaskStatus = 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'still_running';

export interface WaitForTaskResult {
  status: PeerTaskStatus;
  /** Terminal result text (clipped to `TASK_PEER_WAIT_RESULT_MAX_CHARS`). */
  resultDigest?: string;
  /** `still_running`: why the target is not running yet. */
  queueReason?: string;
}

/** D123 §5: runtime claim of a path subset inside the task's write domain. */
export interface ClaimTaskInput {
  paths: string[];
  reason: string;
}

export interface ReleaseTaskInput {
  paths?: string[] | undefined;
}

export interface ClaimTaskResult {
  paths: string[];
  reason: string;
  since: number;
}

export interface CancelTaskResult {
  taskId: string;
  state: TaskState;
  message: string;
}

export interface TaskSummary {
  taskId: string;
  title: string;
  state: TaskState;
  status: RunStatus;
  writes: boolean;
  /** D123: declared write domains (null = whole cwd / not declared). */
  writeDomains?: string[] | null;
  cwd: string | null;
  createdAt: number;
  endedAt: number | null;
  queueReason: string | null;
  /**
   * D123 ③: ms the task queued before its model run started (absent = not
   * launched yet, or it never queued). Only the task itself reads it — the
   * turn's `<tasks>` segment ignores it.
   */
  startupQueueMs?: number;
  /** D123 ③: why it queued before starting (absent = no reason recorded). */
  startupQueueReason?: string | null;
  awaitingInput: boolean;
  injectable: boolean;
  /** Latest visible progress line of the task (if any), clipped. */
  lastProgress: string | null;
  error: string | null;
  /** D140-1: the first paths this task claimed / auto-claimed (capped). */
  claimedPaths?: string[] | undefined;
  /** D140-1: the claim set is longer than the carried head. */
  claimedPathsMore?: boolean | undefined;
  /** D91: the external capability ids the task declared (absent = none). */
  capabilities?: string[] | undefined;
}

/**
 * `list_tasks` 的自己的任务行：Bot 全域（跨全部对话）的视角，带来源对话信息。
 * 不在当前对话里的任务只读（`injectable=false`，`inject_task` / `cancel_task` 的
 * 归属校验仍只认本对话），并在输出里标注 `来源对话：…`。
 */
export interface OwnTaskSummary extends TaskSummary {
  /** 任务所在的对话 id。 */
  conversationId: string;
  /** 是否调用方当前对话（false = 其它对话里的任务，只读，不可注入 / 取消）。 */
  currentConversation: boolean;
  /** 来源对话的单行标签（类型 + 标题 / 对方 Bot 名 + 对话 id）；当前对话为 null。 */
  sourceConversation: string | null;
}

/**
 * `list_tasks({ include_other_bots: true })` 里其它 Bot 正在执行的任务行：只带
 * 纯工作状态（不加写域 / cwd / 认领路径 / 错误详情 / 进度），恒不可注入。
 * `taskId` 就是 run id：双方在同一个会话里时，对方可用 `inspect_task_process` /
 * `get_run` / `get_run_steps` 只读查看该任务的执行详情（2026-12-30）。
 */
export interface OtherBotTaskSummary {
  taskId: string;
  title: string;
  state: TaskState;
  status: RunStatus;
  queueReason: string | null;
  awaitingInput: boolean;
  /** D91: declared capability ids (absent = none). */
  capabilities?: string[] | undefined;
  injectable: false;
  /** 所属 Bot 的 id 与名称。 */
  botId: string;
  botName: string;
}

/** `stateLine` 只需要的工作状态字段（自己的任务与跨 Bot 任务共用）。 */
interface TaskLineView {
  taskId: string;
  title: string;
  state: TaskState;
  queueReason: string | null;
  awaitingInput: boolean;
  lastProgress?: string | null | undefined;
  error?: string | null | undefined;
  capabilities?: string[] | undefined;
  injectable: boolean;
  /** 其它对话里的任务才带：来源对话标签（当前对话 / 未标注 = 省略）。 */
  sourceConversation?: string | null | undefined;
  /** false = 其它对话里的任务（`可注入：否（其它对话）`）；省略 / true = 本对话。 */
  currentConversation?: boolean | undefined;
}

/**
 * The host the task tools drive (implemented by `TaskHost`). Validation
 * failures throw `AppError` (codes INVALID_INPUT / NOT_FOUND /
 * RUN_ALREADY_FINISHED / TASK_LIMIT_REACHED / NOT_SUPPORTED); the tools turn
 * them into tool errors.
 */
export interface TaskToolFacade {
  start(identity: RunIdentity, input: StartTaskInput): Promise<StartTaskResult>;
  inject(
    identity: RunIdentity,
    input: InjectTaskInput,
    options?: { backgroundOnly?: boolean },
  ): Promise<InjectTaskResult>;
  cancel(
    identity: RunIdentity,
    input: { taskId: string; reason: string },
    options?: { backgroundOnly?: boolean },
  ): Promise<CancelTaskResult>;
  /** 本对话里调用者自己的任务（进行中 + 窗口内已结算）。 */
  list(identity: RunIdentity): Promise<TaskSummary[]>;
  /**
   * `list_tasks` 自己的任务视图：调用者 Bot 跨全部对话的任务（进行中 +
   * 窗口内已结算），每条带来源对话信息；其它对话的任务只读（`injectable=false`）。
   * 团队部署按调用方主体过滤其它对话（fail-closed）。
   */
  listAll(identity: RunIdentity): Promise<OwnTaskSummary[]>;
  /**
   * `list_tasks({ include_other_bots: true })` 的跨 Bot 视图：其它 Bot 正在执行
   * 的任务，只给工作状态。团队部署中调用方无主体时返回空列表（fail-closed）。
   */
  listOtherBots(identity: RunIdentity): Promise<OtherBotTaskSummary[]>;
  /** D123 (task surface only): message a sibling task. */
  send?(identity: RunIdentity, input: SendToTaskInput): Promise<InjectTaskResult>;
  /** D123 (task surface only): wait for a sibling task's terminal state. */
  wait?(
    identity: RunIdentity,
    input: WaitForTaskInput,
    signal: AbortSignal,
  ): Promise<WaitForTaskResult>;
  /** D123 (task surface only): claim a path subset inside the write domain. */
  claim?(identity: RunIdentity, input: ClaimTaskInput): Promise<ClaimTaskResult>;
  /** D123 (task surface only): release claimed paths (no paths = all). */
  release?(identity: RunIdentity, input: ReleaseTaskInput): Promise<string[]>;
  /**
   * §2.4.6 (task side): asks the user on a visible question card and waits for
   * the answer (a card option, or the turn's inject_task). Optional: only the
   * task host provides it; `ask_user` is registered for tasks when present.
   */
  ask?(
    identity: RunIdentity,
    input: { question: string; options: string[]; mode?: AskUserMode; fields?: AskUserField[] },
    signal: AbortSignal,
  ): Promise<string>;
}

/** Bounds of the ask_user options (the card renders them as buttons). */
export const ASK_USER_OPTIONS_MAX = 6;

/** Normalized `ask_user` input shared by the task and turn surfaces. */
export interface AskUserQuestionInput {
  question: string;
  options: string[];
  mode: AskUserMode;
  fields?: AskUserField[] | undefined;
}

/**
 * Turn-side handler: posts the question card and returns immediately. The
 * turn ends here (the card is the visible output); the user's answer starts
 * the next turn as a regular user message. Tasks block instead (below).
 */
export type AskUserTurnHandler = (
  identity: RunIdentity,
  input: AskUserQuestionInput,
) => Promise<{ messageId: string }>;

/** Host facade for a conversation turn's `ask_user` (posts the card, no waiting). */
export interface ConversationQuestionFacade {
  ask(identity: RunIdentity, input: AskUserQuestionInput): Promise<{ messageId: string }>;
}

/**
 * `ask_user` (design 30 §2.4.6): a task that cannot go on without the user's
 * decision asks on a question card bound to it and waits; the user's pick goes
 * straight into the task. A conversation turn uses the same card but never
 * blocks: it posts the question and ends the turn, and the answer comes back
 * as the next user message.
 */
export function buildAskUserTool(input: {
  identity: RunIdentity;
  ask?: NonNullable<TaskToolFacade['ask']> | undefined;
  askTurn?: AskUserTurnHandler | undefined;
}): ToolDefinition {
  const { identity, ask, askTurn } = input;
  const isTask = identity.loopType === 'task';
  const tool: ToolDefinition<{
    question: string;
    options?: string[];
    mode?: AskUserMode;
    fields?: unknown;
  }> = {
    name: 'ask_user',
    description: isTask
      ? '任务无法继续、必须由用户做决定时向用户提问：问题与候选答案以卡片形式出现在对话里，本次调用会一直等到用户回答（用户点选的选项，或在对话里自由回答后由对话中的你转交），返回用户的回答。' +
        '只问真正需要用户拍板的事，一次一个问题；能自己判断的不要问。' +
        `mode：single（缺省，单选）/ multi（多选，回答是选中项的 JSON 列表；用户也可以自行输入新条目加入多选）/ form（简单表单，fields 至多 ${ASK_USER_FIELDS_MAX} 个字段，回答是「字段名 → 值」的 JSON）。只需补充几项信息时用 form，别连续问多次。`
      : '需要用户拍板、或要一次收集几项信息时向用户提问：问题与候选答案以卡片形式出现在对话里，本轮随即结束；用户回答后会以一条新消息回到你，你再继续。' +
        '适合让用户在几个方案里选择、或用表单收集结构化信息；普通的追问、寒暄直接写在回复里，不要用卡片代替对话。一次只问一个，能自己判断的不要问。' +
        `mode：single（缺省，单选）/ multi（多选，回答是选中项的 JSON 列表；用户也可以自行输入新条目加入多选）/ form（简单表单，fields 至多 ${ASK_USER_FIELDS_MAX} 个字段，回答是「字段名 → 值」的 JSON）。`,
    parameters: Type.Object(
      {
        question: Type.String({ description: '要问用户的问题（说明背景与影响）' }),
        options: Type.Optional(
          Type.Array(Type.String(), {
            description: `single / multi 的候选答案，1~${ASK_USER_OPTIONS_MAX} 个（多选至少 2 个）、每个不超过 ${ASK_USER_OPTION_MAX_CHARS} 字；multi 下用户还可以自行补充候选之外的新条目，也可以在对话里另行回答`,
          }),
        ),
        mode: Type.Optional(
          Type.Union([Type.Literal('single'), Type.Literal('multi'), Type.Literal('form')], {
            description: '提问方式，缺省 single',
          }),
        ),
        fields: Type.Optional(
          Type.Array(
            Type.Object({
              name: Type.String({
                description: '字段键（字母 / 数字 / 下划线），回答 JSON 里用它',
              }),
              label: Type.String({ description: '给用户看的字段名' }),
              type: Type.Union(
                [
                  Type.Literal('text'),
                  Type.Literal('number'),
                  Type.Literal('date'),
                  Type.Literal('select'),
                ],
                { description: 'date 为 YYYY-MM-DD；select 需要 options' },
              ),
              options: Type.Optional(
                Type.Array(Type.String(), { description: 'select 的选项（2~12 个）' }),
              ),
              required: Type.Optional(Type.Boolean()),
            }),
            { description: `form 的字段（1~${ASK_USER_FIELDS_MAX} 个）` },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, ctx) => {
      if (!isTask && identity.loopType !== 'turn') {
        return fail('NOT_SUPPORTED', 'ask_user 只用于对话轮与任务');
      }
      if (isTask && ask === undefined) {
        return fail('NOT_SUPPORTED', '这个执行没有任务提问通道');
      }
      if (!isTask && askTurn === undefined) {
        return fail('NOT_SUPPORTED', '这个对话不能向用户发提问卡');
      }
      let question: string;
      try {
        question = nonEmpty(params.question, 'question', TASK_INSTRUCTION_MAX_CHARS);
      } catch (error) {
        return fail('INVALID_INPUT', error instanceof Error ? error.message : String(error));
      }
      const mode: AskUserMode = params.mode ?? 'single';
      if (mode === 'form') {
        const fields = askUserFieldsSchema.safeParse(params.fields);
        if (!fields.success) {
          const issue = fields.error.issues[0];
          const where =
            issue !== undefined && issue.path.length > 0 ? `fields.${issue.path.join('.')}：` : '';
          return fail('INVALID_INPUT', `表单字段不对（${where}${issue?.message ?? '格式错误'}）`);
        }
        if (!isTask) {
          try {
            await askTurn!(identity, { question, options: [], mode, fields: fields.data });
            return {
              ok: true,
              content: '问题卡已发给用户，本轮结束；用户回答后会以一条新消息回到你。',
              terminate: true,
            };
          } catch (error) {
            if (error instanceof AppError) return fail(String(error.code), error.message);
            return fail('INTERNAL', error instanceof Error ? error.message : String(error));
          }
        }
        try {
          const answer = await ask!(
            identity,
            { question, options: [], mode, fields: fields.data },
            ctx.signal,
          );
          return {
            ok: true,
            content: answer.startsWith('用户在问题卡上的回答') ? answer : `用户的回答：${answer}`,
          };
        } catch (error) {
          if (error instanceof AppError) return fail(String(error.code), error.message);
          return fail('INTERNAL', error instanceof Error ? error.message : String(error));
        }
      }
      const options = Array.isArray(params.options)
        ? [
            ...new Set(
              params.options
                .filter((option): option is string => typeof option === 'string')
                .map((option) => option.trim())
                .filter((option) => option.length > 0),
            ),
          ]
        : [];
      if (options.length < 1 || options.length > ASK_USER_OPTIONS_MAX) {
        return fail('INVALID_INPUT', `options 需要 1~${ASK_USER_OPTIONS_MAX} 个非空候选答案`);
      }
      if (mode === 'multi' && options.length < 2) {
        return fail('INVALID_INPUT', '多选至少要 2 个候选答案');
      }
      // Each option is a button on the card and a line in every bot's context
      // (D75 审查 H1): short answers only — the background goes in the question.
      if (options.some((option) => option.length > ASK_USER_OPTION_MAX_CHARS)) {
        return fail(
          'INVALID_INPUT',
          `每个候选答案最多 ${ASK_USER_OPTION_MAX_CHARS} 字；背景说明写进 question`,
        );
      }
      if (!isTask) {
        try {
          await askTurn!(identity, { question, options, mode });
          return {
            ok: true,
            content: '问题卡已发给用户，本轮结束；用户回答后会以一条新消息回到你。',
            terminate: true,
          };
        } catch (error) {
          if (error instanceof AppError) return fail(String(error.code), error.message);
          return fail('INTERNAL', error instanceof Error ? error.message : String(error));
        }
      }
      try {
        const answer = await ask!(identity, { question, options, mode }, ctx.signal);
        return {
          ok: true,
          content: answer.startsWith('用户在问题卡上的回答') ? answer : `用户的回答：${answer}`,
        };
      } catch (error) {
        if (error instanceof AppError) return fail(String(error.code), error.message);
        return fail('INTERNAL', error instanceof Error ? error.message : String(error));
      }
    },
  };
  return tool as ToolDefinition;
}

function fail(code: string, message: string): ToolResult {
  return { ok: false, content: message, errorCode: code };
}

async function guarded(run: () => Promise<ToolResult | Promise<ToolResult>>): Promise<ToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppError) return fail(String(error.code), error.message);
    return fail('INTERNAL', error instanceof Error ? error.message : String(error));
  }
}

function sourceIds(value: unknown): string[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || id.trim() === '')) {
    return 'source_message_ids 必须是消息 id 字符串数组';
  }
  const ids = [...new Set((value as string[]).map((id) => id.trim()))];
  if (ids.length > TASK_SOURCE_MESSAGES_MAX) {
    return `source_message_ids 最多 ${TASK_SOURCE_MESSAGES_MAX} 条`;
  }
  return ids;
}

/** `inject_task` / `send_to_task` 的附件路径参数：非空字符串数组、去重、≤ TASK_ATTACHMENTS_MAX。 */
function attachmentPathsArg(value: unknown): string[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((p) => typeof p !== 'string' || p.trim() === '')) {
    return 'attachment_paths 必须是文件路径字符串数组';
  }
  const paths = [...new Set((value as string[]).map((p) => p.trim()))];
  if (paths.length > TASK_ATTACHMENTS_MAX) {
    return `attachment_paths 最多 ${TASK_ATTACHMENTS_MAX} 个`;
  }
  return paths;
}

async function uploadTaskAttachmentPaths(input: {
  identity: RunIdentity;
  gateway: ToolGateway | undefined;
  attachments: AttachmentsService | undefined;
  paths: readonly string[];
  signal?: AbortSignal | undefined;
}): Promise<{ ok: true; ids: string[] } | { ok: false; result: ToolResult }> {
  if (input.paths.length === 0) return { ok: true, ids: [] };
  if (
    input.gateway === undefined ||
    input.attachments === undefined ||
    input.identity.conversationId === null
  ) {
    return {
      ok: false,
      result: fail('INVALID_INPUT', '当前环境不支持通过 attachment_paths 上传附件'),
    };
  }
  const outcome = await uploadAttachmentPaths({
    identity: input.identity,
    conversationId: input.identity.conversationId,
    gateway: input.gateway,
    attachments: input.attachments,
    filePaths: input.paths,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    approvalReason: '向任务追加附件需要读取该路径',
  });
  if (!outcome.ok) return { ok: false, result: fail(outcome.errorCode, outcome.content) };
  return { ok: true, ids: outcome.uploaded.map((attachment) => attachment.id) };
}

/** D91: `start_task.capabilities` — a string array, trimmed + deduped, at most TASK_CAPABILITIES_MAX. */
function capabilityIds(value: unknown): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || id.trim() === '')) {
    return 'capabilities 必须是能力 id 字符串数组（取 <capabilities> 里的 id）';
  }
  const ids = [...new Set((value as string[]).map((id) => id.trim()))];
  if (ids.length > TASK_CAPABILITIES_MAX) return `capabilities 最多 ${TASK_CAPABILITIES_MAX} 个`;
  return ids;
}

function nonEmpty(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AppError('INVALID_INPUT', `${field} 不能为空`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new AppError('INVALID_INPUT', `${field} 最多 ${max} 字`);
  return trimmed;
}

function stateLine(summary: TaskLineView): string {
  const parts = [`[${summary.taskId}] ${summary.title}`, summary.state];
  if (summary.sourceConversation) parts.push(`来源对话：${summary.sourceConversation}`);
  if (summary.queueReason) parts.push(summary.queueReason);
  if (summary.awaitingInput) parts.push('等待用户输入');
  // In-flight progress stays off the model (status overlay only). Incomplete
  // stops keep the last line so the Bot can see where the task stopped.
  if (
    summary.lastProgress &&
    (summary.state === 'cancelled' || summary.state === 'failed' || summary.state === 'interrupted')
  ) {
    parts.push(`停在：${summary.lastProgress}`);
  }
  if (summary.error) parts.push(`错误：${summary.error}`);
  if (summary.capabilities !== undefined && summary.capabilities.length > 0) {
    parts.push(`能力：${summary.capabilities.join('、')}`);
  }
  if (summary.state === 'submitted' || summary.state === 'running') {
    parts.push(
      summary.currentConversation === false
        ? '可注入：否（其它对话）'
        : `可注入：${summary.injectable ? '是' : '否'}`,
    );
  }
  return parts.join('  ');
}

/** 控制字符（C0 / DEL）与 bidi 覆写字符：其它 Bot 的模型文本里可能夹带。 */
// eslint-disable-next-line no-control-regex -- 就是要匹配控制字符
const UNSAFE_LINE_CHARS = /[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

/** 单行化：把换行 / 控制符 / bidi 覆写压成空格并折叠空白。 */
function oneLine(text: string): string {
  return text.replace(UNSAFE_LINE_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

/** 其它 Bot 的任务行：带所属 Bot 的标识，其余字段与自己的任务同一格式。 */
function otherBotStateLine(summary: OtherBotTaskSummary): string {
  // 其它 Bot 的标题 / Bot 名称可能含换行或控制符（模型写的），压成单行，避免伪造出
  // 看起来像另一条任务 / 另一个 Bot 的行；整行再过一遍，任何字段都不带出换行与控制符。
  const name = oneLine(summary.botName);
  const id = oneLine(summary.botId);
  const bot = name.length > 0 ? `${name}（${id}）` : id.length > 0 ? id : '未知 Bot';
  // 只拼纯工作状态字段（不扩散整对象）：即使调用方多带了 error / lastProgress 也不会输出。
  const line = `Bot：${bot}  ${stateLine({
    taskId: summary.taskId,
    title: oneLine(summary.title),
    state: summary.state,
    queueReason: summary.queueReason,
    awaitingInput: summary.awaitingInput,
    ...(summary.capabilities !== undefined ? { capabilities: summary.capabilities } : {}),
    injectable: false,
  })}`;
  return line.replace(UNSAFE_LINE_CHARS, ' ');
}

/** 自己的任务行（Bot 全域）：跨对话任务带来源对话并标明只读（不可注入）。 */
function ownStateLine(summary: OwnTaskSummary): string {
  // 标题 / 错误 / 进度 / 来源对话都可能是模型或其它对话里用户产出的文字：压成单行
  // 并剔除控制符 / bidi 覆写，避免在 list_tasks 输出里伪造出额外的任务行或
  // 「可注入」标记。
  const source = summary.currentConversation ? '' : oneLine(summary.sourceConversation ?? '');
  const crossConversation = !summary.currentConversation;
  return stateLine({
    taskId: summary.taskId,
    title: oneLine(summary.title),
    state: summary.state,
    queueReason: summary.queueReason === null ? null : oneLine(summary.queueReason),
    awaitingInput: summary.awaitingInput,
    ...(summary.lastProgress !== null ? { lastProgress: oneLine(summary.lastProgress) } : {}),
    ...(summary.error !== null ? { error: oneLine(summary.error) } : {}),
    ...(summary.capabilities !== undefined ? { capabilities: summary.capabilities } : {}),
    ...(source.length > 0 ? { sourceConversation: source } : {}),
    ...(crossConversation ? { currentConversation: false } : {}),
    injectable: crossConversation ? false : summary.injectable,
  });
}

export function buildTaskTools(input: {
  identity: RunIdentity;
  tasks: TaskToolFacade;
  /** 附件路径上传（`inject_task.attachment_paths`）；缺省 = 不支持路径上传。 */
  gateway?: ToolGateway | undefined;
  attachments?: AttachmentsService | undefined;
  /**
   * D153: this turn is a background transaction. It can only dispatch
   * background tasks (an explicit `background: false` is ignored) and its
   * `inject_task` / `cancel_task` may only touch background tasks.
   */
  background?: boolean | undefined;
  /** D90: this turn only read 「事项更新」 notices (see ResponseToolDeps.updateNotice). */
  updateNotice?:
    | {
        messageIds: readonly string[];
        startBlocked: () => string | null;
      }
    | undefined;
}): ToolDefinition[] {
  const { identity, tasks, updateNotice, gateway, attachments } = input;
  const backgroundTurn = input.background === true;

  const startTask: ToolDefinition<{
    title: string;
    instruction: string;
    source_message_ids: string[];
    writes?: boolean | string[];
    cwd?: string;
    isolation?: 'worktree';
    continues_task_id?: string;
    capabilities?: string[];
    continue_turn?: boolean;
    background?: boolean;
  }> = {
    name: 'start_task',
    description:
      '把一件需要动手或耗时的事派成一个任务（异步执行：文件、命令、浏览器、生成图片 / 语音 / 视频、长时间研究都在任务里做），立即返回 task_id，不等它完成。' +
      '对话轮只有只读查询工具（无 bash / 写入）；任务拥有完整工具面（bash、写文件、浏览器等），执行中会按需申请权限——本轮做不了的，就用 start_task 派任务去做。' +
      '任务完成后它的结果会交回给你，由你决定怎么告诉用户；过程中只有一条状态通知会更新给用户看（不堆消息）。' +
      'instruction 写清要做什么、要什么结果、约束；source_message_ids 填用户的原消息 id（任务会看到原文与附件）。' +
      'writes 必须显式设置：普通任务省略等同 writes=false（只读），接续任务（continues_task_id）省略继承来源任务声明；写任务被按只读派出后执行到写入会被硬拒（RUN_READ_ONLY），只能取消重派。writes=true 表示要改文件——写任务默认并行（多个写任务可同时改同一目录，互斥是文件级认领、先到先得：任务首次写入某路径即认领，后来者收到 WRITE_CLAIMED，由任务间 send_to_task / wait_for_task 协调；因此交代各任务写不同的文件 / 区域）。' +
      '要收紧边界时可用 writes 传相对 cwd 的 glob 数组（如 ["apps/renderer/**","docs/**"]）声明写域，域外写入会被硬拒。凡是会改文件、跑改状态的命令、提交、安装依赖、构建产出、生成 / 写入媒体、改配置等不只纯读取的任务都是写任务，要显式传 writes=true（拿不准按写任务）；只有纯只读调研才传 writes=false。' +
      '任务的工作目录（cwd）有三种：workdir（对话绑定的主工作目录）、workspace（本对话临时区）、home（你的员工文件夹，跨对话持久，不支持写域，writes 只能 true / false）；cwd 也可直接填本对话已绑定的其它工作目录的绝对路径（见 <workdir> 列表），在那个目录里执行并取得它自己的写入租约。省略 cwd 时：后台写任务默认 home（即使绑定了 workdir）；否则有可用主工作目录用主目录，没有则 home。' +
      '任务要用 <capabilities> 里的外部能力（连接应用 / 自定义 MCP）时，在 capabilities 里列出它们的 id（如 ["app:github"]）：任务只会挂上你列出的能力，其余能力任务里也能用，但要先查一步，更慢。' +
      '要接着一条已结束的任务重做，用 continues_task_id（先 cancel_task 进行中的那条）。' +
      '调用前先写一句状态（单行、简短）：它会临时显示给用户，下一条会覆盖，不会留在对话里。' +
      '派出成功后本轮会自动结束，你不会再有说话的机会（任务卡会即时出现在对话里，结果出来后会唤醒你转述）：' +
      '所以同一条消息里还有要直接回答用户的内容，先用 send_message 说完再派；要派多个任务，或还要取消 / 补充别的任务，放在同一条回复里一起调用。' +
      '同一条回复里只要还有不结束本轮的工具，本轮就不会结束，最终回复仍会发出。' +
      '会分成前后多次调用、后面还有事要做时，把 continue_turn 填 true，否则先派出的这次会把后面的调用丢掉。' +
      '能力未就绪、任务已经同步结束时本轮不会自动结束，到时在最终回复里补一句。排队原因在任务卡上，不为排队继续本轮。' +
      (backgroundTurn
        ? '本轮是后台事务：你派出的任务都是后台任务（不出现任务卡，过程与结果都不进对话，结算也在后台完成）；用户不需要看的事才派，需要用户知道时用 send_message。'
        : ''),
    parameters: Type.Object(
      {
        title: Type.String({
          description: `任务标题（≤ ${TASK_TITLE_MAX_CHARS} 字，用户在任务卡上看到）`,
        }),
        instruction: Type.String({ description: '交给任务的完整说明' }),
        source_message_ids: Type.Array(Type.String(), {
          description: '相关的用户原消息 id（msg_…），任务简报会带上原文',
        }),
        writes: Type.Optional(
          Type.Union(
            [
              Type.Boolean(),
              Type.Array(Type.String({ description: '相对 cwd 的 glob，如 apps/renderer/**' })),
            ],
            {
              description:
                '显式设置，不要依赖省略的默认值：true = 写任务（默认与其他写任务并行，文件级先到先得认领）；glob 数组 = 声明写域（如 ["apps/renderer/**"]），域外写入会被拒绝；false / 省略 = 只读（省略等同 false）。会改文件、跑改状态的命令、提交、安装依赖、构建产出、生成 / 写入媒体、改配置或任何不只纯读取的操作都必须显式传 true 或写域数组（拿不准按 true）；只有纯只读调研才传 false。接续任务省略时继承来源任务。员工文件夹（cwd: "home"）不支持写域，只支持 true / false；后台写任务同样不支持 glob 写域，只允许 writes: true + cwd: "home"（缺省）或 "workspace"，禁止 workdir、worktree 与 glob 写域',
            },
          ),
        ),
        cwd: Type.Optional(
          Type.Union([Type.Literal('workspace'), Type.Literal('workdir'), Type.Literal('home')], {
            description:
              '工作目录：workdir（对话绑定的主工作目录）、workspace（本对话的临时区）或 home（员工自己的持久文件夹，跨对话存在）；也可以是本对话已绑定的其它工作目录的绝对路径（见 <workdir> 里的列表）。省略：后台写任务默认 home；否则有可用主工作目录用主目录，没有则 home',
          }),
        ),
        isolation: Type.Optional(
          Type.Literal('worktree', {
            description:
              'worktree = 在绑定的工作目录旁边建一个独立的 git worktree，任务在那个隔离目录里执行（只支持内置引擎的写任务）；改动先落在隔离目录，任务结束后由用户决定是否应用到工作目录。多个任务同时改同一目录又互不影响时使用',
          }),
        ),
        continues_task_id: Type.Optional(
          Type.String({ description: '接续的已结束任务 id：回放它的过程，避免重新踩坑' }),
        ),
        capabilities: Type.Optional(
          Type.Array(Type.String(), {
            description: `任务要挂的外部能力 id（取 <capabilities> 里的 id，如 app:github、mcp:fs-notes；最多 ${TASK_CAPABILITIES_MAX} 个）。任务只会挂上这里列出的能力；不列的能力任务里也能用，但要先 capability_search，更慢`,
          }),
        ),
        continue_turn: Type.Optional(
          Type.Boolean({
            description:
              '派出后你还要继续本轮（再派别的任务、回答同一条消息里的其他问题）时填 true；省略 = 派出成功后本轮自动结束',
          }),
        ),
        background: Type.Optional(
          Type.Boolean({
            description:
              '你自己发起的维护 / 检查 / 整理，用户不需要看到过程与结果时填 true：不出现任务卡，过程与结果都不进对话，结算也在后台完成。用户交代的事不要填 true。需要用户知道时在后台轮用 send_message 主动说。',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      guarded(async () => {
        // Depth 1 (§2.2): checked at execution time, not only by registration.
        if (identity.loopType === 'task') {
          return fail('NOT_SUPPORTED', '任务内不能再派任务；需要并行的子问题请用 delegate_task');
        }
        const blocked = updateNotice?.startBlocked() ?? null;
        if (blocked !== null) return fail('INVALID_INPUT', blocked);
        const ids = sourceIds(params.source_message_ids);
        if (typeof ids === 'string') return fail('INVALID_INPUT', ids);
        const writes = params.writes;
        if (
          writes !== undefined &&
          typeof writes !== 'boolean' &&
          !(Array.isArray(writes) && writes.every((pattern) => typeof pattern === 'string'))
        ) {
          return fail('INVALID_INPUT', 'writes 必须是布尔值或相对 cwd 的 glob 字符串数组');
        }
        if (
          params.cwd !== undefined &&
          params.cwd !== 'workspace' &&
          params.cwd !== 'workdir' &&
          params.cwd !== 'home' &&
          (typeof params.cwd !== 'string' || params.cwd.length === 0)
        ) {
          return fail(
            'INVALID_INPUT',
            'cwd 只能是 workspace、workdir、home，或已绑定的其它工作目录路径',
          );
        }
        if (params.isolation !== undefined && params.isolation !== 'worktree') {
          return fail('INVALID_INPUT', 'isolation 目前只支持 worktree');
        }
        const capabilities = capabilityIds(params.capabilities);
        if (typeof capabilities === 'string') return fail('INVALID_INPUT', capabilities);
        // D153: a background turn can only dispatch background tasks (no
        // downgrade to a foreground task the user would see); an explicit
        // false is ignored and said in the result.
        const background = backgroundTurn || params.background === true;
        const ignoredForeground = backgroundTurn && params.background === false;
        const instruction = nonEmpty(params.instruction, 'instruction', TASK_INSTRUCTION_MAX_CHARS);
        // D74：工作流任务的识别标记是任务简报第一行（宿主按它跳过 LLM 循环、直接执行
        // workflow.md）。模型不能用 start_task 伪造它来绕过工具面限制（如后台禁用
        // workflow_run、按 workflow 记账），这里直接拒绝。
        if (instruction.startsWith(WORKFLOW_TASK_MARKER_PREFIX)) {
          return fail('INVALID_INPUT', 'instruction 不能以保留的任务标记开头，请直接写任务说明');
        }
        const started = await tasks.start(identity, {
          title: nonEmpty(params.title, 'title', TASK_TITLE_MAX_CHARS),
          instruction,
          sourceMessageIds: ids,
          ...(writes !== undefined ? { writes } : {}),
          ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
          ...(params.isolation !== undefined ? { isolation: params.isolation } : {}),
          ...(params.continues_task_id !== undefined && params.continues_task_id.trim() !== ''
            ? { continuesTaskId: params.continues_task_id.trim() }
            : {}),
          ...(capabilities.length > 0 ? { capabilities } : {}),
          background,
        });
        const line = started.alreadyStarted
          ? `任务 ${started.taskId} 在被重试的上一轮里已经派出过（${started.state}），没有重复派出。`
          : started.state === 'running'
            ? `已派出任务 ${started.taskId}，正在执行。`
            : started.state === 'submitted'
              ? `已派出任务 ${started.taskId}，排队中：${started.queueReason ?? '等待启动'}。`
              : `已派出任务 ${started.taskId}，但它已经结束（${started.state}），详见它的结算条目。`;
        const notReady =
          started.notReadyCapabilities !== undefined && started.notReadyCapabilities.length > 0
            ? `\n注意：能力 ${started.notReadyCapabilities.join('、')} 现在不是可用状态（见 <capabilities> 里的状态），任务里不会挂上它们；需要时先让用户（重新）连接。`
            : '';
        // D153: a background dispatch says so (no card, silent settlement) and
        // an ignored `background: false` in a background turn points at the
        // only escalation channel.
        const backgroundNote = background ? '\n（后台任务：不出现任务卡）' : '';
        const ignoredForegroundNote = ignoredForeground
          ? '\n后台事务只能派后台任务，需要用户知道请用 send_message。'
          : '';
        // D148：派出成功即结束本轮（pi 原生 terminate，与 skip_reply 同机制）。模型没有
        // 第二次请求，也就不会再产出一句「我已经拉起了任务……」的多余回复。需要模型
        // 继续说话的情形不终止：填了 continue_turn、有要告知用户的提示（能力未就绪）、
        // 任务已同步结束（要读结果）。排队不算：排队原因任务卡上就显示。
        const endsTurn =
          params.continue_turn !== true &&
          notReady === '' &&
          (started.state === 'submitted' || started.state === 'running');
        return {
          ok: true,
          content: `${line}${backgroundNote}${ignoredForegroundNote}${notReady}\n${JSON.stringify({ task_id: started.taskId, state: started.state, queue_reason: started.queueReason })}`,
          ...(endsTurn ? { terminate: true } : {}),
        };
      }),
  };

  const injectTask: ToolDefinition<{
    task_id: string;
    text?: string;
    source_message_ids?: string[];
    attachment_paths?: string[];
    continue_turn?: boolean;
  }> = {
    name: 'inject_task',
    description:
      '把新的指令或用户的补充转给一条排队中或进行中的任务（例如用户改了要求、回答了任务的问题）。返回 delivered（任务会收到）或 queued（任务正在收尾、没能转入，需要时等结果回来后接续）。' +
      '要一并追加本地文件 / 图片时用 attachment_paths（workspace / workdir / home 中可读的文件，也可先用 get_attachment 把附件落到 workspace 的副本路径，最多 ' +
      TASK_ATTACHMENTS_MAX +
      ' 个）；text、source_message_ids、attachment_paths 至少填一项（只转原消息或附件时 text 可省略）。' +
      '转入成功（delivered）后本轮自动结束，不必再写「已转给哪条任务」——任务还在跑，结果出来一次性汇报。调用前的状态句只临时显示、不留在对话里。' +
      '这条消息里还有要直接回答用户的内容，或转入后还要做别的事，把 continue_turn 填 true。' +
      '没能转入（queued）时本轮不结束，在最终回复里说明。工作台事项更新那一轮也不自动结束，仍要回复一两句。',
    parameters: Type.Object(
      {
        task_id: Type.String({ description: '目标任务 id' }),
        text: Type.Optional(
          Type.String({
            description:
              '要转给任务的指令；只追加原消息（source_message_ids）或附件（attachment_paths）时可省略（三项至少填一项）',
          }),
        ),
        source_message_ids: Type.Optional(
          Type.Array(Type.String(), { description: '相关的用户原消息 id，任务会看到原文与附件' }),
        ),
        attachment_paths: Type.Optional(
          Type.Array(Type.String(), {
            description: `要追加的本地文件路径（workspace / workdir / home 内可读，最多 ${TASK_ATTACHMENTS_MAX} 个）`,
          }),
        ),
        continue_turn: Type.Optional(
          Type.Boolean({
            description:
              '转入后还要继续本轮（直接回答用户、再做别的事）时填 true；省略 = 转入成功后本轮自动结束',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, ctx) =>
      guarded(async () => {
        const given = sourceIds(params.source_message_ids);
        if (typeof given === 'string') return fail('INVALID_INPUT', given);
        const paths = attachmentPathsArg(params.attachment_paths);
        if (typeof paths === 'string') return fail('INVALID_INPUT', paths);
        const rawText = typeof params.text === 'string' ? params.text : '';
        const text = rawText.trim();
        if (text.length > TASK_INSTRUCTION_MAX_CHARS) {
          return fail('INVALID_INPUT', `text 最多 ${TASK_INSTRUCTION_MAX_CHARS} 字`);
        }
        // D90: relaying a 「事项更新」 — the notice itself travels with the injection (original text and
        // its <untrusted> marking), so the task never gets the executor's paraphrase alone.
        const ids = [...new Set([...given, ...(updateNotice?.messageIds ?? [])])].slice(
          0,
          TASK_SOURCE_MESSAGES_MAX,
        );
        if (text.length === 0 && ids.length === 0 && paths.length === 0) {
          return fail('INVALID_INPUT', 'text、source_message_ids、attachment_paths 至少填写一项');
        }
        const uploaded = await uploadTaskAttachmentPaths({
          identity,
          gateway,
          attachments,
          paths,
          signal: ctx.signal,
        });
        if (!uploaded.ok) return uploaded.result;
        let result: InjectTaskResult;
        try {
          result = await tasks.inject(
            identity,
            {
              taskId: nonEmpty(params.task_id, 'task_id', 200),
              text,
              sourceMessageIds: ids,
              ...(uploaded.ids.length > 0 ? { attachmentIds: uploaded.ids } : {}),
            },
            // D153: a background turn may only steer background tasks.
            { backgroundOnly: backgroundTurn },
          );
        } catch (error) {
          await detachUploadedAttachments(attachments, uploaded.ids);
          throw error;
        }
        const delivered = result.delivery === 'delivered';
        // 事项更新轮要留一两句处理说明（工作台规则），不在这里结束。
        const endsTurn = delivered && params.continue_turn !== true && updateNotice === undefined;
        return {
          ok: true,
          content: delivered
            ? `已转给任务 ${params.task_id}。`
            : `任务 ${params.task_id} 正在收尾，这条指令没能转入当前执行（已记在你与任务的往返里）。如仍需要，等它的结果回来后用 start_task + continues_task_id 接着做。`,
          ...(endsTurn ? { terminate: true } : {}),
        };
      }),
  };

  const cancelTask: ToolDefinition<{ task_id: string; reason: string }> = {
    name: 'cancel_task',
    description:
      '取消一条排队中或进行中的任务（用户改主意、与新要求冲突）。已经做出的改动不会自动撤销。' +
      (backgroundTurn
        ? '只能取消后台任务；需要用户处理时用 send_message 说明。'
        : '在最终回复里告诉用户停掉了哪条；已经说过就不用再说。'),
    parameters: Type.Object(
      {
        task_id: Type.String({ description: '要取消的任务 id' }),
        reason: Type.String({ description: '取消理由（记录在任务往返里）' }),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      guarded(async () => {
        const result = await tasks.cancel(
          identity,
          {
            taskId: nonEmpty(params.task_id, 'task_id', 200),
            reason: nonEmpty(params.reason, 'reason', TASK_INSTRUCTION_MAX_CHARS),
          },
          // D153: a background turn may only cancel background tasks.
          { backgroundOnly: backgroundTurn },
        );
        return { ok: true, content: result.message };
      }),
  };

  const listTasks = buildListTasksTool({ identity, tasks });

  return [startTask, injectTask, cancelTask, listTasks] as ToolDefinition[];
}

/**
 * `list_tasks`：对话轮与任务轮共用的只读查看工具（任务轮只注册它，不注册
 * start/inject/cancel 写操作）。自己的任务是 Bot 全域（跨全部对话）；
 * `include_other_bots=true` 时追加其它 Bot 正在执行的工作状态。
 */
export function buildListTasksTool(input: {
  identity: RunIdentity;
  tasks: TaskToolFacade;
}): ToolDefinition<{ include_other_bots?: boolean }> {
  const { identity, tasks } = input;
  return {
    name: 'list_tasks',
    description:
      '列出你（当前 Bot）在全部对话里的进行中、排队中与最近结束的任务（状态、排队原因、最近进度、是否可注入），不限于当前对话：' +
      '你是一个独立主体，在别的对话里（与其它 Bot 或用户）执行的任务也会列出，并标注「来源对话」。' +
      '其它对话里的任务只读（可注入：否（其它对话）），不能用 inject_task / cancel_task 操作——它们只作用于本对话里的任务。' +
      'include_other_bots=true 时还列出其它 Bot 正在执行（进行中 / 排队中）的任务，每条带所属 Bot 的名称与 bot_id，用来了解其它 Bot 的工作状态；' +
      '其它 Bot 的任务只返回当前工作状态，不能由你注入或取消。' +
      '若对方任务位于你参与的会话（如配对会话、共同项目组），可用 inspect_task_process（对话轮）或 get_run / get_run_steps（任务轮）以 task_id（即 run id）只读查看它的执行详情。',
    parameters: Type.Object(
      {
        include_other_bots: Type.Optional(
          Type.Boolean({
            description:
              '是否一并列出其它 Bot 正在执行（进行中 / 排队中）的任务（带所属 Bot 的 id 与名称）；缺省 false，只列你自己的任务',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      guarded(async () => {
        const includeOtherBots = params.include_other_bots === true;
        const own = await tasks.listAll(identity);
        const ownText =
          own.length === 0
            ? '你当前没有任务。'
            : `你的任务（全部对话；标注「来源对话」的是你在其它对话里的任务，只读，不能用 inject_task / cancel_task 操作）：\n${own.map(ownStateLine).join('\n')}`;
        if (!includeOtherBots) return { ok: true, content: ownText };
        const others = await tasks.listOtherBots(identity);
        const othersText =
          others.length === 0
            ? '其它 Bot 当前没有正在执行的任务。'
            : `其它 Bot 正在执行的任务：\n${others.map(otherBotStateLine).join('\n')}`;
        return { ok: true, content: `${ownText}\n${othersText}` };
      }),
  };
}

function describeWait(result: WaitForTaskResult): string {
  if (result.status === 'still_running') {
    const reason =
      result.queueReason !== null && result.queueReason !== undefined
        ? `（${result.queueReason}）`
        : '';
    return `对方仍未结束${reason}：这次没有等到终态，可以稍后再调 wait_for_task，或先做别的。\n${JSON.stringify(result)}`;
  }
  const head = result.status === 'completed' ? '对方已完成' : `对方已结束（${result.status}）`;
  const digest = result.resultDigest?.trim() ?? '';
  return `${head}。${digest.length > 0 ? `结果摘要：\n${digest}` : '没有结果摘要。'}\n${JSON.stringify(result)}`;
}

/**
 * D123: task-to-task coordination (docs/design/59 §4) — registered on the task
 * surface only. A task may message and wait for a sibling; it still cannot
 * start or cancel tasks (depth 1, §4.4).
 */
export function buildPeerTaskTools(input: {
  identity: RunIdentity;
  tasks: TaskToolFacade;
  /** 附件路径上传（`send_to_task.attachment_paths`）；缺省 = 不支持路径上传。 */
  gateway?: ToolGateway | undefined;
  attachments?: AttachmentsService | undefined;
}): ToolDefinition[] {
  const { identity, tasks, gateway, attachments } = input;
  if (tasks.send === undefined || tasks.wait === undefined) return [];

  const sendToTask: ToolDefinition<{
    task_id: string;
    text: string;
    source_message_ids?: string[];
    attachment_paths?: string[];
  }> = {
    name: 'send_to_task',
    description:
      '给同一对话里的另一个任务发一条消息（任务之间的协商，例如询问它的写域、约定先后）。' +
      `每次任务最多发 ${TASK_PEER_SEND_MAX_PER_RUN} 条、每条 ≤ ${TASK_PEER_MESSAGE_MAX_CHARS} 字；对方已结束会失败（TASK_PEER_FINISHED）。` +
      '可用 attachment_paths 附带本地文件 / 图片（workspace / workdir / home 中可读的文件，也可先用 get_attachment 把附件落到 workspace 的副本路径，最多 ' +
      TASK_ATTACHMENTS_MAX +
      ' 个）。' +
      '这不等于派活或取消任务——需要改派请让对话轮处理。',
    parameters: Type.Object(
      {
        task_id: Type.String({ description: '目标任务的 id（见 <peer_tasks>）' }),
        text: Type.String({ description: '要发给对方的内容' }),
        source_message_ids: Type.Optional(
          Type.Array(Type.String(), { description: '相关用户原消息 id（对方会看到原文）' }),
        ),
        attachment_paths: Type.Optional(
          Type.Array(Type.String(), {
            description: `要附带的本地文件路径（workspace / workdir / home 内可读，最多 ${TASK_ATTACHMENTS_MAX} 个）`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, ctx) =>
      guarded(async () => {
        if (identity.loopType !== 'task') {
          return fail('NOT_SUPPORTED', '只有任务之间可以互发消息');
        }
        const ids = sourceIds(params.source_message_ids);
        if (typeof ids === 'string') return fail('INVALID_INPUT', ids);
        const paths = attachmentPathsArg(params.attachment_paths);
        if (typeof paths === 'string') return fail('INVALID_INPUT', paths);
        const uploaded = await uploadTaskAttachmentPaths({
          identity,
          gateway,
          attachments,
          paths,
          signal: ctx.signal,
        });
        if (!uploaded.ok) return uploaded.result;
        let result: InjectTaskResult;
        try {
          result = await tasks.send!(identity, {
            taskId: nonEmpty(params.task_id, 'task_id', 200),
            text: nonEmpty(params.text, 'text', TASK_PEER_MESSAGE_MAX_CHARS),
            ...(ids.length > 0 ? { sourceMessageIds: ids } : {}),
            ...(uploaded.ids.length > 0 ? { attachmentIds: uploaded.ids } : {}),
          });
        } catch (error) {
          await detachUploadedAttachments(attachments, uploaded.ids);
          throw error;
        }
        return {
          ok: true,
          content: `${
            result.delivery === 'delivered'
              ? '已送达'
              : '已排队（对方收尾前可能收不到，与 inject_task 同语义）'
          }任务 ${params.task_id}。\n${JSON.stringify({ task_id: params.task_id, delivery: result.delivery })}`,
        };
      }),
  };

  const waitForTask: ToolDefinition<{
    task_id: string;
    timeout_minutes?: number;
  }> = {
    name: 'wait_for_task',
    description:
      '等待同一对话里的另一个任务结束（completed / failed / cancelled / interrupted），返回它的终态与结果摘要。' +
      `缺省最多等 ${TASK_PEER_WAIT_TTL_MS / 60_000} 分钟，可用 timeout_minutes 指定（上限 ${TASK_PEER_WAIT_TTL_MAX_MS / 60_000}）；` +
      '超时返回 still_running 与对方当前排队原因。等待期间让出并发名额、不计任务时长，本任务的写租约保留；' +
      '等待环（A 等 B、B 等 A）会报 TASK_WAIT_CYCLE。',
    parameters: Type.Object(
      {
        task_id: Type.String({ description: '要等待的任务 id（见 <peer_tasks>）' }),
        timeout_minutes: Type.Optional(
          Type.Number({
            description: `最多等多少分钟（缺省 ${TASK_PEER_WAIT_TTL_MS / 60_000}，上限 ${TASK_PEER_WAIT_TTL_MAX_MS / 60_000}）`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, ctx) => {
      if (identity.loopType !== 'task') {
        return fail('NOT_SUPPORTED', '只有任务可以等待其他任务');
      }
      try {
        const result = await tasks.wait!(
          identity,
          {
            taskId: nonEmpty(params.task_id, 'task_id', 200),
            ...(params.timeout_minutes !== undefined
              ? { timeoutMinutes: params.timeout_minutes }
              : {}),
          },
          ctx.signal,
        );
        return { ok: true, content: describeWait(result) };
      } catch (error) {
        if (error instanceof AppError) return fail(String(error.code), error.message);
        return fail('INTERNAL', error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [sendToTask, waitForTask];
}

/**
 * D123 §5: runtime claims (task surface only). `claim` reserves paths inside
 * the task's own write domain; other tasks' writes there fail WRITE_CLAIMED
 * until `release` or the task ends.
 */
export function buildClaimTools(input: {
  identity: RunIdentity;
  tasks: TaskToolFacade;
}): ToolDefinition[] {
  const { identity, tasks } = input;
  if (tasks.claim === undefined || tasks.release === undefined) return [];

  const claimPaths: ToolDefinition<{ paths: string[]; reason: string }> = {
    name: 'claim',
    description:
      '认领本任务写域内的一小片路径（相对 cwd 的 glob），让其他任务写到这里时被拒绝（WRITE_CLAIMED）——写任务默认并行，你首次成功写入的路径会被自动认领（先到先得），这个工具用于提前整块占用。' +
      `一次最多 ${TASK_CLAIM_PATHS_MAX} 条；必须在自己的写域内；对同一目录下所有并行任务生效（含其他对话派出的）。完成或改道后 release；任务结束会自动释放。这是协调原语，不是永久锁。`,
    parameters: Type.Object(
      {
        paths: Type.Array(Type.String(), {
          description: `要认领的相对 cwd glob（最多 ${TASK_CLAIM_PATHS_MAX} 条）`,
        }),
        reason: Type.String({ description: '为什么认领（对方会在错误里看到）' }),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      guarded(async () => {
        if (identity.loopType !== 'task') return fail('NOT_SUPPORTED', '只有任务可以认领路径');
        if (!Array.isArray(params.paths) || params.paths.length === 0) {
          return fail('INVALID_INPUT', 'paths 不能为空');
        }
        const result = await tasks.claim!(identity, {
          paths: params.paths.filter((path): path is string => typeof path === 'string'),
          reason: nonEmpty(params.reason, 'reason', 200),
        });
        return {
          ok: true,
          content: `已认领：${result.paths.join('、')}（${result.reason}）。其他任务写到这里会被拒绝，完成或改道后记得 release。`,
        };
      }),
  };

  const releasePaths: ToolDefinition<{ paths?: string[] }> = {
    name: 'release',
    description: '释放本任务认领的路径；不带参数释放全部。任务结束会自动释放，无需在此调用。',
    parameters: Type.Object(
      {
        paths: Type.Optional(
          Type.Array(Type.String(), { description: '要释放的路径（缺省 = 全部）' }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      guarded(async () => {
        if (identity.loopType !== 'task') return fail('NOT_SUPPORTED', '只有任务可以释放认领');
        const released = await tasks.release!(identity, {
          ...(Array.isArray(params.paths)
            ? { paths: params.paths.filter((path): path is string => typeof path === 'string') }
            : {}),
        });
        return {
          ok: true,
          content: released.length > 0 ? `已释放：${released.join('、')}` : '没有需要释放的认领。',
        };
      }),
  };

  return [claimPaths, releasePaths];
}
