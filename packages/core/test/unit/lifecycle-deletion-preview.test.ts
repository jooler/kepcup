import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Clock } from '../../src/infra/clock.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { botHomePath, resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { ProjectsService } from '../../src/domain/projects.js';
import { BotHomeService } from '../../src/domain/bot-home.js';
import { LifecycleService, type LifecycleDeps } from '../../src/domain/lifecycle.js';

/**
 * D154 §9: `deletionPreview` reports the Bot Home occupancy and degrades to
 * 0 / 0 / `homeTruncated: true` whenever the folder cannot be confirmed
 * (absent, unsafe path, scan failure or a harness without BotHomeService).
 * The preview is informational — it must never block deleting the bot.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'lifecycle-deletion-preview-'));
const runsDir = mkdtempSync(path.join(tmpdir(), 'lifecycle-deletion-preview-runs-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
});

let now = 1_000;
const clock: Clock = { now: () => ++now };

function openRunsDb(): SqliteDatabase {
  const runs = openDatabase({
    path: path.join(runsDir, `runs-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.runsDb),
  });
  runMigrations(runs, migrationsUrl('runs'));
  return runs;
}

let paths: AppPaths;
let bots: BotsService;
let botHome: BotHomeService;
let lifecycle: LifecycleService;
let warn: ReturnType<typeof vi.fn>;

/** `botHome === undefined` = a minimal harness without the Bot Home service. */
function makeLifecycle(botHomeDep?: Pick<BotHomeService, 'info'>): LifecycleService {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const mainDb = createSqliteDatabase(db);
  bots = new BotsService(mainDb, clock);
  const conversations = new ConversationsService(mainDb, clock);
  const projects = new ProjectsService({
    db: mainDb,
    clock,
    conversations,
    bots,
    removeMemberCascade: async () => undefined,
    publishConversation: async () => undefined,
    appendSystemEvent: async () => undefined,
    workdirLabelOf: async () => null,
    emitPluginsChanged: () => undefined,
  });
  bots.attachLeadProjectGuard((botId) => projects.ledProjectsOf(botId));
  const deps: LifecycleDeps = {
    paths,
    logger: {
      info: () => undefined,
      warn,
      error: () => undefined,
      debug: () => undefined,
      child: () => null as never,
    } as unknown as LifecycleDeps['logger'],
    mainDb,
    runsDb: createSqliteDatabase(openRunsDb()),
    bots,
    conversations,
    projects,
    messages: new MessagesService(mainDb, clock),
    attachments: {
      deleteConversationFiles: () => undefined,
    } as unknown as LifecycleDeps['attachments'],
    jobs: { cancelByConversation: () => undefined, cancelByBot: () => undefined } as never,
    grants: { deleteForBot: () => undefined, revokeForBotInConversation: () => undefined } as never,
    abortRunsForConversation: () => Promise.resolve(),
    abortRunsForBot: () => Promise.resolve(),
    abortRunsForBotInConversation: () => undefined,
    onProjectMemberRemoved: () => undefined,
    ...(botHomeDep !== undefined ? { botHome: botHomeDep } : {}),
  };
  return new LifecycleService(deps);
}

beforeEach(() => {
  paths = resolvePaths(path.join(dir, `data-${Math.random().toString(36).slice(2, 8)}`));
  warn = vi.fn();
  botHome = new BotHomeService({
    paths,
    runs: { listActiveByBot: async () => [] },
    audit: { record: async () => ({}) as never },
    clock,
  });
  lifecycle = makeLifecycle(botHome);
});

const homeOf = (botId: string): string => botHomePath(paths, botId);
const botDirOf = (botId: string): string => path.dirname(homeOf(botId));

async function makeBot(): Promise<string> {
  const bot = await bots.create({ identity: { name: '小文件夹', bio: '' } });
  return bot.id;
}

describe('LifecycleService.deletionPreview Bot Home occupancy', () => {
  it('reports the home bytes / files and truncated=false', async () => {
    const botId = await makeBot();
    const home = homeOf(botId);
    botHome.ensure(botId);
    mkdirSync(path.join(home, 'sub'), { recursive: true });
    writeFileSync(path.join(home, 'notes.txt'), 'hello'); // 5 bytes
    writeFileSync(path.join(home, 'sub', 'data.bin'), Buffer.alloc(3)); // 3 bytes

    const preview = await lifecycle.deletionPreview(botId);
    expect(preview.homeBytes).toBe(8);
    expect(preview.homeFiles).toBe(2);
    expect(preview.homeTruncated).toBe(false);
  });

  it('degrades an absent home to 0 / 0 / true without creating it', async () => {
    const botId = await makeBot();
    const preview = await lifecycle.deletionPreview(botId);
    expect(preview.homeBytes).toBe(0);
    expect(preview.homeFiles).toBe(0);
    expect(preview.homeTruncated).toBe(true);
    expect(existsSync(homeOf(botId))).toBe(false);
    expect(existsSync(botDirOf(botId))).toBe(false);
  });

  it('degrades an unsafe (symlinked) home without throwing, and deleteBot still removes the bot', async () => {
    const botId = await makeBot();
    const home = homeOf(botId);
    const botDir = botDirOf(botId);
    botHome.ensure(botId);
    writeFileSync(path.join(home, 'keep.txt'), 'x');
    rmSync(home, { recursive: true, force: true });
    mkdirSync(path.join(botDir, 'wiki'), { recursive: true });
    symlinkSync(path.join(botDir, 'wiki'), home, 'dir');

    const preview = await lifecycle.deletionPreview(botId);
    expect(preview.homeBytes).toBe(0);
    expect(preview.homeFiles).toBe(0);
    expect(preview.homeTruncated).toBe(true);

    await expect(lifecycle.deleteBot(botId)).resolves.toBeUndefined();
    // The home symlink goes away with bots/{id}/ and is never followed.
    expect(existsSync(home)).toBe(false);
    expect(existsSync(botDir)).toBe(false);
    expect(existsSync(path.join(botDir, 'wiki'))).toBe(false);
  });

  it('degrades when no BotHomeService is injected', async () => {
    const bare = makeLifecycle();
    const botId = await makeBot();
    botHome.ensure(botId);
    writeFileSync(path.join(homeOf(botId), 'notes.txt'), 'hello');

    const preview = await bare.deletionPreview(botId);
    expect(preview.homeBytes).toBe(0);
    expect(preview.homeFiles).toBe(0);
    expect(preview.homeTruncated).toBe(true);
  });

  it('forwards bytes / files together with truncated=true unchanged', async () => {
    const truncated = makeLifecycle({
      info: () => ({
        path: '/data/bots/bot_partial/home',
        exists: true,
        bytes: 10,
        files: 3,
        truncated: true,
        entries: [],
        updatedAt: 1_700_000_000_000,
      }),
    });
    const botId = await makeBot();
    const preview = await truncated.deletionPreview(botId);
    expect(preview.homeBytes).toBe(10);
    expect(preview.homeFiles).toBe(3);
    expect(preview.homeTruncated).toBe(true);
  });

  it('degrades and logs a warning when the occupancy scan throws unexpectedly', async () => {
    const failing = makeLifecycle({
      info: () => {
        throw new Error('scan exploded');
      },
    });
    const botId = await makeBot();
    const preview = await failing.deletionPreview(botId);
    expect(preview.homeBytes).toBe(0);
    expect(preview.homeFiles).toBe(0);
    expect(preview.homeTruncated).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![1]).toBe('bot home deletion preview degraded');
  });
});
