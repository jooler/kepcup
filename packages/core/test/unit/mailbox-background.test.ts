import { describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  canShareTurn,
  Mailbox,
  mergeTriggerBatches,
  refreshTriggerBatch,
  type TriggerBatch,
} from '../../src/scheduler/mailbox.js';

/** D153 P0：background 是 run 级属性，后台批与前台批永不共轮。 */

let seq = 0;
function message(text: string): Message {
  seq += 1;
  return {
    id: `msg_${seq}`,
    conversationId: 'conv_1',
    seq,
    senderType: 'bot',
    senderBotId: 'bot_1',
    kind: 'task_event',
    content: { text },
    status: 'normal',
    batchId: null,
    runId: null,
    replyTo: null,
    mentions: [],
    attachments: [],
    ownerBotId: 'bot_1',
    taskId: null,
    createdAt: 1_000 + seq,
    editedAt: null,
  } as unknown as Message;
}

function batch(
  reason: TriggerBatch['reason'],
  messages: Message[],
  extra: Partial<TriggerBatch> = {},
): TriggerBatch {
  return { conversationId: 'conv_1', botId: 'bot_1', messages, reason, ...extra };
}

describe('canShareTurn：后台与前台永不共轮（D153）', () => {
  it('一侧 background=true 就不能共享（两个方向）', () => {
    const foreground = batch('event', [message('f')]);
    const background = batch('event', [message('b')], { background: true });
    expect(canShareTurn(foreground, background)).toBe(false);
    expect(canShareTurn(background, foreground)).toBe(false);
  });

  it('同质批照常共享；缺省与 background:false 等价', () => {
    expect(canShareTurn(batch('event', [message('a')]), batch('event', [message('b')]))).toBe(true);
    expect(
      canShareTurn(
        batch('event', [message('a')], { background: false }),
        batch('event', [message('b')]),
      ),
    ).toBe(true);
    expect(
      canShareTurn(
        batch('event', [message('a')], { background: true }),
        batch('task', [message('b')], { background: true }),
      ),
    ).toBe(true);
  });
});

describe('mergeTriggerBatches / refreshTriggerBatch：background 不丢（D153）', () => {
  it('合并后的批保留 background（取第一项），parts 仍同质', () => {
    const merged = mergeTriggerBatches([
      batch('event', [message('e1')], {
        background: true,
        extraAttributes: { event: 'plugin_activation_changed' },
      }),
      batch('task', [message('t1')], { background: true }),
    ]);
    expect(merged.background).toBe(true);
    expect(merged.parts?.map((part) => part.reason)).toEqual(['event', 'task']);

    const foreground = mergeTriggerBatches([
      batch('event', [message('e2')]),
      batch('event', [message('e3')]),
    ]);
    expect(foreground.background).not.toBe(true);
  });

  it('refreshTriggerBatch 重建后仍保留 background；前台批保持前台', () => {
    const byId = new Map<string, Message>();
    const backgroundMessage = message('b');
    byId.set(backgroundMessage.id, backgroundMessage);
    const refreshed = refreshTriggerBatch(
      batch('task', [backgroundMessage], { background: true }),
      (id) => byId.get(id) ?? null,
    );
    expect(refreshed).not.toBeNull();
    expect(refreshed?.background).toBe(true);

    const foregroundMessage = message('f');
    byId.set(foregroundMessage.id, foregroundMessage);
    const foreground = refreshTriggerBatch(
      batch('task', [foregroundMessage]),
      (id) => byId.get(id) ?? null,
    );
    expect(foreground).not.toBeNull();
    expect(foreground?.background).not.toBe(true);
  });
});

describe('Mailbox：后台批不会与前台批合并成同一轮（D153）', () => {
  it('前台轮期间缓冲的后台批在 release 时自成一轨', async () => {
    const started: TriggerBatch[] = [];
    const mailbox = new Mailbox('bot_1:conv_1', {
      startRun: async (b) => {
        started.push(b);
        return `run_${started.length}`;
      },
    });
    expect(await mailbox.deliver(batch('event', [message('f')]))).toBe('run_1');

    expect(await mailbox.deliver(batch('event', [message('b1')], { background: true }))).toBeNull();
    expect(await mailbox.deliver(batch('task', [message('b2')], { background: true }))).toBeNull();
    expect(await mailbox.deliver(batch('direct', [message('f2')]))).toBeNull();
    expect(mailbox.bufferedCount).toBe(3);

    // 先到的后台批自成一轨（合并成一轮），前台消息留到下一轮。
    expect(await mailbox.release()).toBe('run_2');
    expect(started[1]?.background).toBe(true);
    expect(started[1]?.parts?.map((part) => part.reason)).toEqual(['event', 'task']);

    expect(await mailbox.release()).toBe('run_3');
    expect(started[2]?.background).not.toBe(true);
    expect(started[2]?.messages.map((m) => m.id)).toHaveLength(1);
  });

  it('后台轮期间到达的前台消息不会并进后台轮', async () => {
    const started: TriggerBatch[] = [];
    const mailbox = new Mailbox('bot_1:conv_1', {
      startRun: async (b) => {
        started.push(b);
        return `run_${started.length}`;
      },
    });
    expect(await mailbox.deliver(batch('event', [message('bg')], { background: true }))).toBe(
      'run_1',
    );
    expect(await mailbox.deliver(batch('direct', [message('user')]))).toBeNull();
    expect(await mailbox.release()).toBe('run_2');
    expect(started[1]?.background).not.toBe(true);
    expect(started[1]?.messages.map((m) => m.id)).toHaveLength(1);
  });
});
