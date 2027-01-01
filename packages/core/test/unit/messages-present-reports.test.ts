import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import type { SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { MessagesService } from '../../src/domain/messages.js';
import { insertProjectConversation } from '../support/projects.js';

/**
 * 右栏「产物 → 报告」数据源（`MessagesService.listPresentReports`）：
 * 按发卡 Bot（present.botId）列出对话里的 report 展示卡，时间倒序 + 键集分页；
 * 其它 Bot / 非 report 展示卡 / 被撤回 / 数据损坏的卡都排除；带可见会话白名单时
 * 只统计与返回这些会话。
 */

function mainDb(): SqliteDatabase {
  const raw = new Database(':memory:') as SqliteDatabase;
  runMigrations(raw, migrationsUrl('main'));
  return raw;
}

function addBot(raw: SqliteDatabase, id: string, name: string): void {
  raw
    .prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values (?, ?, '{}', 'active', 0, 0)",
    )
    .run(id, name);
}

function addConversation(raw: SqliteDatabase, id: string, botId: string): void {
  raw
    .prepare(
      "insert into conversations (id, type, direct_bot_id, last_seq, created_at) values (?, 'direct', ?, 0, 0)",
    )
    .run(id, botId);
}

const reportData = (summary: string, conclusion?: string) => ({
  summary,
  sections: [{ heading: '背景', body: '正文' }],
  ...(conclusion !== undefined ? { conclusion } : {}),
});

describe('MessagesService.listPresentReports', () => {
  it('按 Bot 列出 report 卡：时间倒序、排除别的 Bot / 非 report / 撤回 / 损坏卡', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addBot(raw, 'bot_b', '小贝');
    addConversation(raw, 'conv_a', 'bot_a');
    addConversation(raw, 'conv_b', 'bot_b');
    insertProjectConversation(raw, { id: 'conv_p', title: '发布组', leadBotId: 'bot_a' });
    const messages = new MessagesService(db, { now: () => 1 });

    const older = await messages.append({
      conversationId: 'conv_a',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: {
        kind: 'report',
        title: '季度复盘',
        data: reportData('一句话摘要', '结论'),
        botId: 'bot_a',
      },
      at: 1_000,
    });
    const inProject = await messages.append({
      conversationId: 'conv_p',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: {
        kind: 'report',
        title: '',
        data: reportData('项目组里的报告'),
        botId: 'bot_a',
      },
      at: 2_000,
    });
    const newest = await messages.append({
      conversationId: 'conv_b',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: { kind: 'report', title: '最新', data: reportData('另一对话'), botId: 'bot_a' },
      at: 4_000,
    });

    // 不计入的：别的 Bot 的 report、表格展示卡、普通文本、被撤回的 report、数据损坏的 report。
    await messages.append({
      conversationId: 'conv_a',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: { kind: 'report', title: '别人的', data: reportData('x'), botId: 'bot_b' },
      at: 3_500,
    });
    await messages.append({
      conversationId: 'conv_a',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: {
        kind: 'table',
        title: '表格',
        data: { columns: ['列'], rows: [['值']] },
        botId: 'bot_a',
      },
      at: 3_400,
    });
    await messages.append({
      conversationId: 'conv_a',
      senderType: 'bot',
      senderBotId: 'bot_a',
      kind: 'text',
      text: '普通文本消息',
      at: 3_300,
    });
    const recalled = await messages.append({
      conversationId: 'conv_a',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: { kind: 'report', title: '已撤回', data: reportData('x'), botId: 'bot_a' },
      at: 3_200,
    });
    raw.prepare("update messages set status = 'recalled' where id = ?").run(recalled.id);
    raw
      .prepare(
        'insert into messages (id, conversation_id, seq, sender_type, kind, content_json, status, created_at) ' +
          "values ('msg_broken', 'conv_a', 999, 'system', 'card', ?, 'normal', ?)",
      )
      .run(
        JSON.stringify({
          cardType: 'present',
          present: {
            kind: 'report',
            title: '坏数据',
            data: { summary: '缺少 sections' },
            botId: 'bot_a',
          },
        }),
        3_100,
      );

    const page1 = await messages.listPresentReports('bot_a', { limit: 2 });
    // total 是 SQL 候选卡计数（含 1 张数据损坏的 report 卡）；reports 跳过损坏卡。
    expect(page1.total).toBe(4);
    expect(page1.hasMore).toBe(true);
    expect(page1.reports.map((entry) => entry.messageId)).toEqual([newest.id, inProject.id]);
    expect(page1.reports[0]).toMatchObject({
      messageId: newest.id,
      conversationId: 'conv_b',
      conversationTitle: '',
      createdAt: 4_000,
      report: {
        title: '最新',
        summary: '另一对话',
        sections: [{ heading: '背景', body: '正文' }],
      },
    });
    expect('conclusion' in page1.reports[0]!.report).toBe(false);
    // 项目组会话标题带入；无标题的卡原样返回空串（展示层回落占位文案）。
    expect(page1.reports[1]).toMatchObject({
      conversationId: 'conv_p',
      conversationTitle: '发布组',
      report: { title: '', summary: '项目组里的报告' },
    });

    // 键集游标：从上一页最后一条往后取更早的。
    const last = page1.reports[page1.reports.length - 1]!;
    const page2 = await messages.listPresentReports('bot_a', {
      limit: 2,
      before: { createdAt: last.createdAt, messageId: last.messageId },
    });
    expect(page2.total).toBe(4);
    expect(page2.hasMore).toBe(false);
    expect(page2.reports.map((entry) => entry.messageId)).toEqual([older.id]);
    expect(page2.reports[0]!.report).toMatchObject({
      title: '季度复盘',
      summary: '一句话摘要',
      conclusion: '结论',
    });
    expect(page2.reports[0]!.messageSeq).toBe(older.seq);
  });

  it('带可见会话白名单时只统计与返回这些会话；空名单直接返回空', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addBot(raw, 'bot_b', '小贝');
    addConversation(raw, 'conv_a', 'bot_a');
    addConversation(raw, 'conv_b', 'bot_b');
    const messages = new MessagesService(db, { now: () => 1 });
    const inA = await messages.append({
      conversationId: 'conv_a',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: { kind: 'report', title: 'A', data: reportData('a'), botId: 'bot_a' },
      at: 1_000,
    });
    await messages.append({
      conversationId: 'conv_b',
      senderType: 'system',
      kind: 'card',
      cardType: 'present',
      cardPresent: { kind: 'report', title: 'B', data: reportData('b'), botId: 'bot_a' },
      at: 2_000,
    });

    const filtered = await messages.listPresentReports('bot_a', { conversationIds: ['conv_a'] });
    expect(filtered.total).toBe(1);
    expect(filtered.reports.map((entry) => entry.messageId)).toEqual([inA.id]);
    expect(filtered.hasMore).toBe(false);

    const none = await messages.listPresentReports('bot_a', { conversationIds: [] });
    expect(none).toEqual({ reports: [], total: 0, hasMore: false });
  });

  it('没有报告时返回空结果；limit 越界按运行时上限兜底', async () => {
    const raw = mainDb();
    const db = createSqliteDatabase(raw);
    addBot(raw, 'bot_a', '小艾');
    addConversation(raw, 'conv_a', 'bot_a');
    const messages = new MessagesService(db, { now: () => 1 });
    expect(await messages.listPresentReports('bot_a', {})).toEqual({
      reports: [],
      total: 0,
      hasMore: false,
    });

    for (let i = 0; i < 3; i += 1) {
      await messages.append({
        conversationId: 'conv_a',
        senderType: 'system',
        kind: 'card',
        cardType: 'present',
        cardPresent: { kind: 'report', title: `R${i}`, data: reportData(`s${i}`), botId: 'bot_a' },
        at: 1_000 + i,
      });
    }
    // limit 0 / 超大值在运行时被夹到 1..上限，不抛错。
    const tiny = await messages.listPresentReports('bot_a', { limit: 0 });
    expect(tiny.reports).toHaveLength(1);
    expect(tiny.hasMore).toBe(true);
    const huge = await messages.listPresentReports('bot_a', { limit: 9_999 });
    expect(huge.reports).toHaveLength(3);
    expect(huge.hasMore).toBe(false);
  });
});
