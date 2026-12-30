import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ChatAccountManager,
  ChatStore,
  ChatStoreError,
  MemoryChatKeyStore,
  SafeStorageChatKeyStore,
  SecureBridgeChatKeyStore,
  chatAccountPaths,
  hasPlaintextSqliteHeader,
  migrateDatabase,
  openEncryptedDatabase,
  type SafeStorageLike,
} from '../src/index.js';
import {
  FIXED_ISO,
  makeClock,
  makeRandomBytes,
  makeTempDir,
  serverConversation,
  serverMessage,
} from './helpers.js';

function fakeSafeStorage(available = true): SafeStorageLike {
  const mask = 0xa5;
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText) => Buffer.from(Buffer.from(plainText, 'utf8').map((b) => b ^ mask)),
    decryptString: (encrypted) =>
      Buffer.from(Buffer.from(encrypted).map((b) => b ^ mask)).toString('utf8'),
  };
}

function containsBytes(file: string, needle: Buffer): boolean {
  if (!existsSync(file)) return false;
  return readFileSync(file).includes(needle);
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

describe('encrypted chat.db', () => {
  it('creates an encrypted database (no plaintext SQLite header, encrypted WAL) with 0600/0700 permissions', async () => {
    const temp = makeTempDir();
    try {
      const keyStore = new MemoryChatKeyStore();
      const clock = makeClock();
      const store = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-a',
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(3),
      });
      await store.open();
      store.upsertConversation(serverConversation('conv-1'));
      const marker = 'SUPERSECRET_MESSAGE_TEXT_'.repeat(40);
      store.sendTextMessage('conv-1', { text: marker });

      const paths = store.paths;
      expect(existsSync(paths.dbFile)).toBe(true);
      expect(hasPlaintextSqliteHeader(paths.dbFile)).toBe(false);
      expect(existsSync(paths.dbWalFile)).toBe(true);
      // WAL 页内容也加密：正文两进制不出现，且不是明文 SQLite 头。
      expect(containsBytes(paths.dbWalFile, Buffer.from(marker))).toBe(false);
      expect(containsBytes(paths.dbFile, Buffer.from(marker))).toBe(false);
      expect(readFileSync(paths.dbWalFile).subarray(0, 16).toString('latin1')).not.toContain(
        'SQLite format 3',
      );

      // POSIX 权限位：目录 0700，库 / wal / shm 0600。
      if (process.platform !== 'win32') {
        expect(statSync(paths.accountDir).mode & 0o777).toBe(0o700);
        expect(statSync(paths.attachmentsDir).mode & 0o777).toBe(0o700);
        expect(statSync(paths.dbFile).mode & 0o777).toBe(0o600);
        expect(statSync(paths.dbWalFile).mode & 0o777).toBe(0o600);
      }

      store.close();
      // 关闭时 TRUNCATE checkpoint，WAL/SHM 清掉。
      expect(existsSync(paths.dbWalFile)).toBe(false);
      expect(existsSync(paths.dbShmFile)).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('keeps the 32-byte key out of disk files and logs; clearLocalData deletes key and files', async () => {
    const temp = makeTempDir();
    try {
      const logs: string[] = [];
      const keyStore = new MemoryChatKeyStore();
      const clock = makeClock();
      const store = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-key',
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(7),
        log: (message, error) => logs.push(`${message} ${String(error ?? '')}`),
      });
      await store.open();
      const key = keyStore.peek('user-key');
      expect(key).not.toBeNull();
      const hexNeedle = Buffer.from(Buffer.from(key!).toString('hex'), 'utf8');
      const rawNeedle = Buffer.from(key!);
      store.upsertConversation(serverConversation('conv-key'));
      store.sendTextMessage('conv-key', { text: 'hello' });
      store.close();
      for (const file of walkFiles(temp.dir)) {
        expect(containsBytes(file, hexNeedle)).toBe(false);
        expect(containsBytes(file, rawNeedle)).toBe(false);
      }
      expect(logs.join('\n')).not.toContain(Buffer.from(key!).toString('hex'));

      await store.clearLocalData();
      expect(existsSync(store.paths.accountDir)).toBe(false);
      expect(keyStore.hasKey('user-key')).toBe(false);

      // 清除后重新打开会生成新密钥与新库。
      const store2 = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-key',
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(99),
      });
      await store2.open();
      const newKey = keyStore.peek('user-key');
      expect(newKey).not.toBeNull();
      expect(Buffer.from(newKey!).equals(Buffer.from(key!))).toBe(false);
      expect(store2.getConversations()).toHaveLength(0);
      store2.close();
    } finally {
      temp.cleanup();
    }
  });

  it('refuses to open an existing database without a key, or with the wrong key', async () => {
    const temp = makeTempDir();
    try {
      const clock = makeClock();
      const keyStore = new MemoryChatKeyStore();
      const store = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-x',
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(1),
      });
      await store.open();
      store.upsertConversation(serverConversation('conv-x'));
      const key = keyStore.peek('user-x')!;
      store.close();

      // 无密钥：绝不悄悄新建密钥 / 重建库。
      await keyStore.deleteKey('user-x');
      const missingKeyStore = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-x',
        keyStore,
        now: clock.now,
      });
      await expect(missingKeyStore.open()).rejects.toMatchObject({ code: 'CHAT_KEY_MISSING' });

      // 错误密钥：无法解密。
      const wrongStore = new MemoryChatKeyStore();
      await wrongStore.setKey('user-x', new Uint8Array(32).fill(0x42));
      const wrongKeyStore = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-x',
        keyStore: wrongStore,
        now: clock.now,
      });
      await expect(wrongKeyStore.open()).rejects.toMatchObject({ code: 'CHAT_DB_UNREADABLE' });

      // 正确密钥可以打开。
      const goodStore = new MemoryChatKeyStore();
      await goodStore.setKey('user-x', key);
      const reopened = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-x',
        keyStore: goodStore,
        now: clock.now,
      });
      await reopened.open();
      expect(reopened.getConversations()).toHaveLength(1);
      reopened.close();
    } finally {
      temp.cleanup();
    }
  });

  it('migrations are idempotent on both new and reopened databases, never store BLOB columns', async () => {
    const temp = makeTempDir();
    try {
      const keyStore = new MemoryChatKeyStore();
      const clock = makeClock();
      const options = {
        baseDir: temp.dir,
        accountId: 'user-mig',
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(5),
      };
      const first = new ChatStore(options);
      await first.open();
      expect(first.listTables()).toEqual(
        expect.arrayContaining([
          'local_meta',
          'conversations',
          'members',
          'messages',
          'attachments',
          'outbox',
          'pending_actions',
          'attachment_variants',
        ]),
      );
      first.upsertConversation(serverConversation('conv-mig'));
      first.sendTextMessage('conv-mig', { text: '保留消息' });
      const conversations = first.getConversations();
      expect(conversations).toHaveLength(1);
      first.close();

      const second = new ChatStore(options);
      await second.open();
      expect(second.getConversations()).toHaveLength(1);
      expect(second.listMessages('conv-mig').items).toHaveLength(1);
      second.close();

      // 库结构：无 BLOB 列，user_version 正确。
      const key = keyStore.peek('user-mig')!;
      const raw = openEncryptedDatabase(chatAccountPaths(temp.dir, 'user-mig').dbFile, key);
      try {
        expect(raw.pragma('user_version', { simple: true })).toBe(3);
        for (const table of [
          'local_meta',
          'conversations',
          'members',
          'messages',
          'attachments',
          'outbox',
          'pending_actions',
        ]) {
          const columns = raw.prepare(`pragma table_info(${table})`).all() as Array<{
            type: string;
          }>;
          expect(columns.length).toBeGreaterThan(0);
          for (const column of columns) {
            expect(column.type.toUpperCase()).not.toContain('BLOB');
          }
        }
      } finally {
        raw.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('upgrades an old schema via linear user_version migrations with encrypted backup', async () => {
    const temp = makeTempDir();
    try {
      const dbPath = path.join(temp.dir, 'legacy.db');
      const backupPath = path.join(temp.dir, 'legacy.db.bak');
      const key = new Uint8Array(32).fill(0x11);
      const db = openEncryptedDatabase(dbPath, key);
      try {
        const v1 = {
          version: 1,
          up(d: { exec(sql: string): unknown }) {
            d.exec('create table legacy(id text primary key)');
          },
        };
        const v2 = {
          version: 2,
          up(d: { exec(sql: string): unknown }) {
            d.exec('alter table legacy add column label text');
          },
        };
        expect(migrateDatabase(db, { migrations: [v1] })).toBe(1);
        db.prepare('insert into legacy(id) values (?)').run('row-1');
        // 旧库升级：v1 → v2，先备份（仍为加密库）。
        expect(migrateDatabase(db, { migrations: [v1, v2], dbBackupPath: backupPath })).toBe(2);
        expect(existsSync(backupPath)).toBe(true);
        expect(hasPlaintextSqliteHeader(backupPath)).toBe(false);
        const columnNames = (
          db.prepare('pragma table_info(legacy)').all() as Array<{ name: string }>
        ).map((row) => row.name);
        expect(columnNames).toContain('label');
        expect((db.prepare('select count(*) as n from legacy').get() as { n: number }).n).toBe(1);
        // 幂等：重复迁移不改动版本与数据。
        expect(migrateDatabase(db, { migrations: [v1, v2], dbBackupPath: backupPath })).toBe(2);
        // 版本高于支持范围拒绝打开。
        db.pragma('user_version = 99');
        expect(() => migrateDatabase(db)).toThrow(ChatStoreError);
      } finally {
        db.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('stores message text/metadata only (attachments are files, chat.db stays small)', async () => {
    const temp = makeTempDir();
    try {
      const keyStore = new MemoryChatKeyStore();
      const clock = makeClock(Date.parse(FIXED_ISO));
      const store = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-blob',
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(11),
      });
      await store.open();
      store.upsertConversation(serverConversation('conv-blob'));
      const binary = new Uint8Array(1024 * 1024);
      for (let i = 0; i < binary.length; i += 1) binary[i] = (i * 13) & 0xff;
      const { attachment } = store.sendAttachmentMessage('conv-blob', {
        fileName: 'big.bin',
        messageType: 'file',
        bytes: binary,
      });
      expect(attachment.localStatus).toBe('ready');
      expect(attachment.localRelPath).toMatch(/^attachments\/\d{4}\/\d{2}\//);
      expect(path.isAbsolute(attachment.localRelPath!)).toBe(false);
      const file = path.join(store.paths.accountDir, attachment.localRelPath!);
      expect(statSync(file).size).toBe(binary.byteLength);

      // 库文件大小远小于附件（不存二进制），表结构无 BLOB。
      store.close();
      const dbSize = statSync(store.paths.dbFile).size;
      expect(dbSize).toBeLessThan(binary.byteLength / 2);
    } finally {
      temp.cleanup();
    }
  });

  it('keeps unknown message types and system events as raw rows (no data dropped)', async () => {
    const temp = makeTempDir();
    try {
      const keyStore = new MemoryChatKeyStore();
      const store = new ChatStore({
        baseDir: temp.dir,
        accountId: 'user-unknown',
        keyStore,
        now: makeClock().now,
        randomBytes: makeRandomBytes(2),
      });
      await store.open();
      store.upsertConversation(serverConversation('conv-u'));
      store.applyServerMessage(
        serverMessage('conv-u', 1, { id: 'm-future', messageType: 'future_rich_card', text: '' }),
      );
      store.applyServerMessage(
        serverMessage('conv-u', 2, {
          id: 'm-sys',
          senderType: 'system',
          senderUserId: null,
          messageType: 'system',
          text: '',
          payload: { event: 'future_system_event', foo: 'bar' },
        }),
      );
      const items = store.listMessages('conv-u').items;
      const future = items.find((item) => item.messageId === 'm-future');
      const sys = items.find((item) => item.messageId === 'm-sys');
      expect(future?.messageType).toBe('future_rich_card');
      expect(sys?.payloadJson).toContain('future_system_event');
      store.close();
    } finally {
      temp.cleanup();
    }
  });

  it('isolates accounts physically; logout keeps cache; clearing one account leaves the other intact', async () => {
    const temp = makeTempDir();
    try {
      const keyStore = new MemoryChatKeyStore();
      const clock = makeClock();
      const manager = new ChatAccountManager({
        baseDir: temp.dir,
        keyStore,
        now: clock.now,
        randomBytes: makeRandomBytes(21),
      });
      const a = await manager.openAccount('acct-a');
      a.upsertConversation(serverConversation('conv-a'));
      a.sendTextMessage('conv-a', { text: 'only a' });
      await manager.openAccount('acct-b');
      const b = manager.requireCurrent();
      expect(b.getConversations()).toHaveLength(0);
      b.upsertConversation(serverConversation('conv-b'));
      b.sendTextMessage('conv-b', { text: 'only b' });
      expect(keyStore.peek('acct-a')).not.toBeNull();
      expect(keyStore.peek('acct-b')).not.toBeNull();
      expect(
        Buffer.from(keyStore.peek('acct-a')!).equals(Buffer.from(keyStore.peek('acct-b')!)),
      ).toBe(false);

      // 退出登录仅清内存，不删数据与密钥（重新登录同账号仍可读）。
      manager.logout();
      expect(keyStore.hasKey('acct-a')).toBe(true);
      const aAgain = await manager.openAccount('acct-a');
      expect(aAgain.getConversations().map((c) => c.conversationId)).toEqual(['conv-a']);
      expect(aAgain.listMessages('conv-a').items[0]?.body).toBe('only a');
      manager.logout();

      await manager.clearAccount('acct-a');
      expect(keyStore.hasKey('acct-a')).toBe(false);
      expect(existsSync(chatAccountPaths(temp.dir, 'acct-a').accountDir)).toBe(false);

      const bAgain = await manager.openAccount('acct-b');
      expect(bAgain.listMessages('conv-b').items[0]?.body).toBe('only b');
      bAgain.close();
    } finally {
      temp.cleanup();
    }
  });

  it('SafeStorageChatKeyStore encrypts key at rest, fails closed without safeStorage, and bridge adapter works', async () => {
    const temp = makeTempDir();
    try {
      const rawKey = new Uint8Array(32).fill(0x5a);
      const keyDir = path.join(temp.dir, 'keys');
      const safeKeyStore = new SafeStorageChatKeyStore({
        safeStorage: fakeSafeStorage(true),
        dir: keyDir,
      });
      expect(await safeKeyStore.getKey('u1')).toBeNull();
      await safeKeyStore.setKey('u1', rawKey);
      const keyFile = path.join(keyDir, 'u1.key');
      expect(existsSync(keyFile)).toBe(true);
      expect(containsBytes(keyFile, Buffer.from(Buffer.from(rawKey).toString('hex'), 'utf8'))).toBe(
        false,
      );
      expect(containsBytes(keyFile, Buffer.from(rawKey))).toBe(false);
      if (process.platform !== 'win32') {
        expect(statSync(keyFile).mode & 0o777).toBe(0o600);
        expect(statSync(keyDir).mode & 0o777).toBe(0o700);
      }
      expect(Buffer.from((await safeKeyStore.getKey('u1'))!).equals(Buffer.from(rawKey))).toBe(
        true,
      );
      await safeKeyStore.deleteKey('u1');
      expect(await safeKeyStore.getKey('u1')).toBeNull();

      const unavailable = new SafeStorageChatKeyStore({
        safeStorage: fakeSafeStorage(false),
        dir: keyDir,
      });
      await expect(unavailable.setKey('u2', rawKey)).rejects.toMatchObject({
        code: 'CHAT_KEYSTORE_UNAVAILABLE',
      });

      // 移动端 SecureStorageBridge 适配器（base64 存取，安全存储由原生插件提供）。
      const memoryBridge = new Map<string, string>();
      const bridgeStore = new SecureBridgeChatKeyStore({
        bridge: {
          getItem: async (key) => memoryBridge.get(key) ?? null,
          setItem: async (key, value) => {
            memoryBridge.set(key, value);
          },
          removeItem: async (key) => {
            memoryBridge.delete(key);
          },
        },
      });
      await bridgeStore.setKey('m1', rawKey);
      expect(Buffer.from((await bridgeStore.getKey('m1'))!).equals(Buffer.from(rawKey))).toBe(true);
      await bridgeStore.deleteKey('m1');
      expect(await bridgeStore.getKey('m1')).toBeNull();
    } finally {
      temp.cleanup();
    }
  });

  it('rejects invalid account ids when building account paths', () => {
    expect(() => chatAccountPaths('/tmp/base', '../evil')).toThrow(ChatStoreError);
    expect(() => chatAccountPaths('/tmp/base', 'a/b')).toThrow(ChatStoreError);
  });
});
