import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  AppError,
  pluginSubmissionDraftSchema,
  pluginSubmissionReviewResultSchema,
  type PluginSubmissionDraft,
  type PluginsSubmissionDraftStartInput,
  type PluginsSubmissionPrecheckOutput,
  type PluginsSubmissionDraftEventPayload,
} from '@kepcup/shared';
import { compareConnectorVersions } from '../apps/connector-utils.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';

/**
 * 本地待投稿条目（扩展中心 →「我的」→ 待投稿）的宿主服务：
 *
 * 1. 持久化：条目存 `{home}/plugin-submission-drafts.json`（原子写），重启后仍在；
 *    只存元数据与预审结论，不复制 / 不修改用户选择的 `.kepcup` 文件。
 * 2. 后台预审：`start` 立刻返回 `prechecking` 快照，随后在 core 里异步跑
 *    `precheckPluginSubmission`（静态预检 + 解压临时目录 + 独立预审 agent）。预审不绑在
 *    渲染层组件 / 详情页生命周期上——用户关详情页、切 tab、离开扩展中心都不中断；
 *    完成后更新条目并广播 `plugins.submission.draft`。
 * 3. 重启收口：启动时仍处于 `prechecking` 的条目按 `failed` 处理并写明「被应用重启
 *    中断，请重新选择文件」，不会永久卡在「本地审核中…」。
 * 4. 单条目单飞：同一条目重新选择文件会替换路径并作废上一轮结果（尝试计数 token）。
 */

/** 待投稿条目上限（超出丢弃最旧的）。 */
export const MAX_SUBMISSION_DRAFTS = 50;

/** 同时进行中的本地预审上限（超出排队；核心避免多条草稿无限并发解包 + 调模型）。 */
export const MAX_CONCURRENT_PRECHECKS = 2;

/** 预审被应用重启打断时写入条目的失败原因。 */
export const DRAFT_INTERRUPTED_MESSAGE = '本地预审被应用重启中断，请重新选择文件后再试';

const draftsFileSchema = z.object({
  version: z.literal(1),
  drafts: z.array(pluginSubmissionDraftSchema),
});

export interface SubmissionDraftsDeps {
  /** 持久化文件路径（`paths.pluginSubmissionDraftsPath`）。 */
  file: string;
  /**
   * 运行本地预审（缺省接线为 `precheckPluginSubmission` + 默认 plugin_review 模型路由）。
   * `signal` 在条目被删除 / 重新选择文件 / 应用关闭时触发，用于取消在途预审。
   */
  precheck: (filePath: string, signal: AbortSignal) => Promise<PluginsSubmissionPrecheckOutput>;
  /** 广播 `plugins.submission.draft`（新增 / 状态变化 / 删除时 draft=null）。 */
  emit: (payload: PluginsSubmissionDraftEventPayload) => void;
  logger: Pick<CoreLogger, 'warn'>;
  clock: Clock;
}

function writeAtomicSync(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

function failureMessage(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return '本地预审失败';
}

/** 从 `PLUGIN_REVIEW_BLOCKED` 错误里取回审查结论（findings 供详情展示）。 */
function blockedReviewOf(error: unknown) {
  if (!(error instanceof AppError) || error.code !== 'PLUGIN_REVIEW_BLOCKED') return null;
  const details = error.details;
  if (typeof details !== 'object' || details === null) return null;
  const parsed = pluginSubmissionReviewResultSchema.safeParse(
    (details as { review?: unknown }).review,
  );
  return parsed.success ? parsed.data : null;
}

/**
 * 版本投稿在本地预审通过后的附加校验：包内 pluginId 必须等于目标插件、包内版本号必须
 * 大于已有最新版本（与 Connect `SubmitVersion` 的版本递增规则一致，提前在本地失败）。
 * 返回 null 表示通过。
 */
export function validateDraftPrecheck(
  draft: Pick<PluginSubmissionDraft, 'kind' | 'targetPluginId' | 'minVersionExclusive'>,
  precheck: Pick<PluginsSubmissionPrecheckOutput, 'pluginId' | 'version'>,
): string | null {
  if (draft.kind !== 'version') return null;
  if (draft.targetPluginId !== null && precheck.pluginId !== draft.targetPluginId) {
    return `插件包里的插件 ID（${precheck.pluginId}）与所选插件（${draft.targetPluginId}）不一致`;
  }
  if (draft.minVersionExclusive !== null) {
    const cmp = compareConnectorVersions(precheck.version, draft.minVersionExclusive);
    if (cmp !== null && cmp <= 0) {
      return `新版本号 ${precheck.version} 必须大于当前版本 ${draft.minVersionExclusive}`;
    }
  }
  return null;
}

function sortDrafts(drafts: readonly PluginSubmissionDraft[]): PluginSubmissionDraft[] {
  return [...drafts].sort((left, right) => {
    if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt;
    return right.updatedAt - left.updatedAt;
  });
}

interface QueuedPrecheck {
  id: string;
  token: number;
  filePath: string;
}

export class PluginSubmissionDrafts {
  readonly #deps: SubmissionDraftsDeps;
  #drafts: PluginSubmissionDraft[] = [];
  /** 每个条目最近的预审尝试序号；旧尝试的结果一律丢弃。 */
  readonly #attempts = new Map<string, number>();
  /** 等待并发名额的预审队列（同一时间最多 MAX_CONCURRENT_PRECHECKS 个）。 */
  #queue: QueuedPrecheck[] = [];
  #active = 0;
  /** 每个条目在途预审的取消句柄（删除 / 重新选择文件 / 关闭时触发）。 */
  readonly #controllers = new Map<string, AbortController>();
  #closed = false;

  constructor(deps: SubmissionDraftsDeps) {
    this.#deps = deps;
  }

  /** 启动加载：读盘、校验、把上次未完成的 `prechecking` 收口为 `failed`（被重启中断）。 */
  async init(): Promise<void> {
    let raw: string;
    try {
      raw = readFileSync(this.#deps.file, 'utf8');
    } catch (error) {
      const code = (error as { code?: string } | undefined)?.code;
      if (code !== 'ENOENT') {
        this.#deps.logger.warn(
          { file: this.#deps.file, error: failureMessage(error) },
          'plugin submission drafts: read failed, starting empty',
        );
      }
      this.#drafts = [];
      return;
    }
    let parsed: z.infer<typeof draftsFileSchema>;
    try {
      const json: unknown = JSON.parse(raw);
      const checked = draftsFileSchema.safeParse(json);
      if (!checked.success) {
        this.#deps.logger.warn(
          { file: this.#deps.file },
          'plugin submission drafts: invalid file shape, starting empty',
        );
        this.#drafts = [];
        return;
      }
      parsed = checked.data;
    } catch (error) {
      this.#deps.logger.warn(
        { file: this.#deps.file, error: failureMessage(error) },
        'plugin submission drafts: invalid JSON, starting empty',
      );
      this.#drafts = [];
      return;
    }
    const now = this.#deps.clock.now();
    let changed = false;
    const seen = new Set<string>();
    const loaded: PluginSubmissionDraft[] = [];
    for (const draft of parsed.drafts) {
      if (seen.has(draft.id)) continue;
      seen.add(draft.id);
      if (draft.status === 'prechecking') {
        changed = true;
        loaded.push({
          ...draft,
          status: 'failed',
          precheck: null,
          review: null,
          error: DRAFT_INTERRUPTED_MESSAGE,
          updatedAt: now,
        });
      } else {
        loaded.push(draft);
      }
    }
    this.#drafts = sortDrafts(loaded).slice(0, MAX_SUBMISSION_DRAFTS);
    if (changed) this.#persist();
  }

  /** 当前全部本地待投稿条目（新的在前）。 */
  list(): PluginSubmissionDraft[] {
    return sortDrafts(this.#drafts).map((draft) => ({ ...draft }));
  }

  /**
   * 新建本地待投稿条目，或在已有条目上重新选择文件：立刻落盘为 `prechecking` 并广播，
   * 预审在后台继续（不等待、不随调用方断开而取消）。同一路径 + 同一目标的 `new` 条目
   * 复用现有条目（不产生重复卡片）。
   */
  async start(input: PluginsSubmissionDraftStartInput): Promise<PluginSubmissionDraft> {
    if (input.kind === 'version' && input.targetPluginId === undefined) {
      throw new AppError('INVALID_INPUT', '投稿新版本需要指定目标插件');
    }
    if (input.kind === 'new' && input.targetPluginId !== undefined) {
      throw new AppError('INVALID_INPUT', '投稿新插件不能指定目标插件');
    }
    const now = this.#deps.clock.now();
    let draft: PluginSubmissionDraft | undefined;
    if (input.id !== undefined) {
      const existing = this.#drafts.find((item) => item.id === input.id);
      if (existing === undefined) {
        throw new AppError('NOT_FOUND', '找不到该本地待投稿条目');
      }
      if (existing.kind !== input.kind) {
        throw new AppError('INVALID_INPUT', '不能改变待投稿条目的投稿类型');
      }
      if (
        existing.kind === 'version' &&
        input.targetPluginId !== undefined &&
        existing.targetPluginId !== input.targetPluginId
      ) {
        throw new AppError('INVALID_INPUT', '不能改变待投稿条目对应的插件');
      }
      draft = {
        ...existing,
        ...(existing.kind === 'version' && input.minVersionExclusive !== undefined
          ? { minVersionExclusive: input.minVersionExclusive }
          : {}),
        filePath: input.path,
        fileName: path.basename(input.path) || input.path,
        status: 'prechecking',
        precheck: null,
        error: null,
        review: null,
        createdAt: now,
        updatedAt: now,
      };
      this.#replaceDraft(draft);
    } else {
      const targetPluginId = input.kind === 'version' ? (input.targetPluginId ?? null) : null;
      const minVersionExclusive =
        input.kind === 'version' ? (input.minVersionExclusive ?? null) : null;
      const duplicate = this.#drafts.find(
        (item) =>
          item.kind === input.kind &&
          item.targetPluginId === targetPluginId &&
          item.filePath === input.path,
      );
      if (duplicate !== undefined) {
        draft = {
          ...duplicate,
          minVersionExclusive,
          fileName: path.basename(input.path) || input.path,
          status: 'prechecking',
          precheck: null,
          error: null,
          review: null,
          createdAt: now,
          updatedAt: now,
        };
      } else {
        draft = {
          id: randomUUID(),
          kind: input.kind,
          targetPluginId,
          minVersionExclusive,
          filePath: input.path,
          fileName: path.basename(input.path) || input.path,
          status: 'prechecking',
          precheck: null,
          error: null,
          review: null,
          createdAt: now,
          updatedAt: now,
        };
      }
      this.#replaceDraft(draft);
    }
    this.#persist();
    this.#emit(draft, draft.id);
    this.#launch(draft.id, draft.filePath);
    return { ...draft };
  }

  /** 删除本地条目（含预审中的条目：作废并取消在途预审）。不删除用户的 `.kepcup` 文件。 */
  async remove(id: string): Promise<void> {
    const index = this.#drafts.findIndex((item) => item.id === id);
    if (index === -1) return;
    this.#drafts.splice(index, 1);
    // 递增尝试号让在途预审结果失效；取消在途 / 排队中的预审。
    this.#attempts.set(id, (this.#attempts.get(id) ?? 0) + 1);
    this.#abort(id);
    this.#persist();
    this.#emit(null, id);
  }

  /** 关闭：取消并作废全部在途 / 排队预审（进程退出时调用；条目的 prechecking 由下次 init 收口）。 */
  close(): void {
    this.#closed = true;
    for (const id of [...this.#attempts.keys()]) {
      this.#attempts.set(id, (this.#attempts.get(id) ?? 0) + 1);
    }
    for (const controller of this.#controllers.values()) controller.abort();
    this.#controllers.clear();
    this.#queue = [];
  }

  #replaceDraft(draft: PluginSubmissionDraft): void {
    const next = this.#drafts.filter((item) => item.id !== draft.id);
    this.#drafts = sortDrafts([draft, ...next]).slice(0, MAX_SUBMISSION_DRAFTS);
  }

  #emit(draft: PluginSubmissionDraft | null, id: string): void {
    try {
      this.#deps.emit({ id, draft: draft === null ? null : { ...draft } });
    } catch (error) {
      this.#deps.logger.warn(
        { error: failureMessage(error) },
        'plugin submission drafts: emit failed',
      );
    }
  }

  #persist(): void {
    try {
      mkdirSync(path.dirname(this.#deps.file), { recursive: true });
      writeAtomicSync(this.#deps.file, `${JSON.stringify({ version: 1, drafts: this.#drafts })}\n`);
    } catch (error) {
      this.#deps.logger.warn(
        { file: this.#deps.file, error: failureMessage(error) },
        'plugin submission drafts: persist failed',
      );
    }
  }

  /** 取消某条目排队中 / 在途的预审（递增尝试号由调用方负责）。 */
  #abort(id: string): void {
    this.#queue = this.#queue.filter((job) => job.id !== id);
    const controller = this.#controllers.get(id);
    if (controller !== undefined) {
      this.#controllers.delete(id);
      controller.abort();
    }
  }

  /**
   * 起一轮后台预审（不阻塞调用方；受并发上限约束）：同一条目的旧预审会被取消，
   * 结果只在尝试号仍是当前值时落账。
   */
  #launch(id: string, filePath: string): void {
    if (this.#closed) return;
    this.#abort(id);
    const token = (this.#attempts.get(id) ?? 0) + 1;
    this.#attempts.set(id, token);
    this.#queue.push({ id, token, filePath });
    this.#drain();
  }

  /** 按并发上限启动排队中的预审；已作废 / 已关闭的任务直接跳过。 */
  #drain(): void {
    while (this.#active < MAX_CONCURRENT_PRECHECKS && this.#queue.length > 0) {
      const job = this.#queue.shift();
      if (job === undefined) break;
      if (this.#closed || this.#attempts.get(job.id) !== job.token) continue;
      this.#active += 1;
      const controller = new AbortController();
      this.#controllers.set(job.id, controller);
      void this.#run(job, controller);
    }
  }

  async #run(job: QueuedPrecheck, controller: AbortController): Promise<void> {
    let precheck: PluginsSubmissionPrecheckOutput;
    try {
      precheck = await this.#deps.precheck(job.filePath, controller.signal);
    } catch (error) {
      this.#taskSettled(job, controller);
      if (!controller.signal.aborted) this.#settleFailure(job.id, job.token, error);
      return;
    }
    this.#taskSettled(job, controller);
    if (!controller.signal.aborted) this.#settleSuccess(job.id, job.token, precheck);
  }

  #taskSettled(job: QueuedPrecheck, controller: AbortController): void {
    if (this.#controllers.get(job.id) === controller) this.#controllers.delete(job.id);
    this.#active -= 1;
    this.#drain();
  }

  #settleSuccess(id: string, token: number, precheck: PluginsSubmissionPrecheckOutput): void {
    if (this.#closed || this.#attempts.get(id) !== token) return;
    const draft = this.#drafts.find((item) => item.id === id);
    if (draft === undefined) return;
    const problem = validateDraftPrecheck(draft, precheck);
    const updated: PluginSubmissionDraft =
      problem === null
        ? {
            ...draft,
            status: 'passed',
            precheck,
            error: null,
            review: null,
            updatedAt: this.#deps.clock.now(),
          }
        : {
            ...draft,
            status: 'failed',
            precheck: null,
            error: problem,
            review: null,
            updatedAt: this.#deps.clock.now(),
          };
    this.#replaceDraft(updated);
    this.#persist();
    this.#emit(updated, updated.id);
  }

  #settleFailure(id: string, token: number, error: unknown): void {
    if (this.#closed || this.#attempts.get(id) !== token) return;
    const draft = this.#drafts.find((item) => item.id === id);
    if (draft === undefined) return;
    const updated: PluginSubmissionDraft = {
      ...draft,
      status: 'failed',
      precheck: null,
      error: failureMessage(error),
      review: blockedReviewOf(error),
      updatedAt: this.#deps.clock.now(),
    };
    this.#replaceDraft(updated);
    this.#persist();
    this.#emit(updated, updated.id);
  }
}
