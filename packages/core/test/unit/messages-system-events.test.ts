import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { Message } from '@kepcup/shared';
import { createSqliteDatabase } from '../../src/data/index.js';
import type { Database } from '../../src/data/types.js';
import { MessagesService } from '../../src/domain/messages.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import type { Clock } from '../../src/infra/clock.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { insertProjectConversation } from '../support/projects.js';

/**
 * `countSystemEvents` / `systemEventSeq` bridge the setup-question cap and the
 * directory gate (19/D59). SQLite keeps the historical content-JSON substring
 * match; PostgreSQL must read the `event` member instead, because `jsonb_set`
 * rewrites `content_json` with spaces after `:` and a substring needle would
 * miss every card written back by the schedule / settings / question flows.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'messages-system-events-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const SETUP_QUESTION = 'bot_setup_question';
const SETUP_PATH_QUESTION = 'bot_setup_path_question';

interface Rig {
  db: SqliteDatabase;
  messages: MessagesService;
  conversationId: string;
}

let rigCount = 0;

function makeRig(): Rig {
  const home = path.join(dir, `home-${rigCount++}`);
  mkdirSync(home, { recursive: true });
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  let tick = 0;
  const clock: Clock = { now: () => 1_000_000 + tick++ };
  const conversationId = `conv_${rigCount}`;
  db.prepare(
    "insert or ignore into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_lead', 'lead', '{}', 'active', 0, 0)",
  ).run();
  insertProjectConversation(db, { id: conversationId, leadBotId: 'bot_lead' });
  return { db, messages: new MessagesService(createSqliteDatabase(db), clock), conversationId };
}

async function appendSystemEvent(rig: Rig, event: string, text: string): Promise<Message> {
  return await rig.messages.append({
    conversationId: rig.conversationId,
    senderType: 'system',
    kind: 'system_event',
    event,
    text,
  });
}

describe('MessagesService system-event counting (SQLite)', () => {
  it('counts only the given event and reports its first / last seq', async () => {
    const rig = makeRig();
    try {
      const first = await appendSystemEvent(rig, SETUP_QUESTION, '第一个问题');
      await rig.messages.append({
        conversationId: rig.conversationId,
        senderType: 'user',
        kind: 'text',
        text: '回答',
      });
      const pathQuestion = await appendSystemEvent(rig, SETUP_PATH_QUESTION, '选择目录');
      const last = await appendSystemEvent(rig, SETUP_QUESTION, '第二个问题');

      expect(await rig.messages.countSystemEvents(rig.conversationId, SETUP_QUESTION)).toBe(2);
      expect(await rig.messages.countSystemEvents(rig.conversationId, SETUP_PATH_QUESTION)).toBe(1);
      expect(await rig.messages.countSystemEvents(rig.conversationId, 'no_such_event')).toBe(0);

      expect(await rig.messages.systemEventSeq(rig.conversationId, SETUP_QUESTION, 'first')).toBe(
        first.seq,
      );
      expect(await rig.messages.systemEventSeq(rig.conversationId, SETUP_QUESTION, 'last')).toBe(
        last.seq,
      );
      expect(
        await rig.messages.systemEventSeq(rig.conversationId, SETUP_PATH_QUESTION, 'first'),
      ).toBe(pathQuestion.seq);
      expect(await rig.messages.systemEventSeq(rig.conversationId, 'no_such_event', 'last')).toBe(
        null,
      );
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('still counts a card after a JSON write-back (SQLite keeps minified JSON)', async () => {
    const rig = makeRig();
    try {
      const first = await appendSystemEvent(rig, SETUP_QUESTION, '问题');
      // The same write shape the question flows use (`setSystemEventAnswer`).
      rig.db
        .prepare(
          "update messages set content_json = json_set(content_json, '$.answer', ?) where id = ?",
        )
        .run('答', first.id);

      expect(await rig.messages.countSystemEvents(rig.conversationId, SETUP_QUESTION)).toBe(1);
      expect(await rig.messages.systemEventSeq(rig.conversationId, SETUP_QUESTION, 'first')).toBe(
        first.seq,
      );
    } finally {
      closeDatabase(rig.db);
    }
  });
});

describe('MessagesService system-event counting (dialect SQL)', () => {
  interface Recorded {
    sql: string;
    params: unknown[];
  }

  function recorder(dialect: 'sqlite' | 'postgres'): {
    db: Database;
    calls: Recorded[];
  } {
    const calls: Recorded[] = [];
    const db = {
      dialect,
      prepare: (sql: string) => ({
        get: async (...params: unknown[]) => {
          calls.push({ sql, params });
          return { n: 2, seq: 7 };
        },
        all: async () => [],
        run: async () => ({ changes: 0, lastInsertRowid: 0 }),
      }),
    } as unknown as Database;
    return { db, calls };
  }

  it('reads the event member on PostgreSQL instead of substring-matching the document', async () => {
    const { db, calls } = recorder('postgres');
    const messages = new MessagesService(db, { now: () => 1 });

    expect(await messages.countSystemEvents('conv_1', SETUP_QUESTION)).toBe(2);
    expect(await messages.systemEventSeq('conv_1', SETUP_QUESTION, 'last')).toBe(7);

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.sql).toContain("content_json::jsonb #>> '{event}' = ?");
      // `jsonb_set` normalizes `content_json` (`"event": "x"`), so a substring
      // needle would stop matching a card updated by any JSON write-back.
      expect(call.sql).not.toContain('strpos');
      expect(call.params).toEqual(['conv_1', SETUP_QUESTION]);
    }
  });

  it('keeps the historical SQLite substring match and its JSON-shaped needle', async () => {
    const { db, calls } = recorder('sqlite');
    const messages = new MessagesService(db, { now: () => 1 });

    expect(await messages.countSystemEvents('conv_1', SETUP_QUESTION)).toBe(2);
    expect(await messages.systemEventSeq('conv_1', SETUP_QUESTION, 'first')).toBe(7);

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.sql).toContain('instr(content_json, ?) > 0');
      expect(call.params).toEqual(['conv_1', `"event":"${SETUP_QUESTION}"`]);
    }
  });
});
