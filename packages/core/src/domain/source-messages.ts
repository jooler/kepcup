import {
  AppError,
  SOURCE_ATTACHMENT_COPY_MAX_BYTES,
  TASK_SOURCE_MESSAGES_MAX,
  type Attachment,
  type Message,
} from '@kepcup/shared';
import type { MessagesService } from './messages.js';

/**
 * 跨员工转述原始内容（`source_message_ids`）的公共实现：
 * - 源消息校验：必须属于调用方当前对话的共享行（非任务私有条目、未撤回），
 *   条数 ≤ `TASK_SOURCE_MESSAGES_MAX`，按 seq 排序；
 * - 原文块渲染：把每条源消息的完整原文原样附上（不截断、不改写），附件行与
 *   上下文里的 `renderAttachmentEntry` 同格式；
 * - 附件复制：读源附件字节 → 上传到目标对话得到新附件 id（不引用旧附件 id，
 *   旧对话的附件在目标对话不可读）；总大小上限
 *   `SOURCE_ATTACHMENT_COPY_MAX_BYTES`，单文件沿用 `AttachmentsService.upload`
 *   的 30MB 上限；中途失败回收已上传的副本。
 */

export interface SourceAttachmentStore {
  readBytes(attachment: Attachment): Buffer;
  upload(input: {
    conversationId: string;
    fileName: string;
    mime: string;
    bytes: Buffer;
  }): Promise<Attachment>;
  detach(id: string): Promise<void>;
}

export interface SourceMessageEntry {
  message: Message;
  /** 复制到目标对话的新附件（原文块里按这些新 id 列出）；纯文本转述时为空。 */
  attachments: Attachment[];
}

/** 原文块的固定引导行（relay 的去重判定也按它识别带原文块的消息）。 */
export const SOURCE_MESSAGE_BLOCK_HEADER = '（以下是被转述的原消息全文，宿主原样附上，未截断）：';

function messageText(message: Message): string {
  const content = message.content as { text?: unknown } | undefined;
  return typeof content?.text === 'string' ? content.text : '';
}

/** 与 `renderAttachmentEntry` 的基础格式同口径。 */
export function sourceAttachmentLine(attachment: Attachment): string {
  return `${attachment.id} ${attachment.fileName} [${attachment.mime}] ${Math.max(
    1,
    Math.round(attachment.size / 1024),
  )}KB`;
}

export async function resolveSourceMessages(
  messages: Pick<MessagesService, 'getById'>,
  conversationId: string,
  ids: readonly string[] | undefined,
): Promise<Message[]> {
  if (ids === undefined || ids.length === 0) return [];
  const trimmed = ids.map((id) => id.trim());
  if (trimmed.some((id) => id.length === 0)) {
    throw new AppError('INVALID_INPUT', 'source_message_ids 不能包含空白 id');
  }
  const unique = [...new Set(trimmed)];
  if (unique.length > TASK_SOURCE_MESSAGES_MAX) {
    throw new AppError('INVALID_INPUT', `source_message_ids 最多 ${TASK_SOURCE_MESSAGES_MAX} 条`);
  }
  const out: Message[] = [];
  for (const id of unique) {
    const message = await messages.getById(id);
    if (message === null || message.conversationId !== conversationId) {
      throw new AppError('INVALID_INPUT', `消息 ${id} 不属于本对话`);
    }
    if (message.ownerBotId !== null) {
      throw new AppError('INVALID_INPUT', `消息 ${id} 是任务的私有条目，不能作为原消息`);
    }
    if (message.status === 'recalled') {
      throw new AppError('INVALID_INPUT', `消息 ${id} 已撤回，不能作为原消息`);
    }
    out.push(message);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export function sourceMessagesHaveAttachments(messages: readonly Message[]): boolean {
  return messages.some((message) => message.attachments.length > 0);
}

export function allSourceAttachments(messages: readonly Message[]): Attachment[] {
  return messages.flatMap((message) => message.attachments);
}

/**
 * 原文块：每条消息一段，原文全文原样放在段首，随后是附件行（如果有）。
 * 没有源消息时返回空字符串（调用方直接拼接）。
 */
export function renderSourceMessagesBlock(entries: readonly SourceMessageEntry[]): string {
  if (entries.length === 0) return '';
  const blocks = entries.map((entry, index) => {
    const lines = [`[原消息 ${index + 1} | ${entry.message.id}]`, messageText(entry.message)];
    for (const attachment of entry.attachments) lines.push(sourceAttachmentLine(attachment));
    return lines.join('\n');
  });
  return `\n\n${SOURCE_MESSAGE_BLOCK_HEADER}\n${blocks.join('\n\n')}`;
}

export interface CopiedSourceAttachments {
  entries: SourceMessageEntry[];
  attachmentIds: string[];
}

export async function detachAttachmentsBestEffort(
  store: SourceAttachmentStore | undefined,
  ids: readonly string[],
): Promise<void> {
  if (store === undefined || ids.length === 0) return;
  for (const id of ids) {
    try {
      await store.detach(id);
    } catch {
      // 回收失败不影响主流程：未绑定附件会按 TTL 被孤儿回收清掉。
    }
  }
}

export async function copySourceAttachments(
  store: SourceAttachmentStore | undefined,
  input: { sourceMessages: readonly Message[]; targetConversationId: string },
): Promise<CopiedSourceAttachments> {
  const totalAttachments = input.sourceMessages.reduce(
    (sum, message) => sum + message.attachments.length,
    0,
  );
  if (totalAttachments === 0) {
    return {
      entries: input.sourceMessages.map((message) => ({ message, attachments: [] })),
      attachmentIds: [],
    };
  }
  // 元数据预检（明显超限直接拒绝，不读字节）；是否进入复制以「源消息挂没挂
  // 附件」为准，不按 size 合计为 0 短路——size 元数据可能缺失 / 陈旧，实际
  // 大小以读到的字节为准（见下方 copiedBytes 复核）。
  const totalBytes = input.sourceMessages.reduce(
    (sum, message) => sum + message.attachments.reduce((inner, a) => inner + a.size, 0),
    0,
  );
  if (totalBytes > SOURCE_ATTACHMENT_COPY_MAX_BYTES) {
    throw new AppError(
      'INVALID_INPUT',
      `源消息附件总大小超过上限（${Math.round(SOURCE_ATTACHMENT_COPY_MAX_BYTES / 1024 / 1024)}MB），请拆分后分批转述`,
    );
  }
  if (store === undefined) {
    throw new AppError('INVALID_INPUT', '当前环境不支持复制源消息附件');
  }
  const copiedIds: string[] = [];
  const entries: SourceMessageEntry[] = [];
  // 滚动累计实际上传的字节数：数据库里的 size 元数据可能陈旧 / 缺失，真实上限
  // 以读到的字节为准（超限时 catch 会回收已复制的附件）。
  let copiedBytes = 0;
  try {
    for (const message of input.sourceMessages) {
      const attachments: Attachment[] = [];
      for (const attachment of message.attachments) {
        let bytes: Buffer;
        try {
          bytes = store.readBytes(attachment);
        } catch (error) {
          throw new AppError(
            'INVALID_INPUT',
            `读取附件「${attachment.fileName}」失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        copiedBytes += bytes.length;
        if (copiedBytes > SOURCE_ATTACHMENT_COPY_MAX_BYTES) {
          throw new AppError(
            'INVALID_INPUT',
            `源消息附件总大小超过上限（${Math.round(SOURCE_ATTACHMENT_COPY_MAX_BYTES / 1024 / 1024)}MB），请拆分后分批转述`,
          );
        }
        const uploaded = await store.upload({
          conversationId: input.targetConversationId,
          fileName: attachment.fileName,
          mime: attachment.mime,
          bytes,
        });
        copiedIds.push(uploaded.id);
        attachments.push(uploaded);
      }
      entries.push({ message, attachments });
    }
  } catch (error) {
    await detachAttachmentsBestEffort(store, copiedIds);
    throw error;
  }
  return { entries, attachmentIds: copiedIds };
}
