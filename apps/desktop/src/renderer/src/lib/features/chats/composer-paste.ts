/**
 * 粘贴内容判定与附件化（纯函数，便于 node 环境单测）。
 *
 * 问题：ProseMirror 默认把粘贴内容转换成文档节点（纯文本按行拆段、HTML 走
 * DOMParser）。转换结果一旦超过少量节点，继续把节点插进编辑器就会让之后
 * 每次击键都遍历整份文档（getJSON / 深代理 / 序列化 / @ 扫描），输入框卡死。
 *
 * 策略：粘贴转换结果超过阈值（> 20 个节点，含段落 / 文本等所有节点）时
 * 不把文本插入编辑器，而是把粘贴文本规范换行后保存为 `.md` 文件，走既有
 * 附件上传链路附加到当前草稿（core 侧落到会话附件目录并随草稿快照持久化）。
 * 不超过阈值的粘贴保持原有插入行为不变。
 */

import type { JSONContent } from '@tiptap/core';
import { parsePlainTextOrderedListPaste } from '@tiptap/extension-list';
import type { Node as ProseMirrorNode, Slice } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';

/** 转换后节点数超过该值即改存 `.md` 附件（Fragment.descendants 口径）。 */
export const PASTE_ATTACHMENT_NODE_THRESHOLD = 20;
/** 粘贴文本转存附件的 MIME 类型（与 composer-drafts 的扩展名映射一致）。 */
export const PASTED_MARKDOWN_MIME = 'text/markdown';

/** 统计切片内容里的节点数：含顶层块节点与其所有后代（段落、文本、硬换行、提及等）。 */
export function countSliceNodes(slice: Pick<Slice, 'content'>): number {
  let count = 0;
  slice.content.descendants(() => {
    count += 1;
  });
  return count;
}

/**
 * 纯文本粘贴按 ProseMirror `parseFromClipboard` 的 asText 分支转换后的节点数：
 * 文本按连续换行切块（与 `text.split(/(?:\r\n?|\n)+/)` 同口径），每块生成一个
 * paragraph；非空块再生成一个文本节点。无 HTML（或强制纯文本）时与实际转换
 * 结果一致，用于在 ProseMirror 解析前就拦下超大纯文本粘贴。
 */
export function countPlainTextPastedNodes(
  text: string,
  options: { readonly code?: boolean } = {},
): number {
  if (text.length === 0) return 0;
  // 光标在代码块内时 ProseMirror 整段作为单个文本节点（不拆段）。
  if (options.code === true) return 1;
  let count = 0;
  for (const block of text.split(/(?:\r\n?|\n)+/)) {
    count += block.length > 0 ? 2 : 1;
  }
  return count;
}

/** 是否超过附件化阈值（> 20 个节点）。 */
export function exceedsPasteAttachmentThreshold(nodeCount: number): boolean {
  return nodeCount > PASTE_ATTACHMENT_NODE_THRESHOLD;
}

/**
 * 编辑器装有 TipTap OrderedList：它有一个纯文本粘贴插件，会把连续编号行
 * 直接转成有序列表节点（orderedList → listItem → paragraph → text），比
 * 逐段解析多出多级容器节点。这里复用它的解析函数，返回实际会插入的节点数；
 * 不是合法连续编号清单时返回 null。
 */
export function countOrderedListPastedNodes(text: string): number | null {
  if (text.length === 0) return null;
  // 先看首个非空行像不像编号清单开头，避免超大普通文本在这里整段 split。
  if (!ORDERED_LIST_LINE_START.test(firstNonEmptyLine(text))) return null;
  const parsed = parsePlainTextOrderedListPaste(text);
  if (parsed === null) return null;
  return countJsonNodes(parsed);
}

const ORDERED_LIST_LINE_START = /^\s*(?:\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+\S/;

function firstNonEmptyLine(text: string): string {
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    if (line.trim().length > 0) return line;
    start = end + 1;
  }
  return '';
}

function countJsonNodes(node: JSONContent): number {
  let count = 1;
  for (const child of node.content ?? []) count += countJsonNodes(child);
  return count;
}

/**
 * 实际粘贴后会进入文档的节点数：无有效 HTML 且命中 OrderedList 纯文本插件时
 * 以有序列表节点数为准，否则用 ProseMirror 基础转换结果（切片 / 纯文本口径）。
 */
export function effectivePastedNodeCount(input: {
  readonly text: string;
  readonly html?: string | null;
  readonly fallbackCount: number;
}): number {
  const html = input.html ?? '';
  if (html.trim().length > 0 || input.text.length === 0) return input.fallbackCount;
  return countOrderedListPastedNodes(input.text) ?? input.fallbackCount;
}

/** 统一换行：\r\n / \r → \n（与 ProseMirror 默认纯文本粘贴口径一致）。 */
export function normalizePastedPlainText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * 从转换后的文档切片取可读纯文本：优先使用剪贴板 text/plain；HTML 富文本粘贴
 * 没带 text/plain 时退化为切片文本（段落间换行、硬换行换行、提及保留 @name）。
 */
export function pickPastedTextForMarkdown(input: {
  readonly text: string;
  readonly slice: Pick<Slice, 'content'>;
}): string | null {
  if (input.text.trim().length > 0) return input.text;
  const fromSlice = slicePlainText(input.slice);
  return fromSlice.trim().length > 0 ? fromSlice : null;
}

/** 切片的纯文本形态（块之间与叶子节点按可读文本拼出）。 */
export function slicePlainText(slice: Pick<Slice, 'content'>): string {
  const { content } = slice;
  return content.textBetween(0, content.size, '\n', (leaf) => leafText(leaf));
}

function leafText(node: ProseMirrorNode): string {
  if (node.type.name === 'hardBreak') return '\n';
  if (node.type.name === 'mention') {
    const label = node.attrs.label ?? node.attrs.id ?? '';
    const text = String(label);
    return text.length > 0 ? `@${text}` : '';
  }
  return '';
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 生成粘贴附件的 `.md` 文件名：首行摘要（去 markdown 前缀、非法字符替换、空白
 * 折叠为 `-`、截断到 24 个字符）+ 本地时间戳；摘要为空时用 `pasted`。
 * 服务端落盘还会加附件 id 前缀，不会覆盖已有文件。
 */
export function buildPastedMarkdownFileName(text: string, now: Date = new Date()): string {
  const firstLine =
    text
      .split(/\r\n?|\n/)
      .find((line) => line.trim().length > 0)
      ?.trim()
      .replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s*)+/, '') ?? '';
  // 与 core 附件落盘的文件名白名单对齐（字母 / 数字 / . _ -），避免上传后
  // 服务端再改写显示名。
  const cleaned = firstLine
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[-_.]+|[-_.]+$/g, '');
  const summary = Array.from(cleaned).slice(0, 24).join('');
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  return `${summary.length > 0 ? summary : 'pasted'}-${stamp}.md`;
}

/**
 * 把粘贴文本规范换行后包装成 `.md` 附件文件；内容为空白时返回 null（不生成
 * 空附件，调用方回退到正常粘贴）。
 */
export function createPastedMarkdownFile(text: string, now: Date = new Date()): File | null {
  const content = normalizePastedPlainText(text);
  if (content.trim().length === 0) return null;
  return new File([content], buildPastedMarkdownFileName(content, now), {
    type: PASTED_MARKDOWN_MIME,
  });
}

/** 最小粘贴目标接口：真实 EditorView 与测试里的最小替身都满足。 */
export interface PlainTextPasteTarget {
  readonly state: EditorState;
  dispatch(tr: Transaction): void;
}

/**
 * 回退路径：无法附件化（会话上下文缺失 / 超出附件体积上限）时，把纯文本作为
 * 单个文本节点插入，避免退回逐行拆段造成大量节点与后续击键卡顿。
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
