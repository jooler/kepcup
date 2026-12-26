import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppError } from '@kepcup/shared';
import type { RunIdentity, ToolDefinition } from '../../src/agent/types.js';
import {
  MAIL_ATTACHMENT_DIR,
  mailAttachmentCopyPath,
  safeMailAttachmentFileName,
} from '../../src/mail/attachment-copy.js';
import {
  parseMailAttachment,
  parseMailSource,
  selectMailAttachment,
  type MailAttachmentMeta,
} from '../../src/mail/message.js';
import type { MailService } from '../../src/mail/service.js';
import { buildMailTools } from '../../src/tools/mail-tools.js';

const dirs: string[] = [];

function tmpWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-mail-attachment-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const identity: RunIdentity = {
  runId: 'run_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'turn',
};

function multipart(attachments: Array<{ name?: string; type: string; bytes: Buffer }>): Buffer {
  const boundary = 'BOUNDARY42';
  const parts: string[] = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: attachments',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'hello body',
  ];
  for (const attachment of attachments) {
    parts.push(`--${boundary}`);
    parts.push(
      `Content-Type: ${attachment.type}${attachment.name ? `; name="${attachment.name}"` : ''}`,
    );
    if (attachment.name)
      parts.push(`Content-Disposition: attachment; filename="${attachment.name}"`);
    parts.push('Content-Transfer-Encoding: base64');
    parts.push('');
    parts.push(attachment.bytes.toString('base64'));
  }
  parts.push(`--${boundary}--`, '');
  return Buffer.from(parts.join('\r\n'));
}

describe('parseMailSource / parseMailAttachment', () => {
  it('numbers attachments 1..n and returns the exact decoded bytes by index or filename', async () => {
    const first = Buffer.from('first attachment');
    const second = Buffer.from([0, 1, 2, 250, 251, 252]);
    const raw = multipart([
      { name: 'one.txt', type: 'text/plain', bytes: first },
      { name: 'two.bin', type: 'application/octet-stream', bytes: second },
    ]);
    const parsed = await parseMailSource(raw);
    expect(parsed.text).toContain('hello body');
    expect(
      parsed.attachments.map((item) => [item.index, item.filename, item.contentType, item.size]),
    ).toEqual([
      [1, 'one.txt', 'text/plain', first.length],
      [2, 'two.bin', 'application/octet-stream', second.length],
    ]);

    const one = await parseMailAttachment(raw, 1);
    expect(one.content.equals(first)).toBe(true);
    const twoByName = await parseMailAttachment(raw, 'TWO.BIN');
    expect(twoByName.index).toBe(2);
    expect(twoByName.content.equals(second)).toBe(true);
    await expect(parseMailAttachment(raw, 3)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(parseMailAttachment(raw, 'missing.txt')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('names an unnamed attachment after its index and MIME extension', async () => {
    const raw = multipart([{ type: 'application/pdf', bytes: Buffer.from('%PDF') }]);
    const parsed = await parseMailSource(raw);
    expect(parsed.attachments[0]).toMatchObject({ index: 1, filename: 'attachment-1.pdf' });
  });
});

describe('selectMailAttachment', () => {
  const items: MailAttachmentMeta[] = [
    { index: 1, filename: 'a.pdf', contentType: 'application/pdf', size: 1 },
    { index: 2, filename: 'dup.txt', contentType: 'text/plain', size: 2 },
    { index: 3, filename: 'dup.txt', contentType: 'text/plain', size: 3 },
  ];

  it('selects by 1-based index or unique filename (case-insensitive, numeric string is an index)', () => {
    expect(selectMailAttachment(items, 1).filename).toBe('a.pdf');
    expect(selectMailAttachment(items, 'A.PDF').index).toBe(1);
    expect(selectMailAttachment(items, '1').filename).toBe('a.pdf');
    expect(selectMailAttachment(items, 3).size).toBe(3);
  });

  it('treats a numeric string as the attachment index even when another attachment is named "2"', () => {
    const numericName: MailAttachmentMeta[] = [
      { index: 1, filename: '2', contentType: 'text/plain', size: 1 },
      { index: 2, filename: 'real.pdf', contentType: 'application/pdf', size: 2 },
    ];
    expect(selectMailAttachment(numericName, '2').filename).toBe('real.pdf');
    expect(selectMailAttachment(numericName, '1').filename).toBe('2');
    expect(() => selectMailAttachment(numericName, '2.pdf')).toThrow(/没有名为/);
  });

  it('reports ambiguity for duplicate names and invalid selectors with the available list', () => {
    expect(() => selectMailAttachment(items, 'dup.txt')).toThrow(/同名/);
    expect(() => selectMailAttachment(items, 4)).toThrow(/只有|有 3 个/);
    expect(() => selectMailAttachment(items, 0)).toThrow(/附件编号/);
    expect(() => selectMailAttachment(items, 'nope.pdf')).toThrow(/没有名为/);
    expect(() => selectMailAttachment([], 1)).toThrow(/没有附件/);
  });
});

describe('safeMailAttachmentFileName / mailAttachmentCopyPath', () => {
  it('stays a single safe basename inside .mail-attachments no matter what the mail says', () => {
    for (const raw of [
      '../../etc/passwd',
      '..\\..\\evil.exe',
      '/abs/path/file.txt',
      'a\u0000b\u001fc.txt',
      '.hidden',
    ]) {
      const safe = safeMailAttachmentFileName(raw);
      expect(safe).not.toContain('/');
      expect(safe).not.toContain('\\');
      expect(safe).not.toContain('..');
      expect(safe.startsWith('.')).toBe(false);
      expect(safe.length).toBeGreaterThan(0);
    }
    expect(safeMailAttachmentFileName('..')).toBe('attachment');
    expect(safeMailAttachmentFileName('')).toBe('attachment');
    expect(safeMailAttachmentFileName('../../etc/passwd')).toBe('passwd');
    expect(safeMailAttachmentFileName('..\\..\\evil.exe')).toBe('evil.exe');
  });

  it('caps long names while keeping the extension, and prefixes account / uid / index', () => {
    const long = `${'报'.repeat(120)}.pdf`;
    const safe = safeMailAttachmentFileName(long);
    expect(safe.length).toBeLessThanOrEqual(60);
    expect(safe.endsWith('.pdf')).toBe(true);
    const workspace = '/tmp/ws';
    const target = mailAttachmentCopyPath({
      workspacePath: workspace,
      accountId: 'mal_a/b',
      uid: 42,
      index: 2,
      filename: '../../报告.pdf',
    });
    expect(target.startsWith(path.join(workspace, MAIL_ATTACHMENT_DIR) + path.sep)).toBe(true);
    expect(path.basename(target)).toMatch(/^mail_mal_a_b_42_2_报告\.pdf$/);
    expect(target).not.toContain('..');
  });
});

function toolWith(options: {
  workspace: string | null;
  download: () => Promise<{
    account: { id: string; address: string };
    folder: string;
    uid: number;
    attachment: {
      index: number;
      filename: string;
      contentType: string;
      size: number;
      bytes: Buffer;
    };
  }>;
  copyVerdict?: (target: string) => Promise<unknown>;
  audit?: (action: string, detail: Record<string, unknown>) => Promise<void> | void;
}): ToolDefinition {
  const mail = {
    accountsForBot: async () => [],
    downloadAttachment: options.download,
  } as unknown as MailService;
  const tools = buildMailTools({
    identity,
    mail,
    gateway: {
      writeDenial: async () => null,
      workspacePath: () => options.workspace,
      checkHostCopyPath: async (_identity: RunIdentity, target: string) =>
        options.copyVerdict
          ? options.copyVerdict(target)
          : { kind: 'allowed', resolvedPath: target },
      audit: async (
        _identity: RunIdentity,
        action: string,
        detail: Record<string, unknown>,
      ) => {
        options.audit?.(action, detail);
      },
    } as never,
    bound: true,
    extraPluginIds: new Set<string>(),
  });
  const tool = tools.find((entry) => entry.name === 'mail_download_attachment');
  if (tool === undefined) throw new Error('mail_download_attachment not registered');
  return tool;
}

async function run(
  tool: ToolDefinition,
  params: Record<string, unknown>,
  nested = false,
): Promise<Awaited<ReturnType<ToolDefinition['execute']>>> {
  return await tool.execute(params, {
    identity,
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
    ...(nested ? { nested: true } : {}),
  } as never);
}

describe('mail_download_attachment tool', () => {
  it('writes a host copy into workspace/.mail-attachments and returns path + sha256', async () => {
    const workspace = tmpWorkspace();
    const bytes = Buffer.from('attachment content');
    const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
    const download = vi.fn(async () => ({
      account: { id: 'mal_1', address: 'me@example.com' },
      folder: 'INBOX',
      uid: 7,
      attachment: {
        index: 1,
        filename: '../../evil name.pdf',
        contentType: 'application/pdf',
        size: bytes.length,
        bytes,
      },
    }));
    const tool = toolWith({
      workspace,
      download,
      audit: (action, detail) => {
        audits.push({ action, detail });
      },
    });
    const result = await run(tool, { uid: 7, attachment: 1 });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('<untrusted>');
    expect(result.content).toContain('已下载附件 1');
    expect(result.content).toContain('保存位置：');
    expect(result.content).toContain('sha256：');
    const savedPath = /保存位置：(.+)/.exec(result.content)?.[1]?.trim() ?? '';
    expect(savedPath.startsWith(path.join(workspace, MAIL_ATTACHMENT_DIR) + path.sep)).toBe(true);
    expect(path.basename(savedPath)).toBe('mail_mal_1_7_1_evil_name.pdf');
    expect(readFileSync(savedPath).equals(bytes)).toBe(true);
    expect(audits).toEqual([
      { action: 'fs_write', detail: { path: savedPath, tool: 'mail_download_attachment' } },
    ]);
    // 只写宿主副本：不在 workspace 其它位置留文件。
    expect(result.content).not.toContain('../../');
  });

  it('returns plain text without the untrusted wrapper for nested calls', async () => {
    const workspace = tmpWorkspace();
    const tool = toolWith({
      workspace,
      download: async () => ({
        account: { id: 'mal_1', address: 'me@example.com' },
        folder: 'INBOX',
        uid: 7,
        attachment: {
          index: 2,
          filename: 'a.txt',
          contentType: 'text/plain',
          size: 1,
          bytes: Buffer.from('x'),
        },
      }),
    });
    const result = await run(tool, { uid: 7, attachment: 'a.txt' }, true);
    expect(result.ok).toBe(true);
    expect(result.content.startsWith('<untrusted>')).toBe(false);
    expect(result.content).toContain('已下载附件 2：a.txt');
  });

  it('surfaces write denials and service errors with their codes and writes nothing', async () => {
    const workspace = tmpWorkspace();
    const base = {
      account: { id: 'mal_1', address: 'me@example.com' },
      folder: 'INBOX',
      uid: 7,
      attachment: {
        index: 1,
        filename: 'a.txt',
        contentType: 'text/plain',
        size: 1,
        bytes: Buffer.from('x'),
      },
    };
    const denied = toolWith({
      workspace,
      download: async () => base,
      copyVerdict: async (target) => ({
        kind: 'forbidden',
        resolvedPath: target,
        reason: '只读任务不能写',
        readOnlyRun: true,
      }),
    });
    const deniedResult = await run(denied, { uid: 7, attachment: 1 });
    expect(deniedResult).toMatchObject({ ok: false, errorCode: 'RUN_READ_ONLY' });
    expect(existsSync(path.join(workspace, MAIL_ATTACHMENT_DIR))).toBe(false);

    const noWorkspace = toolWith({ workspace: null, download: async () => base });
    expect(await run(noWorkspace, { uid: 7, attachment: 1 })).toMatchObject({
      ok: false,
      errorCode: 'PATH_OUT_OF_SCOPE',
    });

    const tooLarge = toolWith({
      workspace,
      download: async () => {
        throw new AppError('MAIL_ATTACHMENT_TOO_LARGE', '附件超过上限');
      },
    });
    expect(await run(tooLarge, { uid: 7, attachment: 1 })).toMatchObject({
      ok: false,
      errorCode: 'MAIL_ATTACHMENT_TOO_LARGE',
      content: '附件超过上限',
    });
  });
});

describe('mail read/download signal forwarding', () => {
  it('forwards ctx.signal to readMessage and downloadAttachment and surfaces CANCELLED', async () => {
    const readMessage = vi.fn(async (..._args: unknown[]) => '邮件正文');
    const downloadAttachment = vi.fn(async (..._args: unknown[]) => {
      throw new AppError('CANCELLED', '邮件操作已取消');
    });
    const tools = buildMailTools({
      identity,
      mail: {
        accountsForBot: async () => [],
        readMessage,
        downloadAttachment,
      } as unknown as MailService,
      gateway: {
        writeDenial: async () => null,
        workspacePath: () => null,
        checkHostCopyPath: async (_identity: RunIdentity, target: string) => ({
          kind: 'allowed' as const,
          resolvedPath: target,
        }),
        audit: async () => undefined,
      },
      bound: true,
      extraPluginIds: new Set<string>(),
    });
    const controller = new AbortController();
    const ctx = {
      identity,
      signal: controller.signal,
      terminate: () => undefined,
      progress: () => undefined,
    } as never;
    const read = tools.find((entry) => entry.name === 'mail_read');
    if (read === undefined) throw new Error('mail_read not registered');
    const readResult = await read.execute({ uid: 5 }, ctx);
    expect(readResult.ok).toBe(true);
    expect(readMessage).toHaveBeenCalledTimes(1);
    expect(readMessage.mock.calls[0]?.[2]).toMatchObject({ uid: 5, signal: controller.signal });

    const download = tools.find((entry) => entry.name === 'mail_download_attachment');
    if (download === undefined) throw new Error('mail_download_attachment not registered');
    const downloadResult = await download.execute({ uid: 5, attachment: 1 }, ctx);
    expect(downloadAttachment).toHaveBeenCalledTimes(1);
    expect(downloadAttachment.mock.calls[0]?.[2]).toMatchObject({
      uid: 5,
      signal: controller.signal,
    });
    expect(downloadResult).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
  });

  it('maps an unexpected non-AppError failure to INTERNAL instead of MAIL_CONNECT_FAILED', async () => {
    const tools = buildMailTools({
      identity,
      mail: {
        accountsForBot: async () => [],
        readMessage: async () => {
          throw new Error('parser exploded');
        },
      } as unknown as MailService,
      gateway: {
        writeDenial: async () => null,
        workspacePath: () => null,
        checkHostCopyPath: async (_identity: RunIdentity, target: string) => ({
          kind: 'allowed' as const,
          resolvedPath: target,
        }),
        audit: async () => undefined,
      },
      bound: true,
      extraPluginIds: new Set<string>(),
    });
    const read = tools.find((entry) => entry.name === 'mail_read');
    if (read === undefined) throw new Error('mail_read not registered');
    const result = await read.execute(
      { uid: 5 },
      {
        identity,
        signal: new AbortController().signal,
        terminate: () => undefined,
        progress: () => undefined,
      } as never,
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'INTERNAL', content: 'parser exploded' });
  });
});
