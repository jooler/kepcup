import { describe, expect, test } from 'vitest';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { composerMention, composerNodes } from './composer-editor';
import {
  LARGE_PASTE_MIN_CHARS,
  LARGE_PASTE_MIN_HTML_CHARS,
  LARGE_PASTE_MIN_LINES,
  normalizePastedPlainText,
  pastePlainTextAsSingleNode,
  shouldBypassRichPaste,
  type PlainTextPasteTarget,
} from './composer-paste';

const schema = getSchema([...composerNodes, composerMention]);

function emptyState(): EditorState {
  return EditorState.create({
    doc: schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph' }] }),
  });
}

function pasteInto(state: EditorState, text: string): EditorState {
  return pasteWithMeta(state, text).state;
}

function pasteWithMeta(
  state: EditorState,
  text: string,
): { state: EditorState; pasteMeta: unknown } {
  let current = state;
  let pasteMeta: unknown;
  const target: PlainTextPasteTarget = {
    get state() {
      return current;
    },
    dispatch(tr) {
      pasteMeta = tr.getMeta('paste');
      current = current.apply(tr);
    },
  };
  pastePlainTextAsSingleNode(target, text);
  return { state: current, pasteMeta };
}

describe('shouldBypassRichPaste（大文本粘贴阈值）', () => {
  test('普通短文本走默认粘贴路径', () => {
    expect(shouldBypassRichPaste({ text: 'hello' })).toBe(false);
    expect(shouldBypassRichPaste({ text: 'a\nb\nc', html: '<p>a</p><p>b</p>' })).toBe(false);
    expect(shouldBypassRichPaste({ text: '', html: '' })).toBe(false);
  });

  test('字符数达到阈值走快路径', () => {
    expect(shouldBypassRichPaste({ text: 'x'.repeat(LARGE_PASTE_MIN_CHARS - 1) })).toBe(false);
    expect(shouldBypassRichPaste({ text: 'x'.repeat(LARGE_PASTE_MIN_CHARS) })).toBe(true);
  });

  test('行数达到阈值走快路径（含 CRLF 与单独 CR）', () => {
    const justUnder = `${'a\n'.repeat(LARGE_PASTE_MIN_LINES - 2)}a`;
    expect(shouldBypassRichPaste({ text: justUnder })).toBe(false);
    const atLines = `${'a\n'.repeat(LARGE_PASTE_MIN_LINES - 1)}a`;
    expect(shouldBypassRichPaste({ text: atLines })).toBe(true);
    const crlf = `${'a\r\n'.repeat(LARGE_PASTE_MIN_LINES - 1)}a`;
    expect(shouldBypassRichPaste({ text: crlf })).toBe(true);
    const cr = `${'a\r'.repeat(LARGE_PASTE_MIN_LINES - 1)}a`;
    expect(shouldBypassRichPaste({ text: cr })).toBe(true);
  });

  test('HTML 体积很大且带纯文本时按纯文本走快路径；纯 HTML 无文本不拦', () => {
    const html = '<span>x</span>'.repeat(LARGE_PASTE_MIN_HTML_CHARS / 14 + 1);
    expect(shouldBypassRichPaste({ text: 'hello', html })).toBe(true);
    expect(shouldBypassRichPaste({ text: '', html })).toBe(false);
  });
});

describe('normalizePastedPlainText', () => {
  test('CRLF / CR 统一为 LF，LF 原样保留', () => {
    expect(normalizePastedPlainText('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(normalizePastedPlainText('plain')).toBe('plain');
  });
});

describe('pastePlainTextAsSingleNode（不逐行拆段）', () => {
  test('500 行 / 大文本只产生一个文本节点，不被拆成几百个段落', () => {
    const lines = Array.from({ length: 600 }, (_, i) => `line-${i}-${'x'.repeat(30)}`);
    const text = lines.join('\n');
    const { state, pasteMeta } = pasteWithMeta(emptyState(), text);
    // 事务带 paste meta，任务直注坞的 CharacterCount 才会按超限截断而不是整笔拒绝。
    expect(pasteMeta).toBe(true);
    expect(state.doc.childCount).toBe(1);
    const paragraph = state.doc.firstChild!;
    expect(paragraph.type.name).toBe('paragraph');
    expect(paragraph.childCount).toBe(1);
    expect(paragraph.firstChild!.isText).toBe(true);
    expect(paragraph.firstChild!.text).toBe(text);
    expect(state.selection.from).toBe(1 + text.length);
    expect(state.selection.to).toBe(1 + text.length);
  });

  test('CRLF 粘贴统一为 LF 写入', () => {
    const state = pasteInto(emptyState(), 'a\r\nb\r\nc');
    expect(state.doc.textContent).toBe('a\nb\nc');
  });

  test('替换当前选区内容，保留选区外文本', () => {
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello world' }] }],
    });
    // 选中 "hello"（doc positions 1..6），再粘贴两行文本。
    const state = pasteInto(
      EditorState.create({ doc, selection: TextSelection.create(doc, 1, 6) }),
      'A\nB',
    );
    expect(state.doc.textContent).toBe('A\nB world');
    expect(state.selection.from).toBe(4);
    expect(state.selection.to).toBe(4);
  });
});
