import type { Attachment } from '@kepcup/shared';
import type { JSONContent } from '@tiptap/core';
import type { SourceId } from '$lib/rpc/connections.svelte';
import type { DisplayMessage } from '$lib/stores/message-visibility.svelte';
import type { ComposerReplyRef } from './composer-draft-persist';

/**
 * 数字员工对话的乐观发送：按下发送立即上屏的「待发消息」模型（docs/design/01-conversation.md
 * 「输入与发送」）。纯数据与纯函数放这里，响应式 store 与投递队列在
 * pending-sends.svelte.ts。
 *
 * 待发消息只活在渲染层（不落 core 库）：
 * - `sending`：后台投递中；界面按发送成功的样式渲染。
 * - `failed`：投递真的失败；消息留在列表里显示失败提示，可重试 / 撤回。
 * - 用户不重试直接再发新消息时，先前的 failed 待发消息随新消息一起提交
 *   （`precedingMessages`，按顺序落库进上下文）；撤回则直接从待发集合移除，
 *   从未落库，因此不会出现在上下文里。
 */

/** 待发消息携带的附件（乐观预览；上传在后台继续）。 */
export interface PendingSendAttachment {
  /** 上传 chip 的本地 key（一次上传唯一）。 */
  key: string;
  fileName: string;
  mime: string;
  size: number;
  /** 上传完成后 core 返回的附件 id；未完成 / 失败为 null。 */
  attachmentId: string | null;
  uploadState: 'uploading' | 'ready' | 'error';
  /** 图片等本地预览 objectURL（仅本机内存态）。 */
  previewUrl: string | null;
  /** previewUrl 是否由待发消息持有（成功/放弃时 revoke；撤回时转交输入框）。 */
  ownsPreviewUrl: boolean;
}

/** 撤回失败消息时回填输入框所需的内容（发送时的编辑器快照）。 */
export interface PendingSendRestore {
  doc: JSONContent;
  mentions: string[];
  reply: ComposerReplyRef | null;
}

export interface PendingSend {
  /** 渲染层待发条目 id（待发集合的主键）。 */
  localId: string;
  /** 客户端预生成的持久化消息 id（`msg_` + ULID），发送 RPC 用同一个 id 落库。 */
  messageId: string;
  source: SourceId;
  conversationId: string;
  text: string;
  mentions: string[];
  replyTo: string | null;
  voiceMode: boolean;
  client: { id: string; name: string } | null;
  attachments: PendingSendAttachment[];
  state: 'sending' | 'failed';
  errorCode: string | null;
  createdAt: number;
  /** 撤回时回填输入框（编辑器原生 JSON 快照 + 引用预览）。 */
  restore: PendingSendRestore;
}

/** 挂到 DisplayMessage 上的待发视图（渲染层用；不参与持久化）。 */
export interface PendingDelivery {
  localId: string;
  state: 'sending' | 'failed';
  errorCode: string | null;
  /** 附件 id → 本地预览 objectURL（MessageAttachments 优先用本地预览）。 */
  previewUrls: Record<string, string>;
}

/** 待发附件的渲染 id：已上传用真实 attachmentId，否则用合成 id（不触发 RPC）。 */
export function pendingAttachmentDisplayId(attachment: PendingSendAttachment): string {
  return attachment.attachmentId ?? `pending:${attachment.key}`;
}

/** 把一条待发消息转成消息列表可渲染的 DisplayMessage（带 `pending` 标记）。 */
export function pendingToDisplayMessage(pending: PendingSend): DisplayMessage {
  const previewUrls: Record<string, string> = {};
  const attachments: Attachment[] = pending.attachments.map((attachment) => {
    const id = pendingAttachmentDisplayId(attachment);
    if (attachment.previewUrl !== null) previewUrls[id] = attachment.previewUrl;
    return {
      id,
      conversationId: pending.conversationId,
      messageId: null,
      fileName: attachment.fileName,
      mime: attachment.mime,
      size: attachment.size,
      sha256: '',
      relPath: '',
      createdAt: pending.createdAt,
    };
  });
  return {
    id: pending.messageId,
    conversationId: pending.conversationId,
    // 待发消息排在列表末尾（合并时尾插），不参与任何按 seq 的已读 / 预览逻辑。
    seq: 0,
    senderType: 'user',
    senderBotId: null,
    kind: 'text',
    content: {
      text: pending.text,
      ...(pending.client !== null ? { client: pending.client } : {}),
      ...(pending.voiceMode ? { origin: 'voice' as const } : {}),
    },
    replyTo: pending.replyTo,
    mentions: pending.mentions,
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: pending.createdAt,
    attachments,
    ownerBotId: null,
    taskId: null,
    pending: {
      localId: pending.localId,
      state: pending.state,
      errorCode: pending.errorCode,
      previewUrls,
    },
  };
}

/** 待发消息是否还有可发送内容：摘掉失效附件后可能正文与附件皆空，这类条目
 * 不可重试，也不能再作为 `precedingMessages` 随新消息提交（服务端会以
 * INVALID_INPUT 拒绝整批）。 */
export function hasSendableContent(pending: Pick<PendingSend, 'text' | 'attachments'>): boolean {
  return pending.text.trim().length > 0 || pending.attachments.length > 0;
}

/** 待发失败的错误码：附件上传失败（重试时尝试重传，失败则留在失败态）。 */
export const ATTACHMENT_UPLOAD_FAILED_CODE = 'ATTACHMENT_UPLOAD_FAILED';

/** 投递被 INVALID_INPUT 拒绝后判因：附件已不存在（多为超过 7 天被回收）。 */
export const ATTACHMENT_MISSING_CODE = 'ATTACHMENT_MISSING';

/** 投递被 INVALID_INPUT 拒绝后判因：附件已被占用（多半是先前那次发送已受理、响应丢了）。 */
export const ATTACHMENT_ALREADY_SENT_CODE = 'ATTACHMENT_ALREADY_SENT';

/** 同会话更早的失败待发消息随新消息携带的上限（与 shared schema 的 .max(20) 对齐）。 */
export const MAX_PRECEDING_PENDING_MESSAGES = 20;

/** 更早的失败待发消息超过携带上限：留待用户先撤回或重试。 */
export const PENDING_PRECEDING_LIMIT_CODE = 'PENDING_PRECEDING_LIMIT';
