import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AppError, type Attachment } from '@kepcup/shared';
import type { RunIdentity } from '../agent/types.js';
import type { AttachmentsService } from '../domain/attachments.js';
import type { ToolGateway } from '../gateway/index.js';

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.zip': 'application/zip',
  // 生成类媒体产物的投递走这里的扩展名映射（generate_speech 的 mp3/wav/ogg
  // 与 generate_video 的 mp4，见 media-delivery → attachments.upload 的
  // guessMime）：缺了会让音频 / 视频附件带上 application/octet-stream，
  // 渲染层只能退回文件 chip，无法内联播放。
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

export function guessMime(fileName: string): string {
  return MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

export interface PendingAttachmentArtifact {
  path: string;
  durablePath?: string;
  size: number;
}

export type UploadAttachmentPathsOutcome =
  | { ok: true; uploaded: Attachment[]; artifacts: PendingAttachmentArtifact[] }
  | { ok: false; content: string; errorCode: string };

/**
 * Upload local files as conversation attachments (shared by `send_message` and
 * the task append tools). Keeps the existing access semantics: every path must
 * be readable by this run right now (`gateway.checkPath`); a grantable path in
 * a task asks the user once (`ensurePathAccess`), while a turn fails fast and
 * is told to dispatch a task. On any failure, earlier uploads are detached so
 * no unbound orphans are left behind.
 */
export async function uploadAttachmentPaths(input: {
  identity: RunIdentity;
  conversationId: string;
  gateway: Pick<ToolGateway, 'checkPath' | 'ensurePathAccess'>;
  attachments: Pick<AttachmentsService, 'upload' | 'absolutePath' | 'detach'>;
  filePaths: readonly string[];
  signal?: AbortSignal | undefined;
  approvalReason?: string | undefined;
}): Promise<UploadAttachmentPathsOutcome> {
  const { identity, gateway, attachments, conversationId } = input;
  const uploaded: Attachment[] = [];
  const artifacts: PendingAttachmentArtifact[] = [];
  const fail = async (
    content: string,
    errorCode: string,
  ): Promise<UploadAttachmentPathsOutcome> => {
    await detachUploadedAttachments(
      attachments,
      uploaded.map((attachment) => attachment.id),
    );
    return { ok: false, content, errorCode };
  };
  try {
    for (const filePath of input.filePaths) {
      // Only a path this run may read right now: a grantable one (outside the
      // workspace / workdir, sensitive locations) asks the user first
      // (审查 pre-existing HIGH). A turn still fails fast — only a task may
      // hold on an approval card.
      let decision = await gateway.checkPath(identity, filePath, 'read');
      if (decision.kind === 'forbidden') {
        return await fail(
          `附件不在可访问范围内：${filePath}（${decision.reason}）`,
          'PATH_OUT_OF_SCOPE',
        );
      }
      if (decision.kind !== 'allowed') {
        if (identity.loopType === 'turn') {
          return await fail(
            `附件不在授权范围内：${filePath}（${decision.reason}）。需要发送它请派任务（start_task），在任务里用 request_access 申请读取。`,
            'PATH_OUT_OF_SCOPE',
          );
        }
        try {
          await gateway.ensurePathAccess(
            identity,
            filePath,
            'read',
            input.approvalReason ?? '发送附件需要读取该路径',
            {
              ...(input.signal !== undefined ? { signal: input.signal } : {}),
            },
          );
          decision = await gateway.checkPath(identity, filePath, 'read');
        } catch (error) {
          if (error instanceof AppError && error.code === 'APPROVAL_DENIED') {
            const expired = (error.details as { expired?: boolean } | undefined)?.expired;
            return await fail(
              expired === true
                ? `等待用户授权超时，未发送附件：${filePath}。任务未被阻塞，请改用其他做法或稍后重试。`
                : `用户拒绝或取消了附件授权：${filePath}。请改用其他文件或询问用户。`,
              'APPROVAL_DENIED',
            );
          }
          throw error;
        }
        if (decision.kind !== 'allowed') {
          return await fail(
            `附件仍不在授权范围内：${filePath}（${decision.reason}）`,
            'PATH_OUT_OF_SCOPE',
          );
        }
      }
      try {
        const bytes = readFileSync(decision.resolvedPath);
        const attachment = await attachments.upload({
          conversationId,
          fileName: path.basename(filePath),
          mime: guessMime(filePath),
          bytes,
        });
        uploaded.push(attachment);
        // 先暂存，等消息落库成功再登记：后面任一附件失败 / append 失败时
        // 不能把没发出去的文件留在本轮文件清单里（含预览读取授权）。
        // durablePath：附件库里的持久副本，源文件被清理 / workdir 回退后
        // 预览仍能读到；源路径保留给「打开文件位置」。精简测试装配没有
        // absolutePath 时省略。
        const durablePath = attachments.absolutePath?.(attachment);
        artifacts.push({
          path: decision.resolvedPath,
          ...(durablePath !== undefined ? { durablePath } : {}),
          size: bytes.length,
        });
      } catch (error) {
        return await fail(
          `读取附件失败：${filePath}（${error instanceof Error ? error.message : String(error)}）`,
          'INVALID_INPUT',
        );
      }
    }
  } catch (error) {
    // checkPath / ensurePathAccess 等抛非 APPROVAL_DENIED 异常时同样回收已上传
    // 的附件，不只 fail() 的失败分支。
    await detachUploadedAttachments(
      attachments,
      uploaded.map((attachment) => attachment.id),
    );
    throw error;
  }
  return { ok: true, uploaded, artifacts };
}

export async function detachUploadedAttachments(
  attachments: Pick<AttachmentsService, 'detach'> | undefined,
  ids: readonly string[],
): Promise<void> {
  if (attachments === undefined) return;
  for (const id of ids) {
    try {
      await attachments.detach(id);
    } catch {
      // 未绑定附件会由孤儿回收兜底清理，回收失败不掩盖原始错误。
    }
  }
}
