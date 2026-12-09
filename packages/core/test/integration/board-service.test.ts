import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AppError,
  BOARD_CARD_TEXT_MAX_CHARS,
  BOARD_MAX_CARDS,
  BOARD_MAX_COLUMNS,
  BOARD_POSITION_MIN_GAP,
  BOARD_POSITION_STEP,
  deriveCardTitle,
  newId,
  type BoardChangedPayload,
} from '@kepcup/shared';
import { createTestStack, makeBot, makeProject, type TestStack } from '@kepcup/testkit';
import type { BoardService } from '../../src/board/board-service.js';

import { rawMain } from '../support/raw-db.js';

/**
 * BoardService against a real database (P1 step 3 / step 5).
 */

let stack: TestStack;
let members: string[];

beforeAll(async () => {
  stack = await createTestStack();
  const lead = await makeBot(stack.core, 'Lead');
  const member = await makeBot(stack.core, 'Member');
  members = [lead.id, member.id];
}, 60_000);

afterAll(() => stack.cleanup());

function board(): BoardService {
  return stack.core.services.board!;
}

async function codeOf(run: () => unknown | Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'NO_ERROR';
  } catch (error) {
    return error instanceof AppError ? String(error.code) : 'OTHER';
  }
}

async function freshProject(title: string): Promise<string> {
  return (await makeProject(stack.core, title, members)).id;
}

async function cardIds(projectId: string): Promise<string[]> {
  return (await board().get(projectId, undefined, 'user')).cards.map((card) => card.id);
}

/**
 * Inserts `count` card rows in one commit, spaced by {@link BOARD_POSITION_STEP}
 * so a later head insert does not renumber the column. Mirrors the columns
 * TodoStore / BoardStore write (draft, source user, no assignee).
 */
function seedBoardCards(projectId: string, columnId: string, count: number): void {
  const db = rawMain(stack.core.services);
  const now = Date.now();
  const insertTodo = db.prepare(
    `insert into todos
       (id, title, notes, assignee_bot_id, assignee_project_id, status, source,
        memo_id, blocked_reason, pending_when, created_at, updated_at, closed_at, position)
     values (?, ?, ?, NULL, NULL, 'draft', 'user', NULL, NULL, NULL, ?, ?, NULL, 0)`,
  );
  const insertCard = db.prepare(
    `insert into board_cards (todo_id, project_id, column_id, position, created_at)
     values (?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const id = newId('todo');
      const text = `seed ${i}`;
      insertTodo.run(id, text, text, now, now);
      insertCard.run(id, projectId, columnId, BOARD_POSITION_STEP * (i + 1), now);
    }
  })();
}

describe('BoardService', () => {
  it('seeds once, and an unseeded board stays empty', async () => {
    const projectId = await freshProject('seed');
    expect(await board().get(projectId, undefined, 'user')).toEqual({ columns: [], cards: [] });
    const first = await board().get(projectId, ['  Todo  ', '', 'Doing', 'Done'], 'user');
    expect(first.columns.map((column) => column.title)).toEqual(['Todo', 'Doing', 'Done']);
    expect(first.cards).toEqual([]);
    const again = await board().get(projectId, ['Other'], 'user');
    expect(again.columns.map((column) => column.title)).toEqual(['Todo', 'Doing', 'Done']);
  });

  it('rejects empty and over-long text, and stores a derived title', async () => {
    const projectId = await freshProject('text');
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    expect(
      await codeOf(async () =>
        board().createCard(projectId, columnId, '   \n  ', undefined, 'user'),
      ),
    ).toBe('BOARD_TEXT_EMPTY');
    expect(
      await codeOf(async () =>
        board().createCard(
          projectId,
          columnId,
          'a'.repeat(BOARD_CARD_TEXT_MAX_CHARS + 1),
          undefined,
          'user',
        ),
      ),
    ).toBe('INVALID_INPUT');
    const emoji = '😀';
    const text = `${'a'.repeat(118)}${emoji}\nsecond line`;
    const card = await board().createCard(projectId, columnId, text, undefined, 'user');
    expect(card.text).toBe(text);
    expect(card.todo).toMatchObject({
      status: 'draft',
      source: 'user',
      assignee: null,
      schedule: null,
      lastRun: null,
    });
    expect(card.conversationId).toBeNull();
    expect(card.unreadCount).toBe(0);
    expect(card.pendingApprovals).toBe(0);
    expect(card.task).toBeNull();
    const row = rawMain(stack.core.services)
      .prepare('select title, notes from todos where id = ?')
      .get(card.id) as { title: string; notes: string };
    expect(row.notes).toBe(text);
    expect(row.title).toBe(deriveCardTitle(text));
  });

  it('creates cards at the top by default and honors beforeCardId', async () => {
    const projectId = await freshProject('order');
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    const a = await board().createCard(projectId, columnId, 'A', undefined, 'user');
    const b = await board().createCard(projectId, columnId, 'B', undefined, 'user');
    const end = await board().createCard(projectId, columnId, 'End', null, 'user');
    const mid = await board().createCard(projectId, columnId, 'Mid', a.id, 'user');
    expect(await cardIds(projectId)).toEqual([b.id, mid.id, a.id, end.id]);
  });

  it('renumbers a column after repeated inserts into the same gap and keeps order', async () => {
    const projectId = await freshProject('gap');
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    const head = await board().createCard(projectId, columnId, 'head', undefined, 'user');
    const tail = await board().createCard(projectId, columnId, 'tail', null, 'user');
    const inserted: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      inserted.push((await board().createCard(projectId, columnId, `n${i}`, tail.id, 'user')).id);
    }
    const cards = (await board().get(projectId, undefined, 'user')).cards;
    expect(cards.map((card) => card.id)).toEqual([head.id, ...inserted, tail.id]);
    for (let i = 1; i < cards.length; i += 1) {
      expect(cards[i]!.position - cards[i - 1]!.position).toBeGreaterThanOrEqual(
        BOARD_POSITION_MIN_GAP,
      );
    }
  }, 30_000);

  it('refuses a move onto another project', async () => {
    const left = await freshProject('left');
    const right = await freshProject('right');
    const leftColumn = (await board().get(left, ['Todo'], 'user')).columns[0]!.id;
    const rightColumn = (await board().get(right, ['Todo'], 'user')).columns[0]!.id;
    const card = await board().createCard(left, leftColumn, 'stay', undefined, 'user');
    expect(await codeOf(async () => board().moveCard(card.id, rightColumn, null, 'user'))).toBe(
      'INVALID_INPUT',
    );
    expect(await cardIds(left)).toEqual([card.id]);
  });

  it('refuses the last column and both branches of a non-empty column', async () => {
    const projectId = await freshProject('columns');
    const seeded = await board().get(projectId, ['Only'], 'user');
    const only = seeded.columns[0]!.id;
    await expect(board().deleteColumn(only, true, 'user')).rejects.toMatchObject({
      code: 'BOARD_LAST_COLUMN',
    });
    const extra = await board().createColumn(projectId, 'Extra', null, 'user');
    const card = await board().createCard(projectId, extra.id, 'inside', undefined, 'user');
    await expect(board().deleteColumn(extra.id, undefined, 'user')).rejects.toMatchObject({
      code: 'BOARD_COLUMN_NOT_EMPTY',
    });
    expect(await cardIds(projectId)).toEqual([card.id]);
    await board().deleteColumn(extra.id, true, 'user');
    expect(await cardIds(projectId)).toEqual([]);
    expect(
      rawMain(stack.core.services).prepare('select id from todos where id = ?').get(card.id),
    ).toBeUndefined();
    expect(
      (await board().get(projectId, undefined, 'user')).columns.map((column) => column.id),
    ).toEqual([only]);
    await expect(board().deleteColumn(only, false, 'user')).rejects.toMatchObject({
      code: 'BOARD_LAST_COLUMN',
    });
  });

  it('rejects every write on a read-only project', async () => {
    const projectId = await freshProject('readonly');
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    const card = await board().createCard(projectId, columnId, 'keep', undefined, 'user');
    await stack.core.services.domain!.conversations.setReadOnly(projectId, true);
    const writes: Array<() => unknown> = [
      async () => board().createColumn(projectId, 'More', null, 'user'),
      async () => board().updateColumn(columnId, 'Renamed', 'user'),
      async () => board().moveColumn(columnId, null, 'user'),
      async () => board().createCard(projectId, columnId, 'nope', undefined, 'user'),
      async () => board().updateCard(card.id, 'nope', 'user'),
      async () => board().moveCard(card.id, columnId, null, 'user'),
    ];
    for (const write of writes) expect(await codeOf(write)).toBe('BOARD_PROJECT_READ_ONLY');
    await expect(board().deleteColumn(columnId, true, 'user')).rejects.toMatchObject({
      code: 'BOARD_PROJECT_READ_ONLY',
    });
    await expect(board().deleteCard(card.id, 'user')).rejects.toMatchObject({
      code: 'BOARD_PROJECT_READ_ONLY',
    });
    expect((await board().get(projectId, undefined, 'user')).cards.map((item) => item.id)).toEqual([
      card.id,
    ]);

    const empty = await freshProject('readonly-empty');
    await stack.core.services.domain!.conversations.setReadOnly(empty, true);
    expect(await codeOf(async () => board().get(empty, ['Todo'], 'user'))).toBe(
      'BOARD_PROJECT_READ_ONLY',
    );
    expect((await board().get(empty, undefined, 'user')).columns).toEqual([]);
  });

  it('enforces column and card limits and the member write check', async () => {
    const projectId = await freshProject('limits');
    for (let i = 0; i < BOARD_MAX_COLUMNS; i += 1) {
      await board().createColumn(projectId, `C${i}`, null, 'user');
    }
    expect(
      await codeOf(async () => board().createColumn(projectId, 'overflow', null, 'user')),
    ).toBe('BOARD_LIMIT_COLUMNS');
    expect(await codeOf(async () => board().createColumn(projectId, 'nope', null, 'member'))).toBe(
      'INVALID_INPUT',
    );

    const cardsProject = await freshProject('cards');
    const columnId = (await board().get(cardsProject, ['Todo'], 'user')).columns[0]!.id;
    // Fill to one under the cap in a single transaction. createCard at the
    // head halves the position until the column is renumbered, and every
    // call is its own commit. BOARD_MAX_CARDS (500) of those commits is an
    // fsync storm: ubuntu finishes in ~1s, but a contended windows-latest
    // runner spent 92s here and hit the 60s cap (the previous release did
    // the same loop in ~2s). The limit itself is what this case asserts.
    seedBoardCards(cardsProject, columnId, BOARD_MAX_CARDS - 1);
    const last = await board().createCard(cardsProject, columnId, 'last', undefined, 'user');
    expect(last.text).toBe('last');
    expect((await board().get(cardsProject, undefined, 'user')).cards).toHaveLength(
      BOARD_MAX_CARDS,
    );
    expect(
      await codeOf(async () =>
        board().createCard(cardsProject, columnId, 'one more', undefined, 'user'),
      ),
    ).toBe('BOARD_LIMIT_CARDS');
  });

  it('a no-op move does not publish, and a real move does', async () => {
    const projectId = await freshProject('events');
    const columnId = (await board().get(projectId, ['Todo', 'Doing'], 'user')).columns[0]!.id;
    const card = await board().createCard(projectId, columnId, 'card', undefined, 'user');
    const boardEvents: BoardChangedPayload[] = [];
    const todoEvents: unknown[] = [];
    const stopBoard = stack.core.services.events.on('board.changed', (payload) => {
      boardEvents.push(payload);
    });
    const stopTodos = stack.core.services.events.on('todos.changed', (payload) => {
      todoEvents.push(payload);
    });
    await board().moveCard(card.id, columnId, null, 'user');
    expect(boardEvents).toEqual([]);
    expect(todoEvents).toEqual([]);
    const doing = (await board().get(projectId, undefined, 'user')).columns[1]!.id;
    await board().moveCard(card.id, doing, null, 'user');
    expect(boardEvents).toEqual([{ projectId, cardId: card.id, columnId: doing }]);
    expect(todoEvents).toEqual([]);
    stopBoard();
    stopTodos();
  });

  it('publishes one board.changed after the write commits', async () => {
    const projectId = await freshProject('once');
    const db = rawMain(stack.core.services);
    const seeded = await board().get(projectId, ['Todo', 'Doing'], 'user');
    const columnId = seeded.columns[0]!.id;
    const otherId = seeded.columns[1]!.id;
    const card = await board().createCard(projectId, columnId, 'one', undefined, 'user');
    const second = await board().createCard(projectId, columnId, 'two', undefined, 'user');
    const boardEvents: BoardChangedPayload[] = [];
    const todoEvents: unknown[] = [];
    let inTransaction = false;
    let watchedTodo = card.id;
    let todoGone = false;
    let columnGone = false;
    const stopBoard = stack.core.services.events.on('board.changed', (payload) => {
      boardEvents.push(payload);
      inTransaction = db.inTransaction;
      todoGone = db.prepare('select id from todos where id = ?').get(watchedTodo) === undefined;
      columnGone =
        db.prepare('select id from board_columns where id = ?').get(columnId) === undefined;
    });
    const stopTodos = stack.core.services.events.on('todos.changed', (payload) => {
      todoEvents.push(payload);
    });

    await board().updateCard(card.id, 'one more', 'user');
    expect(boardEvents).toEqual([{ projectId, cardId: card.id, columnId }]);
    expect(todoEvents).toEqual([]);
    expect(inTransaction).toBe(false);
    expect(db.prepare('select notes from todos where id = ?').get(card.id)).toEqual({
      notes: 'one more',
    });

    boardEvents.length = 0;
    await board().deleteCard(card.id, 'user');
    expect(boardEvents).toEqual([{ projectId, cardId: card.id, columnId }]);
    expect(todoEvents).toEqual([]);
    expect(inTransaction).toBe(false);
    expect(todoGone).toBe(true);

    boardEvents.length = 0;
    watchedTodo = second.id;
    todoGone = false;
    await board().deleteColumn(columnId, true, 'user');
    expect(boardEvents).toEqual([{ projectId, columnId }]);
    expect(todoEvents).toEqual([]);
    expect(inTransaction).toBe(false);
    expect(todoGone).toBe(true);
    expect(columnGone).toBe(true);
    expect(db.prepare('select id from todos where id = ?').get(second.id)).toBeUndefined();

    const left = await board().createCard(projectId, otherId, 'left', undefined, 'user');
    const rightColumn = await board().createColumn(projectId, 'Extra', null, 'user');
    const right = await board().createCard(projectId, rightColumn.id, 'right', undefined, 'user');
    boardEvents.length = 0;
    await stack.core.services.board!.onProjectDeleting(projectId);
    expect(boardEvents).toEqual([{ projectId }]);
    expect(inTransaction).toBe(false);
    expect(db.prepare('select id from todos where id = ?').get(left.id)).toBeUndefined();
    expect(db.prepare('select id from todos where id = ?').get(right.id)).toBeUndefined();

    stopBoard();
    stopTodos();
  });

  it('drops board.changed when the surrounding transaction rolls back', async () => {
    const projectId = await freshProject('rollback');
    const db = rawMain(stack.core.services);
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    const card = await board().createCard(projectId, columnId, 'keep', undefined, 'user');
    const boardEvents: BoardChangedPayload[] = [];
    const stop = stack.core.services.events.on('board.changed', (payload) => {
      boardEvents.push(payload);
    });
    const todos = stack.core.services.todos!;
    await expect(
      todos.withTransaction(async () => {
        todos.deliverBoardChanged({ projectId, columnId });
        throw new Error('rollback');
      }),
    ).rejects.toThrow(/rollback/);
    expect(boardEvents).toEqual([]);
    expect(db.prepare('select id from todos where id = ?').get(card.id)).toEqual({ id: card.id });
    expect(db.inTransaction).toBe(false);

    const other = await board().createCard(projectId, columnId, 'other', undefined, 'user');
    boardEvents.length = 0;
    // Two card payloads of the same project inside one transaction collapse into one event.
    await todos.withTransaction(async () => {
      todos.deliverBoardChanged({ projectId, columnId });
      todos.deliverBoardChanged({ projectId, columnId });
    });
    expect(boardEvents).toEqual([{ projectId, columnId }]);
    await todos.purge(card.id, 'board');
    await todos.purge(other.id, 'board');
    expect(db.prepare('select id from todos where id = ?').get(card.id)).toBeUndefined();
    expect(db.prepare('select id from todos where id = ?').get(other.id)).toBeUndefined();
    stop();
  });

  it('accepts a 60-code-point title and rejects one SQLite length() would not store', async () => {
    const projectId = await freshProject('titles');
    const emoji = '😀';
    const column = await board().createColumn(projectId, emoji.repeat(60), null, 'user');
    expect(column.title).toBe(emoji.repeat(60));
    expect(
      await codeOf(async () => board().createColumn(projectId, emoji.repeat(61), null, 'user')),
    ).toBe('INVALID_INPUT');
    expect(
      await codeOf(async () => board().createColumn(projectId, 'a\u0000b', null, 'user')),
    ).toBe('INVALID_INPUT');
    expect(
      await codeOf(async () => board().updateColumn(column.id, `\u0000${'a'.repeat(10)}`, 'user')),
    ).toBe('INVALID_INPUT');
    const empty = await freshProject('titles-seed');
    expect(await codeOf(async () => board().get(empty, ['Todo', 'a\u0000b'], 'user'))).toBe(
      'INVALID_INPUT',
    );
    expect((await board().get(empty, undefined, 'user')).columns).toEqual([]);
  });

  it('sets a time before an assignee, then schedules once one is assigned', async () => {
    const projectId = await freshProject('time-first');
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    const card = await board().createCard(projectId, columnId, 'later', undefined, 'user');
    const when = '2099-06-01T09:00';

    const pending = (await board().schedule(card.id, when, 'user')).card;
    expect(pending.todo.assignee).toBeNull();
    expect(pending.todo.status).toBe('draft');
    expect(pending.todo.schedule).toMatchObject({ kind: 'once', runAt: Date.parse(when) });
    const pendingRow = () =>
      rawMain(stack.core.services)
        .prepare('select pending_when from todos where id = ?')
        .get(card.id);
    expect(pendingRow()).toEqual({ pending_when: when });

    const assigned = (await board().assign(card.id, members[0]!, 'user')).card;
    expect(assigned.todo.status).toBe('scheduled');
    expect(assigned.todo.schedule).toMatchObject({ kind: 'once', runAt: Date.parse(when) });
    expect(pendingRow()).toEqual({ pending_when: null });
    expect(
      rawMain(stack.core.services)
        .prepare('select count(*) as n from schedules where todo_id = ?')
        .get(card.id),
    ).toEqual({ n: 1 });
  });

  it('D153: a background task in the card conversation never counts as running / queued', async () => {
    // 经真实 start.ts 装配：board 的 `activeOf` 必须把 TaskView.background 透传过来，
    // 否则后台任务会重新出现在看板的 running / queued 计数里。
    const projectId = await freshProject('background-tasks');
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    const card = await board().createCard(projectId, columnId, '后台任务不计数', undefined, 'user');
    const domain = stack.core.services.domain!;
    const botId = members[0]!;
    const { conversation } = await domain.conversations.ensureCardConversation({
      projectId,
      todoId: card.id,
      botId,
      title: '后台任务不计数',
    });
    const startTask = async (background: boolean): Promise<string> => {
      const run = await domain.runs.create({
        botId,
        conversationId: conversation.id,
        loopType: 'task',
        triggerReason: null,
        triggerMessageIds: [],
        taskTitle: background ? '后台任务' : '前台任务',
        taskWrites: false,
        originRunId: 'run_turn_seed',
        background,
      });
      await domain.runs.update(run.id, { status: 'running' });
      return run.id;
    };
    const taskOf = async () =>
      (await board().get(projectId, undefined, 'user')).cards.find((entry) => entry.id === card.id)!
        .task;

    await startTask(true);
    expect(await taskOf()).toBeNull();

    // 前台任务照常计数，后台任务不叠加。
    await startTask(false);
    expect(await taskOf()).toEqual({
      running: 1,
      queued: 0,
      queueReason: null,
      awaitingInput: false,
    });
  });

  it('lifecycle.deleteConversation purges board todos, side rows, and columns', async () => {
    const projectId = await freshProject('delete-me');
    const columnId = (await board().get(projectId, ['Todo'], 'user')).columns[0]!.id;
    const card = await board().createCard(projectId, columnId, 'gone', undefined, 'user');
    await stack.core.services.domain!.lifecycle.deleteConversation(projectId);
    const db = rawMain(stack.core.services);
    expect(db.prepare('select id from todos where id = ?').get(card.id)).toBeUndefined();
    expect(
      db.prepare('select count(*) as n from board_cards where project_id = ?').get(projectId),
    ).toEqual({ n: 0 });
    expect(
      db.prepare('select count(*) as n from board_columns where project_id = ?').get(projectId),
    ).toEqual({ n: 0 });
  });
});
