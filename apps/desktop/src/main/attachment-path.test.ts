import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveAttachmentPath } from './attachment-path';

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

  it('returns null for a directory instead of a file', () => {
    mkdirSync(path.join(home, 'conversations', 'conv_1', 'attachments', 'sub'));
    expect(resolveAttachmentPath(home, 'conv_1', 'sub')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('rejects a symlink inside the attachments dir', () => {
    const dir = path.join(home, 'conversations', 'conv_1', 'attachments');
    symlinkSync(path.join(dir, 'att_1_report.md'), path.join(dir, 'link.md'));
    expect(resolveAttachmentPath(home, 'conv_1', 'link.md')).toBeNull();
  });
});
