import {
  AppError,
  describeScheduleWhen,
  BOARD_CARD_TEXT_MAX_CHARS,
  BOARD_COLUMN_TITLE_MAX_CHARS,
  BOARD_CRON_MIN_INTERVAL_MS,
  BOARD_MAX_CARDS,
  BOARD_MAX_COLUMNS,
  BOARD_POSITION_STEP,
  canWriteModule,
  deriveCardTitle,
  newId,
  type BoardCard,
  type BoardChangedPayload,
  type BoardColumn,
  type Conversation,
  type ProjectActor,
  type RunStatus,
  type TodoStatus,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { BotsService } from '../domain/bots.js';
import type { ConversationsService } from '../domain/conversations.js';
import {
  BLOCKED_EXECUTOR_DELETED,
  BLOCKED_EXECUTOR_LEFT,
  type TodoService,
} from '../workbench/todo-service.js';
import { isValidCron, nextCronFireAt } from '../schedule/cron.js';
import { parseIsoOrThrow } from '../schedule/when.js';
import type { BoardCardRecord, BoardColumnRecord, BoardStore } from './board-store.js';
import { placeItem } from './positions.js';

export interface BoardServiceDeps {
  db: Database;
  clock: Clock;
  logger: CoreLogger;
  store: BoardStore;
  todos: TodoService;
  conversations: ConversationsService;
  bots: BotsService;
  approvals: { pendingCount(conversationId: string): Promise<number> };
  tasks: {
    /**
     * Non-terminal task views of a card conversation. `background` (D153)
     * marks a background transaction: it is silent in boards' attention
     * counters, except that a question it asks the user still escalates.
     * Callers should pass the TaskView's flag through.
     */
    activeOf(conversationId: string): Promise<
      Array<{
        status: RunStatus;
        queueReason: string | null;
        awaitingInput: boolean;
        background?: boolean;
      }>
    >;
  };
  /** Zone used when judging cron gaps. Same zone the schedule service fires in. */
  timeZone: string;
  /** Cancels live workbench schedules of a card before its conversation goes. */
  schedules: { cancelForTodo(todoId: string): Promise<void> };
  /**
   * Deletes one conversation through the lifecycle service (runs, FTS,
   * attachments). Card rows have no FK onto the todo, so this is required.
   */
  deleteConversation: (conversationId: string) => Promise<void>;
}

/**
 * Single board per project (D103, docs/design/50-project-board.md). P1 is the
 * thinking tool: columns and cards, no assignment or card conversations.
 * Execution fields on {@link BoardCard} stay at their empty defaults.
 */
export class BoardService {
  readonly #deps: BoardServiceDeps;

  constructor(deps: BoardServiceDeps) {
    this.#deps = deps;
  }

  /**
   * Columns and cards ordered by position. When the board has no columns and
   * `seedTitles` yields at least one title, seeds them in one transaction.
   * `principalId` (62.11 C5): when given, card unread counts read that
   * principal's `conversation_reads` row instead of the conversation-wide
   * `last_read_seq` (missing row = 0).
   */
  async get(
    projectId: string,
    seedTitles: readonly string[] | undefined,
    actor: ProjectActor,
    principalId?: string | null | undefined,
  ): Promise<{ columns: BoardColumn[]; cards: BoardCard[] }> {
    await this.#project(projectId);
    if (
      (await this.#deps.store.countColumns(projectId)) === 0 &&
      seedTitles !== undefined &&
      seedTitles.length > 0
    ) {
      const titles = cleanSeedTitles(seedTitles);
      if (titles.length > 0) {
        await this.#write(projectId, actor);
        let seeded = false;
        await this.#deps.db.transaction(async (tx) => {
          if ((await this.#deps.store.countColumns(projectId, tx)) > 0) return;
          for (const [index, title] of titles.entries()) {
            await this.#deps.store.insertColumn(
              {
                projectId,
                title,
                position: BOARD_POSITION_STEP * (index + 1),
              },
              tx,
            );
          }
          seeded = true;
        });
        if (seeded) this.#changed({ projectId });
      }
    }
    return await this.#snapshot(projectId, principalId);
  }

  async createColumn(
    projectId: string,
    title: string,
    beforeColumnId: string | null | undefined,
    actor: ProjectActor,
  ): Promise<BoardColumn> {
    await this.#write(projectId, actor);
    const cleaned = normalizeColumnTitle(title);
    const anchor = beforeColumnId ?? null;
    const column = await this.#deps.db.transaction(async (tx) => {
      if ((await this.#deps.store.countColumns(projectId, tx)) >= BOARD_MAX_COLUMNS) {
        throw new AppError(
          'BOARD_LIMIT_COLUMNS',
          'This board already has the maximum number of columns',
        );
      }
      const columns = await this.#deps.store.listColumns(projectId, tx);
      this.#assertAnchor(columns, anchor, 'Anchor column is not in this project');
      const id = newId('bcol');
      const placed = placeItem(
        columns.map((item) => ({ id: item.id, position: item.position })),
        id,
        anchor,
      );
      const position = placed.items.find((item) => item.id === id)!.position;
      const created = await this.#deps.store.insertColumn(
        {
          id,
          projectId,
          title: cleaned,
          position,
        },
        tx,
      );
      if (placed.renumbered) await this.#writeColumnPositions(placed.items, id, tx);
      return created;
    });
    this.#changed({ projectId, columnId: column.id });
    return toColumn(column);
  }

  async updateColumn(columnId: string, title: string, actor: ProjectActor): Promise<BoardColumn> {
    const column = await this.#requireColumn(columnId);
    await this.#write(column.projectId, actor);
    const cleaned = normalizeColumnTitle(title);
    await this.#deps.store.updateColumnTitle(columnId, cleaned);
    this.#changed({ projectId: column.projectId, columnId });
    return toColumn(await this.#requireColumn(columnId));
  }

  /**
   * Move a column before `beforeColumnId` (`null` = end). Returns every column
   * in order. A no-op move does not publish.
   */
  async moveColumn(
    columnId: string,
    beforeColumnId: string | null,
    actor: ProjectActor,
  ): Promise<BoardColumn[]> {
    const column = await this.#requireColumn(columnId);
    await this.#write(column.projectId, actor);
    if (beforeColumnId === columnId) {
      throw new AppError('INVALID_INPUT', 'A column cannot be anchored on itself');
    }
    const changed = await this.#deps.db.transaction(async (tx) => {
      const columns = await this.#deps.store.listColumns(column.projectId, tx);
      this.#assertAnchor(columns, beforeColumnId, 'Anchor column is not in this project');
      const placed = placeItem(
        columns.map((item) => ({ id: item.id, position: item.position })),
        columnId,
        beforeColumnId,
      );
      if (!placed.changed) return false;
      for (const item of placed.items)
        await this.#deps.store.setColumnPosition(item.id, item.position, tx);
      return true;
    });
    if (changed) this.#changed({ projectId: column.projectId, columnId });
    return (await this.#deps.store.listColumns(column.projectId)).map(toColumn);
  }

  /**
   * Delete a column. The last column is refused. A non-empty column requires
   * `deleteCards`, which deletes each card through {@link deleteCard}.
   */
  async deleteColumn(
    columnId: string,
    deleteCards: boolean | undefined,
    actor: ProjectActor,
  ): Promise<void> {
    const column = await this.#requireColumn(columnId);
    await this.#write(column.projectId, actor);
    if ((await this.#deps.store.countColumns(column.projectId)) <= 1) {
      throw new AppError('BOARD_LAST_COLUMN', 'The last column cannot be deleted');
    }
    const cards = await this.#deps.store.listCardsInColumn(columnId);
    if (cards.length > 0 && deleteCards !== true) {
      throw new AppError('BOARD_COLUMN_NOT_EMPTY', 'Delete the cards in this column first');
    }
    // One signal after the card deletions. Per-card events would also fire
    // from each purge; suppress those and publish the column once.
    await this.#deps.todos.withoutBoardEvents(async () => {
      for (const card of cards) await this.#deleteCardData(card.todoId);
    });
    await this.#deps.store.deleteColumn(columnId);
    this.#changed({ projectId: column.projectId, columnId });
    this.#deps.logger.info({ projectId: column.projectId, columnId }, 'board column deleted');
  }

  /**
   * Create a card at the top of the column unless `beforeCardId` is set
   * (`null` appends). The todo (`draft`, `source: 'user'`, `actor: 'board'`)
   * and the side row are inserted in one transaction.
   */
  async createCard(
    projectId: string,
    columnId: string,
    text: string,
    beforeCardId: string | null | undefined,
    actor: ProjectActor,
  ): Promise<BoardCard> {
    await this.#write(projectId, actor);
    const column = await this.#requireColumn(columnId);
    if (column.projectId !== projectId) {
      throw new AppError('INVALID_INPUT', 'Column is not in this project');
    }
    const notes = normalizeCardText(text);
    const title = cardTitle(notes);
    const record = await this.#deps.db.transaction(async (tx) => {
      if ((await this.#deps.store.countCards(projectId, tx)) >= BOARD_MAX_CARDS) {
        throw new AppError(
          'BOARD_LIMIT_CARDS',
          'This board already has the maximum number of cards',
        );
      }
      const cards = await this.#deps.store.listCardsInColumn(columnId, tx);
      const anchor = createAnchor(cards, beforeCardId);
      const todo = await this.#deps.todos.insertBoardDraft({ title, notes }, tx);
      const placed = placeItem(
        cards.map((item) => ({ id: item.todoId, position: item.position })),
        todo.id,
        anchor,
      );
      const position = placed.items.find((item) => item.id === todo.id)!.position;
      await this.#deps.store.insertCard({ todoId: todo.id, projectId, columnId, position }, tx);
      if (placed.renumbered) await this.#writeCardPositions(placed.items, tx);
      const created = await this.#deps.store.getCard(todo.id, tx);
      if (created === null) throw new AppError('NOT_FOUND', 'Card not found');
      return created;
    });
    this.#changed({ projectId, cardId: record.todoId, columnId });
    return await this.#toCard(record);
  }

  async updateCard(cardId: string, text: string, actor: ProjectActor): Promise<BoardCard> {
    const card = await this.#requireCard(cardId);
    await this.#write(card.projectId, actor);
    const notes = normalizeCardText(text);
    // updateBoardText emits the one board.changed. A second publish here
    // would deliver the same payload twice.
    await this.#deps.todos.updateBoardText(cardId, { title: cardTitle(notes), notes });
    await this.#deps.conversations.setCardTitle(cardId, cardTitle(notes));
    return await this.#toCard(await this.#requireCard(cardId));
  }

  /**
   * Move a card before `beforeCardId` in `columnId` (`null` = end of that
   * column). The target column must belong to the same project. Landing on
   * the current slot does not publish. `renumbered` is the whole target
   * column when the gap was too small to split.
   */
  async moveCard(
    cardId: string,
    columnId: string,
    beforeCardId: string | null,
    actor: ProjectActor,
  ): Promise<{ card: BoardCard; renumbered?: BoardCard[] }> {
    const card = await this.#requireCard(cardId);
    await this.#write(card.projectId, actor);
    const target = await this.#requireColumn(columnId);
    if (target.projectId !== card.projectId) {
      throw new AppError('INVALID_INPUT', 'Cannot move a card to another project');
    }
    if (beforeCardId === cardId) {
      throw new AppError('INVALID_INPUT', 'A card cannot be anchored on itself');
    }
    const result = await this.#deps.db.transaction(async (tx) => {
      const inColumn = await this.#deps.store.listCardsInColumn(columnId, tx);
      if (
        beforeCardId !== null &&
        !inColumn.some((item) => item.todoId === beforeCardId && item.todoId !== cardId)
      ) {
        throw new AppError('INVALID_INPUT', 'Anchor card is not in the target column');
      }
      const placed = placeItem(
        inColumn.map((item) => ({ id: item.todoId, position: item.position })),
        cardId,
        beforeCardId,
      );
      if (!placed.changed && card.columnId === columnId) {
        return { changed: false as const };
      }
      const position = placed.items.find((item) => item.id === cardId)!.position;
      await this.#deps.store.moveCard(cardId, columnId, position, tx);
      if (placed.renumbered) await this.#writeCardPositions(placed.items, tx);
      const renumberedIds = placed.renumbered ? placed.items.map((item) => item.id) : [];
      return { changed: true as const, renumberedIds };
    });
    const fresh = await this.#toCard(await this.#requireCard(cardId));
    if (!result.changed) return { card: fresh };
    this.#changed({ projectId: card.projectId, cardId, columnId });
    if (result.renumberedIds.length === 0) return { card: fresh };
    const renumbered: BoardCard[] = [];
    for (const id of result.renumberedIds) {
      const row = await this.#deps.store.getCard(id);
      if (row !== null) renumbered.push(await this.#toCard(row));
    }
    return { card: fresh, renumbered };
  }

  /**
   * Current card facts for a card conversation's prompt. Read on every run.
   * Null when `conversationId` is not a card chat or the card is gone.
   */
  async cardContext(conversationId: string): Promise<{
    projectName: string;
    goal: string | null;
    text: string;
    statusLabel: string;
    columnName: string;
    scheduleWhen: string | null;
  } | null> {
    const conversation = await this.#deps.conversations.get(conversationId);
    if (
      conversation === null ||
      conversation.type !== 'card' ||
      conversation.cardTodoId === null ||
      conversation.parentProjectId === null
    ) {
      return null;
    }
    const card = await this.#deps.store.getCard(conversation.cardTodoId);
    if (card === null) return null;
    const column = await this.#deps.store.getColumn(card.columnId);
    const project = await this.#deps.conversations.get(conversation.parentProjectId);
    const entry = (await this.#deps.todos.get(card.todoId)).todo;
    const schedule = entry.schedule;
    return {
      projectName: project?.title ?? '',
      goal: project?.goal ?? null,
      text: card.notes,
      statusLabel: cardStatusLabel(card.status, entry.assignee !== null),
      columnName: column?.title ?? '',
      scheduleWhen:
        schedule === null
          ? null
          : describeScheduleWhen(
              {
                kind: schedule.kind,
                runAt: schedule.runAt,
                cron: schedule.cron,
                timezone: schedule.timezone,
              },
              { now: this.#deps.clock.now() },
            ),
    };
  }

  /**
   * Assign the card to an active non-butler member, or clear the assignee.
   * An existing schedule moves onto the new card conversation.
   */
  async assign(
    cardId: string,
    botId: string | null,
    actor: ProjectActor,
  ): Promise<{ card: BoardCard; warnings: string[] }> {
    const card = await this.#requireCard(cardId);
    await this.#write(card.projectId, actor);
    const entry = (await this.#deps.todos.get(cardId)).todo;
    assertUnlocked(entry.status);
    if (botId === null) {
      // Close the conversation before the one board.changed. update() would
      // publish while the chat is still open.
      const updated = await this.#deps.todos.omitBoardEvents(async () =>
        this.#deps.todos.update(cardId, { assignee: null, actor: 'board' }),
      );
      await this.#deps.conversations.closeOpenCardConversations(cardId);
      this.#changed({ projectId: card.projectId, cardId, columnId: card.columnId });
      return {
        card: await this.#toCard(await this.#requireCard(cardId)),
        warnings: updated.warnings,
      };
    }
    await this.#assertExecutor(card.projectId, botId);
    await this.#deps.conversations.ensureCardConversation({
      projectId: card.projectId,
      todoId: cardId,
      botId,
      title: cardTitle(card.notes),
    });
    const updated = await this.#deps.todos.update(cardId, {
      assignee: { kind: 'project', projectId: card.projectId, leadBotId: botId },
      actor: 'board',
    });
    return {
      card: await this.#toCard(await this.#requireCard(cardId)),
      warnings: updated.warnings,
    };
  }

  /**
   * Set, clear, or fire the card's schedule. `when` is `'now'`, an ISO time,
   * a cron expression, or null. A time may be set before an assignee: it is
   * then parked on the draft todo (Todo.pendingWhen) and turns into a real
   * schedule the moment an executor is assigned.
   */
  async schedule(
    cardId: string,
    when: string | null,
    actor: ProjectActor,
  ): Promise<{ card: BoardCard; warnings: string[] }> {
    const card = await this.#requireCard(cardId);
    await this.#write(card.projectId, actor);
    const entry = (await this.#deps.todos.get(cardId)).todo;
    assertUnlocked(entry.status);
    // A one-off/cron time may wait for an assignee; 「现在」 dispatches and needs one.
    if (when === 'now' && entry.assignee === null) {
      throw new AppError('BOARD_ASSIGNEE_INVALID', '设置时间前请先选择执行成员');
    }
    if (when !== null) assertBoardCronGap(when, this.#deps.timeZone, this.#deps.clock.now());
    const updated = await this.#deps.todos.update(cardId, { when, actor: 'board' });
    return {
      card: await this.#toCard(await this.#requireCard(cardId)),
      warnings: updated.warnings,
    };
  }

  async start(cardId: string, actor: ProjectActor): Promise<BoardCard> {
    return await this.#transition(cardId, actor, async (id) => this.#deps.todos.start(id, 'board'));
  }

  async complete(cardId: string, actor: ProjectActor): Promise<BoardCard> {
    return await this.#transition(cardId, actor, async (id) =>
      this.#deps.todos.complete(id, 'board'),
    );
  }

  async cancel(cardId: string, actor: ProjectActor): Promise<BoardCard> {
    return await this.#transition(cardId, actor, async (id) =>
      this.#deps.todos.cancel(id, 'board'),
    );
  }

  async reopen(cardId: string, actor: ProjectActor): Promise<BoardCard> {
    return await this.#transition(cardId, actor, async (id) =>
      this.#deps.todos.reopen(id, 'board'),
    );
  }

  /**
   * The card's open conversation. Creates it when the card is assigned and
   * the conversation is missing. Unassigned cards throw.
   */
  async conversation(cardId: string, actor: ProjectActor): Promise<string> {
    const card = await this.#requireCard(cardId);
    const entry = (await this.#deps.todos.get(cardId)).todo;
    const botId = entry.assignee?.kind === 'project' ? entry.assignee.leadBotId : null;
    if (botId === null) {
      throw new AppError('BOARD_ASSIGNEE_INVALID', '这张卡片还没有执行成员');
    }
    const open = await this.#deps.conversations.openCardConversation(cardId);
    if (open !== null) return open.id;
    await this.#write(card.projectId, actor);
    return (
      await this.#deps.conversations.ensureCardConversation({
        projectId: card.projectId,
        todoId: cardId,
        botId,
        title: cardTitle(card.notes),
      })
    ).conversation.id;
  }

  /**
   * Unread, pending approvals, and cards awaiting acceptance across the
   * project. `principalId` (62.11 C5): when given, unread counts read that
   * principal's `conversation_reads` row instead of the conversation-wide
   * `last_read_seq` (missing row = 0, i.e. everything unread).
   */
  async summary(
    projectId: string,
    principalId?: string | null | undefined,
  ): Promise<{ unread: number; pendingApprovals: number; delivered: number }> {
    await this.#project(projectId);
    let unread = 0;
    let pendingApprovals = 0;
    let delivered = 0;
    for (const card of await this.#deps.store.listCards(projectId)) {
      if (card.status === 'delivered') delivered += 1;
      // The open thread, or — when the executor has left — the latest
      // read-only thread the dialog can still open and mark read. Older
      // history behind a new assignee has no entry, so it stays out.
      const conversation = await this.#visibleConversation(card.todoId, card.blockedReason);
      if (conversation === null) continue;
      unread += await this.#unreadOf(conversation, principalId);
      pendingApprovals += await this.#deps.approvals.pendingCount(conversation.id);
    }
    return { unread, pendingApprovals, delivered };
  }

  /**
   * Unread count of a card thread: `lastSeq - lastReadSeq`, with `lastReadSeq`
   * from the principal's read row when a principal is given (62.11 C5),
   * otherwise the conversation-wide column.
   */
  async #unreadOf(
    conversation: Conversation,
    principalId?: string | null | undefined,
  ): Promise<number> {
    const lastReadSeq =
      principalId != null && principalId.length > 0
        ? await this.#deps.conversations.lastReadSeqOf(conversation.id, principalId)
        : conversation.lastReadSeq;
    return Math.max(0, conversation.lastSeq - lastReadSeq);
  }

  /**
   * Hard-delete the todo. The side row leaves with the todo's foreign key.
   * `purge` emits the one `board.changed`; it captured the column before the
   * side row disappeared. Publishing again here would duplicate that event.
   */
  async deleteCard(cardId: string, actor: ProjectActor): Promise<void> {
    const card = await this.#requireCard(cardId);
    await this.#write(card.projectId, actor);
    const deleted = await this.#deleteCardData(cardId);
    if (!deleted) throw new AppError('NOT_FOUND', 'Card not found');
    this.#deps.logger.info({ projectId: card.projectId, cardId }, 'board card deleted');
  }

  /**
   * Purge every board todo of a project that is about to be deleted. Column
   * and side rows then cascade with the conversation; the todos would not.
   */
  async onProjectDeleting(projectId: string): Promise<void> {
    const ids = await this.#deps.store.listCardIdsByProject(projectId);
    if (ids.length === 0) return;
    // Conversations first (runs / FTS / attachments), then the todos. The
    // project conversation row is deleted by the caller after this returns.
    await this.#deps.todos.withoutBoardEvents(async () => {
      for (const id of ids) await this.#deleteCardData(id);
    });
    this.#changed({ projectId });
  }

  /** Cards this bot executes in the project go back to draft. */
  async onMemberRemoved(projectId: string, botId: string): Promise<void> {
    await this.#releaseExecutors(
      (await this.#deps.store.listCards(projectId)).map((card) => card.todoId),
      botId,
      BLOCKED_EXECUTOR_LEFT,
    );
  }

  /** Every card this bot executes, in any project. */
  async onBotDeleting(botId: string): Promise<void> {
    const rows = (await this.#deps.db
      .prepare(
        `select c.todo_id as id from board_cards c
         join todos t on t.id = c.todo_id
         where t.assignee_bot_id = ?`,
      )
      .all(botId)) as Array<{ id: string }>;
    for (const row of rows)
      await this.#deps.todos.releaseExecutor(row.id, BLOCKED_EXECUTOR_DELETED);
  }

  async #snapshot(
    projectId: string,
    principalId?: string | null | undefined,
  ): Promise<{ columns: BoardColumn[]; cards: BoardCard[] }> {
    return {
      columns: (await this.#deps.store.listColumns(projectId)).map(toColumn),
      cards: await Promise.all(
        (await this.#deps.store.listCards(projectId)).map((row) => this.#toCard(row, principalId)),
      ),
    };
  }

  async #project(projectId: string): Promise<Conversation> {
    const project = await this.#deps.conversations.get(projectId);
    if (project === null || project.type !== 'project') {
      throw new AppError('NOT_FOUND', 'Project not found');
    }
    return project;
  }

  async #write(projectId: string, actor: ProjectActor): Promise<Conversation> {
    const project = await this.#project(projectId);
    if (project.readOnly) {
      throw new AppError('BOARD_PROJECT_READ_ONLY', 'This project is read-only');
    }
    if (!canWriteModule('board', actor)) {
      throw new AppError('INVALID_INPUT', 'This actor cannot edit the board');
    }
    return project;
  }

  async #requireColumn(columnId: string): Promise<BoardColumnRecord> {
    const column = await this.#deps.store.getColumn(columnId);
    if (column === null) throw new AppError('NOT_FOUND', 'Column not found');
    return column;
  }

  async #requireCard(cardId: string): Promise<BoardCardRecord> {
    const card = await this.#deps.store.getCard(cardId);
    if (card === null) throw new AppError('NOT_FOUND', 'Card not found');
    return card;
  }

  #assertAnchor(
    columns: readonly BoardColumnRecord[],
    beforeColumnId: string | null,
    message: string,
  ): void {
    if (beforeColumnId !== null && !columns.some((column) => column.id === beforeColumnId)) {
      throw new AppError('INVALID_INPUT', message);
    }
  }

  async #writeColumnPositions(
    items: readonly { id: string; position: number }[],
    skipId?: string,
    db: Database = this.#deps.db,
  ): Promise<void> {
    for (const item of items) {
      if (item.id === skipId) continue;
      await this.#deps.store.setColumnPosition(item.id, item.position, db);
    }
  }

  async #writeCardPositions(
    items: readonly { id: string; position: number }[],
    db: Database = this.#deps.db,
  ): Promise<void> {
    for (const item of items) await this.#deps.store.setCardPosition(item.id, item.position, db);
  }

  /**
   * Cancel the schedule, delete every card conversation through the lifecycle
   * service, then purge the todo. Returns false when the todo was already gone.
   */
  async #deleteCardData(cardId: string): Promise<boolean> {
    await this.#deps.schedules.cancelForTodo(cardId);
    const conversations = await this.#deps.conversations.cardConversations({ todoId: cardId });
    for (const conversation of conversations) {
      await this.#deps.deleteConversation(conversation.id);
    }
    return this.#deps.todos.purge(cardId, 'board');
  }

  async #releaseExecutors(
    todoIds: readonly string[],
    botId: string,
    reason: string,
  ): Promise<void> {
    for (const todoId of todoIds) {
      const entry = (await this.#deps.todos.get(todoId)).todo;
      if (entry.assignee?.kind === 'project' && entry.assignee.leadBotId === botId) {
        await this.#deps.todos.releaseExecutor(todoId, reason);
      }
    }
  }

  #changed(payload: BoardChangedPayload): void {
    this.#deps.todos.deliverBoardChanged(payload);
  }

  async #transition(
    cardId: string,
    actor: ProjectActor,
    run: (cardId: string) => unknown,
  ): Promise<BoardCard> {
    const card = await this.#requireCard(cardId);
    await this.#write(card.projectId, actor);
    await run(cardId);
    return await this.#toCard(await this.#requireCard(cardId));
  }

  async #assertExecutor(projectId: string, botId: string): Promise<void> {
    const bot = await this.#deps.bots.get(botId);
    if (bot === null || bot.status !== 'active' || bot.systemRole === 'butler') {
      throw new AppError('BOARD_ASSIGNEE_INVALID', '执行成员必须是项目里的活跃 Bot，不能是管家');
    }
    if (!(await this.#deps.conversations.memberBotIds(projectId)).includes(botId)) {
      throw new AppError('BOARD_ASSIGNEE_INVALID', '执行成员不在这个项目组里');
    }
  }

  /**
   * The thread the dialog shows. An open conversation wins. After the
   * executor leaves there is no open row; the latest read-only thread is
   * still the card's chat (read-only banner). Clearing the assignee on
   * purpose does not set `blockedReason`, so that history stays hidden.
   * Older threads than the latest one stay hidden either way.
   */
  async #visibleConversation(
    todoId: string,
    blockedReason: string | null,
  ): Promise<Conversation | null> {
    const open = await this.#deps.conversations.openCardConversation(todoId);
    if (open !== null) return open;
    if (blockedReason === null || blockedReason.trim().length === 0) return null;
    // The row created last is not always the thread just closed: reassigning
    // back to an earlier bot reopens the older row. Prefer the one that
    // spoke most recently, then the newer row.
    const history = await this.#deps.conversations.readOnlyCardConversationsOf({ todoId });
    let latest: Conversation | null = null;
    for (const row of history) {
      if (latest === null || laterCardThread(row, latest)) latest = row;
    }
    return latest;
  }

  async #toCard(row: BoardCardRecord, principalId?: string | null | undefined): Promise<BoardCard> {
    const entry = (await this.#deps.todos.get(row.todoId)).todo;
    const conversation = await this.#visibleConversation(row.todoId, row.blockedReason);
    const assignee =
      entry.assignee?.kind === 'project' && entry.assignee.leadBotId !== null
        ? {
            botId: entry.assignee.leadBotId,
            name:
              (await this.#deps.bots.get(entry.assignee.leadBotId))?.name ??
              entry.assignee.leadBotId,
          }
        : null;
    const views = conversation === null ? [] : await this.#deps.tasks.activeOf(conversation.id);
    return {
      id: row.todoId,
      projectId: row.projectId,
      columnId: row.columnId,
      position: row.position,
      text: row.notes,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      todo: {
        status: row.status,
        blockedReason: row.blockedReason,
        source: row.source,
        assignee,
        schedule: entry.schedule,
        lastRun: entry.lastRun,
      },
      conversationId: conversation?.id ?? null,
      unreadCount: conversation === null ? 0 : await this.#unreadOf(conversation, principalId),
      pendingApprovals:
        conversation === null ? 0 : await this.#deps.approvals.pendingCount(conversation.id),
      task: taskProjection(views),
    };
  }
}

function laterCardThread(row: Conversation, than: Conversation): boolean {
  const rowAt = row.lastMessageAt ?? row.createdAt;
  const thanAt = than.lastMessageAt ?? than.createdAt;
  if (rowAt !== thanAt) return rowAt > thanAt;
  return row.createdAt > than.createdAt;
}

function toColumn(column: BoardColumnRecord): BoardColumn {
  return {
    id: column.id,
    projectId: column.projectId,
    title: column.title,
    position: column.position,
    createdAt: column.createdAt,
  };
}

const LOCKED_STATUSES: readonly TodoStatus[] = ['in_progress', 'delivered', 'done', 'cancelled'];

function assertUnlocked(status: TodoStatus): void {
  if (LOCKED_STATUSES.includes(status)) {
    throw new AppError('BOARD_LOCKED', '这张卡片正在执行或已结束，不能更换执行成员或时间');
  }
}

/** Next several fires must be at least an hour apart. ISO times are not cron. */
function assertBoardCronGap(when: string, timeZone: string, now: number): void {
  const trimmed = when.trim();
  if (trimmed.toLowerCase() === 'now') return;
  try {
    if (parseIsoOrThrow(trimmed) !== null) return;
  } catch {
    return;
  }
  if (!isValidCron(trimmed)) return;
  let after = now;
  let previous: number | null = null;
  for (let i = 0; i < 5; i += 1) {
    const next = nextCronFireAt(trimmed, timeZone, after);
    if (next === null) return;
    if (previous !== null && next - previous < BOARD_CRON_MIN_INTERVAL_MS) {
      throw new AppError('BOARD_CRON_TOO_FREQUENT', '看板周期的触发间隔至少为一小时');
    }
    previous = next;
    after = next;
  }
}

/**
 * Card attention projection. Background transactions (D153) never count as
 * running / queued — the board is a user-facing surface and these runs are
 * silent. A question they ask the user still escalates (`awaitingInput`), so
 * a background-only task asking something keeps a projection.
 *
 * Exported for the unit tests that exercise the background split.
 */
export function taskProjection(
  views: readonly {
    status: RunStatus;
    queueReason: string | null;
    awaitingInput: boolean;
    background?: boolean;
  }[],
): BoardCard['task'] {
  if (views.length === 0) return null;
  let running = 0;
  let queued = 0;
  let queueReason: string | null = null;
  let awaitingInput = false;
  for (const view of views) {
    if (view.awaitingInput) awaitingInput = true;
    if (view.background === true) continue;
    if (view.status === 'queued') {
      queued += 1;
      if (queueReason === null) queueReason = view.queueReason;
    } else {
      running += 1;
    }
  }
  if (running === 0 && queued === 0 && !awaitingInput) return null;
  return { running, queued, queueReason, awaitingInput };
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

function normalizeColumnTitle(title: string): string {
  assertColumnTitle(title);
  const trimmed = title.trim();
  if (codePoints(trimmed) === 0) throw new AppError('INVALID_INPUT', 'Column title is empty');
  if (codePoints(trimmed) > BOARD_COLUMN_TITLE_MAX_CHARS) {
    throw new AppError(
      'INVALID_INPUT',
      `Column title is at most ${BOARD_COLUMN_TITLE_MAX_CHARS} characters`,
    );
  }
  return trimmed;
}

function cleanSeedTitles(titles: readonly string[]): string[] {
  const cleaned: string[] = [];
  for (const raw of titles) {
    assertColumnTitle(raw);
    const title = raw.trim();
    if (codePoints(title) === 0) continue;
    if (codePoints(title) > BOARD_COLUMN_TITLE_MAX_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Column title is at most ${BOARD_COLUMN_TITLE_MAX_CHARS} characters`,
      );
    }
    cleaned.push(title);
    if (cleaned.length === BOARD_MAX_COLUMNS) break;
  }
  return cleaned;
}

/**
 * SQLite `length()` stops at the first NUL, so a title the code-point check
 * accepts can fail the CHECK (leading NUL → length 0) and a title it rejects
 * can still be inserted (NUL then a long tail → length 1). Reject NUL here;
 * the CHECK rejects it too (`instr(title, char(0)) = 0`).
 */
function assertColumnTitle(title: string): void {
  if (title.includes('\0')) {
    throw new AppError('INVALID_INPUT', 'Column title contains a null character');
  }
}

function normalizeCardText(text: string): string {
  const trimmed = text.trim();
  if (codePoints(trimmed) === 0) throw new AppError('BOARD_TEXT_EMPTY', 'Card text is empty');
  if (codePoints(trimmed) > BOARD_CARD_TEXT_MAX_CHARS) {
    throw new AppError(
      'INVALID_INPUT',
      `Card text is at most ${BOARD_CARD_TEXT_MAX_CHARS} characters`,
    );
  }
  return trimmed;
}

/** Display word for a card's todo status (design 50 §6.4). */
function cardStatusLabel(status: TodoStatus, assigned: boolean): string {
  switch (status) {
    case 'draft':
      return assigned ? '待开始' : '未指派';
    case 'scheduled':
      return '已排期';
    case 'in_progress':
      return '执行中';
    case 'delivered':
      return '待验收';
    case 'done':
      return '已完成';
    case 'cancelled':
      return '已取消';
  }
}

function cardTitle(notes: string): string {
  const title = deriveCardTitle(notes);
  if (title.length === 0) throw new AppError('BOARD_TEXT_EMPTY', 'Card text is empty');
  return title;
}

/**
 * Omitted anchor → top of the column (before the first card, or the only slot
 * when the column is empty). Null → end. A string must already be in the column.
 */
function createAnchor(
  cards: readonly BoardCardRecord[],
  beforeCardId: string | null | undefined,
): string | null {
  if (beforeCardId === undefined) return cards[0]?.todoId ?? null;
  if (beforeCardId === null) return null;
  if (!cards.some((card) => card.todoId === beforeCardId)) {
    throw new AppError('INVALID_INPUT', 'Anchor card is not in this column');
  }
  return beforeCardId;
}
