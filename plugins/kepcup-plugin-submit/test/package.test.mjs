import assert from 'node:assert/strict';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { hashFile, sha256Hex } from '../src/lib.mjs';
import { inspectPackageFile } from '../src/package.mjs';
import { buildZip } from '../src/zip.mjs';
import {
  makeTempDir,
  makeValidPackage,
  SVG_ICON,
  validManifest,
  validPackageEntries,
  writePackage,
} from './helpers.mjs';

async function inspectWith(entries, options = {}) {
  const tmp = makeTempDir();
  try {
    const filePath = writePackage(tmp.dir, options.fileName ?? 'demo.kepcup', entries);
    return await inspectPackageFile(
      filePath,
      options.limits ? { limits: options.limits } : undefined,
    );
  } finally {
    tmp.cleanup();
  }
}

test('valid package passes precheck and extracts metadata + sha256', async () => {
  const tmp = makeTempDir();
  try {
    const filePath = makeValidPackage(tmp.dir);
    const result = await inspectPackageFile(filePath);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.deepEqual(result.errors, []);
    assert.equal(result.pluginId, 'io.github.alice/demo-plugin');
    assert.equal(result.version, '1.0.0');
    assert.equal(result.name, '演示插件');
    assert.equal(result.author, 'Alice');
    assert.equal(result.usagePresent, true);
    assert.equal(result.hasRuntime, false);
    assert.equal(result.entries.files, 4);
    assert.equal(result.sha256, sha256Hex(await readFile(filePath)));
    const direct = await hashFile(filePath);
    assert.equal(result.sizeBytes, direct.sizeBytes);
    assert.equal(result.sha256, direct.sha256);
    assert.ok(result.maxSourceLines >= 0);
  } finally {
    tmp.cleanup();
  }
});

test('directory entries are tolerated; zip safety errors are reported', async () => {
  const withDir = await inspectWith([
    ...validPackageEntries({ extra: [{ name: 'dist/', data: Buffer.alloc(0) }] }),
  ]);
  assert.equal(withDir.ok, true, JSON.stringify(withDir.errors));
  assert.equal(withDir.entries.directories, 1);

  const traversal = await inspectWith([
    ...validPackageEntries({ extra: [{ name: '../evil.txt', data: Buffer.from('evil') }] }),
  ]);
  assert.equal(traversal.ok, false);
  assert.ok(traversal.errors.some((message) => message.includes('路径不合法')));

  const absolute = await inspectWith([
    ...validPackageEntries({ extra: [{ name: '/abs.txt', data: Buffer.from('x') }] }),
  ]);
  assert.equal(absolute.ok, false);

  const duplicate = await inspectWith([
    ...validPackageEntries({ extra: [{ name: 'readme.md', data: Buffer.from('# dup') }] }),
  ]);
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((message) => message.includes('重复路径')));

  const symlinkPkg = await inspectWith([
    ...validPackageEntries({
      extra: [{ name: 'link', data: Buffer.from('target'), mode: 0o120777 }],
    }),
  ]);
  assert.equal(symlinkPkg.ok, false);
  assert.ok(symlinkPkg.errors.some((message) => message.includes('符号链接')));

  // macOS 创建者（host 19）的符号链接条目同样要拒绝（对齐 package-guard / Go archive/zip）
  const macSymlinkPkg = await inspectWith([
    ...validPackageEntries({
      extra: [
        {
          name: 'mac-link',
          data: Buffer.from('target'),
          mode: 0o120777,
          hostOs: 19,
        },
      ],
    }),
  ]);
  assert.equal(macSymlinkPkg.ok, false);
  assert.ok(macSymlinkPkg.errors.some((message) => message.includes('符号链接')));
  const macRegularPkg = await inspectWith([
    ...validPackageEntries({
      extra: [{ name: 'mac-file.txt', data: Buffer.from('ok'), mode: 0o100644, hostOs: 19 }],
    }),
  ]);
  assert.equal(macRegularPkg.ok, true, JSON.stringify(macRegularPkg.errors));
});

test('manifest validation catches structural errors and unknown fields', async () => {
  const mutate = async (patch, pattern) => {
    const result = await inspectWith(validPackageEntries({ manifest: validManifest(patch) }));
    assert.equal(result.ok, false, `expected failure for ${JSON.stringify(patch)}`);
    assert.ok(
      result.errors.some((message) => pattern.test(message)),
      `expected ${pattern} in ${JSON.stringify(result.errors)}`,
    );
  };
  await mutate({ format_version: 2 }, /format_version/);
  await mutate({ id: 'no-slash' }, /id 不合法/);
  await mutate({ id: 'com.kepcup/demo' }, /保留命名空间/);
  await mutate({ version: '1.0' }, /version/);
  await mutate({ name: '' }, /name/);
  await mutate({ name: 'x'.repeat(101) }, /name/);
  await mutate({ description: 'x'.repeat(1001) }, /description/);
  await mutate({ usage: '' }, /usage/);
  await mutate({ usage: 'x'.repeat(501) }, /usage/);
  await mutate({ tier: 'verified' }, /未声明字段/);
  await mutate({ contributions: {} }, /至少要声明/);
  await mutate({ contributions: { unknownKind: [] } }, /未声明的贡献类型/);
  await mutate({ platforms: ['solaris'] }, /platforms/);
  await mutate({ icon: 'icon.jpg' }, /\.svg 或 \.png/);
  await mutate({ engines: { kepcup: '' } }, /engines\.kepcup/);
  await mutate({ author: { name: 'Alice', url: 'http://insecure' } }, /author\.url/);
  await mutate({ homepage: 'http://insecure' }, /homepage/);
  await mutate(
    {
      instances: ['mcp'],
      contributions: { mcp: [{ kind: 'mcpb', id: 'tool', file: 'mcp/tool.mcpb' }] },
    },
    /instanceFields/,
  );
  await mutate(
    {
      contributions: {
        mcp: [
          {
            kind: 'mcpb',
            id: 'tool',
            file: 'mcp/tool.mcpb',
            instanceFields: [{ key: 'token', type: 'string', title: '令牌', sensitive: true }],
          },
        ],
      },
    },
    /instanceFields 只能与/,
  );
  await mutate(
    { contributions: { mcp: [{ kind: 'http', id: 'remote', url: 'http://mcp.example.com' }] } },
    /公网 https/,
  );
  await mutate(
    { contributions: { mcp: [{ kind: 'http', id: 'remote', url: 'https://localhost/mcp' }] } },
    /公网 https/,
  );
  await mutate(
    {
      contributions: { skills: [{ dir: 'skills/hello' }], mail: [{ id: 'demo' }] },
    },
    /instances: \['mail'\]/,
  );
  await mutate(
    { instances: ['mail'], contributions: { skills: [{ dir: 'skills/hello' }] } },
    /邮件贡献/,
  );
  await mutate(
    {
      contributions: { skills: [{ dir: 'skills/hello' }] },
      config: { fields: [{ key: 'a', type: 'mystery', title: 'x' }] },
    },
    /type/,
  );
  await mutate(
    {
      contributions: { skills: [{ dir: 'skills/hello' }] },
      config: { fields: [{ key: 'bad key!', type: 'string', title: 'x' }] },
    },
    /\.key/,
  );

  // 对齐 shared：instances:['mcp'] 下只能有一个 mcp 模版配置
  const twoMcp = await inspectWith([
    ...validPackageEntries({
      manifest: validManifest({
        instances: ['mcp'],
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          mcp: [
            {
              kind: 'mcpb',
              id: 'one',
              file: 'mcp/one.mcpb',
              instanceFields: [{ key: 'token', type: 'string', title: '令牌' }],
            },
            {
              kind: 'mcpb',
              id: 'two',
              file: 'mcp/two.mcpb',
              instanceFields: [{ key: 'token', type: 'string', title: '令牌' }],
            },
          ],
        },
      }),
      extra: [
        { name: 'mcp/one.mcpb', data: Buffer.from('dummy') },
        { name: 'mcp/two.mcpb', data: Buffer.from('dummy') },
      ],
    }),
  ]);
  assert.equal(twoMcp.ok, false);
  assert.ok(twoMcp.errors.some((message) => message.includes('只能声明一个模版配置')));

  // 对齐 shared：capabilityModels 必须搭配 instances:['capability-model']
  const modelsWithoutInstance = await inspectWith(
    validPackageEntries({
      manifest: validManifest({
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          capabilityModels: [{ id: 'demo-model', name: 'Demo', engine: 'dashscope' }],
        },
      }),
    }),
  );
  assert.equal(modelsWithoutInstance.ok, false);
  assert.ok(
    modelsWithoutInstance.errors.some((message) =>
      message.includes("instances: ['capability-model']"),
    ),
  );

  // 对齐 shared：不填 engine 的执行型条目必须有 runtime 段
  const modelWithoutRuntime = await inspectWith(
    validPackageEntries({
      manifest: validManifest({
        instances: ['capability-model'],
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          capabilityModels: [{ id: 'demo-model', name: 'Demo' }],
        },
      }),
    }),
  );
  assert.equal(modelWithoutRuntime.ok, false);
  assert.ok(modelWithoutRuntime.errors.some((message) => message.includes('runtime 段')));
  const modelWithRuntime = await inspectWith(
    validPackageEntries({
      manifest: validManifest({
        instances: ['capability-model'],
        runtime: { entry: 'dist/main.js' },
        contributions: {
          skills: [{ dir: 'skills/hello' }],
          capabilityModels: [{ id: 'demo-model', name: 'Demo' }],
        },
      }),
      extra: [{ name: 'dist/main.js', data: Buffer.from('export {};') }],
    }),
  );
  assert.equal(
    modelWithRuntime.errors.some((message) => message.includes('runtime 段')),
    false,
    JSON.stringify(modelWithRuntime.errors),
  );

  // 对齐 shared：mcpb instanceFields 不得使用宿主内置保留键 url / label
  for (const reserved of ['url', 'label']) {
    const reservedField = await inspectWith([
      ...validPackageEntries({
        manifest: validManifest({
          instances: ['mcp'],
          contributions: {
            skills: [{ dir: 'skills/hello' }],
            mcp: [
              {
                kind: 'mcpb',
                id: 'tool',
                file: 'mcp/tool.mcpb',
                instanceFields: [{ key: reserved, type: 'string', title: 'x' }],
              },
            ],
          },
        }),
        extra: [{ name: 'mcp/tool.mcpb', data: Buffer.from('dummy') }],
      }),
    ]);
    assert.equal(reservedField.ok, false, reserved);
    assert.ok(
      reservedField.errors.some(
        (message) => message.includes('保留键') && message.includes(reserved),
      ),
      JSON.stringify(reservedField.errors),
    );
  }
});

test('declared files, icon, line limits and package limits are enforced', async () => {
  const missingSkill = await inspectWith(validPackageEntries({ drop: ['skills/hello/SKILL.md'] }));
  assert.equal(missingSkill.ok, false);
  assert.ok(missingSkill.errors.some((message) => message.includes('SKILL.md')));

  const missingIcon = await inspectWith(validPackageEntries({ drop: ['icon.svg'] }));
  assert.equal(missingIcon.ok, false);
  assert.ok(missingIcon.errors.some((message) => message.includes('图标')));

  const bigIcon = await inspectWith(
    validPackageEntries({ icon: Buffer.from(`<svg>${'x'.repeat(70_000)}</svg>`) }),
  );
  assert.equal(bigIcon.ok, false);
  assert.ok(bigIcon.errors.some((message) => message.includes('64KiB')));

  const badPng = await inspectWith([
    ...validPackageEntries({ manifest: validManifest({ icon: 'icon.png' }), drop: ['icon.svg'] }),
    { name: 'icon.png', data: Buffer.from('not really a png') },
  ]);
  assert.equal(badPng.ok, false);
  assert.ok(badPng.errors.some((message) => message.includes('图标')));

  const longSource = await inspectWith(
    validPackageEntries({
      extra: [
        {
          name: 'src/very-long.js',
          data: Buffer.from(
            Array.from({ length: 5001 }, (_, index) => `// line ${index}`).join('\n'),
          ),
        },
      ],
    }),
  );
  assert.equal(longSource.ok, false);
  assert.ok(
    longSource.errors.some((message) => /5000/.test(message) && message.includes('very-long.js')),
  );

  const exactSource = await inspectWith(
    validPackageEntries({
      extra: [
        {
          name: 'src/ok.js',
          data: Buffer.from(
            Array.from({ length: 5000 }, (_, index) => `// line ${index}`).join('\n'),
          ),
        },
      ],
    }),
  );
  assert.equal(exactSource.ok, true, JSON.stringify(exactSource.errors));
  assert.equal(exactSource.maxSourceLines, 5000);

  const tooBig = await inspectWith(validPackageEntries(), { limits: { packageMaxBytes: 50 } });
  assert.equal(tooBig.ok, false);
  assert.ok(
    tooBig.errors.some((message) => message.includes('200MiB') || message.includes('上限')),
  );

  const tooMany = await inspectWith(validPackageEntries(), { limits: { maxEntries: 2 } });
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.errors.some((message) => message.includes('条目数')));
});

test('warnings for optional metadata but missing icon', async () => {
  const manifest = validManifest();
  delete manifest.author;
  delete manifest.homepage;
  delete manifest.engines;
  const result = await inspectWith(validPackageEntries({ manifest }));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(result.warnings.some((message) => message.includes('author')));
  assert.ok(result.warnings.some((message) => message.includes('homepage')));
  assert.ok(result.warnings.some((message) => message.includes('engines')));

  const noIconManifest = validManifest();
  delete noIconManifest.icon;
  const noIcon = await inspectWith(
    validPackageEntries({ manifest: noIconManifest, drop: ['icon.svg'] }),
  );
  assert.equal(noIcon.ok, true, JSON.stringify(noIcon.errors));
  assert.ok(noIcon.warnings.some((message) => message.includes('icon')));
});

test('invalid zip / empty zip / missing file / wrong extension', async () => {
  const tmp = makeTempDir();
  try {
    const notZip = path.join(tmp.dir, 'bad.kepcup');
    await writeFile(notZip, 'this is not a zip archive at all');
    const badResult = await inspectPackageFile(notZip);
    assert.equal(badResult.ok, false);
    assert.ok(badResult.errors.some((message) => message.includes('ZIP')));

    const emptyZip = path.join(tmp.dir, 'empty.kepcup');
    await writeFile(emptyZip, buildZip([]));
    const emptyResult = await inspectPackageFile(emptyZip);
    assert.equal(emptyResult.ok, false);
    assert.ok(emptyResult.errors.length > 0);

    const wrongExt = writePackage(tmp.dir, 'demo.zip', validPackageEntries());
    const wrongResult = await inspectPackageFile(wrongExt);
    assert.equal(wrongResult.ok, false);
    assert.ok(wrongResult.errors.some((message) => message.includes('.kepcup')));

    await assert.rejects(
      () => inspectPackageFile(path.join(tmp.dir, 'missing.kepcup')),
      (error) => error.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => inspectPackageFile('relative.kepcup'),
      (error) => error.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => inspectPackageFile(tmp.dir),
      (error) => error.code === 'INVALID_INPUT',
    );

    const linkPath = path.join(tmp.dir, 'link.kepcup');
    try {
      await symlink(makeValidPackage(tmp.dir), linkPath);
      await assert.rejects(
        () => inspectPackageFile(linkPath),
        (error) => error.code === 'INVALID_INPUT',
      );
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
    }
  } finally {
    tmp.cleanup();
  }
});

test('icon uses SVG magic check and package without plugin.json fails', async () => {
  const noManifest = await inspectWith([
    { name: 'README.md', data: Buffer.from('# hi') },
    { name: 'icon.svg', data: SVG_ICON },
  ]);
  assert.equal(noManifest.ok, false);
  assert.ok(noManifest.errors.some((message) => message.includes('plugin.json')));

  const badJson = await inspectWith([
    { name: 'plugin.json', data: Buffer.from('{bad json') },
    { name: 'icon.svg', data: SVG_ICON },
  ]);
  assert.equal(badJson.ok, false);
  assert.ok(badJson.errors.some((message) => message.includes('JSON')));

  // SVG 图标头判定对齐服务端：注释 / DOCTYPE 前置判为不可用，<svg 与 <?xml 开头通过
  for (const badIcon of [
    '<!-- generated -->\n<svg xmlns="x"></svg>',
    '<!DOCTYPE svg PUBLIC "x"><svg></svg>',
  ]) {
    const result = await inspectWith(validPackageEntries({ icon: Buffer.from(badIcon) }));
    assert.equal(result.ok, false, badIcon);
    assert.ok(result.errors.some((message) => message.includes('图标')));
  }
  for (const goodIcon of ['<svg></svg>', '<?xml version="1.0"?><svg xmlns="x"></svg>']) {
    const result = await inspectWith(validPackageEntries({ icon: Buffer.from(goodIcon) }));
    assert.equal(result.ok, true, `${goodIcon}: ${JSON.stringify(result.errors)}`);
  }
});
