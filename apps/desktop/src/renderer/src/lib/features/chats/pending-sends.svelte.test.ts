import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@kepcup/shared';
import { i18n } from '$lib/i18n';
import { EMPTY_COMPOSER_DOC } from './composer-draft-persist';
import {
  ATTACHMENT_ALREADY_SENT_CODE,
  ATTACHMENT_MISSING_CODE,
  ATTACHMENT_UPLOAD_FAILED_CODE,
  MAX_PRECEDING_PENDING_MESSAGES,
  PENDING_PRECEDING_LIMIT_CODE,
  pendingToDisplayMessage,
} from './pending-sends';

/**
 * 乐观发送待发队列（pending-sends.svelte.ts）：
 * 入队即上屏 → 后台投递（附件上传落定 / 共享草稿通道 / messages.send）→
 * 成功清掉待发条目，失败保留为 failed 可重试 / 撤回；用户不重试直接发新消息
 * 时旧失败消息作为 precedingMessages 随新消息一并提交。
 */

const rpc = vi.hoisted(() => ({
  calls: [] as Array<{ source: string; method: string; input: unknown }>,
  handlers: new Map<string, (input: unknown) => unknown>(),
  identity: { id: 'client_local', name: '设备', connectionId: 'conn-1' },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: {
    get: (source: string) => ({
      call: async (method: string, input?: unknown) => {
        rpc.calls.push({ source, method, input });
        const handler = rpc.handlers.get(method);
        if (handler === undefined) return {};
        return handler(input);
      },
      get clientIdentity() {
        return rpc.identity;
      },
    }),
  },
}));

const toasts = vi.hoisted(() => [] as Array<{ kind: string; message: string }>);
vi.mock('svelte-sonner', () => ({
  toast: {
    error: (message: string) => toasts.push({ kind: 'error', message }),
    info: (message: string) => toasts.push({ kind: 'info', message }),
  },
}));

const { pendingSends } = await import('./pending-sends.svelte');

let convSeq = 0;
function nextConversationId(): string {
  convSeq += 1;
  return `conv_pending_${convSeq}`;
}

function restoreStub() {
  return { doc: EMPTY_COMPOSER_DOC, mentions: [], reply: null };
}

function messageOf(overrides: Partial<Message> & { id: string; conversationId: string }): Message {
  return {
    seq: 1,
    senderType: 'user',
    senderBotId: null,
    kind: 'text',
    content: { text: 'ok' },
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: 1,
    attachments: [],
    ownerBotId: null,
    taskId: null,
    ...overrides,
  } as Message;
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  i18n.setLocale('zh-CN');
  rpc.calls = [];
  rpc.handlers = new Map();
  rpc.identity = { id: 'client_local', name: '设备', connectionId: 'conn-1' };
  toasts.length = 0;
});

describe('pendingSends 乐观发送队列', () => {
  it('入队即上屏为成功样式候选，成功投递后移除并回调真实消息', async () => {
    const conversationId = nextConversationId();
    let releaseSend!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    rpc.handlers.set('messages.send', async (input) => {
      await gate;
      const payload = input as { messageId: string };
      return {
        message: messageOf({
          id: payload.messageId,
          conversationId,
          content: { text: '你好' },
        }),
        runId: null,
      };
    });
    const committed: Array<Message | null> = [];

    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '你好',
      mentions: [],
      replyTo: null,
      client: { id: 'client_local', name: '设备' },
      uploads: [],
      restore: restoreStub(),
      onCommitted: (message) => committed.push(message),
    });

    // 投递在途时待发消息已经可见（按成功样式渲染，无失败标记）。
    const pending = pendingSends.get(localId)!;
    expect(pending.state).toBe('sending');
    expect(pending.messageId).toMatch(/^msg_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(pendingSends.list('local', conversationId)).toHaveLength(1);
    const display = pendingToDisplayMessage(pending);
    expect(display.senderType).toBe('user');
    expect(display.content).toMatchObject({ text: '你好' });
    expect(display.pending?.state).toBe('sending');

    releaseSend();
    await flushAsync();

    expect(pendingSends.list('local', conversationId)).toEqual([]);
    await vi.waitFor(() => expect(committed).toHaveLength(1));
    expect(committed[0]?.id).toBe(pending.messageId);
    const send = rpc.calls.find((call) => call.method === 'messages.send')!;
    expect(send.source).toBe('local');
    expect(send.input).toMatchObject({
      conversationId,
      text: '你好',
      messageId: pending.messageId,
      client: { id: 'client_local', name: '设备' },
    });
  });

  it('附件上传落定后带 attachmentIds 发送；图片预览随待发消息展示', async () => {
    const conversationId = nextConversationId();
    rpc.handlers.set('messages.send', (input) => ({
      message: messageOf({
        id: (input as { messageId: string }).messageId,
        conversationId,
      }),
    }));
    let resolveUpload!: (id: string | null) => void;
    const wait = new Promise<string | null>((resolve) => {
      resolveUpload = resolve;
    });
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_1',
            fileName: 'a.png',
            mime: 'image/png',
            size: 12,
            attachmentId: null,
            uploadState: 'uploading',
            previewUrl: 'blob:preview-1',
            ownsPreviewUrl: false,
          },
          wait,
          file: new File(['x'], 'a.png', { type: 'image/png' }),
        },
      ],
      restore: restoreStub(),
    });

    const display = pendingToDisplayMessage(pendingSends.get(localId)!);
    expect(display.attachments).toHaveLength(1);
    expect(display.pending?.previewUrls['pending:up_1']).toBe('blob:preview-1');
    // 上传未落定前不发送。
    await flushAsync();
    expect(rpc.calls.filter((call) => call.method === 'messages.send')).toHaveLength(0);

    resolveUpload('att_1');
    await flushAsync();
    await vi.waitFor(() => expect(pendingSends.get(localId)).toBeNull());
    const send = rpc.calls.find((call) => call.method === 'messages.send')!;
    expect(send.input).toMatchObject({ attachmentIds: ['att_1'] });
  });

  it('投递失败进入 failed 并保留错误码；重试成功后移除', async () => {
    const conversationId = nextConversationId();
    let fail = true;
    rpc.handlers.set('messages.send', (input) => {
      if (fail) throw Object.assign(new Error('offline'), { code: 'INTERNAL' });
      return {
        message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
      };
    });
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '失败消息',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    await vi.waitFor(() => expect(pendingSends.get(localId)?.state).toBe('failed'));
    expect(pendingSends.get(localId)?.errorCode).toBe('INTERNAL');

    fail = false;
    expect(pendingSends.retry(localId)).toBe(true);
    expect(pendingSends.get(localId)?.state).toBe('sending');
    await vi.waitFor(() => expect(pendingSends.get(localId)).toBeNull());
    expect(rpc.calls.filter((call) => call.method === 'messages.send')).toHaveLength(2);
  });

  it('不重试直接发新消息：旧失败消息随新消息作为 precedingMessages 先提交', async () => {
    const conversationId = nextConversationId();
    let mode: 'fail' | 'ok' = 'fail';
    rpc.handlers.set('messages.send', (input) => {
      if (mode === 'fail') throw Object.assign(new Error('offline'), { code: 'INTERNAL' });
      return {
        message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
      };
    });
    const first = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '失败消息',
      mentions: ['bot_1'],
      replyTo: 'msg_old',
      client: { id: 'client_local', name: '设备' },
      uploads: [],
      restore: restoreStub(),
    });
    await vi.waitFor(() => expect(pendingSends.get(first)?.state).toBe('failed'));
    const failed = pendingSends.get(first)!;

    mode = 'ok';
    const second = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '新消息',
      mentions: [],
      replyTo: null,
      client: { id: 'client_local', name: '设备' },
      uploads: [],
      restore: restoreStub(),
    });
    // 发新消息的一刻，旧失败消息就按成功态展示（错误码清空）。
    expect(pendingSends.get(first)?.state).toBe('sending');
    expect(pendingSends.get(first)?.errorCode).toBeNull();

    await vi.waitFor(() => expect(pendingSends.list('local', conversationId)).toEqual([]));
    const sends = rpc.calls.filter((call) => call.method === 'messages.send');
    expect(sends).toHaveLength(2);
    expect(sends[1]?.input).toMatchObject({
      text: '新消息',
      precedingMessages: [
        {
          text: '失败消息',
          mentions: ['bot_1'],
          replyTo: 'msg_old',
          client: { id: 'client_local', name: '设备' },
          messageId: failed.messageId,
        },
      ],
    });
    expect(second).not.toBe(first);
  });

  it('整批投递失败时，新消息与随发的旧失败消息一起回到 failed', async () => {
    const conversationId = nextConversationId();
    rpc.handlers.set('messages.send', () => {
      throw Object.assign(new Error('down'), { code: 'INTERNAL' });
    });
    const first = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '旧失败',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    await vi.waitFor(() => expect(pendingSends.get(first)?.state).toBe('failed'));
    const second = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '新消息',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    await vi.waitFor(() => expect(pendingSends.get(second)?.state).toBe('failed'));
    expect(pendingSends.get(first)?.state).toBe('failed');
    expect(pendingSends.get(second)?.state).toBe('failed');
  });

  it('撤回只允许 failed：移除并交回恢复信息；sending 不允许撤回', async () => {
    const conversationId = nextConversationId();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    rpc.handlers.set('messages.send', async () => {
      await gate;
      return {};
    });
    const sendingId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '在途',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    expect(pendingSends.withdraw(sendingId)).toBeNull();
    release();
    await vi.waitFor(() => expect(pendingSends.get(sendingId)).toBeNull());

    rpc.handlers.set('messages.send', () => {
      throw Object.assign(new Error('fail'), { code: 'INTERNAL' });
    });
    const file = new File(['x'], 'doc.txt', { type: 'text/plain' });
    const failedId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '要撤回',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_doc',
            fileName: 'doc.txt',
            mime: 'text/plain',
            size: 1,
            attachmentId: 'att_doc',
            uploadState: 'ready',
            previewUrl: null,
            ownsPreviewUrl: false,
          },
          wait: Promise.resolve('att_doc'),
          file,
        },
      ],
      restore: { doc: EMPTY_COMPOSER_DOC, mentions: ['bot_1'], reply: null },
    });
    await vi.waitFor(() => expect(pendingSends.get(failedId)?.state).toBe('failed'));
    const withdrawn = pendingSends.withdraw(failedId);
    expect(withdrawn?.pending.localId).toBe(failedId);
    expect(withdrawn?.pending.restore.mentions).toEqual(['bot_1']);
    expect(withdrawn?.files.get('up_doc')).toBe(file);
    expect(pendingSends.get(failedId)).toBeNull();
    expect(pendingSends.withdraw(failedId)).toBeNull();
  });

  it('附件上传失败判失败，重试时按原文件重传后再发送', async () => {
    const conversationId = nextConversationId();
    let uploadAttempts = 0;
    rpc.handlers.set('attachments.upload', () => {
      uploadAttempts += 1;
      return { attachment: { id: 'att_uploaded' } };
    });
    rpc.handlers.set('messages.send', (input) => ({
      message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
    }));
    const file = new File(['abc'], 'pic.png', { type: 'image/png' });
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_pic',
            fileName: 'pic.png',
            mime: 'image/png',
            size: 3,
            attachmentId: null,
            uploadState: 'uploading',
            previewUrl: 'blob:pic',
            ownsPreviewUrl: false,
          },
          wait: Promise.resolve(null),
          file,
        },
      ],
      restore: restoreStub(),
    });
    await vi.waitFor(() => expect(pendingSends.get(localId)?.state).toBe('failed'));
    expect(pendingSends.get(localId)?.errorCode).toBe(ATTACHMENT_UPLOAD_FAILED_CODE);
    expect(rpc.calls.some((call) => call.method === 'messages.send')).toBe(false);

    pendingSends.retry(localId);
    await vi.waitFor(() => expect(pendingSends.get(localId)).toBeNull());
    expect(uploadAttempts).toBe(1);
    const upload = rpc.calls.find((call) => call.method === 'attachments.upload')!;
    expect(upload.input).toMatchObject({
      conversationId,
      fileName: 'pic.png',
      mime: 'image/png',
      bytesBase64: btoa('abc'),
    });
    const send = rpc.calls.find((call) => call.method === 'messages.send')!;
    expect(send.input).toMatchObject({ attachmentIds: ['att_uploaded'] });
  });

  it('首次投递优先走共享草稿通道；通道不可用时退回 messages.send', async () => {
    const conversationId = nextConversationId();
    let draftCalls = 0;
    let draftMode: 'ok' | 'not-owner' = 'ok';
    rpc.handlers.set('messages.send', (input) => ({
      message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
    }));
    const first = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '走草稿',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
      draftSend: async () => {
        draftCalls += 1;
        if (draftMode === 'not-owner') return { ok: false, code: 'DRAFT_NOT_OWNER' };
        return { ok: true };
      },
    });
    await vi.waitFor(() => expect(pendingSends.get(first)).toBeNull());
    expect(draftCalls).toBe(1);
    expect(rpc.calls.filter((call) => call.method === 'messages.send')).toHaveLength(0);

    draftMode = 'not-owner';
    const second = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '退回直发',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
      draftSend: async () => {
        draftCalls += 1;
        return { ok: false, code: 'DRAFT_NOT_OWNER' };
      },
    });
    await vi.waitFor(() => expect(pendingSends.get(second)).toBeNull());
    expect(draftCalls).toBe(2);
    const direct = rpc.calls.filter((call) => call.method === 'messages.send');
    expect(direct).toHaveLength(1);
    expect(direct[0]?.input).toMatchObject({ text: '退回直发' });
  });

  it('message.created 对账：按预生成消息 id 移除待发条目（不做内容匹配）', async () => {
    const conversationId = nextConversationId();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    rpc.handlers.set('messages.send', async () => {
      await gate;
      return {};
    });
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '你好',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    const pending = pendingSends.get(localId)!;
    expect(pendingSends.resolveByMessageId('local', conversationId, 'msg_other')).toBe(false);
    expect(pendingSends.resolveByMessageId('local', conversationId, pending.messageId)).toBe(true);
    expect(pendingSends.get(localId)).toBeNull();
    release();
    await flushAsync();
  });

  it('message.created 对账命中时回收 runtime 与预览 URL，onCommitted 回调不丢', async () => {
    const conversationId = nextConversationId();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    rpc.handlers.set('messages.send', async (input) => {
      await gate;
      return {
        message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
      };
    });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const committed: Array<Message | null> = [];
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '对账',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_resolve',
            fileName: 'a.png',
            mime: 'image/png',
            size: 3,
            attachmentId: 'att_resolve',
            uploadState: 'ready',
            previewUrl: 'blob:resolve-preview',
            ownsPreviewUrl: true,
          },
          wait: Promise.resolve('att_resolve'),
          file: new File(['abc'], 'a.png', { type: 'image/png' }),
        },
      ],
      restore: restoreStub(),
      onCommitted: (message) => committed.push(message),
    });
    const pending = pendingSends.get(localId)!;
    // 让后台投递进入 send 等待门；期间事件先到并按 messageId 对账。
    await flushAsync();
    expect(pendingSends.resolveByMessageId('local', conversationId, pending.messageId)).toBe(true);
    expect(revoke).toHaveBeenCalledWith('blob:resolve-preview');
    expect(pendingSends.get(localId)).toBeNull();
    release();
    await vi.waitFor(() => expect(committed).toHaveLength(1));
    expect(committed[0]?.id).toBe(pending.messageId);
    expect(revoke.mock.calls.filter(([url]) => url === 'blob:resolve-preview')).toHaveLength(1);
    revoke.mockRestore();
  });

  it('INVALID_INPUT 且附件失效（missing）：判因为 ATTACHMENT_MISSING、摘掉失效附件，重试只发剩余正文', async () => {
    const conversationId = nextConversationId();
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    rpc.handlers.set('messages.send', (input) => {
      const payload = input as { messageId: string; attachmentIds?: string[] };
      if (payload.attachmentIds !== undefined && payload.attachmentIds.length > 0) {
        throw Object.assign(new Error('invalid'), { code: 'INVALID_INPUT' });
      }
      return {
        message: messageOf({ id: payload.messageId, conversationId, content: { text: '正文' } }),
      };
    });
    const inspected: string[][] = [];
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '正文',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_old',
            fileName: 'old.pdf',
            mime: 'application/pdf',
            size: 1,
            attachmentId: 'att_old',
            uploadState: 'ready',
            previewUrl: 'blob:old-preview',
            ownsPreviewUrl: true,
          },
          wait: Promise.resolve('att_old'),
          file: new File(['x'], 'old.pdf', { type: 'application/pdf' }),
        },
      ],
      restore: restoreStub(),
      inspectAttachments: async (ids) => {
        inspected.push([...ids]);
        return { missing: [...ids], sent: [] };
      },
    });
    await vi.waitFor(() => expect(pendingSends.get(localId)?.state).toBe('failed'));
    expect(inspected).toEqual([['att_old']]);
    const failed = pendingSends.get(localId)!;
    expect(failed.errorCode).toBe(ATTACHMENT_MISSING_CODE);
    expect(failed.attachments).toEqual([]);
    expect(revoke).toHaveBeenCalledWith('blob:old-preview');
    // 被摘掉的附件无法补回本条：提示要引导「撤回后重新添加并发送」，不能说「重新添加后重试」。
    const missingToast = toasts.find((toast) => toast.message.includes('old.pdf'))?.message ?? '';
    expect(missingToast).toContain('撤回后重新添加并发送');
    expect(missingToast).not.toContain('重新添加后重试');

    expect(pendingSends.retry(localId)).toBe(true);
    await vi.waitFor(() => expect(pendingSends.get(localId)).toBeNull());
    const sends = rpc.calls.filter((call) => call.method === 'messages.send');
    expect(sends).toHaveLength(2);
    expect(sends[1]?.input).toMatchObject({ text: '正文' });
    expect((sends[1]?.input as { attachmentIds?: string[] }).attachmentIds).toBeUndefined();
    revoke.mockRestore();
  });

  it('INVALID_INPUT 且附件已被占用（sent）：判因为 ATTACHMENT_ALREADY_SENT，无可发送内容时不可重试但可撤回', async () => {
    const conversationId = nextConversationId();
    rpc.handlers.set('messages.send', () => {
      throw Object.assign(new Error('invalid'), { code: 'INVALID_INPUT' });
    });
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_sent',
            fileName: 'sent.docx',
            mime: 'application/msword',
            size: 1,
            attachmentId: 'att_sent',
            uploadState: 'ready',
            previewUrl: null,
            ownsPreviewUrl: false,
          },
          wait: Promise.resolve('att_sent'),
          file: new File(['x'], 'sent.docx', { type: 'application/msword' }),
        },
      ],
      restore: restoreStub(),
      inspectAttachments: async (ids) => ({ missing: [], sent: [...ids] }),
    });
    await vi.waitFor(() => expect(pendingSends.get(localId)?.state).toBe('failed'));
    expect(pendingSends.get(localId)?.errorCode).toBe(ATTACHMENT_ALREADY_SENT_CODE);
    expect(pendingSends.get(localId)?.attachments).toEqual([]);
    expect(pendingSends.retry(localId)).toBe(false);
    // 摘除失效附件时给出可见提示（文件名 + 可能已发出的原因 + 撤回后重新添加）。
    const sentToast = toasts.find((toast) => toast.message.includes('sent.docx'))?.message ?? '';
    expect(sentToast).toContain('撤回本条后重新添加并发送');
    expect(sentToast).toContain('先查看会话');
    expect(pendingSends.withdraw(localId)?.pending.localId).toBe(localId);
    expect(pendingSends.get(localId)).toBeNull();
  });

  it('纯附件消息摘空后：后续新消息不携带该空条目，新消息成功且空条目保留原失败原因', async () => {
    const conversationId = nextConversationId();
    rpc.handlers.set('messages.send', () => {
      throw Object.assign(new Error('invalid'), { code: 'INVALID_INPUT' });
    });
    const emptyId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_gone',
            fileName: 'gone.png',
            mime: 'image/png',
            size: 1,
            attachmentId: 'att_gone',
            uploadState: 'ready',
            previewUrl: null,
            ownsPreviewUrl: false,
          },
          wait: Promise.resolve('att_gone'),
          file: new File(['x'], 'gone.png', { type: 'image/png' }),
        },
      ],
      restore: restoreStub(),
      inspectAttachments: async (ids) => ({ missing: [], sent: [...ids] }),
    });
    await vi.waitFor(() => expect(pendingSends.get(emptyId)?.state).toBe('failed'));
    expect(pendingSends.get(emptyId)?.errorCode).toBe(ATTACHMENT_ALREADY_SENT_CODE);
    expect(pendingSends.get(emptyId)?.attachments).toEqual([]);

    rpc.handlers.set('messages.send', (input) => ({
      message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
    }));
    const nextId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '新消息',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    // 空条目不被切回 sending（无可发送内容，不会让整批被 INVALID_INPUT 拒绝）。
    expect(pendingSends.get(emptyId)?.state).toBe('failed');
    await vi.waitFor(() => expect(pendingSends.get(nextId)).toBeNull());
    const sends = rpc.calls.filter((call) => call.method === 'messages.send');
    expect(sends).toHaveLength(2);
    const second = sends[1]?.input as {
      precedingMessages?: Array<{ text: string; attachmentIds?: string[] }>;
    };
    expect(second.precedingMessages).toBeUndefined();
    // 空条目保持 failed 与原失败原因，留给用户撤回。
    const stillEmpty = pendingSends.get(emptyId)!;
    expect(stillEmpty.state).toBe('failed');
    expect(stillEmpty.errorCode).toBe(ATTACHMENT_ALREADY_SENT_CODE);
  });

  it('空失败条目与 20 条有正文的失败条目并存：新消息只携带 20 条有正文的，空条目跳过且不占名额', async () => {
    const conversationId = nextConversationId();
    let mode: 'fail' | 'ok' = 'fail';
    rpc.handlers.set('messages.send', (input) => {
      const payload = input as { messageId: string; attachmentIds?: string[] };
      if (payload.attachmentIds !== undefined && payload.attachmentIds.length > 0) {
        throw Object.assign(new Error('invalid'), { code: 'INVALID_INPUT' });
      }
      if (mode === 'fail') throw Object.assign(new Error('down'), { code: 'INTERNAL' });
      return { message: messageOf({ id: payload.messageId, conversationId }) };
    });
    const emptyId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_expired',
            fileName: 'expired.png',
            mime: 'image/png',
            size: 1,
            attachmentId: 'att_expired',
            uploadState: 'ready',
            previewUrl: null,
            ownsPreviewUrl: false,
          },
          wait: Promise.resolve('att_expired'),
          file: new File(['x'], 'expired.png', { type: 'image/png' }),
        },
      ],
      restore: restoreStub(),
      inspectAttachments: async (ids) => ({ missing: [...ids], sent: [] }),
    });
    await vi.waitFor(() => expect(pendingSends.get(emptyId)?.state).toBe('failed'));
    expect(pendingSends.get(emptyId)?.errorCode).toBe(ATTACHMENT_MISSING_CODE);
    expect(pendingSends.get(emptyId)?.attachments).toEqual([]);

    const failedIds: string[] = [];
    for (let index = 0; index < MAX_PRECEDING_PENDING_MESSAGES; index += 1) {
      const id = pendingSends.enqueue({
        source: 'local',
        conversationId,
        text: `旧 ${index}`,
        mentions: [],
        replyTo: null,
        client: null,
        uploads: [],
        restore: restoreStub(),
      });
      await vi.waitFor(() => expect(pendingSends.get(id)?.state).toBe('failed'));
      failedIds.push(id);
    }
    // 空条目不进 preceding，也不占用 20 条名额：所有有正文的失败条目都能随新消息携带。
    const emptyBefore = pendingSends.get(emptyId)!;
    expect(emptyBefore.state).toBe('failed');
    expect(emptyBefore.errorCode).toBe(ATTACHMENT_MISSING_CODE);
    for (const id of failedIds) {
      expect(pendingSends.get(id)?.errorCode).toBe('INTERNAL');
    }

    mode = 'ok';
    const nextId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '新消息',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    // 入队即跳过空条目：它保持 failed 与原错误码，不被切回 sending；最早的正文条目也没有被挤成上限提示。
    expect(pendingSends.get(emptyId)?.state).toBe('failed');
    expect(pendingSends.get(emptyId)?.errorCode).toBe(ATTACHMENT_MISSING_CODE);
    expect(pendingSends.get(failedIds[0]!)?.state).toBe('sending');
    await vi.waitFor(() => expect(pendingSends.get(nextId)).toBeNull());
    await flushAsync();

    const sends = rpc.calls.filter((call) => call.method === 'messages.send');
    const lastPayload = sends.at(-1)?.input as {
      text?: string;
      precedingMessages?: Array<{ text: string; attachmentIds?: string[] }>;
    };
    expect(lastPayload.text).toBe('新消息');
    expect(lastPayload.precedingMessages).toHaveLength(MAX_PRECEDING_PENDING_MESSAGES);
    expect(lastPayload.precedingMessages?.map((prior) => prior.text)).toEqual(
      failedIds.map((_, index) => `旧 ${index}`),
    );
    expect(lastPayload.precedingMessages?.every((prior) => prior.attachmentIds === undefined)).toBe(
      true,
    );
    // 新消息成功：空条目仍未发出，保持 failed 与原失败码，留给用户撤回。
    expect(pendingSends.list('local', conversationId).map((item) => item.localId)).toEqual([
      emptyId,
    ]);
    expect(pendingSends.get(emptyId)?.state).toBe('failed');
    expect(pendingSends.get(emptyId)?.errorCode).toBe(ATTACHMENT_MISSING_CODE);
  });

  it('INVALID_INPUT 但附件都有效或判因失败：保持通用 INVALID_INPUT、附件保留', async () => {
    const conversationId = nextConversationId();
    rpc.handlers.set('messages.send', () => {
      throw Object.assign(new Error('invalid'), { code: 'INVALID_INPUT' });
    });
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '正文',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [
        {
          upload: {
            key: 'up_ok',
            fileName: 'ok.pdf',
            mime: 'application/pdf',
            size: 1,
            attachmentId: 'att_ok',
            uploadState: 'ready',
            previewUrl: null,
            ownsPreviewUrl: false,
          },
          wait: Promise.resolve('att_ok'),
          file: new File(['x'], 'ok.pdf', { type: 'application/pdf' }),
        },
      ],
      restore: restoreStub(),
      inspectAttachments: async () => {
        throw new Error('core unavailable');
      },
    });
    await vi.waitFor(() => expect(pendingSends.get(localId)?.state).toBe('failed'));
    expect(pendingSends.get(localId)?.errorCode).toBe('INVALID_INPUT');
    expect(pendingSends.get(localId)?.attachments).toHaveLength(1);
    pendingSends.withdraw(localId);
  });

  it('更早的失败待发消息超过 20 条：只随新消息携带最近 20 条，其余留在 failed 并提示上限', async () => {
    const conversationId = nextConversationId();
    let mode: 'fail' | 'ok' = 'fail';
    rpc.handlers.set('messages.send', (input) => {
      if (mode === 'fail') throw Object.assign(new Error('down'), { code: 'INTERNAL' });
      return {
        message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
      };
    });
    const failedIds: string[] = [];
    for (let index = 0; index <= MAX_PRECEDING_PENDING_MESSAGES; index += 1) {
      const id = pendingSends.enqueue({
        source: 'local',
        conversationId,
        text: `旧 ${index}`,
        mentions: [],
        replyTo: null,
        client: null,
        uploads: [],
        restore: restoreStub(),
      });
      await vi.waitFor(() => expect(pendingSends.get(id)?.state).toBe('failed'));
      failedIds.push(id);
    }
    expect(failedIds).toHaveLength(21);

    mode = 'ok';
    const last = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '新消息',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
    });
    // 入队即把超出上限的最旧一条留在 failed 并标注上限提示。
    expect(pendingSends.get(failedIds[0]!)?.state).toBe('failed');
    expect(pendingSends.get(failedIds[0]!)?.errorCode).toBe(PENDING_PRECEDING_LIMIT_CODE);
    expect(pendingSends.get(failedIds[1]!)?.state).toBe('sending');
    await vi.waitFor(() => expect(pendingSends.get(last)).toBeNull());
    await flushAsync();

    const sends = rpc.calls.filter((call) => call.method === 'messages.send');
    const lastPayload = sends.at(-1)?.input as {
      precedingMessages?: Array<{ text: string }>;
    };
    expect(lastPayload.precedingMessages).toHaveLength(MAX_PRECEDING_PENDING_MESSAGES);
    expect(lastPayload.precedingMessages?.[0]?.text).toBe('旧 1');
    expect(lastPayload.precedingMessages?.[19]?.text).toBe(`旧 ${MAX_PRECEDING_PENDING_MESSAGES}`);
    expect(pendingSends.list('local', conversationId).map((item) => item.localId)).toEqual([
      failedIds[0],
    ]);
    expect(pendingSends.get(failedIds[0]!)?.state).toBe('failed');
    expect(pendingSends.get(failedIds[0]!)?.errorCode).toBe(PENDING_PRECEDING_LIMIT_CODE);
  });

  it('共享草稿通道不可用退回直发成功后触发草稿清理回调，直发失败不触发', async () => {
    const conversationId = nextConversationId();
    rpc.handlers.set('messages.send', (input) => ({
      message: messageOf({ id: (input as { messageId: string }).messageId, conversationId }),
    }));
    let fallbackCalls = 0;
    const localId = pendingSends.enqueue({
      source: 'local',
      conversationId,
      text: '退回直发',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
      draftSend: async () => ({ ok: false, code: 'DRAFT_STALE' }),
      onDirectFallback: () => {
        fallbackCalls += 1;
      },
    });
    await vi.waitFor(() => expect(pendingSends.get(localId)).toBeNull());
    expect(fallbackCalls).toBe(1);

    const conversationId2 = nextConversationId();
    rpc.handlers.set('messages.send', () => {
      throw Object.assign(new Error('down'), { code: 'INTERNAL' });
    });
    let failedFallback = 0;
    const localId2 = pendingSends.enqueue({
      source: 'local',
      conversationId: conversationId2,
      text: '退回直发失败',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: restoreStub(),
      draftSend: async () => ({ ok: false, code: 'DRAFT_NOT_OWNER' }),
      onDirectFallback: () => {
        failedFallback += 1;
      },
    });
    await vi.waitFor(() => expect(pendingSends.get(localId2)?.state).toBe('failed'));
    expect(failedFallback).toBe(0);
    pendingSends.withdraw(localId2);
  });
});
