import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONVERSATION_NOTE_TEXT_MAX_CHARS, type ConversationNote } from '@kepcup/shared';

/**
 * 从消息侧追加便签的入口：门禁（仅本机私聊）、正文截断与落库，以及
 * 打开中的便签 tab 按对话接收追加结果。
 */

const created: { method: string; payload: Record<string, unknown> }[] = [];

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    call: async (method: string, payload: Record<string, unknown> = {}) => {
      created.push({ method, payload });
      return {
        note: {
          ...payload,
          createdAt: 1,
          updatedAt: 1,
        },
      };
    },
  },
}));

const { appendConversationNote, notesAppendTarget, noteTextOf, onConversationNoteAppended } =
  await import('./note-append');

const unsubscribes: Array<() => void> = [];

beforeEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  created.length = 0;
});

describe('notesAppendTarget（便签入口门禁）', () => {
  it('本机私聊返回对话 id；项目组 / 非私聊 / 团队来源都没有本机便签行', () => {
    expect(notesAppendTarget('local', { id: 'conv_1', type: 'direct' })).toBe('conv_1');
    expect(notesAppendTarget('local', { id: 'conv_1', type: 'project' })).toBeNull();
    expect(notesAppendTarget('local', { id: 'conv_1', type: 'bot_direct' })).toBeNull();
    expect(notesAppendTarget('team:abc', { id: 'conv_1', type: 'direct' })).toBeNull();
    expect(notesAppendTarget('local', null)).toBeNull();
  });
});

describe('noteTextOf（正文归一化）', () => {
  it('去掉首尾空白；纯空白返回 null', () => {
    expect(noteTextOf('  启动命令\nnpm run dev  ')).toBe('启动命令\nnpm run dev');
    expect(noteTextOf('   \n\t ')).toBeNull();
  });

  it(`超过便签上限（${CONVERSATION_NOTE_TEXT_MAX_CHARS}）时截断`, () => {
    expect(noteTextOf('囍'.repeat(CONVERSATION_NOTE_TEXT_MAX_CHARS + 500))).toHaveLength(
      CONVERSATION_NOTE_TEXT_MAX_CHARS,
    );
  });
});

describe('appendConversationNote', () => {
  it('落库为一条新便签（渲染层预生成 id），并返回落库结果', async () => {
    const note = await appendConversationNote('conv_1', '  hello  ');
    expect(created).toHaveLength(1);
    expect(created[0]!.method).toBe('notes.create');
    expect(created[0]!.payload).toMatchObject({ conversationId: 'conv_1', text: 'hello' });
    expect(created[0]!.payload.id).toMatch(/^note_/);
    expect(note).toMatchObject({ conversationId: 'conv_1', text: 'hello' });
  });

  it('纯空白不落库', async () => {
    expect(await appendConversationNote('conv_1', '   \n ')).toBeNull();
    expect(created).toHaveLength(0);
  });

  it('只通知同对话的订阅者，退订后不再通知', async () => {
    const same: ConversationNote[] = [];
    const other: ConversationNote[] = [];
    const unsubscribe = onConversationNoteAppended('conv_1', (note) => same.push(note));
    unsubscribes.push(unsubscribe);
    unsubscribes.push(onConversationNoteAppended('conv_2', (note) => other.push(note)));

    await appendConversationNote('conv_1', '选中文本');
    expect(same).toHaveLength(1);
    expect(same[0]!.text).toBe('选中文本');
    expect(other).toHaveLength(0);

    unsubscribe();
    await appendConversationNote('conv_1', '再来一条');
    expect(same).toHaveLength(1);
  });
});
