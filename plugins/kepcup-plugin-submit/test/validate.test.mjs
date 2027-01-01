import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { initPluginDirectory, validatePluginDirectory } from '../src/validate.mjs';
import { buildZip } from '../src/zip.mjs';
import { makeTempDir, SVG_ICON } from './helpers.mjs';

const SKILL_MD = '---\nname: hello\ndescription: demo skill\n---\n\n# Hello\n';

async function writePluginDir(root, manifestOverrides = {}, files = {}) {
  const manifest = {
    format_version: 1,
    id: 'io.github.alice/demo',
    name: '演示插件',
    icon: 'icon.svg',
    version: '0.1.0',
    description: '演示用插件。',
    usage: '启用即可使用：添加到 Bot 后自动加载技能。',
    author: { name: 'Alice', url: 'https://alice.example' },
    homepage: 'https://alice.example/demo',
    engines: { kepcup: '>=0.6.14' },
    contributions: { skills: [{ dir: 'skills/hello' }] },
    ...manifestOverrides,
  };
  await mkdir(path.join(root, 'skills', 'hello'), { recursive: true });
  const finalFiles = {
    'plugin.json': JSON.stringify(manifest, null, 2),
    'README.md': '# Demo',
    'NOTICE.md': '# NOTICE',
    'icon.svg': SVG_ICON.toString('utf8'),
    'skills/hello/SKILL.md': SKILL_MD,
    ...files,
  };
  for (const [relative, content] of Object.entries(finalFiles)) {
    if (content === null) continue;
    const absolute = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return manifest;
}

function hasCheck(report, predicate) {
  return report.checks.some(predicate);
}

test('initPluginDirectory creates a valid skeleton that validate_plugin accepts', async () => {
  const tmp = makeTempDir();
  try {
    const target = path.join(tmp.dir, 'my-plugin');
    const result = await initPluginDirectory({
      directory: target,
      name: '我的插件',
      description: '测试骨架',
    });
    assert.equal(result.ok, true);
    assert.equal(result.id, 'io.github.your-name/my-plugin');
    assert.equal(result.name, '我的插件');
    assert.ok(result.files.includes('plugin.json'));
    assert.ok(result.files.includes('skills/hello/SKILL.md'));

    const report = await validatePluginDirectory(target);
    assert.equal(
      report.ok,
      true,
      JSON.stringify(report.checks.filter((c) => c.severity === 'error')),
    );
    assert.equal(report.summary.errors, 0);
    assert.equal(report.manifest.id, 'io.github.your-name/my-plugin');
    assert.equal(report.manifest.version, '0.1.0');
    assert.ok(report.checks.some((c) => c.id === 'plugin.icon' && c.severity === 'info'));
    assert.ok(report.limitations.length > 0);

    // 非空目录需要 force
    await assert.rejects(
      () => initPluginDirectory({ directory: target }),
      (error) => error.code === 'DIRECTORY_NOT_EMPTY',
    );
    const forced = await initPluginDirectory({
      directory: target,
      id: 'io.github.alice/demo',
      force: true,
    });
    assert.equal(forced.id, 'io.github.alice/demo');
    // 读回 plugin.json 确认被覆盖
    const report2 = await validatePluginDirectory(target);
    assert.equal(report2.manifest.id, 'io.github.alice/demo');
  } finally {
    tmp.cleanup();
  }
});

test('initPluginDirectory refuses to follow pre-existing symlinks', async () => {
  const tmp = makeTempDir();
  try {
    const target = path.join(tmp.dir, 'linked-plugin');
    await mkdir(target, { recursive: true });
    const outside = path.join(tmp.dir, 'outside.md');
    await writeFile(outside, 'keep me');
    await symlink(outside, path.join(target, 'README.md'));
    await assert.rejects(
      () => initPluginDirectory({ directory: target, force: true }),
      (error) => error.code === 'INVALID_INPUT' && /符号链接/.test(error.message),
    );
    // 外部文件未被覆盖，且其它骨架文件也没有被部分写入
    assert.equal(await readFile(outside, 'utf8'), 'keep me');
    await assert.rejects(
      () => readFile(path.join(target, 'plugin.json'), 'utf8'),
      (error) => error.code === 'ENOENT',
    );

    // 中间目录是符号链接同样拒绝
    const target2 = path.join(tmp.dir, 'linked-skills');
    await mkdir(target2, { recursive: true });
    const outsideDir = path.join(tmp.dir, 'outside-skills');
    await mkdir(outsideDir);
    await symlink(outsideDir, path.join(target2, 'skills'));
    await assert.rejects(
      () => initPluginDirectory({ directory: target2, force: true }),
      (error) => error.code === 'INVALID_INPUT' && /符号链接/.test(error.message),
    );
    await assert.rejects(
      () => readFile(path.join(outsideDir, 'hello', 'SKILL.md'), 'utf8'),
      (error) => error.code === 'ENOENT',
    );
  } finally {
    tmp.cleanup();
  }
});

test('initPluginDirectory validates id / directory / reserved namespace', async () => {
  const tmp = makeTempDir();
  try {
    await assert.rejects(
      () => initPluginDirectory({ directory: 'relative/path' }),
      (error) => error.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => initPluginDirectory({ directory: path.join(tmp.dir, 'x'), id: 'bad-id' }),
      (error) => error.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => initPluginDirectory({ directory: path.join(tmp.dir, 'y'), id: 'com.kepcup/demo' }),
      (error) => error.code === 'INVALID_INPUT',
    );
    const filePath = path.join(tmp.dir, 'file.txt');
    await writeFile(filePath, 'x');
    await assert.rejects(
      () => initPluginDirectory({ directory: filePath }),
      (error) => error.code === 'INVALID_INPUT',
    );
  } finally {
    tmp.cleanup();
  }
});

test('validatePluginDirectory rejects invalid manifests and reserved namespaces', async () => {
  const tmp = makeTempDir();
  try {
    const missing = await validatePluginDirectory(path.join(tmp.dir, 'nope'));
    assert.equal(missing.ok, false);
    assert.ok(hasCheck(missing, (c) => c.id === 'plugin.files-path' && c.severity === 'error'));

    const dir1 = path.join(tmp.dir, 'p1');
    await writePluginDir(dir1, { usage: '' });
    const r1 = await validatePluginDirectory(dir1);
    assert.equal(r1.ok, false);
    assert.ok(hasCheck(r1, (c) => c.severity === 'error' && /usage/.test(c.message)));

    const dir2 = path.join(tmp.dir, 'p2');
    await writePluginDir(dir2, { id: 'com.kepcup/demo' });
    const r2 = await validatePluginDirectory(dir2);
    assert.equal(r2.ok, false);
    assert.ok(hasCheck(r2, (c) => c.severity === 'error' && /保留命名空间/.test(c.message)));

    const dir3 = path.join(tmp.dir, 'p3');
    await writePluginDir(dir3, {}, { 'plugin.json': '{not json' });
    const r3 = await validatePluginDirectory(dir3);
    assert.equal(r3.ok, false);
    assert.ok(hasCheck(r3, (c) => c.id === 'plugin.manifest-read'));

    const dir4 = path.join(tmp.dir, 'p4');
    await writePluginDir(dir4, {}, { 'plugin.json': null });
    const r4 = await validatePluginDirectory(dir4);
    assert.equal(r4.ok, false);
    assert.ok(hasCheck(r4, (c) => c.id === 'plugin.manifest-read'));

    const dir5 = path.join(tmp.dir, 'p5');
    await writePluginDir(dir5, { tier: 'verified' });
    const r5 = await validatePluginDirectory(dir5);
    assert.equal(r5.ok, false);
    assert.ok(hasCheck(r5, (c) => /未声明字段/.test(c.message)));
  } finally {
    tmp.cleanup();
  }
});

test('icon / README / skill checks', async () => {
  const tmp = makeTempDir();
  try {
    const noIconDir = path.join(tmp.dir, 'no-icon');
    const manifest = await writePluginDir(noIconDir, {}, { 'icon.svg': null });
    delete manifest.icon;
    await writeFile(path.join(noIconDir, 'plugin.json'), JSON.stringify(manifest));
    const noIcon = await validatePluginDirectory(noIconDir);
    assert.equal(noIcon.ok, false);
    assert.ok(hasCheck(noIcon, (c) => c.id === 'plugin.icon' && c.severity === 'error'));

    const bigIconDir = path.join(tmp.dir, 'big-icon');
    await writePluginDir(bigIconDir, {}, { 'icon.svg': `<svg>${'x'.repeat(70_000)}</svg>` });
    const bigIcon = await validatePluginDirectory(bigIconDir);
    assert.equal(bigIcon.ok, true);
    assert.ok(hasCheck(bigIcon, (c) => c.id === 'plugin.icon' && c.severity === 'warn'));

    const hugeIconDir = path.join(tmp.dir, 'huge-icon');
    await writePluginDir(hugeIconDir, {}, { 'icon.svg': `<svg>${'x'.repeat(270_000)}</svg>` });
    const hugeIcon = await validatePluginDirectory(hugeIconDir);
    assert.equal(hugeIcon.ok, false);
    assert.ok(hasCheck(hugeIcon, (c) => c.id === 'plugin.icon' && c.severity === 'error'));

    const noReadme = path.join(tmp.dir, 'no-readme');
    await writePluginDir(noReadme, {}, { 'README.md': null });
    const readmeReport = await validatePluginDirectory(noReadme);
    assert.equal(readmeReport.ok, true);
    assert.ok(hasCheck(readmeReport, (c) => c.id === 'plugin.readme' && c.severity === 'warn'));

    const badSkill = path.join(tmp.dir, 'bad-skill');
    await writePluginDir(badSkill, {}, { 'skills/hello/SKILL.md': '# no frontmatter' });
    const skillReport = await validatePluginDirectory(badSkill);
    assert.equal(skillReport.ok, false);
    assert.ok(hasCheck(skillReport, (c) => c.id === 'plugin.skill-frontmatter'));

    const missingSkill = path.join(tmp.dir, 'missing-skill');
    await writePluginDir(missingSkill, {}, { 'skills/hello/SKILL.md': null });
    const missingReport = await validatePluginDirectory(missingSkill);
    assert.equal(missingReport.ok, false);
    assert.ok(
      hasCheck(missingReport, (c) => c.id === 'plugin.files-path' && /SKILL\.md/.test(c.message)),
    );
  } finally {
    tmp.cleanup();
  }
});

test('embedded mcpb structure is checked', async () => {
  const tmp = makeTempDir();
  try {
    const mcpb = buildZip([
      {
        name: 'manifest.json',
        data: Buffer.from(
          JSON.stringify({
            manifest_version: '0.3',
            server: { type: 'node', entry_point: 'server.mjs' },
          }),
        ),
      },
      { name: 'server.mjs', data: Buffer.from('console.log(1)') },
    ]);
    const goodDir = path.join(tmp.dir, 'good-mcp');
    await writePluginDir(
      goodDir,
      {
        instances: ['mcp'],
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          mcp: [
            {
              kind: 'mcpb',
              id: 'demo',
              file: 'mcp/demo.mcpb',
              instanceFields: [
                { key: 'token', type: 'string', title: '令牌', sensitive: true, required: true },
              ],
            },
          ],
        },
      },
      { 'mcp/demo.mcpb': mcpb },
    );
    const good = await validatePluginDirectory(goodDir);
    assert.equal(good.ok, true, JSON.stringify(good.checks.filter((c) => c.severity === 'error')));
    assert.ok(hasCheck(good, (c) => c.id === 'plugin.mcpb-package' && c.severity === 'info'));

    const badDir = path.join(tmp.dir, 'bad-mcp');
    await writePluginDir(
      badDir,
      {
        instances: ['mcp'],
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          mcp: [
            {
              kind: 'mcpb',
              id: 'demo',
              file: 'mcp/demo.mcpb',
              instanceFields: [{ key: 'token', type: 'string', title: '令牌', sensitive: true }],
            },
          ],
        },
      },
      { 'mcp/demo.mcpb': Buffer.from('not a zip') },
    );
    const bad = await validatePluginDirectory(badDir);
    assert.equal(bad.ok, false);
    assert.ok(hasCheck(bad, (c) => c.id === 'plugin.mcpb-package' && c.severity === 'error'));

    const badEntry = buildZip([
      {
        name: 'manifest.json',
        data: Buffer.from(
          JSON.stringify({
            manifest_version: '0.3',
            server: { type: 'node', entry_point: 'missing.mjs' },
          }),
        ),
      },
    ]);
    const badEntryDir = path.join(tmp.dir, 'bad-entry');
    await writePluginDir(
      badEntryDir,
      {
        instances: ['mcp'],
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          mcp: [
            {
              kind: 'mcpb',
              id: 'demo',
              file: 'mcp/demo.mcpb',
              instanceFields: [{ key: 'token', type: 'string', title: '令牌', sensitive: true }],
            },
          ],
        },
      },
      { 'mcp/demo.mcpb': badEntry },
    );
    const badEntryReport = await validatePluginDirectory(badEntryDir);
    assert.equal(badEntryReport.ok, false);
    assert.ok(hasCheck(badEntryReport, (c) => /entry_point/.test(c.message)));
  } finally {
    tmp.cleanup();
  }
});

test('connector basic checks and symlink / traversal rejection', async () => {
  const tmp = makeTempDir();
  try {
    const dir = path.join(tmp.dir, 'connector');
    const server = { remotes: [{ url: 'https://mcp.example.com/sse' }] };
    await writePluginDir(
      dir,
      {
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          connectors: [{ file: 'connectors/acme/server.json' }],
        },
      },
      { 'connectors/acme/server.json': JSON.stringify(server) },
    );
    const okReport = await validatePluginDirectory(dir);
    assert.equal(
      okReport.ok,
      true,
      JSON.stringify(okReport.checks.filter((c) => c.severity === 'error')),
    );

    const badDir = path.join(tmp.dir, 'bad-connector');
    await writePluginDir(
      badDir,
      {
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          connectors: [{ file: 'connectors/acme/server.json' }],
        },
      },
      {
        'connectors/acme/server.json': JSON.stringify({
          packages: [{ id: 'x' }],
          remotes: [{ url: 'http://insecure.example.com' }],
        }),
      },
    );
    const badReport = await validatePluginDirectory(badDir);
    assert.equal(badReport.ok, false);
    assert.ok(hasCheck(badReport, (c) => c.id === 'plugin.connector-packages'));
    assert.ok(hasCheck(badReport, (c) => c.id === 'plugin.connector-remote'));

    const linkDir = path.join(tmp.dir, 'with-link');
    await writePluginDir(linkDir);
    try {
      await symlink(path.join(linkDir, 'README.md'), path.join(linkDir, 'link.md'));
      const linkReport = await validatePluginDirectory(linkDir);
      assert.equal(linkReport.ok, false);
      assert.ok(
        hasCheck(linkReport, (c) => c.id === 'plugin.files-path' && /符号链接/.test(c.message)),
      );
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
    }
  } finally {
    tmp.cleanup();
  }
});

test('oversized source file no longer warns; relative directory rejected', async () => {
  const tmp = makeTempDir();
  try {
    const dir = path.join(tmp.dir, 'long-source');
    await writePluginDir(
      dir,
      {},
      { 'skills/hello/helper.js': Array.from({ length: 5001 }, (_, i) => `// ${i}`).join('\n') },
    );
    const report = await validatePluginDirectory(dir);
    assert.equal(report.ok, true);
    assert.equal(
      hasCheck(report, (c) => c.id === 'plugin.source-lines'),
      false,
    );
    await assert.rejects(
      () => validatePluginDirectory('relative/dir'),
      (error) => error.code === 'INVALID_INPUT',
    );
  } finally {
    tmp.cleanup();
  }
});
