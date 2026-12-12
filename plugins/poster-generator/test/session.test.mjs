import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionStore } from '../src/session.mjs';

const EMAIL = 'user@example.com';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'poster-session-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('clearIfToken 只删除 token 匹配的会话（旧 401 不抹掉新登录）', async (t) => {
  const dir = await tempDir(t);
  const store = new SessionStore({ dir });
  await store.save(EMAIL, { token: 'token-old', account: { id: 'u1', nickname: 'old' } });

  assert.equal(await store.clearIfToken(EMAIL, 'token-new'), false);
  assert.equal((await readdir(dir)).length, 1);
  assert.equal((await store.load(EMAIL))?.token, 'token-old');

  assert.equal(await store.clearIfToken(EMAIL, 'token-old'), true);
  assert.equal(await store.load(EMAIL), null);
});

test('clearIfToken 对不存在 / 空 token 的会话返回 false，不抛错', async (t) => {
  const dir = await tempDir(t);
  const store = new SessionStore({ dir });
  assert.equal(await store.clearIfToken(EMAIL, 'token-x'), false);
  assert.equal(await store.clearIfToken(EMAIL, ''), false);
});
