import type { ChecklistFeedback, ChecklistItem, ChecklistSource } from '@kepcup/shared';
import { newId } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { sqlLikeInsensitive } from '../domain/dialect.js';
import type { Clock } from '../infra/clock.js';
import { likePattern } from './todo-store.js';

interface ChecklistRow {
  id: string;
  title: string;
  notes: string;
  done: number;
  done_at: number | null;
  source: ChecklistSource;
  bot_id: string | null;
  created_at: number;
  updated_at: number;
  owner_principal_id: string | null;
  feedback_count?: number | null;
}

interface ChecklistFeedbackRow {
  id: string;
  item_id: string;
  content: string;
  author_source: ChecklistSource;
  author_bot_id: string | null;
  created_at: number;
  owner_principal_id: string | null;
}

/**
 * A checklist row plus the ownership column that stays out of the shared RPC
 * shape (62.11 C13): the owning human principal. Absent / null = the
 * single-user status quo (ownerless rows carry no key, so the mapped shape is
 * unchanged).
 */
export interface StoredChecklistItem extends ChecklistItem {
  ownerPrincipalId?: string | null;
}

/**
 * A feedback row plus the ownership column kept out of the shared RPC shape
 * (denormalised from the item, same convention as okr_key_results).
 */
export interface StoredChecklistFeedback extends ChecklistFeedback {
  ownerPrincipalId?: string | null;
}

export function rowToChecklistItem(row: ChecklistRow): StoredChecklistItem {
  return {
    id: row.id,
    title: row.title,
    notes: row.notes,
    done: row.done !== 0,
    doneAt: row.done_at,
    source: row.source,
    botId: row.bot_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    feedbackCount: Number(row.feedback_count ?? 0),
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
  };
}

export function rowToChecklistFeedback(row: ChecklistFeedbackRow): StoredChecklistFeedback {
  return {
    id: row.id,
    itemId: row.item_id,
    content: row.content,
    authorSource: row.author_source,
    authorBotId: row.author_bot_id,
    createdAt: row.created_at,
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
  };
}

export interface ListChecklistFilter {
  /** all（缺省）= 未完成 + 已完成；open = 只看未完成；done = 只看已完成。 */
  status?: 'all' | 'open' | 'done' | undefined;
  /** Substring match on the title / notes (LIKE). */
  query?: string | undefined;
  /** 62.11 C13：传入时只返回该主体拥有的行；缺省 = 不过滤（单用户现状）。 */
  ownerPrincipalId?: string | undefined;
}

export interface InsertChecklistInput {
  title: string;
  notes: string;
  source: ChecklistSource;
  botId?: string | null | undefined;
  ownerPrincipalId?: string | null | undefined;
}

export interface UpdateChecklistPatch {
  title?: string | undefined;
  notes?: string | undefined;
  /** Only passed when the caller changes the completion state (setDone). */
  done?: boolean | undefined;
}

export interface InsertChecklistFeedbackInput {
  itemId: string;
  content: string;
  authorSource: ChecklistSource;
  authorBotId?: string | null | undefined;
  ownerPrincipalId?: string | null | undefined;
}

/** Every item read carries its feedback count via a correlated subquery. */
const ITEM_SELECT = `select checklist_items.*, (select count(*) from checklist_feedback where checklist_feedback.item_id = checklist_items.id) as feedback_count from checklist_items`;

/**
 * Data access for the checklist_items table (main.db): the workbench 「待办」
 * tab's simple checklist, independent from `todos` (事项). Pure persistence —
 * length limits, events and the bot-create → show-workbench link live in
 * ChecklistService.
 *
 * Ordering: open items first, newest created first (`done asc, created_at desc,
 * id desc` — the same order the checklist_items_order index serves).
 */
export class ChecklistStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async insert(input: InsertChecklistInput): Promise<StoredChecklistItem> {
    const id = newId('chk');
    const now = this.clock.now();
    await this.db
      .prepare(
        `insert into checklist_items (id, title, notes, done, done_at, source, bot_id, created_at, updated_at, owner_principal_id)
         values (?, ?, ?, 0, null, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.notes,
        input.source,
        input.botId ?? null,
        now,
        now,
        input.ownerPrincipalId ?? null,
      );
    const item = await this.get(id);
    if (item === null) throw new Error(`checklist item ${id} disappeared after insert`);
    return item;
  }

  async get(id: string): Promise<StoredChecklistItem | null> {
    const row = (await this.db.prepare(`${ITEM_SELECT} where id = ?`).get(id)) as
      ChecklistRow | undefined;
    return row ? rowToChecklistItem(row) : null;
  }

  async list(filter: ListChecklistFilter = {}): Promise<StoredChecklistItem[]> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status === 'open') where.push('done = 0');
    else if (filter.status === 'done') where.push('done = 1');
    if (filter.query !== undefined && filter.query.trim() !== '') {
      const pattern = likePattern(filter.query.trim());
      where.push(
        `(${sqlLikeInsensitive(this.db.dialect, 'title')} ? escape '\\' or ${sqlLikeInsensitive(this.db.dialect, 'notes')} ? escape '\\')`,
      );
      params.push(pattern, pattern);
    }
    if (filter.ownerPrincipalId !== undefined) {
      where.push('owner_principal_id = ?');
      params.push(filter.ownerPrincipalId);
    }
    const clause = where.length === 0 ? '' : ` where ${where.join(' and ')}`;
    return (
      (await this.db
        .prepare(`${ITEM_SELECT}${clause} order by done asc, created_at desc, id desc`)
        .all(...params)) as ChecklistRow[]
    ).map(rowToChecklistItem);
  }

  /**
   * Edit title / notes and / or the completion state. `updated_at` always moves
   * when something changes; `done_at` records when an item was ticked off and
   * clears when it is re-opened. Null when the item does not exist.
   */
  async update(id: string, patch: UpdateChecklistPatch): Promise<StoredChecklistItem | null> {
    const current = await this.get(id);
    if (current === null) return null;
    const now = this.clock.now();
    const nextTitle = patch.title ?? current.title;
    const nextNotes = patch.notes ?? current.notes;
    const nextDone = patch.done ?? current.done;
    const doneChanged = nextDone !== current.done;
    const doneAt = nextDone ? (doneChanged ? now : current.doneAt) : null;
    await this.db
      .prepare(
        'update checklist_items set title = ?, notes = ?, done = ?, done_at = ?, updated_at = ? where id = ?',
      )
      .run(nextTitle, nextNotes, nextDone ? 1 : 0, doneAt, now, id);
    return await this.get(id);
  }

  /**
   * Hard delete (the checklist has no trash). Feedback rows go with the item.
   * False when the item does not exist.
   */
  async delete(id: string): Promise<boolean> {
    return await this.db.transaction(async (tx) => {
      await tx.prepare('delete from checklist_feedback where item_id = ?').run(id);
      return (await tx.prepare('delete from checklist_items where id = ?').run(id)).changes > 0;
    });
  }

  async insertFeedback(input: InsertChecklistFeedbackInput): Promise<StoredChecklistFeedback> {
    const id = newId('chkf');
    const now = this.clock.now();
    await this.db
      .prepare(
        `insert into checklist_feedback (id, item_id, content, author_source, author_bot_id, created_at, owner_principal_id)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.itemId,
        input.content,
        input.authorSource,
        input.authorBotId ?? null,
        now,
        input.ownerPrincipalId ?? null,
      );
    const feedback = await this.getFeedback(id);
    if (feedback === null) throw new Error(`checklist feedback ${id} disappeared after insert`);
    return feedback;
  }

  async getFeedback(id: string): Promise<StoredChecklistFeedback | null> {
    const row = (await this.db.prepare('select * from checklist_feedback where id = ?').get(id)) as
      ChecklistFeedbackRow | undefined;
    return row ? rowToChecklistFeedback(row) : null;
  }

  /** Feedback of one item in chronological order (oldest first; ties by id). */
  async listFeedback(itemId: string): Promise<StoredChecklistFeedback[]> {
    const rows = (await this.db
      .prepare('select * from checklist_feedback where item_id = ? order by created_at asc, id asc')
      .all(itemId)) as ChecklistFeedbackRow[];
    return rows.map(rowToChecklistFeedback);
  }
}
