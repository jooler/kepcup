import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import {
  migrateEmbeddedMediaAtStartup,
  RunStepMediaStore,
} from '../../src/infra/media-migration.js';
import { RunRequestPayloadStore } from '../../src/infra/run-payload-store.js';
import { RunsService } from '../../src/domain/runs.js';
import { resolvePaths, runStepMediaDir, runStepRequestPayloadDir } from '../../src/infra/paths.js';
import { migrationsUrl } from '../../src/start.js';

const dir = mkdtempSync(path.join(tmpdir(), 'embedded-media-migration-'));

function readStoredText(file: string): string {
  const raw = readFileSync(file);
  return file.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
}
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openHome(): {
  home: string;
  paths: ReturnType<typeof resolvePaths>;
  main: ReturnType<typeof openDatabase>;
  runs: ReturnType<typeof openDatabase>;
  key: Buffer;
} {
  const home = path.join(dir, Math.random().toString(36).slice(2, 10));
  mkdirSync(home, { recursive: true });
  const paths = resolvePaths(home);
  const key = Buffer.alloc(32, 9);
  const main = openDatabase({ path: paths.mainDbPath, key: deriveKey(key, KEY_INFO.mainDb) });
  runMigrations(main, migrationsUrl('main'));
  const runs = openDatabase({ path: paths.runsDbPath, key: deriveKey(key, KEY_INFO.runsDb) });
  runMigrations(runs, migrationsUrl('runs'));
  return { home, paths, main, runs, key };
}

describe('startup embedded media migration', () => {
  it('moves legacy request images to content-addressed local files, sanitizes messages, vacuums, and is idempotent', async () => {
    const { paths, main, runs } = openHome();
    try {
      const imageOne = Buffer.alloc(400_000, 0x41);
      const imageTwo = Buffer.alloc(100_000, 0x42);
      const b64One = imageOne.toString('base64');
      const b64Two = imageTwo.toString('base64');
      const openAiPayload = {
        model: 'deepseek-v4.1-flash',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看图' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${b64One}` } },
            ],
          },
        ],
      };
      const anthropicPayload = {
        model: 'claude',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/jpeg', data: b64Two },
              },
            ],
          },
        ],
      };
      const repeatedPayload = {
        messages: [
          {
            content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${b64One}` } }],
          },
        ],
      };
      const mentionOnly = { text: 'docs mention data:image/png;base64,AAAA as an example' };

      runs.exec('PRAGMA foreign_keys = OFF');
      const insertStep = runs.prepare(
        'insert into run_steps (id, run_id, seq, type, payload_json, created_at) values (?, ?, ?, ?, ?, ?)',
      );
      insertStep.run('stp_1', 'run_1', 0, 'request', JSON.stringify(openAiPayload), 1);
      insertStep.run('stp_2', 'run_1', 1, 'request', JSON.stringify(anthropicPayload), 2);
      insertStep.run('stp_3', 'run_1', 2, 'request', JSON.stringify(repeatedPayload), 3);
      insertStep.run('stp_4', 'run_1', 3, 'request', JSON.stringify(mentionOnly), 4);
      insertStep.run('stp_5', 'run_1', 4, 'assistant', JSON.stringify({ text: 'normal step' }), 5);
      expect((runs.prepare('select count(*) as n from run_steps').get() as { n: number }).n).toBe(
        5,
      );

      const msgImage = Buffer.alloc(200, 0x43).toString('base64');
      const messageContent = {
        cardType: 'mail',
        mailSummary: `[data:image/png;base64,${msgImage}]`,
      };
      main.exec('PRAGMA foreign_keys = OFF');
      main
        .prepare(
          'insert into messages (id, conversation_id, seq, sender_type, kind, content_json, created_at) values (?, ?, ?, ?, ?, ?, ?)',
        )
        .run('msg_1', 'conv_1', 1, 'system', 'card', JSON.stringify(messageContent), 1);
      const oldPoster = 'iVBORw0KGgo=';
      main
        .prepare(
          'insert into widget_versions (widget_id, version, html, sha256, created_at, poster_png) values (?, ?, ?, ?, ?, ?)',
        )
        .run('wgt_1', 1, '<html></html>', 'sha', 1, oldPoster);
      runs.pragma('wal_checkpoint(TRUNCATE)');
      const beforeSize = statSync(paths.runsDbPath).size;

      const logger = { info: () => {}, warn: () => {} };
      const summary = await migrateEmbeddedMediaAtStartup({
        paths,
        mainDb: createSqliteDatabase(main),
        runsDb: createSqliteDatabase(runs),
        logger,
      });
      expect(summary).not.toBeNull();
      expect(summary?.migratedRequestRows).toBe(4);
      expect(summary?.migratedMessageRows).toBe(1);
      expect(summary?.migratedWidgetPosters).toBe(1);
      expect(summary?.uniqueImages).toBe(2);
      expect(summary?.imagesWritten).toBe(2);
      expect(summary?.errors).toBe(0);
      expect(statSync(paths.runsDbPath).size).toBeLessThan(beforeSize);

      const readRawStep = (id: string) =>
        JSON.parse(
          (
            runs.prepare('select payload_json from run_steps where id = ?').get(id) as {
              payload_json: string;
            }
          ).payload_json,
        ) as { localPayload: { path: string } };
      const readStep = (id: string): Record<string, unknown> => {
        const ref = readRawStep(id);
        expect(ref.localPayload.path).toMatch(
          /^media\/run-steps\/requests\/[a-f0-9]{2}\/[a-f0-9]{64}\.json(?:\.gz)?$/,
        );
        const file = path.join(paths.home, ref.localPayload.path);
        return JSON.parse(readStoredText(file)) as Record<string, unknown>;
      };
      expect(
        readStoredText(path.join(paths.home, readRawStep('stp_1').localPayload.path)),
      ).not.toContain(b64One.slice(0, 100));
      expect(
        readStoredText(path.join(paths.home, readRawStep('stp_3').localPayload.path)),
      ).not.toContain(b64One.slice(0, 100));
      expect(readdirSync(runStepRequestPayloadDir(paths)).length).toBeGreaterThan(0);
      const step1 = readStep('stp_1') as {
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
      const imageBlock1 = step1.messages[0]!.content[1]!;
      expect(imageBlock1['type']).toBe('image');
      expect(imageBlock1['mimeType']).toBe('image/png');
      expect(imageBlock1['approxBytes']).toBe(Math.round((b64One.length * 3) / 4));
      expect(String(imageBlock1['localPath'])).toMatch(/^media\/run-steps\/[a-f0-9]{64}\.png$/);
      expect(JSON.stringify(step1)).not.toContain(b64One.slice(0, 100));

      const step2 = readStep('stp_2') as {
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
      const imageBlock2 = step2.messages[0]!.content[0]!;
      expect(imageBlock2['mimeType']).toBe('image/jpeg');
      const localOne = path.join(paths.home, String(imageBlock1['localPath']));
      const localTwo = path.join(paths.home, String(imageBlock2['localPath']));
      expect(localOne).not.toBe(localTwo);
      expect(readFileSync(localOne).equals(imageOne)).toBe(true);
      expect(readFileSync(localTwo).equals(imageTwo)).toBe(true);
      expect(readFileSync(localOne).length).toBe(400_000);

      // 重复出现的同一张图复用同一本地文件。
      const step3 = readStep('stp_3') as {
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
      expect(step3.messages[0]!.content[0]!['localPath']).toBe(imageBlock1['localPath']);
      expect(
        readdirSync(runStepMediaDir(paths), { withFileTypes: true }).filter((entry) =>
          entry.isFile(),
        ),
      ).toHaveLength(2);

      // 仅文本提到 data URI 的请求也搬成本地文件（内容原样保留）；非 request 步骤原样留在库里。
      expect(readStep('stp_4')).toEqual(mentionOnly);
      expect(
        (
          runs.prepare('select payload_json from run_steps where id = ?').get('stp_5') as {
            payload_json: string;
          }
        ).payload_json,
      ).toBe(JSON.stringify({ text: 'normal step' }));

      const messageRow = main
        .prepare('select content_json from messages where id = ?')
        .get('msg_1') as { content_json: string };
      expect(messageRow.content_json).not.toContain('base64,');
      expect(messageRow.content_json).toContain('[内嵌图片已省略]');
      const posterRow = main
        .prepare("select poster_png from widget_versions where widget_id = 'wgt_1' and version = 1")
        .get() as { poster_png: string };
      expect(posterRow.poster_png).toMatch(/^media\/widget-posters\/[a-f0-9]{64}\.png$/);
      expect(readFileSync(path.join(paths.home, posterRow.poster_png)).toString('base64')).toBe(
        oldPoster,
      );

      // 重复执行：标记已写入，不再处理。
      expect(await hasMarker(main)).toBe(true);
      const again = await migrateEmbeddedMediaAtStartup({
        paths,
        mainDb: createSqliteDatabase(main),
        runsDb: createSqliteDatabase(runs),
        logger,
      });
      expect(again).toBeNull();
      expect(existsSync(localOne)).toBe(true);
    } finally {
      closeDatabase(runs);
      closeDatabase(main);
    }
  });

  it('RunsService writes request payloads as local files and hydrates them on stepsFor / stepsPage', async () => {
    const { paths, main, runs } = openHome();
    try {
      const store = new RunRequestPayloadStore(paths);
      const service = new RunsService(
        createSqliteDatabase(runs),
        { now: () => 1_000 },
        undefined,
        store,
      );
      const run = await service.create({
        botId: 'bot_x',
        conversationId: 'conv_x',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      const payload = {
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hello' }],
      };
      const step = await service.appendStep({ runId: run.id, type: 'request', payload });
      const raw = runs.prepare('select payload_json from run_steps where id = ?').get(step.id) as {
        payload_json: string;
      };
      const ref = JSON.parse(raw.payload_json) as { localPayload: { path: string } };
      expect(ref.localPayload.path).toMatch(/^media\/run-steps\/requests\//);
      expect(raw.payload_json).not.toContain('hello');
      expect(readStoredText(path.join(paths.home, ref.localPayload.path))).toContain('hello');
      expect((await service.stepsFor(run.id))[0]?.payload).toEqual(payload);
      expect(await service.stepsFor(run.id, { includeRequest: false })).toEqual([]);
      expect((await service.stepsPage(run.id, 0, 10)).steps[0]?.payload).toEqual(payload);
    } finally {
      closeDatabase(runs);
      closeDatabase(main);
    }
  });

  it('reuses an existing local media file instead of rewriting it', () => {
    const paths = resolvePaths(path.join(dir, 'store-only'));
    const store = new RunStepMediaStore(paths);
    const bytes = Buffer.from('same-image');
    const first = store.persist({
      mimeType: 'image/webp; charset=x',
      base64: bytes.toString('base64'),
    });
    const second = store.persist({ mimeType: 'image/webp', base64: bytes.toString('base64') });
    expect(first.localPath).toBe(second.localPath);
    expect(first.localPath).toMatch(/\.webp$/);
    expect(store.stats).toEqual({ uniqueImages: 1, imagesWritten: 1, imageBytes: bytes.length });
    const third = new RunStepMediaStore(paths).persist({
      mimeType: 'image/webp',
      base64: bytes.toString('base64'),
    });
    expect(third.localPath).toBe(first.localPath);
  });

  it('supports pretty-printed / input_image legacy payloads and resumes after failed writes', async () => {
    const { paths, main, runs } = openHome();
    try {
      const bytes = Buffer.from('pretty-image-bytes');
      const prettyPayload = JSON.stringify(
        {
          model: 'gpt-x',
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_image',
                  image_url: `data:image/png;base64,${bytes.toString('base64')}`,
                },
              ],
            },
          ],
        },
        null,
        2,
      );
      runs.exec('PRAGMA foreign_keys = OFF');
      runs
        .prepare(
          'insert into run_steps (id, run_id, seq, type, payload_json, created_at) values (?, ?, ?, ?, ?, ?)',
        )
        .run('stp_pretty', 'run_p', 0, 'request', prettyPayload, 1);
      const mediaRoot = path.join(paths.home, 'media');
      mkdirSync(mediaRoot, { recursive: true });
      const blocker = path.join(mediaRoot, 'run-steps');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(blocker, 'not a directory');
      const logger = { info: () => {}, warn: () => {} };
      const first = await migrateEmbeddedMediaAtStartup({
        paths,
        mainDb: createSqliteDatabase(main),
        runsDb: createSqliteDatabase(runs),
        logger,
      });
      expect(first?.errors).toBeGreaterThan(0);
      expect(first?.migratedRequestRows).toBe(0);
      expect(await markerDone(main)).toBe(false);
      const rawAfterFailure = runs
        .prepare("select payload_json from run_steps where id = 'stp_pretty'")
        .get() as { payload_json: string };
      expect(rawAfterFailure.payload_json).toBe(prettyPayload);

      rmSync(blocker, { force: true });
      const second = await migrateEmbeddedMediaAtStartup({
        paths,
        mainDb: createSqliteDatabase(main),
        runsDb: createSqliteDatabase(runs),
        logger,
      });
      expect(second?.migratedRequestRows).toBe(1);
      expect(second?.errors).toBe(0);
      expect(await markerDone(main)).toBe(true);
      const ref = JSON.parse(
        (
          runs.prepare("select payload_json from run_steps where id = 'stp_pretty'").get() as {
            payload_json: string;
          }
        ).payload_json,
      ) as { localPayload: { path: string } };
      const stored = JSON.parse(
        readStoredText(path.join(paths.home, ref.localPayload.path)),
      ) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
      const image = stored.messages[0]!.content[0]!;
      expect(image['type']).toBe('image');
      expect(String(image['localPath'])).toMatch(/^media\/run-steps\/[a-f0-9]{64}\.png$/);
    } finally {
      closeDatabase(runs);
      closeDatabase(main);
    }
  });

  it('refreshes messages_fts for sanitized text messages and keeps recalled rows unindexed', async () => {
    const { paths, main, runs } = openHome();
    try {
      const image = Buffer.alloc(200, 0x44).toString('base64');
      main.exec('PRAGMA foreign_keys = OFF');
      const insert = main.prepare(
        'insert into messages (id, conversation_id, seq, sender_type, kind, content_json, status, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const content = JSON.stringify({ text: `look [data:image/png;base64,${image}]` });
      insert.run('msg_text', 'conv_1', 1, 'user', 'text', content, 'normal', 1);
      insert.run('msg_recalled', 'conv_1', 2, 'user', 'text', content, 'recalled', 2);
      const insertFts = main.prepare(
        'insert into messages_fts (segmented_text, message_id, conversation_id) values (?, ?, ?)',
      );
      insertFts.run('old data uri', 'msg_text', 'conv_1');
      insertFts.run('old data uri', 'msg_recalled', 'conv_1');

      const summary = await migrateEmbeddedMediaAtStartup({
        paths,
        mainDb: createSqliteDatabase(main),
        runsDb: createSqliteDatabase(runs),
        logger: { info: () => {}, warn: () => {} },
      });
      expect(summary?.migratedMessageRows).toBe(2);
      const textRow = main
        .prepare("select content_json from messages where id = 'msg_text'")
        .get() as { content_json: string };
      expect(textRow.content_json).not.toContain('base64,');
      expect(textRow.content_json).toContain('[内嵌图片已省略]');
      const ftsRows = main
        .prepare('select message_id, segmented_text from messages_fts order by message_id')
        .all() as Array<{ message_id: string; segmented_text: string }>;
      expect(ftsRows.map((row) => row.message_id)).toEqual(['msg_text']);
      expect(ftsRows[0]!.segmented_text).not.toContain('data:image');
      expect(ftsRows[0]!.segmented_text).toContain('look');
    } finally {
      closeDatabase(runs);
      closeDatabase(main);
    }
  });

  it('rejects traversal and invalid local payload paths on read', () => {
    const paths = resolvePaths(path.join(dir, 'traversal'));
    const store = new RunRequestPayloadStore(paths);
    expect(store.readText('../main.db')).toBeNull();
    expect(store.readText('/etc/passwd')).toBeNull();
    expect(store.readText('media/run-steps/requests/../../main.db')).toBeNull();
    expect(store.readText('media\\run-steps\\requests\\x.json')).toBeNull();
    expect(store.readText('')).toBeNull();
  });
});

async function markerDone(main: ReturnType<typeof openDatabase>): Promise<boolean> {
  const row = main
    .prepare("select value_json from settings where key = '__data_migration:run_request_local_v1'")
    .get() as { value_json: string } | undefined;
  if (row === undefined) return false;
  return (JSON.parse(row.value_json) as { done?: unknown }).done === true;
}

async function hasMarker(main: ReturnType<typeof openDatabase>): Promise<boolean> {
  const row = main
    .prepare("select value_json from settings where key = '__data_migration:run_request_local_v1'")
    .get() as { value_json: string } | undefined;
  if (row === undefined) return false;
  const parsed = JSON.parse(row.value_json) as { done?: boolean };
  return parsed.done === true;
}
