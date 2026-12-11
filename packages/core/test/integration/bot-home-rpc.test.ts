import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createMemoryKeystore, type CoreHarness } from '@kepcup/core';
import { createTestCore, makeBot } from '@kepcup/testkit';
import type { BotHomeInfo } from '@kepcup/shared';
import { botHomePath, resolvePaths } from '../../src/infra/paths.js';
import { rawMain } from '../support/raw-db.js';

/**
 * D154 Phase 4A RPCs (docs/design/67-bot-home.md §5.2 / §9):
 *
 * - `bots.home.info` reads the bounded summary and never creates the folder;
 * - `bots.home.clear` requires `confirm: true`, is refused as BOT_HOME_BUSY
 *   while a home task runs, no-ops on an absent home and audits counts only;
 * - `bots.deletionPreview` reports the home occupancy and the folder dies
 *   with the bot.
 */

const cores: CoreHarness[] = [];
const homes: string[] = [];

beforeEach(async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'kepcup-bot-home-rpc-'));
  homes.push(home);
  const core = await createTestCore({
    home,
    keystore: createMemoryKeystore(),
    env: { KEPCUP_MOCK_LLM_URL: 'http://mock.invalid' },
  });
  cores.push(core);
});

afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

function core(): CoreHarness {
  return cores[cores.length - 1]!;
}

function domain() {
  return core().services.domain!;
}

function homeOf(botId: string): string {
  return botHomePath(resolvePaths(core().services.paths.home), botId);
}

/** Seeds the home (0700) with the given relative paths / contents. */
function writeHome(botId: string, files: Array<[string, string]>): string {
  const home = homeOf(botId);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const [relative, content] of files) {
    const full = path.join(home, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return home;
}

async function callInfo(botId: string): Promise<BotHomeInfo> {
  return (await core().rpc.call('bots.home.info', { id: botId })) as BotHomeInfo;
}

describe('bots.home.info (D154 §5.2)', () => {
  it('reports the empty home created with the bot; info never creates an absent one', async () => {
    const bot = await makeBot(core(), '小文件夹');
    const home = homeOf(bot.id);
    // D154 补充 3: creating the Bot ensures the home immediately (0700, empty).
    expect(existsSync(home)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(readdirSync(home)).toEqual([]);
    let info = await callInfo(bot.id);
    expect(info.path).toBe(home);
    expect(info.exists).toBe(true);
    expect(info.bytes).toBe(0);
    expect(info.files).toBe(0);
    expect(info.entries).toEqual([]);

    // `info` still never creates: an absent home (manual removal) stays absent.
    rmSync(home, { recursive: true, force: true });
    info = await callInfo(bot.id);
    expect(info.exists).toBe(false);
    expect(info.files).toBe(0);
    expect(info.entries).toEqual([]);
    expect(existsSync(home)).toBe(false);
  });

  it('reports path / bytes / files and top-level entries after files appear', async () => {
    const bot = await makeBot(core(), '小文件夹');
    const home = writeHome(bot.id, [
      ['notes.txt', 'hello'], // 5 bytes
      [path.join('sub', 'inner.txt'), 'abcd'], // 4 bytes
    ]);

    const info = await callInfo(bot.id);
    expect(info.path).toBe(home);
    expect(info.exists).toBe(true);
    expect(info.bytes).toBe(9);
    expect(info.files).toBe(2);
    expect(info.truncated).toBe(false);
    expect(info.entries.map((entry) => entry.name)).toEqual(['notes.txt', 'sub']);

    const notes = info.entries.find((entry) => entry.name === 'notes.txt')!;
    expect(notes.kind).toBe('file');
    expect(notes.bytes).toBe(5);
    expect(notes.modifiedAt).toBeGreaterThan(0);
    expect(info.entries.find((entry) => entry.name === 'sub')!.kind).toBe('dir');
  });

  it('returns NOT_FOUND for an unknown bot', async () => {
    await expect(callInfo('bot_missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('bots.home.clear (D154 §5.2)', () => {
  it('rejects a missing or false confirm at the zod boundary', async () => {
    const bot = await makeBot(core(), '小文件夹');
    await expect(core().rpc.call('bots.home.clear', { id: bot.id })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      core().rpc.call('bots.home.clear', { id: bot.id, confirm: false }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('returns NOT_FOUND for an unknown bot', async () => {
    await expect(
      core().rpc.call('bots.home.clear', { id: 'bot_missing', confirm: true }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('removes the files, recreates an empty 0700 home and audits counts only', async () => {
    const bot = await makeBot(core(), '小文件夹');
    const home = writeHome(bot.id, [
      ['notes.txt', 'hello'], // 5 bytes
      [path.join('sub', 'inner.txt'), 'abcd'], // 4 bytes
    ]);

    const cleared = (await core().rpc.call('bots.home.clear', {
      id: bot.id,
      confirm: true,
    })) as { ok: true; bytes: number; files: number };
    expect(cleared).toEqual({ ok: true, bytes: 9, files: 2 });

    expect(readdirSync(home)).toEqual([]);
    if (process.platform !== 'win32') {
      expect(statSync(home).mode & 0o777).toBe(0o700);
    }

    const refreshed = await callInfo(bot.id);
    expect(refreshed.exists).toBe(true);
    expect(refreshed.bytes).toBe(0);
    expect(refreshed.files).toBe(0);

    const rows = rawMain(core().services)
      .prepare("select bot_id, detail_json from audit_log where action = 'bot_home_cleared'")
      .all() as Array<{ bot_id: string; detail_json: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.bot_id).toBe(bot.id);
    expect(JSON.parse(rows[0]!.detail_json)).toEqual({ files: 2, bytes: 9 });
    // Counts only — no file names.
    expect(rows[0]!.detail_json).not.toContain('notes.txt');
  });

  it('is a no-op for an absent home and does not create it', async () => {
    const bot = await makeBot(core(), '小文件夹');
    const home = homeOf(bot.id);
    // Creating the bot ensures the home; remove it to exercise "absent".
    rmSync(home, { recursive: true, force: true });

    const cleared = (await core().rpc.call('bots.home.clear', {
      id: bot.id,
      confirm: true,
    })) as { ok: true; bytes: number; files: number };
    expect(cleared).toEqual({ ok: true, bytes: 0, files: 0 });
    expect(existsSync(home)).toBe(false);
  });

  it('refuses with BOT_HOME_BUSY while a non-terminal home task exists', async () => {
    const bot = await makeBot(core(), '小文件夹');
    const home = writeHome(bot.id, [['notes.txt', 'hello']]);
    const run = await domain().runs.create({
      botId: bot.id,
      conversationId: null,
      loopType: 'task',
      triggerReason: null,
      triggerMessageIds: [],
      taskTitle: '整理文件夹',
      taskWrites: true,
      taskCwd: home,
    });
    await domain().runs.update(run.id, { status: 'running' });

    await expect(
      core().rpc.call('bots.home.clear', { id: bot.id, confirm: true }),
    ).rejects.toMatchObject({ code: 'BOT_HOME_BUSY' });
    // Nothing was deleted: the check happens before the removal.
    expect(readdirSync(home)).toEqual(['notes.txt']);

    await domain().runs.update(run.id, { status: 'completed' });
    const cleared = (await core().rpc.call('bots.home.clear', {
      id: bot.id,
      confirm: true,
    })) as { ok: true; bytes: number; files: number };
    expect(cleared).toEqual({ ok: true, bytes: 5, files: 1 });
  });
});

describe('bots.deletionPreview home occupancy (D154 §9)', () => {
  it('reports homeBytes / homeFiles / homeTruncated and the home dies with the bot', async () => {
    const bot = await makeBot(core(), '小文件夹');
    const home = writeHome(bot.id, [
      ['notes.txt', 'hello'], // 5 bytes
      [path.join('sub', 'inner.txt'), 'abcd'], // 4 bytes
    ]);

    const preview = (await core().rpc.call('bots.deletionPreview', { id: bot.id })) as {
      homeBytes: number;
      homeFiles: number;
      homeTruncated: boolean;
    };
    expect(preview.homeBytes).toBe(9);
    expect(preview.homeFiles).toBe(2);
    expect(preview.homeTruncated).toBe(false);

    await core().rpc.call('bots.delete', { id: bot.id });
    expect(existsSync(home)).toBe(false);
    expect(existsSync(path.dirname(home))).toBe(false);
  });

  it('degrades an absent home to 0 / 0 / true', async () => {
    const bot = await makeBot(core(), '小文件夹');
    // Creating the bot ensures the home; remove it to exercise "absent".
    rmSync(homeOf(bot.id), { recursive: true, force: true });
    const preview = (await core().rpc.call('bots.deletionPreview', { id: bot.id })) as {
      homeBytes: number;
      homeFiles: number;
      homeTruncated: boolean;
    };
    expect(preview.homeBytes).toBe(0);
    expect(preview.homeFiles).toBe(0);
    expect(preview.homeTruncated).toBe(true);
    expect(existsSync(homeOf(bot.id))).toBe(false);
  });
});

describe('bots.home.* without the Bot Home service', () => {
  it('returns INTERNAL from info / clear when services.botHome is null', async () => {
    const bot = await makeBot(core(), '小文件夹');
    // The bindings close over `services` and read `services.botHome` per
    // call, so nulling it exercises the unavailable-service branch without a
    // second core harness.
    core().services.botHome = null;

    await expect(callInfo(bot.id)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(
      core().rpc.call('bots.home.clear', { id: bot.id, confirm: true }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });
});
