import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  canViewMessageFullscreen,
  messageViewer,
  messageViewerMarkdown,
  messageViewerRequestStale,
  type OpenMessageDocument,
} from './message-viewer.svelte';

/**
 * 消息全屏查看：可查看消息判定、Markdown 源准备、会话归属守卫，以及与消息
 * 菜单 / App 根挂载点的接线守卫（与 file-viewer.svelte.test.ts 同口径）。
 */

function message(patch: Partial<Message> = {}): Message {
  return {
    id: 'msg_1',
    conversationId: 'conv_1',
    seq: 1,
    senderType: 'bot',
    senderBotId: 'bot_1',
    kind: 'text',
    content: { text: '| A | B |\n| - | - |\n| 1 | 2 |' },
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: 1,
    attachments: [],
    ownerBotId: null,
    taskId: null,
    ...patch,
  } as Message;
}

function document(patch: Partial<OpenMessageDocument> = {}): OpenMessageDocument {
  return {
    messageId: 'msg_1',
    conversationId: 'conv_1',
    session: { conversationId: 'conv_1' },
    host: 'chats',
    title: '数字员工',
    role: 'bot',
    content: '| A | B |\n| - | - |\n| 1 | 2 |',
    mentions: [],
    ...patch,
  };
}

describe('canViewMessageFullscreen', () => {
  it('普通用户与 Bot 文本消息可全屏查看', () => {
    expect(canViewMessageFullscreen(message())).toBe(true);
    expect(canViewMessageFullscreen(message({ senderType: 'user', senderBotId: null }))).toBe(true);
  });

  it('空文本、已撤回、语音、卡片、系统事件、系统发送者不提供', () => {
    expect(canViewMessageFullscreen(message({ content: { text: '' } }))).toBe(false);
    expect(canViewMessageFullscreen(message({ status: 'recalled' }))).toBe(false);
    expect(
      canViewMessageFullscreen(
        message({
          content: { text: '转写文本', origin: 'voice' },
          attachments: [
            {
              id: 'att_1',
              conversationId: 'conv_1',
              messageId: 'msg_1',
              fileName: 'voice.m4a',
              mime: 'audio/mp4',
              size: 10,
              sha256: 'x',
              relPath: 'x',
              createdAt: 1,
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      canViewMessageFullscreen(
        message({
          kind: 'card',
          content: { cardType: 'generic', title: 'x' } as unknown as Message['content'],
        }),
      ),
    ).toBe(false);
    expect(
      canViewMessageFullscreen(
        message({
          kind: 'system_event',
          senderType: 'system',
          senderBotId: null,
          content: { event: 'workdir', text: '切换目录' } as Message['content'],
        }),
      ),
    ).toBe(false);
    expect(canViewMessageFullscreen(message({ senderType: 'system', senderBotId: null }))).toBe(
      false,
    );
  });
});

describe('messageViewerMarkdown', () => {
  it('Bot 消息保持存储的 Markdown 原文', () => {
    const doc = document({ role: 'bot', content: '## 标题\n\n| a | b |' });
    expect(messageViewerMarkdown(doc, [])).toBe('## 标题\n\n| a | b |');
  });

  it('用户消息走与气泡一致的管线：@提及转 mention 链接、单换行转硬换行', () => {
    const doc = document({ role: 'user', content: '请问 @阿甲 怎么看？\n第二行' });
    const targets = [{ token: 'bot_1', name: '阿甲', kind: 'bot' as const }];
    const markdown = messageViewerMarkdown(doc, targets);
    expect(markdown).toContain('[@阿甲](<#kepcup-mention:bot:bot_1>)');
    expect(markdown).not.toBe(doc.content);
  });
});

describe('MessageViewer session ownership guard', () => {
  beforeEach(() => messageViewer.close());
  afterEach(() => messageViewer.close());

  it('stays open when the owning temporary session stays on its conversation', () => {
    const exchange = $state<{ conversationId: string | null }>({ conversationId: 'conv_ex' });
    messageViewer.show(document({ conversationId: 'conv_ex', session: exchange }));

    const stop = $effect.root(() => {
      $effect(() => {
        if (messageViewerRequestStale(messageViewer.current)) messageViewer.close();
      });
    });
    try {
      flushSync();
      expect(messageViewer.open).toBe(true);
      expect(messageViewer.current).toMatchObject({
        conversationId: 'conv_ex',
        messageId: 'msg_1',
      });
    } finally {
      stop();
    }
  });

  it('closes when the owning session switches away or is disposed (cleared)', () => {
    const owner = $state<{ conversationId: string | null }>({ conversationId: 'conv_ex' });
    messageViewer.show(document({ conversationId: 'conv_ex', session: owner }));
    expect(messageViewerRequestStale(messageViewer.current)).toBe(false);

    owner.conversationId = 'conv_other';
    expect(messageViewerRequestStale(messageViewer.current)).toBe(true);

    owner.conversationId = 'conv_ex';
    expect(messageViewerRequestStale(messageViewer.current)).toBe(false);
    owner.conversationId = null;
    expect(messageViewerRequestStale(messageViewer.current)).toBe(true);
  });

  it('show copies mentions so later mutation of the message array does not leak in', () => {
    const mentions = ['file:/tmp/a.md'];
    messageViewer.show(document({ mentions }));
    mentions.push('bot_2');
    expect(messageViewer.current?.mentions).toEqual(['file:/tmp/a.md']);
  });
});
