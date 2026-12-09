import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';

import type { RunIdentity, ToolContext, ToolDefinition } from '../../src/agent/types.js';
import type { AttachmentsService } from '../../src/domain/attachments.js';
import type { AppendMessageInput, MessagesService } from '../../src/domain/messages.js';
import type { ToolGateway } from '../../src/gateway/index.js';
import { FileReadState } from '../../src/tools/fs-state.js';
import type { MediaToolFacade } from '../../src/tools/image-tools.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';

/**
 * D153 遗留（design 66「媒体 buildResponseTools → delivery.background 仅单测覆盖」）：
 * 装配层接线。这里用真实的 `buildResponseTools({ background })` 取 `generate_image`，
 * 而不是直接 `buildImageTools`——证明 background 标志确实沿
 * `buildResponseTools → generatedMediaDelivery → mediaDeliveryResult` 一路传到底，
 * 后台任务不投递、前台照常投递。
 */

const PNG_1X1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const PROMPT = '一只橘猫趴在窗台上';

const identity: RunIdentity = {
  runId: 'run_bg_media',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'task',
};

const ctx: ToolContext = {
  identity,
  signal: new AbortController().signal,
  terminate: () => {},
  progress: () => {},
};

interface LogEntry {
  fields: Record<string, unknown>;
  msg: string;
}

interface Harness {
  workspace: string;
  appends: AppendMessageInput[];
  uploads: Array<Parameters<AttachmentsService['upload']>[0]>;
  published: Message[];
  infos: LogEntry[];
  warnings: LogEntry[];
  imageTool: ToolDefinition<{ prompt: string; file_name?: string }>;
}

const root = mkdtempSync(path.join(tmpdir(), 'background-media-wiring-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * 最小依赖：真实的工具装配只要求形状，媒体网关 / 附件 / 消息 / 日志都是记录用
 * 的 fake。gateway 明确「允许写」：writeDenial 恒 null、路径检查恒 allowed、
 * 产物写门槛 no-op（`assertWritableArtifact` 不抛错），否则 generate_image 在
 * 落盘前就被只读 / 写域门槛拒掉，测不到 delivery。
 */
async function harness(background: boolean | undefined): Promise<Harness> {
  const workspace = mkdtempSync(path.join(root, 'ws-'));
  const appends: AppendMessageInput[] = [];
  const uploads: Array<Parameters<AttachmentsService['upload']>[0]> = [];
  const published: Message[] = [];
  const infos: LogEntry[] = [];
  const warnings: LogEntry[] = [];

  const gateway = {
    writeDenial: () => null,
    checkPath: (_identity: RunIdentity, target: string) => ({
      kind: 'allowed' as const,
      resolvedPath: path.resolve(target),
    }),
    assertWritableArtifact: async () => {},
    resolveArtifactTarget: async (_identity: RunIdentity, target: string) =>
      path.resolve(workspace, target),
    noteFileWritten: async () => {},
  } as unknown as ToolGateway;

  const attachments = {
    upload: async (input: Parameters<AttachmentsService['upload']>[0]) => {
      uploads.push(input);
      return {
        id: `att_${uploads.length}`,
        conversationId: input.conversationId,
        fileName: input.fileName,
        mime: input.mime,
        bytes: input.bytes,
      };
    },
    get: () => null,
    readBytes: () => Buffer.alloc(0),
    detach: async () => {},
  } as unknown as AttachmentsService;

  const messages = {
    append: async (input: AppendMessageInput) => {
      appends.push(input);
      return { id: `msg_${appends.length}` } as unknown as Message;
    },
  } as unknown as MessagesService;

  const media: MediaToolFacade = {
    generateImage: async () => ({ images: [{ b64: PNG_1X1_B64, mimeType: 'image/png' }] }),
    understandImage: async () => ({ text: '' }),
    synthesizeSpeech: async () => ({ audioBase64: '', mimeType: 'audio/mpeg' }),
    transcribeSpeech: async () => ({ text: '' }),
    generateVideo: async () => ({ provider: 'test', taskId: 'task_1' }),
    videoStatus: async () => ({ status: 'succeeded' }),
  };

  const logger = {
    warn: (fields: Record<string, unknown>, msg: string) => warnings.push({ fields, msg }),
    info: (fields: Record<string, unknown>, msg: string) => infos.push({ fields, msg }),
  };

  const deps = {
    messages,
    attachments,
    runs: {},
    secrets: { redact: (text: string) => text },
    renderOptions: {},
    gateway,
    workspacePath: workspace,
    workdirPath: null,
    workdirs: {},
    network: { mode: 'none', allowDomains: [] },
    fsState: new FileReadState(),
    onBotMessage: (message: Message) => {
      published.push(message);
    },
    logger,
    media,
    environment: {
      request: async () => {
        throw new Error('environment.request is not used in this test');
      },
      offeredItems: () => [],
    },
  } as unknown as ResponseToolDeps;

  const tools = await buildResponseTools({
    identity,
    deps,
    ...(background !== undefined ? { background } : {}),
  });
  const imageTool = tools.find((tool) => tool.name === 'generate_image') as
    ToolDefinition<{ prompt: string; file_name?: string }> | undefined;
  if (imageTool === undefined) throw new Error('generate_image is not registered');
  return { workspace, appends, uploads, published, infos, warnings, imageTool };
}

describe('D153 buildResponseTools → generated media delivery 接线', () => {
  it('后台任务：generate_image 落盘但不投递，结果交回保存路径，日志只有结构化抑制事件', async () => {
    const h = await harness(true);
    const result = await h.imageTool.execute({ prompt: PROMPT, file_name: 'bg' }, ctx);

    const saved = path.join(h.workspace, '.generated', 'bg.png');
    expect(result.ok).toBe(true);
    // 产物确实写盘（后台只是不投递，不是不生成）。
    expect(existsSync(saved)).toBe(true);
    expect(readFileSync(saved)).toEqual(Buffer.from(PNG_1X1_B64, 'base64'));
    // mediaDeliveryResult 的 suppressed 文案：报路径 + 交给结算后的后台轮。
    expect(result.content).toContain(saved);
    expect(result.content).toContain('后台任务不自动投递媒体');
    expect(result.content).toContain('由结算后的后台轮决定是否发送');
    expect(result.content).not.toContain('已作为消息附件显示');

    // 不落消息、不上传附件、不发布事件。
    expect(h.appends).toHaveLength(0);
    expect(h.uploads).toHaveLength(0);
    expect(h.published).toHaveLength(0);

    // 结构化日志：只有计数与 taskId，不带文件路径 / 提示词。
    const suppressed = h.infos.filter(
      (entry) => entry.fields.event === 'background_suppressed_media',
    );
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]?.fields).toEqual({
      event: 'background_suppressed_media',
      taskId: identity.runId,
      files: 1,
    });
    const serialized = JSON.stringify(suppressed[0]?.fields);
    expect(serialized).not.toContain(saved);
    expect(serialized).not.toContain('bg.png');
    expect(serialized).not.toContain(PROMPT);
    expect(h.warnings).toHaveLength(0);
  });

  it('前台对照：同一个工具照常投递（上传 + 落消息 + 发布事件），没有抑制日志', async () => {
    const h = await harness(false);
    const result = await h.imageTool.execute({ prompt: PROMPT, file_name: 'fg' }, ctx);

    const saved = path.join(h.workspace, '.generated', 'fg.png');
    expect(result.ok).toBe(true);
    expect(existsSync(saved)).toBe(true);
    expect(result.content).toContain('已作为消息附件显示在用户的对话界面中');
    // 全部送达时不回路径（避免模型向用户复述绝对路径）。
    expect(result.content).not.toContain(saved);

    expect(h.uploads).toHaveLength(1);
    expect(h.uploads[0]).toMatchObject({
      conversationId: 'conv_1',
      fileName: 'fg.png',
      mime: 'image/png',
    });
    expect(h.appends).toHaveLength(1);
    expect(h.appends[0]).toMatchObject({
      conversationId: 'conv_1',
      senderType: 'bot',
      senderBotId: 'bot_1',
      kind: 'text',
      text: '',
      runId: identity.runId,
      attachmentIds: ['att_1'],
    });
    expect(h.published).toHaveLength(1);
    expect(
      h.infos.filter((entry) => entry.fields.event === 'background_suppressed_media'),
    ).toHaveLength(0);
    expect(h.warnings).toHaveLength(0);
  });
});
