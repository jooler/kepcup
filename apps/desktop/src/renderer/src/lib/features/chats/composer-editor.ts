/**
 * Composer 的 TipTap 编辑器辅助：编辑器扩展集（markdown 序列化规格补齐）
 * 与无 DOM 的纯函数（提及 token 收集/合并、文档 → markdown）。
 *
 * 发送时的 markdown 由 `composerDocToMarkdown` 生成，不用 `ed.getMarkdown()`：
 * TipTap 的 MarkdownManager 会把文本节点里 markdown 有特殊含义的字符做反斜杠
 * 转义（`\`、反引号、`*`、`_`、`[`、`]`、`~`）并把 `< > &` 编码成 HTML 实体，
 * 用户输入的 `a_b`、网址路径里的 `_`、查询串的 `&` 都会在存储/渲染链路里变形
 * （网址里 `\_` 被 `new URL()` 当作路径分隔符变成 `/_`，链接直接打不开）。
 * 这里只按编辑器结构输出 markdown（段落 / 列表 / 硬换行 / 提及）：裸 URL
 * 片段逐字输出（不转义），其余文本恢复与旧链路等价的转义（见
 * `escapeMarkdownText`），保持用户消息「行内 markdown 按字面显示」的既有语义。
 */

import type { JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { BulletList, ListItem, OrderedList } from '@tiptap/extension-list';
import Mention from '@tiptap/extension-mention';
import { parseLocalPathMentionToken } from '@kepcup/shared';
import type { MentionTarget } from './composer-text';
import { resolveMentionTokens } from './composer-text';

/**
 * 编辑器扩展里的基础节点集。mention 节点补 renderMarkdown（序列化成
 * `@名字` 纯文本，AI 收到的就是可读的提及），hardBreak 补换行序列化
 * （Shift+Enter 的软换行不丢）。序列化行为由 composer-editor.test.ts
 * 用 MarkdownManager 直接验证（无需编辑器实例）。
 */
export const composerNodes = [
  Document,
  Paragraph,
  Text,
  HardBreak.extend({
    renderMarkdown() {
      return '\n';
    },
  }),
  BulletList,
  OrderedList,
  ListItem,
];

/**
 * mention 节点（component 侧再 .configure 挂 suggestion 弹层）。本地文件/文件夹
 * 提及序列化成 `@绝对路径`（正文里必须带路径，Bot 才拿得到地址）；Bot/项目组
 * 仍序列化成 `@名字`。
 */
export const composerMention = Mention.extend({
  renderMarkdown(node: JSONContent) {
    const local = parseLocalPathMentionToken(String(node.attrs?.id ?? ''));
    if (local !== null) return `@${local.path}`;
    const label = node.attrs?.label ?? node.attrs?.id ?? '';
    return `@${label}`;
  },
});

/** 遍历编辑器文档 JSON，按出现顺序收集 mention 节点的结构化 token。 */
export function collectMentionTokens(doc: JSONContent): string[] {
  const tokens: string[] = [];
  const walk = (node: JSONContent | undefined): void => {
    if (!node) return;
    if (node.type === 'mention') {
      const token = node.attrs?.id;
      if (typeof token === 'string' && token.length > 0 && !tokens.includes(token)) {
        tokens.push(token);
      }
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return tokens;
}

/**
 * 发送时的提及 token：文档里的 mention 节点 ∪ 正文里手打的全名。重载的
 * 草稿/手动输入都是纯 markdown 文本（mention 节点不往返），正则解析兜底。
 */
/**
 * 文本节点里的裸 URL 片段：逐字输出、不做转义。URL 里的 `_` `*` `~` `&` 等
 * 合法字符被转义或实体编码后会改变地址（`\_` 经 `new URL()` 变成 `/_`）。
 * 字符集按 RFC 3986 的 URL 字符取，遇到中文标点 / 空格即结束。
 */
const URL_SPAN = /\b(?:https?:\/\/|www\.)[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;

/**
 * 与旧 `MarkdownManager`（`encodeHtmlEntities` + `escapeMarkdownSyntax`）同款
 * 转义：`& < >` 编码成实体，`\`、反引号、`*`、`_`、`[`、`]`、`~` 前加反斜杠。
 * 用户消息里 `2*3*4`、`**粗体**`、`` `x` ``、`~~x~~`、`[文字](url)` 因此仍按
 * 字面显示，`<path>` 这类尖括号文本也不会被当成 HTML 标签。
 */
function escapeMarkdownText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_[\]~])/g, '\\$1');
}

/** 文本节点 → markdown：URL 片段原样输出，其余片段按旧链路转义。 */
function textMarkdown(text: string): string {
  if (text.length === 0) return text;
  let out = '';
  let last = 0;
  URL_SPAN.lastIndex = 0;
  for (let match = URL_SPAN.exec(text); match !== null; match = URL_SPAN.exec(text)) {
    out += escapeMarkdownText(text.slice(last, match.index));
    out += match[0];
    last = match.index + match[0].length;
  }
  return out + escapeMarkdownText(text.slice(last));
}

function inlineMarkdown(nodes: readonly JSONContent[] | undefined): string {
  let out = '';
  for (const node of nodes ?? []) {
    if (node.type === 'text') {
      out += textMarkdown(node.text ?? '');
    } else if (node.type === 'hardBreak') {
      out += '\n';
    } else if (node.type === 'mention') {
      const local = parseLocalPathMentionToken(String(node.attrs?.id ?? ''));
      if (local !== null) {
        out += `@${local.path}`;
      } else {
        out += `@${node.attrs?.label ?? node.attrs?.id ?? ''}`;
      }
    } else if (node.content !== undefined) {
      // 未知行内节点：递归取其文本，不丢内容。
      out += inlineMarkdown(node.content);
    }
  }
  return out;
}

function listMarkdown(node: JSONContent): string {
  const ordered = node.type === 'orderedList';
  let index = ordered ? Number(node.attrs?.start ?? 1) : 1;
  if (!Number.isFinite(index)) index = 1;
  const items: string[] = [];
  for (const item of node.content ?? []) {
    const marker = ordered ? `${index}. ` : '- ';
    items.push(listItemMarkdown(item, marker));
    index += 1;
  }
  return items.join('\n');
}

function listItemMarkdown(item: JSONContent, marker: string): string {
  const indent = ' '.repeat(marker.length);
  let out = '';
  let first = true;
  for (const block of item.content ?? []) {
    if (block.type === 'bulletList' || block.type === 'orderedList') {
      const nested = listMarkdown(block)
        .split('\n')
        .map((line) => `${indent}${line}`)
        .join('\n');
      out += `\n${nested}`;
    } else {
      const content =
        block.type === 'paragraph' ? inlineMarkdown(block.content) : blockMarkdown(block);
      if (first) {
        out += `${marker}${content}`;
      } else {
        out += `\n\n${indent}${content}`;
      }
    }
    first = false;
  }
  return first ? marker.trimEnd() : out;
}

function blockMarkdown(node: JSONContent): string {
  if (node.type === 'paragraph') return inlineMarkdown(node.content);
  if (node.type === 'bulletList' || node.type === 'orderedList') return listMarkdown(node);
  if (node.type === 'listItem') return listItemMarkdown(node, '- ');
  if (node.content !== undefined) {
    const blocks = node.content.map(blockMarkdown).filter((block) => block.length > 0);
    if (blocks.length > 0) return blocks.join('\n\n');
  }
  return inlineMarkdown(node.content);
}

/**
 * Composer 文档（编辑器 JSON）→ 发送用 markdown：结构与 `ed.getMarkdown()`
 * 一致（段落空行分隔、列表 `- ` / `N. ` 及嵌套缩进、硬换行 `\n`、提及
 * `@名字` / `@本地路径`），文本节点除裸 URL 片段外沿用旧链路的转义（见
 * `escapeMarkdownText`）。已知与旧输出不同的边角：连续两个空段落不插 `&nbsp;`、
 * 有序列表 `start = 0` 输出 `0.`（旧库按 1 起编）。
 */
export function composerDocToMarkdown(doc: JSONContent | undefined): string {
  return (doc?.content ?? [])
    .map((node) => (node.type === 'paragraph' ? inlineMarkdown(node.content) : blockMarkdown(node)))
    .join('\n\n');
}

/**
 * 发送时的提及 token：文档里的 mention 节点 ∪ 正文里手打的全名。重载的
 * 草稿/手动输入都是纯 markdown 文本（mention 节点不往返），正则解析兜底。
 */
export function mergeMentionTokens(
  doc: JSONContent,
  markdown: string,
  targets: MentionTarget[],
): string[] {
  return [...new Set([...collectMentionTokens(doc), ...resolveMentionTokens(markdown, targets)])];
}
