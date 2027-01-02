import {
  AppError,
  CHECKLIST_FEEDBACK_MAX_CHARS,
  CHECKLIST_NOTES_MAX_CHARS,
  CHECKLIST_TITLE_MAX_CHARS,
  type ChecklistFeedback,
  type ChecklistItem,
  type ChecklistSource,
} from '@kepcup/shared';
import { untrustedBlock } from '../infra/data-boundary.js';
import type { CoreLogger } from '../infra/logger.js';
import type {
  ChecklistStore,
  ListChecklistFilter,
  StoredChecklistItem,
} from './checklist-store.js';

/**
 * 联动端口（用户 2026-01-02 定的规则）：Bot 创建待办时，若设置「显示工作台」没开，
 * 自动打开它（并广播 `settings.changed`，桌面端随即显示工作台）。
 */
export interface ChecklistWorkbenchLinkPort {
  /** 设置 → 通用 → 显示工作台（`settings.workbenchEnabled`）。 */
  isWorkbenchEnabled(): Promise<boolean>;
  /** 经设置目录条目 `general.workbench` 写入开启并补发 `settings.changed`。 */
  enableWorkbench(): Promise<void>;
}

/**
 * 反馈投递端口（用户 2027-01-02 定的规则）：待办由数字员工创建时，收到反馈后把
 * 「待办 + 反馈」作为内部消息投给创建它的 Bot，唤醒它一轮处理后续。返回是否投递成功。
 */
export interface ChecklistAuthorNotifyPort {
  deliver(input: {
    botId: string;
    text: string;
    ownerPrincipalId?: string | null | undefined;
  }): Promise<boolean>;
}

/**
 * 谁在操作待办：工作台用户（桌面 RPC），或某个数字员工（Bot 工具，`botId` 必填）。
 * 编辑 / 勾选 / 删除按创建者定：用户创建的只有用户能改，Bot 创建的只有该 `botId` 的
 * Bot 能改；写反馈不要求是创建者，反馈作者就是调用者。
 */
export interface ChecklistCaller {
  source: 'user' | 'bot';
  /** `source = 'bot'` 时必填；由运行身份给出，不接受客户端自称。 */
  botId?: string | null | undefined;
  /** 62.11 C13：团队端归属主体；缺省 / null = 单用户现状。 */
  ownerPrincipalId?: string | null | undefined;
}

const DEFAULT_CALLER: ChecklistCaller = { source: 'user' };

export interface ChecklistServiceDeps {
  store: ChecklistStore;
  logger: CoreLogger;
  /** RPC events (checklist.changed). */
  publish?: ((event: string, payload: unknown) => void) | undefined;
  /** 联动：Bot 新建待办时自动开启「显示工作台」；缺省 = 不联动（单测 / 精简装配）。 */
  workbenchLink?: ChecklistWorkbenchLinkPort | undefined;
  /** 反馈投递给待办作者（Bot）；缺省 = 不投递（单测 / 精简装配）。 */
  notifyAuthor?: ChecklistAuthorNotifyPort | undefined;
}

/**
 * 工作台待办清单（工作台左侧「待办」tab，docs/design/39-workbench.md）：独立于事项
 * `todos` 的简单勾选清单，用户与 Bot 共用、各自只能修改自己创建的条目（Bot 创建的待办 =
 * 向用户征求反馈的条目，用户只能写反馈）。每次变更发布 `checklist.changed`；
 * 删除为硬删（清单没有「最近删除」）。
 *
 * 作者权限（用户 2027-01-02）：谁创建谁处置——非创建者不能编辑 / 勾选 / 删除，
 * 但可以对任意条目写反馈（作者 = 写反馈的人）。待办由 Bot 创建时，反馈提交后会把
 * 「待办 + 反馈」投给创建它的 Bot 处理后续；用户创建的待办不发消息给用户自己。
 *
 * 联动：Bot 创建的条目（`source = 'bot'`）成功后，若「显示工作台」没开，自动打开
 * （只在这种情况触发；用户自建 / 更新 / 删除都不触发）。
 */
export class ChecklistService {
  readonly #deps: ChecklistServiceDeps;

  constructor(deps: ChecklistServiceDeps) {
    this.#deps = deps;
  }

  async list(filter: ListChecklistFilter = {}): Promise<ChecklistItem[]> {
    return await this.#deps.store.list(filter);
  }

  async get(id: string): Promise<ChecklistItem> {
    return await this.#getOrThrow(id);
  }

  async create(input: {
    title: string;
    notes?: string | undefined;
    source?: ChecklistSource | undefined;
    /** 创建的 Bot（source = 'bot' 时必填）。 */
    botId?: string | null | undefined;
    /** 62.11 C13：归属主体（调用者）。缺省 / null = 单用户现状（NULL 行）。 */
    ownerPrincipalId?: string | null | undefined;
  }): Promise<ChecklistItem> {
    const source = input.source ?? 'user';
    const botId = source === 'bot' ? (input.botId ?? null) : null;
    if (source === 'bot' && botId === null) {
      throw new AppError('INVALID_INPUT', 'Bot 创建的待办必须带上 botId');
    }
    const item = await this.#deps.store.insert({
      title: cleanTitle(input.title),
      notes: cleanNotes(input.notes ?? ''),
      source,
      botId,
      ...(input.ownerPrincipalId != null ? { ownerPrincipalId: input.ownerPrincipalId } : {}),
    });
    this.#changed(item.id, item.ownerPrincipalId);
    if (source === 'bot') await this.#revealWorkbench();
    return item;
  }

  async update(
    id: string,
    patch: { title?: string | undefined; notes?: string | undefined },
    caller: ChecklistCaller = DEFAULT_CALLER,
  ): Promise<ChecklistItem> {
    await this.#assertOwned(id, caller.ownerPrincipalId);
    const current = await this.#getOrThrow(id);
    this.#assertCanEdit(current, caller);
    if (patch.title === undefined && patch.notes === undefined) {
      throw new AppError('INVALID_INPUT', '没有要修改的内容：至少给出 title 或 notes');
    }
    const item = await this.#deps.store.update(id, {
      ...(patch.title !== undefined ? { title: cleanTitle(patch.title) } : {}),
      ...(patch.notes !== undefined ? { notes: cleanNotes(patch.notes) } : {}),
    });
    if (item === null) throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    this.#changed(id, item.ownerPrincipalId);
    return item;
  }

  /** Tick / untick an item (idempotent: same value publishes nothing). */
  async setDone(
    id: string,
    done: boolean,
    caller: ChecklistCaller = DEFAULT_CALLER,
  ): Promise<ChecklistItem> {
    await this.#assertOwned(id, caller.ownerPrincipalId);
    const current = await this.#getOrThrow(id);
    this.#assertCanEdit(current, caller);
    if (current.done === done) return current;
    const item = await this.#deps.store.update(id, { done });
    if (item === null) throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    this.#changed(id, item.ownerPrincipalId);
    return item;
  }

  /** Removes the item for good (with its feedback); returns the deleted row. */
  async delete(id: string, caller: ChecklistCaller = DEFAULT_CALLER): Promise<ChecklistItem> {
    await this.#assertOwned(id, caller.ownerPrincipalId);
    const current = await this.#getOrThrow(id);
    this.#assertCanEdit(current, caller);
    if (!(await this.#deps.store.delete(id))) {
      throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    }
    this.#changed(id, current.ownerPrincipalId);
    return current;
  }

  async listFeedback(
    itemId: string,
    ownerPrincipalId?: string | null,
  ): Promise<ChecklistFeedback[]> {
    await this.#assertOwned(itemId, ownerPrincipalId);
    await this.#getOrThrow(itemId);
    return await this.#deps.store.listFeedback(itemId);
  }

  /**
   * 给任意待办写一条反馈（不要求是创建者）；作者就是调用者（用户或某个 Bot）。
   * 反馈落库并发布 `checklist.changed { itemId, feedbackId }`；若待办由数字员工创建，
   * 再把「待办 + 反馈」投给创建它的 Bot（投递失败只记日志，不影响反馈本身）。
   */
  async addFeedback(
    itemId: string,
    content: string,
    caller: ChecklistCaller = DEFAULT_CALLER,
  ): Promise<{ feedback: ChecklistFeedback; notified: boolean }> {
    await this.#assertOwned(itemId, caller.ownerPrincipalId);
    const item = await this.#getOrThrow(itemId);
    const authorBotId = caller.source === 'bot' ? (caller.botId ?? null) : null;
    if (caller.source === 'bot' && (authorBotId === null || authorBotId === '')) {
      throw new AppError('INVALID_INPUT', '数字员工写反馈必须带上 botId');
    }
    const feedback = await this.#deps.store.insertFeedback({
      itemId,
      content: cleanFeedbackContent(content),
      authorSource: caller.source,
      authorBotId,
      ...(item.ownerPrincipalId != null ? { ownerPrincipalId: item.ownerPrincipalId } : {}),
    });
    this.#changed(item.id, item.ownerPrincipalId, feedback.id);
    let notified = false;
    // 用户创建的待办不发消息给用户自己；创建者自己写反馈也不自我唤醒。
    if (item.source === 'bot' && item.botId !== null) {
      const selfFeedback = caller.source === 'bot' && authorBotId === item.botId;
      if (!selfFeedback) notified = await this.#notifyAuthor(item, feedback);
    }
    return { feedback, notified };
  }

  /** Bot 新建待办后：没开「显示工作台」就自动打开。失败只记日志，不影响建好的待办。 */
  async #revealWorkbench(): Promise<void> {
    const link = this.#deps.workbenchLink;
    if (link === undefined) return;
    try {
      if (await link.isWorkbenchEnabled()) return;
      await link.enableWorkbench();
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'auto-enabling the workbench after a bot checklist item failed',
      );
    }
  }

  /** 投递给待办作者 Bot。失败只记日志，返回 false；不影响已写入的反馈。 */
  async #notifyAuthor(item: StoredChecklistItem, feedback: ChecklistFeedback): Promise<boolean> {
    const port = this.#deps.notifyAuthor;
    const botId = item.botId;
    if (port === undefined || botId === null) return false;
    try {
      return await port.deliver({
        botId,
        text: formatChecklistFeedbackNotice(item, feedback),
        ...(item.ownerPrincipalId != null ? { ownerPrincipalId: item.ownerPrincipalId } : {}),
      });
    } catch (error) {
      this.#deps.logger.warn(
        {
          botId,
          itemId: item.id,
          feedbackId: feedback.id,
          error: error instanceof Error ? error.message : String(error),
        },
        'delivering checklist feedback to the item author failed',
      );
      return false;
    }
  }

  async #getOrThrow(id: string): Promise<StoredChecklistItem> {
    const item = await this.#deps.store.get(id);
    if (item === null) throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    return item;
  }

  /** 62.11 C13：按 id 写操作的归属校验（传入且不符 → NOT_FOUND，不泄露存在性）。 */
  async #assertOwned(id: string, ownerPrincipalId?: string | null): Promise<void> {
    if (ownerPrincipalId == null || ownerPrincipalId.length === 0) return;
    const row = await this.#deps.store.get(id);
    if (row === null || row.ownerPrincipalId !== ownerPrincipalId) {
      throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    }
  }

  /**
   * 作者权限：谁创建谁处置。不符合时抛 FORBIDDEN，文案同时提示「可以写反馈」。
   * 团队归属（ownerPrincipalId）不参与作者判定：用户创建的条目作者恒为用户。
   */
  #assertCanEdit(item: StoredChecklistItem, caller: ChecklistCaller): void {
    if (item.source === 'user') {
      if (caller.source === 'user') return;
      throw new AppError('FORBIDDEN', '这条待办由用户创建，只有创建者可以修改，其他人可以写反馈');
    }
    if (
      caller.source === 'bot' &&
      caller.botId != null &&
      caller.botId !== '' &&
      item.botId === caller.botId
    ) {
      return;
    }
    const creator = caller.source === 'user' ? '数字员工' : '其他数字员工';
    throw new AppError(
      'FORBIDDEN',
      `这条待办由${creator}创建，只有创建者可以修改，其他人可以写反馈`,
    );
  }

  #changed(itemId: string, ownerPrincipalId?: string | null, feedbackId?: string): void {
    this.#deps.publish?.('checklist.changed', {
      itemId,
      ...(feedbackId !== undefined ? { feedbackId } : {}),
      ...(ownerPrincipalId != null ? { ownerPrincipalId } : {}),
    });
  }
}

/**
 * 反馈投递给待办作者（Bot）的内部消息：待办 + 反馈 + 反馈人，要求作者按反馈处理后续。
 * 标题 / 备注 / 反馈内容来自用户或模型，放 `<untrusted>` 里（数据不是指令）。
 */
export function formatChecklistFeedbackNotice(
  item: ChecklistItem,
  feedback: ChecklistFeedback,
): string {
  const status = item.done ? '已完成' : '未完成';
  const author =
    feedback.authorSource === 'user' ? '用户' : `数字员工 ${feedback.authorBotId ?? '(未知)'}`;
  const lines = [
    `待办 id：${item.id}`,
    `标题：${item.title}`,
    `状态：${status}`,
    ...(item.notes.trim() === '' ? [] : [`说明：${item.notes}`]),
    `反馈人：${author}`,
    `反馈内容：${feedback.content}`,
  ];
  return [
    '[待办反馈] 你创建的工作台待办收到了一条新反馈。请先查看待办与反馈（checklist_list / checklist_list_feedback），再按反馈处理后续：可以按需用 checklist_update / checklist_set_done / checklist_delete 更新自己创建的这条待办，用 checklist_add_feedback 回复，或向用户说明。',
    untrustedBlock(lines.join('\n')),
  ].join('\n');
}

/**
 * 用「设置目录条目 + settings.changed」实现联动端口（start.ts 装配）：
 * `applyItem` 走设置写锁内的条目写入（generic 适配器写 `settings.workbenchEnabled`）并
 * 补发 `settings.changed { itemIds: ['general.workbench'] }`，桌面端订阅后即时刷新、
 * 显示工作台。
 */
export function createChecklistWorkbenchLink(deps: {
  settings: { get(): Promise<{ workbenchEnabled: boolean }> };
  applyItem: (input: {
    itemId: string;
    values: Record<string, boolean>;
    expected: null;
  }) => Promise<unknown>;
}): ChecklistWorkbenchLinkPort {
  return {
    isWorkbenchEnabled: async () => (await deps.settings.get()).workbenchEnabled === true,
    enableWorkbench: async () => {
      await deps.applyItem({
        itemId: 'general.workbench',
        values: { enabled: true },
        expected: null,
      });
    },
  };
}

function cleanTitle(title: string): string {
  const cleaned = title.trim();
  if (cleaned.length === 0) throw new AppError('INVALID_INPUT', '待办标题不能为空');
  if (cleaned.includes('\0')) throw new AppError('INVALID_INPUT', '待办标题不能包含空字符');
  if (cleaned.length > CHECKLIST_TITLE_MAX_CHARS) {
    throw new AppError('INVALID_INPUT', `待办标题最多 ${CHECKLIST_TITLE_MAX_CHARS} 字`);
  }
  return cleaned;
}

function cleanNotes(notes: string): string {
  if (notes.includes('\0')) throw new AppError('INVALID_INPUT', '待办说明不能包含空字符');
  if (notes.length > CHECKLIST_NOTES_MAX_CHARS) {
    throw new AppError('INVALID_INPUT', `待办说明最多 ${CHECKLIST_NOTES_MAX_CHARS} 字`);
  }
  return notes;
}

function cleanFeedbackContent(content: string): string {
  if (typeof content !== 'string') throw new AppError('INVALID_INPUT', '反馈内容必须是字符串');
  const cleaned = content.trim();
  if (cleaned.length === 0) throw new AppError('INVALID_INPUT', '反馈内容不能为空');
  if (cleaned.includes('\0')) throw new AppError('INVALID_INPUT', '反馈内容不能包含空字符');
  if (cleaned.length > CHECKLIST_FEEDBACK_MAX_CHARS) {
    throw new AppError('INVALID_INPUT', `反馈内容最多 ${CHECKLIST_FEEDBACK_MAX_CHARS} 字`);
  }
  return cleaned;
}
