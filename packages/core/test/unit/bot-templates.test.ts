import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  BOT_TEMPLATE_FORMAT,
  BOT_TEMPLATE_VERSION,
  type BotTemplate,
  type BotTemplateWorkflow,
} from '@kepcup/shared';
import { createSqliteDatabase } from '../../src/data/index.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import type { Clock } from '../../src/infra/clock.js';
import { botSkillDir, resolvePaths } from '../../src/infra/paths.js';
import { BotsService } from '../../src/domain/bots.js';
import { BotAvatarService } from '../../src/domain/avatars.js';
import { BotTemplateService } from '../../src/domain/bot-templates.js';
import { SkillsService } from '../../src/skills/registry.js';
import { scanSkillDir } from '../../src/skills/scan.js';
import { parseSkillDir } from '../../src/skills/parse.js';

/**
 * D48 Bot 模板（docs/design/48-bot-template-export.md）：
 *  - 导出：runtime 本机引用（MCP/连接/浏览器资料/InkCop/域名白名单）清空；preset
 *    头像保留、upload 头像内嵌字节；自写技能带文件、已导入技能只记来源。
 *  - 导入：sha256 防确认后替换；runtime 再清洗（防御纵深）；本机没有的智能体
 *    引擎回退内置；自写技能 staging 校验后 promote（真实 git 提交），单个失败
 *    跳过不回滚 Bot；已导入技能不安装、列清单提示。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'bot-templates-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stubLogger = { info() {}, warn() {}, error() {}, debug() {}, child: () => stubLogger };

interface Rig {
  db: SqliteDatabase;
  paths: ReturnType<typeof resolvePaths>;
  bots: BotsService;
  avatars: BotAvatarService;
  skills: SkillsService;
  templates: BotTemplateService;
}

function makeRig(
  agentSelectable?: (agentId: string) => boolean,
  workflows?: {
    exportForTemplate(botId: string): Promise<BotTemplateWorkflow[]>;
    importFromTemplate(
      botId: string,
      workflow: BotTemplateWorkflow,
    ): Promise<{ workflowId: string; name: string }>;
  },
): Rig {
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
  const bots = new BotsService(data, clock);
  const avatars = new BotAvatarService({ paths, clock, bots });
  const skills = new SkillsService({
    paths,
    db: data,
    clock,
    logger: stubLogger,
    bots: {
      get: async (id) => {
        const bot = await bots.get(id);
        return bot === null ? null : { id: bot.id, name: bot.name, status: bot.status };
      },
    },
    publish: () => {},
    jobs: { enqueue: async () => 'job_x' },
  });
  const templates = new BotTemplateService({
    paths,
    clock,
    logger: stubLogger,
    bots,
    avatars,
    skills,
    ...(agentSelectable !== undefined ? { agentSelectable } : {}),
    ...(workflows !== undefined ? { workflows } : {}),
  });
  return { db, paths, bots, avatars, skills, templates };
}

async function authorSkill(rig: Rig, botId: string, name: string): Promise<void> {
  const draft = path.join(rig.paths.cacheDir, 'drafts', `${name}-${botId}`);
  mkdirSync(path.join(draft, 'scripts'), { recursive: true });
  writeFileSync(
    path.join(draft, 'SKILL.md'),
    `---\nname: ${name}\ndescription: 自己写的 ${name}\n---\n步骤……`,
  );
  writeFileSync(path.join(draft, 'scripts', 'run.sh'), '#!/usr/bin/env bash\necho ok\n');
  await rig.skills.promoteAuthored({ botId, name, draftDir: draft });
  await rig.skills.activateAuthored(botId, name);
}

async function installImported(rig: Rig, botId: string, name: string): Promise<void> {
  const stagingDir = path.join(rig.paths.cacheDir, 'staging', `${name}-${botId}`);
  mkdirSync(stagingDir, { recursive: true });
  writeFileSync(
    path.join(stagingDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} 的描述\n---\n正文`,
  );
  await rig.skills.installImported({
    botId,
    conversationId: 'conv_x',
    name,
    scan: scanSkillDir(stagingDir, parseSkillDir(stagingDir)),
    sourceUrl: `https://example.com/${name}.git`,
    commitOid: '0123456789abcdef0123456789abcdef01234567',
    contentHash: `hash-${name}`,
    stagingDir,
    reuseExisting: false,
  });
}

/** 写一份合法的模板 JSON 到临时文件（供 inspect/import 的拒绝路径用）。 */
function writeTemplateJson(mutate: (template: BotTemplate) => void): string {
  const template: BotTemplate = {
    format: BOT_TEMPLATE_FORMAT,
    version: BOT_TEMPLATE_VERSION,
    exportedAt: 1_000_000,
    profile: {
      identity: { name: '模板Bot', bio: '来自模板' },
      persona: { personality: '耐心', tone: '', style: '', values: '', sample_dialogues: '' },
      role: { expertise: '排版', responsibilities: '' },
      boundaries: [],
      runtime: {
        model: '',
        light_model: '',
        network_policy: 'open',
        network_allowlist: [],
        mcp_server_ids: [],
        app_connection_ids: [],
        browser_profile: '',
        message_transport: '',
        inkcop_agent_keys: [],
        agent: { id: '', model: '', effort: '', permission: 'workspace', capabilities: null },
      },
      behavior: { proactive: true, quiet_hours: null, max_proactive_per_day: null },
    },
    skills: { authored: [], imported: [] },
    workflows: [],
  };
  mutate(template);
  const file = path.join(dir, `crafted-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(file, JSON.stringify(template), 'utf8');
  return file;
}

describe('Bot 模板导出', () => {
  it('runtime 本机引用清空；模型/网络模式/能力包保留；preset 头像原样', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({
      identity: { name: '小秘', bio: '整理助手', avatar: 'preset:circle:blue' },
      persona: { personality: '细致', tone: '温和', style: '', values: '', sample_dialogues: '' },
      runtime: {
        model: 'zhipu/glm-4.7',
        light_model: '',
        network_policy: 'allowlist',
        network_allowlist: ['intranet.corp'],
        mcp_server_ids: ['mcp_local'],
        app_connection_ids: [],
        browser_profile: 'shared-1',
        message_transport: '',
        inkcop_agent_keys: ['ink-1'],
        agent: { id: '', model: '', effort: '', permission: 'workspace', capabilities: ['web'] },
      },
    });
    const template = await rig.templates.buildTemplate(bot.id);
    expect(template.profile.runtime).toMatchObject({
      model: 'zhipu/glm-4.7',
      network_policy: 'allowlist',
      network_allowlist: [],
      mcp_server_ids: [],
      app_connection_ids: [],
      browser_profile: '',
      inkcop_agent_keys: [],
      agent: { capabilities: ['web'] },
    });
    expect(template.profile.identity.avatar).toBe('preset:circle:blue');
    expect(template.avatar).toBeUndefined();
    // preview 摘要给出剥离计数，确认页据此提示。
    const preview = await rig.templates.preview(bot.id);
    expect(preview.stripped).toEqual({
      mcpServers: 1,
      appConnections: 0,
      browserProfile: true,
      inkcopAgents: 1,
      networkAllowlist: 1,
    });
    expect(preview.model).toBe('zhipu/glm-4.7');
  });

  it('upload 头像内嵌字节、Profile 里剥离引用；自写技能带文件、已导入只记来源', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({ identity: { name: '猫猫', bio: '' } });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    await rig.avatars.upload(bot.id, 'image/png', png);
    await authorSkill(rig, bot.id, 'weekly-report');
    await rig.skills.disable(bot.id, 'weekly-report');
    await installImported(rig, bot.id, 'deploy');

    const template = await rig.templates.buildTemplate(bot.id);
    expect(template.profile.identity.avatar).toBeUndefined();
    expect(template.avatar).toEqual({ mime: 'image/png', base64: png.toString('base64') });
    expect(template.skills.authored).toEqual([
      {
        name: 'weekly-report',
        status: 'disabled',
        files: [
          { path: 'SKILL.md', base64: expect.any(String) },
          { path: 'scripts/run.sh', base64: expect.any(String) },
        ],
      },
    ]);
    expect(template.skills.imported).toEqual([
      { name: 'deploy', sourceUrl: 'https://example.com/deploy.git' },
    ]);
  });

  it('导出写文件且 JSON 可读（格式/版本字段齐全）', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({ identity: { name: '导出者', bio: '' } });
    await authorSkill(rig, bot.id, 'hello');
    const target = path.join(dir, `export-${Math.random().toString(36).slice(2, 8)}.json`);
    const result = await rig.templates.exportTo(bot.id, target);
    expect(result.counts).toEqual({ authoredSkills: 1, importedSkills: 0, hasAvatar: false });
    const parsed = JSON.parse(readFileSync(target, 'utf8'));
    expect(parsed.format).toBe(BOT_TEMPLATE_FORMAT);
    expect(parsed.version).toBe(BOT_TEMPLATE_VERSION);
    expect(parsed.skills.authored[0].name).toBe('hello');
  });
});

describe('Bot 模板导入', () => {
  it('跨设备往返：新 Bot 人设一致、自写技能落盘且 active、已导入技能只列清单', async () => {
    const source = makeRig();
    const bot = await source.bots.create({
      identity: { name: '原机', bio: 'bio' },
      persona: { personality: '沉稳', tone: '', style: '', values: '', sample_dialogues: '' },
    });
    await authorSkill(source, bot.id, 'weekly-report');
    await installImported(source, bot.id, 'deploy');
    const file = path.join(dir, `roundtrip-${Math.random().toString(36).slice(2, 8)}.json`);
    await source.templates.exportTo(bot.id, file);

    // 另一台设备：全新的 home/db。
    const target = makeRig();
    const { sha256, name } = target.templates.inspect(file);
    expect(name).toBe('原机');
    const result = await target.templates.importFrom(file, sha256);
    expect(result.installedSkills).toEqual([{ name: 'weekly-report', status: 'active' }]);
    expect(result.skippedImportedSkills).toEqual([
      { name: 'deploy', sourceUrl: 'https://example.com/deploy.git' },
    ]);
    expect(result.failedSkills).toEqual([]);

    const created = await target.bots.getOrThrow(result.botId);
    expect(created.profile.identity.name).toBe('原机');
    expect(created.profile.persona.personality).toBe('沉稳');
    expect(created.profile.runtime.mcp_server_ids).toEqual([]);
    expect(created.setupState ?? null).toBeNull();

    const skillDir = botSkillDir(target.paths, result.botId, 'weekly-report');
    expect(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain(
      '自己写的 weekly-report',
    );
    expect(await target.skills.botSkillRow(result.botId, 'weekly-report')).toMatchObject({
      kind: 'authored',
      status: 'active',
    });
    // deploy 未安装。
    expect(await target.skills.botSkillRow(result.botId, 'deploy')).toBeNull();
  });

  it('上传头像的圆角方遮罩随模板导出/导入；圆形（默认）不写入模板', async () => {
    const source = makeRig();
    const rounded = await source.bots.create({ identity: { name: '圆角', bio: '' } });
    const png = Buffer.from([9, 8, 7, 6]);
    await source.avatars.upload(rounded.id, 'image/png', png);
    await source.bots.setAvatarMask(rounded.id, 'rounded');

    const circle = await source.bots.create({ identity: { name: '圆形', bio: '' } });
    await source.avatars.upload(circle.id, 'image/png', png);

    const roundedTemplate = await source.templates.buildTemplate(rounded.id);
    expect(roundedTemplate.avatarMask).toBe('rounded');
    expect((await source.templates.buildTemplate(circle.id)).avatarMask).toBeUndefined();

    const file = path.join(dir, `mask-${Math.random().toString(36).slice(2, 8)}.json`);
    await source.templates.exportTo(rounded.id, file);

    const target = makeRig();
    const { sha256 } = target.templates.inspect(file);
    const result = await target.templates.importFrom(file, sha256);
    expect((await target.bots.getOrThrow(result.botId)).avatarMask).toBe('rounded');
  });

  it('上传头像的非零内边距随模板导出/导入；0（默认）不写入模板', async () => {
    const source = makeRig();
    const padded = await source.bots.create({ identity: { name: '有边距', bio: '' } });
    const png = Buffer.from([9, 8, 7, 6]);
    await source.avatars.upload(padded.id, 'image/png', png);
    await source.bots.setAvatarPadding(padded.id, 4);

    const plain = await source.bots.create({ identity: { name: '无边距', bio: '' } });
    await source.avatars.upload(plain.id, 'image/png', png);

    const paddedTemplate = await source.templates.buildTemplate(padded.id);
    expect(paddedTemplate.avatarPadding).toBe(4);
    expect((await source.templates.buildTemplate(plain.id)).avatarPadding).toBeUndefined();

    const file = path.join(dir, `padding-${Math.random().toString(36).slice(2, 8)}.json`);
    await source.templates.exportTo(padded.id, file);

    const target = makeRig();
    const { sha256 } = target.templates.inspect(file);
    const result = await target.templates.importFrom(file, sha256);
    expect((await target.bots.getOrThrow(result.botId)).avatarPadding).toBe(4);
  });

  it('强调色（accentColor）随模板导出/导入；默认 mono 与旧模板缺项都不写', async () => {
    const source = makeRig();
    const png = Buffer.from([9, 8, 7, 6]);
    const colored = await source.bots.create({ identity: { name: '有强调色', bio: '' } });
    await source.avatars.upload(colored.id, 'image/png', png);
    await source.bots.setAccentColor(colored.id, 'blue');

    const plain = await source.bots.create({ identity: { name: '默认色', bio: '' } });
    await source.avatars.upload(plain.id, 'image/png', png);

    expect((await source.templates.buildTemplate(colored.id)).accentColor).toBe('blue');
    expect((await source.templates.buildTemplate(plain.id)).accentColor).toBeUndefined();

    const file = path.join(dir, `accent-${Math.random().toString(36).slice(2, 8)}.json`);
    await source.templates.exportTo(colored.id, file);

    const target = makeRig();
    const { sha256 } = target.templates.inspect(file);
    const result = await target.templates.importFrom(file, sha256);
    // 上传头像的 Bot：强调色只能来自模板，不能靠预置串推导。
    expect((await target.bots.getOrThrow(result.botId)).accentColor).toBe('blue');

    // 旧模板（没有 accentColor 字段）照常导入，强调色留空由渲染端回退。
    const legacy = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete legacy.accentColor;
    const legacyFile = path.join(
      dir,
      `accent-legacy-${Math.random().toString(36).slice(2, 8)}.json`,
    );
    writeFileSync(legacyFile, JSON.stringify(legacy));
    const legacyTarget = makeRig();
    const legacyInspect = legacyTarget.templates.inspect(legacyFile);
    const legacyResult = await legacyTarget.templates.importFrom(legacyFile, legacyInspect.sha256);
    expect((await legacyTarget.bots.getOrThrow(legacyResult.botId)).accentColor).toBeUndefined();
  });

  it('分类（kind）随模板导出/导入；未分类与旧模板缺项都不写', async () => {
    const source = makeRig();
    const coding = await source.bots.create(
      { identity: { name: '编程搭档', bio: '' } },
      { interview: true },
    );
    await source.bots.setKindDuringSetup(coding.id, 'Coding'); // 内置 id 归一为 coding
    const plain = await source.bots.create({ identity: { name: '未分类', bio: '' } });

    expect((await source.templates.buildTemplate(coding.id)).kind).toBe('coding');
    expect((await source.templates.buildTemplate(plain.id)).kind).toBeUndefined();

    const file = path.join(dir, `kind-${Math.random().toString(36).slice(2, 8)}.json`);
    await source.templates.exportTo(coding.id, file);

    const target = makeRig();
    const { sha256 } = target.templates.inspect(file);
    const result = await target.templates.importFrom(file, sha256);
    expect((await target.bots.getOrThrow(result.botId)).kind).toBe('coding');

    // 旧模板（没有 kind 字段）照常导入：保持未分类，由消费方回退画像关键词。
    const legacy = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete legacy.kind;
    const legacyFile = path.join(dir, `kind-legacy-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(legacyFile, JSON.stringify(legacy));
    const legacyTarget = makeRig();
    const legacyInspect = legacyTarget.templates.inspect(legacyFile);
    const legacyResult = await legacyTarget.templates.importFrom(legacyFile, legacyInspect.sha256);
    expect((await legacyTarget.bots.getOrThrow(legacyResult.botId)).kind).toBeNull();
  });

  it('upload 头像随模板恢复；agent 引擎在本机不可用回退内置', async () => {
    const source = makeRig();
    const bot = await source.bots.create({
      identity: { name: '带图', bio: '' },
      runtime: {
        agent: {
          id: 'ghost-agent',
          model: 'm1',
          effort: '',
          permission: 'ask',
          capabilities: ['web'],
        },
      },
    });
    const png = Buffer.from([1, 2, 3, 4]);
    await source.avatars.upload(bot.id, 'image/png', png);
    const file = path.join(dir, `agent-${Math.random().toString(36).slice(2, 8)}.json`);
    await source.templates.exportTo(bot.id, file);

    const target = makeRig(() => false); // 本机没有任何可用智能体
    const { sha256 } = target.templates.inspect(file);
    const result = await target.templates.importFrom(file, sha256);
    const created = await target.bots.getOrThrow(result.botId);
    // 2026-11 修订三态：不可用的外部智能体回退**显式内置**（'' 已是「跟随应用
    // 默认」，不保证内置），任务模型清空、档位与能力包保留（应用级语义）。
    expect(created.profile.runtime.agent.id).toBe('builtin');
    expect(created.profile.runtime.agent.model).toBe('');
    expect(created.profile.runtime.agent.permission).toBe('ask');
    expect(created.profile.runtime.agent.capabilities).toEqual(['web']);
    // 头像恢复为 upload: 引用且字节可读。
    expect(created.avatar?.startsWith('upload:')).toBe(true);
    const read = await target.avatars.read(result.botId, created.avatar!.slice('upload:'.length));
    expect(Buffer.from(read.base64, 'base64')).toEqual(png);
  });

  it("模板携带 'builtin' 任务引擎直通（含任务模型），不受可选性校验影响", async () => {
    const source = makeRig();
    const bot = await source.bots.create({
      identity: { name: '内置任务', bio: '' },
      runtime: {
        agent: {
          id: 'builtin',
          model: 'custom:mock/mock-main',
          effort: '',
          permission: 'workspace',
          capabilities: null,
        },
      },
    });
    const file = path.join(dir, `builtin-${Math.random().toString(36).slice(2, 8)}.json`);
    await source.templates.exportTo(bot.id, file);

    const target = makeRig(() => false); // 本机没有任何可用外部智能体
    const { sha256 } = target.templates.inspect(file);
    const result = await target.templates.importFrom(file, sha256);
    const created = await target.bots.getOrThrow(result.botId);
    expect(created.profile.runtime.agent).toMatchObject({
      id: 'builtin',
      model: 'custom:mock/mock-main',
    });
  });

  it('sha256 不匹配拒绝（确认后文件被替换）', async () => {
    const rig = makeRig();
    const file = writeTemplateJson(() => {});
    await expect(rig.templates.importFrom(file, '0'.repeat(64))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('未知版本 / 非法 JSON / 路径穿越与绝对路径拒绝', () => {
    const rig = makeRig();
    const badVersion = writeTemplateJson((template) => {
      (template as unknown as { version: number }).version = 99;
    });
    expect(() => rig.templates.inspect(badVersion)).toThrowError(/version/);

    const notJson = path.join(dir, `notjson-${Math.random().toString(36).slice(2, 8)}.txt`);
    writeFileSync(notJson, 'not json', 'utf8');
    expect(() => rig.templates.inspect(notJson)).toThrowError(/JSON/);

    const traversal = writeTemplateJson((template) => {
      template.skills.authored = [
        {
          name: 'evil',
          status: 'active',
          files: [
            {
              path: '../evil.sh',
              base64: Buffer.from('x').toString('base64'),
            },
          ],
        },
      ];
    });
    expect(() => rig.templates.inspect(traversal)).toThrowError(/校验失败/);

    const absolute = writeTemplateJson((template) => {
      template.skills.authored = [
        {
          name: 'evil2',
          status: 'active',
          files: [{ path: '/etc/evil', base64: Buffer.from('x').toString('base64') }],
        },
      ];
    });
    expect(() => rig.templates.inspect(absolute)).toThrowError(/校验失败/);
  });

  it('单个技能安装失败（超单文件上限 / SKILL.md 名字不一致）跳过并报告，Bot 仍创建', async () => {
    const rig = makeRig();
    const big = Buffer.alloc(300 * 1024, 7).toString('base64');
    const mismatch = `---\nname: other-name\ndescription: 名字对不上\n---\n正文`;
    const file = writeTemplateJson((template) => {
      template.skills.authored = [
        { name: 'too-big', status: 'active', files: [{ path: 'SKILL.md', base64: big }] },
        {
          name: 'wrong-name',
          status: 'active',
          files: [{ path: 'SKILL.md', base64: Buffer.from(mismatch).toString('base64') }],
        },
      ];
    });
    const { sha256 } = rig.templates.inspect(file);
    const result = await rig.templates.importFrom(file, sha256);
    expect(result.installedSkills).toEqual([]);
    expect(result.failedSkills.map((skill) => skill.name).sort()).toEqual([
      'too-big',
      'wrong-name',
    ]);
    expect((await rig.bots.getOrThrow(result.botId)).profile.identity.name).toBe('模板Bot');
  });

  it('模板里残留的本机引用在导入时被强制清空（防御纵深）', async () => {
    const rig = makeRig();
    const file = writeTemplateJson((template) => {
      template.profile.runtime.mcp_server_ids = ['leaked-mcp'];
      template.profile.runtime.browser_profile = 'leaked-profile';
      template.profile.runtime.inkcop_agent_keys = ['leaked-ink'];
      template.profile.runtime.app_connection_ids = ['leaked-conn'];
      template.profile.runtime.network_allowlist = ['intranet.corp'];
      (template.profile.runtime as { message_transport: string }).message_transport =
        'inkcop-local';
    });
    const { sha256 } = rig.templates.inspect(file);
    const result = await rig.templates.importFrom(file, sha256);
    const runtime = (await rig.bots.getOrThrow(result.botId)).profile.runtime;
    expect(runtime.mcp_server_ids).toEqual([]);
    expect(runtime.browser_profile).toBe('');
    expect(runtime.inkcop_agent_keys).toEqual([]);
    expect(runtime.app_connection_ids).toEqual([]);
    expect(runtime.network_allowlist).toEqual([]);
    expect(runtime.message_transport).toBe('');
  });
});

describe('Bot 模板边界与限额', () => {
  it('头像只保留可移植的 preset 引用：脏值 / 超长值 / 裸 upload 引用全部丢弃', async () => {
    const rig = makeRig();
    const dirty = await rig.bots.create({
      identity: { name: '脏头像', bio: '', avatar: 'not-a-preset' as unknown as string },
    });
    expect((await rig.templates.buildTemplate(dirty.id)).profile.identity.avatar).toBeUndefined();

    const huge = await rig.bots.create({
      identity: { name: '超长头像', bio: '', avatar: `preset:${'x'.repeat(5000)}` },
    });
    expect((await rig.templates.buildTemplate(huge.id)).profile.identity.avatar).toBeUndefined();

    const legacy = await rig.bots.create({
      identity: { name: '旧相对路径', bio: '', avatar: 'avatars/legacy.png' },
    });
    expect((await rig.templates.buildTemplate(legacy.id)).profile.identity.avatar).toBeUndefined();

    const preset = await rig.bots.create({
      identity: { name: '正常预置', bio: '', avatar: 'preset:hex:red' },
    });
    expect((await rig.templates.buildTemplate(preset.id)).profile.identity.avatar).toBe(
      'preset:hex:red',
    );
  });

  it('imported 技能 library_id 为 null 时 sourceUrl 为 null，不抛错', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({ identity: { name: '来源', bio: '' } });
    await installImported(rig, bot.id, 'deploy');
    rig.db.prepare("update bot_skills set library_id = null where name = 'deploy'").run();
    const template = await rig.templates.buildTemplate(bot.id);
    expect(template.skills.imported).toEqual([{ name: 'deploy', sourceUrl: null }]);
  });

  it('authored 技能目录已不在磁盘（外部删除）时静默跳过', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({ identity: { name: '目录丢失', bio: '' } });
    await authorSkill(rig, bot.id, 'vanished');
    rmSync(botSkillDir(rig.paths, bot.id, 'vanished'), { recursive: true, force: true });
    const template = await rig.templates.buildTemplate(bot.id);
    expect(template.skills.authored).toEqual([]);
  });

  it('模板序列化超过 jsonBytes 上限时 exportTo 拒绝（不静默截断）', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({ identity: { name: '大模板', bio: '' } });
    // 5 个技能 × 3 个 256KB 文件 ≈ 3.9MB 二进制 → base64 ≈ 5.2MB > 4MB JSON 上限。
    for (let i = 0; i < 5; i++) {
      const name = `bulky-${i}`;
      const draft = path.join(rig.paths.cacheDir, 'drafts', `${name}-${bot.id}`);
      mkdirSync(draft, { recursive: true });
      writeFileSync(
        path.join(draft, 'SKILL.md'),
        `---\nname: ${name}\ndescription: 大文件技能 ${i}\n---\n正文`,
      );
      for (let j = 0; j < 3; j++) {
        writeFileSync(path.join(draft, `blob-${j}.bin`), Buffer.alloc(256 * 1024, i * 3 + j));
      }
      await rig.skills.promoteAuthored({ botId: bot.id, name, draftDir: draft });
      await rig.skills.activateAuthored(bot.id, name);
    }
    const target = path.join(dir, `too-big-${Math.random().toString(36).slice(2, 8)}.json`);
    await expect((async () => rig.templates.exportTo(bot.id, target))()).rejects.toThrowError(
      /上限/,
    );
    expect((await rig.templates.buildTemplate(bot.id)).skills.authored).toHaveLength(5);
  });

  it('exportTo 目标路径的父目录是文件时抛错，不产生半截文件', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({ identity: { name: '坏路径', bio: '' } });
    const notADir = path.join(dir, `plain-${Math.random().toString(36).slice(2, 8)}.txt`);
    writeFileSync(notADir, '占位', 'utf8');
    await expect(
      (async () => rig.templates.exportTo(bot.id, path.join(notADir, 'out.json')))(),
    ).rejects.toThrow();
    // mkdirSync 在写临时文件之前就失败：占位文件原样、目标从未被创建。
    expect(readFileSync(notADir, 'utf8')).toBe('占位');
  });

  it('技能目录含点文件 / 中文文件名时报可读错误并列出路径（不是 INTERNAL）', async () => {
    const rig = makeRig();
    const dotfile = await rig.bots.create({ identity: { name: '点文件', bio: '' } });
    await authorSkill(rig, dotfile.id, 'with-dotfile');
    writeFileSync(path.join(botSkillDir(rig.paths, dotfile.id, 'with-dotfile'), '.gitignore'), 'x');
    // buildTemplate / preview / exportTo 都是同步抛 AppError（不是裸 ZodError）。
    await expect((async () => rig.templates.buildTemplate(dotfile.id))()).rejects.toThrowError(
      /\.gitignore.*不可移植/s,
    );
    await expect((async () => rig.templates.preview(dotfile.id))()).rejects.toThrowError(
      /\.gitignore/,
    );

    const cjk = await rig.bots.create({ identity: { name: '中文名', bio: '' } });
    await authorSkill(rig, cjk.id, 'with-cjk');
    writeFileSync(path.join(botSkillDir(rig.paths, cjk.id, 'with-cjk'), '说明.md'), '说明');
    await expect(
      (async () => rig.templates.exportTo(cjk.id, path.join(dir, 'cjk.json')))(),
    ).rejects.toThrowError(/说明\.md/);
  });

  it('自写技能超过 20 个时导出拒绝（不静默截断）', async () => {
    const rig = makeRig();
    const bot = await rig.bots.create({ identity: { name: '多技能', bio: '' } });
    for (let i = 0; i < 21; i++) {
      await authorSkill(rig, bot.id, `tiny-${i}`);
    }
    await expect((async () => rig.templates.buildTemplate(bot.id))()).rejects.toThrowError(
      /超过 20 个/,
    );
  });

  it('P2：模板导出包含工作流；预览 / inspect 列出工作流；导入安装并记录失败项', async () => {
    const installed: Array<{ botId: string; workflowId: string }> = [];
    const port = {
      exportForTemplate: async (): Promise<BotTemplateWorkflow[]> => [
        {
          workflowId: 'weekly',
          name: '周报',
          files: [
            {
              path: 'workflow.md',
              base64: Buffer.from(
                '---\nid: weekly\nname: 周报\nsteps:\n  - id: s\n    type: script\n    run: "echo hi"\n---\n',
              ).toString('base64'),
            },
          ],
        },
      ],
      importFromTemplate: async (botId: string, workflow: BotTemplateWorkflow) => {
        if (workflow.workflowId === 'broken') throw new Error('坏工作流');
        installed.push({ botId, workflowId: workflow.workflowId });
        return { workflowId: workflow.workflowId, name: workflow.name };
      },
    };
    const rig = makeRig(undefined, port);
    const bot = await rig.bots.create({ identity: { name: '有工作流', bio: '' } });
    const template = await rig.templates.buildTemplate(bot.id);
    expect(template.workflows).toHaveLength(1);
    expect(template.workflows[0]!.workflowId).toBe('weekly');
    expect((await rig.templates.preview(bot.id)).workflows).toEqual([
      { workflowId: 'weekly', name: '周报', files: 1 },
    ]);

    // 带工作流的新模板：导出 → inspect → 导入（工作流安装）
    const file = path.join(dir, `with-wf-${Math.random().toString(36).slice(2, 8)}.json`);
    await rig.templates.exportTo(bot.id, file);
    const inspected = rig.templates.inspect(file);
    expect(inspected.workflows).toEqual([{ workflowId: 'weekly', name: '周报', files: 1 }]);
    const imported = await rig.templates.importFrom(file, inspected.sha256);
    expect(imported.installedWorkflows).toEqual([{ workflowId: 'weekly', name: '周报' }]);
    expect(imported.failedWorkflows).toEqual([]);
    expect(installed).toEqual([{ botId: imported.botId, workflowId: 'weekly' }]);

    // 旧模板（没有 workflows 字段）照样可读、可导入
    const oldFile = writeTemplateJson((t) => {
      delete (t as Partial<BotTemplate>).workflows;
    });
    const oldInspect = rig.templates.inspect(oldFile);
    expect(oldInspect.workflows).toEqual([]);
    const oldImport = await rig.templates.importFrom(oldFile, oldInspect.sha256);
    expect(oldImport.installedWorkflows).toEqual([]);

    // 单个工作流安装失败不阻塞创建（记入 failedWorkflows）
    const badPort = {
      ...port,
      exportForTemplate: async (): Promise<BotTemplateWorkflow[]> => [
        { workflowId: 'broken', name: '', files: [{ path: 'workflow.md', base64: 'eA==' }] },
      ],
    };
    const badRig = makeRig(undefined, badPort);
    const badBot = await badRig.bots.create({ identity: { name: '坏工作流', bio: '' } });
    const badFile = path.join(dir, `bad-wf-${Math.random().toString(36).slice(2, 8)}.json`);
    await badRig.templates.exportTo(badBot.id, badFile);
    const badInspected = badRig.templates.inspect(badFile);
    const badImport = await badRig.templates.importFrom(badFile, badInspected.sha256);
    expect(badImport.failedWorkflows).toEqual([{ workflowId: 'broken', reason: '坏工作流' }]);
    expect(badImport.botId).toBeTruthy();
  });
});
