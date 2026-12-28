import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(here, '..');
const buildScript = path.join(skillDir, 'build.mjs');
const committedBundle = path.join(skillDir, 'scripts', 'shiyanpai-post.mjs');
/** npm ci 需要联网；离线环境的输出通常含这些关键词，此时跳过而不是误报不一致。 */
const OFFLINE_RE =
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|network|ERR_SOCKET_TIMEOUT/i;

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

test('源码与入库 CLI 产物一致：重新构建到临时目录并比对 sha256', async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-bundle-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'shiyanpai-post.mjs');
  const result = spawnSync(process.execPath, [buildScript, '--out', out], {
    cwd: skillDir,
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (OFFLINE_RE.test(output)) {
      t.skip('重新构建需要联网执行 npm ci 安装 build-deps 中的固定版本依赖（当前离线，跳过）');
      return;
    }
    assert.fail(`重建失败（exit ${result.status}）：\n${output}`);
  }
  const rebuilt = await readFile(out);
  const bundled = await readFile(committedBundle);
  assert.equal(
    sha256(rebuilt),
    sha256(bundled),
    '入库的 scripts/shiyanpai-post.mjs 与 src/ 重新构建的结果不一致：请运行 `node build.mjs` 重建后提交',
  );
});
