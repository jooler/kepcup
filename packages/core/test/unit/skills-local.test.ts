import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import type { Clock } from '../../src/infra/clock.js';
import { librarySkillDir, resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { SkillsService } from '../../src/skills/registry.js';
import { LocalSkillsService } from '../../src/skills/local.js';

const dir = mkdtempSync(path.join(tmpdir(), 'skills-local-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stubLogger = { info() {}, warn() {}, error() {}, debug() {}, child: () => stubLogger };

interface Rig {
  home: string;
  paths: AppPaths;
  db: SqliteDatabase;
  skills: SkillsService;
  local: LocalSkillsService;
  events: string[];
}

function makeRig(): Rig {
  const home = path.join(dir, `home-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  const paths = resolvePaths(home);
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const data = createSqliteDatabase(db);
  let tick = 0;
  const clock: Clock = { now: () => 1_000_000 + tick++ };
  const events: string[] = [];
  const bots = {
    get: async (id: string) =>
      id === 'bot_a' || id === 'bot_b' ? { id, name: id, status: 'active' } : null,
    listActive: async () => [{ id: 'bot_a' }, { id: 'bot_b' }],
  };
  const skills = new SkillsService({
    paths,
    db: data,
    clock,
    logger: stubLogger,
    bots,
    publish: (event) => events.push(event),
    jobs: { enqueue: async () => '' },
  });
  const local = new LocalSkillsService({
    paths,
    db: data,
    clock,
    logger: stubLogger,
    skills,
    bots,
    publish: (event) => events.push(event),
    homeDir: home,
    // 测试里显式 scan；缓存窗口拉长，避免逐次 list 重扫。
    scanIntervalMs: 60 * 60 * 1000,
    enhancedSandbox: { available: () => false },
  });
  return { home, paths, db, skills, local, events };
}

function writeSkill(
  home: string,
  rootRelative: string,
  dirName: string,
  name: string,
  description = `${name} 的描述`,
): string {
  const skillDir = path.join(home, rootRelative, dirName);
  mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n正文\n`,
  );
  writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), '#!/usr/bin/env bash\necho hi\n');
  return skillDir;
}

describe('LocalSkillsService', () => {
  it('扫描 ~/.agents/skills：新技能默认停用、不自动加给任何 Bot', async () => {
    const rig = makeRig();
    writeSkill(rig.home, '.agents/skills', 'alpha', 'alpha');
    const listing = await rig.local.list({ scan: true });
    expect(listing.skills).toHaveLength(1);
    const skill = listing.skills[0]!;
    expect(skill.name).toBe('alpha');
    expect(skill.sourceRoot).toBe('agents');
    expect(skill.status).toBe('disabled');
    expect(skill.botIds).toEqual([]);
    expect(skill.updateAvailable).toBe(false);
    expect(listing.roots.find((root) => root.root === 'agents')?.exists).toBe(true);
    expect(listing.roots.find((root) => root.root === 'claude')?.exists).toBe(false);
    expect(await rig.skills.botSkillRow('bot_a', 'alpha')).toBeNull();
  });

  it('软链去重：~/.claude/skills/x → ~/.agents/skills/x 只登记一次', async () => {
    const rig = makeRig();
    const agentsDir = writeSkill(rig.home, '.agents/skills', 'linked', 'linked');
    mkdirSync(path.join(rig.home, '.claude/skills'), { recursive: true });
    symlinkSync(agentsDir, path.join(rig.home, '.claude/skills', 'linked'), 'dir');
    const listing = await rig.local.list({ scan: true });
    expect(listing.skills.map((skill) => skill.name)).toEqual(['linked']);
    expect(listing.skills[0]!.sourceRoot).toBe('agents');
  });

  it('同名冲突：先扫到的根优先（agents > claude），后来者跳过', async () => {
    const rig = makeRig();
    const agentsDir = writeSkill(rig.home, '.agents/skills', 'one', 'dup');
    writeSkill(rig.home, '.claude/skills', 'two', 'dup');
    const listing = await rig.local.list({ scan: true });
    expect(listing.skills).toHaveLength(1);
    // 扫描记录的是 realpath（macOS 上 /tmp → /private/tmp）。
    expect(listing.skills[0]!.sourcePath).toBe(realpathSync(agentsDir));
    expect(listing.skills[0]!.sourceRoot).toBe('agents');
  });

  it('护栏：单文件超过 5MB 的技能直接跳过并带原因', async () => {
    const rig = makeRig();
    const skillDir = writeSkill(rig.home, '.agents/skills', 'huge', 'huge');
    writeFileSync(path.join(skillDir, 'big.bin'), Buffer.alloc(5 * 1024 * 1024 + 1));
    const listing = await rig.local.list({ scan: true });
    const skill = listing.skills.find((entry) => entry.name === 'huge');
    expect(skill?.status).toBe('skipped');
    expect(skill?.statusReason).toContain('5MB');
    // 跳过条目不参与启用
    expect(await rig.skills.botSkillRow('bot_a', 'huge')).toBeNull();
  });

  it('启用：物化只读库副本，并给默认全部 active Bot 写 bot_skills 行', async () => {
    const rig = makeRig();
    writeSkill(rig.home, '.agents/skills', 'alpha', 'alpha');
    await rig.local.list({ scan: true });
    const listing = await rig.local.setEnabled({ name: 'alpha', enabled: true });
    const skill = listing.skills.find((entry) => entry.name === 'alpha')!;
    expect(skill.status).toBe('active');
    expect(skill.botIds.sort()).toEqual(['bot_a', 'bot_b']);

    const rowA = await rig.skills.botSkillRow('bot_a', 'alpha');
    const rowB = await rig.skills.botSkillRow('bot_b', 'alpha');
    expect(rowA?.kind).toBe('imported');
    expect(rowB?.kind).toBe('imported');
    expect(rowA?.status).toBe('active');

    const library = await rig.skills.libraryGet(rowA!.library_id!);
    expect(library?.source_url.startsWith('local://')).toBe(true);
    const copy = librarySkillDir(rig.paths, 'alpha', library!.content_hash);
    expect(existsSync(path.join(copy, 'SKILL.md'))).toBe(true);
    // 库副本只读（实体文件权限 444）。
    if (process.platform !== 'win32') {
      expect(statSync(path.join(copy, 'SKILL.md')).mode & 0o777).toBe(0o444);
    }
    expect(readFileSync(path.join(copy, 'SKILL.md'), 'utf8')).toContain('name: alpha');
  });

  it('更新检测：源内容变了 → updateAvailable，update() 把各 Bot 行重指向新库版本', async () => {
    const rig = makeRig();
    const skillDir = writeSkill(rig.home, '.agents/skills', 'alpha', 'alpha');
    await rig.local.list({ scan: true });
    await rig.local.setEnabled({ name: 'alpha', enabled: true });
    const before = (await rig.skills.botSkillRow('bot_a', 'alpha'))!.library_id!;

    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha 的新描述\n---\n新的正文\n',
    );
    const scanned = await rig.local.list({ scan: true });
    expect(scanned.skills.find((entry) => entry.name === 'alpha')?.updateAvailable).toBe(true);

    const updated = await rig.local.update({ name: 'alpha' });
    expect(updated.skills.find((entry) => entry.name === 'alpha')?.updateAvailable).toBe(false);
    const after = (await rig.skills.botSkillRow('bot_a', 'alpha'))!.library_id!;
    expect(after).not.toBe(before);
    expect((await rig.skills.botSkillRow('bot_b', 'alpha'))!.library_id).toBe(after);
  });

  it('停用：删掉 Bot 技能行，但保留 local_skills 记录与源目录', async () => {
    const rig = makeRig();
    const skillDir = writeSkill(rig.home, '.agents/skills', 'alpha', 'alpha');
    await rig.local.list({ scan: true });
    await rig.local.setEnabled({ name: 'alpha', enabled: true });
    const listing = await rig.local.setEnabled({ name: 'alpha', enabled: false });
    const skill = listing.skills.find((entry) => entry.name === 'alpha')!;
    expect(skill.status).toBe('disabled');
    expect(skill.botIds.sort()).toEqual(['bot_a', 'bot_b']);
    expect(await rig.skills.botSkillRow('bot_a', 'alpha')).toBeNull();
    expect(await rig.skills.botSkillRow('bot_b', 'alpha')).toBeNull();
    expect(existsSync(skillDir)).toBe(true);
  });

  it('来源目录消失：标记 missing、开关落回停用，但不删已有 bot_skills 行', async () => {
    const rig = makeRig();
    const skillDir = writeSkill(rig.home, '.agents/skills', 'alpha', 'alpha');
    await rig.local.list({ scan: true });
    await rig.local.setEnabled({ name: 'alpha', enabled: true });
    rmSync(skillDir, { recursive: true, force: true });

    const listing = await rig.local.list({ scan: true });
    const skill = listing.skills.find((entry) => entry.name === 'alpha')!;
    expect(skill.status).toBe('missing');
    expect(skill.statusReason).toContain('来源目录');
    // 库副本仍可用：Bot 的技能行不动。
    expect((await rig.skills.botSkillRow('bot_a', 'alpha'))?.status).toBe('active');
  });

  it('移除记录：先卸载所有 Bot 行，只删 local_skills 记录，绝不删源目录', async () => {
    const rig = makeRig();
    const skillDir = writeSkill(rig.home, '.agents/skills', 'alpha', 'alpha');
    await rig.local.list({ scan: true });
    await rig.local.setEnabled({ name: 'alpha', enabled: true });
    await rig.local.forget({ name: 'alpha' });
    expect(await rig.skills.botSkillRow('bot_a', 'alpha')).toBeNull();
    expect(existsSync(skillDir)).toBe(true);
    const row = rig.db.prepare('select name from local_skills where name = ?').get('alpha');
    expect(row).toBeUndefined();
  });

  it('同名规则不放宽：Bot 已有其它来源的同名技能时拒绝启用', async () => {
    const rig = makeRig();
    // 先给 bot_a 装一个同名的「git 导入」技能。
    const staging = path.join(rig.paths.cacheDir, 'staging', 'alpha');
    mkdirSync(staging, { recursive: true });
    writeFileSync(
      path.join(staging, 'SKILL.md'),
      '---\nname: alpha\ndescription: 来自 git 的 alpha\n---\n正文\n',
    );
    await rig.skills.installImported({
      botId: 'bot_a',
      conversationId: 'conv_x',
      name: 'alpha',
      scan: {
        name: 'alpha',
        description: '来自 git 的 alpha',
        files: [],
        declaredPermissions: {},
        runtimeDeps: [],
        compatibility: 'compatible',
        compatibilityReasons: [],
        risks: [],
        sandboxDeclaration: null,
      },
      sourceUrl: 'https://example.com/alpha.git',
      commitOid: '0123456789abcdef0123456789abcdef01234567',
      contentHash: 'hash-from-git',
      stagingDir: staging,
      reuseExisting: false,
    });

    writeSkill(rig.home, '.agents/skills', 'alpha', 'alpha');
    await rig.local.list({ scan: true });
    await expect(rig.local.setEnabled({ name: 'alpha', enabled: true })).rejects.toThrow(
      /同名技能/,
    );
  });
});
