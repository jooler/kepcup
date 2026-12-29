import { chmodSync, copyFileSync } from 'node:fs';
import { ChatStoreError } from './errors.js';

/** better-sqlite3-multiple-ciphers 数据库句柄的结构面（避免循环依赖）。 */
export interface SqliteLike {
  pragma(source: string, options?: { simple?: boolean }): unknown;
  exec(source: string): unknown;
  prepare(source: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
  transaction<T>(fn: () => T): () => T;
  close(): unknown;
}

export interface ChatMigration {
  version: number;
  up(db: SqliteLike): void;
}

/**
 * 线性迁移：`PRAGMA user_version` 管理版本，旧库升级前备份 `chat.db.bak`
 * （同密钥加密文件，不落明文）。迁移脚本只增不改字段语义。
 */
export const CHAT_MIGRATIONS: readonly ChatMigration[] = [
  {
    version: 1,
    up(db) {
      db.exec(`
        create table local_meta (
          key text primary key,
          value text not null,
          updated_at integer not null
        );

        create table conversations (
          conversation_id text primary key,
          type text not null,
          title text not null default '',
          avatar_url text,
          owner_user_id text,
          announcement text,
          status text not null default 'active',
          last_seq integer not null default 0,
          last_message_at integer,
          last_message_id text,
          last_read_seq integer not null default 0,
          unread_count integer not null default 0,
          muted_until integer,
          synced_seq integer not null default 0,
          created_at integer not null,
          updated_at integer not null
        );
        create index idx_conversations_last_message
          on conversations(last_message_at desc, conversation_id desc);
        create index idx_conversations_status on conversations(status);

        create table members (
          conversation_id text not null,
          user_id text not null,
          role text not null default 'member',
          status text not null default 'active',
          display_name text,
          avatar_url text,
          last_read_seq integer not null default 0,
          joined_at integer,
          primary key (conversation_id, user_id)
        );

        create table messages (
          local_id text primary key,
          message_id text,
          client_msg_id text,
          conversation_id text not null,
          seq integer,
          sender_type text not null,
          sender_user_id text,
          sender_official_account_id text,
          message_type text not null,
          body text not null default '',
          payload_json text,
          reply_to_id text,
          attachment_id text,
          status text not null default 'sent'
            check (status in ('pending','sending','sent','failed')),
          error_code text,
          created_at_client integer not null,
          created_at_server integer,
          recalled_at integer,
          deleted_at integer,
          updated_at integer not null
        );
        create unique index idx_messages_message_id
          on messages(message_id) where message_id is not null;
        create unique index idx_messages_conv_seq
          on messages(conversation_id, seq) where seq is not null;
        create unique index idx_messages_sender_client
          on messages(sender_user_id, client_msg_id) where client_msg_id is not null;
        create index idx_messages_conv_seq_desc on messages(conversation_id, seq desc);
        create index idx_messages_conv_client_time
          on messages(conversation_id, created_at_client desc);
        create index idx_messages_pending on messages(status)
          where status in ('pending','sending','failed');

        create table attachments (
          attachment_id text primary key,
          conversation_id text not null,
          message_id text,
          file_name text not null,
          mime text not null,
          size_bytes integer not null,
          width integer,
          height integer,
          sha256 text not null,
          remote_status text not null default 'none'
            check (remote_status in ('none','uploading','uploaded','failed')),
          local_status text not null default 'none'
            check (local_status in ('none','downloading','ready','failed')),
          local_rel_path text,
          downloaded_bytes integer not null default 0,
          last_access_at integer,
          local_error text,
          created_at integer not null
        );
        create index idx_attachments_conversation on attachments(conversation_id);
        create index idx_attachments_local_lru on attachments(local_status, last_access_at);

        create table outbox (
          client_msg_id text primary key,
          conversation_id text not null,
          message_type text not null,
          body text not null default '',
          reply_to_id text,
          attachment_id text,
          attempt_count integer not null default 0,
          next_attempt_at integer not null,
          last_error text,
          created_at integer not null
        );
        create index idx_outbox_next_attempt on outbox(next_attempt_at);
        create index idx_outbox_attachment on outbox(attachment_id)
          where attachment_id is not null;

        create table pending_actions (
          id text primary key,
          action_type text not null,
          conversation_id text,
          payload_json text not null,
          attempt_count integer not null default 0,
          next_attempt_at integer not null,
          last_error text,
          created_at integer not null
        );
        create index idx_pending_actions_next_attempt on pending_actions(next_attempt_at);
      `);
    },
  },
  {
    version: 2,
    up(db) {
      // 阶段 B（Connect 真人 IM）：video / voice 消息、附件变体（thumb / preview）与
      // 服务端原图保留期元数据；本地缓存只增不删（不在客户端自动清理）。
      db.exec(`
        alter table messages add column duration_ms integer;

        alter table attachments add column media_type text
          check (media_type is null or media_type in ('image','video','audio','file'));
        alter table attachments add column variant_status text not null default 'none'
          check (variant_status in ('none','pending','ready','failed'));
        alter table attachments add column original_expires_at integer;
        alter table attachments add column original_deleted_at integer;
        alter table attachments add column thumb_mime text;
        alter table attachments add column thumb_size_bytes integer;
        alter table attachments add column thumb_width integer;
        alter table attachments add column thumb_height integer;
        alter table attachments add column preview_mime text;
        alter table attachments add column preview_size_bytes integer;
        alter table attachments add column preview_width integer;
        alter table attachments add column preview_height integer;

        alter table outbox add column payload_json text;

        create table attachment_variants (
          attachment_id text not null references attachments(attachment_id) on delete cascade,
          variant text not null check (variant in ('thumb','preview')),
          mime text,
          size_bytes integer,
          width integer,
          height integer,
          sha256 text,
          local_status text not null default 'none'
            check (local_status in ('none','downloading','ready','failed')),
          local_rel_path text,
          downloaded_bytes integer not null default 0,
          last_access_at integer,
          local_error text,
          created_at integer not null,
          primary key (attachment_id, variant)
        );
        create index idx_attachment_variants_lru
          on attachment_variants(local_status, last_access_at);
      `);
    },
  },
  {
    version: 3,
    up(db) {
      // 成员入群时的会话 seq 水位（新成员只看到入群后的新消息）。
      db.exec(`alter table members add column joined_seq integer`);
    },
  },
];

export interface MigrateOptions {
  migrations?: readonly ChatMigration[];
  dbBackupPath?: string;
}

export function currentSchemaVersion(db: SqliteLike): number {
  const raw = db.pragma('user_version', { simple: true });
  const version = typeof raw === 'number' ? raw : Number(raw ?? 0);
  return Number.isFinite(version) ? version : 0;
}

export function tableCount(db: SqliteLike): number {
  const row = db.prepare("select count(*) as n from sqlite_master where type = 'table'").get() as
    { n?: number } | undefined;
  return row?.n ?? 0;
}

/**
 * 迁移既有库（version < target）时先备份：checkpoint 后完整复制 `chat.db`
 * 为 `chat.db.bak`（同密钥加密），保证升级失败可回退。
 */
export function backupDatabaseFile(db: SqliteLike, backupPath: string): void {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // checkpoint 失败不阻断备份（主库仍可复制，可能缺少最新 WAL 页）。
  }
  try {
    copyFileSync(dbBackupSourcePath(backupPath), backupPath);
    try {
      chmodSync(backupPath, 0o600);
    } catch {
      // 非 POSIX 忽略。
    }
  } catch (error) {
    throw new ChatStoreError('CHAT_DB_OPEN_FAILED', '备份本地聊天库失败', { cause: error });
  }
}

function dbBackupSourcePath(backupPath: string): string {
  return backupPath.endsWith('.bak') ? backupPath.slice(0, -4) : `${backupPath}.db`;
}

export function migrateDatabase(db: SqliteLike, options: MigrateOptions = {}): number {
  const migrations = [...(options.migrations ?? CHAT_MIGRATIONS)].sort(
    (a, b) => a.version - b.version,
  );
  const target = migrations.reduce((max, item) => Math.max(max, item.version), 0);
  const current = currentSchemaVersion(db);
  if (current > target) {
    throw new ChatStoreError('CHAT_DB_VERSION_UNSUPPORTED', '本地聊天库版本高于当前客户端支持版本');
  }
  if (current === target) return current;
  if (current === 0 && tableCount(db) > 0) {
    throw new ChatStoreError('CHAT_DB_UNREADABLE', '本地聊天库缺少版本号，拒绝打开');
  }
  if (current > 0 && options.dbBackupPath !== undefined) {
    backupDatabaseFile(db, options.dbBackupPath);
  }
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    const run = db.transaction(() => {
      migration.up(db);
      db.pragma(`user_version = ${migration.version}`);
    });
    run();
  }
  return currentSchemaVersion(db);
}
