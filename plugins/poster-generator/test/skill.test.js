import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DIRECTIONS } from '../src/guidance/directions.js';
import { BUILTIN_FONTS } from '../src/guidance/fonts.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const skillDir = path.join(root, 'skills', 'poster-design');
const skillPath = path.join(skillDir, 'SKILL.md');

test('skill files are current with src/guidance', () => {
  const output = execFileSync(process.execPath, [path.join(root, 'scripts', 'gen-skill.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.match(output, /已是最新/);
});

test('SKILL.md inlines every mandatory guidance and the full font catalog', () => {
  const skill = readFileSync(skillPath, 'utf8');
  assert.match(skill, /^---\nname: poster-design\n/);
  const description = /description: (.+)/.exec(skill)?.[1] ?? '';
  assert.ok(description.length > 40 && description.length <= 200, 'description must fit the host system-prompt cap');
  assert.match(description, /10 个风格方向/);
  assert.match(description, /按需读对应方向卡/);
  assert.match(description, /29 款字体/);
  assert.match(skill, /指导只是参考，不是决议/);
  assert.match(skill, /用户明确要求是第一权重/);
  assert.match(skill, /用户内容的适用性是第二权重/);
  assert.match(skill, /poster_brief/);
  assert.match(skill, /poster_guide/);
  assert.match(skill, /render_poster/);
  assert.match(skill, /bot_home/);
  assert.match(skill, /Electron/);
  assert.match(skill, /scale` 默认 1x/);
  assert.match(skill, /不限制宽高比/);
  assert.match(skill, /不是白名单/);
  assert.match(skill, /9:16 → 1080×1920/);
  assert.match(skill, /2:1 → 1600×800/);
  assert.match(skill, /21:9 → 2100×900/);
  assert.match(skill, /一次读一个或多个|一次读一张或多张/);
  for (const phrase of [
    '先定一件事',
    '版式骨架',
    '中文排版',
    '颜色',
    '图形语言',
    '文案',
    '反套路清单',
    '输出前自检',
    '尺寸预算',
    '文档骨架',
    '样式白名单（消毒器实际执行',
    '渲染前确定性检查',
    '字体选择方法',
  ]) {
    assert.ok(skill.includes(phrase), `SKILL.md missing mandatory guidance: ${phrase}`);
  }
  // Stale rollback rules, the removed tool and the old output contract must
  // not leak back into the prompt.
  for (const forbidden of ['旧版', '回滚', 'poster_context', '一次只读一张', '禁止任何解释文字']) {
    assert.ok(!skill.includes(forbidden), `SKILL.md contains stale/conflicting content: ${forbidden}`);
  }
  assert.equal((skill.match(/^## 样式白名单/gm) ?? []).length, 1, 'one canonical whitelist expected');
  // Fonts are not progressive disclosure: all 29 families with their traits live in the prompt.
  assert.match(skill, /不需要按需读/);
  for (const font of BUILTIN_FONTS) {
    assert.ok(skill.includes(`\`${font.id}\``), `SKILL.md missing font ${font.id}`);
    assert.ok(skill.includes(font.family), `SKILL.md missing family ${font.family}`);
    assert.ok(skill.includes(font.mood), `SKILL.md missing mood for ${font.id}`);
    assert.ok(skill.includes(font.usage), `SKILL.md missing usage for ${font.id}`);
  }
});

test('only the ten style direction docs are separate and indexed with name and summary', () => {
  const skill = readFileSync(skillPath, 'utf8');
  assert.match(skill, /可一次读一个或多个/);
  assert.match(skill, /不要无目的把 10 张全读/);
  const refsDir = path.join(skillDir, 'references');
  const directionsDir = path.join(refsDir, 'directions');
  const topLevel = readdirSync(refsDir, { withFileTypes: true });
  assert.deepEqual(
    topLevel.filter((entry) => !entry.isDirectory()).map((entry) => entry.name),
    [],
    'universal guidance must not be split into reference docs',
  );
  assert.deepEqual(
    topLevel.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    ['directions'],
  );
  const directionFiles = readdirSync(directionsDir).sort();
  assert.deepEqual(
    directionFiles,
    DIRECTIONS.map((d) => `${d.id}.md`).sort(),
  );
  for (const direction of DIRECTIONS) {
    const file = path.join(directionsDir, `${direction.id}.md`);
    assert.ok(existsSync(file), `missing ${direction.id} doc`);
    assert.ok(statSync(file).size > 500, `${direction.id} doc too small`);
    assert.ok(skill.includes(`\`${direction.id}\``), `SKILL.md missing ${direction.id}`);
    assert.ok(skill.includes(direction.name), `SKILL.md missing name ${direction.name}`);
    assert.ok(skill.includes(direction.intent), `SKILL.md missing summary for ${direction.id}`);
    assert.ok(skill.includes(`references/directions/${direction.id}.md`), `SKILL.md missing doc path for ${direction.id}`);
  }
  assert.equal(existsSync(path.join(refsDir, 'directions.md')), false);
  assert.equal(existsSync(path.join(refsDir, '09-fonts.md')), false);
  assert.equal(existsSync(path.join(refsDir, '00-judgment.md')), false);
  for (const direction of DIRECTIONS) {
    const content = readFileSync(path.join(directionsDir, `${direction.id}.md`), 'utf8');
    for (const other of DIRECTIONS) {
      if (other.id === direction.id) continue;
      assert.ok(!content.includes(other.id), `${direction.id}.md must stay independent of ${other.id}`);
    }
  }
});

test('plugin.json and mcp manifest describe one fixed MCPB (no account)', () => {
  const plugin = JSON.parse(readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const mcp = JSON.parse(readFileSync(path.join(root, 'mcp', 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(plugin.version, mcp.version);
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.instances, undefined);
  const contribution = plugin.contributions.mcp[0];
  assert.equal(contribution.kind, 'mcpb');
  assert.equal(contribution.instanceFields, undefined);
  assert.equal(mcp.user_config, undefined);
  assert.equal(mcp.server.mcp_config.env, undefined);
  assert.equal(plugin.config, undefined);
});
