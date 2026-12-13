import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const skillPath = path.join(root, 'skills', 'poster-design', 'SKILL.md');

test('skill files are current with src/guidance', () => {
  const output = execFileSync(process.execPath, [path.join(root, 'scripts', 'gen-skill.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.match(output, /已是最新/);
});

test('SKILL.md has valid frontmatter and the disclosure contract', () => {
  const skill = readFileSync(skillPath, 'utf8');
  assert.match(skill, /^---\nname: poster-design\n/);
  const description = /description: (.+)/.exec(skill)?.[1] ?? '';
  assert.ok(description.length > 40 && description.length <= 1024);
  assert.match(skill, /指导只是参考，不是决议/);
  assert.match(skill, /用户明确要求是第一权重/);
  assert.match(skill, /用户内容的适用性是第二权重/);
  assert.match(skill, /poster_brief/);
  assert.match(skill, /poster_guide/);
  assert.match(skill, /render_poster/);
  assert.match(skill, /bot_home/);
  assert.match(skill, /Electron/);
  for (const id of ['judgment','layout','typography','color','graphics','copy','anti-patterns','self-check','size','fonts','dsl','review','directions']) {
    assert.ok(skill.includes(`\`${id}\``), `missing section ${id}`);
  }
  for (const file of ['00-judgment.md','01-layout.md','02-typography.md','03-color.md','04-graphics.md','05-copy.md','06-anti-patterns.md','07-self-check.md','08-size.md','09-fonts.md','10-dsl.md','11-review.md','directions.md']) {
    assert.ok(statSync(path.join(root, 'skills', 'poster-design', 'references', file)).size > 0, file);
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
