/**
 * 共享草稿（D120）服务端上限的客户端前置检查（纯函数，便于单测）。
 *
 * 服务端 `collab.draft.update` 会按 `COLLAB_DRAFT_MAX_BYTES`（256KB）/
 * `COLLAB_DRAFT_MAX_NODES`（2 万节点）/ `COLLAB_DRAFT_MAX_DEPTH` 校验草稿，
 * 超限直接拒绝。大文本粘贴（几十万字符）必然超限：如果客户端照常推送，
 * 每次都要 `$state.snapshot` 深拷贝整份文档、序列化并 postMessage 过端口，
 * 主线程同步冻结；随后服务端拒绝还会把共享草稿推进 offline。
 *
 * 这里用不序列化、可提前结束的遍历给出**下界**判断：只有能确定超限时才返回
 * true（大文本 / 节点数 / 深度），不会误伤正常大小的草稿。
 */

import {
  COLLAB_DRAFT_MAX_BYTES,
  COLLAB_DRAFT_MAX_DEPTH,
  COLLAB_DRAFT_MAX_NODES,
  COLLAB_DRAFT_MENTION_MAX_CHARS,
  COLLAB_DRAFT_REPLY_ID_MAX_CHARS,
} from '@kepcup/shared';

export interface CollabDraftPayloadLike {
  readonly doc: unknown;
  readonly mentions?: readonly string[];
  readonly replyTo?: string | null;
  readonly attachments?: readonly unknown[];
}

const COLLAB_DRAFT_MAX_ATTACHMENTS = 50;
const COLLAB_DRAFT_MAX_MENTIONS = 200;

/**
 * 草稿是否确定超出共享草稿服务端上限。仅在能确定超限时返回 true：
 * - 节点数 / 嵌套深度超限（与服务端同一口径）；
 * - 文档内字符串总长 + 结构开销的下界已超过 256KB（UTF-8 字节数 ≥ JS 字符数）。
 */
export function exceedsCollabDraftLimits(payload: CollabDraftPayloadLike): boolean {
  const mentions = payload.mentions ?? [];
  if (mentions.length > COLLAB_DRAFT_MAX_MENTIONS) return true;
  let bytes = 0;
  for (const mention of mentions) {
    if (mention.length > COLLAB_DRAFT_MENTION_MAX_CHARS) return true;
    bytes += mention.length;
  }
  const replyTo = payload.replyTo ?? null;
  if (replyTo !== null) {
    if (replyTo.length > COLLAB_DRAFT_REPLY_ID_MAX_CHARS) return true;
    bytes += replyTo.length;
  }
  const attachments = payload.attachments ?? [];
  if (attachments.length > COLLAB_DRAFT_MAX_ATTACHMENTS) return true;
  if (bytes > COLLAB_DRAFT_MAX_BYTES) return true;

  const stack: Array<{ node: unknown; depth: number }> = [{ node: payload.doc, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const { node, depth } = entry;
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'string') {
        bytes += node.length;
        if (bytes > COLLAB_DRAFT_MAX_BYTES) return true;
      }
      continue;
    }
    if (depth > COLLAB_DRAFT_MAX_DEPTH) return true;
    nodes += 1;
    if (nodes > COLLAB_DRAFT_MAX_NODES) return true;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item !== null && typeof item === 'object') {
          stack.push({ node: item, depth: depth + 1 });
        } else if (typeof item === 'string') {
          bytes += item.length;
          if (bytes > COLLAB_DRAFT_MAX_BYTES) return true;
        }
      }
    } else {
      for (const [key, value] of Object.entries(node)) {
        bytes += key.length + 3;
        if (bytes > COLLAB_DRAFT_MAX_BYTES) return true;
        if (value !== null && typeof value === 'object') {
          stack.push({ node: value, depth: depth + 1 });
        } else if (typeof value === 'string') {
          bytes += value.length;
          if (bytes > COLLAB_DRAFT_MAX_BYTES) return true;
        }
      }
    }
  }
  return false;
}
