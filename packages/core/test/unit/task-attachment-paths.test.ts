import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AppError, type Attachment } from '@kepcup/shared';
import type { RunIdentity, ToolDefinition } from '../../src/agent/types.js';
import type { AttachmentsService } from '../../src/domain/attachments.js';
import type { ToolGateway } from '../../src/gateway/index.js';
import {
  buildPeerTaskTools,
  buildTaskTools,
  type InjectTaskInput,
  type SendToTaskInput,
  type TaskToolFacade,
} from '../../src/tools/task-tools.js';

/**
 * `inject_task` / `send_to_task` 的 attachment_paths 语义：上限 8 个、
 * 上传失败 / 权限拒绝时回收已上传附件、30MB 限制错误透传、至少一项非空。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-task-attachment-paths-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeFile(name: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, 'x');
  return file;
}

const turnIdentity: RunIdentity = {
  runId: 'run_turn_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'turn',
};
const taskIdentity: RunIdentity = {
  runId: 'run_task_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'task',
};

function ctxFor(identity: RunIdentity): never {
  return {
    identity,
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
  } as never;
}

function makeGateway(): ToolGateway {
  return {
    checkPath: async (_identity: RunIdentity, filePath: string) =>
      filePath.includes('forbidden')
        ? { kind: 'forbidden', resolvedPath: filePath, reason: '越界' }
        : { kind: 'allowed', resolvedPath: filePath },
    ensurePathAccess: async (_identity: RunIdentity, filePath: string) => filePath,
  } as unknown as ToolGateway;
}

function makeAttachments(options: { failOn?: string; oversized?: boolean } = {}) {
  const uploads: string[] = [];
  const detached: string[] = [];
  const service = {
    upload: async (input: {
      fileName: string;
      conversationId: string;
      mime: string;
      bytes: Buffer;
    }) => {
      if (options.oversized === true) {
        throw new AppError('INVALID_INPUT', 'Attachment exceeds the size limit');
      }
      if (options.failOn !== undefined && input.fileName.includes(options.failOn)) {
        throw new Error('disk full');
      }
      uploads.push(input.fileName);
      return {
        id: `att_${uploads.length}`,
        conversationId: input.conversationId,
        messageId: null,
        fileName: input.fileName,
        mime: input.mime,
        size: input.bytes.length,
        sha256: '00',
        relPath: input.fileName,
        createdAt: 1,
      } satisfies Attachment;
    },
    absolutePath: (attachment: Attachment) => `/store/${attachment.id}_${attachment.fileName}`,
    detach: async (id: string) => {
      detached.push(id);
    },
  } as unknown as AttachmentsService;
  return { service, uploads, detached };
}

function makeTasks() {
  let injected: InjectTaskInput | null = null;
  let sent: SendToTaskInput | null = null;
  const tasks = {
    inject: async (_identity: RunIdentity, input: InjectTaskInput) => {
      injected = input;
      return { delivery: 'delivered' as const };
    },
    send: async (_identity: RunIdentity, input: SendToTaskInput) => {
      sent = input;
      return { delivery: 'delivered' as const };
    },
    wait: async () => ({ status: 'still_running' as const }),
  } as unknown as TaskToolFacade;
  return {
    tasks,
    injected: () => injected,
    sent: () => sent,
  };
}

function toolOf(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((tool) => tool.name === name);
  if (found === undefined) throw new Error(`tool ${name} missing`);
  return found;
}

describe('inject_task attachment_paths', () => {
  it('最多 8 个路径（去重后）；超限直接拒绝且不上传', async () => {
    const { service, uploads } = makeAttachments();
    const { tasks } = makeTasks();
    const tool = toolOf(
      buildTaskTools({
        identity: turnIdentity,
        tasks,
        gateway: makeGateway(),
        attachments: service,
      }),
      'inject_task',
    );
    const files = Array.from({ length: 9 }, (_, index) => makeFile(`many-${index}.png`));
    const result = await tool.execute(
      { task_id: 't1', text: '很多图', attachment_paths: files },
      ctxFor(turnIdentity),
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('INVALID_INPUT');
    expect(result.content).toContain('最多 8 个');
    expect(uploads).toEqual([]);
  });

  it('上传超过 30MB 文件的错误透传为 INVALID_INPUT', async () => {
    const { service } = makeAttachments({ oversized: true });
    const { tasks } = makeTasks();
    const tool = toolOf(
      buildTaskTools({
        identity: turnIdentity,
        tasks,
        gateway: makeGateway(),
        attachments: service,
      }),
      'inject_task',
    );
    const file = makeFile('huge.png');
    const result = await tool.execute(
      { task_id: 't1', text: '大文件', attachment_paths: [file] },
      ctxFor(turnIdentity),
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('INVALID_INPUT');
    expect(result.content).toContain('读取附件失败');
    expect(result.content).toContain('exceeds the size limit');
  });

  it('中途失败（第二个路径越界）回收已上传的第一个附件，不留下孤儿', async () => {
    const { service, uploads, detached } = makeAttachments();
    const { tasks } = makeTasks();
    const tool = toolOf(
      buildTaskTools({
        identity: turnIdentity,
        tasks,
        gateway: makeGateway(),
        attachments: service,
      }),
      'inject_task',
    );
    const okFile = makeFile('first.png');
    const forbiddenFile = makeFile('forbidden-second.png');
    const result = await tool.execute(
      { task_id: 't1', text: '混合', attachment_paths: [okFile, forbiddenFile] },
      ctxFor(turnIdentity),
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('PATH_OUT_OF_SCOPE');
    expect(uploads).toEqual(['first.png']);
    expect(detached).toEqual(['att_1']);
  });

  it('text / source_message_ids / attachment_paths 至少一项非空', async () => {
    const { service } = makeAttachments();
    const { tasks } = makeTasks();
    const tool = toolOf(
      buildTaskTools({
        identity: turnIdentity,
        tasks,
        gateway: makeGateway(),
        attachments: service,
      }),
      'inject_task',
    );
    const result = await tool.execute({ task_id: 't1', text: '  ' }, ctxFor(turnIdentity));
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('INVALID_INPUT');
    expect(result.content).toContain('至少填写一项');
  });

  it('text 在 schema 中可省略：只带 attachment_paths 也能通过校验并注入', async () => {
    const { service } = makeAttachments();
    const harness = makeTasks();
    const tool = toolOf(
      buildTaskTools({
        identity: turnIdentity,
        tasks: harness.tasks,
        gateway: makeGateway(),
        attachments: service,
      }),
      'inject_task',
    );
    const schema = tool.parameters as unknown as {
      required?: string[];
      properties?: Record<string, unknown>;
    };
    expect(schema.properties?.text).toBeDefined();
    expect(schema.required ?? []).not.toContain('text');
    const file = makeFile('no-text.png');
    const result = await tool.execute(
      { task_id: 't1', attachment_paths: [file] },
      ctxFor(turnIdentity),
    );
    expect(result.ok).toBe(true);
    expect(harness.injected()?.text).toBe('');
    expect(harness.injected()?.attachmentIds).toEqual(['att_1']);
  });

  it('checkPath 抛出非 APPROVAL_DENIED 异常时回收已上传的附件', async () => {
    const { service, uploads, detached } = makeAttachments();
    const { tasks } = makeTasks();
    const base = makeGateway();
    const gateway = {
      ...base,
      checkPath: async (identity: RunIdentity, filePath: string) => {
        if (filePath.includes('boom')) throw new Error('gateway exploded');
        return base.checkPath(identity, filePath, 'read');
      },
    } as unknown as ToolGateway;
    const tool = toolOf(
      buildTaskTools({ identity: turnIdentity, tasks, gateway, attachments: service }),
      'inject_task',
    );
    const okFile = makeFile('before-err.png');
    const boomFile = makeFile('boom-second.png');
    const result = await tool.execute(
      { task_id: 't1', text: 'x', attachment_paths: [okFile, boomFile] },
      ctxFor(turnIdentity),
    );
    expect(result.ok).toBe(false);
    expect(result.content).toContain('gateway exploded');
    expect(uploads).toEqual(['before-err.png']);
    expect(detached).toEqual(['att_1']);
  });

  it('上传成功后附件 id 交给 TaskHost.inject', async () => {
    const { service } = makeAttachments();
    const harness = makeTasks();
    const tool = toolOf(
      buildTaskTools({
        identity: turnIdentity,
        tasks: harness.tasks,
        gateway: makeGateway(),
        attachments: service,
      }),
      'inject_task',
    );
    const file = makeFile('one.png');
    const result = await tool.execute(
      { task_id: 't1', text: '一图', attachment_paths: [file] },
      ctxFor(turnIdentity),
    );
    expect(result.ok).toBe(true);
    expect(harness.injected()?.attachmentIds).toEqual(['att_1']);
  });
});

describe('send_to_task attachment_paths', () => {
  it('附件路径上传为 attachmentIds 并交给 TaskHost.send', async () => {
    const { service } = makeAttachments();
    const harness = makeTasks();
    const tool = toolOf(
      buildPeerTaskTools({
        identity: taskIdentity,
        tasks: harness.tasks,
        gateway: makeGateway(),
        attachments: service,
      }),
      'send_to_task',
    );
    const file = makeFile('peer.png');
    const result = await tool.execute(
      { task_id: 't_peer', text: '看图', attachment_paths: [file] },
      ctxFor(taskIdentity),
    );
    expect(result.ok).toBe(true);
    expect(harness.sent()?.attachmentIds).toEqual(['att_1']);
  });

  it('无 gateway/attachments 的精简装配下带路径会明确报错', async () => {
    const harness = makeTasks();
    const tool = toolOf(
      buildPeerTaskTools({ identity: taskIdentity, tasks: harness.tasks }),
      'send_to_task',
    );
    const file = makeFile('peer2.png');
    const result = await tool.execute(
      { task_id: 't_peer', text: '看图', attachment_paths: [file] },
      ctxFor(taskIdentity),
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('INVALID_INPUT');
    expect(result.content).toContain('attachment_paths');
  });
});
