import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(here, '..');
const releaseRoot = path.resolve(skillDir, '..');

async function readText(relative) {
  return readFile(path.join(skillDir, relative), 'utf8');
}

function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  assert.ok(match, 'SKILL.md 必须包含 YAML frontmatter');
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const colon = line.indexOf(':');
    assert.notEqual(colon, -1, `frontmatter 行格式错误：${line}`);
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    fields[key] = value;
  }
  return fields;
}

test('SKILL.md：frontmatter 符合 Agent Skills 标准（name / description 长度与格式）', async () => {
  const markdown = await readText('SKILL.md');
  const fields = parseFrontmatter(markdown);
  assert.equal(fields.name, path.basename(skillDir));
  assert.match(fields.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.ok(fields.name.length <= 64);
  assert.ok(typeof fields.description === 'string' && fields.description.length > 0);
  assert.ok(
    fields.description.length <= 1024,
    `description 长度 ${fields.description.length} 超过 1024`,
  );
  assert.equal('allowed-tools' in fields, false);
});

test('SKILL.md 写明凭证安全、两种登录方式与提交确认硬规则', async () => {
  const markdown = await readText('SKILL.md');
  for (const keyword of [
    'credentials.json',
    '不得读取',
    'login --phone',
    'login --verify',
    '--confirm',
    'CONFIRM_REQUIRED',
    '用户明确确认',
    'references/submission-fields.md',
  ]) {
    assert.ok(markdown.includes(keyword), `SKILL.md 缺少关键内容：${keyword}`);
  }
  // 绝不把 token 作为参数 / 环境变量传递这一条要写明。
  assert.match(markdown, /不接受 token 参数或环境变量/);
  // 凭证目录权限写清楚。
  assert.match(markdown, /0700/);
  assert.match(markdown, /0600/);
});

test('产物结构完整：SKILL.md、scripts 单文件 CLI、references、README 与根 README', async () => {
  const required = [
    'SKILL.md',
    'README.md',
    'NOTICE.md',
    'references/submission-fields.md',
    'scripts/shiyanpai-post.mjs',
  ];
  for (const relative of required) {
    assert.equal(existsSync(path.join(skillDir, relative)), true, `缺少文件：${relative}`);
  }
  const cli = await readText('scripts/shiyanpai-post.mjs');
  assert.ok(cli.startsWith('#!/usr/bin/env node\n'));
  if (process.platform !== 'win32') {
    assert.notEqual(
      (await stat(path.join(skillDir, 'scripts', 'shiyanpai-post.mjs'))).mode & 0o111,
      0,
    );
  }
  // 单文件产物与源码里都不应残留 KepCup 插件时代的指引 / 环境变量。
  for (const banned of ['扩展中心', 'KEPCUP', 'plugin-data', '~/.kepcup', 'MCPB']) {
    assert.equal(cli.includes(banned), false, `CLI 产物不应包含：${banned}`);
    assert.equal(
      (await readText('SKILL.md')).includes(banned),
      false,
      `SKILL.md 不应包含：${banned}`,
    );
    assert.equal(
      (await readText('references/submission-fields.md')).includes(banned),
      false,
      `references 不应包含：${banned}`,
    );
  }
  const srcFiles = await readdir(path.join(skillDir, 'src'));
  for (const name of srcFiles) {
    const content = await readText(path.join('src', name));
    for (const banned of ['扩展中心', 'KEPCUP', 'plugin-data', '~/.kepcup']) {
      assert.equal(content.includes(banned), false, `src/${name} 不应包含：${banned}`);
    }
  }
  assert.ok(
    (await stat(path.join(skillDir, 'scripts', 'shiyanpai-post.mjs'))).size < 2 * 1024 * 1024,
  );
  // 两种布局：KepCup 仓库内（上一级 release-skills/README.md）或独立仓库根（README.md 在 skill 目录）。
  assert.equal(
    existsSync(path.join(releaseRoot, 'README.md')) || existsSync(path.join(skillDir, 'README.md')),
    true,
  );
});

test('构建产物语法可解析（node --check）', () => {
  const result = spawnSync(
    process.execPath,
    ['--check', path.join(skillDir, 'scripts', 'shiyanpai-post.mjs')],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('文档口径：列出 ~/.codex/skills，写明 --draft-id 需先确认、上传失败不自动重试', async () => {
  const readmes = [path.join(skillDir, 'README.md'), path.join(skillDir, '..', 'README.md')].filter(
    (file) => existsSync(file),
  );
  for (const file of readmes) {
    const content = await readFile(file, 'utf8');
    assert.ok(content.includes('.codex/skills'), `${file} 未列出 ~/.codex/skills 目录`);
  }
  const skill = await readText('SKILL.md');
  assert.match(skill, /从草稿发布/);
  assert.match(skill, /AUTH_EXPIRED`（本机已过期）/);
  const refs = await readText('references/submission-fields.md');
  assert.match(refs, /不会自动重试/);
  assert.match(refs, /从草稿发布/);
});

test('文档口径：submissions 查询审核结果、审核时序与限制', async () => {
  const skill = await readText('SKILL.md');
  const readme = await readText('README.md');
  const refs = await readText('references/submission-fields.md');
  assert.match(skill, /submissions --post-id/);
  assert.match(skill, /--status/);
  assert.match(skill, /审核时序/);
  assert.match(skill, /没有人工审核意见/);
  assert.match(readme, /submissions/);
  assert.match(readme, /post-id/);
  assert.match(refs, /post\/mine/);
  for (const content of [skill, readme, refs]) {
    assert.equal(content.includes('App「我的发布」查看'), false);
  }
  const help = await new Promise((resolve, reject) => {
    const result = spawnSync(
      process.execPath,
      [path.join(skillDir, 'scripts', 'shiyanpai-post.mjs'), '--help'],
      {
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) reject(new Error(result.stderr));
    else resolve(result.stdout);
  });
  assert.match(help, /submissions/);
  assert.match(help, /--post-id/);
});
