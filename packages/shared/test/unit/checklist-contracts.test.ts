import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  CHECKLIST_FEEDBACK_MAX_CHARS,
  CHECKLIST_NOTES_MAX_CHARS,
  CHECKLIST_QUERY_MAX_CHARS,
  CHECKLIST_TITLE_MAX_CHARS,
  RPC_EVENT_NAMES,
  checklistFeedbackSchema,
  checklistItemSchema,
  checklistSourceSchema,
  isId,
  newId,
  rpcEventSchemas,
  rpcMethodSchemas,
} from '../../src/index.js';

/** 工作台待办清单（「待办」tab）契约：数据形状、RPC 方法、事件、常量与 id 前缀。 */

const sample = {
  id: 'chk_01H0000000000000000000000',
  title: '确认报销单',
  notes: '财务已发邮件',
  done: false,
  doneAt: null,
  source: 'bot',
  botId: 'bot_1',
  createdAt: 1,
  updatedAt: 1,
};

describe('checklist schemas', () => {
  it('parses items created by the user or a bot', () => {
    expect(checklistItemSchema.parse(sample)).toEqual(sample);
    expect(
      checklistItemSchema.parse({ ...sample, done: true, doneAt: 5, source: 'user', botId: null }),
    ).toMatchObject({ done: true, doneAt: 5, source: 'user', botId: null });
    expect(checklistSourceSchema.options).toEqual(['user', 'bot']);
    expect(checklistItemSchema.safeParse({ ...sample, source: 'butler' }).success).toBe(false);
  });

  it('uses its own chk_ id prefix (distinct from todo_ / memo_)', () => {
    const id = newId('chk');
    expect(id.startsWith('chk_')).toBe(true);
    expect(isId('chk', id)).toBe(true);
    expect(isId('todo', id)).toBe(false);
  });
});

describe('checklist RPC contracts', () => {
  it('registers the seven checklist methods in both the schema map and APP_RPC_METHODS', () => {
    const methods = [
      'checklist.list',
      'checklist.create',
      'checklist.update',
      'checklist.setDone',
      'checklist.delete',
      'checklist.addFeedback',
      'checklist.listFeedback',
    ] as const;
    for (const name of methods) {
      expect(rpcMethodSchemas[name]).toBeDefined();
      expect(APP_RPC_METHODS).toContain(name);
    }
  });

  it('validates title / notes bounds on create and update', () => {
    const create = rpcMethodSchemas['checklist.create'].input;
    expect(create.parse({ title: '交水费' })).toEqual({ title: '交水费' });
    expect(create.safeParse({ title: '   ' }).success).toBe(false);
    expect(create.safeParse({ title: 'x'.repeat(CHECKLIST_TITLE_MAX_CHARS + 1) }).success).toBe(
      false,
    );
    expect(
      create.safeParse({ title: 'ok', notes: 'n'.repeat(CHECKLIST_NOTES_MAX_CHARS + 1) }).success,
    ).toBe(false);
    const update = rpcMethodSchemas['checklist.update'].input;
    expect(update.parse({ id: 'chk_1', notes: '' })).toEqual({ id: 'chk_1', notes: '' });
    expect(rpcMethodSchemas['checklist.setDone'].input.safeParse({ id: 'chk_1' }).success).toBe(
      false,
    );
  });

  it('validates list filters and declares the checklist.changed event', () => {
    const list = rpcMethodSchemas['checklist.list'].input;
    expect(list.parse({})).toEqual({});
    expect(list.parse({ status: 'open', query: '水费' })).toEqual({
      status: 'open',
      query: '水费',
    });
    expect(list.safeParse({ status: 'whatever' }).success).toBe(false);
    // query 有长度上限（与全局消息搜索一致），避免任意长文本落到 LIKE。
    expect(list.safeParse({ query: 'x'.repeat(CHECKLIST_QUERY_MAX_CHARS) }).success).toBe(true);
    expect(list.safeParse({ query: 'x'.repeat(CHECKLIST_QUERY_MAX_CHARS + 1) }).success).toBe(
      false,
    );
    expect(RPC_EVENT_NAMES).toContain('checklist.changed');
    expect(rpcEventSchemas['checklist.changed'].parse({ itemId: 'chk_1' })).toEqual({
      itemId: 'chk_1',
    });
    expect(
      rpcEventSchemas['checklist.changed'].parse({ itemId: 'chk_1', feedbackId: 'chkf_1' }),
    ).toEqual({ itemId: 'chk_1', feedbackId: 'chkf_1' });
  });

  it('validates feedback schemas and the addFeedback / listFeedback contracts', () => {
    const feedback = {
      id: 'chkf_01H0000000000000000000000',
      itemId: 'chk_01H0000000000000000000000',
      content: '已确认，请更新说明',
      authorSource: 'bot',
      authorBotId: 'bot_1',
      createdAt: 1,
    };
    expect(checklistFeedbackSchema.parse(feedback)).toEqual(feedback);
    expect(checklistFeedbackSchema.safeParse({ ...feedback, authorSource: 'x' }).success).toBe(
      false,
    );
    // 条目可带 feedbackCount（可选，兼容旧夹具）；解析后原样保留。
    expect(checklistItemSchema.parse({ ...sample, feedbackCount: 2 })).toEqual({
      ...sample,
      feedbackCount: 2,
    });
    const addFeedback = rpcMethodSchemas['checklist.addFeedback'].input;
    expect(addFeedback.parse({ itemId: 'chk_1', content: '  看一下  ' })).toEqual({
      itemId: 'chk_1',
      content: '看一下',
    });
    expect(addFeedback.safeParse({ itemId: 'chk_1', content: '   ' }).success).toBe(false);
    expect(
      addFeedback.safeParse({ itemId: 'chk_1', content: 'x'.repeat(CHECKLIST_FEEDBACK_MAX_CHARS) })
        .success,
    ).toBe(true);
    expect(
      addFeedback.safeParse({
        itemId: 'chk_1',
        content: 'x'.repeat(CHECKLIST_FEEDBACK_MAX_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(rpcMethodSchemas['checklist.listFeedback'].input.parse({ itemId: 'chk_1' })).toEqual({
      itemId: 'chk_1',
    });
    // 客户端不能自报作者：输入只接受 itemId + content。
    expect(
      addFeedback.parse({ itemId: 'chk_1', content: 'x', authorSource: 'bot', authorBotId: 'b' }),
    ).toEqual({ itemId: 'chk_1', content: 'x' });
  });
});
