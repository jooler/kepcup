import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Run } from '@kepcup/shared';
import { botHomePath, resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { BOT_HOME_MODE, BotHomeService } from '../../src/domain/bot-home.js';
import type { RunIdentity } from '../../src/agent/types.js';

const botId = 'bot_home_1';
const otherBotId = 'bot_home_2';

let base: string;
let paths: AppPaths;
let service: BotHomeService;
let audits: Array<{ identity: RunIdentity; action: string; detail: Record<string, unknown> }>;
let activeRuns: Run[];
/** Per-call results for the race test; null = always return `activeRuns`. */
let queuedResults: Run[][] | null;
let clockValue: number;
let clockStep: number;

function makeService(): BotHomeService {
  return new BotHomeService({
    paths,
    runs: {
      listActiveByBot: async () => {
        const next = queuedResults?.shift();
        return next ?? activeRuns;
      },
    },
    audit: {
      record: async (identity, action, detail) => {
        audits.push({ identity, action, detail });
        return {} as never;
      },
    },
    clock: {
      now: () => {
        const value = clockValue;
        clockValue += clockStep;
        return value;
      },
    },
  });
}

/** A run row as far as `listActiveByBot` / `clear` look at it. */
function homeRun(taskCwd: string | null, overrides: Partial<Run> = {}): Run {
  return {
    loopType: 'task',
    status: 'running',
    taskCwd,
    ...overrides,
  } as unknown as Run;
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'kepcup-bothome-'));
  paths = resolvePaths(path.join(base, 'data'));
  mkdirSync(paths.home, { recursive: true });
  audits = [];
  activeRuns = [];
  queuedResults = null;
  clockValue = 0;
  clockStep = 0;
  service = makeService();
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const home = (id = botId) => botHomePath(paths, id);
const botDir = (id = botId) => path.dirname(home(id));

describe('BotHomeService.assertPath (D154 §4 path guard)', () => {
  it('reports an absent home without creating it', () => {
    expect(service.assertPath(botId)).toEqual({ exists: false });
    expect(existsSync(home())).toBe(false);
    expect(existsSync(botDir())).toBe(false);
  });

  it('accepts an ensured home', () => {
    mkdirSync(home(), { recursive: true });
    expect(service.assertPath(botId)).toEqual({ exists: true });
  });

  it('rejects a home symlinked to the wiki directory', () => {
    mkdirSync(path.join(paths.home, 'bots', botId, 'wiki'), { recursive: true });
    symlinkSync(path.join(paths.home, 'bots', botId, 'wiki'), home());
    expect(() => service.assertPath(botId)).toThrow(/BOT_HOME_INVALID|路径不安全/);
  });

  it("rejects a home symlinked to another bot's home", () => {
    mkdirSync(home(otherBotId), { recursive: true });
    mkdirSync(botDir(), { recursive: true });
    symlinkSync(home(otherBotId), home());
    expect(() => service.assertPath(botId)).toThrow(/路径不安全/);
  });

  it('rejects a home symlinked outside the data directory', () => {
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(botDir(), { recursive: true });
    symlinkSync(outside, home());
    expect(() => service.assertPath(botId)).toThrow(/路径不安全/);
  });

  it('rejects a symlinked parent directory (realpath mismatch)', () => {
    const elsewhere = path.join(base, 'elsewhere');
    mkdirSync(path.join(elsewhere, 'home'), { recursive: true });
    mkdirSync(path.join(paths.home, 'bots'), { recursive: true });
    symlinkSync(elsewhere, botDir());
    expect(() => service.assertPath(botId)).toThrow(/路径不安全/);
  });

  it('rejects a home that is a regular file', () => {
    mkdirSync(botDir(), { recursive: true });
    writeFileSync(home(), 'not a directory');
    expect(() => service.assertPath(botId)).toThrow(/路径不安全/);
  });
});

describe('BotHomeService.ensure (D154 §4 lazy creation)', () => {
  it('creates the home with 0700 and is idempotent', () => {
    expect(service.ensure(botId)).toBe(home());
    expect(statSync(home()).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(home()).mode & 0o777).toBe(BOT_HOME_MODE);
    }
    // Idempotent: writing a file then ensuring again keeps it.
    writeFileSync(path.join(home(), 'keep.txt'), 'keep');
    expect(service.ensure(botId)).toBe(home());
    expect(existsSync(path.join(home(), 'keep.txt'))).toBe(true);
  });

  it('leaves the permissions of an existing home alone', () => {
    mkdirSync(home(), { recursive: true });
    chmodSync(home(), 0o755);
    service.ensure(botId);
    if (process.platform !== 'win32') {
      expect(statSync(home()).mode & 0o777).toBe(0o755);
    }
  });

  it('does not follow a symlinked home (refuses instead of writing into the target)', () => {
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(botDir(), { recursive: true });
    symlinkSync(outside, home());
    expect(() => service.ensure(botId)).toThrow(/路径不安全/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a symlinked bots/ parent before creating anything (ensure + backfill)', () => {
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(paths.home, 'bots'));

    expect(() => service.ensure(botId)).toThrow(/路径不安全/);
    const backfill = service.backfill([botId]);
    expect(backfill).toEqual({
      created: 0,
      existing: 0,
      failed: [expect.objectContaining({ botId, code: 'BOT_HOME_INVALID' })],
    });
    // The create never ran through the link.
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(path.join(outside, botId))).toBe(false);
  });

  it('refuses a symlinked bots/{id}/ parent before creating anything (ensure + backfill)', () => {
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(path.join(paths.home, 'bots'), { recursive: true });
    symlinkSync(outside, botDir());

    expect(() => service.ensure(botId)).toThrow(/路径不安全/);
    const backfill = service.backfill([botId]);
    expect(backfill).toEqual({
      created: 0,
      existing: 0,
      failed: [expect.objectContaining({ botId, code: 'BOT_HOME_INVALID' })],
    });
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(path.join(outside, 'home'))).toBe(false);
  });

  it('refuses a regular file as the bot directory before creating anything', () => {
    mkdirSync(path.join(paths.home, 'bots'), { recursive: true });
    writeFileSync(botDir(), 'not a directory');

    expect(() => service.ensure(botId)).toThrow(/路径不安全/);
    const backfill = service.backfill([botId]);
    expect(backfill).toEqual({
      created: 0,
      existing: 0,
      failed: [expect.objectContaining({ botId, code: 'BOT_HOME_INVALID' })],
    });
    expect(readFileSync(botDir(), 'utf8')).toBe('not a directory');
  });

  it('creates only the bots/{id}/home tree', () => {
    service.ensure(botId);
    expect(readdirSync(path.join(paths.home, 'bots'))).toEqual([botId]);
    expect(readdirSync(botDir())).toEqual(['home']);
  });
});

describe('BotHomeService.backfill (D154 启动补齐)', () => {
  it('creates a missing home with 0700, counts it and writes no audit', () => {
    const result = service.backfill([botId]);
    expect(result).toEqual({ created: 1, existing: 0, failed: [] });
    expect(statSync(home()).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(home()).mode & 0o777).toBe(BOT_HOME_MODE);
    }
    expect(audits).toEqual([]);
  });

  it('leaves an existing home, its contents and its permissions alone', () => {
    mkdirSync(path.join(home(), 'sub'), { recursive: true });
    writeFileSync(path.join(home(), 'keep.txt'), 'keep');
    writeFileSync(path.join(home(), 'sub', 'inner.txt'), 'inner');
    chmodSync(home(), 0o755);

    const result = service.backfill([botId]);

    expect(result).toEqual({ created: 0, existing: 1, failed: [] });
    if (process.platform !== 'win32') {
      expect(statSync(home()).mode & 0o777).toBe(0o755);
    }
    expect(readFileSync(path.join(home(), 'keep.txt'), 'utf8')).toBe('keep');
    expect(readFileSync(path.join(home(), 'sub', 'inner.txt'), 'utf8')).toBe('inner');
  });

  it('reports a symlinked home as failed and never follows it', () => {
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'precious.txt'), 'precious');
    mkdirSync(botDir(), { recursive: true });
    symlinkSync(outside, home());

    const result = service.backfill([botId]);

    expect(result.created).toBe(0);
    expect(result.existing).toBe(0);
    expect(result.failed).toEqual([expect.objectContaining({ botId, code: 'BOT_HOME_INVALID' })]);
    expect(lstatSync(home()).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual(['precious.txt']);
  });

  it('reports a regular file at the home path as failed and keeps the file', () => {
    mkdirSync(botDir(), { recursive: true });
    writeFileSync(home(), 'not a directory');

    const result = service.backfill([botId]);

    expect(result.failed).toEqual([expect.objectContaining({ botId, code: 'BOT_HOME_INVALID' })]);
    expect(readFileSync(home(), 'utf8')).toBe('not a directory');
  });

  it('is idempotent across runs and isolates per-bot failures', () => {
    mkdirSync(botDir(otherBotId), { recursive: true });
    writeFileSync(home(otherBotId), 'broken');

    const first = service.backfill([botId, otherBotId]);
    expect(first.created).toBe(1);
    expect(first.existing).toBe(0);
    expect(first.failed.map((failure) => failure.botId)).toEqual([otherBotId]);

    expect(service.backfill([botId, otherBotId])).toMatchObject({
      created: 0,
      existing: 1,
      failed: [expect.objectContaining({ botId: otherBotId })],
    });
  });

  it('is a no-op for an empty list', () => {
    expect(service.backfill([])).toEqual({ created: 0, existing: 0, failed: [] });
    expect(existsSync(path.join(paths.home, 'bots'))).toBe(false);
  });
});

describe('BotHomeService.info (D154 §8.1 summary)', () => {
  it('returns an empty summary for an absent home without creating it', () => {
    const info = service.info(botId);
    expect(info).toMatchObject({
      path: home(),
      exists: false,
      bytes: 0,
      files: 0,
      truncated: false,
      entries: [],
      updatedAt: 0,
    });
    expect(existsSync(home())).toBe(false);
  });

  it('counts regular files recursively and never follows symbolic links', () => {
    mkdirSync(path.join(home(), 'sub'), { recursive: true });
    writeFileSync(path.join(home(), 'a.txt'), 'abc');
    writeFileSync(path.join(home(), 'sub', 'b.bin'), 'hello');
    mkdirSync(path.join(home(), 'empty'));
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'big.bin'), 'x'.repeat(1024));
    symlinkSync(outside, path.join(home(), 'link'));

    const info = service.info(botId);
    expect(info.exists).toBe(true);
    expect(info.files).toBe(2);
    expect(info.bytes).toBe(8);
    const byName = new Map(info.entries.map((entry) => [entry.name, entry]));
    expect([...byName.keys()].sort()).toEqual(['a.txt', 'empty', 'link', 'sub']);
    expect(byName.get('a.txt')?.kind).toBe('file');
    expect(byName.get('empty')?.kind).toBe('dir');
    expect(byName.get('sub')?.kind).toBe('dir');
    expect(byName.get('link')?.kind).toBe('link');
    expect(byName.get('link')?.bytes).toBe(Buffer.byteLength(outside));
    expect(info.updatedAt).toBe(Math.round(lstatSync(home()).mtimeMs));
  });

  it('still lists sensitive names (the gateway enforces the protect rules, not info)', () => {
    mkdirSync(home(), { recursive: true });
    writeFileSync(path.join(home(), '.env'), 'SECRET=1');
    writeFileSync(path.join(home(), 'id_rsa'), 'key');
    const info = service.info(botId);
    expect(info.entries.map((entry) => entry.name)).toEqual(['.env', 'id_rsa']);
    expect(info.files).toBe(2);
  });

  it('sorts top-level entries by name with plain string comparison', () => {
    mkdirSync(home(), { recursive: true });
    for (const name of ['B', 'a', 'C']) writeFileSync(path.join(home(), name), name);
    expect(service.info(botId).entries.map((entry) => entry.name)).toEqual(['B', 'C', 'a']);
  });

  it('caps the top-level entry list and flags truncation', () => {
    mkdirSync(home(), { recursive: true });
    for (let index = 0; index < 101; index += 1) {
      writeFileSync(path.join(home(), `f${String(index).padStart(3, '0')}`), 'x');
    }
    const info = service.info(botId);
    expect(info.entries).toHaveLength(100);
    expect(info.files).toBe(101);
    expect(info.truncated).toBe(true);
  });

  it('rejects an info scan when the home itself is a symlink', () => {
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    mkdirSync(botDir(), { recursive: true });
    symlinkSync(wiki, home());
    expect(() => service.info(botId)).toThrow(/路径不安全/);
  });

  it('stops at the scan deadline and flags truncation', () => {
    mkdirSync(path.join(home(), 'deep'), { recursive: true });
    for (let index = 0; index < 20; index += 1) {
      writeFileSync(path.join(home(), 'deep', `f${index}`), 'x');
    }
    // Every clock read advances 1s: the 2s deadline is crossed mid-scan.
    clockStep = 1000;
    const info = service.info(botId);
    expect(info.truncated).toBe(true);
    expect(info.files).toBeLessThan(20);
  });
});

describe('BotHomeService.clear (D154 §5.2)', () => {
  it('is a no-op for an absent home and still audits the user action', async () => {
    await expect(service.clear(botId)).resolves.toEqual({ ok: true, bytes: 0, files: 0 });
    expect(existsSync(home())).toBe(false);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.action).toBe('bot_home_cleared');
    expect(audits[0]!.identity).toEqual({
      runId: '',
      botId,
      conversationId: null,
      loopType: 'host',
    });
    expect(audits[0]!.detail).toEqual({ files: 0, bytes: 0 });
  });

  it('refuses while a non-terminal home task runs', async () => {
    service.ensure(botId);
    writeFileSync(path.join(home(), 'keep.txt'), 'keep');
    activeRuns = [homeRun(path.join(home(), 'sub'))];
    await expect(service.clear(botId)).rejects.toMatchObject({ code: 'BOT_HOME_BUSY' });
    expect(existsSync(path.join(home(), 'keep.txt'))).toBe(true);
    expect(audits).toHaveLength(0);
  });

  it('ignores tasks whose cwd is not the home', async () => {
    service.ensure(botId);
    writeFileSync(path.join(home(), 'old.txt'), 'old');
    activeRuns = [homeRun(path.join(base, 'a-workdir')), homeRun(null)];
    await expect(service.clear(botId)).resolves.toEqual({ ok: true, bytes: 3, files: 1 });
    expect(readdirSync(home())).toEqual([]);
  });

  it('retains workflows/ (D74 工作流定义) while clearing everything else', async () => {
    service.ensure(botId);
    mkdirSync(path.join(home(), 'workflows', 'demo'), { recursive: true });
    writeFileSync(path.join(home(), 'workflows', 'demo', 'workflow.md'), 'steps: []');
    writeFileSync(path.join(home(), 'old.txt'), 'old');
    const result = await service.clear(botId);
    expect(result.ok).toBe(true);
    expect(readdirSync(home())).toEqual(['workflows']);
    expect(existsSync(path.join(home(), 'workflows', 'demo', 'workflow.md'))).toBe(true);
    expect(existsSync(path.join(home(), 'old.txt'))).toBe(false);
  });

  it('deletes the contents, recreates a 0700 home and audits counts only', async () => {
    service.ensure(botId);
    mkdirSync(path.join(home(), 'sub'), { recursive: true });
    writeFileSync(path.join(home(), 'a.txt'), 'abc');
    writeFileSync(path.join(home(), 'sub', 'b.txt'), '12345');
    const result = await service.clear(botId);
    expect(result).toEqual({ ok: true, bytes: 8, files: 2 });
    expect(statSync(home()).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(home()).mode & 0o777).toBe(BOT_HOME_MODE);
    }
    expect(readdirSync(home())).toEqual([]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.detail).toEqual({ files: 2, bytes: 8 });
    expect(Object.keys(audits[0]!.detail).sort()).toEqual(['bytes', 'files']);
  });

  it('does not follow a symbolic link inside the home', async () => {
    service.ensure(botId);
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'precious.txt'), 'precious');
    symlinkSync(outside, path.join(home(), 'link'));
    await service.clear(botId);
    expect(readdirSync(home())).toEqual([]);
    expect(existsSync(path.join(outside, 'precious.txt'))).toBe(true);
  });

  it('refuses and keeps the target when the home itself is a symlink', async () => {
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    writeFileSync(path.join(wiki, 'keep.txt'), 'keep');
    mkdirSync(botDir(), { recursive: true });
    symlinkSync(wiki, home());
    await expect(service.clear(botId)).rejects.toMatchObject({ code: 'BOT_HOME_INVALID' });
    // The link target was never followed or deleted.
    expect(readdirSync(wiki)).toEqual(['keep.txt']);
    expect(audits).toHaveLength(0);
  });

  it('re-checks active tasks right before deleting (start race)', async () => {
    service.ensure(botId);
    writeFileSync(path.join(home(), 'keep.txt'), 'keep');
    // The pre-scan list is empty; the pre-delete re-check finds a task.
    activeRuns = [homeRun(home())];
    queuedResults = [[], activeRuns];
    await expect(service.clear(botId)).rejects.toMatchObject({ code: 'BOT_HOME_BUSY' });
    expect(existsSync(path.join(home(), 'keep.txt'))).toBe(true);
    expect(readdirSync(home())).toEqual(['keep.txt']);
  });
});
