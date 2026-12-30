import { describe, expect, it, vi } from 'vitest';
import {
  DELEGATION_DELEGATEE_FOLLOWUP_EVENT,
  DELEGATION_FOLLOWUP_EVENT,
  type Message,
} from '@kepcup/shared';
import type { RenderMessageOptions } from '../../src/agent/context/conversation.js';
import { buildConversationContextWithDelegationDedupe } from '../../src/dispatch/delegation-context.js';
import {
  DELEGATION_CONTEXT_MISSING_LINE,
  DELEGATION_RECEIVED_CARD,
  DELEGATION_SENT_CARD,
} from '../../src/dispatch/delegation.js';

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
    createdAt: 1_759_136_400_000 + overrides.seq * 60_000,
    attachments: [],
    ...overrides,
  };
}

function card(
  id: string,
  delegationId: string,
  seq: number,
  cardType: string = DELEGATION_SENT_CARD,
): Message {
  return makeMessage({
    id,
    seq,
    senderType: 'system',
    kind: 'card',
    content: { cardType, approvalId: '', delegationId } as Message['content'],
  });
}

function followUp(
  id: string,
  delegationId: string,
  seq: number,
  event: string = DELEGATION_FOLLOWUP_EVENT,
): Message {
  return makeMessage({
    id,
    seq,
    senderType: 'system',
    kind: 'system_event',
    content: {
      event,
      text: `委派结果通知（来源：delegate_to_bot，delegation_id: ${delegationId}；宿主系统注入，不是用户消息）。\n结果正文 RESULT-${delegationId}`,
      internal: true,
    } as Message['content'],
  });
}

function qaBody(delegationId: string): string {
  return `Q（初始委托）：<untrusted>任务 ${delegationId}</untrusted>\nA（执行结果）：<untrusted>结果 ${delegationId}</untrusted>`;
}

function options(cards: Record<string, string>): RenderMessageOptions {
  return {
    selfBotId: 'bot_self',
    timeZone: TIME_ZONE,
    botNames: new Map([
      ['bot_self', '我自己'],
      ['bot_other', '别人'],
    ]),
    renderCard: (message) => {
      const content = message.content as { cardType?: string; delegationId?: string };
      if (
        content.cardType !== DELEGATION_SENT_CARD &&
        content.cardType !== DELEGATION_RECEIVED_CARD
      ) {
        return null;
      }
      return cards[content.delegationId ?? ''] ?? null;
    },
  };
}

describe('委派上下文去重与最终渲染窗口一致', () => {
  it('legacy：药丸卡在窗口内 → 剔除结果通知，Q/A 卡保留结果', () => {
    const recent = [card('msg_card1', 'dlg_1', 1), followUp('msg_follow1', 'dlg_1', 2)];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_1: qaBody('dlg_1') }),
      tail: 'legacy',
    });
    expect(context).toContain('Q（初始委托）：<untrusted>任务 dlg_1</untrusted>');
    expect(context).toContain('A（执行结果）：<untrusted>结果 dlg_1</untrusted>');
    expect(context).not.toContain('委派结果通知');
  });

  it('received 卡 + delegation_delegatee_result 通知同样在窗口内去重', () => {
    const recent = [
      card('msg_card1', 'dlg_2', 1, DELEGATION_RECEIVED_CARD),
      followUp('msg_follow1', 'dlg_2', 2, DELEGATION_DELEGATEE_FOLLOWUP_EVENT),
    ];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_2: qaBody('dlg_2') }),
      tail: 'legacy',
    });
    expect(context).toContain('任务 dlg_2');
    expect(context).not.toContain('委派结果通知');
  });

  it('legacy：药丸卡被 30 条窗口挤出、结果通知仍在窗口内 → 保留通知原文', () => {
    const recent = [
      card('msg_card1', 'dlg_1', 1),
      ...Array.from({ length: 35 }, (_, i) =>
        makeMessage({ id: `msg_fill${i}`, seq: 2 + i, content: { text: `闲聊 ${i}` } }),
      ),
      followUp('msg_follow1', 'dlg_1', 37),
    ];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_1: qaBody('dlg_1') }),
      tail: 'legacy',
    });
    expect(context).toContain('委派结果通知');
    expect(context).toContain('RESULT-dlg_1');
    expect(context).not.toContain('Q（初始委托）');
  });

  it('legacy：药丸卡在 30 条内但超 4000 token 预算被挡 → 保留通知原文', () => {
    const recent = [
      card('msg_card1', 'dlg_1', 1),
      ...Array.from({ length: 4 }, (_, i) =>
        makeMessage({ id: `msg_big${i}`, seq: 2 + i, content: { text: '长'.repeat(1000) } }),
      ),
      followUp('msg_follow1', 'dlg_1', 6),
    ];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_1: qaBody('dlg_1') }),
      tail: 'legacy',
    });
    expect(context).toContain('委派结果通知');
    expect(context).toContain('RESULT-dlg_1');
    expect(context).not.toContain('Q（初始委托）');
  });

  it('full：安全裁剪丢掉药丸卡所在旧轮 → 通知原文保留', () => {
    const recent = [
      makeMessage({ id: 'msg_u1', seq: 1, content: { text: '早期问题' } }),
      card('msg_card1', 'dlg_1', 2),
      makeMessage({ id: 'msg_u2', seq: 3, content: { text: '新问题' } }),
      followUp('msg_follow1', 'dlg_1', 4),
    ];
    const onTrim = vi.fn();
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_1: qaBody('dlg_1') }),
      tail: 'full',
      maxTokens: 10,
      onTrim,
    });
    expect(context).toContain('新问题');
    expect(context).toContain('委派结果通知');
    expect(context).not.toContain('Q（初始委托）');
    // 多次探测/重建只上报一次最终窗口的裁剪信息。
    expect(onTrim).toHaveBeenCalledTimes(1);
    expect(onTrim.mock.calls[0]?.[0]).toMatchObject({ droppedRoundMessages: 2 });
  });

  it('full：未裁剪、药丸卡在窗口内 → 剔除结果通知', () => {
    const recent = [
      makeMessage({ id: 'msg_u1', seq: 1, content: { text: '早期问题' } }),
      card('msg_card1', 'dlg_1', 2),
      makeMessage({ id: 'msg_u2', seq: 3, content: { text: '新问题' } }),
      followUp('msg_follow1', 'dlg_1', 4),
    ];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_1: qaBody('dlg_1') }),
      tail: 'full',
      maxTokens: 50_000,
    });
    expect(context).toContain('Q（初始委托）：<untrusted>任务 dlg_1</untrusted>');
    expect(context).not.toContain('委派结果通知');
  });

  it('委派记录已清理（占位行）时不去重结果通知', () => {
    const recent = [card('msg_card1', 'dlg_gone', 1), followUp('msg_follow1', 'dlg_gone', 2)];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_gone: DELEGATION_CONTEXT_MISSING_LINE }),
      tail: 'legacy',
    });
    expect(context).toContain(DELEGATION_CONTEXT_MISSING_LINE);
    expect(context).toContain('委派结果通知');
  });

  it('剔除一条通知腾出窗口后新纳入的药丸卡也会继续去重（迭代收敛）', () => {
    const recent = [
      card('msg_card2', 'dlg_2', 1),
      followUp('msg_follow2', 'dlg_2', 2),
      card('msg_card1', 'dlg_1', 3),
      followUp('msg_follow1', 'dlg_1', 4),
      ...Array.from({ length: 27 }, (_, i) =>
        makeMessage({ id: `msg_fill${i}`, seq: 5 + i, content: { text: `闲聊 ${i}` } }),
      ),
    ];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_1: qaBody('dlg_1'), dlg_2: qaBody('dlg_2') }),
      tail: 'legacy',
    });
    expect(context).toContain('Q（初始委托）：<untrusted>任务 dlg_1</untrusted>');
    expect(context).toContain('Q（初始委托）：<untrusted>任务 dlg_2</untrusted>');
    expect(context).not.toContain('委派结果通知');
  });

  it('结果通知带结构化 delegationId 字段时也能去重（不再依赖解析文案）', () => {
    const recent = [
      card('msg_card1', 'dlg_9', 1),
      makeMessage({
        id: 'msg_follow9',
        seq: 2,
        senderType: 'system',
        kind: 'system_event',
        content: {
          event: DELEGATION_FOLLOWUP_EVENT,
          text: '结果通知（无编号文案）',
          delegationId: 'dlg_9',
        } as Message['content'],
      }),
    ];
    const context = buildConversationContextWithDelegationDedupe({
      summary: null,
      recent,
      options: options({ dlg_9: qaBody('dlg_9') }),
      tail: 'legacy',
    });
    expect(context).toContain('Q（初始委托）：<untrusted>任务 dlg_9</untrusted>');
    expect(context).not.toContain('结果通知（无编号文案）');
  });
});
