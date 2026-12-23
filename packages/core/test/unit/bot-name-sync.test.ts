import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { BOT_SETUP_PLACEHOLDER_NAME, BotsService } from '../../src/domain/bots.js';
import type { Clock } from '../../src/infra/clock.js';

/**
 * Bot 展示名（bots.name）与 profile.identity.name 单一事实来源：
 * 访谈写入即同步；历史不一致行读侧以 profile 为准且启动可回写修复。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'bot-name-sync-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const clock: Clock = { now: () => 1_000 };

function openMainDb(): SqliteDatabase {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 11), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  return db;
}

function makeRig(): { db: SqliteDatabase; bots: BotsService } {
  const db = openMainDb();
  return { db, bots: new BotsService(createSqliteDatabase(db), clock) };
}

describe('Bot 名称同步', () => {
  it('访谈中 save_profile 写入非空名字时同步 bots.name', async () => {
    const { db, bots } = makeRig();
    const bot = await bots.create({ identity: { name: '', bio: '' } }, { interview: true });
    expect(bot.name).toBe(BOT_SETUP_PLACEHOLDER_NAME);

    const updated = await bots.updateDuringSetup(bot.id, {
      ...bot.profile,
      identity: { ...bot.profile.identity, name: ' 先知 ' },
    });
    expect(updated.name).toBe('先知');
    expect(updated.profile.identity.name).toBe(' 先知 ');
    const row = db.prepare('select name from bots where id = ?').get(bot.id) as { name: string };
    expect(row.name).toBe('先知');
    closeDatabase(db);
  });

  it('访谈中写入空白名字时保持原展示名', async () => {
    const { db, bots } = makeRig();
    const bot = await bots.create({ identity: { name: '', bio: '' } }, { interview: true });
    const updated = await bots.updateDuringSetup(bot.id, {
      ...bot.profile,
      identity: { ...bot.profile.identity, name: '   ' },
    });
    expect(updated.name).toBe(BOT_SETUP_PLACEHOLDER_NAME);
    const row = db.prepare('select name from bots where id = ?').get(bot.id) as { name: string };
    expect(row.name).toBe(BOT_SETUP_PLACEHOLDER_NAME);
    closeDatabase(db);
  });

  it('历史不一致行：读侧以 profile 为准，repairNameMismatches 回写 bots.name', async () => {
    const { db, bots } = makeRig();
    const bot = await bots.create({ identity: { name: '', bio: '' } }, { interview: true });
    const raw = db.prepare('select profile_json from bots where id = ?').get(bot.id) as {
      profile_json: string;
    };
    const profile = JSON.parse(raw.profile_json) as { identity: { name: string } };
    profile.identity.name = '先知';
    // 模拟旧数据：只有 profile 写了名字，bots.name 仍是占位。
    db.prepare('update bots set profile_json = ? where id = ?').run(
      JSON.stringify(profile),
      bot.id,
    );

    const before = await bots.get(bot.id);
    expect(before?.name).toBe('先知');
    const rawBefore = db.prepare('select name from bots where id = ?').get(bot.id) as {
      name: string;
    };
    expect(rawBefore.name).toBe(BOT_SETUP_PLACEHOLDER_NAME);

    expect(await bots.repairNameMismatches()).toEqual([bot.id]);
    const rawAfter = db.prepare('select name from bots where id = ?').get(bot.id) as {
      name: string;
    };
    expect(rawAfter.name).toBe('先知');
    expect(await bots.repairNameMismatches()).toEqual([]);
    closeDatabase(db);
  });
});
