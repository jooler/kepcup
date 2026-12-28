import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  commands as coreCommands,
  getExtensionField,
  getSchema,
  type CommandProps,
  type Editor,
  type JSONContent,
} from '@tiptap/core';
import { undo } from '@tiptap/pm/history';
import { EditorState, TextSelection, type Plugin, type Transaction } from '@tiptap/pm/state';
import { composerMention, composerNodes } from './composer-editor';
import { composerUndoRedo } from './composer-history';
import {
  SELECTION_INSERT_MAX_CHARS,
  SELECTION_INSERT_MAX_LINES,
  composerInsertRange,
  cursorInsertRange,
  insertSelectionIntoComposer,
  prepareSelectionInsert,
  selectionInsertContent,
} from './selection-insert';

const schema = getSchema([...composerNodes, composerMention]);

/**
 * Composer 实际挂的撤销扩展（composerUndoRedo = UndoRedo.configure）产生的
 * ProseMirror 插件：直接调用扩展的 addProseMirrorPlugins，而不是另用一份
 * @tiptap/pm/history，避免测试与 Composer 的撤销语义脱节。
 */
function composerUndoPlugins(): Plugin[] {
  const factory = getExtensionField<() => Plugin[]>(composerUndoRedo, 'addProseMirrorPlugins', {
    options: composerUndoRedo.options,
  } as never);
  return factory() ?? [];
}

function paragraphState(text: string, selection?: { from: number; to: number }): EditorState {
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: text.length > 0 ? [{ type: 'text', text }] : [],
      },
    ],
  });
  const state = EditorState.create({ doc, plugins: composerUndoPlugins() });
  if (selection === undefined) return state;
  return state.apply(
    state.tr.setSelection(TextSelection.create(state.doc, selection.from, selection.to)),
  );
}

interface ChainCall {
  name: string;
  range?: { from: number; to: number };
  content?: unknown;
  options?: unknown;
}

/**
 * 只含 state / chain 的最小 Editor 替身：记录 helper 对链的调用（focus /
 * insertContentAt / run），并把 insertContentAt 交给真实的核心命令落到
 * 事务上（与 Composer 里同一套 TipTap 命令语义，覆盖节点数组、范围与光标）。
 */
function composerStub(
  state: EditorState,
  focused: boolean,
): {
  editor: Editor;
  calls: ChainCall[];
  next: () => EditorState;
} {
  const calls: ChainCall[] = [];
  const tr: Transaction = state.tr;
  const editor = {
    schema: state.schema,
    options: { enableContentCheck: false, parseOptions: {} },
    emit: () => undefined,
    state,
    isFocused: focused,
    chain: () => {
      calls.push({ name: 'chain' });
      const chain = {
        focus: () => {
          calls.push({ name: 'focus' });
          return chain;
        },
        insertContentAt: (
          range: { from: number; to: number },
          content: JSONContent[],
          options?: unknown,
        ) => {
          calls.push({ name: 'insertContentAt', range, content, options });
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
          coreCommands.insertContentAt(range, content, options as never)(props);
          return chain;
        },
        run: () => {
          calls.push({ name: 'run' });
          return true;
        },
      };
      return chain;
    },
  } as unknown as Editor;
  return { editor, calls, next: () => state.apply(tr) };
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

describe('composerInsertRange', () => {
  it('replaces the selection when the composer is focused', () => {
    expect(composerInsertRange({ from: 2, to: 5 }, 10, true)).toEqual({ from: 2, to: 5 });
  });

  it('folds a stale blurred selection to its end instead of replacing draft text', () => {
    expect(composerInsertRange({ from: 2, to: 5 }, 10, false)).toEqual({ from: 5, to: 5 });
  });

  it('keeps a blurred collapsed cursor in place and clamps to the document', () => {
    expect(composerInsertRange({ from: 4, to: 4 }, 10, false)).toEqual({ from: 4, to: 4 });
    expect(composerInsertRange({ from: 2, to: 99 }, 10, false)).toEqual({ from: 10, to: 10 });
  });
});

describe('insertSelectionIntoComposer', () => {
  it('passes a node array (never a string) to insertContentAt at the cursor and focuses', () => {
    const initial = paragraphState('hello world', { from: 7, to: 7 });
    const { editor, calls, next } = composerStub(initial, true);
    insertSelectionIntoComposer(editor, 'X\nY');

    expect(calls.map((call) => call.name)).toEqual(['chain', 'focus', 'insertContentAt', 'run']);
    const insert = calls.find((call) => call.name === 'insertContentAt');
    expect(insert?.range).toEqual({ from: 7, to: 7 });
    expect(Array.isArray(insert?.content)).toBe(true);
    expect(insert?.content).toEqual(selectionInsertContent('X\nY'));
    // 与 Composer 同一条事务语义：插入后原文不被破坏，光标停在新内容之后。
    const after = next();
    expect(readback(after)).toBe('hello X\nYworld');
    expect(after.selection.from).toBe(10);
  });

  it('replaces the current selection when the composer is focused', () => {
    const initial = paragraphState('hello world', { from: 7, to: 12 });
    const { editor, calls, next } = composerStub(initial, true);
    insertSelectionIntoComposer(editor, 'there');
    expect(calls.find((call) => call.name === 'insertContentAt')?.range).toEqual({
      from: 7,
      to: 12,
    });
    expect(readback(next())).toBe('hello there');
  });

  it('does not replace a stale selection left by a blurred composer: inserts at its end', () => {
    // 用户先在输入框选中 'hello'（1..6），失焦后去消息里选文字插入：
    // 草稿里的 'hello' 必须保留，文本插到原选区末尾（6）。
    const initial = paragraphState('hello world', { from: 1, to: 6 });
    const { editor, calls, next } = composerStub(initial, false);
    insertSelectionIntoComposer(editor, 'X');
    expect(calls.find((call) => call.name === 'insertContentAt')?.range).toEqual({
      from: 6,
      to: 6,
    });
    expect(readback(next())).toBe('helloX world');
  });

  it('keeps a blurred collapsed cursor in place', () => {
    const initial = paragraphState('hello world', { from: 7, to: 7 });
    const { editor, next } = composerStub(initial, false);
    insertSelectionIntoComposer(editor, 'X');
    expect(readback(next())).toBe('hello Xworld');
  });

  it('inserts into an empty composer paragraph at the start position', () => {
    const initial = paragraphState('', { from: 1, to: 1 });
    const { editor, next } = composerStub(initial, true);
    insertSelectionIntoComposer(editor, '新文本');
    expect(readback(next())).toBe('新文本');
  });

  it('records the insertion as one undoable step under composerUndoRedo', () => {
    const initial = paragraphState('hello world', { from: 7, to: 7 });
    const { editor, next } = composerStub(initial, true);
    insertSelectionIntoComposer(editor, 'X');
    const after = next();
    let undone: Transaction | null = null;
    const available = undo(after, (tr) => {
      undone = tr;
    });
    expect(available).toBe(true);
    expect(undone).not.toBeNull();
    expect(readback(after.apply(undone!))).toBe('hello world');
  });

  it('does nothing for an empty text (no chain calls)', () => {
    const initial = paragraphState('hello', { from: 1, to: 1 });
    const { editor, calls, next } = composerStub(initial, true);
    insertSelectionIntoComposer(editor, '');
    expect(calls).toEqual([]);
    expect(readback(next())).toBe('hello');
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
      'selectionToolbarWidth({ notes: notesTarget !== null, insert: insertAvailable })',
    );
    // 语音模式接管本对话时编辑器被卸载：按钮隐藏，宽度与渲染都跟着 insertAvailable。
    expect(source).toContain("import { voiceMode } from './voice-mode.svelte';");
    expect(source).toContain(
      'composerInsertable && !voiceMode.owns(session.view?.conversation.id ?? null)',
    );
    expect(source).toContain('{#if insertAvailable}');
    // 宽度变化（按钮增减 / 语音模式切换）时重新按新宽度居中已显示的工具栏。
    expect(source).toContain('const width = toolbarWidth;');
    expect(source).toContain('untrack(() => updateAt(width))');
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
    // 编辑器不可用（语音模式卸载编辑器）时 cursor 请求也要消费并提示，不能挂起。
    expect(source).toContain('if (injectMode || insertion === null) return;');
    expect(source).toContain('if (ed === null) {');
    expect(source).toContain("toast.error(t('messages.selectionInsertUnavailable'));");
    const consume = source.slice(
      source.indexOf('const insertion = chatSession.composerInsertion;'),
      source.indexOf('ed.commands.insertContent(!composerEmpty'),
    );
    expect(consume.indexOf('if (ed === null) {')).toBeLessThan(
      consume.indexOf("if (insertion.at === 'cursor') {"),
    );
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
      expect(source).toContain("'messages.selectionInsertUnavailable':");
    }
  });
});
