import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { rmSync } from '../infra/fs-rm.js';
import path from 'node:path';
import { AppError, newId, type Attachment } from '@kepcup/shared';
import type { AppPaths } from '../infra/paths.js';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';

/** Per-attachment byte ceiling (upload rejects larger payloads). */
export const MAX_ATTACHMENT_BYTES = 30_000_000;

/**
 * 未绑定（message_id 为空）附件的存活期。上传后到随消息发出之间的 chip 可跨重启
 * 留在输入框草稿里，所以不能立刻回收；超过该期限仍没发出的视为被遗弃
 * （关闭应用、卸载草稿缓存、D86 前遗留的队列附件等），行与文件一起回收。
 */
export const UNBOUND_ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 磁盘上「没有任何行引用」的文件至少放过这么久才删（避开写文件与插行之间的窗口）。 */
export const ORPHAN_FILE_GRACE_MS = 24 * 60 * 60 * 1000;

export interface AttachmentSweepResult {
  /** 回收的过期未绑定附件行数。 */
  expiredRows: number;
  /** 删除的、不再被任何行引用的文件数。 */
  orphanFiles: number;
  /** 上述两类回收的字节数（行的 size + 孤儿文件大小）。 */
  freedBytes: number;
}

export interface AttachmentStatusEntry {
  id: string;
  state: 'pending' | 'sent' | 'missing';
}

interface AttachmentRow {
  id: string;
  conversation_id: string;
  message_id: string | null;
  file_name: string;
  mime: string;
  size: number;
  sha256: string;
  rel_path: string;
  created_at: number;
}

function rowToAttachment(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    fileName: row.file_name,
    mime: row.mime,
    size: row.size,
    sha256: row.sha256,
    relPath: row.rel_path,
    createdAt: row.created_at,
  };
}

/**
 * Conversation-scoped attachments stored under
 * `{home}/conversations/{conversationId}/attachments/`.
 */
export class AttachmentsService {
  readonly #db: Database;
  readonly #paths: AppPaths;
  readonly #clock: Clock;
  readonly #logger: CoreLogger | undefined;

  constructor(deps: {
    db: Database;
    paths: AppPaths;
    clock: Clock;
    /** Receives file deletions that failed after their rows were committed; silent when omitted. */
    logger?: CoreLogger | undefined;
  }) {
    this.#db = deps.db;
    this.#paths = deps.paths;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
  }

  #conversationDir(conversationId: string): string {
    return path.join(this.#paths.home, 'conversations', conversationId, 'attachments');
  }

  absolutePath(attachment: Attachment): string {
    return path.join(
      this.#paths.home,
      'conversations',
      attachment.conversationId,
      'attachments',
      attachment.relPath,
    );
  }

  async upload(
    input: {
      conversationId: string;
      fileName: string;
      mime: string;
      bytes: Buffer;
    },
    db: Database = this.#db,
  ): Promise<Attachment> {
    if (input.bytes.length === 0) {
      throw new AppError('INVALID_INPUT', 'Attachment is empty');
    }
    if (input.bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new AppError('INVALID_INPUT', 'Attachment exceeds the size limit');
    }
    const id = newId('att');
    const now = this.#clock.now();
    const safeName = path.basename(input.fileName).replace(/[^\p{L}\p{N}._-]+/gu, '_');
    const relPath = `${id}_${safeName}`;
    const dir = this.#conversationDir(input.conversationId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, relPath), input.bytes, { mode: 0o600 });

    await db
      .prepare(
        'insert into attachments (id, conversation_id, message_id, file_name, mime, size, sha256, rel_path, created_at) values (?, ?, NULL, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        input.conversationId,
        safeName,
        input.mime,
        input.bytes.length,
        createHash('sha256').update(input.bytes).digest('hex'),
        relPath,
        now,
      );
    return await this.getOrThrow(id, db);
  }

  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async get(id: string, db: Database = this.#db): Promise<Attachment | null> {
    const row = (await db.prepare('select * from attachments where id = ?').get(id)) as
      AttachmentRow | undefined;
    return row ? rowToAttachment(row) : null;
  }

  /**
   * 批量存在性查询（输入框草稿水合 / 发送失败后判因用，一次往返，不读字节）：
   * - `pending`：属于该对话、尚未随消息发出、文件仍在——chip 可继续使用；
   * - `sent`：已绑定消息（多半是上一次发送 core 已受理而响应丢失）；
   * - `missing`：行不存在 / 不属于该对话 / 文件已被清理（过期回收、手动删除）。
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async statusOf(
    ids: readonly string[],
    conversationId: string,
    db: Database = this.#db,
  ): Promise<AttachmentStatusEntry[]> {
    const select = db.prepare('select * from attachments where id = ?');
    // Lookups are read-only, so they are issued together instead of one after the other.
    return await Promise.all(
      ids.map(async (id): Promise<AttachmentStatusEntry> => {
        const row = (await select.get(id)) as AttachmentRow | undefined;
        if (!row || row.conversation_id !== conversationId) {
          return { id, state: 'missing' as const };
        }
        if (row.message_id !== null) return { id, state: 'sent' as const };
        try {
          statSync(this.absolutePath(rowToAttachment(row)));
        } catch {
          return { id, state: 'missing' as const };
        }
        return { id, state: 'pending' as const };
      }),
    );
  }

  async getOrThrow(id: string, db: Database = this.#db): Promise<Attachment> {
    const att = await this.get(id, db);
    if (!att) throw new AppError('NOT_FOUND', `Attachment ${id} does not exist`);
    return att;
  }

  readBytes(attachment: Attachment): Buffer {
    return readFileSync(this.absolutePath(attachment));
  }

  /**
   * Re-links bot-generated attachments to the message they belong to.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async attachToMessage(
    attachmentIds: string[],
    messageId: string,
    db: Database = this.#db,
  ): Promise<void> {
    await db.transaction(
      async (tx) => {
        for (const id of attachmentIds) {
          await tx.prepare('update attachments set message_id = ? where id = ?').run(messageId, id);
        }
      },
      { mode: 'immediate' },
    );
  }

  /**
   * 校验附件归属并把无主的上传挂到随发消息上（messages.send 直发，
   * docs/design/20-conversation-media.md）：必须属于本对话且尚未挂消息。
   * 在调用方的事务内执行（与消息落库同事务）。
   *
   * The caller must pass its own `tx` as `db`: without it these statements run
   * outside the caller's transaction.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async claimForMessage(
    attachmentIds: string[],
    conversationId: string,
    messageId: string,
    db: Database = this.#db,
  ): Promise<void> {
    for (const id of attachmentIds) {
      const row = (await db.prepare('select * from attachments where id = ?').get(id)) as
        AttachmentRow | undefined;
      if (!row || row.conversation_id !== conversationId) {
        throw new AppError('INVALID_INPUT', `附件 ${id} 不存在或不属于当前对话`);
      }
      if (row.message_id !== null) {
        throw new AppError('INVALID_INPUT', `附件 ${id} 已被占用`);
      }
      await db.prepare('update attachments set message_id = ? where id = ?').run(messageId, id);
    }
  }

  /**
   * 移除未发送的附件（上传后尚未随消息发出的 chip）：行与文件一起删。
   * 已随消息发出的附件（message_id 非空）不可移除——消息内容属对话历史。
   */
  async detach(id: string, db: Database = this.#db): Promise<void> {
    const attachment = await this.getOrThrow(id, db);
    if (attachment.messageId !== null) {
      throw new AppError('INVALID_INPUT', '附件已随消息发出，不能移除');
    }
    await db.transaction(
      async (tx) => {
        await tx.prepare('delete from attachments where id = ?').run(id);
      },
      { mode: 'immediate' },
    );
    this.#deleteFile(attachment);
  }

  /**
   * 孤儿附件回收（启动时调用，best-effort）。保守两步，且都只碰「确定没人用」的：
   * 1. 删除 message_id 为空且创建超过 UNBOUND_ATTACHMENT_TTL_MS 的行及其文件——
   *    未过期的正常上传（输入框里的 chip）不动；已绑定消息的附件永远不动。
   * 2. 扫描 `conversations/<id>/attachments/` 下的普通文件，删除没有任何 attachments
   * 行引用、且 mtime 早于 ORPHAN_FILE_GRACE_MS 的文件（崩溃遗留、步骤 1 删行后
   * 的残余、已删会话的残留）。不跟随符号链接，不删目录。
   *
   * Step 1 deletes rows only inside its transaction; the files go once it has
   * committed, so a rollback never leaves a live row without its file. A crash
   * between commit and unlink leaves an unreferenced file that step 2 (or the
   * next sweep) collects as an orphan.
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async sweepOrphans(db: Database = this.#db): Promise<AttachmentSweepResult> {
    const now = this.#clock.now();
    const result: AttachmentSweepResult = { expiredRows: 0, orphanFiles: 0, freedBytes: 0 };

    // 共享草稿里仍被引用的附件不算孤儿（D120）：草稿可能长期未发送，7 天 TTL
    // 不能把用户正在写的内容附件清掉。旧库没有该表时跳过。一次读完草稿引用，
    // 按会话建集合——避免每个过期行都重新解析全部草稿 JSON（审查 P3）。
    // PostgreSQL has no sqlite_master; `to_regclass` resolves the name through
    // search_path and returns NULL when the migration has not created it.
    const hasDraftTable =
      db.dialect === 'postgres'
        ? ((
            (await db.prepare('select to_regclass(?) as name').get('composer_drafts')) as
              { name: string | null } | undefined
          )?.name ?? null) !== null
        : (await db
            .prepare(
              "select 1 from sqlite_master where type = 'table' and name = 'composer_drafts'",
            )
            .get()) !== undefined;
    const draftRefs = new Map<string, Set<string>>();
    if (hasDraftTable) {
      const rows = (await db
        .prepare('select conversation_id, attachments_json from composer_drafts')
        .all()) as Array<{ conversation_id: string; attachments_json: string }>;
      for (const row of rows) {
        let list: unknown;
        try {
          list = JSON.parse(row.attachments_json);
        } catch {
          continue;
        }
        if (!Array.isArray(list)) continue;
        const ids = draftRefs.get(row.conversation_id) ?? new Set<string>();
        for (const item of list) {
          const id = (item as { attachmentId?: unknown } | null)?.attachmentId;
          if (typeof id === 'string' && id.length > 0) ids.add(id);
        }
        draftRefs.set(row.conversation_id, ids);
      }
    }
    const expiredRaw = (await db
      .prepare(
        'select * from attachments where message_id is null and created_at < ? order by created_at',
      )
      .all(now - UNBOUND_ATTACHMENT_TTL_MS)) as AttachmentRow[];
    const expired = expiredRaw.filter((row) => !draftRefs.get(row.conversation_id)?.has(row.id));
    if (expired.length > 0) {
      // Rows only; the files are removed once the transaction has committed.
      const removed = await db.transaction(
        async (tx) => {
          const removed: Attachment[] = [];
          for (const row of expired) {
            // 再次带上 message_id is null：并发的 claim 把它绑走则不删。
            const info = await tx
              .prepare('delete from attachments where id = ? and message_id is null')
              .run(row.id);
            if (info.changes === 0) continue;
            removed.push(rowToAttachment(row));
          }
          return removed;
        },
        { mode: 'immediate' },
      );
      for (const attachment of removed) {
        result.expiredRows += 1;
        result.freedBytes += attachment.size;
        this.#deleteFile(attachment);
      }
    }

    const conversationsRoot = path.join(this.#paths.home, 'conversations');
    let conversationDirs: string[];
    try {
      conversationDirs = readdirSync(conversationsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return result;
    }
    const referenced = db.prepare('select rel_path from attachments where conversation_id = ?');
    for (const conversationId of conversationDirs) {
      const dir = this.#conversationDir(conversationId);
      let files: string[];
      try {
        files = readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name);
      } catch {
        continue;
      }
      if (files.length === 0) continue;
      const known = new Set(
        ((await referenced.all(conversationId)) as Array<{ rel_path: string }>).map(
          (row) => row.rel_path,
        ),
      );
      for (const name of files) {
        if (known.has(name)) continue;
        const target = path.join(dir, name);
        try {
          const stat = statSync(target);
          if (now - stat.mtimeMs < ORPHAN_FILE_GRACE_MS) continue;
          rmSync(target, { force: true });
          result.orphanFiles += 1;
          result.freedBytes += stat.size;
        } catch {
          // 单个文件删不了不影响其余。
        }
      }
    }
    return result;
  }

  #deleteFile(attachment: Attachment): void {
    try {
      // `force` tolerates a file that is already gone (directory cleaned by hand).
      rmSync(this.absolutePath(attachment), { force: true });
    } catch (error) {
      // The row is deleted and committed either way; a file that stays behind is
      // picked up by the next sweep as an orphan.
      this.#logger?.warn(
        {
          attachmentId: attachment.id,
          conversationId: attachment.conversationId,
          error: error instanceof Error ? error.message : String(error),
        },
        'attachment file could not be removed after its row was deleted',
      );
    }
  }

  /** Removes the conversation's attachment storage directory (row deletion
   * happens through the messages/conversations cascade). */
  deleteConversationFiles(conversationId: string): void {
    rmSync(path.join(this.#paths.home, 'conversations', conversationId), {
      recursive: true,
      force: true,
    });
  }
}
