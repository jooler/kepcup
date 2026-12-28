import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import { isBotEmptyTextMessage, isEmptyTranscriptMessage } from './empty-message';

/**
 * 空消息空行修复（2026-12）：正文为空的 Bot 文本消息判定，以及 ChatMessageRow 的
 * 紧凑渲染接线守卫。MessageBody 渲染不出任何气泡时，ChatMessageRow 不再渲染
 * 空气泡行 / 头像 / invisible 操作栏占位（会撑出一条空白行）；只带文件卡的
 * 消息只渲染附注区，`message-<id>` 锚点仍保留。
 */

type MsgInit = Partial<Omit<Message, 'content'>> &
  Pick<Message, 'id' | 'kind' | 'senderType'> & { content?: unknown };

function msg(partial: MsgInit): Message {
  return {
    conversationId: 'c1',
    seq: 1,
    content: { text: '' },
    status: 'normal',
    attachments: [],
    createdAt: 1,
    runId: null,
    senderBotId: null,
    batchId: null,
    replyTo: null,
    ...partial,
  } as Message;
}

describe('isBotEmptyTextMessage / isEmptyTranscriptMessage', () => {
  it('空文本与纯空白的 Bot 文本消息认定为正文为空', () => {
    for (const text of ['', '  \n\t ']) {
      const m = msg({ id: 'm1', kind: 'text', senderType: 'bot', content: { text } });
      expect(isBotEmptyTextMessage(m)).toBe(true);
      expect(isEmptyTranscriptMessage(m)).toBe(true);
    }
    // 缺 text 字段的旧数据按空正文处理。
    expect(
      isBotEmptyTextMessage(msg({ id: 'm1', kind: 'text', senderType: 'bot', content: {} })),
    ).toBe(true);
  });

  it('有正文 / 非 Bot / 非文本 / 撤回 / 语音 / 带附件 / 带文件卡的消息不认定为空', () => {
    const cases: Message[] = [
      msg({ id: 'text', kind: 'text', senderType: 'bot', content: { text: '有内容' } }),
      msg({ id: 'user', kind: 'text', senderType: 'user', content: { text: '' } }),
      msg({ id: 'card', kind: 'card', senderType: 'bot', content: { cardType: 'task' } }),
      msg({
        id: 'recalled',
        kind: 'text',
        senderType: 'bot',
        status: 'recalled',
        content: { text: '' },
      }),
      msg({ id: 'voice', kind: 'text', senderType: 'bot', content: { text: '', origin: 'voice' } }),
      msg({
        id: 'att',
        kind: 'text',
        senderType: 'bot',
        content: { text: '' },
        attachments: [{ id: 'att_1', fileName: 'a.png', mime: 'image/png', size: 1 } as never],
      }),
      msg({
        id: 'artifacts',
        kind: 'text',
        senderType: 'bot',
        content: { text: '', artifacts: [{ path: '/tmp/a', name: 'a', change: 'created' }] },
      }),
    ];
    for (const m of cases) {
      expect(isEmptyTranscriptMessage(m), m.id).toBe(false);
    }
    // 带附件 / 带文件卡的消息正文仍为空（不渲染气泡），只是整条消息不能当作空消息丢弃。
    for (const id of ['att', 'artifacts']) {
      expect(isBotEmptyTextMessage(cases.find((m) => m.id === id)!)).toBe(true);
    }
    for (const id of ['text', 'user', 'card', 'recalled', 'voice']) {
      expect(isBotEmptyTextMessage(cases.find((m) => m.id === id)!)).toBe(false);
    }
    // 只有「空正文的 Bot 文本消息 + 无附件 + 无文件卡」三者同时成立才是空消息。
    expect(
      isEmptyTranscriptMessage(
        msg({
          id: 'empty-artifacts',
          kind: 'text',
          senderType: 'bot',
          content: { text: ' ', artifacts: [] },
        }),
      ),
    ).toBe(true);
    // 会单独渲染在气泡外的附注（引用 / 定时来源 / 事项来源）不算空消息。
    expect(
      isEmptyTranscriptMessage(
        msg({ id: 'reply', kind: 'text', senderType: 'bot', content: { text: '' }, replyTo: 'm0' }),
      ),
    ).toBe(false);
    expect(
      isEmptyTranscriptMessage(
        msg({
          id: 'schedule',
          kind: 'text',
          senderType: 'bot',
          content: { text: '', scheduleId: 'sch_1', scheduleTitle: '每日' },
        }),
      ),
    ).toBe(false);
    expect(
      isEmptyTranscriptMessage(
        msg({
          id: 'todo',
          kind: 'text',
          senderType: 'bot',
          content: { text: '', todoId: 'todo_1', todoTitle: '事项' },
        }),
      ),
    ).toBe(false);
  });
});

describe('空消息渲染接线', () => {
  const read = (name: string): string =>
    readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

  it('transcript-visibility 过滤空消息（列表与未读徽标同一口径）', () => {
    const tv = read('transcript-visibility.ts');
    expect(tv).toContain("import { isEmptyTranscriptMessage } from './empty-message';");
    expect(tv).toContain('if (isEmptyTranscriptMessage(message)) return false;');
    const badge = readFileSync(
      new URL('../project/project-chat-badge.ts', import.meta.url),
      'utf8',
    );
    expect(badge).toContain('isVisibleInTranscript(message)');
  });

  it('ChatMessageRow 对空正文但有附注的消息只渲染紧凑附注区，不留空气泡行与操作栏占位', () => {
    const row = read('ChatMessageRow.svelte');
    expect(row).toContain("import { isBotEmptyTextMessage } from './empty-message';");
    expect(row).toContain('const compactArtifactsOnly = $derived(');
    expect(row).toContain('{:else if compactArtifactsOnly}');
    // 紧凑分支渲染附注区但不渲染动作栏 / 气泡列 / 头像组件。
    const branchStart = row.indexOf('{:else if compactArtifactsOnly}');
    const branchEnd = row.indexOf('{:else}', branchStart);
    const branch = row.slice(branchStart, branchEnd);
    expect(branch).toContain('{@render extrasColumn()}');
    expect(branch).toContain('<MessageReactionChips {message} />');
    expect(branch).not.toContain('bind:this={actionsEl}');
    expect(branch).not.toContain('<MessageBody');
    expect(branch).not.toContain('BotAvatar');
    // 外层锚点（搜索跳转 / 高亮定位）仍在分支之外。
    expect(row.indexOf('data-testid={`message-${message.id}`}')).toBeLessThan(branchStart);
  });
});
