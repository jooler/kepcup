import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import type { RunIdentity } from '../../src/agent/types.js';
import { FileReadState } from '../../src/tools/fs-state.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';

/**
 * D95：`send_message` 发出的附件也是本 run 产出的本地文件。任务里模型常用
 * 这个通道交付文档——只登记附件不登记文件卡时，任务结果被消费后回答下方
 * 的文件清单就漏掉这份文档。
 */

const identity: RunIdentity = {
  runId: 'run_task_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'task',
};

function deps(
  fsState: FileReadState,
  resolvedPath: string,
  options: {
    checkPath?: (
      identity: unknown,
      filePath: string,
      mode: string,
    ) => Promise<
      { kind: 'allowed'; resolvedPath: string } | { kind: 'forbidden'; reason: string }
    >;
    appendFails?: boolean;
  } = {},
): ResponseToolDeps {
  return {
    messages: {
      append: async () => {
        if (options.appendFails === true) throw new Error('database is closed');
        return { id: 'msg_1' } as Message;
      },
    },
    attachments: {
      upload: async () => ({ id: 'att_1', fileName: 'report.docx', mime: '', size: 1 }),
      absolutePath: (attachment: { id: string }) => `/store/${attachment.id}_report.docx`,
    },
    runs: {},
    secrets: { redact: (text: string) => text },
    renderOptions: {},
    gateway: {
      checkPath: options.checkPath ?? (async () => ({ kind: 'allowed', resolvedPath })),
    } as unknown as ResponseToolDeps['gateway'],
    workspacePath: path.dirname(resolvedPath),
    workdirPath: null,
    workdirs: {} as ResponseToolDeps['workdirs'],
    network: { mode: 'none', allowDomains: [] },
    fsState,
    onBotMessage: () => {},
    environment: {} as ResponseToolDeps['environment'],
  } as unknown as ResponseToolDeps;
}

async function sendMessageTool(
  depsValue: ResponseToolDeps,
): Promise<{ execute: (input: unknown, ctx: unknown) => Promise<{ ok: boolean }> }> {
  const tools = await buildResponseTools({ identity, deps: depsValue });
  const tool = tools.find((entry) => entry.name === 'send_message');
  if (tool === undefined) throw new Error('send_message missing');
  return tool as unknown as {
    execute: (input: unknown, ctx: unknown) => Promise<{ ok: boolean }>;
  };
}

describe('send_message 附件登记为文件卡（D95）', () => {
  it('附件上传成功后记录到 run 的文件变更（created）', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-send-artifact-'));
    const file = path.join(root, 'report.docx');
    writeFileSync(file, 'docx');
    const fsState = new FileReadState();
    const tool = await sendMessageTool(deps(fsState, file));

    const result = await tool.execute(
      { text: '文档发你了', attachment_paths: [file] },
      { signal: new AbortController().signal },
    );

    expect(result.ok).toBe(true);
    expect(fsState.artifactsOf(identity.runId)).toEqual([
      { path: file, durablePath: '/store/att_1_report.docx', change: 'created', size: 4 },
    ]);
    // 只记文件卡，不进写归因（附件不一定是本 run 写的）。
    expect(fsState.changesOf(identity.runId)).toEqual([]);
  });

  it('文件已由写工具记录为 modified：send_message 不覆盖首次变更类型', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-send-artifact-'));
    const file = path.join(root, 'report.docx');
    writeFileSync(file, 'docx');
    const fsState = new FileReadState();
    fsState.recordChange(identity.runId, { path: file, change: 'modified', size: 2 });
    const tool = await sendMessageTool(deps(fsState, file));

    await tool.execute(
      { text: '再发一次', attachment_paths: [file] },
      { signal: new AbortController().signal },
    );

    expect(fsState.artifactsOf(identity.runId)).toEqual([
      {
        path: file,
        durablePath: '/store/att_1_report.docx',
        change: 'modified',
        size: 2,
      },
    ]);
    expect(fsState.changesOf(identity.runId)).toEqual([
      { path: file, change: 'modified', size: 2 },
    ]);
  });

  it('后续附件失败时，前面已上传的文件不登记（消息没发出去）', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-send-artifact-'));
    const first = path.join(root, 'first.docx');
    const second = path.join(root, 'second.docx');
    writeFileSync(first, 'one');
    writeFileSync(second, 'two');
    const fsState = new FileReadState();
    const tool = await sendMessageTool(
      deps(fsState, first, {
        checkPath: async (_identity, filePath) =>
          filePath === second
            ? { kind: 'forbidden', reason: 'out of scope' }
            : { kind: 'allowed', resolvedPath: first },
      }),
    );

    const result = await tool.execute(
      { text: '发两个', attachment_paths: [first, second] },
      { signal: new AbortController().signal },
    );

    expect(result.ok).toBe(false);
    expect(fsState.artifactsOf(identity.runId)).toEqual([]);
  });

  it('消息落库失败时也不登记文件卡', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-send-artifact-'));
    const file = path.join(root, 'report.docx');
    writeFileSync(file, 'docx');
    const fsState = new FileReadState();
    const tool = await sendMessageTool(deps(fsState, file, { appendFails: true }));

    await expect(
      tool.execute(
        { text: '文档发你了', attachment_paths: [file] },
        { signal: new AbortController().signal },
      ),
    ).rejects.toThrow('database is closed');
    expect(fsState.artifactsOf(identity.runId)).toEqual([]);
  });
});
