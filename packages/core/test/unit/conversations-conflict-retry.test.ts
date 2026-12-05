import { describe, expect, it } from 'vitest';
import type { Database } from '../../src/data/types.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import type { Clock } from '../../src/infra/clock.js';

/**
 * The `conversations_one_open_per_card` retry is dialect-aware: PostgreSQL
 * reports SQLSTATE 23505 (the index name lives only in the message), SQLite
 * reports `UNIQUE constraint failed`. Both must re-run the ensure once; any
 * other error must surface immediately instead of being retried.
 */

const clock: Clock = { now: () => 1_000 };

const input = { projectId: 'proj_1', todoId: 'todo_1', botId: 'bot_1', title: 'Card' };

function serviceThrowing(
  dialect: 'sqlite' | 'postgres',
  error: unknown,
): {
  service: ConversationsService;
  calls: () => number;
} {
  let calls = 0;
  const db = {
    dialect,
    transaction: async () => {
      calls += 1;
      throw error;
    },
  } as unknown as Database;
  return { service: new ConversationsService(db, clock), calls: () => calls };
}

describe('ConversationsService.ensureCardConversation conflict retry', () => {
  it('retries once on a PostgreSQL unique violation', async () => {
    const error = Object.assign(
      new Error('duplicate key value violates unique constraint "conversations_one_open_per_card"'),
      { code: '23505' },
    );
    const { service, calls } = serviceThrowing('postgres', error);
    await expect(service.ensureCardConversation(input)).rejects.toBe(error);
    expect(calls()).toBe(2);
  });

  it('retries once on a SQLite UNIQUE constraint failure', async () => {
    const error = Object.assign(new Error('UNIQUE constraint failed: conversations.card_todo_id'), {
      code: 'SQLITE_CONSTRAINT_UNIQUE',
    });
    const { service, calls } = serviceThrowing('sqlite', error);
    await expect(service.ensureCardConversation(input)).rejects.toBe(error);
    expect(calls()).toBe(2);
  });

  it('does not retry an unrelated error', async () => {
    const error = new Error('database is locked');
    const { service, calls } = serviceThrowing('sqlite', error);
    await expect(service.ensureCardConversation(input)).rejects.toBe(error);
    expect(calls()).toBe(1);
  });
});
