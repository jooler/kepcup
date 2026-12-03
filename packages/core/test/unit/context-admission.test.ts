import { describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  BOT_WIDGET_CARD_TYPE,
  IM_CARD_TYPE,
  MAIL_CARD_TYPE,
  MCP_APP_CARD_TYPE,
  PRESENT_CARD_TYPE,
  SCHEDULE_CREATED_EVENT,
  SETTING_CARD_EVENT,
  SETTING_CARD_RESOLVED_EVENT,
  TRIGGER_CARD_TYPE,
  WATCH_CARD_TYPE,
} from '@kepcup/shared';
import {
  buildConversationContext,
  buildConversationDelta,
  buildTriggerSegment,
  renderMessageLine,
  type RenderMessageOptions,
} from '../../src/agent/context/conversation.js';
import {
  DELEGATION_RECEIVED_CARD,
  DELEGATION_RESULT_CARD,
  DELEGATION_SENT_CARD,
} from '../../src/dispatch/delegation.js';
import { TASK_CARD } from '../../src/dispatch/tasks.js';

/**
 * 上下文准入（D150，2026-12-03）：只有带对话语义、或对后续决策有实质意义的
 * 内容进模型上下文。纯 UI 通知 / 提醒 / 状态 / 记录——卡片与系统提示——一律
 * 不产出文本行（连「（卡片消息）」这类占位也不留），也不占窗口条数 / token 预算。
 */

const TIME_ZONE = 'Asia/Shanghai';

function makeMessage(overrides: Partial<Message> & { id: string; seq: number }): Message {
  return {
    conversationId: 'conv_1',
    senderType: 'user',
    senderBotId: null,
    kind: 'text',
    content: { text: 'hello' },
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: 1_759_136_400_000,
    attachments: [],
    ...overrides,
  };
}

const renderOptions: RenderMessageOptions = {
  selfBotId: 'bot_self',
  timeZone: TIME_ZONE,
  botNames: new Map([
    ['bot_self', '我自己'],
    ['bot_other', '别人'],
  ]),
};

/** 卡片的上下文行来自宿主 renderCard（orchestrator 里只认识白名单卡片）。 */
const cardRenderer: RenderMessageOptions = {
  ...renderOptions,
  renderCard: (message) => {
    const content = message.content as { cardType?: string; delegationId?: string };
    if (
      content.cardType === DELEGATION_SENT_CARD ||
      content.cardType === DELEGATION_RECEIVED_CARD ||
      content.cardType === DELEGATION_RESULT_CARD
    ) {
      return '委派记录：B 已收到请求';
    }
    if (content.cardType === PRESENT_CARD_TYPE) return '展示卡：一张对比表';
    return null;
  },
};

function card(id: string, seq: number, content: Record<string, unknown>): Message {
  return makeMessage({
    id,
    seq,
    senderType: 'system',
    kind: 'card',
    content: content as Message['content'],
  });
}

function systemEvent(id: string, seq: number, content: Record<string, unknown>): Message {
  return makeMessage({
    id,
    seq,
    senderType: 'system',
    kind: 'system_event',
    content: content as Message['content'],
  });
}

/** 剔除清单里每类内容的代表性样例。 */
const excludedSamples: Array<{ name: string; message: Message }> = [
  {
    name: '任务卡',
    message: card('msg_task_card', 1, { cardType: TASK_CARD, runId: 'run_1' }),
  },
  {
    name: '监看卡',
    message: card('msg_watch', 2, { cardType: WATCH_CARD_TYPE, watchId: 'wat_1' }),
  },
  {
    name: '邮件卡',
    message: card('msg_mail', 3, { cardType: MAIL_CARD_TYPE, mailAccountId: 'mail_1' }),
  },
  {
    name: 'IM 卡',
    message: card('msg_im', 4, { cardType: IM_CARD_TYPE, imAccountId: 'im_1' }),
  },
  {
    name: 'MCP 应用卡',
    message: card('msg_app', 5, { cardType: MCP_APP_CARD_TYPE, appUi: { appId: 'app_1' } }),
  },
  {
    name: '组件卡',
    message: card('msg_widget', 6, { cardType: BOT_WIDGET_CARD_TYPE, widget: { id: 'w_1' } }),
  },
  {
    name: '审批卡（技能导入）',
    message: card('msg_approval', 7, { cardType: 'skill_import', approvalId: 'apr_1' }),
  },
  {
    name: '触发器卡',
    message: card('msg_trigger', 8, { cardType: TRIGGER_CARD_TYPE, triggerId: 'trg_1' }),
  },
  {
    name: '工作目录系统提示',
    message: systemEvent('msg_workdir', 9, {
      event: 'workdir',
      text: '工作目录已绑定为 demo（/tmp/demo）',
    }),
  },
  {
    name: '排期回执',
    message: systemEvent('msg_schedule', 10, {
      event: SCHEDULE_CREATED_EVENT,
      text: '已创建每天 9:00 的提醒',
    }),
  },
  {
    name: '设置卡',
    message: systemEvent('msg_setting', 11, {
      event: SETTING_CARD_EVENT,
      text: '请选择主模型',
    }),
  },
  {
    name: '设置落定记录',
    message: systemEvent('msg_setting_done', 12, {
      event: SETTING_CARD_RESOLVED_EVENT,
      text: '主模型已改为 A（原为 B）',
    }),
  },
  {
    name: '项目成员变更提示',
    message: systemEvent('msg_member', 13, { event: 'project_member_joined', text: '小明加入了' }),
  },
  {
    name: '账户状态提示',
    message: systemEvent('msg_mail_status', 14, { event: 'mail_status', text: '邮箱已暂停' }),
  },
  {
    name: '回合状态提示',
    message: systemEvent('msg_interrupted', 15, { event: 'run_interrupted', text: '已中断' }),
  },
];

describe('上下文准入：剔除纯 UI 通知 / 状态 / 记录', () => {
  it('剔除清单里每类内容都不产出文本行（renderMessageLine 返回 null）', () => {
    for (const sample of excludedSamples) {
      expect(renderMessageLine(sample.message, cardRenderer), sample.name).toBeNull();
    }
  });

  it('不出现在最近消息窗口，也不留任何占位行', () => {
    const context = buildConversationContext({
      summary: null,
      recent: [
        makeMessage({ id: 'msg_user', seq: 1, content: { text: '在吗' } }),
        ...excludedSamples.map((sample) => sample.message),
      ],
      options: cardRenderer,
    });
    expect(context).toContain('在吗');
    for (const sample of excludedSamples) {
      expect(context, sample.name).not.toContain(sample.message.id);
    }
    expect(context).not.toContain('卡片消息');
    // 窗口里只有用户那一行。
    expect(context.split('\n').filter((line) => line.startsWith('['))).toHaveLength(1);
  });

  it('不计入 30 条窗口预算：早先的用户消息不会被通知挤出窗口', () => {
    const userMessages = Array.from({ length: 5 }, (_, index) =>
      makeMessage({ id: `msg_u${index}`, seq: index + 1, content: { text: `第 ${index} 条` } }),
    );
    const notices = Array.from({ length: 40 }, (_, index) =>
      systemEvent(`msg_n${index}`, 100 + index, {
        event: 'workdir',
        text: `通知 ${index}`,
      }),
    );
    const context = buildConversationContext({
      summary: null,
      recent: [...userMessages, ...notices],
      options: cardRenderer,
    });
    for (const message of userMessages) expect(context).toContain(message.id);
  });

  it('增量段同样剔除；触发段保留批内内容（那是本轮被叫醒的输入）', () => {
    const delta = buildConversationDelta(
      [
        makeMessage({ id: 'msg_user', seq: 1, content: { text: '看一下' } }),
        card('msg_task_card', 2, { cardType: TASK_CARD, runId: 'run_1' }),
      ],
      cardRenderer,
    );
    expect(delta).toContain('看一下');
    expect(delta).not.toContain('msg_task_card');

    // 唤醒载荷（这里是配置卡落定）不进背景窗口，但作为本轮触发必须能读到，
    // 否则 Bot 会带着一个空的 <trigger> 醒来。卡片仍不出行。
    const segment = buildTriggerSegment({
      reason: 'event',
      messages: [
        makeMessage({ id: 'msg_user', seq: 1, content: { text: '看一下' } }),
        systemEvent('msg_setting', 2, { event: SETTING_CARD_RESOLVED_EVENT, text: '已应用' }),
        card('msg_task_card', 3, { cardType: TASK_CARD, runId: 'run_1' }),
      ],
      options: cardRenderer,
    });
    expect(segment).toContain('看一下');
    expect(segment).toContain('已应用');
    expect(segment).not.toContain('msg_task_card');
  });
});

describe('上下文准入：保留对话语义与决策相关内容', () => {
  it('用户 / Bot 文本消息照旧进窗口', () => {
    const context = buildConversationContext({
      summary: null,
      recent: [
        makeMessage({ id: 'msg_user', seq: 1, content: { text: '帮我看下这段代码' } }),
        makeMessage({
          id: 'msg_bot',
          seq: 2,
          senderType: 'bot',
          senderBotId: 'bot_other',
          content: { text: '看过了' },
        }),
      ],
      options: cardRenderer,
    });
    expect(context).toContain('帮我看下这段代码');
    expect(context).toContain('看过了');
  });

  it('对话提问卡带选项 / 表单字段 / 作答（交互语义不能丢）', () => {
    const line = renderMessageLine(
      systemEvent('msg_q', 1, {
        event: 'conversation_question',
        text: '要哪种方案？',
        options: ['保守', '激进'],
        answer: '保守',
      }),
      cardRenderer,
    );
    expect(line).toContain('要哪种方案？');
    expect(line).toContain('保守 / 激进');
    expect(line).toContain('回答：保守');
  });

  it('任务提问卡与任务往返实质内容照旧', () => {
    const question = renderMessageLine(
      systemEvent('msg_tq', 1, { event: 'task_question', text: '要用哪个分支？', taskBotId: 'bot_self' }),
      cardRenderer,
    );
    expect(question).toContain('要用哪个分支？');

    const result = renderMessageLine(
      makeMessage({
        id: 'msg_tr',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        kind: 'task_event',
        content: {
          phase: 'result',
          taskId: 'task_1',
          text: '改动已完成，测试全绿',
        } as Message['content'],
      }),
      cardRenderer,
    );
    expect(result).toContain('改动已完成，测试全绿');
  });

  it('委派三卡与展示卡仍然进上下文（白名单卡片）', () => {
    for (const cardType of [
      DELEGATION_SENT_CARD,
      DELEGATION_RECEIVED_CARD,
      DELEGATION_RESULT_CARD,
      PRESENT_CARD_TYPE,
    ]) {
      const line = renderMessageLine(card(`msg_${cardType}`, 1, { cardType }), cardRenderer);
      expect(line, cardType).not.toBeNull();
    }
    // 白名单里的卡片在宿主渲染不出内容时也不留占位行。
    expect(renderMessageLine(card('msg_present', 2, { cardType: PRESENT_CARD_TYPE }), renderOptions)).toBeNull();
  });

  it('入站唤醒载荷（邮件 / 监看 / IM 提醒）仍进上下文——那是那一轮的输入', () => {
    for (const event of ['mail_alert', 'watch_alert', 'im_alert']) {
      const line = renderMessageLine(
        systemEvent(`msg_${event}`, 1, { event, text: '新邮件：主题 X', internal: true }),
        cardRenderer,
      );
      expect(line, event).toContain('新邮件：主题 X');
    }
  });

  it('交接卡与任务结果未送达提示仍然进上下文', () => {
    const undelivered = renderMessageLine(
      systemEvent('msg_undelivered', 1, { event: 'task_result_undelivered' }),
      cardRenderer,
    );
    expect(undelivered).not.toBeNull();
  });
});
