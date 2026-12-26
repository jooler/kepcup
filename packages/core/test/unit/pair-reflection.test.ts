import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { systemClock } from '../../src/infra/clock.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { JobsService } from '../../src/domain/jobs.js';
import { MemoryService, PAIR_REFLECTION_DAILY_MAX } from '../../src/memory/service.js';
import type { CoreLogger } from '../../src/infra/logger.js';

const dir = mkdtempSync(path.join(tmpdir(), 'pair-reflection-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeService() {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const mainDb = createSqliteDatabase(db);
  const jobs = new JobsService(mainDb, systemClock);
  const logger = { debug() {}, info() {}, warn() {}, error() {} } as CoreLogger;
  const memory = new MemoryService({
    paths: resolvePaths(dir),
    provider: {} as never,
    mainDb,
    runsDb: {} as never,
    clock: systemClock,
    logger,
    settings: {} as never,
    secrets: {} as never,
    bots: {} as never,
    conversations: {} as never,
    messages: {} as never,
    jobs,
    runs: {} as never,
    timeZone: 'UTC',
    reflectionDebounceMs: 0,
  } as never);
  return { mainDb, jobs, memory };
}

async function jobRows(mainDb: ReturnType<typeof createSqliteDatabase>) {
  return (await mainDb
    .prepare(
      'select type, bot_id, conversation_id, dedupe_key, payload_json from jobs order by created_at',
    )
    .all()) as Array<{
    type: string;
    bot_id: string | null;
    conversation_id: string | null;
    dedupe_key: string | null;
    payload_json: string;
  }>;
}

describe('D157: symmetric pair reflection registration', () => {
  it('uses pair_reflect dedupe key + marker, dedupes same run, and caps per conversation per day', async () => {
    const { mainDb, memory } = makeService();
    await memory.registerReflection({
      runId: 'run_1',
      botId: 'bot_peer',
      conversationId: 'conv_pair',
      triggerMessageIds: ['msg_1'],
      batchId: 'batch_1',
      kind: 'turn',
      pairReflection: true,
    });
    let rows = await jobRows(mainDb);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe('reflection');
    expect(rows[0]!.dedupe_key).toBe('pair_reflect:bot_peer:run_1');
    expect(rows[0]!.payload_json).toContain('"pairReflection":true');

    // Same source run again → deduped (no second row).
    await memory.registerReflection({
      runId: 'run_1',
      botId: 'bot_peer',
      conversationId: 'conv_pair',
      triggerMessageIds: ['msg_1'],
      batchId: 'batch_1',
      kind: 'turn',
      pairReflection: true,
    });
    expect(await jobRows(mainDb)).toHaveLength(1);

    // Fill up to the daily cap: beyond it nothing new is enqueued.
    for (let index = 2; index <= PAIR_REFLECTION_DAILY_MAX + 5; index += 1) {
      await memory.registerReflection({
        runId: `run_${index}`,
        botId: 'bot_peer',
        conversationId: 'conv_pair',
        triggerMessageIds: [`msg_${index}`],
        batchId: `batch_${index}`,
        kind: 'turn',
        pairReflection: true,
      });
    }
    expect(await jobRows(mainDb)).toHaveLength(PAIR_REFLECTION_DAILY_MAX);

    // Normal executor reflections are not affected by the pair cap or key.
    await memory.registerReflection({
      runId: 'run_normal',
      botId: 'bot_exec',
      conversationId: 'conv_pair',
      triggerMessageIds: ['msg_n'],
      batchId: 'batch_n',
      kind: 'turn',
    });
    rows = await jobRows(mainDb);
    expect(rows).toHaveLength(PAIR_REFLECTION_DAILY_MAX + 1);
    expect(rows.at(-1)!.dedupe_key).toBe('run:run_normal');
    expect(rows.at(-1)!.payload_json).not.toContain('pairReflection');
  });
});
