import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  commands as coreCommands,
  getSchema,
  type CommandProps,
  type Editor,
  type JSONContent,
} from '@tiptap/core';
import { history, undo } from '@tiptap/pm/history';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { composerMention, composerNodes } from './composer-editor';
import {
  SELECTION_INSERT_MAX_CHARS,
  SELECTION_INSERT_MAX_LINES,
  cursorInsertRange,
  prepareSelectionInsert,
  selectionInsertContent,
} from './selection-insert';

const schema = getSchema([...composerNodes, composerMention]);

function paragraphState(text: string): EditorState {
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: text.length > 0 ? [{ type: 'text', text }] : [],
      },
    ],
  });
  return EditorState.create({ doc, plugins: [history({ depth: 100 })] });
}

/**
 * 按 Composer 的 `insertContentAt` 命令语义跑一次插入（node 环境无 DOM，
 * 和 composer-history.test.ts 一样用最小 Editor 替身 —— 只有 JSON 内容的
 * 插入路径用到的 schema / options / emit）。
 */
function runInsert(
  state: EditorState,
  range: { from: number; to: number },
  content: JSONContent[],
): EditorState {
  const editor = {
    schema: state.schema,
    options: { enableContentCheck: false, parseOptions: {} },
    emit: () => undefined,
  } as unknown as Editor;
  const tr = state.tr;
  const props = {
    editor,
    tr,
    state,
    dispatch: () => undefined,
    commands: {},
    can: () => ({}),
    chain: () => ({ run: () => true }),
    view: {},
  } as unknown as CommandProps;
  coreCommands.insertContentAt(range, content, { updateSelection: true })(props);
  return state.apply(tr);
}

function readback(state: EditorState): string {
  return state.doc.textBetween(0, state.doc.content.size, '\n', (leaf) =>
    leaf.type.name === 'hardBreak' ? '\n' : '',
  );
}

describe('prepareSelectionInsert', () => {
  it('normalizes line endings and trims outer whitespace', () => {
    expect(prepareSelectionInsert('  hello\r\nworld  ')).toEqual({
      ok: true,
      text: 'hello\nworld',
    });
  });

  it('rejects empty / whitespace-only selections', () => {
    expect(prepareSelectionInsert('')).toEqual({ ok: false, reason: 'empty' });
    expect(prepareSelectionInsert(' \n\t ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('rejects selections over the character or line cap', () => {
    expect(prepareSelectionInsert('x'.repeat(SELECTION_INSERT_MAX_CHARS))).toMatchObject({
      ok: true,
    });
    expect(prepareSelectionInsert('x'.repeat(SELECTION_INSERT_MAX_CHARS + 1))).toEqual({
      ok: false,
      reason: 'too_long',
    });
    const lines = Array.from({ length: SELECTION_INSERT_MAX_LINES + 1 }, () => 'x').join('\n');
    expect(prepareSelectionInsert(lines)).toEqual({ ok: false, reason: 'too_long' });
    const allowedLines = Array.from({ length: SELECTION_INSERT_MAX_LINES }, () => 'x').join('\n');
    expect(prepareSelectionInsert(allowedLines)).toMatchObject({ ok: true });
  });
});

describe('selectionInsertContent', () => {
  it('inserts plain text as text nodes (never HTML)', () => {
    expect(selectionInsertContent('a <b> & c')).toEqual([{ type: 'text', text: 'a <b> & c' }]);
  });

  it('turns newlines into hard breaks and keeps blank lines', () => {
    expect(selectionInsertContent('a\n\nb')).toEqual([
      { type: 'text', text: 'a' },
      { type: 'hardBreak' },
      { type: 'hardBreak' },
      { type: 'text', text: 'b' },
    ]);
  });
});

describe('cursorInsertRange', () => {
  it('keeps a collapsed cursor in place', () => {
    expect(cursorInsertRange({ from: 3, to: 3 }, 10)).toEqual({ from: 3, to: 3 });
  });

  it('replaces a selected range', () => {
    expect(cursorInsertRange({ from: 2, to: 5 }, 10)).toEqual({ from: 2, to: 5 });
  });

  it('clamps out-of-range selections to the document', () => {
    expect(cursorInsertRange({ from: -4, to: 99 }, 10)).toEqual({ from: 0, to: 10 });
    expect(cursorInsertRange({ from: 8, to: 2 }, 10)).toEqual({ from: 8, to: 8 });
    expect(cursorInsertRange({ from: 4, to: 4 }, -1)).toEqual({ from: 0, to: 0 });
  });
});

describe('insertion into the composer state', () => {
  it('inserts multi-line text at the cursor without touching surrounding text', () => {
    const initial = paragraphState('hello world');
    // <p>hello world</p>：'hello ' 之后是位置 7。
    const next = runInsert(initial, { from: 7, to: 7 }, selectionInsertContent('X\nY'));
    expect(readback(next)).toBe('hello X\nYworld');
    // 光标落在插入内容之后（三个 token：X、hardBreak、Y）。
    expect(next.selection.from).toBe(10);
  });

  it('replaces the current selection when the composer has one', () => {
    const initial = paragraphState('hello world');
    // 替换 'world'（位置 7..12）。
    const next = runInsert(initial, { from: 7, to: 12 }, selectionInsertContent('there'));
    expect(readback(next)).toBe('hello there');
  });

  it('inserts into an empty composer paragraph at the start position', () => {
    const initial = paragraphState('');
    const next = runInsert(initial, { from: 1, to: 1 }, selectionInsertContent('新文本'));
    expect(readback(next)).toBe('新文本');
  });

  it('records the insertion as one undoable step (undo restores the previous text)', () => {
    const initial = paragraphState('hello world');
    const next = runInsert(initial, { from: 7, to: 7 }, selectionInsertContent('X'));
    let undone: Transaction | null = null;
    const available = undo(next, (tr) => {
      undone = tr;
    });
    expect(available).toBe(true);
    expect(undone).not.toBeNull();
    expect(readback(next.apply(undone!))).toBe('hello world');
  });
});

describe('wiring', () => {
  const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

  it('SelectionPinToolbar renders the insert button and routes to the session at cursor', () => {
    const source = read('./SelectionPinToolbar.svelte');
    expect(source).toContain(
      "import { Copy, Pin, StickyNotePlus, TextCursorInput } from '@lucide/svelte';",
    );
    expect(source).toContain('composerInsertable = true');
    expect(source).toContain('data-testid="insert-selection-to-composer"');
    expect(source).toContain("t('messages.insertToComposer')");
    expect(source).toContain('onmousedown={(event) => event.preventDefault()}');
    expect(source).toContain('session.requestComposerInsertAtCursor(prepared.text)');
    expect(source).toContain('prepareSelectionInsert(text)');
    expect(source).toContain(
      'selectionToolbarWidth({ notes: notesTarget !== null, insert: composerInsertable })',
    );
    // 先清选区 / 收起工具栏，再交给会话：插入后工具栏不会悬在原选区上。
    const insertFn = source.slice(
      source.indexOf('function insertIntoComposer'),
      source.indexOf('function codeOf'),
    );
    expect(insertFn.indexOf('removeAllRanges')).toBeGreaterThan(-1);
    expect(insertFn.indexOf('requestComposerInsertAtCursor')).toBeGreaterThan(
      insertFn.indexOf('removeAllRanges'),
    );
  });

  it('Composer consumes cursor insertions with the editor helper, end insertions as before', () => {
    const source = read('./Composer.svelte');
    expect(source).toContain("import { insertSelectionIntoComposer } from './selection-insert';");
    expect(source).toContain("if (insertion.at === 'cursor') {");
    expect(source).toContain('insertSelectionIntoComposer(ed, insertion.text);');
    // 任务直注模式仍然不消费会话回填。
    expect(source).toContain('if (injectMode || insertion === null || ed === null) return;');
  });

  it('ChatSession exposes requestComposerInsertAtCursor with cursor mode', () => {
    const source = readFileSync(
      new URL('../../stores/chat-session.svelte.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('requestComposerInsertAtCursor(text: string): void');
    expect(source).toContain(
      "this.composerInsertion = { text, nonce: (this.#composerNonce += 1), at: 'cursor' };",
    );
    expect(source).toContain(
      "this.composerInsertion = { text, nonce: (this.#composerNonce += 1), at: 'end' };",
    );
  });

  it('views without a writable composer hide the insert button', () => {
    const messageList = read('./MessageList.svelte');
    expect(messageList).toContain('composerInsertable = true');
    expect(messageList).toContain(
      '<SelectionPinToolbar container={scrollContainer ?? null} {composerInsertable} />',
    );
    expect(read('./ChatView.svelte')).toContain('composerInsertable={!composerReadOnly}');
    expect(readFileSync(new URL('../board/CardChat.svelte', import.meta.url), 'utf8')).toContain(
      'composerInsertable={!view.conversation.readOnly}',
    );
    expect(
      readFileSync(new URL('../bot-pairs/BotPairView.svelte', import.meta.url), 'utf8'),
    ).toContain('showAllNotices composerInsertable={false}');
    expect(
      readFileSync(new URL('../delegations/DelegationDetailView.svelte', import.meta.url), 'utf8'),
    ).toContain('showAllNotices composerInsertable={false}');
  });

  it('both locales carry the new labels', () => {
    const zh = readFileSync(new URL('../../i18n/locales/zh-CN.ts', import.meta.url), 'utf8');
    const en = readFileSync(new URL('../../i18n/locales/en-US.ts', import.meta.url), 'utf8');
    for (const source of [zh, en]) {
      expect(source).toContain("'messages.insertToComposer':");
      expect(source).toContain("'messages.selectionInsertTooLong':");
    }
  });
});
