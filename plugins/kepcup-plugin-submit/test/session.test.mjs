import assert from 'node:assert/strict';
import { readFile, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CredentialStore,
  defaultStateDir,
  PendingUploadStore,
  phoneHash,
  withFileLock,
} from '../src/session.mjs';
import { PHONE, makeTempDir } from './helpers.mjs';

test('defaultStateDir honors KEPCUP_HOME and defaults to ~/.kepcup', () => {
  assert.equal(
    defaultStateDir({ KEPCUP_HOME: '/tmp/kepcup-home' }),
    path.join('/tmp/kepcup-home', 'plugin-data', 'io.kepcup', 'plugin-submit'),
  );
  assert.equal(
    defaultStateDir({}),
    path.join(os.homedir(), '.kepcup', 'plugin-data', 'io.kepcup', 'plugin-submit'),
  );
});

test('phoneHash is sha256-based and does not contain the phone', () => {
  const hash = phoneHash(PHONE);
  assert.match(hash, /^[0-9a-f]{32}$/);
  assert.ok(!hash.includes('138'));
  assert.notEqual(phoneHash(PHONE), phoneHash('+8613800000001'));
});

test('CredentialStore saves / loads / clears credentials without storing the phone', async () => {
  const tmp = makeTempDir();
  try {
    const store = new CredentialStore({ dir: tmp.dir });
    assert.equal(await store.load(PHONE), null);
    const creds = {
      accessToken: 'access-token-value',
      refreshToken: 'refresh-token-value',
      accessExpiresAt: Date.now() + 900_000,
      refreshExpiresAt: Date.now() + 30 * 24 * 3600_000,
      sessionId: 'session-1',
      deviceId: 'device-1',
      user: { id: 'user-1', displayName: '测试用户' },
    };
    await store.save(PHONE, creds);
    const file = store.fileFor(PHONE);
    assert.match(path.basename(file), /^session-[0-9a-f]{32}\.json$/);
    const raw = await readFile(file, 'utf8');
    assert.ok(!raw.includes(PHONE), '凭据文件不能包含明文手机号');
    assert.ok(!path.basename(file).includes('138'));
    const loaded = await store.load(PHONE);
    assert.equal(loaded.accessToken, creds.accessToken);
    assert.equal(loaded.refreshToken, creds.refreshToken);
    assert.equal(loaded.user.displayName, '测试用户');
    assert.equal(loaded.sessionId, 'session-1');
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(tmp.dir)).mode & 0o777, 0o700);
    }
    assert.ok(await store.stamp(PHONE));
    const summaries = await store.listSummaries();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].displayName, '测试用户');
    assert.ok(!JSON.stringify(summaries).includes('token'));
    assert.equal(await store.clear(PHONE), true);
    assert.equal(await store.clear(PHONE), false);
    assert.equal(await store.load(PHONE), null);
  } finally {
    tmp.cleanup();
  }
});

test('CredentialStore treats corrupt or incomplete files as logged out', async () => {
  const tmp = makeTempDir();
  try {
    const store = new CredentialStore({ dir: tmp.dir });
    const file = store.fileFor(PHONE);
    await store.save(PHONE, {
      accessToken: 'a',
      refreshToken: 'b',
      accessExpiresAt: 1,
    });
    await writeFile(file, '{not json');
    assert.equal(await store.load(PHONE), null);
    await writeFile(file, JSON.stringify({ version: 1, accessToken: 'a' }));
    assert.equal(await store.load(PHONE), null);
  } finally {
    tmp.cleanup();
  }
});

test('withFileLock serializes work and cleans up / recovers stale locks', async () => {
  const tmp = makeTempDir();
  try {
    const lock = path.join(tmp.dir, 'x.lock');
    const order = [];
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted;
    const firstStarted = new Promise((resolve) => {
      markFirstStarted = resolve;
    });
    const first = withFileLock(lock, async () => {
      order.push('first-start');
      markFirstStarted();
      await firstGate;
      order.push('first-end');
    });
    // 等第一个回调真正拿到锁（事件信号，不靠 sleep 猜测谁先拿锁）
    await firstStarted;
    const second = withFileLock(lock, async () => {
      order.push('second-start');
      order.push('second-end');
    });
    // 第二个调用在第一个持锁期间不可能进入临界区
    await sleep(30);
    assert.deepEqual(order, ['first-start']);
    releaseFirst();
    await first;
    await second;
    assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end']);

    // 超时（锁被另一个进程长期持有）
    await writeFile(lock, JSON.stringify({ owner: 'other', pid: 1, at: Date.now() }));
    await assert.rejects(
      () => withFileLock(lock, async () => 'never', { timeoutMs: 120, staleMs: 60_000 }),
      (error) => error.code === 'LOCK_TIMEOUT',
    );
    // 残留锁（mtime 超过 staleMs）会被清理并重新获取
    const old = new Date(Date.now() - 10_000);
    await utimes(lock, old, old);
    const value = await withFileLock(
      lock,
      async () => {
        const content = JSON.parse(await readFile(lock, 'utf8'));
        assert.notEqual(content.owner, 'other');
        return 'acquired';
      },
      { timeoutMs: 500, staleMs: 1000 },
    );
    assert.equal(value, 'acquired');
    await assert.rejects(
      () => readFile(lock, 'utf8'),
      (error) => error.code === 'ENOENT',
    );
  } finally {
    tmp.cleanup();
  }
});

test('withFileLock releases / takes over only locks it owns', async () => {
  const tmp = makeTempDir();
  try {
    const lock = path.join(tmp.dir, 'owner.lock');
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let ourOwner = '';
    await withFileLock(lock, async () => {
      const content = JSON.parse(await readFile(lock, 'utf8'));
      ourOwner = content.owner;
      assert.match(ourOwner, /^[0-9a-f]{24}$/);
      // 模拟锁被判定 stale 后由其他进程重建：内容换成别人的 owner
      await writeFile(lock, JSON.stringify({ owner: 'someone-else', pid: 2, at: Date.now() }));
    });
    // 释放时 owner 不一致：不删别人的锁
    const after = JSON.parse(await readFile(lock, 'utf8'));
    assert.equal(after.owner, 'someone-else');

    // 多个调用同时抢占 stale 锁：只有一个能先删锁进入，其余串行等待
    await writeFile(lock, JSON.stringify({ owner: 'dead', pid: 1, at: 1 }));
    const old = new Date(Date.now() - 10_000);
    await utimes(lock, old, old);
    let active = 0;
    let maxActive = 0;
    const runOne = () =>
      withFileLock(
        lock,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await sleep(20);
          active -= 1;
        },
        { timeoutMs: 2000, staleMs: 1000 },
      );
    await Promise.all([runOne(), runOne(), runOne()]);
    assert.equal(maxActive, 1);
    await assert.rejects(
      () => readFile(lock, 'utf8'),
      (error) => error.code === 'ENOENT',
    );
  } finally {
    tmp.cleanup();
  }
});

test('PendingUploadStore persists tickets privately and prunes / removes', async () => {
  const tmp = makeTempDir();
  try {
    const store = new PendingUploadStore({ dir: tmp.dir });
    assert.equal(await store.get('missing'), null);
    const ticket = {
      uploadId: 'upload-1',
      pluginId: 'io.github.alice/demo',
      version: '1.0.0',
      fileName: 'demo.kepcup',
      sizeBytes: 123,
      sha256: 'a'.repeat(64),
      uploadUrl: 'https://oss.example.test/upload?sig=secret',
      uploadMethod: 'PUT',
      uploadHeaders: { 'Content-Type': 'application/zip' },
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      encrypted: false,
    };
    await store.put(ticket, { ticketExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const loaded = await store.get('upload-1');
    assert.equal(loaded.pluginId, ticket.pluginId);
    assert.equal(loaded.uploadUrl, ticket.uploadUrl);
    if (process.platform !== 'win32') {
      assert.equal((await stat(store.file)).mode & 0o777, 0o600);
    }
    await store.markUploaded('upload-1');
    assert.ok((await store.get('upload-1')).uploadedAt > 0);
    await store.remove('upload-1');
    assert.equal(await store.get('upload-1'), null);

    // 过期票据在写入时被清理
    await store.put(
      { ...ticket, uploadId: 'old' },
      { ticketExpiresAt: new Date(Date.now() - 1000).toISOString() },
    );
    await store.put(
      { ...ticket, uploadId: 'new' },
      { ticketExpiresAt: new Date(Date.now() + 60_000).toISOString() },
    );
    assert.equal(await store.get('old'), null);
    assert.ok(await store.get('new'));
  } finally {
    tmp.cleanup();
  }
});
