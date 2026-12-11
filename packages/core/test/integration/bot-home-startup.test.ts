import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createMemoryKeystore, type CoreHarness } from '@kepcup/core';
import { createTestCore, makeBot } from '@kepcup/testkit';
import type { BotHomeInfo } from '@kepcup/shared';
import { botHomePath, resolvePaths } from '../../src/infra/paths.js';

/**
 * D154 supplement (2026-12-11): startup backfill of Bot Homes
 * (docs/design/67-bot-home.md §4 / §12-1).
 *
 * A restart ensures a home for every active bot: the existing one keeps its
 * contents, the missing one is created (0700). Since D154 补充 3 a new Bot's
 * home is created at `bots.create`; this test simulates legacy Bots without a
 * home (the backfill path) by removing the directories before the restart.
 */

const SENTINEL = 'bot-home-startup-sentinel';

const cores: CoreHarness[] = [];
const homes: string[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function start(
  home: string,
  keystore: ReturnType<typeof createMemoryKeystore>,
): Promise<CoreHarness> {
  const core = await createTestCore({
    home,
    keystore,
    env: { KEPCUP_MOCK_LLM_URL: 'http://mock.invalid' },
  });
  cores.push(core);
  return core;
}

async function close(core: CoreHarness): Promise<void> {
  const index = cores.indexOf(core);
  if (index >= 0) cores.splice(index, 1);
  await core.close();
}

describe('Bot Home startup backfill (D154 §4)', () => {
  it('creates missing homes on restart and leaves an existing home untouched', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-bot-home-startup-'));
    homes.push(home);
    const keystore = createMemoryKeystore();

    const first = await start(home, keystore);
    const bot1 = await makeBot(first, '已有文件夹');
    const bot2 = await makeBot(first, '缺文件夹');
    await close(first);

    const paths = resolvePaths(home);
    const bot1Home = botHomePath(paths, bot1.id);
    const bot2Home = botHomePath(paths, bot2.id);
    // D154 补充 3 creates the home at bot creation; remove both to model
    // pre-existing (legacy) Bots that never had one.
    rmSync(bot1Home, { recursive: true, force: true });
    rmSync(bot2Home, { recursive: true, force: true });
    expect(existsSync(bot1Home)).toBe(false);
    expect(existsSync(bot2Home)).toBe(false);

    // Seed bot1's home by hand: only the backfill may create bot2's.
    mkdirSync(bot1Home, { recursive: true, mode: 0o700 });
    const sentinel = path.join(bot1Home, 'sentinel.txt');
    writeFileSync(sentinel, SENTINEL);
    const sentinelMtime = statSync(sentinel).mtimeMs;

    const second = await start(home, keystore);

    // bot1: same file, same content, same mtime.
    expect(readFileSync(sentinel, 'utf8')).toBe(SENTINEL);
    expect(statSync(sentinel).mtimeMs).toBe(sentinelMtime);

    // bot2: created by the startup backfill with 0700, empty (no migration).
    expect(statSync(bot2Home).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(bot2Home).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(bot2Home)).toEqual([]);

    const info1 = (await second.rpc.call('bots.home.info', { id: bot1.id })) as BotHomeInfo;
    const info2 = (await second.rpc.call('bots.home.info', { id: bot2.id })) as BotHomeInfo;
    expect(info1.exists).toBe(true);
    expect(info1.entries.map((entry) => entry.name)).toContain('sentinel.txt');
    expect(info2.exists).toBe(true);
  });

  it('does not create a home for a deleted placeholder bot', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-bot-home-startup-deleted-'));
    homes.push(home);
    const keystore = createMemoryKeystore();

    const first = await start(home, keystore);
    const bot = await makeBot(first, '已删除的 Bot');
    // Tombstone the row directly: `markDeleted` keeps it as a placeholder and
    // does not touch `bots/{id}` (the delete cascade that removes the
    // directory lives in lifecycle and is covered elsewhere). `listActive`
    // excludes it, so the restart backfill must not create a home for it.
    await first.services.domain!.bots.markDeleted(bot.id);
    // Model a legacy tombstone without a home (creation normally ensures one).
    rmSync(botHomePath(resolvePaths(home), bot.id), { recursive: true, force: true });
    await close(first);

    const botHome = botHomePath(resolvePaths(home), bot.id);
    expect(existsSync(botHome)).toBe(false);

    const second = await start(home, keystore);
    expect(existsSync(botHome)).toBe(false);
    const info = (await second.rpc.call('bots.home.info', { id: bot.id })) as BotHomeInfo;
    expect(info.exists).toBe(false);
    expect(existsSync(botHome)).toBe(false);
  });
});
