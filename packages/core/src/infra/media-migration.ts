import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Database } from '../data/types.js';
import type { CoreLogger } from './logger.js';
import { runStepMediaDir, type AppPaths } from './paths.js';
import {
  isStoredRequestPayloadRef,
  RunRequestPayloadStore,
  type StoredRequestPayloadRef,
} from './run-payload-store.js';
import { cleanupUnreferencedWidgetPosters, storeWidgetPosterFile } from './widget-poster-store.js';
import { stripEmbeddedDataUrisDeepWithChange, stripImageBlocks } from './redact.js';
import { segmentForFts } from './text-segment.js';

/**
 * 一次性启动数据迁移：把旧版本固化在数据库里的大载荷搬到本地文件，DB 只留本地地址，
 * 随后 VACUUM 回收数据库体积。
 *
 * 背景（2026-12 事故）：旧版 `run_steps.request` 既没有覆盖 OpenAI 兼容请求体的
 * `image_url` data URI（带截图任务每轮请求重复写入整段 base64，单个 150 轮任务 >4 GB），
 * 又把完整模型请求 JSON 永久留在 runs.db，导致 runs.db 涨到 11 GB、启动恢复读取步骤时 OOM。
 *
 * - `run_steps.request`：完整请求载荷写入 `{home}/media/run-steps/requests/...json`，
 *   DB 行改为 `{ localPayload: { path } }`；旧行内的图片内容块先按内容寻址抽到
 *   `{home}/media/run-steps/<sha256>.<ext>`（重复出现只落一份），块内保留 `localPath`
 *   与体积/类型占位；
 * - `messages.content_json`：邮件摘要等文本里混入的长 base64 data URI 替换为占位；
 * - `widget_versions.poster_png`：旧内嵌 base64 海报抽到 `{home}/media/widget-posters/`，
 *   DB 改存相对路径；
 * - 完成后在 main.db 的 settings 表写独立键（不影响 SettingsService 的 `app` 行）；
 * - 幂等：中途崩溃再次启动会继续处理剩余行，已处理的请求行带本地地址直接跳过。
 */
const MIGRATION_MARKER_KEY = '__data_migration:run_request_local_v1';
/** 每批提交条数：限制 WAL 体积，同时保持事务开销可控。 */
const REQUEST_UPDATE_BATCH = 32;
const PROGRESS_LOG_EVERY = 250;

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/tiff': '.tiff',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'font/woff2': '.woff2',
  'application/pdf': '.pdf',
};

export interface EmbeddedMediaMigrationSummary {
  migratedRequestRows: number;
  migratedMessageRows: number;
  migratedWidgetPosters: number;
  uniqueImages: number;
  imagesWritten: number;
  imageBytes: number;
  errors: number;
  runsBytesBefore: number;
  runsBytesAfter: number;
  durationMs: number;
}

function extensionForMime(mimeType: string | undefined): string {
  if (mimeType === undefined) return '.bin';
  const normalized = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  return MIME_EXTENSIONS[normalized] ?? '.bin';
}

function fileSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 内容寻址的本地图片仓库：同一字节内容只写一次，文件权限 0600。 */
export class RunStepMediaStore {
  readonly #dir: string;
  readonly #seen = new Set<string>();
  #imagesWritten = 0;
  #imageBytes = 0;

  constructor(paths: AppPaths) {
    this.#dir = runStepMediaDir(paths);
  }

  persist(image: { mimeType?: string; base64: string }): { localPath?: string } {
    const cleaned = image.base64.replace(/\s+/g, '');
    if (cleaned.length === 0) return {};
    const bytes = Buffer.from(cleaned, 'base64');
    if (bytes.length === 0) return {};
    const digest = createHash('sha256').update(bytes).digest('hex');
    const fileName = `${digest}${extensionForMime(image.mimeType)}`;
    const absolute = path.join(this.#dir, fileName);
    if (!this.#seen.has(fileName)) {
      let complete = false;
      try {
        complete = existsSync(absolute) && statSync(absolute).size === bytes.length;
      } catch {
        complete = false;
      }
      if (!complete) {
        mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
        const temp = `${absolute}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
        try {
          writeFileSync(temp, bytes, { mode: 0o600 });
          renameSync(temp, absolute);
          this.#imagesWritten += 1;
          this.#imageBytes += bytes.length;
        } catch (error) {
          rmSync(temp, { force: true });
          throw error;
        }
      }
      // 只有文件确定完整在磁盘上才记入 seen：写失败后同图后续出现仍会重试并上抛。
      this.#seen.add(fileName);
    }
    return { localPath: `media/run-steps/${fileName}` };
  }

  get stats(): { uniqueImages: number; imagesWritten: number; imageBytes: number } {
    return {
      uniqueImages: this.#seen.size,
      imagesWritten: this.#imagesWritten,
      imageBytes: this.#imageBytes,
    };
  }
}

async function hasMigrationMarker(mainDb: Database): Promise<boolean> {
  const row = await mainDb
    .prepare('select value_json from settings where key = ?')
    .get<{ value_json: string }>(MIGRATION_MARKER_KEY);
  if (row === undefined) return false;
  try {
    return (JSON.parse(row.value_json) as { done?: unknown }).done === true;
  } catch {
    return false;
  }
}

async function writeMigrationMarker(
  mainDb: Database,
  summary: EmbeddedMediaMigrationSummary,
  done: boolean,
): Promise<void> {
  await mainDb
    .prepare(
      'insert into settings (key, value_json, updated_at) values (?, ?, ?) ' +
        'on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at',
    )
    .run(MIGRATION_MARKER_KEY, JSON.stringify({ done, version: 1, ...summary }), Date.now());
}

const IMAGE_BLOCK_HINT = /"type"\s*:\s*"(?:image|image_url|input_image)"/;
const INLINE_IMAGE_HINT = /"(?:inlineData|inline_data)"\s*:/;
const LOCAL_PAYLOAD_HINT = /^\s*\{\s*"localPayload"\s*:/;

function needsImageExtraction(payloadJson: string): boolean {
  return IMAGE_BLOCK_HINT.test(payloadJson) || INLINE_IMAGE_HINT.test(payloadJson);
}

function isAlreadyOffloaded(payloadJson: string): boolean {
  if (!LOCAL_PAYLOAD_HINT.test(payloadJson)) return false;
  try {
    return isStoredRequestPayloadRef(JSON.parse(payloadJson));
  } catch {
    return false;
  }
}

async function migrateRequestSteps(
  runsDb: Database,
  imageStore: RunStepMediaStore,
  requestStore: RunRequestPayloadStore,
  logger: Pick<CoreLogger, 'info' | 'warn'> | undefined,
): Promise<{ migratedRows: number; errors: number }> {
  const ids = await runsDb
    .prepare("select id from run_steps where type = 'request' order by id")
    .all<{ id: string }>();
  if (ids.length === 0) return { migratedRows: 0, errors: 0 };
  const selectPayload = runsDb.prepare('select payload_json from run_steps where id = ?');
  let migratedRows = 0;
  let errors = 0;
  let processed = 0;
  let pending: Array<{ id: string; payloadJson: string }> = [];
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    await runsDb.transaction(
      async (tx) => {
        const update = tx.prepare('update run_steps set payload_json = ? where id = ?');
        for (const row of batch) await update.run(row.payloadJson, row.id);
      },
      { mode: 'immediate' },
    );
  };
  for (const { id } of ids) {
    processed += 1;
    const row = await selectPayload.get<{ payload_json: string }>(id);
    if (row !== undefined && !isAlreadyOffloaded(row.payload_json)) {
      try {
        let payloadToStore = row.payload_json;
        if (needsImageExtraction(row.payload_json)) {
          const parsed = JSON.parse(row.payload_json) as unknown;
          const next = stripImageBlocks(parsed, {
            persistImage: (image) => {
              const stored = imageStore.persist(image);
              if (stored.localPath === undefined && image.base64.length > 0) {
                throw new Error('image local write returned no path');
              }
              return stored;
            },
          });
          payloadToStore = JSON.stringify(next);
        }
        const localPath = requestStore.write(id, payloadToStore);
        if (localPath !== null) {
          const ref: StoredRequestPayloadRef = { localPayload: { path: localPath } };
          pending.push({ id, payloadJson: JSON.stringify(ref) });
          migratedRows += 1;
        } else {
          errors += 1;
          logger?.warn({ stepId: id }, 'run request payload local write failed');
        }
      } catch (error) {
        errors += 1;
        logger?.warn(
          { stepId: id, error: errorText(error) },
          'run request payload migration skipped unreadable step',
        );
      }
    }
    if (pending.length >= REQUEST_UPDATE_BATCH) await flush();
    if (processed % PROGRESS_LOG_EVERY === 0) {
      logger?.info(
        { processed, total: ids.length, migratedRows, errors },
        'run request payload migration progress',
      );
    }
  }
  await flush();
  return { migratedRows, errors };
}

async function migrateMessagePayloads(
  mainDb: Database,
): Promise<{ migratedRows: number; errors: number }> {
  const ids = await mainDb
    .prepare(
      "select id from messages where instr(content_json, 'data:') > 0 and instr(content_json, 'base64,') > 0 order by id",
    )
    .all<{ id: string }>();
  if (ids.length === 0) return { migratedRows: 0, errors: 0 };
  const selectRow = mainDb.prepare(
    'select conversation_id, kind, status, content_json from messages where id = ?',
  );
  let migratedRows = 0;
  let errors = 0;
  let pending: Array<{
    id: string;
    conversationId: string;
    contentJson: string;
    ftsText: string | null;
  }> = [];
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    await mainDb.transaction(
      async (tx) => {
        const update = tx.prepare('update messages set content_json = ? where id = ?');
        const deleteFts = tx.prepare('delete from messages_fts where message_id = ?');
        const insertFts = tx.prepare(
          'insert into messages_fts (segmented_text, message_id, conversation_id) values (?, ?, ?)',
        );
        for (const row of batch) {
          await update.run(row.contentJson, row.id);
          await deleteFts.run(row.id);
          if (row.ftsText !== null && row.ftsText.length > 0) {
            await insertFts.run(segmentForFts(row.ftsText), row.id, row.conversationId);
          }
        }
      },
      { mode: 'immediate' },
    );
  };
  for (const { id } of ids) {
    const row = await selectRow.get<{
      conversation_id: string;
      kind: string;
      status: string;
      content_json: string;
    }>(id);
    if (row === undefined) continue;
    try {
      const parsed = JSON.parse(row.content_json) as unknown;
      const sanitized = stripEmbeddedDataUrisDeepWithChange(parsed);
      if (sanitized.changed) {
        const ftsText =
          row.status !== 'recalled' && (row.kind === 'text' || row.kind === 'task_event')
            ? typeof (sanitized.payload as { text?: unknown } | null)?.text === 'string'
              ? String((sanitized.payload as { text: string }).text)
              : ''
            : null;
        pending.push({
          id,
          conversationId: row.conversation_id,
          contentJson: JSON.stringify(sanitized.payload),
          ftsText,
        });
        migratedRows += 1;
      }
    } catch {
      errors += 1;
    }
    if (pending.length >= REQUEST_UPDATE_BATCH) await flush();
  }
  await flush();
  return { migratedRows, errors };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WIDGET_POSTER_MAX_CHARS = 4_000_000;

function isPngBase64(value: string): boolean {
  if (value.length === 0 || value.length > WIDGET_POSTER_MAX_CHARS) return false;
  try {
    return Buffer.from(value.slice(0, 16), 'base64').subarray(0, 8).equals(PNG_SIGNATURE);
  } catch {
    return false;
  }
}

async function migrateWidgetPosters(
  mainDb: Database,
  paths: AppPaths,
): Promise<{ migratedRows: number; errors: number }> {
  const rows = await mainDb
    .prepare(
      "select widget_id, version, poster_png from widget_versions where poster_png is not null and poster_png not like 'media/widget-posters/%'",
    )
    .all<{ widget_id: string; version: number; poster_png: string }>();
  let migratedRows = 0;
  let errors = 0;
  for (const row of rows) {
    if (!isPngBase64(row.poster_png)) continue;
    const localPath = storeWidgetPosterFile(paths, row.poster_png);
    if (localPath === null) {
      errors += 1;
      continue;
    }
    // (storeWidgetPosterFile validates base64 PNG bytes before writing; callers
    // already validated signature above.)
    await mainDb
      .prepare('update widget_versions set poster_png = ? where widget_id = ? and version = ?')
      .run(localPath, row.widget_id, row.version);
    migratedRows += 1;
  }
  return { migratedRows, errors };
}

export async function migrateEmbeddedMediaAtStartup(options: {
  paths: AppPaths;
  mainDb: Database;
  runsDb: Database;
  logger?: Pick<CoreLogger, 'info' | 'warn'> | undefined;
}): Promise<EmbeddedMediaMigrationSummary | null> {
  const { paths, mainDb, runsDb, logger } = options;
  // 本地文件地址只适用于桌面 SQLite 数据目录；其它宿主（团队服务端）走各自迁移。
  if (mainDb.dialect !== 'sqlite' || runsDb.dialect !== 'sqlite') return null;
  if (await hasMigrationMarker(mainDb)) {
    // 主迁移完成后仍可能出现新的内联旧格式海报（例如写本地文件失败时回退内联），
    // 这里做一次轻量补迁（只有 widget_versions 一张小表的查询）。
    try {
      const posters = await migrateWidgetPosters(mainDb, paths);
      if (posters.migratedRows > 0) {
        logger?.info(
          { migratedWidgetPosters: posters.migratedRows },
          'migrated remaining inline widget posters',
        );
      }
      await cleanupUnreferencedWidgetPosters(mainDb, paths);
    } catch (error) {
      logger?.warn(
        { error: errorText(error) },
        'inline widget poster recheck failed; will retry on next start',
      );
    }
    return null;
  }

  const startedAt = Date.now();
  const runsBytesBefore = fileSize(paths.runsDbPath);
  const imageStore = new RunStepMediaStore(paths);
  const requestStore = new RunRequestPayloadStore(paths);
  logger?.info({ runsBytes: runsBytesBefore }, 'run request payload migration started');

  const requests = await migrateRequestSteps(runsDb, imageStore, requestStore, logger);
  const messages = await migrateMessagePayloads(mainDb);
  const posters = await migrateWidgetPosters(mainDb, paths);

  let vacuumErrors = 0;
  const hasRequestRows =
    (await runsDb
      .prepare("select 1 as present from run_steps where type = 'request' limit 1")
      .get()) !== undefined;
  if (hasRequestRows) {
    try {
      await runsDb.exec('VACUUM');
      await runsDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      vacuumErrors += 1;
      logger?.warn(
        { error: errorText(error) },
        'run request payload migration written but VACUUM failed',
      );
    }
  }

  if (messages.migratedRows > 0 || posters.migratedRows > 0) {
    try {
      await mainDb.exec('VACUUM');
      await mainDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      vacuumErrors += 1;
      logger?.warn({ error: errorText(error) }, 'main db VACUUM after media migration failed');
    }
  }

  const durationMs = Date.now() - startedAt;
  const runsBytesAfter = fileSize(paths.runsDbPath);
  const errors = requests.errors + messages.errors + posters.errors + vacuumErrors;
  const summary: EmbeddedMediaMigrationSummary = {
    migratedRequestRows: requests.migratedRows,
    migratedMessageRows: messages.migratedRows,
    migratedWidgetPosters: posters.migratedRows,
    ...imageStore.stats,
    errors,
    runsBytesBefore,
    runsBytesAfter,
    durationMs,
  };
  const done = errors === 0;
  await writeMigrationMarker(mainDb, summary, done);
  if (!done) {
    logger?.warn(
      { errors, summary },
      'run request payload migration incomplete; will retry on next start',
    );
  }
  logger?.info(summary, 'run request payload migration finished');
  return summary;
}
