import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  commands as coreCommands,
  getSchema,
  type CommandProps,
  type Editor,
  type JSONContent,
} from '@tiptap/core';
import { history, redo, redoDepth, undo, undoDepth } from '@tiptap/pm/history';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { composerMention, composerNodes } from './composer-editor';
import { composerUndoRedo, createComposerStateWithoutHistory } from './composer-history';

/**
 * Composer 的 undo/redo 语义（node 环境、无 DOM）：没有 happy-dom / jsdom，创建不了
 * 真编辑器实例，所以这里直接对 ProseMirror 的 history 插件验证「历史会不会被清空」，
 * 并用 @tiptap/core 的原生命令按 Composer 里 `chain()` 的方式（同一条事务）跑
 * 一次 setContent —— 这正好覆盖两个易错点：程序化换内容能不能进撤销栈、旧的撤销
 * 记录会不会残留。快捷键/面板等依赖 DOM 的部分只能人工在应用里验证。
 */

const schema = getSchema([...composerNodes, composerMention]);

const EMPTY_DOC: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

function emptyState(): EditorState {
  return EditorState.create({
    doc: schema.nodeFromJSON(EMPTY_DOC),
    plugins: [history({ depth: 100 })],
  });
}

/**
 * 跑一次 history 命令：不传 dispatch 时它只报告「有没有可撤 / 可重做的记录」，
 * 传了才把事务交出来（prosemirror-history 的 buildCommand 语义）。
 */
function runHistory(
  state: EditorState,
  command: typeof undo,
): { available: boolean; transaction: Transaction | null } {
  let transaction: Transaction | null = null;
  const available = command(state, (tr) => {
    transaction = tr;
  });
  return { available, transaction };
}

/** 模拟一次键入（不同 time 让它自成一个撤销分组），插在段落末尾。 */
function typeText(state: EditorState, text: string, time: number): EditorState {
  const tr = state.tr.insertText(text, state.doc.content.size - 1).setTime(time);
  return state.apply(tr);
}

/**
 * 按 Composer 的 `chain()` 方式跑命令：同一条事务上先 setMeta 再 setContent。
 * 命令只用到 editor 的 schema / options，不需要真实编辑器实例。
 *
 * 局限：假 props 里的 `commands` 是空的，只覆盖 JSON 内容走 `tr.replaceWith`
 * 的分支（`preserveWhitespace: 'full'` 才会转调 commands.insertContentAt，我们
 * 不传该选项）。真链（`editor.chain()`）的事务共享由 Composer 接线断言与人工
 * 验证兜底，这里覆盖的是「meta + 替换在同一条 tr 上」的语义本身。
 */
function runContentCommand(
  state: EditorState,
  build: (props: CommandProps) => void,
  tr: Transaction = state.tr,
): EditorState {
  const editor = {
    schema: state.schema,
    options: { enableContentCheck: false, parseOptions: {} },
    emit: () => undefined,
  } as unknown as Editor;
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
  build(props);
  return state.apply(tr);
}

/** 与 `replaceComposerContent(ed, doc)` 相同的事务组合。 */
function replaceQuietly(state: EditorState, doc: JSONContent): EditorState {
  return runContentCommand(state, (props) => {
    coreCommands.setMeta('addToHistory', false)(props);
    coreCommands.setContent(doc, { emitUpdate: true })(props);
  });
}

describe('composer undo / redo 配置', () => {
  it('扩展名与历史深度（不无限增长，连续输入按 newGroupDelay 合并）', () => {
    expect(composerUndoRedo.name).toBe('undoRedo');
    expect(composerUndoRedo.options.depth).toBe(100);
    expect(composerUndoRedo.options.newGroupDelay).toBe(500);
  });

  it('mac / win 快捷键都映射到 undo / redo', () => {
    const undoSpy = vi.fn(() => true);
    const redoSpy = vi.fn(() => true);
    const shortcuts = (
      composerUndoRedo.config.addKeyboardShortcuts as unknown as (this: {
        editor: unknown;
      }) => Record<string, (props: { editor: unknown }) => boolean>
    ).call({ editor: { commands: { undo: undoSpy, redo: redoSpy } } });

    // Mod = Cmd（mac）/ Ctrl（win、linux）。
    expect(Object.keys(shortcuts)).toEqual(
      expect.arrayContaining(['Mod-z', 'Shift-Mod-z', 'Mod-y']),
    );
    const press = (key: string): boolean => shortcuts[key]?.({ editor: {} }) ?? false;
    expect(press('Mod-z')).toBe(true);
    expect(undoSpy).toHaveBeenCalledTimes(1);
    expect(press('Shift-Mod-z')).toBe(true);
    expect(press('Mod-y')).toBe(true);
    expect(redoSpy).toHaveBeenCalledTimes(2);
  });
});

describe('清空 / 换内容不能留下可撤销记录', () => {
  it('清空前后的历史按段独立：新建状态后 undo / redo 都为空', () => {
    const typed = typeText(emptyState(), '已经发出去的内容', 1);
    expect(undoDepth(typed)).toBe(1);

    const cleared = createComposerStateWithoutHistory(replaceQuietly(typed, EMPTY_DOC));
    expect(cleared.doc.textContent).toBe('');
    expect(undoDepth(cleared)).toBe(0);
    expect(redoDepth(cleared)).toBe(0);
    // Cmd+Z / Cmd+Shift+Z 都无事可做，不会把已发送的内容顶回输入框。
    expect(runHistory(cleared, undo)).toEqual({ available: false, transaction: null });
    expect(runHistory(cleared, redo)).toEqual({ available: false, transaction: null });
  });

  it('只带 addToHistory:false 不够：上一段内容的记录仍留在撤销栈里', () => {
    const typed = typeText(emptyState(), '已经发出去的内容', 1);
    const cleared = replaceQuietly(typed, EMPTY_DOC);
    expect(cleared.doc.textContent).toBe('');
    expect(undoDepth(cleared)).toBe(1);

    // 旧记录还在：Cmd+Z 仍报告「有东西可撤」，但屏幕内容没有任何变化——用户的
    // 第一次撤销被上一段内容的幽灵事件吃掉，撤销栈与屏幕上的内容脱节。
    const phantom = runHistory(cleared, undo);
    expect(phantom.available).toBe(true);
    expect(cleared.apply(phantom.transaction as Transaction).doc.textContent).toBe('');

    // 重建状态后同样的操作直接「无事可做」。
    const reset = createComposerStateWithoutHistory(cleared);
    expect(undoDepth(reset)).toBe(0);
    expect(runHistory(reset, undo).available).toBe(false);
  });

  it('切换会话式的换内容：旧草稿不可撤销，新草稿从空历史开始', () => {
    const firstDraft = typeText(emptyState(), '会话 A 的草稿', 1);
    const secondDraftDoc: JSONContent = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '会话 B 的草稿' }] }],
    };
    const switched = createComposerStateWithoutHistory(replaceQuietly(firstDraft, secondDraftDoc));

    expect(switched.doc.textContent).toBe('会话 B 的草稿');
    expect(undoDepth(switched)).toBe(0);
    expect(runHistory(switched, undo)).toEqual({ available: false, transaction: null });
  });

  it('新建状态保持文档不变、光标落到文末（继续输入接在草稿后面）', () => {
    const typed = typeText(emptyState(), 'abc', 1);
    const fresh = createComposerStateWithoutHistory(typed);
    expect(fresh.doc.eq(typed.doc)).toBe(true);
    expect(fresh.selection.from).toBe(fresh.doc.content.size - 1);

    // 空文档时文末 = 文首。
    const empty = createComposerStateWithoutHistory(emptyState());
    expect(empty.selection.from).toBe(1);
  });

  it('正常编辑的撤销 / 重做仍然可用', () => {
    const first = typeText(emptyState(), '第一段', 1);
    const second = typeText(first, '第二段', 1000);
    expect(undoDepth(second)).toBe(2);

    const undone = runHistory(second, undo).transaction as Transaction;
    const afterUndo = second.apply(undone);
    expect(afterUndo.doc.textContent).toBe('第一段');
    expect(redoDepth(afterUndo)).toBe(1);

    const redone = runHistory(afterUndo, redo).transaction as Transaction;
    expect(afterUndo.apply(redone).doc.textContent).toBe('第一段第二段');
  });
});

describe('quiet 插入 / 清空后的新输入', () => {
  it('quiet 插入（发送失败回填）自己不进撤销栈，也不抹掉已有历史', () => {
    const typed = typeText(emptyState(), 'abc', 1);
    const filled = runContentCommand(typed, (props) => {
      coreCommands.setMeta('addToHistory', false)(props);
      coreCommands.insertContentAt(0, [{ type: 'text', text: '回填 ' }])(props);
    });

    expect(filled.doc.textContent).toBe('回填 abc');
    // 回填本身不是一条可撤销记录：历史条数不变，撤销的仍是用户原本的输入。
    expect(undoDepth(filled)).toBe(1);
  });

  it('清空后重新输入再撤销：只撤掉新输入，已发送内容不回来', () => {
    const sent = typeText(emptyState(), '已经发出去的内容', 1);
    const cleared = createComposerStateWithoutHistory(replaceQuietly(sent, EMPTY_DOC));
    const retyped = typeText(cleared, '新内容', 10_000);
    expect(undoDepth(retyped)).toBe(1);

    const back = runHistory(retyped, undo).transaction as Transaction;
    const afterUndo = retyped.apply(back);
    expect(afterUndo.doc.textContent).toBe('');
    expect(afterUndo.doc.textContent).not.toContain('已经发出去的内容');
  });
});

describe('mention / 列表的撤销边界', () => {
  it('mention 节点整颗撤销，不残留半截节点', () => {
    const state = emptyState();
    const mention = schema.nodeFromJSON({
      type: 'mention',
      attrs: { id: 'bot_jia', label: '阿甲' },
    });
    const inserted = state.apply(state.tr.replaceWith(1, 1, [mention, schema.text(' ')]));
    expect(JSON.stringify(inserted.doc.toJSON())).toContain('"mention"');

    const back = runHistory(inserted, undo).transaction as Transaction;
    const restored = inserted.apply(back);
    expect(JSON.stringify(restored.doc.toJSON())).not.toContain('"mention"');
    expect(undoDepth(restored)).toBe(0);
  });

  it('列表项插入与内容撤销回到插入前', () => {
    const state = emptyState();
    const list = schema.nodeFromJSON({
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '待办甲' }] }],
        },
      ],
    });
    const inserted = state.apply(
      state.tr.replaceWith(0, state.doc.content.size, [list, schema.nodeFromJSON(EMPTY_DOC)]),
    );
    expect(inserted.doc.firstChild?.type.name).toBe('bulletList');

    const back = runHistory(inserted, undo).transaction as Transaction;
    expect(inserted.apply(back).doc.firstChild?.type.name).toBe('paragraph');
  });
});

describe('Composer 接线', () => {
  it('注册了 composerUndoRedo，且程序化换内容都走 composer-history 的封装', () => {
    const source = readFileSync(new URL('./Composer.svelte', import.meta.url), 'utf8');
    expect(source).toContain('composerUndoRedo,');
    // 裸命令会绕开 addToHistory / 历史重置，必须走封装。
    expect(source).not.toContain('commands.clearContent()');
    expect(source).not.toContain('commands.setContent(');
    expect(source).toContain('clearComposerContent(ed)');
    expect(source).toContain('replaceComposerContent(ed,');
    expect(source).toContain('insertComposerContentQuietly(ed,');
  });
});
