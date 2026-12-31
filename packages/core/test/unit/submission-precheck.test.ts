import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildPluginFixture } from '@kepcup/testkit';
import { precheckPluginPackage } from '../../src/plugins/submission-precheck.js';

/**
 * 投稿前本地预审（设计 72 §4.3 / §7 第 5 条）：sha256 / 大小、合法 .kepcup 与
 * 「单文件 ≤500 行」检查。
 */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('precheckPluginPackage', () => {
  it('returns manifest identity, sha256 and size for a valid package', async () => {
    const fixture = await buildPluginFixture({
      dir: tempDir('precheck-valid-'),
      manifest: { id: 'io.a/demo', version: '1.2.3', name: 'Demo' },
      skills: [{ name: 'demo' }],
    });
    const result = await precheckPluginPackage(fixture.path);
    expect(result.pluginId).toBe('io.a/demo');
    expect(result.version).toBe('1.2.3');
    expect(result.name).toBe('Demo');
    expect(result.sha256).toBe(
      createHash('sha256').update(readFileSync(fixture.path)).digest('hex'),
    );
    expect(result.sizeBytes).toBe(readFileSync(fixture.path).byteLength);
  });

  it('blocks packages with a text source file over 500 lines', async () => {
    const fixture = await buildPluginFixture({
      dir: tempDir('precheck-lines-'),
      skills: [{ name: 'demo' }],
      extraEntries: [{ name: 'skills/big/script.js', data: `${'const x = 1;\n'.repeat(501)}` }],
    });
    await expect(precheckPluginPackage(fixture.path)).rejects.toThrow('单文件不能超过 500 行');
  });

  it('allows a text source file with exactly 500 lines', async () => {
    const fixture = await buildPluginFixture({
      dir: tempDir('precheck-lines-ok-'),
      skills: [{ name: 'demo' }],
      extraEntries: [{ name: 'skills/ok/script.js', data: 'const x = 1;\n'.repeat(500) }],
    });
    await expect(precheckPluginPackage(fixture.path)).resolves.toMatchObject({
      sizeBytes: expect.any(Number),
    });
  });

  it('rejects a non-zip / missing file with a readable error', async () => {
    await expect(precheckPluginPackage('/nonexistent/pkg.kepcup')).rejects.toThrow('找不到文件');
  });
});
