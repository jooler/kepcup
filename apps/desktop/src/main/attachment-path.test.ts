import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { kepcupHome, resolveAttachmentPath } from './attachment-path';

describe('resolveAttachmentPath', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'kepcup-attachment-path-'));
    const dir = path.join(home, 'conversations', 'conv_1', 'attachments');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'att_1_report.md'), '# hi');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('resolves an existing attachment file inside the conversation store', () => {
    expect(resolveAttachmentPath(home, 'conv_1', 'att_1_report.md')).toBe(
      path.join(home, 'conversations', 'conv_1', 'attachments', 'att_1_report.md'),
    );
  });

  it('accepts a Unicode file name as produced by the attachment upload', () => {
    const dir = path.join(home, 'conversations', 'conv_1', 'attachments');
    writeFileSync(path.join(dir, 'att_2_报告.pdf'), 'pdf');
    expect(resolveAttachmentPath(home, 'conv_1', 'att_2_报告.pdf')).toBe(
      path.join(dir, 'att_2_报告.pdf'),
    );
  });

  it('returns null for missing files', () => {
    expect(resolveAttachmentPath(home, 'conv_1', 'att_missing.md')).toBeNull();
  });

  it('rejects traversal and non-segment inputs', () => {
    expect(resolveAttachmentPath(home, 'conv_1', '../conv_2/attachments/x')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', '..')).toBeNull();
    expect(resolveAttachmentPath(home, '..', 'att_1_report.md')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1/x', 'att_1_report.md')).toBeNull();
    expect(resolveAttachmentPath(home, '', 'att_1_report.md')).toBeNull();
  });

  it('rejects backslashes, colons, empty relPath and absolute paths', () => {
    const dir = path.join(home, 'conversations', 'conv_1', 'attachments');
    mkdirSync(path.join(home, 'conversations', 'conv_2', 'attachments'), { recursive: true });
    writeFileSync(path.join(home, 'conversations', 'conv_2', 'attachments', 'att_9.md'), 'x');
    expect(resolveAttachmentPath(home, 'conv_1', '..\\conv_2\\attachments\\att_9.md')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1\\', 'att_1_report.md')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', '')).toBeNull();
    expect(resolveAttachmentPath(home, '', '')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', path.join(dir, 'att_1_report.md'))).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', 'C:\\att_1_report.md')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', '/etc/passwd')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', 'att_1_report.md:stream')).toBeNull();
  });

  it('rejects Windows reserved device names and trailing dots', () => {
    expect(resolveAttachmentPath(home, 'CON', 'att_1_report.md')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', 'NUL.md')).toBeNull();
    expect(resolveAttachmentPath(home, 'conv_1', 'att_1_report.md.')).toBeNull();
  });

  it('returns null for a directory instead of a file', () => {
    mkdirSync(path.join(home, 'conversations', 'conv_1', 'attachments', 'sub'));
    expect(resolveAttachmentPath(home, 'conv_1', 'sub')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('rejects a symlink inside the attachments dir', () => {
    const dir = path.join(home, 'conversations', 'conv_1', 'attachments');
    symlinkSync(path.join(dir, 'att_1_report.md'), path.join(dir, 'link.md'));
    expect(resolveAttachmentPath(home, 'conv_1', 'link.md')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a symlinked attachments directory pointing outside the store',
    () => {
      const outside = mkdtempSync(path.join(tmpdir(), 'kepcup-attachment-outside-'));
      try {
        writeFileSync(path.join(outside, 'att_1_report.md'), '# outside');
        const convDir = path.join(home, 'conversations', 'conv_symlinked');
        mkdirSync(convDir, { recursive: true });
        symlinkSync(outside, path.join(convDir, 'attachments'));
        expect(resolveAttachmentPath(home, 'conv_symlinked', 'att_1_report.md')).toBeNull();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a symlinked conversation directory pointing outside the store',
    () => {
      const outside = mkdtempSync(path.join(tmpdir(), 'kepcup-attachment-outside-'));
      try {
        mkdirSync(path.join(outside, 'attachments'));
        writeFileSync(path.join(outside, 'attachments', 'att_1_report.md'), '# outside');
        symlinkSync(outside, path.join(home, 'conversations', 'conv_linked'));
        expect(resolveAttachmentPath(home, 'conv_linked', 'att_1_report.md')).toBeNull();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});

describe('kepcupHome', () => {
  it('falls back to ~/.kepcup when KEPCUP_HOME is unset, empty or whitespace', () => {
    expect(kepcupHome({})).toBe(path.join(homedir(), '.kepcup'));
    expect(kepcupHome({ KEPCUP_HOME: '' })).toBe(path.join(homedir(), '.kepcup'));
    expect(kepcupHome({ KEPCUP_HOME: '   ' })).toBe(path.join(homedir(), '.kepcup'));
  });

  it('honors a configured KEPCUP_HOME', () => {
    expect(kepcupHome({ KEPCUP_HOME: ' /tmp/kepcup-home ' })).toBe('/tmp/kepcup-home');
  });
});
