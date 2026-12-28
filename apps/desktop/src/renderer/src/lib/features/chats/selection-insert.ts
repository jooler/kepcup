/**
 * 消息选区「插入到输入框」的纯逻辑与编辑器落点：
 * SelectionPinToolbar 把选中的纯文本经 session.requestComposerInsertAtCursor
 * 交给 Composer，Composer 消费后调 insertSelectionIntoComposer 写到光标处。
 *
 * 文本一律以 TipTap JSON 节点（text / hardBreak）交给 insertContentAt：
 * 字符串会被 TipTap 按 HTML 解析（`<b>` 之类的原文会被当标签吃掉），选区
 * 文本是用户消息原文，必须按纯文本原样插入。
 */
import type { Editor, JSONContent } from '@tiptap/core';

/**
 * 单次插入上限：选中整篇长消息时拒绝而不是塞进输入框——输入框每个节点都会
 * 参与每次击键的同步与序列化，逐行硬换行会放大节点数（与超大粘贴转附件的
 * 阈值同思路）。
 */
export const SELECTION_INSERT_MAX_CHARS = 10_000;
export const SELECTION_INSERT_MAX_LINES = 100;

export type SelectionInsertPreparation =
  { ok: true; text: string } | { ok: false; reason: 'empty' | 'too_long' };

/** 规范化并校验选中的文本：统一换行、去首尾空白；空文本与超长文本拒绝并给出原因。 */
export function prepareSelectionInsert(raw: string): SelectionInsertPreparation {
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (text.length === 0) return { ok: false, reason: 'empty' };
  if (
    text.length > SELECTION_INSERT_MAX_CHARS ||
    text.split('\n').length > SELECTION_INSERT_MAX_LINES
  ) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, text };
}

/** 纯文本 → 编辑器节点：换行写成 hardBreak（与 Shift+Enter 一致），空行即连续 hardBreak。 */
export function selectionInsertContent(text: string): JSONContent[] {
  const content: JSONContent[] = [];
  text.split('\n').forEach((line, index) => {
    if (index > 0) content.push({ type: 'hardBreak' });
    if (line.length > 0) content.push({ type: 'text', text: line });
  });
  return content;
}

/** 光标的替换范围：当前选区（无选区即光标处）夹在文档合法范围内。 */
export function cursorInsertRange(
  selection: { from: number; to: number },
  docSize: number,
): { from: number; to: number } {
  const limit = Math.max(0, docSize);
  const from = Math.min(Math.max(selection.from, 0), limit);
  const to = Math.min(Math.max(selection.to, from), limit);
  return { from, to };
}

/**
 * 实际插入范围：输入框聚焦时沿用「有选区则替换选区」（用户主动在输入框里选中
 * 一段，再插入就是替换它）；失焦时 ProseMirror 会保留上一次在输入框内的选区，
 * 那是用户先在输入框选中草稿、再去消息列表选文字点「插入」留下的陈旧选区——
 * 此时折叠到原选区末尾（to）插入，按「插入到光标位置」的语义不静默替换草稿。
 */
export function composerInsertRange(
  selection: { from: number; to: number },
  docSize: number,
  focused: boolean,
): { from: number; to: number } {
  const base = focused ? selection : { from: selection.to, to: selection.to };
  return cursorInsertRange(base, docSize);
}

/**
 * 把一段纯文本插入输入框光标处（聚焦时若有选区则替换选区，失焦时忽略陈旧
 * 选区、折叠到原选区末尾插入，见 composerInsertRange），插入后焦点落到输入框、
 * 光标停在新插入内容之后；作为一条普通编辑事务进撤销栈，Cmd+Z 可撤回。
 */
export function insertSelectionIntoComposer(ed: Editor, text: string): void {
  const content = selectionInsertContent(text);
  if (content.length === 0) return;
  const range = composerInsertRange(ed.state.selection, ed.state.doc.content.size, ed.isFocused);
  ed.chain().focus().insertContentAt(range, content).run();
}
