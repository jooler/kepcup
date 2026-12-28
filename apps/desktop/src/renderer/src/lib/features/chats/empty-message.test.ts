import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  isBotEmptyTextMessage,
  isCompactArtifactsOnly,
  isEmptyTranscriptMessage,
  scheduleSourceTitleOf,
  todoSourceOf,
  type CompactArtifactsContext,
} from './empty-message';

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

  it('来源附注与渲染层同一谓词：缺标题时那里不渲染，也不算「有内容」', () => {
    // scheduleTitle / todoTitle 缺失时 ChatMessageRow 的 extrasColumn 不渲染，
    // 空消息判定同样按空消息处理（不再只看 id 存在）。
    expect(
      isEmptyTranscriptMessage(
        msg({
          id: 'schedule-no-title',
          kind: 'text',
          senderType: 'bot',
          content: { text: '', scheduleId: 'sch_1' },
        }),
      ),
    ).toBe(true);
    expect(
      isEmptyTranscriptMessage(
        msg({
          id: 'todo-no-title',
          kind: 'text',
          senderType: 'bot',
          content: { text: '', todoId: 'todo_1' },
        }),
      ),
    ).toBe(true);
    expect(
      scheduleSourceTitleOf(
        msg({
          id: 'sync',
          kind: 'text',
          senderType: 'user',
          content: { text: '', scheduleId: 'sch', scheduleTitle: '每日' },
        }),
      ),
    ).toBeNull();
    expect(
      todoSourceOf(
        msg({
          id: 'todo2',
          kind: 'text',
          senderType: 'user',
          content: { text: '', todoId: 't', todoTitle: '事项' },
        }),
      ),
    ).toBeNull();
    expect(
      scheduleSourceTitleOf(
        msg({
          id: 's3',
          kind: 'text',
          senderType: 'bot',
          content: { text: '', scheduleId: 'sch', scheduleTitle: '每日' },
        }),
      ),
    ).toBe('每日');
    expect(
      todoSourceOf(
        msg({
          id: 't3',
          kind: 'text',
          senderType: 'bot',
          content: { text: '', todoId: 'todo_1', todoTitle: '事项' },
        }),
      ),
    ).toEqual({ id: 'todo_1', title: '事项' });
  });
});

describe('isCompactArtifactsOnly（紧凑附注区分支条件）', () => {
  const base: CompactArtifactsContext = {
    rendersAsUser: false,
    hasShownAttachments: false,
    hasQuoted: false,
    isTeamPeer: false,
    isDelegatedBy: false,
    isProjectChat: false,
  };
  const emptyBot = () =>
    msg({
      id: 'm',
      kind: 'text',
      senderType: 'bot',
      content: { text: '', artifacts: [{ path: '/tmp/a', name: 'a', change: 'created' }] },
    });

  it('单聊里正文为空只带附注的 Bot 消息走紧凑分支', () => {
    expect(isCompactArtifactsOnly(emptyBot(), base)).toBe(true);
    // 纯空消息（无任何附注）也走紧凑判定，由上层决定不渲染内容。
    expect(
      isCompactArtifactsOnly(
        msg({ id: 'empty', kind: 'text', senderType: 'bot', content: { text: ' ' } }),
        base,
      ),
    ).toBe(true);
  });

  it('项目组对话不走紧凑分支（保留头像作为发送者身份）', () => {
    expect(isCompactArtifactsOnly(emptyBot(), { ...base, isProjectChat: true })).toBe(false);
  });

  it('渲染上下文命中任一常规行条件时回到常规消息行', () => {
    for (const key of [
      'rendersAsUser',
      'hasShownAttachments',
      'hasQuoted',
      'isTeamPeer',
      'isDelegatedBy',
    ] as const) {
      expect(isCompactArtifactsOnly(emptyBot(), { ...base, [key]: true }), key).toBe(false);
    }
    // 有正文 / 非 Bot / 非文本消息不走紧凑分支。
    expect(
      isCompactArtifactsOnly(
        msg({ id: 'text', kind: 'text', senderType: 'bot', content: { text: '有内容' } }),
        base,
      ),
    ).toBe(false);
    expect(
      isCompactArtifactsOnly(
        msg({ id: 'card', kind: 'card', senderType: 'bot', content: { cardType: 'task' } }),
        base,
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

  it('空消息不计未读（本机与团队到达消息同口径）', () => {
    expect(readFileSync(new URL('../../stores/chat.svelte.ts', import.meta.url), 'utf8')).toContain(
      'isEmptyTranscriptMessage(message)',
    );
    expect(
      readFileSync(new URL('../../stores/chat-team.svelte.ts', import.meta.url), 'utf8'),
    ).toContain('isEmptyTranscriptMessage(message)');
  });

  it('ChatMessageRow 对空正文但有附注的消息只渲染紧凑附注区，不留空气泡行与操作栏占位', () => {
    const row = read('ChatMessageRow.svelte');
    expect(row).toContain('isCompactArtifactsOnly(message, {');
    expect(row).toContain('isProjectChat,');
    expect(row).toContain('const compactArtifactsOnly = $derived(');
    expect(row).toContain('{:else if compactArtifactsOnly}');
    // 紧凑分支渲染附注区但不渲染动作栏 / 气泡列 / 头像组件；保留轻量「更多」按钮
    // 供键盘 / 指针打开菜单；项目组对话经 isProjectChat 走常规消息行（P2-1）。
    const branchStart = row.indexOf('{:else if compactArtifactsOnly}');
    const branchEnd = row.indexOf('{:else}', branchStart);
    const branch = row.slice(branchStart, branchEnd);
    expect(branch).toContain('{@render extrasColumn()}');
    expect(branch).toContain('<MessageReactionChips {message} />');
    expect(branch).toContain('data-testid="message-more"');
    expect(branch).toContain('aria-haspopup="menu"');
    expect(branch).toContain('onclick={openMenuFromControl}');
    expect(branch).toContain('{#if compactHasContent}');
    expect(branch).not.toContain('bind:this={actionsEl}');
    expect(branch).not.toContain('<MessageBody');
    expect(branch).not.toContain('BotAvatar');
    // 外层锚点（搜索跳转 / 高亮定位）仍在分支之外。
    expect(row.indexOf('data-testid={`message-${message.id}`}')).toBeLessThan(branchStart);
  });
});
