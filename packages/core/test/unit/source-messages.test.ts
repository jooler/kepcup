import { describe, expect, it } from 'vitest';
import type { Attachment, Message } from '@kepcup/shared';
import {
  copySourceAttachments,
  resolveSourceMessages,
  type SourceAttachmentStore,
} from '../../src/domain/source-messages.js';

function attachment(id: string, fileName: string, size: number): Attachment {
  return {
    id,
    conversationId: 'conv_src',
    messageId: 'msg_src',
    fileName,
    mime: 'application/octet-stream',
    size,
    sha256: '00',
    relPath: fileName,
    createdAt: 1,
  };
}

function message(id: string, attachments: Attachment[]): Message {
  return {
    id,
    conversationId: 'conv_src',
    senderType: 'user',
    kind: 'text',
    content: { text: 'src' },
    attachments,
    seq: 1,
    status: 'normal',
    createdAt: 1,
  } as unknown as Message;
}

const MB = 1024 * 1024;

describe('copySourceAttachments 大小上限按实际字节复核', () => {
  it('元数据小于上限但实际字节超限：回收已复制附件并报错', async () => {
    const uploaded: string[] = [];
    const detached: string[] = [];
    const actual = (60 * MB) as unknown;
    const store: SourceAttachmentStore = {
      readBytes: () => ({ length: actual }) as unknown as Buffer,
      upload: async (input) => {
        uploaded.push(input.fileName);
        return attachment(`new_${uploaded.length}`, input.fileName, (actual as number) ?? 0);
      },
      detach: async (id) => {
        detached.push(id);
      },
    };
    // 元数据各写 10 字节（合计远小于 100MB 上限），真实字节各 60MB。
    const sources = [
      message('msg_1', [attachment('att_1', 'big1.bin', 10)]),
      message('msg_2', [attachment('att_2', 'big2.bin', 10)]),
    ];
    await expect(
      copySourceAttachments(store, { sourceMessages: sources, targetConversationId: 'conv_dst' }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('总大小超过上限'),
    });
    expect(uploaded).toEqual(['big1.bin']);
    expect(detached).toEqual(['new_1']);
  });

  it('元数据已超限时直接拒绝，不读取也不上传', async () => {
    let reads = 0;
    const store: SourceAttachmentStore = {
      readBytes: () => {
        reads += 1;
        return Buffer.from('x');
      },
      upload: async () => {
        throw new Error('should not upload');
      },
      detach: async () => {},
    };
    const sources = [message('msg_1', [attachment('att_1', 'huge.bin', 101 * MB)])];
    await expect(
      copySourceAttachments(store, { sourceMessages: sources, targetConversationId: 'conv_dst' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(reads).toBe(0);
  });

  it('元数据 size 全为 0 但确实挂有附件：仍读取并复制（不短路）', async () => {
    const uploaded: string[] = [];
    const store: SourceAttachmentStore = {
      readBytes: () => Buffer.from('real-bytes'),
      upload: async (input) => {
        uploaded.push(input.fileName);
        return attachment(`new_${uploaded.length}`, input.fileName, 10);
      },
      detach: async () => {},
    };
    const sources = [message('msg_1', [attachment('att_1', 'zero-meta.bin', 0)])];
    const copied = await copySourceAttachments(store, {
      sourceMessages: sources,
      targetConversationId: 'conv_dst',
    });
    expect(uploaded).toEqual(['zero-meta.bin']);
    expect(copied.attachmentIds).toHaveLength(1);
  });

  it('元数据 size 全为 0 但实际字节超限：回收已复制附件并报错', async () => {
    const uploaded: string[] = [];
    const detached: string[] = [];
    const big = { length: 101 * MB } as unknown as Buffer;
    const store: SourceAttachmentStore = {
      readBytes: () => big,
      upload: async (input) => {
        uploaded.push(input.fileName);
        return attachment(`new_${uploaded.length}`, input.fileName, 0);
      },
      detach: async (id) => {
        detached.push(id);
      },
    };
    const sources = [message('msg_1', [attachment('att_1', 'zero-big.bin', 0)])];
    await expect(
      copySourceAttachments(store, { sourceMessages: sources, targetConversationId: 'conv_dst' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(uploaded).toEqual([]);
    expect(detached).toEqual([]);
  });
});

describe('resolveSourceMessages 空白 id', () => {
  it('包含空白 id 时明确拒绝，不当作无源消息', async () => {
    const getById = async () => null;
    await expect(
      resolveSourceMessages({ getById } as never, 'conv_src', ['  ']),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
