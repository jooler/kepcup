import { describe, expect, it } from 'vitest';
import type { MessageArtifact } from '@kepcup/shared';
import {
  basenameOf,
  isAbsolutePathLike,
  joinDisplayPath,
  targetExtension,
  targetKind,
  targetKindLabelKey,
  targetName,
  targetPreviewable,
  targetUnsupportedMessageKey,
  type FileViewerAttachment,
  type FileViewerTarget,
} from './file-viewer-target';

function artifactTarget(overrides: Partial<MessageArtifact> = {}): FileViewerTarget {
  return {
    kind: 'artifact',
    artifact: { path: '/work/notes.md', name: 'notes.md', change: 'created', ...overrides },
  };
}

function attachmentTarget(overrides: Partial<FileViewerAttachment> = {}): FileViewerTarget {
  return {
    kind: 'attachment',
    attachment: {
      id: 'att_1',
      fileName: 'draft.md',
      mime: 'text/markdown',
      size: 12,
      source: 'local',
      ...overrides,
    },
  };
}

describe('path helpers', () => {
  it('takes the basename across POSIX and Windows separators', () => {
    expect(basenameOf('/a/b/report.md')).toBe('report.md');
    expect(basenameOf('C:\\tmp\\report.md')).toBe('report.md');
    expect(basenameOf('report.md')).toBe('report.md');
  });

  it('recognizes absolute POSIX / Windows / UNC paths', () => {
    expect(isAbsolutePathLike('/Users/a/file.txt')).toBe(true);
    expect(isAbsolutePathLike('C:\\Users\\file.txt')).toBe(true);
    expect(isAbsolutePathLike('C:/Users/file.txt')).toBe(true);
    expect(isAbsolutePathLike('\\\\server\\share')).toBe(true);
    expect(isAbsolutePathLike('relative/file.txt')).toBe(false);
    expect(isAbsolutePathLike('')).toBe(false);
  });

  it('joins relative children onto the worktree separator', () => {
    expect(joinDisplayPath('/tmp/wt', 'src/a.ts')).toBe('/tmp/wt/src/a.ts');
    expect(joinDisplayPath('/tmp/wt/', 'src/a.ts')).toBe('/tmp/wt/src/a.ts');
    expect(joinDisplayPath('C:\\wt', 'src\\a.ts')).toBe('C:\\wt\\src\\a.ts');
    expect(joinDisplayPath('/tmp/wt', '/abs/file.ts')).toBe('/abs/file.ts');
  });
});

describe('target presentation', () => {
  it('names / looks up by source', () => {
    expect(targetName(artifactTarget())).toBe('notes.md');
    expect(targetName(attachmentTarget({ fileName: 'photo.png' }))).toBe('photo.png');
    expect(targetName({ kind: 'path', path: '/tmp/dir', pathKind: 'directory' })).toBe('dir');
    expect(targetExtension(attachmentTarget({ fileName: 'report.PDF' }))).toBe('.pdf');
  });

  it('falls back to attachment mime for unknown extensions', () => {
    expect(targetKind(attachmentTarget({ fileName: 'photo', mime: 'image/png' }))).toBe('image');
    expect(targetKind(attachmentTarget({ fileName: 'clip', mime: 'video/mp4' }))).toBe('video');
    expect(targetKind(attachmentTarget({ fileName: 'doc', mime: 'application/pdf' }))).toBe('pdf');
    expect(targetKind(attachmentTarget({ fileName: 'blob', mime: 'application/zip' }))).toBe(
      'other',
    );
  });

  it('labels folder paths distinctly from files', () => {
    expect(targetKindLabelKey({ kind: 'path', path: '/tmp/dir', pathKind: 'directory' })).toBe(
      'files.kind.folder',
    );
    expect(targetKindLabelKey({ kind: 'path', path: '/tmp/a.zip', pathKind: 'file' })).toBe(
      'files.kind.other',
    );
  });
});

describe('targetPreviewable', () => {
  it('keeps the artifact gate, including deleted rows', () => {
    expect(targetPreviewable(artifactTarget())).toBe(true);
    expect(targetPreviewable(artifactTarget({ path: '/a/page.html' }))).toBe(true);
    expect(targetPreviewable(artifactTarget({ path: '/a/a.zip' }))).toBe(false);
    expect(targetPreviewable(artifactTarget({ change: 'deleted' }))).toBe(false);
  });

  it('previews attachment renderers but never uploaded HTML or path targets', () => {
    expect(targetPreviewable(attachmentTarget())).toBe(true);
    expect(targetPreviewable(attachmentTarget({ fileName: 'report.pdf' }))).toBe(true);
    expect(targetPreviewable(attachmentTarget({ fileName: 'photo', mime: 'image/png' }))).toBe(
      true,
    );
    expect(targetPreviewable(attachmentTarget({ fileName: 'photo.heic' }))).toBe(false);
    expect(targetPreviewable(attachmentTarget({ fileName: 'page.html' }))).toBe(false);
    expect(targetPreviewable({ kind: 'path', path: '/tmp/notes.md', pathKind: 'file' })).toBe(
      false,
    );
  });
});

describe('targetUnsupportedMessageKey', () => {
  it('picks the explanation for each non-previewable case', () => {
    expect(targetUnsupportedMessageKey(artifactTarget({ change: 'deleted' }))).toBe(
      'files.deleted',
    );
    expect(
      targetUnsupportedMessageKey({ kind: 'path', path: '/tmp/dir', pathKind: 'directory' }),
    ).toBe('files.directoryUnsupported');
    expect(targetUnsupportedMessageKey({ kind: 'path', path: '/srv/a', pathKind: 'remote' })).toBe(
      'files.remotePathUnsupported',
    );
    expect(
      targetUnsupportedMessageKey({ kind: 'path', path: '/tmp/a.zip', pathKind: 'file' }),
    ).toBe('files.pathUnsupported');
    expect(targetUnsupportedMessageKey(attachmentTarget({ fileName: 'a.zip' }))).toBe(
      'files.unsupported',
    );
  });
});
