import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { MessagesService } from '../../src/domain/messages.js';
import type { Clock } from '../../src/infra/clock.js';
import { insertProjectConversation } from '../support/projects.js';

/**
 * D75 W1-B 按视角的读法（docs/design/30 §2.4.3）：Bot X = 共享行 + X 的私有
 * 条目；共享视角 = owner_bot_id IS NULL；用户 = 共享且非内部事务。过滤在
 * SQL 层完成，分页按视角取满。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'messages-viewer-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Rig {
  db: SqliteDatabase;
  messages: MessagesService;
  conversationId: string;
}

let rigCount = 0;

function withRig(fn: (rig: Rig) => void): void {
  const home = path.join(dir, `home-${rigCount++}`);
  mkdirSync(home, { recursive: true });
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  let tick = 0;
  const clock: Clock = { now: () => 1_000_000 + tick++ };
  const conversationId = `conv_${rigCount}`;
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_lead', 'lead', '{}', 'active', 0, 0)",
  ).run();
  insertProjectConversation(db, { id: conversationId, leadBotId: 'bot_lead' });
  try {
    fn({ db, messages: new MessagesService(db, clock), conversationId });
  } finally {
    closeDatabase(db);
  }
}

/**
 * seq 1 用户「找斑马」、2 X 交代、3 Y 交代、4 X 进度（可见）、5 X 结果、
 * 6 Y 结果、7 内部事件、8 用户「斑马呢」。
 */
function seed(rig: Rig): void {
  const { messages, conversationId } = rig;
  messages.append({ conversationId, senderType: 'user', kind: 'text', text: '帮我找斑马' });
  messages.appendTaskEvent({
    conversationId,
    ownerBotId: 'bot_x',
    taskId: 'run_tx',
    phase: 'brief',
    title: '找斑马',
    text: 'X 去找斑马',
  });
  messages.appendTaskEvent({
    conversationId,
    ownerBotId: 'bot_y',
    taskId: 'run_ty',
    phase: 'brief',
    text: 'Y 也去找斑马',
  });
  messages.append({
    conversationId,
    senderType: 'bot',
    senderBotId: 'bot_x',
    kind: 'text',
    text: '正在找斑马',
    taskOrigin: { taskId: 'run_tx' },
  });
  messages.appendTaskEvent({
    conversationId,
    ownerBotId: 'bot_x',
    taskId: 'run_tx',
    phase: 'result',
    text: '斑马在动物园',
  });
  messages.appendTaskEvent({
    conversationId,
    ownerBotId: 'bot_y',
    taskId: 'run_ty',
    phase: 'result',
    text: '斑马在草原',
  });
  messages.append({
    conversationId,
    senderType: 'system',
    kind: 'system_event',
    event: 'environment_installed',
    text: '已就绪',
    internal: true,
  });
  messages.append({ conversationId, senderType: 'user', kind: 'text', text: '斑马呢' });
}

const seqs = (rows: Array<{ seq: number }>) => rows.map((m) => m.seq);

describe('listForBot / listShared', () => {
  it('Bot 视角 = 共享行 + 自己的私有条目，按 seq 交错；共享视角不含任何私有行', () => {
    withRig((rig) => {
      seed(rig);
      expect(seqs(rig.messages.listForBot(rig.conversationId, 'bot_x'))).toEqual([
        1, 2, 4, 5, 7, 8,
      ]);
      expect(seqs(rig.messages.listForBot(rig.conversationId, 'bot_y'))).toEqual([
        1, 3, 4, 6, 7, 8,
      ]);
      expect(seqs(rig.messages.listShared(rig.conversationId))).toEqual([1, 4, 7, 8]);
      // list 仍是不分视角的原始读（宿主内部 / 测试用）。
      expect(rig.messages.list(rig.conversationId)).toHaveLength(8);
    });
  });

  it('分页在 SQL 层按视角取满，beforeSeq 续拉', () => {
    withRig((rig) => {
      seed(rig);
      expect(seqs(rig.messages.listForBot(rig.conversationId, 'bot_y', { limit: 3 }))).toEqual([
        6, 7, 8,
      ]);
      expect(
        seqs(rig.messages.listForBot(rig.conversationId, 'bot_y', { limit: 3, beforeSeq: 6 })),
      ).toEqual([1, 3, 4]);
      expect(seqs(rig.messages.listShared(rig.conversationId, { limit: 2, beforeSeq: 7 }))).toEqual(
        [1, 4],
      );
    });
  });

  it('D151 P2 全量尾分页：afterSeq 升序排他游标，可和 beforeSeq 冻结上界组合', () => {
    withRig((rig) => {
      seed(rig);
      // afterSeq 排他 + 升序：3 之后的可见行（bot_y 视角）是 4、6、7、8。
      expect(seqs(rig.messages.listForBot(rig.conversationId, 'bot_y', { afterSeq: 3 }))).toEqual([
        4, 6, 7, 8,
      ]);
      expect(
        seqs(rig.messages.listForBot(rig.conversationId, 'bot_y', { afterSeq: 3, limit: 2 })),
      ).toEqual([4, 6]);
      // 游标续拉（上一页最后一条 seq=6）。
      expect(
        seqs(
          rig.messages.listForBot(rig.conversationId, 'bot_y', {
            afterSeq: 6,
            beforeSeq: 9,
            limit: 2,
          }),
        ),
      ).toEqual([7, 8]);
      // 上界冻结：快照 7 之后写入的行不出现；共享视角同样支持。
      expect(
        seqs(rig.messages.listShared(rig.conversationId, { afterSeq: 1, beforeSeq: 8 })),
      ).toEqual([4, 7]);
      // 排他游标：游标本身不重复返回。
      expect(seqs(rig.messages.listShared(rig.conversationId, { afterSeq: 4 }))).toEqual([7, 8]);
    });
  });
});

describe('search / around 按视角', () => {
  it('search 按 owner 过滤 FTS 命中（task_event 文本同样入索引）', () => {
    withRig((rig) => {
      seed(rig);
      expect(
        seqs(rig.messages.search(rig.conversationId, '斑马', { viewerBotId: 'bot_x' })),
      ).toEqual([1, 2, 4, 5, 8]);
      expect(
        seqs(rig.messages.search(rig.conversationId, '斑马', { viewerBotId: 'bot_y' })),
      ).toEqual([1, 3, 4, 6, 8]);
      expect(seqs(rig.messages.search(rig.conversationId, '斑马', { viewerBotId: null }))).toEqual([
        1, 4, 8,
      ]);
    });
  });

  it('around 取视角内前后各 N 条，看不到的行不占名额', () => {
    withRig((rig) => {
      seed(rig);
      expect(seqs(rig.messages.around(rig.conversationId, 4, 2, 'bot_y'))).toEqual([1, 3, 4, 6, 7]);
      expect(seqs(rig.messages.around(rig.conversationId, 4, 1, 'bot_x'))).toEqual([2, 4, 5]);
      expect(seqs(rig.messages.around(rig.conversationId, 4, 1, null))).toEqual([1, 4, 7]);
      // 锚点对该视角不可见：只给前后各 N 条可见行。
      expect(seqs(rig.messages.around(rig.conversationId, 5, 1, 'bot_y'))).toEqual([4, 6]);
    });
  });
});

describe('摘要、预览、未读', () => {
  it('unsummarized 只返回共享行', () => {
    withRig((rig) => {
      seed(rig);
      expect(seqs(rig.messages.unsummarized(rig.conversationId, 8))).toEqual([1, 4, 7, 8]);
    });
  });

  it('latestPreviewByConversation 不取私有行；私有行不推进 last_message_at', () => {
    withRig((rig) => {
      rig.messages.append({
        conversationId: rig.conversationId,
        senderType: 'user',
        kind: 'text',
        text: '最后一句可见',
      });
      const before = rig.db
        .prepare('select last_message_at as t, last_seq as s from conversations where id = ?')
        .get(rig.conversationId) as { t: number; s: number };
      // 带 owner 的文本行（防御：私有行无论 kind 都不进预览）。
      rig.messages.append({
        conversationId: rig.conversationId,
        senderType: 'bot',
        senderBotId: 'bot_x',
        kind: 'text',
        text: '私有文本',
        ownerBotId: 'bot_x',
      });
      rig.messages.appendTaskEvent({
        conversationId: rig.conversationId,
        ownerBotId: 'bot_x',
        taskId: 'run_t',
        phase: 'result',
        text: '私有结果',
      });
      expect(rig.messages.latestPreviewByConversation()[rig.conversationId]?.text).toBe(
        '最后一句可见',
      );
      const after = rig.db
        .prepare('select last_message_at as t, last_seq as s from conversations where id = ?')
        .get(rig.conversationId) as { t: number; s: number };
      expect(after.s).toBe(before.s + 2);
      expect(after.t).toBe(before.t);
    });
  });

  it('countVisibleAfter 不计工作台排期的回执卡（用户自己的操作），其他来源的回执照计', () => {
    withRig((rig) => {
      const receipt = (origin: 'workbench' | 'tool'): void => {
        rig.messages.append({
          conversationId: rig.conversationId,
          senderType: 'system',
          kind: 'system_event',
          event: 'schedule_created',
          text: '回执',
          schedule: {
            id: `sch_${origin}`,
            botId: origin === 'workbench' ? null : 'bot_x',
            title: 't',
            note: '',
            kind: 'once',
            runAt: 1,
            cron: null,
            timezone: 'UTC',
            origin,
            status: 'active',
          },
        });
      };
      receipt('workbench');
      expect(rig.messages.countVisibleAfter(rig.conversationId, 0)).toBe(0);
      receipt('tool');
      expect(rig.messages.countVisibleAfter(rig.conversationId, 0)).toBe(1);
    });
  });

  it('countVisibleAfter 只数用户可见行（私有条目与内部事件不计）', () => {
    withRig((rig) => {
      seed(rig);
      expect(rig.messages.countVisibleAfter(rig.conversationId, 0)).toBe(3);
      expect(rig.messages.countVisibleAfter(rig.conversationId, 4)).toBe(1);
      expect(rig.messages.countVisibleAfter(rig.conversationId, 8)).toBe(0);
    });
  });
});

describe('转发的任务结果只供用户阅读（D75 §6.1，2026-11 修订）', () => {
  /**
   * 标准种子之上补一轮转发（seq 9-11）：X 的对话轮（run_turn1）把任务
   * run_tx 的结果原文发了出来，随后给出总结；另有一条任务自己发的行
   * （run_id = 任务 id）作对照。
   */
  function seedForward(rig: Rig): void {
    seed(rig);
    const { messages, conversationId } = rig;
    messages.append({
      conversationId,
      senderType: 'bot',
      senderBotId: 'bot_x',
      kind: 'text',
      text: '斑马报告全文很长',
      runId: 'run_turn1',
      taskOrigin: { taskId: 'run_tx' },
    });
    messages.append({
      conversationId,
      senderType: 'bot',
      senderBotId: 'bot_x',
      kind: 'text',
      text: '关键结论：斑马在三号区',
      runId: 'run_turn1',
    });
    messages.append({
      conversationId,
      senderType: 'bot',
      senderBotId: 'bot_x',
      kind: 'text',
      text: '斑马任务补充说明',
      runId: 'run_tx',
      taskOrigin: { taskId: 'run_tx' },
    });
  }

  it('listForBot / listShared 排除转发原文；任务自己的行与总结照常可见；list / listVisible 不受影响', () => {
    withRig((rig) => {
      seedForward(rig);
      expect(seqs(rig.messages.listForBot(rig.conversationId, 'bot_x'))).toEqual([
        1, 2, 4, 5, 7, 8, 10, 11,
      ]);
      expect(seqs(rig.messages.listForBot(rig.conversationId, 'bot_y'))).toEqual([
        1, 3, 4, 6, 7, 8, 10, 11,
      ]);
      expect(seqs(rig.messages.listShared(rig.conversationId))).toEqual([1, 4, 7, 8, 10, 11]);
      // 原始读（宿主内部 / 测试）与用户可见列表都仍含转发行。
      expect(rig.messages.list(rig.conversationId)).toHaveLength(11);
      expect(seqs(rig.messages.listVisible(rig.conversationId))).toEqual([1, 4, 8, 9, 10, 11]);
    });
  });

  it('search 命中不到转发原文；同一份内容经私有结果条目仍可搜到', () => {
    withRig((rig) => {
      seedForward(rig);
      expect(
        seqs(rig.messages.search(rig.conversationId, '斑马', { viewerBotId: 'bot_x' })),
      ).toEqual([1, 2, 4, 5, 8, 10, 11]);
      expect(seqs(rig.messages.search(rig.conversationId, '斑马', { viewerBotId: null }))).toEqual([
        1, 4, 8, 10, 11,
      ]);
    });
  });

  it('around 跳过转发原文，被排除的行不占名额', () => {
    withRig((rig) => {
      seedForward(rig);
      expect(seqs(rig.messages.around(rig.conversationId, 8, 1, 'bot_x'))).toEqual([7, 8, 10]);
      // 锚点是转发原文（对该视角不可见）：只给前后各 N 条可见行。
      expect(seqs(rig.messages.around(rig.conversationId, 9, 1, 'bot_x'))).toEqual([8, 10]);
    });
  });

  it('unsummarized 不含转发原文（总结消息是结果的长久记录）', () => {
    withRig((rig) => {
      seedForward(rig);
      expect(seqs(rig.messages.unsummarized(rig.conversationId, 11))).toEqual([1, 4, 7, 8, 10, 11]);
    });
  });
});
