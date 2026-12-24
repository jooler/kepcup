/**
 * 大文本粘贴快路径（纯函数，便于 node 环境单测）。
 *
 * 问题：ProseMirror 默认解析纯文本粘贴时按行拆分，每一行生成一个段落节点。
 * 粘贴「几十万字符、几千行」会瞬间造出成千上万个 ProseMirror / DOM 节点，
 * 之后每次键入都要整份 getJSON、遍历、Svelte 深代理、JSON 序列化与落盘，
 * 草稿推送也会被服务端按 256KB 上限拒绝——输入框直接卡死。富文本剪贴板
 * （text/html）更会放大 DOM 解析成本。
 *
 * 策略：超过阈值的大段粘贴绕过 HTML 解析与逐行拆段，规范化换行后作为
 * **单个文本节点** 插入当前段落（TipTap 的编辑器样式带 white-space: pre-wrap，
 * 换行照常显示；getMarkdown 也原样保留换行）。小粘贴保持原有行为不变。
 */

import type { EditorState, Transaction } from '@tiptap/pm/state';

/** 达到该字符数即走单文本节点快路径。 */
export const LARGE_PASTE_MIN_CHARS = 20_000;
/** 达到该行数即走单文本节点快路径（短行也可能很多行）。 */
export const LARGE_PASTE_MIN_LINES = 500;
/** 剪贴板 HTML 超过该体积且带纯文本时，忽略富文本、按纯文本插入。 */
export const LARGE_PASTE_MIN_HTML_CHARS = 200_000;

/** 是否应当绕过默认的富文本解析 / 逐行拆段路径。 */
export function shouldBypassRichPaste(input: {
  readonly text: string;
  readonly html?: string | null;
}): boolean {
  const { text, html } = input;
  if (text.length >= LARGE_PASTE_MIN_CHARS) return true;
  if (reachesLineThreshold(text, LARGE_PASTE_MIN_LINES)) return true;
  if (text.length > 0 && (html?.length ?? 0) >= LARGE_PASTE_MIN_HTML_CHARS) return true;
  return false;
}

/** 统计换行（\n / \r\n / 单独 \r），达到 limit 即提前返回。 */
function reachesLineThreshold(text: string, limit: number): boolean {
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines += 1;
    } else if (code === 13) {
      if (text.charCodeAt(i + 1) === 10) i += 1;
      lines += 1;
    }
    if (lines >= limit) return true;
  }
  return false;
}

/** 统一换行：\r\n / \r → \n（与 ProseMirror 默认纯文本粘贴口径一致）。 */
export function normalizePastedPlainText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** 最小粘贴目标接口：真实 EditorView 与测试里的最小替身都满足。 */
export interface PlainTextPasteTarget {
  readonly state: EditorState;
  dispatch(tr: Transaction): void;
}

/**
 * 以单个文本节点替换当前选区写入纯文本。不拆段、不解析 HTML，因此无论粘贴
 * 多少行，文档节点数都是 O(1)。
 */
export function pastePlainTextAsSingleNode(target: PlainTextPasteTarget, text: string): void {
  const plain = normalizePastedPlainText(text);
  const { from, to } = target.state.selection;
  // 标记为粘贴事务：任务直注的 CharacterCount 只会对带 paste meta 的事务做
  // 超限自动截断（否则整笔拒绝，大文本粘贴在直注坞会被静默丢掉）。
  target.dispatch(
    target.state.tr.setMeta('paste', true).insertText(plain, from, to).scrollIntoView(),
  );
}
