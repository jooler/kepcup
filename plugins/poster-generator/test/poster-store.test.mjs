import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PosterStore } from '../src/poster-store.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'poster-store-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('PosterStore 保存 0600 / 0700，并清理图片已删除的幽灵 sidecar', async (t) => {
  const dir = await tempDir(t);
  const store = new PosterStore({ dir });
  const saved = await store.save({
    jobId: 'pjob_test',
    bytes: PNG_1X1,
    mime: 'image/png',
    title: '标题',
    requirement: '要求',
    referenceDropped: true,
  });
  assert.deepEqual(await readFile(saved.path), PNG_1X1);
  if (process.platform !== 'win32') {
    assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
    assert.equal((await stat(`${saved.path}.json`)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
  }
  const sidecar = JSON.parse(await readFile(`${saved.path}.json`, 'utf8'));
  assert.equal(sidecar.referenceDropped, true);

  // 删掉图片、留下 sidecar：findByJobId 必须返回 null 并清掉幽灵记录。
  await unlink(saved.path);
  assert.equal(await store.findByJobId('pjob_test'), null);
  await assert.rejects(readFile(`${saved.path}.json`, 'utf8'), /ENOENT/);

  // 重新保存同一 job 会写一份新图片。
  const again = await store.save({ jobId: 'pjob_test', bytes: PNG_1X1, mime: 'image/png' });
  assert.deepEqual(await readFile(again.path), PNG_1X1);
});
