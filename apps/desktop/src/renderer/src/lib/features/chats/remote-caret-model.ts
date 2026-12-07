import type { CollabPresenceEntry } from '@kepcup/shared';

export interface RemoteCaret {
  anchor: number;
  head: number;
  name: string;
  color: string;
}

/**
 * 远端光标匹配（D121）：只有 owner 上报的 selection 且 docVersion 与本地
 * 渲染的草稿版本一致时才显示；否则隐藏（光标位置对未来版本文档无意义）。
 * 纯函数，便于单测。
 */
export function remoteCaretFrom(
  entries: readonly CollabPresenceEntry[],
  ownerId: string,
  version: number,
): RemoteCaret | null {
  const entry = entries.find((candidate) => candidate.clientId === ownerId);
  const selection = entry?.selection ?? null;
  if (entry === undefined || selection === null || selection.docVersion !== version) return null;
  return {
    anchor: selection.anchor,
    head: selection.head,
    name: entry.clientName,
    color: entry.color,
  };
}

/**
 * 位置是否落在本文档的内联范围内（2026-12 IME 修复）。
 *
 * 编辑端的 selection 在 IME 组合 / 未推送修改期间可能指向「未来的文档」：
 * 读端版本虽然一致，位置却可能越过文末。此时不能 clamp 到 `doc.content.size`
 * ——那是最后一个块的边界，widget 会被渲染成新的一行，界面就会频繁换行跳动。
 * 越界一律隐藏，等编辑端同步版本后重发。
 */
export function remoteCaretInRange(caret: RemoteCaret, docSize: number): boolean {
  return caret.anchor >= 1 && caret.head >= 1 && caret.anchor < docSize && caret.head < docSize;
}

/**
 * 位置是否落在内联文本块里（而不是块边界）。文本 / IME 选择天然满足；块级
 * NodeSelection 之类的边界位置不满足——widget 画在块之间同样会另起一行。
 */
export interface ResolvableDoc {
  resolve(pos: number): { parent: { inlineContent: boolean } };
}

export function remoteCaretInline(doc: ResolvableDoc, pos: number): boolean {
  try {
    return doc.resolve(pos).parent.inlineContent;
  } catch {
    return false;
  }
}

/**
 * 编辑端何时可以上报 selection（2026-12 IME 修复的判定口径）。
 *
 * TipTap 先发 `selectionUpdate`、后发 `update`，所以调用方要把上报延后一个
 * 微任务，让同一事务的 `update` 先标出 pending；组合期 / pending 未清时位置
 * 属于尚未同步的文档，读端版本即使一致也会画到错误行。
 */
export function shouldReportRemoteSelection(input: {
  owner: boolean;
  composing: boolean;
  hasPendingChanges: boolean;
}): boolean {
  return input.owner && !input.composing && !input.hasPendingChanges;
}
