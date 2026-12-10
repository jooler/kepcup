import type { Attachment, Message } from '@kepcup/shared';
import { artifactNameKey } from '../files/artifact-kind';

/**
 * 任务进度附件与文件卡的对应关系（D95，2026-12 审查修正）。
 *
 * 文件卡带 `sourceTaskId`（从任务终态条目合并到回答时打标），这里只把
 * **同一个任务**的产物视为此前进度消息附件的替代物。不能用会话里任意同名
 * 文件卡去隐藏附件：同名文件可能来自别的任务 / 更早的轮次，或文件卡本身
 * 已被用户隐藏；那样会把唯一可达的附件副本藏掉。
 *
 * 另外：
 * - 只有 `seq` 晚于进度消息的文件卡才算覆盖（防止历史文件卡误伤）；
 * - 内联媒体（图片 / 视频 / 音频）保留在进度消息里——它们是执行过程的一
 *   部分（缩略图 / 播放器），不是「附件列表」；文件清单里仍会有一份。
 */

export interface TaskArtifactCoverage {
  /** 该任务最新一张文件卡所在消息的 seq。 */
  seq: number;
  /** 归一化后的文件名集合。 */
  names: ReadonlySet<string>;
}

/** 任务进度消息（origin='task'）对应的任务 id；普通消息返回 null。 */
export function taskProgressIdOf(message: Message): string | null {
  if (message.senderType !== 'bot' || message.kind !== 'text') return null;
  if (!('origin' in message.content) || message.content.origin !== 'task') return null;
  if (message.taskId !== null) return message.taskId;
  return 'taskId' in message.content ? String(message.content.taskId) : null;
}

/** 图片 / 视频 / 音频：保留内联渲染，不按「文档附件」去重。 */
export function isMediaAttachment(attachment: Pick<Attachment, 'mime'>): boolean {
  return (
    attachment.mime.startsWith('image/') ||
    attachment.mime.startsWith('video/') ||
    attachment.mime.startsWith('audio/')
  );
}

/**
 * 每个任务 → 它最新文件卡的文件名集合。`isVisible` 由调用方给（隐藏 / 撤回
 * 的消息不参与覆盖，否则用户把回答藏了就再也看不到任务附件）。
 */
export function collectTaskArtifactCoverage(
  messages: readonly Message[],
  isVisible: (message: Message) => boolean = () => true,
): Map<string, TaskArtifactCoverage> {
  const coverage = new Map<string, TaskArtifactCoverage>();
  for (const message of messages) {
    if (!isVisible(message)) continue;
    if (!('artifacts' in message.content)) continue;
    for (const artifact of message.content.artifacts ?? []) {
      const taskId = artifact.sourceTaskId;
      if (taskId === undefined) continue;
      let entry = coverage.get(taskId);
      if (entry === undefined) {
        entry = { seq: message.seq, names: new Set() };
        coverage.set(taskId, entry);
      } else if (message.seq > entry.seq) {
        entry.seq = message.seq;
      }
      (entry.names as Set<string>).add(artifactNameKey(artifact.name));
    }
  }
  return coverage;
}

/** 该附件是否已被同一任务、更晚消息里的文件卡替代。 */
export function coveredTaskAttachment(
  attachment: Attachment,
  messageSeq: number,
  coverage: TaskArtifactCoverage | undefined,
): boolean {
  if (coverage === undefined || coverage.seq <= messageSeq) return false;
  return coverage.names.has(artifactNameKey(attachment.fileName));
}

/** 任务进度消息应渲染的附件：媒体全保留，文档附件只在未被覆盖时保留。 */
export function visibleTaskAttachments(
  message: Message,
  coverage: TaskArtifactCoverage | undefined,
): Attachment[] {
  if (taskProgressIdOf(message) === null) return message.attachments;
  return message.attachments.filter(
    (attachment) =>
      isMediaAttachment(attachment) ||
      !coveredTaskAttachment(attachment, message.seq, coverage),
  );
}

/**
 * 整条任务进度消息是否可以隐藏：只有附件、没有正文，且附件全是已被同任务
 * 文件卡覆盖的文档。内联媒体或尚未覆盖的附件都会让消息保留。
 */
export function isTaskAttachmentOnlyMessage(
  message: Message,
  coverage: TaskArtifactCoverage | undefined,
): boolean {
  if (taskProgressIdOf(message) === null) return false;
  if (message.attachments.length === 0) return false;
  if ('text' in message.content && message.content.text.trim().length > 0) return false;
  if (message.attachments.some(isMediaAttachment)) return false;
  return message.attachments.every((attachment) =>
    coveredTaskAttachment(attachment, message.seq, coverage),
  );
}
