import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { AttachmentsService, MAX_ATTACHMENT_BYTES } from '../../src/domain/attachments.js';
import { MessagesService, type AppendMessageInput } from '../../src/domain/messages.js';
import {
  createGeneratedMediaDelivery,
  mediaDeliveryResult,
  recordGeneratedFiles,
} from '../../src/tools/media-delivery.js';
import type { AppPaths } from '../../src/infra/paths.js';
import type { ToolGateway } from '../../src/gateway/index.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * 生成产物投递（createGeneratedMediaDelivery / mediaDeliveryResult）：逐文件的
 * 失败原因（过大 / 无权限 / 读不了 / 无对话上下文 / 发消息失败）必须随结果返回，
 * 且失败时不得留下孤儿附件行。
 */

const root = mkdtempSync(path.join(tmpdir(), 'media-delivery-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const identity: RunIdentity = {
  runId: 'run_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'turn',
};

let db: SqliteDatabase;
let attachments: AttachmentsService;
let workspace: string;
let appended: unknown[];
let published: Message[];
let warnings: string[];
let infos: Array<{ fields: Record<string, unknown>; msg: string }>;
let realMessages: MessagesService;

function migrationsUpTo(maxVersion: number): string {
  const source = migrationsUrl('main');
  const target = mkdtempSync(path.join(root, 'migrations-'));
  for (const name of readdirSync(source)) {
    if (!/^\d{4}_.*\.sql$/.test(name)) continue;
    if (Number(name.slice(0, 4)) > maxVersion) continue;
    copyFileSync(path.join(source, name), path.join(target, name));
  }
  return target;
}

beforeEach(() => {
  const home = mkdtempSync(path.join(root, 'home-'));
  workspace = path.join(home, 'ws');
  mkdirSync(workspace, { recursive: true });
  db = openDatabase({
    path: path.join(root, `db-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 5), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUpTo(31));
  // 0078 主体缝给 messages 加的三列（fixture 钉在 0031 旧表型上；append 的
  // INSERT 现在带这三列，需补齐到 head 形状——本夹具不触发 updated_at 触发器，
  // 无需重建触发器，列保持 NULL 即单用户休眠形状）。
  db.exec('alter table messages add column sender_principal_id text;');
  db.exec('alter table messages add column sender_name text;');
  db.exec('alter table messages add column updated_at integer;');
  // 0045：conversations.archived_at（append 读 last_seq / archived_at 判定归档会话恢复）。
  db.exec('alter table conversations add column archived_at integer;');
  db.prepare(
    "insert into conversations (id, type, created_at) values ('conv_1', 'group', 1)",
  ).run();
  db.pragma('foreign_keys = OFF');
  const dataDb = createSqliteDatabase(db);
  attachments = new AttachmentsService({
    db: dataDb,
    paths: { home } as AppPaths,
    clock: { now: () => 1000 },
  });
  realMessages = new MessagesService(dataDb, { now: () => 1000 });
  appended = [];
  published = [];
  warnings = [];
  infos = [];
});

function gateway(denied: string[] = []): ToolGateway {
  return {
    checkPath: (_identity: RunIdentity, target: string) =>
      denied.includes(target)
        ? { kind: 'needs_grant', resolvedPath: target, reason: '需要授权', sensitive: false }
        : { kind: 'allowed', resolvedPath: target },
  } as unknown as ToolGateway;
}

function delivery(
  options: {
    denied?: string[];
    appendThrows?: boolean;
    publishThrows?: boolean;
    /** 在 append 真正执行前改动现场（模拟绑定附件时出错）。 */
    beforeAppend?: (input: AppendMessageInput) => void;
    id?: RunIdentity;
    /** D125 补丁：hostOwned 投递的白名单根。 */
    hostOwnedRoot?: string;
    /** D153：后台任务（媒体不自动投递）。 */
    background?: boolean;
  } = {},
) {
  return createGeneratedMediaDelivery({
    identity: options.id ?? identity,
    ...(options.background !== undefined ? { background: options.background } : {}),
    gateway: gateway(options.denied),
    attachments,
    messages: {
      append: async (input: AppendMessageInput) => {
        if (options.appendThrows === true) throw new Error('db locked');
        options.beforeAppend?.(input);
        appended.push(input);
        return await realMessages.append(input);
      },
    },
    onBotMessage: (message) => {
      if (options.publishThrows === true) throw new Error('subscriber boom');
      published.push(message);
    },
    logger: {
      warn: (_fields, msg) => warnings.push(msg),
      info: (fields, msg) => infos.push({ fields, msg }),
    },
    guessMime: () => 'application/octet-stream',
    ...(options.hostOwnedRoot !== undefined ? { hostArtifactRoot: options.hostOwnedRoot } : {}),
  });
}

function write(name: string, bytes: Buffer | string): string {
  const file = path.join(workspace, name);
  writeFileSync(file, bytes);
  return file;
}

function attachmentRows(): number {
  return (db.prepare('select count(*) as n from attachments').get() as { n: number }).n;
}

describe('createGeneratedMediaDelivery', () => {
  it('全部成功：一条消息带全部附件，delivered 列出原路径', async () => {
    const a = write('a.png', 'aaa');
    const b = write('b.png', 'bbb');
    const outcome = await delivery().send([a, b], '');
    expect(outcome).toEqual({ delivered: [a, b], failed: [] });
    expect(appended).toHaveLength(1);
    expect(published).toHaveLength(1);
    const bound = db.prepare('select message_id from attachments').all() as Array<{
      message_id: string | null;
    }>;
    const messageId = published[0]?.id;
    expect(messageId).toBeDefined();
    expect(bound.map((row) => row.message_id)).toEqual([messageId, messageId]);
    expect(published[0]?.attachments.map((att) => att.fileName)).toEqual(['a.png', 'b.png']);
  });

  it('超过附件上限：该文件进 failed（带 MB 说明），其余照常送达', async () => {
    const big = write('big.mp4', Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
    const small = write('ok.png', 'ok');
    const outcome = await delivery().send([big, small], '');
    expect(outcome.delivered).toEqual([small]);
    expect(outcome.failed).toHaveLength(1);
    expect(outcome.failed[0]?.path).toBe(big);
    expect(outcome.failed[0]?.reason).toContain('文件过大');
    expect(outcome.failed[0]?.reason).toContain('30.0MB');
    expect(attachmentRows()).toBe(1);
  });

  it('无读取权限 / 文件不存在 / 空文件：逐项失败并带原因，不发消息', async () => {
    const denied = write('d.png', 'x');
    const empty = write('empty.png', '');
    const missing = path.join(workspace, 'missing.png');
    const outcome = await delivery({ denied: [denied] }).send([denied, missing, empty], '');
    expect(outcome.delivered).toEqual([]);
    expect(outcome.failed.map((f) => f.path)).toEqual([denied, missing, empty]);
    expect(outcome.failed[0]?.reason).toContain('没有读取权限');
    expect(outcome.failed[1]?.reason).toContain('读取文件失败');
    expect(outcome.failed[2]?.reason).toContain('上传附件失败');
    expect(appended).toHaveLength(0);
    expect(attachmentRows()).toBe(0);
  });

  it('没有对话上下文：全部失败', async () => {
    const a = write('a.png', 'aaa');
    const outcome = await delivery({ id: { ...identity, conversationId: null } }).send([a], '');
    expect(outcome.delivered).toEqual([]);
    expect(outcome.failed[0]?.reason).toContain('没有对话上下文');
  });

  it('发消息失败：已上传的附件被回收（不留孤儿行/文件），全部记为失败', async () => {
    const a = write('a.png', 'aaa');
    const outcome = await delivery({ appendThrows: true }).send([a], '');
    expect(outcome.delivered).toEqual([]);
    expect(outcome.failed[0]?.reason).toContain('消息发送失败');
    expect(attachmentRows()).toBe(0);
    expect(published).toHaveLength(0);
  });

  it('事件发布抛错：消息已落库、附件已绑定，仍算投递成功（不让模型补发造成重复），只记日志', async () => {
    const a = write('a.png', 'aaa');
    const outcome = await delivery({ publishThrows: true }).send([a], '图');
    expect(outcome).toEqual({ delivered: [a], failed: [] });
    expect(warnings).toHaveLength(1);
    const messages = db.prepare('select id from messages').all() as Array<{ id: string }>;
    expect(messages).toHaveLength(1);
    const rows = db.prepare('select message_id from attachments').all() as Array<{
      message_id: string | null;
    }>;
    expect(rows.map((row) => row.message_id)).toEqual([messages[0]?.id]);
  });

  it('绑定附件失败（append 同事务回滚）：不留下无附件的空 caption 消息，附件被回收', async () => {
    const a = write('a.png', 'aaa');
    const b = write('b.png', 'bbb');
    const outcome = await delivery({
      beforeAppend: (input) => {
        // 模拟其中一个附件行在绑定前消失 → 绑定 update 命中 0 行。
        db.prepare('delete from attachments where id = ?').run(input.attachmentIds?.[1]);
      },
    }).send([a, b], '说明文字');
    expect(outcome.delivered).toEqual([]);
    expect(outcome.failed.map((f) => f.path)).toEqual([a, b]);
    expect(outcome.failed[0]?.reason).toContain('消息发送失败');
    expect((db.prepare('select count(*) as n from messages').get() as { n: number }).n).toBe(0);
    expect((db.prepare('select count(*) as n from messages_fts').get() as { n: number }).n).toBe(0);
    expect(attachmentRows()).toBe(0);
    expect(published).toHaveLength(0);
  });

  it('任务循环：消息归属当前任务', async () => {
    const a = write('a.png', 'aaa');
    await delivery({ id: { ...identity, loopType: 'task' } }).send([a], '');
    expect((appended[0] as { taskOrigin?: { taskId: string } }).taskOrigin).toEqual({
      taskId: 'run_1',
    });
  });
});

/**
 * D125 补丁：执行型插件产物在 `{home}/plugin-data/` 下（对网关不可读）。
 * hostOwned 投递只在显式配置的数据根内直接读文件，绝不回落成任意读。
 */
describe('hostOwned 插件产物投递（D125 补丁）', () => {
  it('数据根内的文件直接读取并投递（不走 gateway.checkPath）', async () => {
    const pluginRoot = path.join(root, 'plugin-data-hosted');
    const artifactDir = path.join(pluginRoot, 'io.test', 'img', 'artifacts');
    mkdirSync(artifactDir, { recursive: true });
    const file = path.join(artifactDir, 'cat.png');
    writeFileSync(file, 'plugin-png');
    // gateway 对应用数据目录恒拒绝——hostOwned 不应调用它。
    const outcome = await delivery({ denied: [file], hostOwnedRoot: pluginRoot }).send([file], '', {
      hostOwned: true,
    });
    expect(outcome).toEqual({ delivered: [file], failed: [] });
    expect(published).toHaveLength(1);
  });

  it('数据根之外的文件被拒绝，原因说明不是插件产物', async () => {
    const pluginRoot = path.join(root, 'plugin-data-outside');
    mkdirSync(pluginRoot, { recursive: true });
    const file = write('outside.png', 'not-a-plugin-artifact');
    const outcome = await delivery({ hostOwnedRoot: pluginRoot }).send([file], '', {
      hostOwned: true,
    });
    expect(outcome.delivered).toEqual([]);
    expect(outcome.failed[0]?.path).toBe(file);
    expect(outcome.failed[0]?.reason).toContain('插件产物');
    expect(attachmentRows()).toBe(0);
  });

  it('未配置数据根：hostOwned 投递失败（拒绝任意读）', async () => {
    const pluginRoot = path.join(root, 'plugin-data-unconfigured');
    const file = path.join(pluginRoot, 'io.test', 'img', 'artifacts', 'a.png');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'x');
    const outcome = await delivery().send([file], '', { hostOwned: true });
    expect(outcome.delivered).toEqual([]);
    expect(outcome.failed[0]?.reason).toContain('插件产物目录未配置');
  });

  it('数据根内指向根外的符号链接被拒绝（canonicalPath 解析后再判根）', async () => {
    const pluginRoot = path.join(root, 'plugin-data-symlink');
    const artifactDir = path.join(pluginRoot, 'io.test', 'img', 'artifacts');
    mkdirSync(artifactDir, { recursive: true });
    const secret = path.join(root, 'plugin-data-symlink-secret.txt');
    writeFileSync(secret, 'outside-the-root');
    const link = path.join(artifactDir, 'leak.png');
    symlinkSync(secret, link);
    const outcome = await delivery({ hostOwnedRoot: pluginRoot }).send([link], '', {
      hostOwned: true,
    });
    expect(outcome.delivered).toEqual([]);
    expect(outcome.failed[0]?.path).toBe(link);
    expect(outcome.failed[0]?.reason).toContain('插件产物');
    expect(attachmentRows()).toBe(0);
  });
});

describe('mediaDeliveryResult', () => {
  it('全部送达：不回路径', () => {
    const result = mediaDeliveryResult({
      generated: '语音',
      saved: ['/ws/a.mp3'],
      outcome: { delivered: ['/ws/a.mp3'], failed: [] },
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('已作为消息附件显示');
    expect(result.content).not.toContain('/ws/a.mp3');
  });

  it('未报告也未失败的文件（防御）：同样视为未送达', () => {
    const result = mediaDeliveryResult({
      generated: '2 张图片',
      saved: ['/ws/1.png', '/ws/2.png'],
      outcome: { delivered: ['/ws/1.png'], failed: [] },
    });
    expect(result.content).toContain('/ws/2.png');
    expect(result.content).not.toContain('已作为消息附件显示在用户的对话界面中。无需');
  });

  it('插件私有产物投递失败：不回不可读路径、不引导 attachment_paths 补发', () => {
    const result = mediaDeliveryResult({
      generated: '语音',
      saved: ['/home/plugin-data/io.test/tts/artifacts/a.mp3'],
      outcome: {
        delivered: [],
        failed: [
          {
            path: '/home/plugin-data/io.test/tts/artifacts/a.mp3',
            reason: '文件过大（30.0MB，附件上限 25.0MB）',
          },
        ],
      },
      privateArtifacts: true,
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('私有数据目录');
    expect(result.content).toContain('文件过大');
    expect(result.content).not.toContain('/home/plugin-data');
    expect(result.content).not.toContain('attachment_paths');
    expect(result.content).not.toContain('保存在 workspace');
  });
});

/**
 * D153：后台任务的生成媒体不自动投递——不落消息、不登记文件卡；工具结果把
 * 保存路径交回任务，由结算后的后台轮决定是否发送。前台行为逐字节不变。
 */
describe('D153 background media (suppressed)', () => {
  it('后台：不上传、不发消息、不落附件，返回 suppressed 并记结构化日志（不含路径）', async () => {
    const a = write('bg.png', 'png');
    const outcome = await delivery({ background: true }).send([a], '说明文字');
    expect(outcome).toEqual({ delivered: [], failed: [], suppressed: true });
    expect(appended).toHaveLength(0);
    expect(published).toHaveLength(0);
    expect(attachmentRows()).toBe(0);
    expect(infos).toHaveLength(1);
    expect(infos[0]?.fields).toEqual({
      event: 'background_suppressed_media',
      taskId: 'run_1',
      files: 1,
    });
    expect(JSON.stringify(infos[0]?.fields)).not.toContain('bg.png');
    expect(JSON.stringify(infos[0]?.fields)).not.toContain('说明文字');
  });

  it('前台（显式 background: false）仍照常投递，偶发不变', async () => {
    const a = write('fg.png', 'png');
    const outcome = await delivery({ background: false }).send([a], '');
    expect(outcome).toEqual({ delivered: [a], failed: [] });
    expect(appended).toHaveLength(1);
    expect(published).toHaveLength(1);
    expect(infos).toEqual([]);
  });

  it('mediaDeliveryResult suppressed：报路径并交给结算后的后台轮', () => {
    const result = mediaDeliveryResult({
      generated: '语音',
      saved: ['/ws/a.mp3'],
      outcome: { delivered: [], failed: [], suppressed: true },
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('后台任务不自动投递媒体');
    expect(result.content).toContain('/ws/a.mp3');
    expect(result.content).toContain('由结算后的后台轮决定是否发送');
    expect(result.content).not.toContain('已作为消息附件显示');
  });

  it('抑制 + 插件私有产物：不给不可读路径、不承诺投递', () => {
    const result = mediaDeliveryResult({
      generated: '3 张图片',
      saved: ['/home/plugin-data/io.test/img/artifacts/a.png'],
      outcome: { delivered: [], failed: [], suppressed: true },
      privateArtifacts: true,
    });
    expect(result.content).toContain('不会自动投递到对话');
    expect(result.content).toContain('私有数据目录');
    expect(result.content).not.toContain('/home/plugin-data');
  });

  it('recordGeneratedFiles：投递成功也登记；suppressed 时不登记', () => {
    const recorded: string[] = [];
    recordGeneratedFiles(['/ws/a.png'], { delivered: [], failed: [], suppressed: true }, (file) =>
      recorded.push(file),
    );
    expect(recorded).toEqual([]);
    recordGeneratedFiles(['/ws/a.png'], { delivered: ['/ws/a.png'], failed: [] }, (file) =>
      recorded.push(file),
    );
    expect(recorded).toEqual(['/ws/a.png']);
    recordGeneratedFiles(['/ws/a.png'], null, (file) => recorded.push(file));
    expect(recorded).toEqual(['/ws/a.png', '/ws/a.png']);
  });
});
