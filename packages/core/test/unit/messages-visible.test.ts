import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  INTERNAL_SYSTEM_EVENTS,
  isEphemeralApprovalCardType,
  messageSchema,
  type Message,
} from '@kepcup/shared';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { MessagesService, isVisibleToUser } from '../../src/domain/messages.js';
import type { Clock } from '../../src/infra/clock.js';
import { insertProjectConversation } from '../support/projects.js';

const dir = mkdtempSync(path.join(tmpdir(), 'messages-visible-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Rig {
  db: SqliteDatabase;
  messages: MessagesService;
  conversationId: string;
}

let rigCount = 0;

function makeRig(): Rig {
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
    "insert or ignore into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_lead', 'lead', '{}', 'active', 0, 0)",
  ).run();
  insertProjectConversation(db, { id: conversationId, leadBotId: 'bot_lead' });
  return { db, messages: new MessagesService(createSqliteDatabase(db), clock), conversationId };
}

async function append(rig: Rig, input: Parameters<MessagesService['append']>[0]): Promise<Message> {
  return await rig.messages.append({ conversationId: rig.conversationId, ...input });
}

/** 在 rig 上追加一个新会话（latestPreviewByConversation 的多会话用例）。 */
let extraConversationCount = 0;
function addConversation(rig: Rig): string {
  const id = `conv_extra_${extraConversationCount++}`;
  insertProjectConversation(rig.db, { id, leadBotId: 'bot_lead' });
  return id;
}

describe('messages.listVisible（消息原则的存储层过滤）', () => {
  it('SQL 过滤与 isVisibleToUser 谓词在各类消息形态上一致', async () => {
    const rig = makeRig();
    try {
      await append(rig, { senderType: 'user', kind: 'text', text: '用户的发言' });
      await append(rig, { senderType: 'bot', kind: 'text', text: 'Bot 的发言' });
      // internal 标记（事件名也在集合内）：隐藏
      await append(rig, {
        senderType: 'system',
        kind: 'system_event',
        event: 'environment_installed',
        text: '已就绪',
        internal: true,
      });
      // 历史存量行（无标记，事件名在集合内）：隐藏
      await append(rig, {
        senderType: 'system',
        kind: 'system_event',
        event: 'wiki_ingested',
        text: '旧版本入库事件',
      });
      // 不在集合内的系统事件（run_interrupted）：可见
      await append(rig, {
        senderType: 'system',
        kind: 'system_event',
        event: 'run_interrupted',
        text: '执行被中断',
      });
      // 标记优先于事件名（事件名不在集合内但带 internal）：隐藏
      await append(rig, {
        senderType: 'system',
        kind: 'system_event',
        event: 'deploy_done',
        text: '标记生效',
        internal: true,
      });
      // 中途权限弹窗与其 record 折叠记录（自动决定 / 外发 / 污点）都不进用户
      // 可见流：卡片通知是只发到当前会话的内存态提示，从不落库（这里直接用
      // append 铺存量行是为了断言读取路径把旧版本遗留行也一并排除）。
      // 导入 / 安装 / 移交卡留在对话里。
      await append(rig, { senderType: 'system', kind: 'card', cardType: 'access' });
      await append(rig, { senderType: 'system', kind: 'card', cardType: 'environment' });
      await append(rig, { senderType: 'system', kind: 'card', cardType: 'skill_import' });
      // 移交进度卡与任务卡：可见。
      await append(rig, { senderType: 'system', kind: 'card', cardType: 'bot_handover' });
      await append(rig, { senderType: 'system', kind: 'card', cardType: 'task' });
      // 空 event 名的 system_event：可见（与谓词的 `?? ''` 行为一致）
      await append(rig, {
        senderType: 'system',
        kind: 'system_event',
        event: '',
        text: '无名事件',
      });
      // 折叠记录：自动决定 / 外发 / 污点相关的中途权限卡（record）同样排除。
      await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'command',
        cardRecord: true,
      });
      await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'egress',
        cardRecord: true,
      });
      // 普通中途权限卡（用户在 dock 里处理过的）也不进用户可见流；非权限卡的 record 不影响。
      await append(rig, { senderType: 'system', kind: 'card', cardType: 'mcp_tool' });

      const all = await rig.messages.list(rig.conversationId, { limit: 200 });
      expect(all).toHaveLength(15);
      const visible = await rig.messages.listVisible(rig.conversationId, { limit: 200 });
      expect(visible).toEqual(all.filter(isVisibleToUser));
      expect(visible).toHaveLength(8);
      expect(
        visible.map((m) =>
          m.kind === 'card' ? (m.content as { cardType: string }).cardType : m.kind,
        ),
      ).toEqual([
        'text',
        'text',
        'system_event',
        'environment',
        'skill_import',
        'bot_handover',
        'task',
        'system_event',
      ]);
      // Bot 上下文同样排除全部中途权限卡（含 record 折叠记录）
      const botView = await rig.messages.listForBot(rig.conversationId, 'bot_lead', {
        limit: 200,
      });
      const noEphemeral = (view: Message[]) =>
        view.every(
          (m) =>
            m.kind !== 'card' ||
            !isEphemeralApprovalCardType((m.content as { cardType?: string }).cardType ?? ''),
        );
      expect(noEphemeral(botView)).toBe(true);
      expect(
        botView
          .filter((m) => m.kind === 'card')
          .map((m) => (m.content as { cardType: string }).cardType),
      ).toEqual(['environment', 'skill_import', 'bot_handover', 'task']);
      const sharedView = await rig.messages.listShared(rig.conversationId, { limit: 200 });
      expect(noEphemeral(sharedView)).toBe(true);
      // list 不变：Bot 上下文仍含内部事件。
      expect(all.filter((m) => m.kind === 'system_event')).toHaveLength(5);
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('中途权限卡不推进 last_message_at，安装卡会', async () => {
    const rig = makeRig();
    try {
      await append(rig, { senderType: 'user', kind: 'text', text: '你好', at: 5_000 });
      const readAt = () =>
        (
          rig.db
            .prepare('select last_message_at as at from conversations where id = ?')
            .get(rig.conversationId) as { at: number }
        ).at;
      expect(readAt()).toBe(5_000);
      await append(rig, { senderType: 'system', kind: 'card', cardType: 'access', at: 9_000 });
      expect(readAt()).toBe(5_000);
      await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'environment',
        at: 11_000,
      });
      expect(readAt()).toBe(11_000);
      await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'bot_handover',
        at: 12_000,
      });
      expect(readAt()).toBe(12_000);
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('分页计数只含可见消息：内部事件密集处不出现短页，续拉完整覆盖历史', async () => {
    const rig = makeRig();
    try {
      // 30 组「内部事件 + 可见发言」交错；旧实现（先取原始行再过滤）在
      // limit=10 的页里只能取到 5 条可见消息。
      for (let i = 0; i < 30; i++) {
        await append(rig, {
          senderType: 'system',
          kind: 'system_event',
          event: 'environment_installed',
          text: `安装完成 ${i}`,
          internal: true,
        });
        await append(rig, { senderType: 'user', kind: 'text', text: `发言 ${i}` });
      }
      expect(await rig.messages.list(rig.conversationId, { limit: 200 })).toHaveLength(60);

      const page = await rig.messages.listVisible(rig.conversationId, { limit: 10 });
      expect(page).toHaveLength(10);
      expect(page.every((m) => isVisibleToUser(m))).toBe(true);
      // 首页是「最新」的 10 条可见消息（可见消息占偶数 seq）。
      expect(page.map((m) => m.seq)).toEqual([42, 44, 46, 48, 50, 52, 54, 56, 58, 60]);

      // beforeSeq 续拉（UI 的 prepend 拼接）走完整个历史：无重复、无遗漏、
      // 拼完后全局严格升序。
      let history: Message[] = [];
      let cursor: number | undefined;
      for (let guard = 0; guard < 20; guard++) {
        const batch = await rig.messages.listVisible(rig.conversationId, {
          ...(cursor !== undefined ? { beforeSeq: cursor } : {}),
          limit: 10,
        });
        if (batch.length === 0) break;
        history = [...batch, ...history];
        cursor = batch[0]!.seq;
      }
      expect(history).toHaveLength(30);
      expect(history.map((m) => m.seq)).toEqual(Array.from({ length: 30 }, (_, i) => (i + 1) * 2));
      expect(new Set(history.map((m) => m.id)).size).toBe(30);
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('INTERNAL_SYSTEM_EVENTS 的 SQL 镜像覆盖集合内每个事件名（防漏网）', async () => {
    const rig = makeRig();
    try {
      for (const event of INTERNAL_SYSTEM_EVENTS) {
        await append(rig, {
          senderType: 'system',
          kind: 'system_event',
          event,
          text: `${event} 无标记存量行`,
        });
      }
      await append(rig, {
        senderType: 'system',
        kind: 'system_event',
        event: 'run_interrupted',
        text: '可见',
      });
      const visible = await rig.messages.listVisible(rig.conversationId, { limit: 200 });
      expect(visible.map((m) => (m.content as { event?: string }).event)).toEqual([
        'run_interrupted',
      ]);
    } finally {
      closeDatabase(rig.db);
    }
  });
});

describe('latestPreviewByConversation（左栏「最后一条消息」预览）', () => {
  it('每个会话取最后一条可预览消息：文本取正文，卡片整理成单行，撤回/空文本/内部事件跳过', async () => {
    const rig = makeRig();
    try {
      const other = addConversation(rig);
      // 会话 1：文本 → 卡片（最新，预览取卡片）→ 系统事件（不算预览）。
      await append(rig, { senderType: 'user', kind: 'text', text: '第一条' });
      await append(rig, { senderType: 'bot', kind: 'text', text: '**最后一条**' });
      const previewCard = await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'environment',
      });
      // 任务中间进度不算对话内容，跳到更早的卡片。
      await append(rig, {
        senderType: 'bot',
        kind: 'text',
        text: '正在执行',
        taskOrigin: { taskId: 'run_t', interim: true },
      });
      await append(rig, {
        senderType: 'system',
        kind: 'system_event',
        event: 'run_interrupted',
        text: '执行被中断',
      });
      // 会话 2：文本 → 撤回（回退到前一条）→ 空文本（跳过）。
      const otherPreview = await append(rig, {
        conversationId: other,
        senderType: 'user',
        kind: 'text',
        text: '会话二的预览',
      });
      const recalled = await append(rig, {
        conversationId: other,
        senderType: 'bot',
        kind: 'text',
        text: '会被撤回',
      });
      rig.db.prepare("update messages set status = 'recalled' where id = ?").run(recalled.id);
      await append(rig, { conversationId: other, senderType: 'user', kind: 'text', text: '   ' });
      await append(rig, { conversationId: other, senderType: 'user', kind: 'text', text: '\t\n' });

      const result = await rig.messages.latestPreviewByConversation();
      expect(result[rig.conversationId]).toEqual({ text: '📦 环境安装请求', seq: previewCard.seq });
      expect(result[other]).toEqual({ text: '会话二的预览', seq: otherPreview.seq });
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('邮件 / 监看 / 展示 / 组件卡都整理成「icon + 标题 + 摘要」单行', async () => {
    const rig = makeRig();
    try {
      const conversation = addConversation(rig);
      await append(rig, {
        conversationId: conversation,
        senderType: 'system',
        kind: 'card',
        cardType: 'mail',
        cardMail: {
          mailEvent: 'arrived',
          mailAccountId: 'acc',
          mailKey: 'm1',
          mailFrom: '"CSDN" <csdn@example.com>',
          mailSubject: '2026 CSDN 1024 Builder 大会报名火热进行中！',
        },
      });
      expect((await rig.messages.latestPreviewByConversation())[conversation]?.text).toBe(
        '✉️ 新邮件 "CSDN" <csdn@example.com> · 2026 CSDN 1024 Builder 大会报名火热进行中！',
      );

      await append(rig, {
        conversationId: conversation,
        senderType: 'system',
        kind: 'card',
        cardType: 'watch',
        cardWatch: { watchId: 'w1', watchEvent: 'alert', watchSummary: '价格从 99 降到 79' },
      });
      expect((await rig.messages.latestPreviewByConversation())[conversation]?.text).toBe(
        '👁️ 网页监看提醒 价格从 99 降到 79',
      );

      await append(rig, {
        conversationId: conversation,
        senderType: 'system',
        kind: 'card',
        cardType: 'present',
        cardPresent: { kind: 'bar', title: '各渠道销量', data: {} },
      });
      expect((await rig.messages.latestPreviewByConversation())[conversation]?.text).toBe(
        '📊 各渠道销量',
      );

      await append(rig, {
        conversationId: conversation,
        senderType: 'system',
        kind: 'card',
        cardType: 'bot_widget',
        cardWidget: {
          widgetId: 'w',
          version: 1,
          title: '销售看板',
          description: '按周查看',
          scope: 'conversation',
          sha256: 'a',
          sizeBytes: 10,
          botId: null,
          createdAt: 1,
        },
      });
      expect((await rig.messages.latestPreviewByConversation())[conversation]?.text).toBe(
        '🧩 销售看板 按周查看',
      );
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('只有中途权限卡 / 内部事件的会话不出现在结果里', async () => {
    const rig = makeRig();
    try {
      const other = addConversation(rig);
      await append(rig, {
        conversationId: other,
        senderType: 'system',
        kind: 'card',
        cardType: 'access',
      });
      await append(rig, {
        conversationId: rig.conversationId,
        senderType: 'system',
        kind: 'system_event',
        event: 'wiki_ingested',
        text: '内部事件',
      });
      const result = await rig.messages.latestPreviewByConversation();
      expect(result[other]).toBeUndefined();
      expect(result[rig.conversationId]).toBeUndefined();
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('旧的邮件 / 监看状态卡读出来是系统提示，能通过 messages.list 的输出校验', async () => {
    const rig = makeRig();
    try {
      const mail = await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'mail',
        cardMail: {
          mailEvent: 'arrived',
          mailAccountId: 'acc',
          mailKey: 'k',
          mailSummary: '占位',
        },
      });
      const watch = await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'watch',
        cardWatch: { watchId: 'w1', watchEvent: 'created' },
      });
      rig.db.prepare('update messages set content_json = ? where id = ?').run(
        JSON.stringify({
          cardType: 'mail',
          approvalId: '',
          mailAccountId: 'acc',
          mailEvent: 'error',
          mailKey: 'k',
          mailSummary: '连接被拒绝',
        }),
        mail.id,
      );
      rig.db.prepare('update messages set content_json = ? where id = ?').run(
        JSON.stringify({
          cardType: 'watch',
          approvalId: '',
          watchId: 'w1',
          watchEvent: 'paused',
          watchSummary: '连续检查失败',
        }),
        watch.id,
      );
      const listed = await rig.messages.listVisible(rig.conversationId);
      expect(listed.find((message) => message.id === mail.id)).toMatchObject({
        kind: 'system_event',
        content: { event: 'mail_status', text: '连接被拒绝' },
      });
      expect(listed.find((message) => message.id === watch.id)).toMatchObject({
        kind: 'system_event',
        content: { event: 'watch_status', text: '连续检查失败' },
      });
      for (const message of listed) {
        expect(messageSchema.parse(message)).toMatchObject({ id: message.id });
      }
    } finally {
      closeDatabase(rig.db);
    }
  });
});

describe('卡片发起方快照 ownerBotId（bot_direct 卡片按发起方对齐）', () => {
  it('cardOwnerBotId 写入 content.ownerBotId；不传时不写该字段（旧卡形态不变）', async () => {
    const rig = makeRig();
    try {
      const taskCard = await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'task',
        cardOwnerBotId: 'bot_right',
        cardRunId: 'run_1',
        taskId: 'run_1',
      });
      expect(taskCard.content).toMatchObject({
        cardType: 'task',
        ownerBotId: 'bot_right',
        runId: 'run_1',
      });
      const legacy = await append(rig, {
        senderType: 'system',
        kind: 'card',
        cardType: 'task',
        cardRunId: 'run_2',
      });
      expect((legacy.content as { ownerBotId?: string }).ownerBotId).toBeUndefined();
      // 读回仍通过共享 schema 校验（新增字段参与 messageSchema 输出）。
      const listed = await rig.messages.listVisible(rig.conversationId);
      const reloaded = listed.find((message) => message.id === taskCard.id)!;
      expect(reloaded.content).toMatchObject({ ownerBotId: 'bot_right' });
      expect(messageSchema.parse(reloaded)).toMatchObject({ id: taskCard.id });
      expect(
        messageSchema.parse(listed.find((message) => message.id === legacy.id)!),
      ).toMatchObject({
        id: legacy.id,
      });
    } finally {
      closeDatabase(rig.db);
    }
  });
});
