import {
  AppError,
  CHECKLIST_NOTES_MAX_CHARS,
  CHECKLIST_TITLE_MAX_CHARS,
  type ChecklistItem,
  type ChecklistSource,
} from '@kepcup/shared';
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

export interface ChecklistServiceDeps {
  store: ChecklistStore;
  logger: CoreLogger;
  /** RPC events (checklist.changed). */
  publish?: ((event: string, payload: unknown) => void) | undefined;
  /** 联动：Bot 新建待办时自动开启「显示工作台」；缺省 = 不联动（单测 / 精简装配）。 */
  workbenchLink?: ChecklistWorkbenchLinkPort | undefined;
}

/**
 * 工作台待办清单（工作台左侧「待办」tab，docs/design/39-workbench.md）：独立于事项
 * `todos` 的简单勾选清单，用户与 Bot 都能增删改查。每次变更发布 `checklist.changed`；
 * 删除为硬删（清单没有「最近删除」）。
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
    ownerPrincipalId?: string | null,
  ): Promise<ChecklistItem> {
    await this.#assertOwned(id, ownerPrincipalId);
    await this.#getOrThrow(id);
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
    ownerPrincipalId?: string | null,
  ): Promise<ChecklistItem> {
    await this.#assertOwned(id, ownerPrincipalId);
    const current = await this.#getOrThrow(id);
    if (current.done === done) return current;
    const item = await this.#deps.store.update(id, { done });
    if (item === null) throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    this.#changed(id, item.ownerPrincipalId);
    return item;
  }

  /** Removes the item for good; returns the deleted row. */
  async delete(id: string, ownerPrincipalId?: string | null): Promise<ChecklistItem> {
    await this.#assertOwned(id, ownerPrincipalId);
    const current = await this.#getOrThrow(id);
    if (!(await this.#deps.store.delete(id))) {
      throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    }
    this.#changed(id, current.ownerPrincipalId);
    return current;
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

  #changed(itemId: string, ownerPrincipalId?: string | null): void {
    this.#deps.publish?.('checklist.changed', {
      itemId,
      ...(ownerPrincipalId != null ? { ownerPrincipalId } : {}),
    });
  }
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
