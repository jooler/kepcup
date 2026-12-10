import { describe, expect, it } from 'vitest';
import type { Attachment, Message, MessageArtifact } from '@kepcup/shared';
import {
  collectTaskArtifactCoverage,
  coveredTaskAttachment,
  isMediaAttachment,
  isTaskAttachmentOnlyMessage,
  taskProgressIdOf,
  visibleTaskAttachments,
} from './task-attachments';

function attachment(fileName: string, mime = 'application/pdf', id = fileName): Attachment {
  return { id, fileName, mime, size: 10 } as Attachment;
}

function artifact(name: string, sourceTaskId?: string): MessageArtifact {
  return {
    path: `/workspace/${name}`,
    name,
    change: 'created',
    ...(sourceTaskId !== undefined ? { sourceTaskId } : {}),
  };
}

function message(input: {
  id: string;
  seq: number;
  taskId?: string;
  text?: string;
  attachments?: Attachment[];
  artifacts?: MessageArtifact[];
  senderType?: 'bot' | 'user';
  status?: 'sent' | 'recalled';
}): Message {
  const taskId = input.taskId ?? null;
  return {
    id: input.id,
    conversationId: 'conv_1',
    seq: input.seq,
    senderType: input.senderType ?? 'bot',
    senderBotId: 'bot_1',
    kind: 'text',
    status: input.status ?? 'sent',
    taskId,
    createdAt: input.seq,
    content: {
      text: input.text ?? '',
      ...(taskId !== null ? { origin: 'task', taskId } : {}),
      ...(input.artifacts !== undefined ? { artifacts: input.artifacts } : {}),
    },
    attachments: input.attachments ?? [],
  } as unknown as Message;
}

describe('task progress attachments vs file cards', () => {
  it('recognizes task progress messages and media attachments', () => {
    expect(taskProgressIdOf(message({ id: 'm1', seq: 1, taskId: 'task_1' }))).toBe('task_1');
    expect(taskProgressIdOf(message({ id: 'm2', seq: 2 }))).toBeNull();
    expect(isMediaAttachment({ mime: 'image/png' })).toBe(true);
    expect(isMediaAttachment({ mime: 'video/mp4' })).toBe(true);
    expect(isMediaAttachment({ mime: 'audio/mpeg' })).toBe(true);
    expect(isMediaAttachment({ mime: 'application/pdf' })).toBe(false);
  });

  it('hides only attachments covered by the same task card in a later visible message', () => {
    const progress = message({
      id: 'm1',
      seq: 10,
      taskId: 'task_1',
      attachments: [attachment('report.pdf'), attachment('cover.png', 'image/png')],
    });
    const answer = message({ id: 'm2', seq: 20, artifacts: [artifact('report.pdf', 'task_1')] });
    const coverage = collectTaskArtifactCoverage([progress, answer]).get('task_1');

    expect(visibleTaskAttachments(progress, coverage).map((a) => a.fileName)).toEqual([
      'cover.png',
    ]);
    expect(coveredTaskAttachment(progress.attachments[0]!, progress.seq, coverage)).toBe(true);
    expect(isTaskAttachmentOnlyMessage(progress, coverage)).toBe(false); // media keeps the row
  });

  it('does not hide when the same name comes from another task or an older round', () => {
    const progress = message({
      id: 'm1',
      seq: 10,
      taskId: 'task_1',
      attachments: [attachment('report.pdf')],
    });
    const otherTask = message({ id: 'm2', seq: 20, artifacts: [artifact('report.pdf', 'task_2')] });
    const oldRound = message({ id: 'm3', seq: 30, artifacts: [artifact('report.pdf')] });
    const coverage = collectTaskArtifactCoverage([progress, otherTask, oldRound]).get('task_1');
    expect(coverage).toBeUndefined();
    expect(visibleTaskAttachments(progress, coverage)).toEqual(progress.attachments);
    expect(isTaskAttachmentOnlyMessage(progress, coverage)).toBe(false);
  });

  it('does not hide with an earlier card, a hidden answer, or legacy artifacts without provenance', () => {
    const progress = message({
      id: 'm1',
      seq: 10,
      taskId: 'task_1',
      attachments: [attachment('report.pdf')],
    });
    const earlier = message({ id: 'm0', seq: 1, artifacts: [artifact('report.pdf', 'task_1')] });
    expect(collectTaskArtifactCoverage([earlier, progress]).get('task_1')?.seq).toBe(1);

    const hidden = message({ id: 'm2', seq: 20, artifacts: [artifact('report.pdf', 'task_1')] });
    const visibleOnly = collectTaskArtifactCoverage([progress, hidden], (m) => m.id !== 'm2');
    expect(visibleOnly.get('task_1')).toBeUndefined();

    const legacy = message({ id: 'm3', seq: 30, artifacts: [artifact('report.pdf')] });
    expect(collectTaskArtifactCoverage([progress, legacy]).get('task_1')).toBeUndefined();
  });

  it('hides an attachment-only progress message once every file chip is covered', () => {
    const progress = message({
      id: 'm1',
      seq: 10,
      taskId: 'task_1',
      attachments: [attachment('report.pdf'), attachment('data.csv', 'text/csv')],
    });
    const answer = message({
      id: 'm2',
      seq: 20,
      artifacts: [artifact('report.pdf', 'task_1'), artifact('data.csv', 'task_1')],
    });
    const coverage = collectTaskArtifactCoverage([progress, answer]).get('task_1');
    expect(isTaskAttachmentOnlyMessage(progress, coverage)).toBe(true);

    const withText = message({
      id: 'm3',
      seq: 11,
      taskId: 'task_1',
      text: '写好了',
      attachments: [attachment('report.pdf')],
    });
    expect(isTaskAttachmentOnlyMessage(withText, coverage)).toBe(false);
  });

  it('normalizes sanitized attachment names (spaces become underscores on upload)', () => {
    const progress = message({
      id: 'm1',
      seq: 10,
      taskId: 'task_1',
      attachments: [attachment('我的_报告.docx')],
    });
    const answer = message({
      id: 'm2',
      seq: 20,
      artifacts: [artifact('我的 报告.docx', 'task_1')],
    });
    const coverage = collectTaskArtifactCoverage([progress, answer]).get('task_1');
    expect(coveredTaskAttachment(progress.attachments[0]!, progress.seq, coverage)).toBe(true);
  });
});
