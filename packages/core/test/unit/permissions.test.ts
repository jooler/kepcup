import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';

import { commandTouchesDataDir, replaceHomeVariables } from '../../src/permissions/approvals.js';
import { GRANT_ABSOLUTE_TTL_MS } from '@kepcup/shared';
import { GrantsService } from '../../src/permissions/grants.js';
import {
  AllowlistService,
  BUILTIN_PATTERNS,
  RETIRED_BUILTIN_PATTERNS,
} from '../../src/permissions/allowlist.js';
import { runInToolCall } from '../../src/permissions/tool-call-scope.js';
import { systemClock, type Clock } from '../../src/infra/clock.js';

const HOME = os.homedir();
const DATA_HOME = path.join(HOME, '.kepcup-test-data');

describe('replaceHomeVariables (BR-P03-001)', () => {
  it('expands POSIX, PowerShell and cmd home forms', () => {
    expect(replaceHomeVariables('$HOME/x', HOME)).toBe(`${HOME}/x`);
    expect(replaceHomeVariables('${HOME}/x', HOME)).toBe(`${HOME}/x`);
    expect(replaceHomeVariables('$HOME', HOME)).toBe(HOME);
    expect(replaceHomeVariables('$env:HOME', HOME)).toBe(HOME);
    expect(replaceHomeVariables('$env:USERPROFILE\\f', HOME)).toBe(`${HOME}\\f`);
    expect(replaceHomeVariables('%USERPROFILE%\\f', HOME)).toBe(`${HOME}\\f`);
    expect(replaceHomeVariables('%HOME%\\f', HOME)).toBe(`${HOME}\\f`);
  });
});

describe('commandTouchesDataDir (BR-P03-001 unattended floor)', () => {
  it.skipIf(process.platform === 'win32')('detects literal and tilde forms', () => {
    expect(commandTouchesDataDir(`cat ${DATA_HOME}/main.db`, DATA_HOME, HOME)).toBe(true);
    expect(commandTouchesDataDir('cat ~/.kepcup-test-data/main.db', DATA_HOME, HOME)).toBe(true);
    expect(commandTouchesDataDir('ls ~/.kepcup-test-data', DATA_HOME, HOME)).toBe(true);
  });

  it('detects home-variable forms that previously slipped through', () => {
    expect(commandTouchesDataDir('cat "$HOME/.kepcup-test-data/main.db"', DATA_HOME, HOME)).toBe(
      true,
    );
    expect(commandTouchesDataDir('cat ${HOME}/.kepcup-test-data/main.db', DATA_HOME, HOME)).toBe(
      true,
    );
    expect(
      commandTouchesDataDir('type $env:USERPROFILE\\.kepcup-test-data\\main.db', DATA_HOME, HOME),
    ).toBe(true);
    expect(
      commandTouchesDataDir('type %USERPROFILE%\\.kepcup-test-data\\main.db', DATA_HOME, HOME),
    ).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'fails closed on a bare home ancestor plus relative tail',
    () => {
      expect(commandTouchesDataDir('cd ~ && cat .kepcup-test-data/main.db', DATA_HOME, HOME)).toBe(
        true,
      );
      expect(
        commandTouchesDataDir('cd $HOME && cat .kepcup-test-data/main.db', DATA_HOME, HOME),
      ).toBe(true);
      expect(commandTouchesDataDir('ls $HOME', DATA_HOME, HOME)).toBe(true);
      expect(commandTouchesDataDir('ls ~', DATA_HOME, HOME)).toBe(true);
    },
  );

  it('leaves ordinary commands alone', () => {
    expect(commandTouchesDataDir('cat in.txt', DATA_HOME, HOME)).toBe(false);
    expect(commandTouchesDataDir('cat /etc/hosts', DATA_HOME, HOME)).toBe(false);
    expect(commandTouchesDataDir('echo "done"', DATA_HOME, HOME)).toBe(false);
    expect(commandTouchesDataDir(`ls ${path.join(HOME, 'Documents')}`, DATA_HOME, HOME)).toBe(
      false,
    );
  });
});

describe('GrantsService.listEffective (BR-P03-003 once⇒runId predicate)', () => {
  it('honours once grants only for their own run, conversation grants for all runs', async () => {
    const db = new Database(':memory:');
    db.exec(`
      create table conversations (id text primary key);
      create table grants (
        id text primary key, bot_id text not null, conversation_id text not null references conversations(id),
        path text not null, access text not null, duration text not null,
        run_id text, approval_id text, created_at integer not null, revoked_at integer
      );
      insert into conversations (id) values ('conv_1');
    `);
    const grants = new GrantsService({ db: db as never, clock: systemClock });
    const onceGrant = await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/granted',
      access: 'read',
      duration: 'once',
      runId: 'run_1',
    });
    const convGrant = await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/granted-conv',
      access: 'write',
      duration: 'conversation',
    });
    const otherBotGrant = await grants.create({
      botId: 'bot_2',
      conversationId: 'conv_1',
      path: '/tmp/other-bot',
      access: 'read',
      duration: 'conversation',
    });

    // listActive orders by created_at desc; same-ms creations make the order
    // unstable, so assert as sets.
    expect(
      new Set(
        (
          await grants.listEffective({
            runId: 'run_1',
            botId: 'bot_1',
            conversationId: 'conv_1',
            loopType: 'turn',
          })
        ).map((g) => g.id),
      ),
    ).toEqual(new Set([convGrant.id, onceGrant.id]));
    // A different run must NOT inherit the once grant.
    expect(
      (
        await grants.listEffective({
          runId: 'run_2',
          botId: 'bot_1',
          conversationId: 'conv_1',
          loopType: 'turn',
        })
      ).map((g) => g.id),
    ).toEqual([convGrant.id]);
    // Another bot gets nothing.
    expect(
      (
        await grants.listEffective({
          runId: 'run_1',
          botId: 'bot_2',
          conversationId: 'conv_1',
          loopType: 'turn',
        })
      ).map((g) => g.id),
    ).toEqual([otherBotGrant.id]);
    // No identity → nothing.
    expect(
      await grants.listEffective({
        runId: 'run_1',
        botId: null,
        conversationId: null,
        loopType: 'turn',
      }),
    ).toEqual([]);

    // Revoked grants drop out everywhere.
    await grants.revoke(onceGrant.id);
    expect(
      (
        await grants.listEffective({
          runId: 'run_1',
          botId: 'bot_1',
          conversationId: 'conv_1',
          loopType: 'turn',
        })
      ).map((g) => g.id),
    ).toEqual([convGrant.id]);
  });
});

function grantsDb() {
  const db = new Database(':memory:');
  db.exec(`
    create table grants (
      id text primary key, bot_id text not null, conversation_id text not null,
      path text not null, access text not null, duration text not null,
      run_id text, approval_id text, created_at integer not null, revoked_at integer
    );
  `);
  return db;
}

const run1 = {
  runId: 'run_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'task' as const,
};

describe('GrantsService「仅这一次」= 单次工具调用 (D75 §7.3)', () => {
  async function onceGrant(grants: GrantsService) {
    return await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/once',
      access: 'write',
      duration: 'once',
      runId: 'run_1',
    });
  }

  it('a once grant used inside a tool call stays valid for that call and dies with it', async () => {
    const grants = new GrantsService({ db: grantsDb() as never, clock: systemClock });
    const grant = await onceGrant(grants);
    await runInToolCall(async () => {
      await grants.noteOnceUse(grant);
      await grants.noteOnceUse(grant); // idempotent within the call
      expect((await grants.listEffective(run1)).map((g) => g.id)).toEqual([grant.id]);
    });
    // The call-end finalizers are async now; let the revocation land.
    await vi.waitFor(async () => expect(await grants.listEffective(run1)).toEqual([]));
    expect((await grants.get(grant.id))?.revokedAt).not.toBeNull();
  });

  it('a use outside any tool call (or after it returned) consumes the grant on the spot', async () => {
    const grants = new GrantsService({ db: grantsDb() as never, clock: systemClock });
    const outsideUse = await onceGrant(grants);
    await grants.noteOnceUse(outsideUse);
    expect((await grants.get(outsideUse.id))?.revokedAt).not.toBeNull();

    // Background work the tool left running still sees the ended scope.
    const late = await onceGrant(grants);
    let background: (() => void) | null = null;
    await runInToolCall(async () => {
      background = async () => grants.noteOnceUse(late);
    });
    await background!();
    expect((await grants.get(late.id))?.revokedAt).not.toBeNull();
  });

  it('conversation grants are never consumed by use', async () => {
    const grants = new GrantsService({ db: grantsDb() as never, clock: systemClock });
    const conv = await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/conv',
      access: 'read',
      duration: 'conversation',
    });
    await runInToolCall(async () => grants.noteOnceUse(conv));
    await grants.noteOnceUse(conv);
    expect((await grants.listEffective(run1)).map((g) => g.id)).toEqual([conv.id]);
  });

  it('once grants expire after GRANT_ABSOLUTE_TTL_MS even when unused (injectable clock)', async () => {
    let now = 1_000_000;
    const clock: Clock = { now: () => now };
    const grants = new GrantsService({ db: grantsDb() as never, clock });
    const once = await onceGrant(grants);
    const conv = await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/conv',
      access: 'read',
      duration: 'conversation',
    });
    now += GRANT_ABSOLUTE_TTL_MS - 1;
    expect(new Set((await grants.listEffective(run1)).map((g) => g.id))).toEqual(
      new Set([once.id, conv.id]),
    );
    expect(await grants.listActivePaths()).toContain('/tmp/once');
    now += 1;
    expect((await grants.listEffective(run1)).map((g) => g.id)).toEqual([conv.id]);
    expect((await grants.listActive('conv_1')).map((g) => g.id)).toEqual([conv.id]);
    expect(await grants.listActivePaths()).not.toContain('/tmp/once');
    // Revoked at the moment it expired, not at the moment somebody looked.
    now += 60_000;
    await grants.listActive('conv_1');
    expect((await grants.get(once.id))?.revokedAt).toBe(1_000_000 + GRANT_ABSOLUTE_TTL_MS);
  });
});

describe('GrantsService「本任务内允许」task duration (D140 §1.2)', () => {
  it('a task grant lasts its whole run: every tool call of it, never another run, and it dies with the run', async () => {
    const grants = new GrantsService({ db: grantsDb() as never, clock: systemClock });
    const task = await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/task-scope',
      access: 'write',
      duration: 'task',
      runId: 'run_1',
    });
    // Use inside a tool call never consumes it (unlike a once grant)…
    await runInToolCall(async () => {
      await grants.noteOnceUse(task);
      expect((await grants.listEffective(run1)).map((g) => g.id)).toEqual([task.id]);
    });
    // …and a later call of the same run still sees it.
    await runInToolCall(async () => {
      expect((await grants.listEffective(run1)).map((g) => g.id)).toEqual([task.id]);
    });
    expect((await grants.listEffective(run1)).map((g) => g.id)).toEqual([task.id]);
    // A different run — a sub run or the next task — never inherits it.
    expect(await grants.listEffective({ ...run1, runId: 'run_2' })).toEqual([]);
    // Run end revokes it (expireForRun covers once and task).
    expect(await grants.expireForRun('run_1')).toBe(1);
    expect(await grants.listEffective(run1)).toEqual([]);
    expect((await grants.get(task.id))?.revokedAt).not.toBeNull();
  });

  it('revoking a task grant interrupts only that run (revokeByUser carries the runId)', async () => {
    const events: Array<Record<string, unknown>> = [];
    const grants = new GrantsService({
      db: grantsDb() as never,
      clock: systemClock,
      revocations: {
        emit: (event) => {
          events.push(event as unknown as Record<string, unknown>);
          return 0;
        },
      } as never,
    });
    const task = await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/task-revoke',
      access: 'write',
      duration: 'task',
      runId: 'run_9',
    });
    const { interruptedTasks } = await grants.revokeByUser(task.id);
    expect(interruptedTasks).toBe(0);
    expect(events).toEqual([
      { scope: 'path', conversationId: 'conv_1', botIds: ['bot_1'], runId: 'run_9' },
    ]);
    // A conversation grant revocation stays conversation-wide (no runId).
    events.length = 0;
    const conv = await grants.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      path: '/tmp/conv-revoke',
      access: 'write',
      duration: 'conversation',
      runId: 'run_9',
    });
    await grants.revokeByUser(conv.id);
    expect(events).toEqual([{ scope: 'path', conversationId: 'conv_1', botIds: ['bot_1'] }]);
  });
});

describe('AllowlistService seed sync', () => {
  it('inserts missing built-ins without re-enabling a user-disabled row', async () => {
    const db = new Database(':memory:');
    db.exec(`
      create table command_allowlist (
        id text primary key,
        platform text not null,
        pattern text not null,
        builtin integer not null,
        enabled integer not null,
        created_at integer not null
      );
    `);
    const clock: Clock = { now: () => 1_700_000_000_000 };
    db.prepare(
      'insert into command_allowlist (id, platform, pattern, builtin, enabled, created_at) values (?, ?, ?, 1, 0, ?)',
    ).run('alw_old', 'posix', 'ls', clock.now());

    const service = new AllowlistService({ db: db as never, clock, osPlatform: 'linux' });
    const rows = (await service.list()).filter((row) => row.platform === 'posix' && row.builtin);
    expect(rows.length).toBe(BUILTIN_PATTERNS.posix.length);
    expect(rows.find((row) => row.pattern === 'ls')).toMatchObject({
      enabled: false,
      builtin: true,
    });
    expect(rows.find((row) => row.pattern === 'git branch')).toMatchObject({
      enabled: true,
      builtin: true,
    });
    // Second construct must be idempotent.
    new AllowlistService({ db: db as never, clock, osPlatform: 'linux' });
    expect(
      (await service.list()).filter((row) => row.platform === 'posix' && row.builtin),
    ).toHaveLength(BUILTIN_PATTERNS.posix.length);
  });

  /**
   * P6C: the seed starts in the constructor, so a host that closes the database
   * right after boot (team server SIGTERM as soon as HTTP is up) used to leave
   * the rejected #ready promise unhandled. The promise must be self-contained:
   * no unhandledRejection, the real error still surfaces on use, and settle()
   * drains it without throwing.
   */
  it('does not emit an unhandled rejection when the database closes mid-seed', async () => {
    let failSeed: (error: Error) => void = () => {};
    const gate = new Promise<void>((_resolve, reject) => {
      failSeed = reject;
    });
    const statement = {
      run: async () => {
        await gate;
        return { changes: 0 };
      },
      get: async () => {
        await gate;
        return undefined;
      },
      all: async () => {
        await gate;
        return [];
      },
    };
    const db = { prepare: () => statement };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const clock: Clock = { now: () => 1_700_000_000_000 };
      const service = new AllowlistService({ db: db as never, clock, osPlatform: 'linux' });
      failSeed(new Error('Cannot use a pool after calling end on the pool'));
      await service.settle();
      // unhandledRejection is emitted at the end of the turn.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
      await expect(service.list()).rejects.toThrow('Cannot use a pool after calling end');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

function allowlistDb() {
  const db = new Database(':memory:');
  db.exec(`
    create table command_allowlist (
      id text primary key,
      platform text not null,
      pattern text not null,
      builtin integer not null,
      enabled integer not null,
      created_at integer not null
    );
  `);
  return db;
}

describe('AllowlistService: retired built-ins, add() policy, custom matches (review P0 / P1)', () => {
  const clock: Clock = { now: () => 1_700_000_000_000 };

  it('an upgrade deletes retired built-in probe rows but keeps a same-text custom row', async () => {
    const db = allowlistDb();
    const insert = db.prepare(
      'insert into command_allowlist (id, platform, pattern, builtin, enabled, created_at) values (?, ?, ?, ?, 1, ?)',
    );
    for (const pattern of RETIRED_BUILTIN_PATTERNS.posix) {
      insert.run(`alw_${pattern}`, 'posix', pattern, 1, clock.now());
    }
    insert.run('alw_custom', 'posix', 'cargo --version', 0, clock.now());
    const service = new AllowlistService({ db: db as never, clock, osPlatform: 'linux' });
    const rows = await service.list();
    for (const pattern of RETIRED_BUILTIN_PATTERNS.posix) {
      expect(
        rows.some((row) => row.builtin && row.pattern === pattern),
        pattern,
      ).toBe(false);
    }
    expect(rows.find((row) => row.id === 'alw_custom')).toMatchObject({ builtin: false });
    // The seeded set itself never contains them.
    for (const pattern of RETIRED_BUILTIN_PATTERNS.posix) {
      expect(BUILTIN_PATTERNS.posix).not.toContain(pattern);
    }
  });

  it('add() refuses interpreters, shells, wrappers, network / destructive tools and run verbs', async () => {
    const service = new AllowlistService({
      db: allowlistDb() as never,
      clock,
      osPlatform: 'linux',
    });
    for (const pattern of [
      'bash',
      'bash -c',
      'sh -c ls',
      'python',
      'python3 -c',
      'node',
      'node -e',
      'curl',
      'curl https://a.b',
      'wget',
      'ssh host',
      'rm',
      'rm -rf node_modules',
      'sudo ls',
      'env',
      'xargs',
      'npx',
      'npx some-tool',
      'npm',
      'npm run',
      'npm exec',
      'pnpm dlx create-x',
      'pnpm exec',
      'yarn dlx x',
      'yarn run',
      'git',
      'git -c core.pager=x log',
      'ls; rm -rf /',
      'cat $(whoami)',
      // Review P1-1 / P1-2: flag-only prefixes and argument-sensitive programs.
      'python -u',
      'node --no-warnings',
      'npm --silent',
      'python -m pytest',
      'node --import ./x.mjs app.js',
      'docker run hello-world',
      'make test',
      'git config user.name',
    ]) {
      await expect(service.add(pattern), pattern).rejects.toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    }
    // Specific, user-owned entries stay possible (user risk, design 13).
    for (const pattern of [
      'npm test',
      'pnpm test',
      'npm run build',
      'python scripts/check.py',
      'git log --oneline',
    ]) {
      await expect(service.add(pattern), pattern).resolves.toBeDefined();
    }
  });

  it('match() reports a custom entry; built-ins win when both could match', async () => {
    const service = new AllowlistService({
      db: allowlistDb() as never,
      clock,
      osPlatform: 'linux',
    });
    await service.add('npm test');
    const ctx = { isPathAllowed: async () => true };
    expect(await service.match('npm test -- --watch=false', ctx)).toMatchObject({
      exempt: true,
      custom: true,
    });
    expect(await service.match('ls -la', ctx)).toMatchObject({ exempt: true, custom: false });
    expect(await service.match('ls && npm test', ctx)).toMatchObject({
      exempt: true,
      custom: true,
    });
    await service.add('git status --short');
    expect(await service.match('git status --short', ctx)).toMatchObject({
      exempt: true,
      custom: false,
    });
  });
});
